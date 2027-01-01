// The fleet inventory export (schema 1): this daemon and its registered machines, read through their own routes and sent
// whole to each enrolled account installation, with the account answering the way its connector route does.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync, writeFileSync, renameSync, chmodSync, mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { migrate } from "../src/db/migrate.js";
import { hostNoteName } from "../src/domain/hosts/machine-name.js";
import { NetworkBindingError, NetworkBindingStore, writePrivateToken, type NetworkBinding } from "../src/domain/network/network-bindings.js";
import { NetworkInstallationStore, networkInstallationKeyFile, type AccountFetch } from "../src/domain/network/network-installations.js";
import {
  buildFleetInventory, FleetInventoryExporter, INVENTORY_CAPS, loadInventoryRegistry,
  type FleetInventoryReadDeps, type InventorySnapshot,
} from "../src/domain/network/fleet-inventory.js";
import type { HostRegistryLoadResult } from "../src/domain/hosts/hosts-registry-reader.js";
import { Hono } from "hono";
import { RigRepository } from "../src/domain/rig-repository.js";
import { PodRepository } from "../src/domain/pod-repository.js";
import { networkRoutes } from "../src/routes/network.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const SELF = "host-primary";
const KEY = `oik1_cust_inst-1_${"k".repeat(43)}`;
const ACK = { accepted: true, schema: 1, refreshSeconds: 300, staleAfterSeconds: 900 };

let db: Database.Database;
let home: string;
let clock: number;
const now = () => new Date(clock);

beforeEach(() => {
  db = cloneAllMigrationsTestDb();
  home = mkdtempSync(join(tmpdir(), "openrig-fleet-inventory-"));
  clock = Date.parse("2026-12-03T19:00:00.000Z");
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); db.close(); rmSync(home, { recursive: true, force: true }); });

/** A seat row as `/api/rigs/:rigId/nodes` serves it, with the fields the account never gets beside the ones it does. */
function nodeRow(rig: string, i: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    nodeId: `${rig}-node-${i}`, rigId: rig, logicalId: `dev.impl${i}`, podId: `${rig}-pod-dev`, podNamespace: "dev", canonicalSessionName: `dev-impl${i}@${rig}`, runtime: "claude-code",
    nodeKind: "agent", sessionStatus: "running", activityState: { activity: "idle", display: "idle", needsInput: false },
    lastActivityAt: "2026-12-03T18:58:00.000Z", hostSelfId: null, cwd: "/home/person/work", tmuxAttachCommand: `tmux attach -t dev-impl${i}@${rig}`,
    latestError: "spawn failed at /home/person/secret", ...extra,
  };
}

type Rigs = Array<{ id: string; name: string; nodes: Array<Record<string, unknown>> }>;

/** A daemon's two routes over its rigs: `fail` names a rig whose seat read fails. */
function routes(rigs: Rigs, opts: { fail?: string; summaryStatus?: number } = {}) {
  return async (path: string): Promise<{ status: number; body: unknown }> => {
    if (path === "/api/rigs/summary") {
      return opts.summaryStatus ? { status: opts.summaryStatus, body: { error: "boom" } }
        : { status: 200, body: rigs.map((r) => ({ id: r.id, name: r.name, lifecycleState: "running", nodeCount: r.nodes.length })) };
    }
    const m = path.match(/^\/api\/rigs\/([^/?]+)\/nodes(?:\?[^/]*)?$/);
    const rig = m ? rigs.find((r) => r.id === decodeURIComponent(m[1]!)) : undefined;
    if (!rig) return { status: 404, body: { error: "not found" } };
    if (rig.id === opts.fail) return { status: 500, body: { error: "inventory failed" } };
    return { status: 200, body: rig.nodes };
  };
}

/** Registered http daemons by URL: each answers its routes, or fails the way a host can. */
function remote(hosts: Record<string, ((path: string) => Promise<{ status: number; body: unknown }>) | "down">): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    const answer = hosts[url.origin];
    if (!answer) throw new Error(`no route to ${url.origin}`);
    if (answer === "down") throw new TypeError("fetch failed: connect ECONNREFUSED");
    const res = await answer(url.pathname);
    return new Response(JSON.stringify(res.body), { status: res.status, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
}

const registry = (r: { hosts?: unknown[]; pullReceivers?: unknown[] }): HostRegistryLoadResult =>
  ({ ok: true, registry: { hosts: (r.hosts ?? []) as never, pullReceivers: (r.pullReceivers ?? []) as never } });

function readDeps(over: Partial<FleetInventoryReadDeps> = {}): FleetInventoryReadDeps {
  return {
    readLocal: routes([{ id: "rig-a", name: "lab", nodes: [nodeRow("rig-a", 1), nodeRow("rig-a", 2, { runtime: "terminal", nodeKind: "infrastructure" })] }]),
    loadRegistry: () => registry({}), activeBindings: () => [], selfHostId: () => SELF, now, timeoutMs: 500, ...over,
  };
}

/** The account's connector routes: the enroll exchange, the ownership read, and the inventory with a settable answer. */
class Account {
  readonly paths: string[] = [];
  readonly puts: Array<{ auth: string | undefined; body: InventorySnapshot; site: string }> = [];
  readonly studioReads: Array<{ url: string; method: string; auth: string | undefined; body: string | undefined }> = [];
  answer: () => { status: number; json: unknown; retryAfter?: string } = () => ({ status: 200, json: ACK });
  /** The inventory route can't be reached. */
  down = false;
  /** What the ownership read says: this machine is (true) or isn't (false) the network owner's own computer, an older
   *  account that doesn't say, a refusal's status, or no answer at all. */
  own: boolean | "unsaid" | "down" | number = true;
  /** The installation, and the network when the account names it, that an enroll answers. */
  enrollAs = "inst-1";
  enrollNetwork: { id: string; handle: string; label: string } | null = null;
  readonly fetch: AccountFetch = async (url, init) => {
    const path = new URL(url).pathname;
    this.paths.push(path);
    if (this.down && path === "/api/connector/inventory") throw new Error("connect ECONNREFUSED");
    if (path === "/api/connector/enroll") {
      return { status: 200, json: async () => ({ installation: { id: this.enrollAs, name: "lab" }, key: KEY, ...(this.enrollNetwork ? { network: this.enrollNetwork } : {}) }) };
    }
    if (path === "/api/connector/studio" && init.method === "GET") {
      this.studioReads.push({ url, method: init.method, auth: init.headers.Authorization, body: init.body });
      const own = this.own;
      if (own === "down") throw new Error("connect ECONNREFUSED");
      if (typeof own === "number") return { status: own, json: async () => ({ error: own === 401 ? "not_enrolled" : own === 403 ? "ended" : "unavailable" }) };
      return { status: 200, json: async () => ({ network: { id: "net-1", name: "Lab" }, ...(own === "unsaid" ? {} : { ownAccount: own }) }) };
    }
    if (path === "/api/connector/inventory" && init.method === "PUT") {
      this.puts.push({ auth: init.headers.Authorization, body: JSON.parse(init.body!) as InventorySnapshot, site: new URL(url).origin });
      const a = this.answer();
      return { status: a.status, json: async () => a.json, headers: { get: (name: string) => (name.toLowerCase() === "retry-after" ? a.retryAfter ?? null : null) } };
    }
    return { status: 404, json: async () => ({ error: "not_found" }) };
  };
}

async function enrolled(account: Account) {
  const store = new NetworkInstallationStore(db, home, { fetch: account.fetch, selfHostId: () => SELF, now, timeoutMs: 1000 });
  const installation = await store.enroll(new NetworkBindingStore(db, home), { code: "ec1.good", site: "https://account.example" });
  return { store, installation };
}

async function exporter(account: Account, over: Partial<FleetInventoryReadDeps> = {}) {
  const { store, installation } = await enrolled(account);
  const exp = new FleetInventoryExporter({ ...readDeps(over), installations: store });
  return { exp, store, installation };
}

it("sends one whole snapshot: this daemon and an http host read whole, an ssh host and a pull receiver listed unread, nothing private on the wire", async () => {
  const account = new Account();
  const box2 = routes([{ id: "rig-b", name: "build", nodes: [nodeRow("rig-b", 1, { hostSelfId: "host-box2" })] }]);
  const { exp } = await exporter(account, {
    loadRegistry: () => registry({
      hosts: [{ id: "box2", transport: "http", url: "http://10.0.0.2:7433", bearer_env: "BOX2_TOKEN" },
        { id: "box3", transport: "ssh", target: "10.0.0.3", hostId: "host-box3" }],
      pullReceivers: [{ id: "laptop", queue_delivery: "pull" }],
    }),
    env: { BOX2_TOKEN: "box2-secret-token" }, fetchImpl: remote({ "http://10.0.0.2:7433": box2 }),
  });
  await exp.round();

  expect(account.puts).toHaveLength(1);
  const { auth, body } = account.puts[0]!;
  expect(auth).toBe(`Bearer ${KEY}`);
  expect(body).toMatchObject({ schema: 1, instance: SELF, primary: SELF, generatedAt: "2026-12-03T19:00:00.000Z", coverage: { expected: 4, sent: 4, complete: 2 } });
  expect(body.origins.map((o) => [o.origin, o.registration, o.via, o.read, o.complete, o.why])).toEqual([
    [SELF, null, "self", "ok", true, null],
    ["host-box2", "box2", "http", "ok", true, null],
    ["host-box3", "box3", "ssh", "unsupported-transport", false, "unsupported_transport"],
    [null, "laptop", "pull", "unsupported-transport", false, "no_read_route"],
  ]);
  expect(body.origins[0]!.rigs).toEqual([{ rig: "rig-a", name: "lab", seats: [
    { node: "rig-a-node-1", seat: "dev-impl1@rig-a", logicalId: "dev.impl1", pod: "dev", kind: "agent", runtime: "claude-code", state: "running", activity: "idle", lastActivityAt: "2026-12-03T18:58:00.000Z" },
    { node: "rig-a-node-2", seat: "dev-impl2@rig-a", logicalId: "dev.impl2", pod: "dev", kind: "service", runtime: "terminal", state: "running", activity: "idle", lastActivityAt: "2026-12-03T18:58:00.000Z" },
  ] }]);
  expect(body.origins[2]).not.toHaveProperty("rigs");
  const wire = JSON.stringify(body);
  for (const secret of ["10.0.0.2", "10.0.0.3", "box2-secret-token", "BOX2_TOKEN", "/home/person", "tmux attach", "spawn failed", KEY]) expect(wire).not.toContain(secret);
  // Only the enroll, the ownership read and the inventory reached the account: no participant list, no seat enrolled.
  expect(account.paths).toEqual(["/api/connector/enroll", "/api/connector/studio", "/api/connector/inventory"]);
  expect(body.sharing).toBe("own");
  expect(exp.status().installations[0]).toMatchObject({ state: "accepted", lastAcceptedAt: "2026-12-03T19:00:00.000Z", nextAt: "2026-12-03T19:05:00.000Z",
    refreshSeconds: 300, staleAfterSeconds: 900, sent: { origins: 4, complete: 2, expected: 4, seats: 3 } });
});

// Each origin carries the name a person gave the machine, or null: never its registration id or host id, which stay in
// their own fields. A registered machine's name is its hosts.yaml note "name <label>" (the one reader, hostNoteName); this
// daemon's is its display name (host.name, else the operating system's).
it("names each origin as a person named the machine, or null, never by its id", async () => {
  const box2 = routes([{ id: "rig-b", name: "build", nodes: [nodeRow("rig-b", 1, { hostSelfId: "host-box2" })] }]);
  const hosts = [{ id: "box2", transport: "http", url: "http://10.0.0.2:7433", notes: "name Dev box; ssh dev@10.0.0.2" },
    { id: "box3", transport: "ssh", target: "10.0.0.3", hostId: "host-box3" },
    { id: "box4", transport: "ssh", target: "10.0.0.4", notes: "ssh ops@10.0.0.4" }];
  const pullReceivers = [{ id: "laptop", queue_delivery: "pull", notes: "name Ada's laptop" }];
  const named = await buildFleetInventory(readDeps({ loadRegistry: () => registry({ hosts, pullReceivers }),
    fetchImpl: remote({ "http://10.0.0.2:7433": box2 }), selfName: async () => "Core Builder B" }));
  if (!named.ok) throw new Error("not built");
  expect(named.snapshot.origins.map((o) => [o.registration, o.name])).toEqual([
    [null, "Core Builder B"], ["box2", "Dev box"], ["box3", null], ["box4", null], ["laptop", "Ada's laptop"]]);
  // No display name, or one that can't be read: null, not the host id.
  for (const selfName of [undefined, async () => null, async () => { throw new Error("settings unreadable"); }]) {
    const built = await buildFleetInventory(readDeps({ ...(selfName ? { selfName } : {}) }));
    if (!built.ok) throw new Error("not built");
    expect(built.snapshot.origins[0]).toMatchObject({ origin: SELF, name: null });
  }
});

it("reads a machine's name from its notes as Studio does: 'name <label>' up to 60 characters, plain text, else null", () => {
  expect(hostNoteName("name Dev box; ssh dev@10.0.0.2")).toBe("Dev box");
  expect(hostNoteName("ssh dev@10.0.0.2; name  Build VM ")).toBe("Build VM");
  expect(hostNoteName("ssh dev@10.0.0.2")).toBeNull();
  expect(hostNoteName("rename Dev box")).toBeNull();
  expect(hostNoteName(`name ${"x".repeat(61)}`)).toBeNull();
  expect(hostNoteName("name ")).toBeNull();
  expect(hostNoteName(undefined)).toBeNull();
});

it("an origin that couldn't be read whole is listed without rigs: a failed seat read is partial, a dead host unreachable, a refused bearer auth-failed", async () => {
  const fetchImpl = remote({
    "http://box2.example": routes([{ id: "rig-b", name: "b", nodes: [nodeRow("rig-b", 1)] }, { id: "rig-c", name: "c", nodes: [nodeRow("rig-c", 1)] }], { fail: "rig-c" }),
    "http://box3.example": "down",
    "http://box4.example": async () => ({ status: 401, body: { error: "unauthorized" } }),
    "http://box5.example": routes([], { summaryStatus: 500 }),
  });
  const built = await buildFleetInventory(readDeps({
    fetchImpl, readLocal: routes([{ id: "rig-a", name: "lab", nodes: [nodeRow("rig-a", 1), { logicalId: "no-node-id" }] }]),
    loadRegistry: () => registry({ hosts: ["box2", "box3", "box4", "box5"].map((id) => ({ id, transport: "http", url: `http://${id}.example`, hostId: `host-${id}` })) }),
  }));
  expect(built.ok).toBe(true);
  if (!built.ok) return;
  expect(built.snapshot.coverage).toEqual({ expected: 5, sent: 5, complete: 0 });
  expect(built.snapshot.origins.map((o) => [o.registration, o.read, o.complete, o.why, "rigs" in o])).toEqual([
    [null, "ok", false, "partial_read", false],
    ["box2", "ok", false, "partial_read", false],
    ["box3", "unreachable", false, "unreachable", false],
    ["box4", "auth-failed", false, "auth_failed", false],
    ["box5", "ok", false, "partial_read", false],
  ]);
});

it("over the caps, origins lose their rigs from the end, never seats within an origin", async () => {
  const many = (rig: string, n: number) => Array.from({ length: n }, (_, i) => nodeRow(rig, i));
  const built = await buildFleetInventory(readDeps({
    readLocal: routes([{ id: "rig-a", name: "lab", nodes: many("rig-a", 10) }]),
    fetchImpl: remote({
      "http://box2.example": routes([{ id: "rig-b", name: "b", nodes: many("rig-b", 600) }]),
      "http://box3.example": routes([{ id: "rig-c", name: "c", nodes: many("rig-c", 500) }]),
    }),
    loadRegistry: () => registry({ hosts: ["box2", "box3"].map((id) => ({ id, transport: "http", url: `http://${id}.example`, hostId: `host-${id}` })) }),
  }));
  if (!built.ok) throw new Error("not built");
  const [self, box2, box3] = built.snapshot.origins;
  expect([self!.complete, box2!.complete, box3!.complete]).toEqual([true, true, false]);
  expect(box3).toMatchObject({ read: "ok", why: "over_cap" });
  expect(box3).not.toHaveProperty("rigs");
  expect(box2!.rigs![0]!.seats).toHaveLength(600);
  expect(built.seats).toBe(610);
  expect(built.seats).toBeLessThanOrEqual(INVENTORY_CAPS.seats);
  expect(built.bytes).toBeLessThanOrEqual(INVENTORY_CAPS.bytes);
  expect(built.snapshot.coverage).toEqual({ expected: 3, sent: 3, complete: 2 });
});

it("the registration list: no hosts.yaml is an empty list, one that can't be read sends nothing, and an entry naming this daemon is listed once", async () => {
  expect(loadInventoryRegistry(join(home, "absent.yaml"))).toEqual({ ok: true, registry: { hosts: [], pullReceivers: [] } });
  const broken = join(home, "hosts.yaml");
  writeFileSync(broken, "hosts: [unterminated");
  expect(loadInventoryRegistry(broken).ok).toBe(false);

  const account = new Account();
  const { exp } = await exporter(account, { loadRegistry: () => loadInventoryRegistry(broken) });
  await exp.round();
  // A snapshot of this daemon alone would read as every other machine deregistered.
  expect(account.puts).toHaveLength(0);
  expect(exp.status()).toMatchObject({ lastRound: { skipped: "registry_unreadable" }, installations: [{ state: "unavailable", reason: "registry_unreadable" }] });

  const built = await buildFleetInventory(readDeps({ loadRegistry: () => registry({ hosts: [
    { id: "me", transport: "http", url: "http://127.0.0.1:7433", hostId: SELF }, { id: "local", transport: "ssh", target: "localhost" },
    { id: "box3", transport: "ssh", target: "box3" }] }) }));
  if (!built.ok) throw new Error("not built");
  expect(built.snapshot.origins.map((o) => o.registration)).toEqual([null, "box3"]);
  expect(built.snapshot.coverage.expected).toBe(2);
});

it("each answer the account can give: the cadence with its floor, older_than_stored, unsupported, refusals, a 429 waits, a 401 stops until enrolled again", async () => {
  const account = new Account();
  const { exp, installation } = await exporter(account);
  const state = () => exp.status().installations[0]!;
  const roundAt = async (iso: string) => { clock = Date.parse(iso); await exp.round(); };

  account.answer = () => ({ status: 200, json: { ...ACK, refreshSeconds: 10 } });
  await roundAt("2026-12-03T19:00:00.000Z");
  expect(state()).toMatchObject({ state: "accepted", refreshSeconds: 60, nextAt: "2026-12-03T19:01:00.000Z" });
  await roundAt("2026-12-03T19:00:30.000Z");
  expect(account.puts).toHaveLength(1);

  account.answer = () => ({ status: 200, json: { accepted: false, reason: "older_than_stored" } });
  await roundAt("2026-12-03T19:01:00.000Z");
  expect(state()).toMatchObject({ state: "older", reason: "older_than_stored", nextAt: "2026-12-03T19:02:00.000Z" });

  for (const [answer, reason] of [[{ status: 404, json: { error: "not_found" } }, "not_found"], [{ status: 200, json: { ok: true } }, "unexpected_ack"],
    [{ status: 200, json: { accepted: true, schema: 2, refreshSeconds: 300, staleAfterSeconds: 900 } }, "unexpected_ack"]] as const) {
    account.answer = () => answer;
    clock += 3_600_000;
    await exp.round();
    expect(state()).toMatchObject({ state: "unsupported", reason, nextAt: new Date(clock + 3_600_000).toISOString() });
  }

  for (const [status, reason] of [[400, "bad_schema"], [413, "too_large"], [503, "http_503"]] as const) {
    account.answer = () => ({ status, json: status === 503 ? { message: "down" } : { error: reason } });
    clock += 3_600_000;
    await exp.round();
    expect(state()).toMatchObject({ state: status === 503 ? "unavailable" : "refused", reason, nextAt: new Date(clock + 60_000).toISOString() });
  }

  account.answer = () => ({ status: 429, json: { error: "too_soon" }, retryAfter: "120" });
  clock += 3_600_000;
  await exp.round();
  expect(state()).toMatchObject({ state: "throttled", reason: "too_soon", nextAt: new Date(clock + 120_000).toISOString() });
  account.answer = () => ({ status: 429, json: { error: "too_soon" } });
  clock += 120_000;
  await exp.round();
  expect(state()).toMatchObject({ state: "throttled", nextAt: new Date(clock + 30_000).toISOString() });

  account.answer = () => ({ status: 401, json: { error: "not_enrolled" } });
  clock += 30_000;
  await exp.round();
  expect(state()).toMatchObject({ state: "stopped", reason: "not_enrolled", nextAt: null });
  const sent = account.puts.length;
  clock += 86_400_000;
  await exp.round();
  exp.kick();
  await exp.round();
  expect(account.puts).toHaveLength(sent);

  // Enrolled again (the account's installation changes): sending starts afresh.
  db.prepare("UPDATE network_installations SET installation_id = 'inst-2' WHERE id = ?").run(installation.id);
  account.answer = () => ({ status: 200, json: ACK });
  await exp.round();
  expect(account.puts).toHaveLength(sent + 1);
  expect(state()).toMatchObject({ state: "accepted" });
});

it("an account that can't be reached never throws out of the round: it's recorded, and tried again at the next refresh", async () => {
  const account = new Account();
  const { exp } = await exporter(account);
  account.down = true;
  await exp.round();
  expect(exp.status().installations[0]).toMatchObject({ state: "unavailable", reason: "account_unavailable", nextAt: "2026-12-03T19:05:00.000Z" });
  account.down = false;
  clock += 300_000;
  await exp.round();
  expect(exp.status().installations[0]).toMatchObject({ state: "accepted" });
  expect(account.puts).toHaveLength(1);
});

it("works with no participant at all, and a seat connected through an enrollment carries its network and name; a --hub binding, or one whose network the hub hasn't said, carries none", async () => {
  // Each seat's binding: its address on the network (pod-seat@rig@location), the name it's listed as (its own session
  // name), and the network the hub said it's on, when it has.
  const binding = (nodeId: string, local: string, installationId: string | null, networkId: string | null) =>
    ({ nodeId, hubSeat: `${local}@${SELF}`, networkId, installationId, accountInstallationId: installationId ? "inst-1" : null, participantName: local, state: "active" }) as unknown as NetworkBinding;
  const built = await buildFleetInventory(readDeps({
    readLocal: routes([{ id: "rig-a", name: "lab", nodes: [nodeRow("rig-a", 1), nodeRow("rig-a", 2), nodeRow("rig-a", 3)] }]),
    activeBindings: () => [binding("rig-a-node-1", "dev-impl1@rig-a", "neti-0123456789abcdef0123", "net7f3a9c"), binding("rig-a-node-2", "dev-impl2@rig-a", null, "net7f3a9c"),
      binding("rig-a-node-3", "dev-impl3@rig-a", "neti-0123456789abcdef0123", null)],
  }));
  if (!built.ok) throw new Error("not built");
  const seats = built.snapshot.origins[0]!.rigs![0]!.seats;
  // The network is the binding's own network id, never read from the address.
  expect(seats[0]!.participant).toEqual({ network: "net7f3a9c", name: "dev-impl1@rig-a" });
  expect(seats[1]).not.toHaveProperty("participant");
  expect(seats[2]).not.toHaveProperty("participant");

  const account = new Account();
  const { exp } = await exporter(account);
  await exp.round();
  expect(account.puts[0]!.body.origins[0]!.rigs![0]!.seats.every((s) => !("participant" in s))).toBe(true);
  expect(account.paths).not.toContain("/api/connector/identities");
});

it("reads this daemon through its own routes in process: the real app's rig summary and seat rows, through its middleware", async () => {
  const full = createFullTestDb();
  try {
    const { app, rigRepo } = createTestApp(full);
    const rig = rigRepo.createRig("lab");
    rigRepo.addNode(rig.id, "impl", { runtime: "claude-code" });
    rigRepo.addNode(rig.id, "term", { runtime: "terminal" });
    const built = await buildFleetInventory(readDeps({
      readLocal: async (path) => { const res = await app.request(path); return { status: res.status, body: await res.json() }; },
    }));
    if (!built.ok) throw new Error("not built");
    const self = built.snapshot.origins[0]!;
    expect(self).toMatchObject({ origin: SELF, via: "self", read: "ok", complete: true, why: null });
    const seats = self.rigs!.find((r) => r.rig === rig.id)!.seats;
    expect(seats.map((s) => [s.logicalId, s.kind, s.runtime, s.state])).toEqual(expect.arrayContaining([
      ["impl", "agent", "claude-code", null], ["term", "service", "terminal", null]]));
    expect(seats).toHaveLength(2);
  } finally { full.close(); }
});

it("the network routes: status carries the export's view, and an enroll asks for a send soon", async () => {
  const account = new Account();
  const kicks: string[] = [];
  const view = { running: true, lastRound: null, installations: [] };
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("rigRepo" as never, new RigRepository(db) as never);
    c.set("fleetInventory" as never, { status: () => view, kick: (id: string) => { kicks.push(id); } } as never);
    await next();
  });
  app.route("/api/network", networkRoutes({ home, accountFetch: account.fetch, selfHostId: () => SELF, accountTimeoutMs: 1000, osDisplayName: async () => null }));
  const enroll = await app.request("/api/network/installations", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code: "ec1.good", site: "https://account.example" }) });
  expect(enroll.status).toBe(201);
  expect(kicks).toEqual([(await enroll.json() as { id: string }).id]);
  expect(((await (await app.request("/api/network/bindings")).json()) as { inventory: unknown }).inventory).toEqual(view);
});

it("with no enrollment it makes no call at all", async () => {
  let reads = 0;
  const exp = new FleetInventoryExporter({
    ...readDeps({ readLocal: async () => { reads++; return { status: 200, body: [] }; } }),
    installations: { list: () => [], putInventory: async () => { throw new Error("must not send"); }, ownAccount: async () => { throw new Error("must not ask"); } },
  });
  exp.kick();
  await exp.round();
  expect(reads).toBe(0);
  expect(exp.status()).toEqual({ running: false, lastRound: null, installations: [] });
});

it("each seat carries its pod from the daemon's record, never read from a name", async () => {
  const pod = (id: string, i: number, podNamespace: string | null, logicalId: string) =>
    nodeRow("rig-a", i, { nodeId: id, podNamespace, logicalId, canonicalSessionName: `${logicalId.replace(".", "-")}@lab` });
  const nodes = [pod("n1", 1, "zeta", "zeta.lead"), pod("n2", 2, "alpha", "alpha.qa"), pod("n3", 3, null, "helper"),
    pod("n4", 4, null, "dev.impl"), pod("n5", 5, "other", "dev.qa")];
  const built = await buildFleetInventory(readDeps({ readLocal: routes([{ id: "rig-a", name: "lab", nodes }]) }));
  if (!built.ok) throw new Error("not built");
  // The daemon's list order is kept as it is; a logical id that only looks like a pod's isn't read as one.
  expect(built.snapshot.origins[0]!.rigs![0]!.seats.map((s) => [s.node, s.pod, s.logicalId])).toEqual([
    ["n1", "zeta", "zeta.lead"], ["n2", "alpha", "alpha.qa"], ["n3", null, "helper"], ["n4", null, "dev.impl"], ["n5", "other", "dev.qa"]]);
  expect(built.snapshot.origins[0]!.rigs![0]!.seats[0]).not.toHaveProperty("member");
});

it("an older daemon's seat rows without a pod still read whole, each seat in no pod", async () => {
  const old = nodeRow("rig-b", 1, { logicalId: "dev.impl1" });
  delete old.podNamespace;
  const built = await buildFleetInventory(readDeps({ readLocal: routes([{ id: "rig-b", name: "b", nodes: [old] }]) }));
  if (!built.ok) throw new Error("not built");
  const origin = built.snapshot.origins[0]!;
  expect(origin).toMatchObject({ complete: true, why: null });
  expect(origin.rigs![0]!.seats[0]).toMatchObject({ logicalId: "dev.impl1", pod: null });
});

it("the real daemon's seat rows give each seat its pod, and a seat in no pod none", async () => {
  const full = createFullTestDb();
  try {
    const { app, rigRepo } = createTestApp(full);
    const pods = new PodRepository(full);
    const rig = rigRepo.createRig("lab");
    const zeta = pods.createPod(rig.id, "zeta", "Zeta");
    rigRepo.addNode(rig.id, "zeta.lead", { runtime: "claude-code", podId: zeta.id });
    rigRepo.addNode(rig.id, "helper", { runtime: "claude-code" });
    const built = await buildFleetInventory(readDeps({
      readLocal: async (path) => { const res = await app.request(path); return { status: res.status, body: await res.json() }; },
    }));
    if (!built.ok) throw new Error("not built");
    const seats = built.snapshot.origins[0]!.rigs!.find((r) => r.rig === rig.id)!.seats;
    expect(seats.map((s) => [s.logicalId, s.pod]).sort()).toEqual([["helper", null], ["zeta.lead", "zeta"]]);
  } finally { full.close(); }
});

it("measures the snapshot on a realistic fleet: 48 and 1,000 seats", async () => {
  const fleet = (seats: number) => {
    const rigs: Rigs = [];
    for (let r = 0; r * 12 < seats; r++) {
      rigs.push({ id: `01M3E3V511X3WG2A8D9GXEJT${String(r).padStart(2, "0")}`, name: `rig-${r}`,
        nodes: Array.from({ length: Math.min(12, seats - r * 12) }, (_, i) => nodeRow(`01M3E3V511X3WG2A8D9GXEJT${String(r).padStart(2, "0")}`, i, {
          nodeId: `01M3E3V513RN8Z45GBB0MT${String(r).padStart(2, "0")}${String(i).padStart(2, "0")}`, logicalId: `dev${r}.impl${i}`, podNamespace: `dev${r}`,
          canonicalSessionName: `dev${r}-impl${i}@example-project` })) });
    }
    return rigs;
  };
  const sizes: Record<number, { bytes: number; perSeat: number }> = {};
  for (const seats of [48, 1000]) {
    const built = await buildFleetInventory(readDeps({ readLocal: routes(fleet(seats)) }));
    if (!built.ok) throw new Error("not built");
    expect(built.seats).toBe(seats);
    sizes[seats] = { bytes: built.bytes, perSeat: Math.round(built.bytes / seats) };
  }
  console.log(`fleet inventory size: ${JSON.stringify(sizes)}`);
  expect(sizes[1000]!.bytes).toBeLessThanOrEqual(INVENTORY_CAPS.bytes);
});


function latch() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

for (const kind of ["unreadable parent", "dangling registry link"]) {
  // Root can read chmod-0 directories; this physical permission case needs an unprivileged Unix process.
  const privileged = (process.getuid?.() ?? 0) === 0;
  it.skipIf(kind === "unreadable parent" && privileged)(`registry classification preserves unavailable data: ${kind}`, () => {
    const dir = join(home, "registry");
    mkdirSync(dir);
    const file = join(dir, "hosts.yaml");
    if (kind === "dangling registry link") symlinkSync(join(home, "absent-target"), file);
    else { writeFileSync(file, "hosts: []"); chmodSync(dir, 0); }
    let result;
    try { result = loadInventoryRegistry(file); }
    finally { chmodSync(dir, 0o700); }
    expect(result.ok).toBe(false);
  });
}

it("a stalled local inventory read finishes as partial within its origin budget", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(clock));
  const finish = latch();
  const pending = buildFleetInventory(readDeps({
    originBudgetMs: 50,
    readLocal: async () => { await finish.promise; return { status: 200, body: [] }; },
  }));
  await vi.advanceTimersByTimeAsync(51);
  const observed = await Promise.race([pending, Promise.resolve(null)]);
  finish.release();
  await pending;
  expect(observed).not.toBeNull();
  if (!observed?.ok) throw new Error("snapshot not built");
  expect(observed.snapshot.origins[0]).toMatchObject({ read: "ok", complete: false, why: "partial_read" });
});

it("a final seat read that finishes after its origin budget is never authoritative", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(clock));
  const built = await buildFleetInventory(readDeps({
    originBudgetMs: 50,
    readLocal: async (path) => {
      if (path === "/api/rigs/summary") return { status: 200, body: [{ id: "r", name: "r" }] };
      await vi.advanceTimersByTimeAsync(51);
      return { status: 200, body: [nodeRow("r", 1)] };
    },
  }));
  if (!built.ok) throw new Error("snapshot not built");
  expect(built.snapshot.origins[0]).toMatchObject({ read: "ok", complete: false, why: "partial_read" });
  expect(built.snapshot.origins[0]).not.toHaveProperty("rigs");
});

it("an enrollment wake preserves another installation's required retry delay", async () => {
  const account = new Account();
  const { exp, store, installation } = await exporter(account);
  account.answer = () => ({ status: 429, json: { reason: "too_soon" }, retryAfter: "120" });
  await exp.round();
  const nextAt = exp.status().installations.find((s) => s.installation === installation.id)!.nextAt;
  await store.enroll(new NetworkBindingStore(db, home), { code: "other", site: "https://second.example" });
  account.answer = () => ({ status: 200, json: ACK });
  exp.kick();
  await exp.round();
  expect(exp.status().installations.find((s) => s.installation === installation.id)).toMatchObject({ state: "throttled", nextAt });
  expect(account.puts).toHaveLength(2);
});

it("retry delays and accepted times start when the account answers", async () => {
  const account = new Account();
  const { exp } = await exporter(account);
  const startedAt = new Date(clock).toISOString();
  account.answer = () => { clock += 20_000; return { status: 429, json: { reason: "too_soon" }, retryAfter: "120" }; };
  await exp.round();
  expect(exp.status().installations[0]).toMatchObject({
    state: "throttled", lastSentAt: startedAt, nextAt: new Date(clock + 120_000).toISOString(),
  });
  clock += 120_000;
  account.answer = () => { clock += 20_000; return { status: 200, json: ACK }; };
  await exp.round();
  expect(exp.status().installations[0]).toMatchObject({
    state: "accepted", lastAcceptedAt: new Date(clock).toISOString(), nextAt: new Date(clock + 300_000).toISOString(),
  });
});

it("the byte cap includes the final coverage count", async () => {
  const all = Array.from({ length: 10 }, (_, r) => ({
    id: "r" + r, name: "rig-" + r, nodes: Array.from({ length: 100 }, (_, i) => nodeRow("r" + r, i)),
  }));
  const read = readDeps({
    readLocal: routes([all[0]!]),
    fetchImpl: remote(Object.fromEntries(all.slice(1).map((rig, i) => ["http://box" + i + ".test", routes([rig])]))),
    loadRegistry: () => registry({ hosts: all.slice(1).map((_, i) => ({ id: "box" + i, hostId: "host-box" + i, transport: "http", url: "http://box" + i + ".test" })) }),
  });
  const first = await buildFleetInventory(read);
  if (!first.ok) throw new Error("snapshot not built");
  let extra = INVENTORY_CAPS.bytes + 1 - first.bytes;
  expect(extra).toBeGreaterThan(0);
  for (const rig of all) for (const row of rig.nodes) {
    const n = Math.min(extra, 80);
    row.canonicalSessionName = String(row.canonicalSessionName) + "x".repeat(n);
    extra -= n;
  }
  expect(extra).toBe(0);
  const built = await buildFleetInventory(read);
  if (!built.ok) throw new Error("snapshot not built");
  expect(built.bytes).toBeLessThanOrEqual(INVENTORY_CAPS.bytes);
  expect(built.snapshot.origins.at(-1)).toMatchObject({ read: "ok", complete: false, why: "over_cap" });
});

it("an enrollment wake during a send leaves one timer and stop clears it", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(clock));
  const account = new Account();
  const { installation } = await enrolled(account);
  const started = latch(), finish = latch();
  const exp = new FleetInventoryExporter({
    ...readDeps(),
    installations: {
      list: () => [installation],
      putInventory: async () => { started.release(); await finish.promise; return { status: 200, body: ACK, retryAfterSeconds: null }; },
      ownAccount: async () => ({ ownAccount: true, reason: null }),
    },
  }, { startDelayMs: 10, tickMs: 1000 });
  exp.start();
  await vi.advanceTimersByTimeAsync(10);
  await started.promise;
  exp.kick();
  await vi.advanceTimersByTimeAsync(0);
  finish.release();
  await vi.advanceTimersByTimeAsync(0);
  const timers = vi.getTimerCount();
  await exp.stop();
  const remaining = vi.getTimerCount();
  expect(timers).toBe(1);
  expect(remaining).toBe(0);
});


it.each([false, true])("an accepted key recovery resumes its own stopped inventory (earlier send pending: %s)", async (pendingSend) => {
  const account = new Account();
  const entered = latch(), finish = latch();
  if (pendingSend) {
    const original = account.fetch;
    Object.defineProperty(account, "fetch", { value: async (url: string, init: Parameters<AccountFetch>[1]) => {
      const answer = await original(url, init);
      if (new URL(url).pathname === "/api/connector/inventory" && init.headers.Authorization !== "Bearer " + KEY) {
        entered.release();
        await finish.promise;
      }
      return answer;
    } });
  }
  const { exp, installation } = await exporter(account);
  // No identities delivery has occurred: the same-code retry may renew this same account installation.
  const keyFile = networkInstallationKeyFile(home, installation.id);
  renameSync(keyFile, keyFile + ".fixture-before");
  writePrivateToken(keyFile, "stale-test-key");
  account.answer = () => account.puts.at(-1)?.auth === "Bearer " + KEY
    ? { status: 200, json: ACK } : { status: 401, json: { reason: "not_enrolled" } };
  const earlier = exp.round();
  if (pendingSend) await entered.promise;
  else await earlier;

  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("rigRepo" as never, new RigRepository(db) as never);
    c.set("fleetInventory" as never, exp as never);
    await next();
  });
  app.route("/api/network", networkRoutes({ home, accountFetch: account.fetch, selfHostId: () => SELF, accountTimeoutMs: 1000, osDisplayName: async () => null }));
  const response = await app.request("/api/network/installations", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code: "ec1.good", site: "https://account.example", replace: true }),
  });
  // This returns before the earlier slow inventory answer: native enrollment never waits on the exporter.
  expect(response.status).toBe(201);
  const renewed = await response.json() as { id: string; installationId: string };
  expect(renewed).toMatchObject({ id: installation.id, installationId: installation.installationId });
  finish.release();
  await earlier;
  await exp.round();
  expect(exp.status().installations[0]).toMatchObject({ state: "accepted" });
  expect(account.puts).toHaveLength(2);
});

it("each enrollment's copy carries participants only for seats bound through it, matched by enrollment and account installation, never by network id", async () => {
  const account = new Account();
  const { store, installation: a } = await enrolled(account);
  const b = await store.enroll(new NetworkBindingStore(db, home), { code: "second", site: "https://second.example" });
  const seatsRigs = [{ id: "rig-a", name: "lab", nodes: [nodeRow("rig-a", 1), nodeRow("rig-a", 2), nodeRow("rig-a", 3)] }];
  // Both networks have the same id string, and both enrollments the same account installation id: only the binding's
  // own enrollment decides. node-3's binding is from an account installation that enrollment no longer has.
  const binding = (nodeId: string, name: string, installationId: string, accountInstallationId: string) =>
    ({ nodeId, hubSeat: `${name}@${SELF}`, networkId: "net42", installationId, accountInstallationId, participantName: name, state: "active" }) as unknown as NetworkBinding;
  const exp = new FleetInventoryExporter({ ...readDeps({ readLocal: routes(seatsRigs), activeBindings: () => [
    binding("rig-a-node-1", "dev-alpha@lab", a.id, a.installationId), binding("rig-a-node-2", "dev-beta@lab", b.id, b.installationId),
    binding("rig-a-node-3", "dev-gamma@lab", a.id, "inst-old")] }), installations: store });
  await exp.round();

  expect(account.puts.map((p) => p.site).sort()).toEqual(["https://account.example", "https://second.example"]);
  const copy = (site: string) => account.puts.find((p) => p.site === site)!.body;
  const participants = (body: InventorySnapshot) => body.origins[0]!.rigs![0]!.seats.map((s) => s.participant ?? null);
  expect(participants(copy("https://account.example"))).toEqual([{ network: "net42", name: "dev-alpha@lab" }, null, null]);
  expect(participants(copy("https://second.example"))).toEqual([null, { network: "net42", name: "dev-beta@lab" }, null]);
  // Apart from participants the copies are identical: every seat, state, origin and count.
  const strip = (body: InventorySnapshot) => JSON.stringify(body, (k, v) => (k === "participant" ? undefined : v));
  expect(strip(copy("https://account.example"))).toBe(strip(copy("https://second.example")));
  expect(copy("https://second.example").origins[0]!.rigs![0]!.seats).toHaveLength(3);
});

it("two enrollments at one account site each get their own copy, with their own key and participants, and ending one leaves the other sending", async () => {
  const site = "https://account.example";
  const codes: Record<string, { id: string; key: string; network: { id: string; handle: string; label: string } }> = {
    "ec1.alpha": { id: "inst-a", key: `oik1_cust_inst-a_${"a".repeat(43)}`, network: { id: "netalpha", handle: "hhalpha", label: "Alpha" } },
    "ec1.beta": { id: "inst-b", key: `oik1_cust_inst-b_${"b".repeat(43)}`, network: { id: "netbeta", handle: "hhbeta", label: "Beta" } },
  };
  const puts: Array<{ auth: string | undefined; body: InventorySnapshot }> = [];
  const fetch: AccountFetch = async (url, init) => {
    const path = new URL(url).pathname;
    if (path === "/api/connector/enroll") {
      const e = codes[(JSON.parse(init.body) as { code: string }).code]!;
      return { status: 200, json: async () => ({ installation: { id: e.id, name: "lab" }, key: e.key, network: e.network }) };
    }
    // Both networks are this machine's person's own, so each copy goes without a choice.
    if (path === "/api/connector/studio") return { status: 200, json: async () => ({ network: { id: "x", name: "x" }, ownAccount: true }) };
    if (path === "/api/connector/inventory" && init.method === "PUT") {
      puts.push({ auth: init.headers.Authorization, body: JSON.parse(init.body!) as InventorySnapshot });
      return { status: 200, json: async () => ACK, headers: { get: () => null } };
    }
    return { status: 404, json: async () => ({ error: "not_found" }) };
  };
  const store = new NetworkInstallationStore(db, home, { fetch, selfHostId: () => SELF, now, timeoutMs: 1000 });
  const bindings = new NetworkBindingStore(db, home);
  const alpha = await store.enroll(bindings, { code: "ec1.alpha", site });
  const beta = await store.enroll(bindings, { code: "ec1.beta", site });
  // Two active enrollments at the one site, each with its own account installation.
  expect(store.list().map((i) => i.installationId).sort()).toEqual(["inst-a", "inst-b"]);
  expect([...new Set(store.list().map((i) => new URL(i.site).origin))]).toEqual([site]);

  const seatsRigs = [{ id: "rig-a", name: "lab", nodes: [nodeRow("rig-a", 1), nodeRow("rig-a", 2)] }];
  const binding = (nodeId: string, name: string, network: string, installationId: string, accountInstallationId: string) =>
    ({ nodeId, hubSeat: `${name}@${SELF}`, networkId: network, installationId, accountInstallationId, participantName: name, state: "active" }) as unknown as NetworkBinding;
  const exp = new FleetInventoryExporter({ ...readDeps({ readLocal: routes(seatsRigs), activeBindings: () => [
    binding("rig-a-node-1", "dev-alpha@lab", "netalpha", alpha.id, alpha.installationId),
    binding("rig-a-node-2", "dev-beta@lab", "netbeta", beta.id, beta.installationId)] }), installations: store });

  await exp.round();
  // One copy per enrollment, each sent with that enrollment's own key, at the same site.
  expect(puts.map((p) => p.auth).sort()).toEqual([`Bearer ${codes["ec1.alpha"]!.key}`, `Bearer ${codes["ec1.beta"]!.key}`]);
  const copy = (key: string) => puts.find((p) => p.auth === `Bearer ${key}`)!.body;
  const participants = (body: InventorySnapshot) => body.origins[0]!.rigs![0]!.seats.map((s) => s.participant ?? null);
  expect(participants(copy(codes["ec1.alpha"]!.key))).toEqual([{ network: "netalpha", name: "dev-alpha@lab" }, null]);
  expect(participants(copy(codes["ec1.beta"]!.key))).toEqual([null, { network: "netbeta", name: "dev-beta@lab" }]);

  // Ending one enrollment leaves the other one sending on its own cadence.
  await store.unenroll(bindings, alpha.id);
  expect(store.list().map((i) => i.id)).toEqual([beta.id]);
  puts.length = 0;
  clock += (ACK.refreshSeconds + 1) * 1000;
  await exp.round();
  expect(puts.map((p) => p.auth)).toEqual([`Bearer ${codes["ec1.beta"]!.key}`]);
  expect(participants(puts[0]!.body)).toEqual([null, { network: "netbeta", name: "dev-beta@lab" }]);
});

it("a registration whose address answers as another machine isn't read as that registration, and an alias of this daemon is listed once", async () => {
  const other = routes([{ id: "rig-x", name: "x", nodes: [nodeRow("rig-x", 1, { hostSelfId: "host-b" })] }]);
  const me = routes([{ id: "rig-a", name: "lab", nodes: [nodeRow("rig-a", 1, { hostSelfId: SELF })] }]);
  const built = await buildFleetInventory(readDeps({
    fetchImpl: remote({ "http://box2.test": other, "http://alias.test": me }),
    loadRegistry: () => registry({ hosts: [
      { id: "box2", hostId: "host-a", transport: "http", url: "http://box2.test" },
      { id: "alias", transport: "http", url: "http://alias.test" },
    ] }),
  }));
  if (!built.ok) throw new Error("not built");
  expect(built.snapshot.origins.map((o) => [o.origin, o.registration, o.read, o.complete, o.why, "rigs" in o])).toEqual([
    [SELF, null, "ok", true, null, true],
    ["host-a", "box2", "ok", false, "partial_read", false],
  ]);
  expect(built.snapshot.coverage).toEqual({ expected: 2, sent: 2, complete: 1 });
});

it("registrations alone over the byte cap send nothing, and say why", async () => {
  const account = new Account();
  const { exp } = await exporter(account, { loadRegistry: () => registry({ pullReceivers: [{ id: "p".repeat(260_000) }] }) });
  await exp.round();
  expect(account.puts).toHaveLength(0);
  expect(exp.status()).toMatchObject({ lastRound: { skipped: "too_large" }, installations: [{ state: "unavailable", reason: "too_large" }] });
});

it("an enrollment replaced while the round read its machines isn't sent the old one's answer; the new one goes next round", async () => {
  const account = new Account();
  let replaced = false;
  const { exp, installation } = await exporter(account, { readLocal: async (path) => {
    if (!replaced) { replaced = true; db.prepare("UPDATE network_installations SET installation_id = 'inst-2' WHERE id = ?").run(installation.id); }
    return routes([{ id: "rig-a", name: "lab", nodes: [nodeRow("rig-a", 1)] }])(path);
  } });
  await exp.round();
  expect(account.puts).toHaveLength(0);
  expect(exp.status().installations[0]).toMatchObject({ state: "pending" });
  await exp.round();
  expect(account.puts).toHaveLength(1);
  expect(exp.status().installations[0]).toMatchObject({ state: "accepted" });
});

it("an account's very long refreshSeconds is held to a day, so the next send stays a real time", async () => {
  const account = new Account();
  const { exp } = await exporter(account);
  account.answer = () => ({ status: 200, json: { ...ACK, refreshSeconds: 1e13 } });
  await exp.round();
  expect(exp.status().installations[0]).toMatchObject({ state: "accepted", refreshSeconds: 86_400, nextAt: new Date(clock + 86_400_000).toISOString() });
});

it("a renewed key resumes an entry an older send left unavailable, and a plain wake doesn't", async () => {
  const account = new Account();
  const { exp, installation } = await exporter(account);
  account.answer = () => ({ status: 503, json: { message: "down" } });
  await exp.round();
  expect(exp.status().installations[0]).toMatchObject({ state: "unavailable" });
  account.answer = () => ({ status: 200, json: ACK });
  exp.kick();
  await exp.round();
  expect(account.puts).toHaveLength(1);
  exp.kick(installation.id);
  await exp.round();
  expect(account.puts).toHaveLength(2);
  expect(exp.status().installations[0]).toMatchObject({ state: "accepted" });
});

it("stop doesn't wait out a send the account holds: shutdown goes on after a second", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(clock));
  const account = new Account();
  const { installation } = await enrolled(account);
  const started = latch();
  const exp = new FleetInventoryExporter({ ...readDeps(), installations: {
    list: () => [installation],
    putInventory: async () => { started.release(); return new Promise(() => {}); },
    ownAccount: async () => ({ ownAccount: true, reason: null }),
  } }, { startDelayMs: 10, tickMs: 1000 });
  exp.start();
  await vi.advanceTimersByTimeAsync(10);
  await started.promise;
  let stopped = false;
  const stopping = exp.stop().then(() => { stopped = true; });
  await vi.advanceTimersByTimeAsync(999);
  expect(stopped).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await stopping;
  expect(stopped).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

// Sharing: not until the person chooses it, except on a network they own; unknown ownership is off.
const OFF = { schema: 1, instance: SELF, sharing: "off" };
const NOT_SHARED = { status: 200, json: { accepted: false, reason: "not_shared" } };

it("with no choice made, only the person's own network gets the inventory; not their own gets one opt-out with nothing of the fleet in it", async () => {
  const account = new Account();
  const { exp } = await exporter(account);
  const state = () => exp.status().installations[0]!;
  await exp.round();
  expect(account.puts).toHaveLength(1);
  expect(account.puts[0]!.body).toMatchObject({ schema: 1, instance: SELF, sharing: "own", origins: expect.any(Array) });
  expect(state()).toMatchObject({ state: "accepted", sharing: { choice: null, ownAccount: true, mode: "own" } });

  // No longer counted as theirs: the account is asked to hold none, once, until it confirms it holds none.
  account.own = false;
  account.answer = () => NOT_SHARED;
  clock += 300_000;
  await exp.round();
  expect(account.puts).toHaveLength(2);
  expect(account.puts[1]!.body).toEqual(OFF);
  expect(state()).toMatchObject({ state: "not_shared", reason: "not_own_network", sent: null, sharing: { choice: null, ownAccount: false, mode: "off" } });
  clock += 300_000;
  await exp.round();
  expect(account.puts).toHaveLength(2);
  expect(state()).toMatchObject({ state: "not_shared", reason: "not_own_network" });

  // An "own" copy the account doesn't count as the person's own: it holds none, which isn't an error.
  account.own = true;
  clock += 300_000;
  await exp.round();
  expect(account.puts.at(-1)!.body).toMatchObject({ sharing: "own" });
  expect(state()).toMatchObject({ state: "not_shared", reason: "not_own_network", sharing: { mode: "own" } });
});

it("ownership that isn't known shares nothing and reads no machine: an older account that doesn't say, a refusal, or no answer; a removed installation stops", async () => {
  const account = new Account();
  let reads = 0;
  const { exp } = await exporter(account, { readLocal: async (path) => { reads++; return routes([])(path); } });
  const state = () => exp.status().installations[0]!;
  for (const [own, reason] of [["unsaid", "not_said"], [503, "unavailable"], ["down", "account_unavailable"]] as const) {
    account.own = own;
    await exp.round();
    expect(state()).toMatchObject({ state: "not_sent", reason, sharing: { choice: null, ownAccount: null, mode: "unknown" } });
    clock += 300_000;
  }
  expect(reads).toBe(0);
  expect(account.puts).toHaveLength(0);
  expect(exp.status().lastRound).toEqual({ at: new Date(clock - 300_000).toISOString() });
  for (const [own, reason] of [[401, "not_enrolled"], [403, "ended"]] as const) {
    account.own = own;
    exp.kick(exp.status().installations[0]!.installation, { fresh: true });
    await exp.round();
    expect(state()).toMatchObject({ state: "stopped", reason, nextAt: null });
  }
  expect(account.puts).toHaveLength(0);
});

it("the person's choice decides without asking whose network it is: on shares it as chosen, off holds none even on their own network", async () => {
  const account = new Account();
  account.own = false;
  const { exp, store, installation } = await exporter(account);
  store.setInventorySharing(installation.id, "on");
  await exp.round();
  expect(account.studioReads).toHaveLength(0);
  expect(account.puts[0]!.body).toMatchObject({ sharing: "chosen", origins: expect.any(Array) });
  expect(exp.status().installations[0]).toMatchObject({ state: "accepted", sharing: { choice: "on", mode: "chosen" } });

  // Turned off on their own network: the opt-out goes at once, not at the next refresh.
  account.own = true;
  account.answer = () => NOT_SHARED;
  store.setInventorySharing(installation.id, "off");
  expect(exp.status().installations[0]!.sharing.choice).toBe("off");
  exp.kick(installation.id, { fresh: true });
  await exp.round();
  expect(account.studioReads).toHaveLength(0);
  expect(account.puts.at(-1)!.body).toEqual(OFF);
  expect(exp.status().installations[0]).toMatchObject({ state: "not_shared", reason: "chosen_off", sharing: { choice: "off", mode: "off" } });

  // Back on: the inventory goes again at once.
  account.answer = () => ({ status: 200, json: ACK });
  store.setInventorySharing(installation.id, "on");
  exp.kick(installation.id, { fresh: true });
  await exp.round();
  expect(account.puts.at(-1)!.body).toMatchObject({ sharing: "chosen" });
  expect(exp.status().installations[0]).toMatchObject({ state: "accepted" });
});

it("a choice changed while the round read the machines isn't sent with the old one", async () => {
  const account = new Account();
  account.answer = () => NOT_SHARED;
  let changed = false;
  const { exp } = await exporter(account, { readLocal: async (path) => {
    if (!changed) { changed = true; db.prepare("UPDATE network_installations SET inventory_sharing = 'off'").run(); }
    return routes([{ id: "rig-a", name: "lab", nodes: [nodeRow("rig-a", 1)] }])(path);
  } });
  await exp.round();
  expect(account.puts).toHaveLength(0);
  await exp.round();
  expect(account.puts.map((p) => p.body)).toEqual([OFF]);
});

it("the ownership read is a GET with this installation's key and this daemon's id, and no body", async () => {
  const account = new Account();
  const { store, installation } = await enrolled(account);
  expect(await store.ownAccount(installation)).toEqual({ ownAccount: true, reason: null });
  expect(account.studioReads).toEqual([{ url: `https://account.example/api/connector/studio?instance=${SELF}`, method: "GET", auth: `Bearer ${KEY}`, body: undefined }]);
  account.own = "unsaid";
  expect(await store.ownAccount(installation)).toEqual({ ownAccount: null, reason: "not_said" });
});

it("an enrollment starts with no choice; enroll can choose on; a replace keeps the choice only for the same network", async () => {
  const account = new Account();
  account.enrollNetwork = { id: "net-1", handle: "lab", label: "Lab" };
  const { store, installation } = await enrolled(account);
  expect(installation.inventorySharing).toBeNull();
  expect(store.setInventorySharing("lab", "on").inventorySharing).toBe("on");
  const bindings = new NetworkBindingStore(db, home);
  account.enrollAs = "inst-2";
  expect((await store.enroll(bindings, { code: "ec1.same", site: "https://account.example", replace: true })).inventorySharing).toBe("on");
  account.enrollAs = "inst-3";
  account.enrollNetwork = { id: "net-2", handle: "other", label: "Other" };
  expect((await store.enroll(bindings, { code: "ec1.other", site: "https://account.example", replace: true })).inventorySharing).toBeNull();
  account.enrollAs = "inst-4";
  account.enrollNetwork = null;
  expect((await store.enroll(bindings, { code: "ec1.third", site: "https://second.example", shareInventory: true })).inventorySharing).toBe("on");
  expect(() => store.setInventorySharing("other", "maybe")).toThrow(/Choose on, off or auto/);
  expect(store.setInventorySharing("other", "auto").inventorySharing).toBeNull();
});

it("the sharing route sets the choice and starts that enrollment's export over; enroll takes shareInventory", async () => {
  const account = new Account();
  const kicks: Array<[string, unknown]> = [];
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("rigRepo" as never, new RigRepository(db) as never);
    c.set("fleetInventory" as never, { status: () => null, kick: (id: string, opts?: unknown) => { kicks.push([id, opts]); } } as never);
    await next();
  });
  app.route("/api/network", networkRoutes({ home, accountFetch: account.fetch, selfHostId: () => SELF, accountTimeoutMs: 1000, osDisplayName: async () => null }));
  const post = (path: string, body: unknown) => app.request(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const made = await (await post("/api/network/installations", { code: "ec1.good", site: "https://account.example", shareInventory: true })).json() as { id: string; inventorySharing: string | null };
  expect(made.inventorySharing).toBe("on");
  const off = await post(`/api/network/installations/${made.id}/sharing`, { sharing: "off" });
  expect(off.status).toBe(200);
  expect(await off.json()).toMatchObject({ id: made.id, inventorySharing: "off" });
  expect(kicks.at(-1)).toEqual([made.id, { fresh: true }]);
  expect(await (await post(`/api/network/installations/${made.id}/sharing`, { sharing: "auto" })).json()).toMatchObject({ inventorySharing: null });
  const bad = await post(`/api/network/installations/${made.id}/sharing`, { sharing: "yes" });
  expect([bad.status, (await bad.json() as { error: string }).error]).toEqual([400, "invalid_sharing"]);
  const missing = await post("/api/network/installations/nope/sharing", { sharing: "on" });
  expect([missing.status, (await missing.json() as { error: string }).error]).toEqual([404, "network_not_found"]);
});

it("an enrollment made before the sharing column existed reads as no choice after the upgrade, and the column takes only on or off", () => {
  const upgraded = new Database(":memory:");
  try {
    migrate(upgraded, ALL_MIGRATIONS.filter((m) => m.name !== "212_network_installation_inventory_sharing.sql"));
    upgraded.prepare("INSERT INTO network_installations (id, site, installation_id, name, allow_http, created_at) VALUES (?, ?, ?, ?, 0, ?)")
      .run("neti-0123456789abcdef0123", "https://account.example/", "inst-1", "lab", "2026-12-01T00:00:00.000Z");
    migrate(upgraded, ALL_MIGRATIONS);
    expect(new NetworkInstallationStore(upgraded, home, { selfHostId: () => SELF }).list()).toMatchObject([{ id: "neti-0123456789abcdef0123", inventorySharing: null }]);
    expect(() => upgraded.prepare("UPDATE network_installations SET inventory_sharing = 'maybe'").run()).toThrow(/CHECK/);
  } finally { upgraded.close(); }
});

// CodeRabbit on #4394 at c7c8513f and f762f77c.

it("reads each rig's seats with ?model=false, since the account gets no model observation", async () => {
  const local: string[] = [];
  const remotePaths: string[] = [];
  const mine = routes([{ id: "rig-a", name: "lab", nodes: [nodeRow("rig-a", 1)] }]);
  const box2 = remote({ "http://box2.test": routes([{ id: "rig-b", name: "b", nodes: [nodeRow("rig-b", 1, { hostSelfId: "host-box2" })] }]) });
  const built = await buildFleetInventory(readDeps({
    readLocal: async (path) => { local.push(path); return mine(path); },
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      remotePaths.push(url.pathname + url.search);
      return box2(input, init);
    }) as typeof fetch,
    loadRegistry: () => registry({ hosts: [{ id: "box2", hostId: "host-box2", transport: "http", url: "http://box2.test" }] }),
  }));
  if (!built.ok) throw new Error("not built");
  expect(local).toEqual(["/api/rigs/summary", "/api/rigs/rig-a/nodes?model=false"]);
  expect(remotePaths).toEqual(["/api/rigs/summary", "/api/rigs/rig-b/nodes?model=false"]);
  expect(built.snapshot.origins.map((o) => o.complete)).toEqual([true, true]);
});

it("an empty seat list counts as a registration's only when that daemon says it's that machine", async () => {
  const says = (rigs: Rigs, self: string | null) => {
    const base = routes(rigs);
    return async (path: string) => path === "/healthz" ? { status: 200, body: { status: "ok", ...(self ? { selfHostId: self } : {}) } } : base(path);
  };
  const built = await buildFleetInventory(readDeps({
    fetchImpl: remote({
      "http://other.test": says([], "host-b"),
      "http://same.test": says([], "host-c"),
      "http://silent.test": says([], null),
      "http://unpinned.test": says([], null),
      "http://alias.test": says([], SELF),
      "http://idle.test": says([{ id: "rig-e", name: "e", nodes: [] }], "host-e"),
    }),
    loadRegistry: () => registry({ hosts: [
      { id: "other", hostId: "host-a", transport: "http", url: "http://other.test" },
      { id: "same", hostId: "host-c", transport: "http", url: "http://same.test" },
      { id: "silent", hostId: "host-d", transport: "http", url: "http://silent.test" },
      { id: "unpinned", transport: "http", url: "http://unpinned.test" },
      { id: "alias", transport: "http", url: "http://alias.test" },
      { id: "idle", hostId: "host-e", transport: "http", url: "http://idle.test" },
    ] }),
  }));
  if (!built.ok) throw new Error("not built");
  // Registered as host-a, it answers as host-b; host-d can't say which machine it is, and neither can the entry with no
  // hostId; the alias is this daemon.
  expect(built.snapshot.origins.map((o) => [o.origin, o.registration, o.complete, o.why, o.rigs?.length ?? null])).toEqual([
    [SELF, null, true, null, 1],
    ["host-a", "other", false, "partial_read", null],
    ["host-c", "same", true, null, 0],
    ["host-d", "silent", false, "partial_read", null],
    [null, "unpinned", false, "partial_read", null],
    ["host-e", "idle", true, null, 1],
  ]);
  expect(built.snapshot.coverage).toEqual({ expected: 6, sent: 6, complete: 3 });
});

/** A registry whose one pull receiver puts the shared snapshot just under the byte cap: less under it than the final
 *  copy's `,"sharing":"own"` (16 bytes) adds. The receiver's id appears once in the snapshot (its name is null). */
async function justUnderCap(readLocal: FleetInventoryReadDeps["readLocal"]) {
  let pad = 1000;
  const reg = () => registry({ pullReceivers: [{ id: "p".repeat(pad) }] });
  const first = await buildFleetInventory(readDeps({ readLocal, loadRegistry: reg }));
  if (!first.ok) throw new Error("not built");
  pad += INVENTORY_CAPS.bytes - 8 - first.bytes;
  const built = await buildFleetInventory(readDeps({ readLocal, loadRegistry: reg }));
  if (!built.ok) throw new Error("not built");
  expect(INVENTORY_CAPS.bytes - built.bytes).toBeGreaterThan(0);
  expect(INVENTORY_CAPS.bytes - built.bytes).toBeLessThan(16);
  return reg;
}

it("the byte cap holds for each destination's final copy, sharing included, and status reports the bytes sent", async () => {
  const account = new Account();
  const readLocal = routes([{ id: "rig-a", name: "lab", nodes: [nodeRow("rig-a", 1), nodeRow("rig-a", 2)] }]);
  const { exp } = await exporter(account, { readLocal, loadRegistry: await justUnderCap(readLocal) });
  await exp.round();
  expect(account.puts).toHaveLength(1);
  const body = account.puts[0]!.body;
  const bytes = Buffer.byteLength(JSON.stringify(body));
  expect(bytes).toBeLessThanOrEqual(INVENTORY_CAPS.bytes);
  expect(body.sharing).toBe("own");
  // The final copy is fitted the shared one's way: origins lose their rigs from the end, here the primary's.
  expect(body.origins[0]).toMatchObject({ origin: SELF, complete: false, why: "over_cap" });
  expect(exp.status().installations[0]!.sent).toMatchObject({ bytes, complete: 0, origins: 2 });
});

it("a destination whose final copy can't fit under the byte cap isn't sent, and says too_large", async () => {
  const account = new Account();
  // No rigs to cut: registrations alone are just under the cap, and the final copy's sharing field takes it over.
  const readLocal = routes([]);
  const { exp } = await exporter(account, { readLocal, loadRegistry: await justUnderCap(readLocal) });
  await exp.round();
  expect(account.puts).toHaveLength(0);
  expect(exp.status().installations[0]).toMatchObject({ state: "unavailable", reason: "too_large" });
});

it("an opt-out the account confirmed is sent again after a copy went out, even one whose answer was lost", async () => {
  const account = new Account();
  account.own = false;
  account.answer = () => ({ status: 200, json: { accepted: false, reason: "not_shared" } });
  const { exp } = await exporter(account);
  await exp.round();
  expect(account.puts.map((p) => p.body.sharing)).toEqual(["off"]);
  expect(exp.status().installations[0]).toMatchObject({ state: "not_shared" });
  // The network counts as theirs again: a copy goes out, and its answer is lost after the account may have stored it.
  account.own = true;
  account.down = true;
  clock += 300_001;
  await exp.round();
  expect(exp.status().installations[0]).toMatchObject({ state: "unavailable" });
  // Not theirs again: the account is asked to delete what it holds, not skipped as already confirmed.
  account.own = false;
  account.down = false;
  clock += 300_001;
  await exp.round();
  expect(account.puts.map((p) => p.body.sharing)).toEqual(["off", "off"]);
});

it("a wake during a round runs the next round at once, not a tick later", async () => {
  const account = new Account();
  const { store, installation } = await enrolled(account);
  const gate = latch();
  let summaries = 0;
  const exp = new FleetInventoryExporter({ ...readDeps({ readLocal: async (path) => {
    if (path === "/api/rigs/summary" && ++summaries === 1) await gate.promise;
    return routes([])(path);
  } }), installations: store }, { startDelayMs: 0, tickMs: 15_000 });
  vi.useFakeTimers();
  exp.start();
  await vi.waitFor(() => expect(summaries).toBe(1));
  // The person changes the choice while the first round still reads its machines.
  exp.kick(installation.id, { fresh: true });
  gate.release();
  // vi.waitFor advances the fake clock by its interval, up to its 1 s timeout: well short of the 15 s tick.
  await vi.waitFor(() => expect(account.puts).toHaveLength(2));
  expect(summaries).toBe(2);
  await exp.stop();
});

it("a replace whose code renewed another enrollment wakes that one's export, which a 401 had stopped", async () => {
  const account = new Account();
  account.enrollNetwork = { id: "net-1", handle: "lab", label: "Lab" };
  const { store, installation: a } = await enrolled(account);
  account.enrollAs = "inst-2";
  account.enrollNetwork = { id: "net-2", handle: "other", label: "Other" };
  const b = await store.enroll(new NetworkBindingStore(db, home), { code: "ec1.second", site: "https://account.example" });
  const exp = new FleetInventoryExporter({ ...readDeps(), installations: store });
  account.answer = () => ({ status: 401, json: { reason: "not_enrolled" } });
  await exp.round();
  expect(exp.status().installations.map((s) => s.state)).toEqual(["stopped", "stopped"]);
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("rigRepo" as never, new RigRepository(db) as never);
    c.set("fleetInventory" as never, exp as never);
    await next();
  });
  app.route("/api/network", networkRoutes({ home, accountFetch: account.fetch, selfHostId: () => SELF, accountTimeoutMs: 1000, osDisplayName: async () => null }));
  // A code for B's installation, given to replace A: the account renews B, and A isn't replaced.
  const response = await app.request("/api/network/installations", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code: "ec1.b-again", site: "https://account.example", replace: "lab" }) });
  expect([response.status, (await response.json() as { error: string }).error]).toEqual([409, "already_enrolled"]);
  account.answer = () => ({ status: 200, json: ACK });
  await exp.round();
  expect(Object.fromEntries(exp.status().installations.map((s) => [s.installation, s.state]))).toEqual({ [a.id]: "stopped", [b.id]: "accepted" });
});

it("a sharing choice made while a replace waits on the old installation's end stands over --share-inventory", async () => {
  const account = new Account();
  account.enrollNetwork = { id: "net-1", handle: "lab", label: "Lab" };
  let target = "";
  let interfere = true;
  let store!: NetworkInstallationStore;
  const fetch: AccountFetch = async (url, init) => {
    // The person turns sharing off while the replace asks the account to end the old installation.
    if (interfere && new URL(url).pathname === "/api/connector/unenroll") { interfere = false; store.setInventorySharing(target, "off"); }
    return account.fetch(url, init);
  };
  store = new NetworkInstallationStore(db, home, { fetch, selfHostId: () => SELF, now, timeoutMs: 1000 });
  const bindings = new NetworkBindingStore(db, home);
  target = (await store.enroll(bindings, { code: "ec1.good", site: "https://account.example" })).id;
  account.enrollAs = "inst-2";
  const replaced = await store.enroll(bindings, { code: "ec1.same", site: "https://account.example", replace: true, shareInventory: true });
  expect(replaced.inventorySharing).toBe("off");
  expect(store.list().find((i) => i.id === target)?.inventorySharing).toBe("off");
  // Without that change, --share-inventory on a replace or a same-installation renewal turns it on.
  store.setInventorySharing(target, "auto");
  account.enrollAs = "inst-3";
  expect((await store.enroll(new NetworkBindingStore(db, home), { code: "ec1.third", site: "https://account.example", replace: true, shareInventory: true })).inventorySharing).toBe("on");
  store.setInventorySharing(target, "auto");
  expect((await store.enroll(new NetworkBindingStore(db, home), { code: "ec1.retry", site: "https://account.example", shareInventory: true })).inventorySharing).toBe("on");
});

it("each round asks every enrollment to refresh its seat runtimes, shared or not; a failure is logged and the inventory still goes", async () => {
  const account = new Account();
  account.own = false;
  const { store, installation } = await enrolled(account);
  const asked: string[] = [];
  const lines: string[] = [];
  let fail = true;
  const exp = new FleetInventoryExporter({ ...readDeps(), installations: store, log: (line) => lines.push(line),
    identities: { refreshRuntimes: async (i) => { asked.push(i.id); if (fail) throw new NetworkBindingError("account_unavailable", "down", 503); return "sent"; } } });
  store.setInventorySharing(installation.id, "off");
  account.answer = () => NOT_SHARED;
  await exp.round();
  expect(asked).toEqual([installation.id]);
  expect(lines).toContain(`seat runtimes: ${installation.id} not delivered (account_unavailable)`);
  expect(account.puts.at(-1)!.body).toEqual(OFF);
  fail = false;
  await exp.round();
  expect(asked).toEqual([installation.id, installation.id]);
  expect(lines).toContain(`seat runtimes: sent for ${installation.id}`);
});
