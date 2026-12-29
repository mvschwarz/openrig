// The network's machine directory: the read (GET /api/connector/machines) in the fleet inventory exporter's rounds, its
// states when the account answers or doesn't, a provided directory file, and how /api/hosts reconciles it onto known machines.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { NetworkBindingStore } from "../src/domain/network/network-bindings.js";
import { NetworkInstallationStore, type AccountFetch, type NetworkInstallation } from "../src/domain/network/network-installations.js";
import { FleetInventoryExporter } from "../src/domain/network/fleet-inventory.js";
import { CORE_CAPABILITIES, MachineDirectory, parseDirectory, writeCoreReport, type NetworkDirectory } from "../src/domain/network/machine-directory.js";
import { setSelfHostId } from "../src/domain/hosts/fanout-contract.js";
import { loadHostRegistry, resolveHost } from "../src/domain/hosts/hosts-registry-reader.js";
import { hostsRoutes } from "../src/routes/hosts.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const SELF = "host-primary";
const KEY = `oik1_cust_inst-1_${"k".repeat(43)}`;
let db: Database.Database;
let home: string;
let clock: number;
const now = () => new Date(clock);
const prevHome = process.env.OPENRIG_HOME;

beforeEach(() => {
  db = cloneAllMigrationsTestDb();
  home = mkdtempSync(join(tmpdir(), "openrig-machine-directory-"));
  clock = Date.parse("2026-12-12T16:30:00.000Z");
});
afterEach(() => {
  db.close();
  rmSync(home, { recursive: true, force: true });
  setSelfHostId(null);
  if (prevHome === undefined) delete process.env.OPENRIG_HOME; else process.env.OPENRIG_HOME = prevHome;
});

const machine = (id: string, extra: Record<string, unknown> = {}) => ({
  id, displayName: `Machine ${id}`, kind: "own", self: false, coreVersion: "0.7.52", capabilities: ["terminal-ws"], reportedAt: "2026-12-12T16:00:00.000Z",
  routes: [{ kind: "tailnet", host: `${id}.tail.ts.net`, available: true, asOf: "2026-12-12T16:00:00.000Z" }], ...extra,
});
const answer = (machines: unknown[], network = { id: "net-1", name: "Maya's team" }) => ({ network, asOf: "2026-12-12T16:29:00.000Z", machines });

/** The account's connector routes: enroll, and the directory read with a settable answer. Every directory read is kept. */
class Account {
  readonly reads: Array<{ url: string; headers: Record<string, string> }> = [];
  readonly paths: string[] = [];
  machines: (url?: string) => { status: number; json: unknown } | "down" = () => ({ status: 200, json: answer([machine(SELF, { self: true }), machine("host-b")]) });
  readonly fetch: AccountFetch = async (url, init) => {
    const path = new URL(url).pathname;
    this.paths.push(path);
    if (path === "/api/connector/enroll") return { status: 200, json: async () => ({ installation: { id: "inst-1", name: "lab" }, key: KEY }) };
    if (path === "/api/connector/machines" && init.method === "GET") {
      this.reads.push({ url, headers: init.headers });
      const a = this.machines(url);
      if (a === "down") throw new Error("connect ECONNREFUSED");
      return { status: a.status, json: async () => a.json };
    }
    if (path === "/api/connector/inventory") return { status: 200, json: async () => ({ accepted: false, error: "not_shared", reason: "not_shared" }) };
    if (path === "/api/connector/studio") return { status: 200, json: async () => ({ ownAccount: false }) };
    return { status: 404, json: async () => ({ error: "not_found" }) };
  };
}

async function enrolled(account: Account, share?: "off") {
  const store = new NetworkInstallationStore(db, home, { fetch: account.fetch, selfHostId: () => SELF, now, timeoutMs: 1000 });
  const installation = await store.enroll(new NetworkBindingStore(db, home), { code: "ec1.good", site: "https://account.example" });
  if (share) store.setInventorySharing(installation.id, share);
  return { store, installation };
}

function exporterFor(store: NetworkInstallationStore, directory?: MachineDirectory) {
  return new FleetInventoryExporter({
    installations: store, ...(directory ? { directory } : {}), coreVersion: () => "0.7.53",
    readLocal: async () => ({ status: 200, body: [] }), loadRegistry: () => ({ ok: true, registry: { hosts: [], pullReceivers: [] } }),
    activeBindings: () => [], selfHostId: () => SELF, now, timeoutMs: 500,
  });
}

describe("parseDirectory", () => {
  it("keeps the readable machines once each, display text cleaned, never-reported apart from none, and no route address", () => {
    const parsed = parseDirectory(answer([
      machine("host-a", { displayName: "Home\u001b[31m Mac\n" }),
      machine("host-a", { displayName: "second copy" }),
      machine("bad id/with slash"),
      { displayName: "no id" },
      machine("host-c", { reportedAt: null, capabilities: [], coreVersion: null, routes: [] }),
      machine("host-d", { capabilities: ["terminal-ws", "Not A Name", 7, "terminal-ws"] }),
    ]));
    expect(parsed?.networkId).toBe("net-1");
    expect(parsed?.machines.map((m) => m.id)).toEqual(["host-a", "host-c", "host-d"]);
    expect(parsed?.machines[0]!.displayName).toBe("Home [31m Mac");
    expect(parsed?.machines[0]!.routes[0]).toEqual({ kind: "tailnet", available: true, asOf: "2026-12-12T16:00:00.000Z" });
    expect(parsed?.machines[1]).toMatchObject({ reportedAt: null, capabilities: [], coreVersion: null, routes: [] });
    expect(parsed?.machines[2]!.capabilities).toEqual(["terminal-ws"]);
  });

  it("isn't an answer without a network id or a machines list", () => {
    expect(parseDirectory({ machines: [] })).toBeNull();
    expect(parseDirectory({ network: { id: "net-1" } })).toBeNull();
    expect(parseDirectory(null)).toBeNull();
  });
});

describe("MachineDirectory states", () => {
  const inst = (over: Partial<NetworkInstallation> = {}): NetworkInstallation => ({ id: "neti-1", site: "https://account.example/", installationId: "inst-1", name: "lab",
    allowHttp: false, createdAt: "2026-12-12T00:00:00.000Z", network: { id: "net-1", handle: null, label: "Lab" }, endedAt: null, accountUnenroll: null, inventorySharing: null, ...over });

  it("a good read is fresh; a failed one keeps the last good list as stale with its asOf; with none it's unavailable", () => {
    const dir = new MachineDirectory({ now, directoryFile: join(home, "none.json") });
    expect(dir.record(inst(), { status: 503, body: { error: "unavailable" } })).toBe(300_000);
    expect(dir.networks([inst()])).toMatchObject([{ state: "unavailable", reason: "unavailable", machines: [] }]);
    dir.record(inst(), { status: 200, body: answer([machine("host-b")]) });
    expect(dir.networks([inst()])).toMatchObject([{ networkId: "net-1", networkName: "Maya's team", state: "fresh", asOf: "2026-12-12T16:29:00.000Z" }]);
    dir.record(inst(), { error: "account_unavailable" });
    expect(dir.networks([inst()])).toMatchObject([{ state: "stale", reason: "account_unavailable", asOf: "2026-12-12T16:29:00.000Z", machines: [{ id: "host-b" }] }]);
    dir.record(inst(), { status: 200, body: { not: "an answer" } });
    expect(dir.networks([inst()])[0]).toMatchObject({ state: "stale", reason: "unreadable_answer" });
  });

  it("an account without the route is unsupported (asked again in an hour), never an empty network; 401 and 403 drop the list until renewed", () => {
    const dir = new MachineDirectory({ now, directoryFile: join(home, "none.json") });
    dir.record(inst(), { status: 200, body: answer([machine("host-b")]) });
    expect(dir.record(inst(), { status: 404, body: null })).toBe(3_600_000);
    expect(dir.networks([inst()])).toMatchObject([{ state: "unsupported", machines: [] }]);
    expect(dir.record(inst(), { status: 401, body: { error: "not_enrolled" } })).toBe(Number.POSITIVE_INFINITY);
    expect(dir.networks([inst()])).toMatchObject([{ state: "not_enrolled", machines: [] }]);
    expect(dir.record(inst(), { status: 403, body: { error: "ended" } })).toBe(Number.POSITIVE_INFINITY);
    expect(dir.networks([inst()])).toMatchObject([{ state: "ended", machines: [] }]);
  });

  it("a good read not renewed in three cycles reads as stale; a replaced enrollment doesn't inherit the old list", () => {
    const dir = new MachineDirectory({ now, directoryFile: join(home, "none.json") });
    dir.record(inst(), { status: 200, body: answer([machine("host-b")]) });
    clock += 15 * 60_000 + 1;
    expect(dir.networks([inst()])[0]).toMatchObject({ state: "stale", reason: "not_read_lately", machines: [{ id: "host-b" }] });
    expect(dir.networks([inst({ installationId: "inst-2" })])).toEqual([]);
    dir.record(inst({ installationId: "inst-2" }), { error: "account_unavailable" });
    expect(dir.networks([inst({ installationId: "inst-2" })])).toMatchObject([{ state: "unavailable", machines: [] }]);
  });

  it("a provided directory file is its one network's directory: stale after 15 minutes, nothing without it", () => {
    const file = join(home, "hosted", "machine-directory.json");
    const dir = new MachineDirectory({ now, directoryFile: file });
    expect(dir.networks([])).toEqual([]);
    mkdirSync(join(home, "hosted"));
    writeFileSync(file, JSON.stringify({ ...answer([machine("host-h", { kind: "hosted", self: true })], { id: "net-h", name: "Research" }), fetchedAt: "2026-12-12T16:25:00.000Z" }));
    expect(dir.networks([])).toMatchObject([{ source: "file", installation: null, networkId: "net-h", state: "fresh", readAt: "2026-12-12T16:25:00.000Z" }]);
    clock = Date.parse("2026-12-12T16:40:00.001Z");
    expect(dir.networks([])[0]).toMatchObject({ state: "stale" });
    writeFileSync(file, "{ not json");
    expect(dir.networks([])).toEqual([]);
  });
});

describe("the core report beside a provided directory file", () => {
  it("is written only where the provided directory's folder exists: this build's version and capabilities, private", () => {
    const dir = join(home, "hosted");
    expect(writeCoreReport({ coreVersion: "0.7.53", dir })).toBe(false);
    expect(existsSync(dir)).toBe(false);
    mkdirSync(dir);
    expect(writeCoreReport({ coreVersion: "0.7.53", dir })).toBe(true);
    const file = join(dir, "core-report.json");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ coreVersion: "0.7.53", capabilities: [...CORE_CAPABILITIES] });
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("the exporter's round writes it once that folder appears after start, and leaves an existing report alone", async () => {
    const dir = join(home, "hosted");
    const store = new NetworkInstallationStore(db, home, { fetch: new Account().fetch, selfHostId: () => SELF, now, timeoutMs: 1000 });
    const exp = exporterFor(store, new MachineDirectory({ now, directoryFile: join(dir, "machine-directory.json") }));
    await exp.round();
    expect(existsSync(dir)).toBe(false);
    mkdirSync(dir);
    await exp.round();
    expect(JSON.parse(readFileSync(join(dir, "core-report.json"), "utf8"))).toEqual({ coreVersion: "0.7.53", capabilities: [...CORE_CAPABILITIES] });
    writeFileSync(join(dir, "core-report.json"), "{\"coreVersion\":\"kept\"}\n");
    await exp.round();
    expect(readFileSync(join(dir, "core-report.json"), "utf8")).toBe("{\"coreVersion\":\"kept\"}\n");
  });

  it("a source build with no version stamp reports coreVersion null, and a later start rewrites it", () => {
    const dir = join(home, "hosted");
    mkdirSync(dir);
    writeCoreReport({ coreVersion: "0.7.52", dir });
    writeCoreReport({ coreVersion: null, dir });
    expect(JSON.parse(readFileSync(join(dir, "core-report.json"), "utf8"))).toMatchObject({ coreVersion: null });
  });
});

describe("the read in the exporter's rounds", () => {
  it("reads each enrollment's directory with its key, this build's version and all its capabilities, whether or not the inventory is shared", async () => {
    const account = new Account();
    const { store } = await enrolled(account, "off");
    const directory = new MachineDirectory({ now, directoryFile: join(home, "none.json") });
    const exp = exporterFor(store, directory);
    await exp.round();
    expect(account.reads).toHaveLength(1);
    const read = account.reads[0]!;
    expect(read.url).toBe(`https://account.example/api/connector/machines?instance=${SELF}`);
    expect(read.headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(read.headers["X-OpenRig-Core-Version"]).toBe("0.7.53");
    expect(read.headers["X-OpenRig-Capabilities"]).toBe(CORE_CAPABILITIES.join(","));
    expect(CORE_CAPABILITIES).toEqual(["files-read-through", "files-write-through", "native-sessions", "terminal-geometry", "terminal-relay", "terminal-ws"]);
    expect(exp.directoryNetworks()).toMatchObject([{ networkId: "net-1", state: "fresh", machines: [{ id: SELF, self: true }, { id: "host-b" }] }]);
  });

  it("a new name for this computer in the directory (renamed on the account) lists its participants again, once; the first read only remembers it", async () => {
    const account = new Account();
    const { store } = await enrolled(account);
    const relisted: string[] = [];
    const exp = new FleetInventoryExporter({
      installations: store, directory: new MachineDirectory({ now, directoryFile: join(home, "none.json") }), coreVersion: () => "0.7.53",
      readLocal: async () => ({ status: 200, body: [] }), loadRegistry: () => ({ ok: true, registry: { hosts: [], pullReceivers: [] } }),
      activeBindings: () => [], selfHostId: () => SELF, now, timeoutMs: 500,
      identities: { refreshRuntimes: async () => "none" as const, relist: async (installation) => { relisted.push(installation.id); return { resynced: [installation.id], problems: [] }; } },
    });
    account.machines = () => ({ status: 200, json: answer([machine(SELF, { self: true, displayName: "Computer 1" })]) });
    await exp.round();
    expect(relisted).toEqual([]);
    clock += 300_000;
    await exp.round();
    expect(relisted).toEqual([]);   // same name: nothing to do
    clock += 300_000;
    account.machines = () => ({ status: 200, json: answer([machine(SELF, { self: true, displayName: "Mac mini" })]) });
    await exp.round();
    expect(relisted).toHaveLength(1);
    clock += 300_000;
    await exp.round();
    expect(relisted).toHaveLength(1);   // once per rename
  });

  it.each(["throws", "unconfirmed", "problem"])("a rename whose relist %s retries on the next directory refresh, then settles once", async (failure) => {
    const account = new Account();
    const { store } = await enrolled(account);
    const logs: string[] = [], calls: string[] = [];
    const exp = new FleetInventoryExporter({
      installations: store, directory: new MachineDirectory({ now, directoryFile: join(home, "none.json") }), coreVersion: () => "0.7.53",
      readLocal: async () => ({ status: 200, body: [] }), loadRegistry: () => ({ ok: true, registry: { hosts: [], pullReceivers: [] } }),
      activeBindings: () => [], selfHostId: () => SELF, now, timeoutMs: 500, log: (line) => logs.push(line),
      identities: { refreshRuntimes: async () => "none" as const, relist: async (installation) => {
        calls.push(installation.id);
        if (calls.length === 1) {
          if (failure === "throws") throw new Error("temporary account error");
          return { resynced: failure === "problem" ? [installation.id] : [], problems: [`${installation.id} (Lab): temporarily unavailable`] };
        }
        return { resynced: [installation.id], problems: [] };
      } },
    });
    account.machines = () => ({ status: 200, json: answer([machine(SELF, { self: true, displayName: "Old name" })]) });
    await exp.round();
    expect(calls).toEqual([]);
    account.machines = () => ({ status: 200, json: answer([machine(SELF, { self: true, displayName: "New name" })]) });
    clock += 300_000;
    await exp.round();
    expect(calls).toHaveLength(1);
    expect(logs.some((line) => line.includes("its participants listed again"))).toBe(false);
    clock += 300_000;
    await exp.round();
    expect(calls).toHaveLength(2);
    expect(logs.filter((line) => line.includes("its participants listed again"))).toHaveLength(1);
    clock += 300_000;
    await exp.round();
    expect(calls).toHaveLength(2);
  });

  it("reads again only when due; a refusal that says the enrollment is over waits for a renewal (a kick)", async () => {
    const account = new Account();
    const { store, installation } = await enrolled(account);
    const exp = exporterFor(store, new MachineDirectory({ now, directoryFile: join(home, "none.json") }));
    await exp.round();
    clock += 60_000;
    await exp.round();
    expect(account.reads).toHaveLength(1);
    clock += 240_000;
    account.machines = () => ({ status: 401, json: { error: "not_enrolled" } });
    await exp.round();
    expect(account.reads).toHaveLength(2);
    expect(exp.directoryNetworks()[0]).toMatchObject({ state: "not_enrolled" });
    clock += 3_600_000;
    await exp.round();
    expect(account.reads).toHaveLength(2);
    account.machines = () => ({ status: 200, json: answer([machine("host-b")]) });
    exp.kick(installation.id);
    await exp.round();
    expect(account.reads).toHaveLength(3);
    expect(exp.directoryNetworks()[0]).toMatchObject({ state: "fresh" });
  });

  it("without a directory store, a round never asks for the directory (today's behaviour)", async () => {
    const account = new Account();
    const { store } = await enrolled(account);
    const exp = exporterFor(store);
    await exp.round();
    expect(account.paths).not.toContain("/api/connector/machines");
    expect(exp.directoryNetworks()).toEqual([]);
  });
});

describe("GET /api/hosts with the directory", () => {
  const record = (networkId: string, displayName: string, extra: Record<string, unknown> = {}) =>
    ({ networkId, displayName, kind: "own", self: false, coreVersion: "0.7.52", capabilities: ["terminal-ws"], reportedAt: "2026-12-12T16:00:00.000Z",
      routes: [{ kind: "tailnet", available: true, asOf: "2026-12-12T16:00:00.000Z" }], ...extra });
  const net = (networkId: string, machines: unknown[], state: NetworkDirectory["state"] = "fresh"): NetworkDirectory =>
    ({ source: "enrollment", installation: `neti-${networkId}`, networkId, networkName: `Network ${networkId}`, state, reason: null,
      asOf: "2026-12-12T16:29:00.000Z", readAt: "2026-12-12T16:29:30.000Z", machines: parseDirectory(answer(machines))!.machines });

  function app(networks: () => NetworkDirectory[], hostsOpts: Parameters<typeof hostsRoutes>[0] = {}) {
    const a = new Hono();
    a.use("*", async (c, next) => { c.set("fleetInventory" as never, { directoryNetworks: networks } as never); await next(); });
    a.route("/api/hosts", hostsRoutes(hostsOpts));
    return a;
  }
  /** Paired daemons by URL origin: each answers /healthz with its own id (or fails) and /api/info with a name. */
  function daemons(byOrigin: Record<string, { selfHostId?: string; down?: boolean; name?: string }>) {
    vi.stubGlobal("fetch", (async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      const d = byOrigin[url.origin];
      if (!d || d.down) throw new TypeError("fetch failed: connect ECONNREFUSED");
      if (url.pathname === "/healthz") return Response.json(d.selfHostId ? { ok: true, selfHostId: d.selfHostId } : { ok: true });
      if (url.pathname === "/api/info") return Response.json({ name: d.name ?? "its own name" });
      return new Response(null, { status: 404 });
    }) as typeof fetch);
  }
  afterEach(() => { vi.unstubAllGlobals(); });

  it("with no directory the list is today's, field for field", async () => {
    process.env.OPENRIG_HOME = home;
    const res = await app(() => []).request("/api/hosts");
    expect(await res.json()).toEqual({ ownName: "localhost", selected: "local", hosts: [], pullReceivers: [] });
  });

  it("joins a known machine by its hostId, lists one record per network, puts this machine under self, and lists the rest as unrouted", async () => {
    process.env.OPENRIG_HOME = home;
    setSelfHostId(SELF);
    writeFileSync(join(home, "hosts.yaml"), "hosts:\n  - id: box-b\n    transport: ssh\n    target: 10.0.0.2\n    hostId: host-b\n");
    const res = await app(() => [
      net("net-1", [machine(SELF, { self: true, displayName: "Home Mac" }), machine("host-b", { displayName: "Build box" }), machine("host-c", { displayName: "Laptop" })]),
      net("net-2", [machine("host-b", { displayName: "Shared box", routes: [] })], "stale"),
    ]).request("/api/hosts");
    const body = await res.json() as Record<string, any>;
    expect(body.networks).toEqual([
      { id: "net-1", name: "Network net-1", asOf: "2026-12-12T16:29:00.000Z", state: "fresh", reason: null, source: "enrollment" },
      { id: "net-2", name: "Network net-2", asOf: "2026-12-12T16:29:00.000Z", state: "stale", reason: null, source: "enrollment" },
    ]);
    const b = body.hosts.find((h: any) => h.id === "box-b");
    // An ssh machine gives no name of its own, and its two networks name it differently: no network's name is picked.
    expect(b).toMatchObject({ transport: "ssh", hostId: "host-b", machineId: "host-b", name: null });
    expect(b.directory).toEqual([record("net-1", "Build box"), record("net-2", "Shared box", { routes: [] })]);
    expect(JSON.stringify(body)).not.toContain("tail.ts.net");
    expect(body.self).toEqual({ id: SELF, machineId: SELF, directory: [record("net-1", "Home Mac", { self: true })] });
    expect(body.hosts.find((h: any) => h.machineId === SELF)).toBeUndefined();
    expect(body.hosts.find((h: any) => h.machineId === "host-c")).toEqual({ id: "directory:host-c", machineId: "host-c", name: "Laptop", transport: null,
      status: "unrouted", terminal: false, directory: [record("net-1", "Laptop")] });
  });

  it("a machine paired from the dashboard (no hostId written) is listed once: its daemon's own id joins it", async () => {
    process.env.OPENRIG_HOME = home;
    setSelfHostId(SELF);
    writeFileSync(join(home, "hosts.yaml"), "hosts:\n  - id: box-b\n    transport: http\n    url: http://127.0.0.1:1\n");
    daemons({ "http://127.0.0.1:1": { selfHostId: "host-b" } });
    const res = await app(() => [net("net-1", [machine("host-b", { displayName: "Build box" })])]).request("/api/hosts");
    const body = await res.json() as Record<string, any>;
    expect(body.hosts).toHaveLength(1);
    expect(body.hosts[0]).toMatchObject({ id: "box-b", machineId: "host-b", name: "its own name", transport: "http", directory: [record("net-1", "Build box")] });
  });

  it("an offline paired machine keeps the id it reported while this daemon runs, so it isn't listed twice", async () => {
    process.env.OPENRIG_HOME = home;
    setSelfHostId(SELF);
    writeFileSync(join(home, "hosts.yaml"), "hosts:\n  - id: box-b\n    transport: http\n    url: http://127.0.0.1:1\n");
    const a = app(() => [net("net-1", [machine("host-b")])]);
    daemons({ "http://127.0.0.1:1": { selfHostId: "host-b" } });
    await a.request("/api/hosts");
    daemons({ "http://127.0.0.1:1": { down: true } });
    const body = await (await a.request("/api/hosts")).json() as Record<string, any>;
    expect(body.hosts.map((h: any) => [h.id, h.machineId])).toEqual([["box-b", "host-b"]]);
    // An entry pointed at another address doesn't carry the old machine's id.
    writeFileSync(join(home, "hosts.yaml"), "hosts:\n  - id: box-b\n    transport: http\n    url: http://127.0.0.1:2\n");
    const moved = await (await a.request("/api/hosts")).json() as Record<string, any>;
    expect(moved.hosts.map((h: any) => [h.id, h.machineId])).toEqual([["box-b", null], ["directory:host-b", "host-b"]]);
  });

  it("a learned binding (rig host doctor) joins and returns the machine's id beside the unchanged alias", async () => {
    process.env.OPENRIG_HOME = home;
    setSelfHostId(SELF);
    writeFileSync(join(home, "hosts.yaml"), "hosts:\n  - id: lab\n    transport: http\n    url: http://127.0.0.1:1\n");
    writeFileSync(join(home, "host-bindings.json"), JSON.stringify({ version: 1, bindings: { lab: { hostId: "host-b", observedUrl: "http://127.0.0.1:1" } } }));
    daemons({ "http://127.0.0.1:1": { down: true } });
    const body = await (await app(() => [net("net-1", [machine("host-b")])]).request("/api/hosts")).json() as Record<string, any>;
    expect(body.hosts.map((h: any) => [h.id, h.machineId, h.status === "unrouted"])).toEqual([["lab", "host-b", false]]);
  });

  it("an alias equal to another machine's id stays unambiguous: the alias routes to its own machine, the other is directory:<id> and refused", async () => {
    process.env.OPENRIG_HOME = home;
    setSelfHostId(SELF);
    writeFileSync(join(home, "hosts.yaml"), "hosts:\n  - id: host-b\n    transport: ssh\n    target: 10.0.0.9\n    hostId: host-a\n");
    const body = await (await app(() => [net("net-1", [machine("host-a", { displayName: "A" }), machine("host-b", { displayName: "B" })])]).request("/api/hosts")).json() as Record<string, any>;
    expect(body.hosts.map((h: any) => [h.id, h.machineId, h.name, h.status === "unrouted"])).toEqual([["host-b", "host-a", "A", false], ["directory:host-b", "host-b", "B", true]]);
    const loaded = loadHostRegistry(join(home, "hosts.yaml"));
    if (!loaded.ok) throw new Error(loaded.error);
    expect(resolveHost(loaded.registry, "host-b")).toMatchObject({ ok: true, host: { target: "10.0.0.9" } });
    expect(resolveHost(loaded.registry, "directory:host-b")).toEqual({ ok: false,
      error: "'directory:host-b' is listed in the network's directory, but this machine has no route to it yet. Pair or link it here to act on it." });
  });

  it("a linked machine (it dials in) joins by the id it reports over its channel", async () => {
    process.env.OPENRIG_HOME = home;
    setSelfHostId(SELF);
    writeFileSync(join(home, "token"), "t", { mode: 0o600 });
    writeFileSync(join(home, "hosts.yaml"), `hosts:\n  - id: laptop\n    transport: reverse\n    bearer_file: ${join(home, "token")}\n`);
    const via = (async (input: string | URL | Request) => {
      const path = new URL(String(input instanceof Request ? input.url : input)).pathname;
      if (path.endsWith("/healthz")) return Response.json({ selfHostId: "host-l" });
      if (path.endsWith("/api/info")) return Response.json({ name: "its own name" });
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    const hub = { status: () => ({ state: "connected" }), fetchVia: () => via, forget: () => {} };
    const body = await (await app(() => [net("net-1", [machine("host-l", { displayName: "Laptop" })])], { reverseHub: hub as never }).request("/api/hosts")).json() as Record<string, any>;
    expect(body.hosts.map((h: any) => [h.id, h.machineId, h.name, h.transport])).toEqual([["laptop", "host-l", "its own name", "reverse"]]);
  });

  it("a linked machine behind a sign-in door gets its door pass on the identity and name reads, as forwarding does, so it's listed once", async () => {
    process.env.OPENRIG_HOME = home;
    setSelfHostId(SELF);
    writeFileSync(join(home, "token"), "t", { mode: 0o600 });
    writeFileSync(join(home, "door.headers"), "Openrig-Door-Pass: pass-1\n", { mode: 0o600 });
    writeFileSync(join(home, "hosts.yaml"), `hosts:\n  - id: laptop\n    transport: reverse\n    bearer_file: ${join(home, "token")}\n    headers_file: ${join(home, "door.headers")}\n`);
    const seen: Array<[string, string | null]> = [];
    // The door refuses a request without its pass, as a sign-in door in front of that machine's daemon does.
    const via = (async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(input instanceof Request ? input.url : input)).pathname;
      const pass = new Headers(init?.headers).get("openrig-door-pass");
      seen.push([path.slice(path.lastIndexOf("/")), pass]);
      if (pass !== "pass-1") return new Response("sign in", { status: 302, headers: { location: "https://door.example/login" } });
      if (path.endsWith("/healthz")) return Response.json({ selfHostId: "host-l" });
      if (path.endsWith("/api/info")) return Response.json({ name: "its own name" });
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    const hub = { status: () => ({ state: "connected" }), fetchVia: () => via, forget: () => {} };
    const body = await (await app(() => [net("net-1", [machine("host-l", { displayName: "Laptop" })])], { reverseHub: hub as never }).request("/api/hosts")).json() as Record<string, any>;
    expect(seen.filter(([p]) => p === "/healthz" || p === "/info")).toEqual(expect.arrayContaining([["/healthz", "pass-1"], ["/info", "pass-1"]]));
    expect(body.hosts.map((h: any) => [h.id, h.machineId, h.name, h.transport])).toEqual([["laptop", "host-l", "its own name", "reverse"]]);
  });

  it("a rename shows on the next read and a removed machine is gone, while the paired entry stays", async () => {
    process.env.OPENRIG_HOME = home;
    setSelfHostId(SELF);
    writeFileSync(join(home, "hosts.yaml"), "hosts:\n  - id: box-b\n    transport: ssh\n    target: 10.0.0.2\n    hostId: host-b\n");
    const dir = new MachineDirectory({ now, directoryFile: join(home, "none.json") });
    const inst = { id: "neti-1", site: "https://account.example/", installationId: "inst-1", name: "lab", allowHttp: false, createdAt: "2026-12-12T00:00:00.000Z",
      network: null, endedAt: null, accountUnenroll: null, inventorySharing: null } as NetworkInstallation;
    const a = app(() => dir.networks([inst]));
    dir.record(inst, { status: 200, body: answer([machine("host-b", { displayName: "Old name" }), machine("host-c", { displayName: "Laptop" })]) });
    const first = await (await a.request("/api/hosts")).json() as Record<string, any>;
    expect(first.hosts.map((h: any) => [h.id, h.name])).toEqual([["box-b", "Old name"], ["directory:host-c", "Laptop"]]);
    dir.record(inst, { status: 200, body: answer([machine("host-b", { displayName: "New name" })]) });
    const second = await (await a.request("/api/hosts")).json() as Record<string, any>;
    expect(second.hosts.map((h: any) => [h.id, h.name])).toEqual([["box-b", "New name"]]);
  });

  it("lists the directory when this machine has no hosts.yaml; ?host= and remove refuse a directory id in plain words", async () => {
    process.env.OPENRIG_HOME = home;
    setSelfHostId(SELF);
    const a = app(() => [net("net-1", [machine("host-c")])]);
    const body = await (await a.request("/api/hosts")).json() as Record<string, any>;
    expect(body.hosts).toEqual([{ id: "directory:host-c", machineId: "host-c", name: "Machine host-c", transport: null, status: "unrouted", terminal: false,
      directory: [record("net-1", "Machine host-c")] }]);
    writeFileSync(join(home, "hosts.yaml"), "hosts: []\n");
    const loaded = loadHostRegistry(join(home, "hosts.yaml"));
    expect(loaded.ok && resolveHost(loaded.registry, "host-c").ok).toBe(false);
    const removed = await a.request("/api/hosts/remove", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: "directory:host-c" }) });
    expect(removed.status).toBe(400);
    expect(await removed.json()).toEqual({ error: "directory_only",
      message: "'directory:host-c' is listed in the network's directory, but this machine has no route to it yet. Pair or link it here to act on it." });
  });

  const orders = [["net-1 first", ["net-1", "net-2"]], ["net-2 first", ["net-2", "net-1"]]] as const;

  it.for(orders)("a machine's own name wins over every network's name, whichever network is listed first (%s)", async ([, order]) => {
    process.env.OPENRIG_HOME = home;
    setSelfHostId(SELF);
    writeFileSync(join(home, "hosts.yaml"), "hosts:\n  - id: desk\n    transport: http\n    url: http://127.0.0.1:1\n    hostId: host-p\n");
    daemons({ "http://127.0.0.1:1": { selfHostId: "host-p" } });
    const names: Record<string, string> = { "net-1": "Computer 1", "net-2": "Desk" };
    const body = await (await app(() => order.map((id) => net(id, [machine("host-p", { displayName: names[id] })]))).request("/api/hosts")).json() as Record<string, any>;
    expect(body.hosts).toHaveLength(1);
    expect(body.hosts[0]).toMatchObject({ id: "desk", machineId: "host-p", name: "its own name", transport: "http" });
    expect(body.hosts[0].directory).toEqual(order.map((id) => record(id, names[id]!)));
  });

  it.for(orders)("a machine with no name of its own takes a directory name only when its networks agree, otherwise none (%s)", async ([, order]) => {
    process.env.OPENRIG_HOME = home;
    setSelfHostId(SELF);
    writeFileSync(join(home, "hosts.yaml"), "hosts:\n  - id: box-b\n    transport: ssh\n    target: 10.0.0.2\n    hostId: host-b\n");
    const names: Record<string, Record<string, string>> = {
      "net-1": { "host-b": "Computer 1", "host-c": "Laptop", "host-d": "Shared" },
      "net-2": { "host-b": "Build box", "host-c": "Old laptop", "host-d": "Shared" },
    };
    const body = await (await app(() => order.map((id) => net(id, ["host-b", "host-c", "host-d"].map((m) => machine(m, { displayName: names[id]![m] })))))
      .request("/api/hosts")).json() as Record<string, any>;
    const byMachine = Object.fromEntries(body.hosts.map((h: any) => [h.machineId, h]));
    expect(byMachine["host-b"]).toMatchObject({ id: "box-b", name: null, transport: "ssh" });
    expect(byMachine["host-c"]).toMatchObject({ id: "directory:host-c", name: null, status: "unrouted" });
    expect(byMachine["host-d"]).toMatchObject({ id: "directory:host-d", name: "Shared", status: "unrouted" });
    expect(byMachine["host-b"].directory).toEqual(order.map((id) => record(id, names[id]!["host-b"]!)));
  });

  // In one network too: the name a machine reports is its name, a hostname included (machine-name.ts falls back to the hostname, and
  // that name is still the machine's own); a network's label fills in only for a machine that gives none: offline, or an ssh entry.
  it("a machine's own name, even its hostname, wins over its one network's label; an offline or ssh machine takes that label", async () => {
    process.env.OPENRIG_HOME = home;
    setSelfHostId(SELF);
    writeFileSync(join(home, "hosts.yaml"), ["hosts:",
      "  - id: dev01\n    transport: http\n    url: http://127.0.0.1:1\n    hostId: host-h",
      "  - id: box-o\n    transport: http\n    url: http://127.0.0.1:2\n    hostId: host-o",
      "  - id: box-s\n    transport: ssh\n    target: 10.0.0.3\n    hostId: host-s", ""].join("\n"));
    daemons({ "http://127.0.0.1:1": { selfHostId: "host-h", name: "build-box-07" }, "http://127.0.0.1:2": { down: true } });
    const label = { "host-h": "Computer 1", "host-o": "Old desk", "host-s": "Build box" } as Record<string, string>;
    const body = await (await app(() => [net("net-1", Object.keys(label).map((m) => machine(m, { displayName: label[m] })))]).request("/api/hosts")).json() as Record<string, any>;
    const byMachine = Object.fromEntries(body.hosts.map((h: any) => [h.machineId, h]));
    expect(byMachine["host-h"]).toMatchObject({ id: "dev01", name: "build-box-07" });
    expect(byMachine["host-o"]).toMatchObject({ id: "box-o", name: "Old desk" });
    expect(byMachine["host-s"]).toMatchObject({ id: "box-s", name: "Build box", transport: "ssh" });
    for (const m of Object.keys(label)) expect(byMachine[m].directory).toEqual([record("net-1", label[m]!)]);
  });
});

describe("two enrollments", () => {
  it("each enrollment's directory is read and listed separately, in enrollment order", async () => {
    const account = new Account();
    account.machines = (url?: string) => (url?.startsWith("https://two.example")
      ? { status: 200, json: answer([machine("host-z")], { id: "net-2", name: "Work" }) }
      : { status: 200, json: answer([machine("host-b")]) });
    const store = new NetworkInstallationStore(db, home, { fetch: account.fetch, selfHostId: () => SELF, now, timeoutMs: 1000 });
    const bindings = new NetworkBindingStore(db, home);
    await store.enroll(bindings, { code: "ec1.one", site: "https://account.example" });
    clock += 1000;
    await store.enroll(bindings, { code: "ec1.two", site: "https://two.example" });
    const exp = exporterFor(store, new MachineDirectory({ now, directoryFile: join(home, "none.json") }));
    await exp.round();
    expect(account.reads.map((r) => new URL(r.url).origin)).toEqual(["https://account.example", "https://two.example"]);
    expect(exp.directoryNetworks().map((n) => [n.networkId, n.machines.map((m) => m.id)])).toEqual([["net-1", ["host-b"]], ["net-2", ["host-z"]]]);
  });
});
