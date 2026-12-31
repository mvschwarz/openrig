// OPR.0.4.6.MH1 FR-5/FR-6 — the narrow named host add/pair route family
// (arch pins P1–P4) + the daemon writer twin.
//
// Pins under test:
//   P2 — the daemon add route NEVER accepts secret VALUES (named negative).
//   P3 — the daemon writer is BYTE-PARITY-pinned to the CLI addHostEntry
//        (same entries in → identical yaml bytes out) and shares the
//        reader twin's validation (reserved ids surface verbatim).
//   FR-6 — pair-request mints ONE human approval moment (a human-routed
//        qitem via the shipped machinery); approval hands the bearer over
//        exactly once; deny/expiry persists nothing.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import http from "node:http";
import net from "node:net";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync, statSync, renameSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadHumanRegistry } from "../src/domain/gateway/human-registry.js";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
// 044/048 carry the summary + evidence_ref columns — without them the
// repo's persistSummary/persistEvidenceRef silently no-op (the WF-2
// fixture lesson: migrate what you assert on).
import { queueItemSummarySchema } from "../src/db/migrations/044_queue_item_summary.js";
import { queueItemEvidenceRefSchema } from "../src/db/migrations/048_queue_item_evidence_ref.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { isHumanSeatSessionRef, parseSessionName } from "../src/domain/session-name.js";
import { addHostEntry as daemonAddHostEntry } from "../src/domain/hosts/hosts-registry-writer.js";
import { addHostEntry as cliAddHostEntry } from "../../cli/src/host-registry.js";
import { updateHostEntry as daemonUpdateHostEntry } from "../src/domain/hosts/hosts-registry-writer.js";
import { removeHostEntry as daemonRemoveHostEntry } from "../src/domain/hosts/hosts-registry-writer.js";
import type { HumanFragment, LoadResult } from "../src/domain/gateway/human-registry.js";
import { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import { hostsRoutes } from "../src/routes/hosts.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const BEARER = "test-bearer-token-fixture";

const human = { entityId: "alex", address: "alex@external", class: "human" } as HumanFragment;
function buildApp(queueRepo: QueueRepository, bearerToken: string | null, humanRegistry: () => LoadResult = () => ({ ok: true, entities: [human] }), settingsStore?: { resolveOne: (k: string) => { value?: unknown } }): Hono {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("queueRepo" as never, queueRepo);
    c.set("settingsStore" as never, settingsStore);
    await next();
  });
  app.route("/api/hosts", hostsRoutes({ bearerToken, humanRegistry }));
  return app;
}

describe("hosts-registry writer twin — P3 byte parity with the CLI addHostEntry", () => {
  let dirA: string;
  let dirB: string;

  beforeEach(() => {
    dirA = mkdtempSync(join(tmpdir(), "mh1-parity-cli-"));
    dirB = mkdtempSync(join(tmpdir(), "mh1-parity-daemon-"));
  });
  afterEach(() => {
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  });

  const SEQUENCE: Array<Record<string, unknown>> = [
    { id: "vm-a", transport: "ssh", target: "vm-a.local", user: "admin" },
    { id: "vps-b", transport: "http", url: "http://vps-b:7433", bearer_env: "VPS_B_TOKEN" },
    { id: "vps-c", transport: "http", url: "http://vps-c:7433", bearer_file: "/tmp/tok", notes: "paired 2026-07-07" },
  ];

  it("same entry sequence in → identical yaml bytes out", () => {
    const pathA = join(dirA, "hosts.yaml");
    const pathB = join(dirB, "hosts.yaml");
    for (const entry of SEQUENCE) {
      expect(cliAddHostEntry(entry, pathA).ok).toBe(true);
      expect(daemonAddHostEntry(entry, pathB).ok).toBe(true);
    }
    expect(readFileSync(pathB, "utf8")).toBe(readFileSync(pathA, "utf8"));
  });

  it("identical validation verdicts: reserved id + both-bearer rejected by BOTH, same error text", () => {
    const pathA = join(dirA, "hosts.yaml");
    const pathB = join(dirB, "hosts.yaml");
    for (const bad of [
      { id: "local", transport: "ssh", target: "a" },
      { id: "../escape", transport: "ssh", target: "a" },
      // NOTE: a URL-only http entry (no bearer) is now VALID (anonymous/
      // tokenless daemon) — only BOTH pointers together is rejected.
      { id: "x", transport: "http", url: "http://x", bearer_env: "T", bearer_file: "/f" },
    ]) {
      const a = cliAddHostEntry(bad, pathA);
      const b = daemonAddHostEntry(bad, pathB);
      expect(a.ok).toBe(false);
      expect(b.ok).toBe(false);
      // The error text embeds each writer's own registry PATH — normalize
      // it away; the parity pin is the validation message, not the tmp dir.
      if (!a.ok && !b.ok) expect(b.error.replaceAll(pathB, "<path>")).toBe(a.error.replaceAll(pathA, "<path>"));
    }
    expect(existsSync(pathA)).toBe(false);
    expect(existsSync(pathB)).toBe(false);
  });
});

describe("POST /api/hosts/add — the narrow named add seam", () => {
  let db: Database.Database;
  let app: Hono;
  let home: string;
  let savedHome: string | undefined;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "mh1-hosts-add-"));
    savedHome = process.env["OPENRIG_HOME"];
    process.env["OPENRIG_HOME"] = home;
    db = createDb();
    migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, queueItemSummarySchema, queueItemEvidenceRefSchema]);
    const repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
    app = buildApp(repo, BEARER);
  });
  afterEach(() => {
    db.close();
    rmSync(home, { recursive: true, force: true });
    if (savedHome === undefined) delete process.env["OPENRIG_HOME"];
    else process.env["OPENRIG_HOME"] = savedHome;
  });

  const auth = { Authorization: `Bearer ${BEARER}`, "Content-Type": "application/json" };

  it("GET /api/hosts probes a bracketed IPv6 http host at its address", async () => {
    const server = net.createServer((sock) => sock.destroy());
    const listening = await new Promise<boolean>((resolve) => {
      server.once("error", () => resolve(false));
      server.listen(0, "::1", () => resolve(true));
    });
    if (!listening) return; // no IPv6 loopback on this machine
    try {
      const { port } = server.address() as net.AddressInfo;
      writeFileSync(join(home, "hosts.yaml"), `hosts:\n  - id: v6\n    transport: http\n    url: http://[::1]:${port}\n`);
      const res = await app.request("/api/hosts", { headers: auth });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { hosts: Array<{ id: string; status: string }> };
      expect(body.hosts.map((h) => [h.id, h.status])).toEqual([["v6", "reachable"]]);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  // What a client reads before offering a terminal there: `terminal` is false only for a confirmed outcome. With no usable
  // answer the relay still makes the real attempt, so it stays true, and terminalReason says the check didn't confirm.
  async function terminalCheckTarget(status: number): Promise<{ port: number; close: () => Promise<unknown> }> {
    const server = http.createServer((_req, res) => { res.statusCode = status; res.end(); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { port: (server.address() as net.AddressInfo).port, close: () => new Promise((resolve) => server.close(resolve)) };
  }

  it("GET /api/hosts keeps a terminal offered when that machine's check answers a server error, with the reason", async () => {
    const target = await terminalCheckTarget(503);
    try {
      writeFileSync(join(home, "hosts.yaml"), `hosts:\n  - id: busy\n    transport: http\n    url: http://127.0.0.1:${target.port}\n`);
      const body = (await (await app.request("/api/hosts", { headers: auth })).json()) as { hosts: Array<Record<string, unknown>> };
      expect(body.hosts.map((h) => [h.id, h.terminal, h.terminalReason])).toEqual([["busy", true, "unavailable"]]);
    } finally {
      await target.close();
    }
  });

  it("GET /api/hosts offers no terminal when that machine rejects the credential presented, with the reason", async () => {
    const target = await terminalCheckTarget(401);
    try {
      writeFileSync(join(home, "hosts.yaml"), `hosts:\n  - id: locked\n    transport: http\n    url: http://127.0.0.1:${target.port}\n`);
      const body = (await (await app.request("/api/hosts", { headers: auth })).json()) as { hosts: Array<Record<string, unknown>> };
      expect(body.hosts.map((h) => [h.id, h.terminal, h.terminalReason])).toEqual([["locked", false, "refused"]]);
    } finally {
      await target.close();
    }
  });

  // A person tells paired machines apart by the name each machine gives itself (its own GET /api/info). This daemon relays
  // that name and never makes one up: no answer, or an older daemon that sends none, reads as unknown (null).
  async function machineTarget(info: Record<string, unknown>): Promise<{ port: number; close: () => Promise<unknown> }> {
    const server = http.createServer((req, res) => {
      if (req.url === "/api/info") { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(info)); return; }
      res.statusCode = 404; res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { port: (server.address() as net.AddressInfo).port, close: () => new Promise((resolve) => server.close(resolve)) };
  }

  it("GET /api/hosts names a paired machine by the name it gives itself", async () => {
    const target = await machineTarget({ installRoot: "/opt/openrig", name: "lab-box-1" });
    try {
      writeFileSync(join(home, "hosts.yaml"), `hosts:\n  - id: host-1a2b3c4d\n    transport: http\n    url: http://127.0.0.1:${target.port}\n`);
      const body = (await (await app.request("/api/hosts", { headers: auth })).json()) as { hosts: Array<Record<string, unknown>> };
      expect(body.hosts.map((h) => [h.id, h.name])).toEqual([["host-1a2b3c4d", "lab-box-1"]]);
    } finally {
      await target.close();
    }
  });

  it("GET /api/hosts reads a remote name as unknown when that machine sends none or can't be reached, never borrowing this machine's", async () => {
    const older = await machineTarget({ installRoot: "/opt/openrig" });
    const gone = await machineTarget({ name: "never-read" });
    await gone.close();
    try {
      writeFileSync(join(home, "hosts.yaml"), `hosts:\n  - id: older\n    transport: http\n    url: http://127.0.0.1:${older.port}\n`
        + `  - id: offline\n    transport: http\n    url: http://127.0.0.1:${gone.port}\n`);
      const body = (await (await app.request("/api/hosts", { headers: auth })).json()) as { ownName: string; hosts: Array<Record<string, unknown>> };
      expect(body.hosts.map((h) => [h.id, h.name])).toEqual([["older", null], ["offline", null]]);
      expect(body.hosts.map((h) => h.name)).not.toContain(body.ownName);
    } finally {
      await older.close();
    }
  });

  // hosts-list-ssh-probe-inert.test.ts pins that passive SSH rows start no
  // process and open no socket. Keep excluding a loopback characterization that
  // marks a directly resolved SSH host as reachable.

  it("writes a valid entry through the writer twin and the CLI-visible registry file", async () => {
    const res = await app.request("/api/hosts/add", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ id: "vps-a", transport: "http", url: "http://vps-a:7433", bearer_env: "VPS_A_TOKEN" }),
    });
    expect(res.status).toBe(200);
    const yaml = readFileSync(join(home, "hosts.yaml"), "utf8");
    expect(yaml).toContain("vps-a");
    expect(yaml).toContain("bearer_env: VPS_A_TOKEN");
  });

  it("P2 named negative: a secret-value-shaped field is rejected and NOTHING is written", async () => {
    const res = await app.request("/api/hosts/add", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ id: "vps-a", transport: "http", url: "http://vps-a:7433", token: "s3cr3t-value" }),
    });
    expect(res.status).toBe(400);
    const body = await res.json() as { error: string };
    expect(body.error).toBe("no_secret_values");
    expect(existsSync(join(home, "hosts.yaml"))).toBe(false);
  });

  it("reserved ids surface the validator error verbatim (FR-7 at the daemon door)", async () => {
    const res = await app.request("/api/hosts/add", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ id: "kernel", transport: "ssh", target: "a" }),
    });
    expect(res.status).toBe(400);
    const body = await res.json() as { message: string };
    expect(body.message).toContain("reserved host id");
    expect(existsSync(join(home, "hosts.yaml"))).toBe(false);
  });

  // ------------------------------------------------------------------------
  // issue #2128 (maintainer-approved boundary): POST /api/hosts/update + /remove
  // ------------------------------------------------------------------------

  it("POST /api/hosts/update edits fields keeping id+transport fixed, returns previous+entry", async () => {
    const add = await app.request("/api/hosts/add", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ id: "vm-a", transport: "ssh", target: "vm-a.local", user: "admin", notes: "old" }),
    });
    expect(add.status).toBe(200);

    const res = await app.request("/api/hosts/update", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ id: "vm-a", target: "vm-b.local", user: "bob", notes: "moved" }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { entry: { id: string; transport: string; target: string; user: string; notes: string }; previous: { id: string; transport: string } };
    expect(body.entry).toMatchObject({ id: "vm-a", transport: "ssh", target: "vm-b.local", user: "bob", notes: "moved" });
    expect(body.previous).toMatchObject({ id: "vm-a", transport: "ssh" });
    const yaml = readFileSync(join(home, "hosts.yaml"), "utf8");
    expect(yaml).toContain("vm-b.local");
    expect(yaml).toContain("user: bob");
    expect(yaml).toContain("notes: moved");
  });

  it("POST /api/hosts/update cannot change the id (the body id SELECTS the entry; a rename attempt names it unknown)", async () => {
    await app.request("/api/hosts/add", { method: "POST", headers: auth, body: JSON.stringify({ id: "vm-a", transport: "ssh", target: "vm-a.local" }) });
    // body.id is the SELECTOR — sending a different id targets a host that
    // does not exist; vm-a is untouched (id+transport fixed by construction).
    const res = await app.request("/api/hosts/update", { method: "POST", headers: auth, body: JSON.stringify({ id: "renamed", target: "x" }) });
    expect(res.status).toBe(400);
    const body = await res.json() as { error: string; message: string };
    expect(body.message).toContain("unknown host id 'renamed'");
    const yaml = readFileSync(join(home, "hosts.yaml"), "utf8");
    expect(yaml).toContain("id: vm-a");
    expect(yaml).not.toContain("renamed");
  });

  it("POST /api/hosts/update refuses fixed transport change", async () => {
    await app.request("/api/hosts/add", { method: "POST", headers: auth, body: JSON.stringify({ id: "vm-a", transport: "ssh", target: "vm-a.local" }) });
    const res = await app.request("/api/hosts/update", { method: "POST", headers: auth, body: JSON.stringify({ id: "vm-a", transport: "http" }) });
    expect(res.status).toBe(400);
    const body = await res.json() as { error: string; message: string };
    expect(body.message).toContain("transport fixed");
  });

  it("POST /api/hosts/update refuses unknown field for the transport", async () => {
    await app.request("/api/hosts/add", { method: "POST", headers: auth, body: JSON.stringify({ id: "vm-a", transport: "ssh", target: "vm-a.local" }) });
    const res = await app.request("/api/hosts/update", { method: "POST", headers: auth, body: JSON.stringify({ id: "vm-a", url: "http://x" }) });
    expect(res.status).toBe(400);
    const body = await res.json() as { error: string; message: string };
    expect(body.message).toContain("not editable");
  });

  it("POST /api/hosts/update with no changes is refused", async () => {
    await app.request("/api/hosts/add", { method: "POST", headers: auth, body: JSON.stringify({ id: "vm-a", transport: "ssh", target: "vm-a.local" }) });
    const res = await app.request("/api/hosts/update", { method: "POST", headers: auth, body: JSON.stringify({ id: "vm-a" }) });
    expect(res.status).toBe(400);
    const body = await res.json() as { error: string; message: string };
    expect(body.message).toMatch(/no changes/i);
  });

  it("POST /api/hosts/update clears optional fields with empty strings", async () => {
    await app.request("/api/hosts/add", { method: "POST", headers: auth, body: JSON.stringify({ id: "vm-a", transport: "ssh", target: "vm-a.local", user: "admin", notes: "old" }) });
    const res = await app.request("/api/hosts/update", { method: "POST", headers: auth, body: JSON.stringify({ id: "vm-a", user: "", notes: "" }) });
    expect(res.status).toBe(200);
    const yaml = readFileSync(join(home, "hosts.yaml"), "utf8");
    expect(yaml).not.toMatch(/user:/);
    expect(yaml).not.toMatch(/notes:/);
    expect(yaml).toContain("target: vm-a.local");
  });

  it("POST /api/hosts/update refuses an invalid required value and leaves bytes untouched", async () => {
    await app.request("/api/hosts/add", { method: "POST", headers: auth, body: JSON.stringify({ id: "vm-a", transport: "ssh", target: "vm-a.local" }) });
    const before = readFileSync(join(home, "hosts.yaml"), "utf8");
    const res = await app.request("/api/hosts/update", { method: "POST", headers: auth, body: JSON.stringify({ id: "vm-a", target: "" }) });
    expect(res.status).toBe(400);
    expect(readFileSync(join(home, "hosts.yaml"), "utf8")).toBe(before);
  });

  it("POST /api/hosts/update on an unknown host id names it and lists known ids", async () => {
    await app.request("/api/hosts/add", { method: "POST", headers: auth, body: JSON.stringify({ id: "vm-a", transport: "ssh", target: "vm-a.local" }) });
    const res = await app.request("/api/hosts/update", { method: "POST", headers: auth, body: JSON.stringify({ id: "nope", target: "x" }) });
    expect(res.status).toBe(400);
    const body = await res.json() as { error: string; message: string };
    expect(body.message).toContain("unknown host id 'nope'");
    expect(body.message).toContain("Known host ids");
  });

  it("POST /api/hosts/update refuses to touch an INVALID registry (never clobber)", async () => {
    writeFileSync(join(home, "hosts.yaml"), "hosts: [not-valid-yaml");
    const res = await app.request("/api/hosts/update", { method: "POST", headers: auth, body: JSON.stringify({ id: "vm-a", target: "x" }) });
    expect(res.status).toBe(400);
    const body = await res.json() as { error: string; message: string };
    expect(body.message).toContain("refusing to modify an invalid registry");
    expect(readFileSync(join(home, "hosts.yaml"), "utf8")).toBe("hosts: [not-valid-yaml");
  });

  it("POST /api/hosts/remove deletes only the registry entry, returns previous entry", async () => {
    const probeServer = net.createServer((socket) => socket.destroy());
    try {
      const port = await new Promise<number>((resolve, reject) => {
        probeServer.once("error", reject);
        probeServer.listen(0, "127.0.0.1", () => {
          const address = probeServer.address();
          if (!address || typeof address === "string") {
            reject(new Error("loopback probe fixture did not expose an address"));
            return;
          }
          resolve(address.port);
        });
      });

      await app.request("/api/hosts/add", { method: "POST", headers: auth, body: JSON.stringify({ id: "vm-a", transport: "ssh", target: "vm-a.local" }) });
      await app.request("/api/hosts/add", { method: "POST", headers: auth, body: JSON.stringify({ id: "vm-b", transport: "http", url: `http://127.0.0.1:${port}` }) });

      const res = await app.request("/api/hosts/remove", { method: "POST", headers: auth, body: JSON.stringify({ id: "vm-a" }) });
      expect(res.status).toBe(200);
      const body = await res.json() as { entry: { id: string } };
      expect(body.entry).toMatchObject({ id: "vm-a", transport: "ssh" });

      const loaded = await app.request("/api/hosts", { headers: auth });
      const body2 = await loaded.json() as { hosts: Array<{ id: string }> };
      expect(body2.hosts.map(h => h.id)).toEqual(["vm-b"]);
    } finally {
      if (probeServer.listening) {
        await new Promise<void>((resolve, reject) => {
          probeServer.close((error) => error ? reject(error) : resolve());
        });
      }
    }
  });

  it("POST /api/hosts/remove takes the machine's feed subscription with its entry, and says so", async () => {
    const store = new SettingsStore(join(home, "config.json"));
    store.set("feed.subscriptions.vm-c.enabled", "true");
    store.set("feed.subscriptions.vm-d.enabled", "true");
    const withStore = buildApp({} as never, BEARER, undefined, store as never);   // remove reads no queue
    await withStore.request("/api/hosts/add", { method: "POST", headers: auth, body: JSON.stringify({ id: "vm-c", transport: "ssh", target: "vm-c.local" }) });
    const res = await withStore.request("/api/hosts/remove", { method: "POST", headers: auth, body: JSON.stringify({ id: "vm-c" }) });
    expect(res.status).toBe(200);
    expect((await res.json() as { feedSubscriptionRemoved: boolean | null }).feedSubscriptionRemoved).toBe(true);
    // Gone without a trace (a later pairing under the same id starts clean), and another machine's subscription stays.
    expect(store.listFeedHostSubscriptions()).toEqual([{ hostId: "vm-d", enabled: true }]);
    // No settings here: said as unknown, never claimed.
    await app.request("/api/hosts/add", { method: "POST", headers: auth, body: JSON.stringify({ id: "vm-e", transport: "ssh", target: "vm-e.local" }) });
    const bare = await app.request("/api/hosts/remove", { method: "POST", headers: auth, body: JSON.stringify({ id: "vm-e" }) });
    expect((await bare.json() as { feedSubscriptionRemoved: boolean | null }).feedSubscriptionRemoved).toBeNull();
  });

  it("POST /api/hosts/remove refuses an unknown id", async () => {
    await app.request("/api/hosts/add", { method: "POST", headers: auth, body: JSON.stringify({ id: "vm-a", transport: "ssh", target: "vm-a.local" }) });
    const res = await app.request("/api/hosts/remove", { method: "POST", headers: auth, body: JSON.stringify({ id: "nope" }) });
    expect(res.status).toBe(400);
    const body = await res.json() as { error: string; message: string };
    expect(body.message).toContain("unknown host id 'nope'");
  });

  it("POST /api/hosts/remove on an INVALID registry refuses and clobbers nothing", async () => {
    await app.request("/api/hosts/add", { method: "POST", headers: auth, body: JSON.stringify({ id: "vm-a", transport: "ssh", target: "vm-a.local" }) });
    writeFileSync(join(home, "hosts.yaml"), "hosts: [not-valid-yaml");
    const res = await app.request("/api/hosts/remove", { method: "POST", headers: auth, body: JSON.stringify({ id: "vm-a" }) });
    expect(res.status).toBe(400);
    expect(readFileSync(join(home, "hosts.yaml"), "utf8")).toBe("hosts: [not-valid-yaml");
  });

  it("POST /api/hosts/update and /remove are bearer-gated (401 without the token)", async () => {
    await app.request("/api/hosts/add", { method: "POST", headers: auth, body: JSON.stringify({ id: "vm-a", transport: "ssh", target: "vm-a.local" }) });
    const bare = { "Content-Type": "application/json" };
    const r1 = await app.request("/api/hosts/update", { method: "POST", headers: bare, body: JSON.stringify({ id: "vm-a", target: "x" }) });
    const r2 = await app.request("/api/hosts/remove", { method: "POST", headers: bare, body: JSON.stringify({ id: "vm-a" }) });
    expect(r1.status).toBe(401);
    expect(r2.status).toBe(401);
  });

  it("POST /api/hosts/update and /remove work without a bearer when the daemon runs tokenless", async () => {
    const tdb = createDb();
    migrate(tdb, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, queueItemSummarySchema, queueItemEvidenceRefSchema]);
    const tokenlessApp = buildApp(new QueueRepository(tdb, new EventBus(tdb), { validateRig: () => true }), null);
    await tokenlessApp.request("/api/hosts/add", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: "vm-a", transport: "ssh", target: "vm-a.local" }) });
    const up = await tokenlessApp.request("/api/hosts/update", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: "vm-a", target: "vm-b.local" }) });
    const rm = await tokenlessApp.request("/api/hosts/remove", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: "vm-a" }) });
    expect(up.status).toBe(200);
    expect(rm.status).toBe(200);
    tdb.close();
  });

  it("POST /api/hosts/update / /remove are idempotent against re-running against the same registry", async () => {
    await app.request("/api/hosts/add", { method: "POST", headers: auth, body: JSON.stringify({ id: "vm-a", transport: "ssh", target: "vm-a.local" }) });
    const u1 = await app.request("/api/hosts/update", { method: "POST", headers: auth, body: JSON.stringify({ id: "vm-a", notes: "once" }) });
    const u2 = await app.request("/api/hosts/update", { method: "POST", headers: auth, body: JSON.stringify({ id: "vm-a", notes: "once" }) });
    expect(u1.status).toBe(200);
    expect(u2.status).toBe(200);
    const r1 = await app.request("/api/hosts/remove", { method: "POST", headers: auth, body: JSON.stringify({ id: "vm-a" }) });
    const r2 = await app.request("/api/hosts/remove", { method: "POST", headers: auth, body: JSON.stringify({ id: "vm-a" }) });
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(400); // idempotent-ish: removing again names the unknown id
  });

  // rev1-r1 D (updated for #2128 boundary): POST /add + pair handshake still
  // remain the named family; update/remove were added as a deliberately
  // bounded extension — their routes exist with the same bearer gating.
  it("update/remove routes exist beside add + pair (the family now: add, update, remove, pair-request x2)", async () => {
    const update = await app.request("/api/hosts/update", { method: "POST", headers: auth, body: JSON.stringify({ id: "none", target: "x" }) });
    expect(update.status).toBe(400); // route exists → not 404
    const remove = await app.request("/api/hosts/remove", { method: "POST", headers: auth, body: JSON.stringify({ id: "none" }) });
    expect(remove.status).toBe(400); // route exists → not 404
  });

  it("the write seam is bearer-gated (401 without the token when one is configured)", async () => {
    const res = await app.request("/api/hosts/add", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "vps-a", transport: "ssh", target: "a" }),
    });
    expect(res.status).toBe(401);
  });

// rev1-r1 D (updated for #2128 boundary): P1's "no generic registry-write
  // route" still holds for GENERIC verbs — PUT/DELETE/PATCH keep 404. The
  // surface is now add + update + remove + the pair handshake (the issue's
  // maintainer-approved boundary), still bearer-gated; there is no
  // REST-generic resource route and no /edit alias.
  it("R1-D: no GENERIC registry-write route exists (PUT/DELETE/PATCH all 404; only named add/update/remove verbs)", async () => {
    for (const [method, url] of [
      ["POST", "/api/hosts/edit"],
      ["PUT", "/api/hosts"],
      ["PUT", "/api/hosts/vps-a"],
      ["DELETE", "/api/hosts/vps-a"],
      ["PATCH", "/api/hosts/vps-a"],
    ] as const) {
      const res = await app.request(url, { method, headers: auth, body: method === "PUT" || method === "POST" || method === "PATCH" ? JSON.stringify({ id: "vps-a" }) : undefined });
      expect(res.status, `${method} ${url} must not exist`).toBe(404);
    }
  });
});

describe("pair-request — the target-side issuance handshake (FR-6)", () => {
  let db: Database.Database;
  let repo: QueueRepository;
  let app: Hono;

  beforeEach(() => {
    // The full schema: the approval item carries its question (human_questions) and records the person's answer.
    db = createAllMigrationsTestDb();
    // The REAL gate composition (startup.ts shape): human seats pass
    // before parse — pairing's approval item rides it.
    repo = new QueueRepository(db, new EventBus(db), {
      validateRig: (ref) => {
        if (isHumanSeatSessionRef(ref)) return true;
        return parseSessionName(ref).kind === "canonical";
      },
    });
    app = buildApp(repo, BEARER);
  });
  afterEach(() => db.close());

  async function issue(): Promise<{ pairId: string; code: string; approvalQitemId: string }> {
    const res = await app.request("/api/hosts/pair-request", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ requester: "tester@somewhere" }),
    });
    expect(res.status).toBe(200);
    return await res.json() as { pairId: string; code: string; approvalQitemId: string };
  }

  it("a tokenless target refuses loudly with pair_target_no_bearer (nothing to issue)", async () => {
    const tokenless = buildApp(repo, null);
    const res = await tokenless.request("/api/hosts/pair-request", { method: "POST", body: "{}" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("pair_target_no_bearer");
  });

  it("missing or ambiguous humans refuse before minting an approval; explicit selection resolves ambiguity", async () => {
    for (const entities of [[], [human, { ...human, entityId: "blair", address: "blair@external" }]]) {
      const target = buildApp(repo, BEARER, () => ({ ok: true, entities }));
      const response = await target.request("/api/hosts/pair-request", { method: "POST", body: "{}" });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: "pair_human_required" });
      expect(repo.list({ limit: 100 })).toHaveLength(0);
    }
    const target = buildApp(repo, BEARER, () => ({ ok: true, entities: [human, { ...human, entityId: "blair", address: "blair@external" }] }));
    const response = await target.request("/api/hosts/pair-request", { method: "POST", body: JSON.stringify({ human: "blair@external" }) });
    expect(response.status).toBe(200);
    expect(repo.list({ limit: 100 })[0]?.destinationSession).toBe("blair@external");
  });

  it("a target with nobody registered (never, or no longer) says so from the requester's side; several with no default keep today's text", async () => {
    const neverHome = mkdtempSync(join(tmpdir(), "pair-never-registered-"));
    try {
      expect(loadHumanRegistry(neverHome)).toMatchObject({ ok: false, noHumans: true });
      for (const registry of [() => loadHumanRegistry(neverHome), () => ({ ok: true as const, entities: [] })]) {
        const res = await buildApp(repo, BEARER, registry).request("/api/hosts/pair-request", { method: "POST", body: "{}" });
        expect(res.status).toBe(409);
        expect(await res.json()).toEqual({ error: "pair_human_required", addresses: [],
          message: "No person is registered on the target host, so nobody there can be asked to approve pairing. On the target, register one: rig gateway human add <entityId> --display-name <name> --delivery-class B --default (a connector --binding is optional). No approval row was created." });
      }
      expect(repo.list({ limit: 100 })).toHaveLength(0);
    } finally { rmSync(neverHome, { recursive: true, force: true }); }
    const several = await buildApp(repo, BEARER, () => ({ ok: true, entities: [human, { ...human, entityId: "blair", address: "blair@external" }] }))
      .request("/api/hosts/pair-request", { method: "POST", body: "{}" });
    expect(((await several.json()) as { message: string }).message).toContain("Pair approval needs one registered human, or a default when several exist.");
  });

  it("the reply names who was asked and who reads their answer, or why nobody does yet", async () => {
    const res = await app.request("/api/hosts/pair-request", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ requester: "tester@somewhere" }) });
    expect(await res.json()).toMatchObject({ person: "alex@external", owner: null,
      noReader: "no agent reads answers on this host (no receiving agent is set in agents.operator_session, and it has no operator-agent@kernel)" });
    vi.stubEnv("OPENRIG_AGENTS_OPERATOR_SESSION", "lead@rig");
    try {
      const owned = await (await app.request("/api/hosts/pair-request", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ requester: "tester@somewhere" }) })).json() as Record<string, unknown>;
      expect(owned).toMatchObject({ person: "alex@external", owner: "lead@rig" });
      expect(owned.noReader).toBeUndefined();
    } finally { vi.unstubAllEnvs(); }
  });

  it("issuance mints the ONE human approval moment: a human-routed qitem with code + summary + evidence_ref", async () => {
    const create = vi.spyOn(repo, "create");
    const { code, approvalQitemId } = await issue();
    // An approval that expires is alert-worthy: it isn't left only on Steering.
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ humanAlert: true }));
    const item = repo.getById(approvalQitemId)!;
    expect(item.destinationSession).toBe("alex@external");
    expect(item.tier).toBe("human-gate");
    expect(item.summary).toContain(code);
    expect(item.evidenceRef).toContain("pair-request:");
    expect(item.state).toBe("pending");
    // This host has no receiving agent, so the request says so: the person's answer is kept for one, and the direct
    // controls are the TUI's pairing settings and rig host approve|deny on this host.
    expect(item.sourceSession).toBe("host-pair@kernel");
    expect(item.body).toContain("No agent reads answers here yet: no agent reads answers on this host (no receiving agent is set in agents.operator_session, and it has no operator-agent@kernel). Your answer, a click or your words, is kept, and goes to the receiving agent once one is set; nothing is granted or denied meanwhile.");
    expect(item.body).toContain(`To decide now on this host: open the TUI's pairing settings (rig tui, then Settings, Instance & work, Pairing requests), or in a terminal with its operator bearer token run rig host approve ${code}, or rig host deny ${code} (OPENRIG_AUTH_BEARER_TOKEN set, or --bearer <token>).`);
  });

  it("a request stays open as long as its requester waits, and its approval says how long and until when", async () => {
    const originalNow = Date.now;
    const t0 = Date.parse("2026-11-07T15:00:00.000Z");
    const request = async (body: Record<string, unknown>) => (await (await app.request("/api/hosts/pair-request", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    })).json()) as { pairId: string; approvalQitemId: string };
    const poll = async (pairId: string) => (await app.request(`/api/hosts/pair-request/${pairId}`)).json();
    try {
      Date.now = () => t0;
      // rig host pair --timeout 3600 sends its wait; a requester that doesn't say gets the default 10 minutes.
      const hour = await request({ requester: "long-wait@laptop", timeoutMs: 3_600_000 });
      const plain = await request({ requester: "older-cli@laptop" });
      expect(repo.getById(hour.approvalQitemId)!.body).toContain("This request expires 60 minutes after creation, at 2026-11-07 16:00:00 UTC; expiry persists nothing.");
      expect(repo.getById(plain.approvalQitemId)!.body).toContain("This request expires 10 minutes after creation, at 2026-11-07 15:10:00 UTC; expiry persists nothing.");

      Date.now = () => t0 + 30 * 60 * 1000;
      expect(await poll(hour.pairId)).toMatchObject({ status: "pending" });
      expect(await poll(plain.pairId)).toEqual({ status: "expired" });

      // Past its hour, a new request's prune still keeps it, so its waiting requester reads "expired", not "unknown".
      Date.now = () => t0 + 61 * 60 * 1000;
      await request({ requester: "another@laptop" });
      expect(await poll(hour.pairId)).toEqual({ status: "expired" });
    } finally {
      Date.now = originalNow;
    }
  });

  it("the approval states the life exactly, and the deadline to the second", async () => {
    const originalNow = Date.now;
    try {
      Date.now = () => Date.parse("2026-11-07T15:00:45.000Z");
      const said = async (timeoutMs: number) => {
        const res = await app.request("/api/hosts/pair-request", {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ requester: "exact@laptop", timeoutMs }),
        });
        return repo.getById(((await res.json()) as { approvalQitemId: string }).approvalQitemId)!.body.split("\n").at(-1);
      };
      expect(await said(9_000_000)).toBe("This request expires 150 minutes after creation, at 2026-11-07 17:30:45 UTC; expiry persists nothing.");
      expect(await said(90_000)).toBe("This request expires 90 seconds after creation, at 2026-11-07 15:02:15 UTC; expiry persists nothing.");
      expect(await said(7_200_000)).toBe("This request expires 2 hours after creation, at 2026-11-07 17:00:45 UTC; expiry persists nothing.");
    } finally {
      Date.now = originalNow;
    }
  });

  it("approve (an agent seat's close naming Approve) → approved + the bearer token, SINGLE-SHOT; the pairing then dies", async () => {
    const { pairId, approvalQitemId } = await issue();

    const pending = await app.request(`/api/hosts/pair-request/${pairId}`);
    expect(((await pending.json()) as { status: string }).status).toBe("pending");

    // A close with no choice named doesn't approve (host-pair-explicit-approval.test.ts); this one names it.
    await repo.update({ qitemId: approvalQitemId, actorSession: "dev-agent@fixture-rig", state: "done", closureReason: "no-follow-on", resolution: "approve" });

    const approved = await app.request(`/api/hosts/pair-request/${pairId}`);
    const body = await approved.json() as { status: string; token: string };
    expect(body.status).toBe("approved");
    expect(body.token).toBe(BEARER);

    const second = await app.request(`/api/hosts/pair-request/${pairId}`);
    expect(second.status).toBe(404);
  });

  // Steering's Deny and Drop close the item done, with closure denied or canceled (mission-control-write-contract.ts
  // verbToClosure); a done with any reason but no-follow-on isn't an approval. Each denies and hands nothing over.
  it.each([
    ["Steering's Deny", { closureReason: "denied", closureTarget: "operator denied" }],
    ["Steering's Drop", { closureReason: "canceled", closureTarget: "not now" }],
    ["another closure", { closureReason: "escalation", closureTarget: "ops@team" }],
  ] as const)("%s (done, not no-follow-on) → denied, with no token, and the pairing dies", async (_label, closure) => {
    const { pairId, approvalQitemId } = await issue();
    await repo.update({ qitemId: approvalQitemId, actorSession: "alex@external", state: "done", ...closure });
    expect(repo.getById(approvalQitemId)).toMatchObject({ state: "done", closureReason: closure.closureReason });
    const res = await app.request(`/api/hosts/pair-request/${pairId}`);
    const body = await res.json() as { status: string; token?: string };
    expect(body).toEqual({ status: "denied" });
    expect(JSON.stringify(body)).not.toContain(BEARER);
    expect((await app.request(`/api/hosts/pair-request/${pairId}`)).status).toBe(404);
  });

  it("deny → status denied, and the pairing dies (nothing to hand over)", async () => {
    const { pairId, approvalQitemId } = await issue();
    await repo.update({ qitemId: approvalQitemId, actorSession: "alex@external", state: "denied" });
    const res = await app.request(`/api/hosts/pair-request/${pairId}`);
    expect(((await res.json()) as { status: string }).status).toBe("denied");
    const second = await app.request(`/api/hosts/pair-request/${pairId}`);
    expect(second.status).toBe(404);
  });

  it("issues more than 20 pending requests, each with its own approval", async () => {
    const issued = [];
    for (let i = 0; i < 21; i++) issued.push(await issue());
    expect(new Set(issued.map((r) => r.pairId)).size).toBe(21);
    expect(new Set(issued.map((r) => r.approvalQitemId)).size).toBe(21);
    for (const r of issued) {
      expect(repo.getById(r.approvalQitemId)?.state).toBe("pending");
      expect(await (await app.request(`/api/hosts/pair-request/${r.pairId}`)).json())
        .toEqual({ status: "pending", code: r.code });
    }
  });

  it("prunes requests older than the grace window when issuing another request", async () => {
    const { pairId } = await issue();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61 * 60 * 1000);
    try {
      await issue();
      expect((await app.request(`/api/hosts/pair-request/${pairId}`)).status).toBe(404);
    } finally { clock.mockRestore(); }
  });

  it("removes the pending request if approval creation fails", async () => {
    let pairId = "";
    const create = vi.spyOn(repo, "create").mockImplementation(async (input) => {
      pairId = input.evidenceRef!.slice("pair-request:".length);
      throw new Error("fixture queue unavailable");
    });
    try {
      const response = await app.request("/api/hosts/pair-request", { method: "POST", body: "{}" });
      expect(response.status).toBe(500);
      expect(await response.json()).toMatchObject({ error: "pair_approval_item_failed" });
      expect(pairId).not.toBe("");
      expect((await app.request(`/api/hosts/pair-request/${pairId}`)).status).toBe(404);
      expect(repo.list({ limit: 100 })).toHaveLength(0);
    } finally { create.mockRestore(); }
  });

  it("sanitizes requester input to prevent control-character injection in approval summaries", async () => {
    const res = await app.request("/api/hosts/pair-request", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ requester: "evil\r\nAPPROVE: forged command\toperator\u2028fake\u2029line" }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { approvalQitemId: string };
    const item = repo.getById(json.approvalQitemId)!;
    expect(item.summary).not.toContain("\r");
    expect(item.summary).not.toContain("\n");
    expect(item.summary).not.toContain("\u2028");
    expect(item.summary).not.toContain("\u2029");
    expect(item.summary).toContain("evil  APPROVE: forged command operator fake line");
  });

  it("handles non-string or empty requester gracefully", async () => {
    const res = await app.request("/api/hosts/pair-request", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ requester: 12345 }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { approvalQitemId: string };
    const item = repo.getById(json.approvalQitemId)!;
    expect(item.summary).toContain("unknown requester");
  });

  it("preserves 'expired' status when a waiting client polls after TTL, even across subsequent requests", async () => {
    const { pairId } = await issue();
    const originalNow = Date.now;
    try {
      // Advance time past PAIR_TTL_MS (10 min), but within PAIR_PRUNE_GRACE_MS (60 min)
      Date.now = () => originalNow() + 15 * 60 * 1000;

      // Another pair request comes in
      const res = await app.request("/api/hosts/pair-request", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ requester: "subsequent-client" }),
      });
      expect(res.status).toBe(200);

      // Original waiting client polls: should receive status "expired", not 404 pair_unknown
      const poll = await app.request(`/api/hosts/pair-request/${pairId}`);
      expect(poll.status).toBe(200);
      const body = (await poll.json()) as { status: string };
      expect(body.status).toBe("expired");

      // Polling consumed it, so subsequent poll returns 404
      const secondPoll = await app.request(`/api/hosts/pair-request/${pairId}`);
      expect(secondPoll.status).toBe(404);
    } finally {
      Date.now = originalNow;
    }
  });

  it("issues more than 20 concurrent requests without a fixed capacity refusal", async () => {
    // Fire 25 concurrent requests in parallel
    const requests = Array.from({ length: 25 }, (_, i) =>
      app.request("/api/hosts/pair-request", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ requester: `concurrent-client-${i}` }),
      })
    );

    const responses = await Promise.all(requests);
    const successCount = responses.filter((r) => r.status === 200).length;
    expect(successCount).toBe(25);
    const issued = await Promise.all(responses.map((r) => r.json() as Promise<{ pairId: string }>));
    expect(new Set(issued.map((r) => r.pairId)).size).toBe(25);
  });
});

describe("issue #2128 boundary — selection reporting and secret-field refusal at the daemon door", () => {
    let db: Database.Database;
    let home: string;
    let savedHome: string | undefined;

    beforeEach(() => {
      home = mkdtempSync(join(tmpdir(), "mh1-hosts-edit-remove-"));
      savedHome = process.env["OPENRIG_HOME"];
      process.env["OPENRIG_HOME"] = home;
      db = createDb();
      migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, queueItemSummarySchema, queueItemEvidenceRefSchema]);
    });

    afterEach(() => {
      db.close();
      rmSync(home, { recursive: true, force: true });
      if (savedHome === undefined) delete process.env["OPENRIG_HOME"];
      else process.env["OPENRIG_HOME"] = savedHome;
    });

    const auth = { Authorization: `Bearer ${BEARER}`, "Content-Type": "application/json" };

    function makeApp(selected: string): Hono {
      const repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
      const fakeStore: SettingsStore = { resolveOne: (k) => ({ value: k === "host.selected" ? selected : undefined }) };
      return buildApp(repo, BEARER, () => ({ ok: true, entities: [human] }), fakeStore);
    }

    function seed(app: Hono) {
      return app.request("/api/hosts/add", { method: "POST", headers: auth, body: JSON.stringify({ id: "vm-a", transport: "ssh", target: "vm-a.local" }) });
    }

    it("POST /api/hosts/update reports wasSelected true for the selected host", async () => {
      const app = makeApp("vm-a");
      await seed(app);
      const res = await app.request("/api/hosts/update", { method: "POST", headers: auth, body: JSON.stringify({ id: "vm-a", target: "vm-b.local" }) });
      expect(res.status).toBe(200);
      expect((await res.json() as { wasSelected: boolean }).wasSelected).toBe(true);
    });

    it("POST /api/hosts/update reports wasSelected false for an unselected host", async () => {
      const app = makeApp("other-host");
      await seed(app);
      const res = await app.request("/api/hosts/update", { method: "POST", headers: auth, body: JSON.stringify({ id: "vm-a", target: "vm-b.local" }) });
      expect(res.status).toBe(200);
      expect((await res.json() as { wasSelected: boolean }).wasSelected).toBe(false);
    });

    it("POST /api/hosts/remove reports wasSelected true for the selected host and leaves the pointer", async () => {
      const app = makeApp("vm-a");
      await seed(app);
      const res = await app.request("/api/hosts/remove", { method: "POST", headers: auth, body: JSON.stringify({ id: "vm-a" }) });
      expect(res.status).toBe(200);
      expect((await res.json() as { wasSelected: boolean }).wasSelected).toBe(true);
      const listed = await app.request("/api/hosts", { headers: auth });
      expect((await listed.json() as { selected: string }).selected).toBe("vm-a"); // unchanged: the route never rewrites the pointer
    });

    it("POST /api/hosts/update refuses secret-shaped fields with no_secret_values and writes nothing", async () => {
      const app = makeApp("other-host");
      await seed(app);
      const before = readFileSync(join(home, "hosts.yaml"), "utf8");
      const res = await app.request("/api/hosts/update", { method: "POST", headers: auth, body: JSON.stringify({ id: "vm-a", target: "vm-b.local", token: "s3cr3t-value" }) });
      expect(res.status).toBe(400);
      expect((await res.json() as { error: string }).error).toBe("no_secret_values");
      expect(readFileSync(join(home, "hosts.yaml"), "utf8")).toBe(before);
    });

    it("POST /api/hosts/remove refuses secret-shaped fields with no_secret_values and writes nothing", async () => {
      const app = makeApp("other-host");
      await seed(app);
      const before = readFileSync(join(home, "hosts.yaml"), "utf8");
      const res = await app.request("/api/hosts/remove", { method: "POST", headers: auth, body: JSON.stringify({ id: "vm-a", token: "s3cr3t-value" }) });
      expect(res.status).toBe(400);
      expect((await res.json() as { error: string }).error).toBe("no_secret_values");
      expect(readFileSync(join(home, "hosts.yaml"), "utf8")).toBe(before);
    });
  });

describe("local pair-client seam — POST /pair + GET /pair/:id (the browser's write seam, B1)", () => {
  let db: Database.Database;
  let app: Hono;
  let home: string;
  let savedHome: string | undefined;
  let target: http.Server;
  let targetPort: number;
  let targetState: { status: string; token?: string };
  let targetRequests: number;
  let pairBodies: Array<Record<string, unknown>>;
  let targetPasses: Array<string | undefined>;
  let targetRedirect: boolean;

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "mh1-pair-client-"));
    savedHome = process.env["OPENRIG_HOME"];
    process.env["OPENRIG_HOME"] = home;
    db = createDb();
    migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, queueItemSummarySchema, queueItemEvidenceRefSchema]);
    app = buildApp(new QueueRepository(db, new EventBus(db), { validateRig: () => true }), BEARER);

    targetState = { status: "pending" };
    targetRequests = 0;
    pairBodies = [];
    targetPasses = [];
    targetRedirect = false;
    target = http.createServer((req, res) => {
      targetRequests += 1;
      targetPasses.push(req.headers["openrig-door-pass"] as string | undefined);
      if (targetRedirect) { res.writeHead(302, { Location: "http://elsewhere.invalid/" }); res.end(); return; }
      if (req.method === "POST" && req.url === "/api/hosts/pair-request") {
        let raw = "";
        req.on("data", (chunk) => { raw += chunk; });
        req.on("end", () => {
          try { pairBodies.push(JSON.parse(raw) as Record<string, unknown>); } catch { pairBodies.push({}); }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ pairId: "remote-pair-1", code: "123456", approvalQitemId: "qitem-x" }));
        });
      } else if (req.method === "GET" && req.url === "/api/hosts/pair-request/remote-pair-1") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(targetState));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    // Bind the loopback address the route is pointed at. A wildcard bind
    // ("::") does not reserve 127.0.0.1:<port> on macOS, so a concurrent
    // 127.0.0.1:0 listener (another test file or process) can take the same
    // port number and answer this suite's requests instead of the target.
    await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
    targetPort = (target.address() as { port: number }).port;
  });
  afterEach(() => {
    db.close();
    target.close();
    rmSync(home, { recursive: true, force: true });
    if (savedHome === undefined) delete process.env["OPENRIG_HOME"];
    else process.env["OPENRIG_HOME"] = savedHome;
  });

  const auth = { Authorization: `Bearer ${BEARER}`, "Content-Type": "application/json" };

  it("keeps more than 20 concurrent local pairs pending without persisting credentials", async () => {
    const responses = await Promise.all(Array.from({ length: 25 }, (_, i) => app.request("/api/hosts/pair", {
      method: "POST", headers: auth,
      body: JSON.stringify({ url: `127.0.0.1:${targetPort}`, id: `peer-${i}` }),
    })));
    expect(responses.every((r) => r.status === 200)).toBe(true);
    expect(targetRequests).toBe(25);
    const pairs = await Promise.all(responses.map((r) => r.json() as Promise<{ pairId: string }>));
    expect(new Set(pairs.map((r) => r.pairId)).size).toBe(25);
    for (const pair of pairs) {
      expect(await (await app.request(`/api/hosts/pair/${pair.pairId}`, { headers: auth })).json())
        .toEqual({ status: "pending", code: "123456" });
    }
    expect(existsSync(join(home, "hosts.yaml"))).toBe(false);
    expect(existsSync(join(home, "secrets"))).toBe(false);
  });

  it("requires the local bearer for starting and polling a pair", async () => {
    for (const path of ["/api/hosts/pair", "/api/hosts/pair/unknown"]) {
      const response = await app.request(path, { method: path.endsWith("unknown") ? "GET" : "POST" });
      expect(response.status).toBe(401);
    }
    expect(targetRequests).toBe(0);
  });

  it.each([15, 61])("retains client TTL and grace pruning at %i minutes", async (minutes) => {
    const start = () => app.request("/api/hosts/pair", {
      method: "POST", headers: auth, body: JSON.stringify({ url: `127.0.0.1:${targetPort}` }),
    });
    const first = await start();
    expect(first.status).toBe(200);
    const { pairId } = await first.json() as { pairId: string };
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + minutes * 60 * 1000);
    try {
      expect((await start()).status).toBe(200);
      const calls = targetRequests;
      const poll = await app.request(`/api/hosts/pair/${pairId}`, { headers: auth });
      expect(poll.status).toBe(minutes === 15 ? 200 : 404);
      expect(await poll.json()).toMatchObject(minutes === 15 ? { status: "expired" } : { error: "pair_unknown" });
      expect(targetRequests).toBe(calls);
      expect(existsSync(join(home, "secrets"))).toBe(false);
    } finally { clock.mockRestore(); }
  });

  it("tells the target this machine's platform, and passes the address and audience its client gives, for the target's person to read", async () => {
    const started = await app.request("/api/hosts/pair", { method: "POST", headers: auth,
      body: JSON.stringify({ url: `127.0.0.1:${targetPort}`, id: "vps-paired", address: " https://home.example ", audience: "everyone who can open home's console" }) });
    expect(started.status).toBe(200);
    expect(pairBodies[0]).toMatchObject({ platform: process.platform, address: "https://home.example", audience: "everyone who can open home's console" });
    const plain = await app.request("/api/hosts/pair", { method: "POST", headers: auth, body: JSON.stringify({ url: `127.0.0.1:${targetPort}`, id: "vps-two" }) });
    expect(plain.status).toBe(200);
    expect(pairBodies[1]).toMatchObject({ platform: process.platform });
    expect(pairBodies[1]).not.toHaveProperty("address");
    expect(pairBodies[1]).not.toHaveProperty("audience");
  });

  it("approved walk: token file lands 0600 + registry entry via the writer twin", async () => {
    const started = await app.request("/api/hosts/pair", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ url: `127.0.0.1:${targetPort}`, id: "vps-paired" }),
    });
    expect(started.status).toBe(200);
    const { pairId, code } = await started.json() as { pairId: string; code: string };
    expect(code).toBe("123456");

    targetState = { status: "approved", token: "remote-bearer-value" };
    const done = await app.request(`/api/hosts/pair/${pairId}`, { headers: auth });
    const body = await done.json() as { status: string; entry: { id: string } };
    expect(body.status).toBe("approved");
    expect(body.entry.id).toBe("vps-paired");

    const tokenPath = join(home, "secrets", "host-vps-paired.token");
    expect(readFileSync(tokenPath, "utf8")).toBe("remote-bearer-value\n");
    expect(statSync(tokenPath).mode & 0o777).toBe(0o600);
    expect(existsSync(`${tokenPath}.paired`)).toBe(true);   // ownership recorded: Forget may remove this file, and only this kind`
    const yaml = readFileSync(join(home, "hosts.yaml"), "utf8");
    expect(yaml).toContain("vps-paired");
    expect(yaml).toContain(`bearer_file: ${tokenPath}`);
    expect(yaml).not.toContain("remote-bearer-value");
  });

  // A target behind a sign-in door admits only a request carrying its pass. The headers file is checked before the
  // target is contacted, read again for each request (the renewer may replace it), sent on the request and every poll (a redirect is
  // never followed with it), and kept on the paired entry.
  it("headersFile: the pass goes on the request and each poll (read each time), and the paired entry keeps the file", async () => {
    const file = join(home, "door.headers");
    writeFileSync(file, "Openrig-Door-Pass: pass-one\n", { mode: 0o600 });
    const started = await app.request("/api/hosts/pair", { method: "POST", headers: auth,
      body: JSON.stringify({ url: `127.0.0.1:${targetPort}`, id: "door-paired", headersFile: file }) });
    expect(started.status).toBe(200);
    const { pairId } = await started.json() as { pairId: string };
    writeFileSync(file, "Openrig-Door-Pass: pass-two\n");
    targetState = { status: "approved", token: "remote-bearer-value" };
    const done = await app.request(`/api/hosts/pair/${pairId}`, { headers: auth });
    expect(((await done.json()) as { status: string }).status).toBe("approved");
    expect(targetPasses).toEqual(["pass-one", "pass-two"]);
    expect(readFileSync(join(home, "hosts.yaml"), "utf8")).toContain(`headers_file: ${file}`);
  });

  it("headersFile: a relative path or a file that isn't Name: value lines is refused before the target is contacted; a redirect isn't followed", async () => {
    const start = (headersFile: string) => app.request("/api/hosts/pair", { method: "POST", headers: auth,
      body: JSON.stringify({ url: `127.0.0.1:${targetPort}`, id: "door-paired", headersFile }) });
    const rel = await start("door.headers");
    expect(rel.status).toBe(400); expect(await rel.json()).toMatchObject({ error: "pair_headers_invalid" });
    expect((await start(join(home, "missing.headers"))).status).toBe(400);
    const owned = join(home, "owned.headers"); writeFileSync(owned, "Authorization: Bearer x\n");
    expect((await start(owned)).status).toBe(400);
    expect(targetRequests).toBe(0);
    const ok = join(home, "ok.headers"); writeFileSync(ok, "Openrig-Door-Pass: p\n");
    targetRedirect = true;
    const redirected = await start(ok);
    expect(redirected.status).toBe(502); expect(await redirected.json()).toMatchObject({ error: "pair_target_redirected" });
    expect(existsSync(join(home, "hosts.yaml"))).toBe(false);
    expect(existsSync(join(home, "secrets"))).toBe(false);
  });

  it("denied walk: NOTHING persists (no token file, no registry entry)", async () => {
    const started = await app.request("/api/hosts/pair", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ url: `127.0.0.1:${targetPort}` }),
    });
    expect(started.status).toBe(200);
    const { pairId } = await started.json() as { pairId: string };

    targetState = { status: "denied" };
    const done = await app.request(`/api/hosts/pair/${pairId}`, { headers: auth });
    expect(((await done.json()) as { status: string }).status).toBe("denied");
    expect(existsSync(join(home, "hosts.yaml"))).toBe(false);
    expect(existsSync(join(home, "secrets"))).toBe(false);
  });

  // B1 fixback (guard code-review 2026-07-07): a failed pair must never
  // clobber or delete pre-existing credential/registry state, and must
  // fail BEFORE the target is ever contacted.
  it("B1: duplicate-id re-pair fails at PREFLIGHT — registry bytes, token contents and 0600 mode preserved; target NEVER contacted", async () => {
    const secretsDir = join(home, "secrets");
    const tokenPath = join(secretsDir, "host-vps-paired.token");
    mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
    writeFileSync(tokenPath, "live-credential\n", { mode: 0o600 });
    expect(daemonAddHostEntry({ id: "vps-paired", transport: "http", url: "http://old-target:7433", bearer_file: tokenPath }).ok).toBe(true);
    const yamlBefore = readFileSync(join(home, "hosts.yaml"), "utf8");

    const res = await app.request("/api/hosts/pair", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ url: `127.0.0.1:${targetPort}`, id: "vps-paired" }),
    });
    expect(res.status).toBe(400);
    const body = await res.json() as { error: string; message: string };
    expect(body.error).toBe("invalid_host_entry");
    expect(body.message).toContain("duplicate host id");

    expect(targetRequests).toBe(0);
    expect(readFileSync(join(home, "hosts.yaml"), "utf8")).toBe(yamlBefore);
    expect(readFileSync(tokenPath, "utf8")).toBe("live-credential\n");
    expect(statSync(tokenPath).mode & 0o777).toBe(0o600);
  });

  it("B1: a pre-existing token file at the derived path rejects the pair before target contact — file untouched", async () => {
    const secretsDir = join(home, "secrets");
    const tokenPath = join(secretsDir, "host-127-0-0-1.token");
    mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
    writeFileSync(tokenPath, "stale-but-not-ours-to-delete\n", { mode: 0o600 });

    const res = await app.request("/api/hosts/pair", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ url: `127.0.0.1:${targetPort}` }),
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("pair_token_path_exists");

    expect(targetRequests).toBe(0);
    expect(readFileSync(tokenPath, "utf8")).toBe("stale-but-not-ours-to-delete\n");
    expect(statSync(tokenPath).mode & 0o777).toBe(0o600);
    expect(existsSync(join(home, "hosts.yaml"))).toBe(false);
  });

  // rev1-r2 B1: path-bearing ids die at the registry-door preflight.
  it("rev1-r2 B1: a path-bearing id is rejected at POST /pair preflight; target never contacted", async () => {
    const res = await app.request("/api/hosts/pair", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ url: `127.0.0.1:${targetPort}`, id: "../escape" }),
    });
    expect(res.status).toBe(400);
    const body = await res.json() as { error: string; message: string };
    expect(body.error).toBe("invalid_host_entry");
    expect(body.message).toContain("not a valid host id");
    expect(targetRequests).toBe(0);
    expect(existsSync(join(home, "secrets"))).toBe(false);
  });

  // rev1-r2 B3: exclusive-create ("wx") — a token file appearing during
  // the approval wait is refused, never overwritten or deleted.
  it("rev1-r2 B3: a token file appearing during the approval wait → 409, winner's contents preserved", async () => {
    const started = await app.request("/api/hosts/pair", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ url: `127.0.0.1:${targetPort}`, id: "vps-mid" }),
    });
    expect(started.status).toBe(200);
    const { pairId } = await started.json() as { pairId: string };

    const tokenPath = join(home, "secrets", "host-vps-mid.token");
    mkdirSync(join(home, "secrets"), { recursive: true, mode: 0o700 });
    writeFileSync(tokenPath, "winner-credential\n", { mode: 0o600 });

    targetState = { status: "approved", token: "issued-bearer" };
    const done = await app.request(`/api/hosts/pair/${pairId}`, { headers: auth });
    expect(done.status).toBe(409);
    expect(((await done.json()) as { error: string }).error).toBe("pair_token_path_exists");
    expect(readFileSync(tokenPath, "utf8")).toBe("winner-credential\n");
    expect(statSync(tokenPath).mode & 0o777).toBe(0o600);
    expect(existsSync(`${tokenPath}.paired`)).toBe(false);   // not this pairing's file, so never marked as its own
    expect(existsSync(join(home, "hosts.yaml"))).toBe(false);
  });

  it("Forget preserves a person's replacement file at a formerly paired pathname", async () => {
    const started = await app.request("/api/hosts/pair", { method: "POST", headers: auth, body: JSON.stringify({ url: `127.0.0.1:${targetPort}`, id: "vps-replaced" }) });
    expect(started.status).toBe(200);
    const { pairId } = await started.json() as { pairId: string };
    targetState = { status: "approved", token: "issued-bearer" };
    const done = await app.request(`/api/hosts/pair/${pairId}`, { headers: auth });
    expect(done.status).toBe(200);
    const token = join(home, "secrets", "host-vps-replaced.token");
    expect(existsSync(`${token}.paired`)).toBe(true);
    renameSync(token, `${token}.original-preserved`);
    writeFileSync(token, "person-created-replacement\n", { mode: 0o600, flag: "wx" });
    const removed = await app.request("/api/hosts/remove", { method: "POST", headers: auth, body: JSON.stringify({ id: "vps-replaced" }) });
    expect(removed.status).toBe(200);
    expect(await removed.json()).not.toHaveProperty("tokenFileRemoved");
    expect(readFileSync(token, "utf8")).toBe("person-created-replacement\n");
    rmSync(token, { force: true }); rmSync(`${token}.original-preserved`, { force: true }); rmSync(`${token}.paired`, { force: true });
  });

  it("a pairing whose ownership marker can't be written isn't finished: its own token goes, nothing is added, and it says so", async () => {
    const started = await app.request("/api/hosts/pair", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ url: `127.0.0.1:${targetPort}`, id: "vps-nomark" }),
    });
    expect(started.status).toBe(200);
    const { pairId } = await started.json() as { pairId: string };
    const tokenPath = join(home, "secrets", "host-vps-nomark.token");
    mkdirSync(`${tokenPath}.paired`, { recursive: true });   // a directory where the marker goes: its write fails
    targetState = { status: "approved", token: "issued-bearer" };
    const done = await app.request(`/api/hosts/pair/${pairId}`, { headers: auth });
    expect(done.status).toBe(500);
    expect(((await done.json()) as { error: string }).error).toBe("pair_token_write_failed");
    expect(existsSync(tokenPath)).toBe(false);
    const yaml = existsSync(join(home, "hosts.yaml")) ? readFileSync(join(home, "hosts.yaml"), "utf8") : "";
    expect(yaml).not.toContain("vps-nomark");
    rmSync(`${tokenPath}.paired`, { recursive: true, force: true });
  });

  it("B1: add failure AFTER approval (preflight/add race) removes only the token THIS pairing created; the racing entry survives", async () => {
    const started = await app.request("/api/hosts/pair", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ url: `127.0.0.1:${targetPort}`, id: "vps-race" }),
    });
    expect(started.status).toBe(200);
    const { pairId } = await started.json() as { pairId: string };

    // The TOCTOU window preflight cannot close: a conflicting entry lands
    // during the approval wait. addHostEntry stays authoritative.
    expect(daemonAddHostEntry({ id: "vps-race", transport: "http", url: "http://racer:7433", bearer_env: "RACER_TOKEN" }).ok).toBe(true);
    const yamlBefore = readFileSync(join(home, "hosts.yaml"), "utf8");

    targetState = { status: "approved", token: "issued-bearer" };
    const done = await app.request(`/api/hosts/pair/${pairId}`, { headers: auth });
    expect(done.status).toBe(400);
    expect(((await done.json()) as { error: string }).error).toBe("invalid_host_entry");

    expect(readFileSync(join(home, "hosts.yaml"), "utf8")).toBe(yamlBefore);
    expect(existsSync(join(home, "secrets", "host-vps-race.token"))).toBe(false);
    expect(existsSync(join(home, "secrets", "host-vps-race.token.paired"))).toBe(false);
  });
});
