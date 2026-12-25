// The link's token at first need. A default install (no OPENRIG_AUTH_BEARER_TOKEN) links to a home in one step on a running daemon:
// the first link makes a private token file, pairing hands it over and the dialer presents it, all read live with no restart. An
// install with the environment token keeps using it and makes no file. The routes' own bearer check doesn't change: it stays the
// environment's, so a route that let a request through before linking still does after it, and after a restart.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { createNodeWebSocket } from "@hono/node-ws";
import { serve, type ServerType } from "@hono/node-server";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import type Database from "better-sqlite3";
import { ReverseChannelHub, reverseChannelContext, registerReverseChannelRoute } from "../src/domain/hosts/reverse-channel.js";
import { ReverseAttempts, registerAttemptRoutes } from "../src/domain/hosts/reverse-attempt.js";
import { createLinkToken, HomeDialer, linkTokenFile } from "../src/domain/hosts/home-dialer.js";
import { hostsRoutes } from "../src/routes/hosts.js";
import { loadHostRegistry } from "../src/domain/hosts/hosts-registry-reader.js";
import { addHumanFragment, type HumanFragment, type LoadResult } from "../src/domain/gateway/human-registry.js";
import { resolveBearerChecks } from "../src/middleware/auth-bearer-token.js";
import { computeIntegrity, isSensitivePath } from "../src/domain/bundle-integrity.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { isHumanSeatSessionRef, parseSessionName } from "../src/domain/session-name.js";
import { createTestApp } from "./helpers/test-app.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const servers: ServerType[] = [];
const dirs: string[] = [];
const listen = (app: Hono, inject?: (s: ServerType) => void) => new Promise<number>((resolve) => {
  const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port));
  inject?.(server); servers.push(server);
});
const until = async (cond: () => boolean | Promise<boolean>, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!(await cond())) { if (Date.now() > end) throw new Error("condition not met in time"); await new Promise((r) => setTimeout(r, 20)); }
};
const tempDir = (prefix: string) => { const d = mkdtempSync(join(tmpdir(), prefix)); dirs.push(d); return d; };
afterAll(() => { for (const s of servers) s.close(); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const person = { entityId: "ada", address: "ada@external", class: "human" } as HumanFragment;
const onePerson = (): LoadResult => ({ ok: true, entities: [person] });
const register = (home: string) => {
  const added = addHumanFragment({ entityId: "ada", class: "human", displayName: "Ada", address: "ada@external", prefs: { deliveryClass: "B" } }, home);
  expect(added.ok, JSON.stringify(added)).toBe(true);
};
const queueRepo = (db: Database.Database) => new QueueRepository(db, new EventBus(db), {
  validateRig: (ref) => isHumanSeatSessionRef(ref) || parseSessionName(ref).kind === "canonical",
});
// What a person's own terminal or Studio sends on a default install: no Authorization at all.
const LOCAL = { Host: "127.0.0.1:7433", "content-type": "application/json" };
const ATTEMPT = "A".repeat(22);
const ENV_TOKEN = "operator-token-from-the-environment";

/** A home that machines dial: its owner's attempt route, and the channel route that admits a dialing machine only with the token
 *  pairing stored for it. */
async function homeDaemon(homeDir: string) {
  const OWNER = "home-owner-token";
  const hub = new ReverseChannelHub({ pingMs: 200 });
  const app = new Hono();
  app.use("*", reverseChannelContext(hub));
  const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });
  registerReverseChannelRoute(app, upgradeWebSocket as never, hub, { loadRegistry: () => loadHostRegistry(join(homeDir, "hosts.yaml")) });
  const attempts = new ReverseAttempts(hub, { home: () => homeDir, registryPath: () => join(homeDir, "hosts.yaml"), pollMs: 50 });
  const guard = async (c: import("hono").Context, next: import("hono").Next) => {
    if (c.req.header("authorization") !== `Bearer ${OWNER}`) return c.json({ error: "unauthorized" }, 401);
    await next();
  };
  registerAttemptRoutes(app, upgradeWebSocket as never, hub, attempts, guard as never, { dialUrl: () => "https://home.example.test" });
  const port = await listen(app, injectWebSocket as never);
  const newAttempt = async (id: string): Promise<string> => {
    const r = await fetch(`http://127.0.0.1:${port}/api/hosts/reverse-attempts`, { method: "POST",
      headers: { authorization: `Bearer ${OWNER}`, "content-type": "application/json" }, body: JSON.stringify({ id, requester: "Home machine" }) });
    expect(r.status).toBe(200);
    return ((await r.json()) as { attempt: string }).attempt;
  };
  return { url: `http://127.0.0.1:${port}`, hub, attempts, newAttempt, heldToken: (id: string) => readFileSync(join(homeDir, "secrets", `host-${id}.token`), "utf8").trim() };
}

/** This machine's daemon as it runs: the real route table with its own HomeDialer, on a real port (a link attempt's pairing requests
 *  come back to it). No operator token unless one is given. */
async function machineDaemon(db: Database.Database, bearer?: string) {
  let port = 0;
  const { app } = createTestApp(db, { appDeps: { queueRepo: queueRepo(db), boundListeners: () => [{ address: "127.0.0.1", port }],
    ...(bearer ? { missionControlBearerToken: bearer } : {}) } });
  port = await listen(app);
  const call = (path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) =>
    app.request(path, { method: init.method ?? "GET", headers: { ...LOCAL, ...(init.headers ?? {}) }, ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}) });
  const state = async () => ((await (await call("/api/hosts/dial-home")).json()) as { state: string; setup?: Record<string, unknown> });
  return { call, state };
}

/** A machine's hosts routes and dialer in one process, sharing one link token, as the daemon wires them. */
function machineRoutes(db: Database.Database, dir: string, envToken: string | null) {
  const link = createLinkToken(envToken, () => dir);
  const presented: string[] = [];
  const dialer = new HomeDialer({ home: () => dir, token: () => link.current(), localUrl: () => "http://127.0.0.1:1",
    dial: async (o) => { presented.push(o.token); } });
  const repo = queueRepo(db);
  const app = new Hono();
  app.use("*", async (c, next) => { c.set("queueRepo" as never, repo); await next(); });
  app.route("/api/hosts", hostsRoutes({ bearerToken: envToken, linkToken: link, homeDialer: dialer, humanRegistry: onePerson }));
  const call = (path: string, init: { method?: string; body?: unknown; bearer?: string } = {}) => app.request(path, { method: init.method ?? "GET",
    headers: { "content-type": "application/json", ...(init.bearer ? { authorization: `Bearer ${init.bearer}` } : {}) }, ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}) });
  /** Ask, approve here, and read the decided request, as a requester's poll does: what the pairing hands over. */
  const pairGrant = async (bearer?: string) => {
    const asked = await call("/api/hosts/pair-request", { method: "POST", body: { requester: "home" } });
    if (asked.status !== 200) return { refused: (await asked.json()) as { error: string } };
    const { pairId, code } = (await asked.json()) as { pairId: string; code: string };
    expect((await call("/api/hosts/pair-decision", { method: "POST", body: { request: code, decision: "approve" }, bearer })).status).toBe(200);
    return (await (await call(`/api/hosts/pair-request/${pairId}`)).json()) as { status: string; token?: string };
  };
  return { link, dialer, presented, call, pairGrant };
}
const savedLink = (dir: string) => writeFileSync(join(dir, "dial-home.json"), JSON.stringify({ homeUrl: "https://home.example", hostId: "mini", pairedAt: "2026-12-24T00:00:00Z" }));

describe("a default install links in one step on a running daemon, with no restart", () => {
  let machineHome = "", db: Database.Database;
  beforeEach(() => {
    machineHome = tempDir("link-token-machine-");
    vi.stubEnv("OPENRIG_HOME", machineHome);
    vi.stubEnv("OPENRIG_REVERSE_ENTRANCE", "");
    register(machineHome);
    db = createAllMigrationsTestDb();
  });
  afterEach(() => { vi.unstubAllEnvs(); db.close(); });

  it("setup says nothing is missing, the first link makes the token, pairing hands it over, and the dialer presents it", async () => {
    const home = await homeDaemon(tempDir("link-token-home-"));
    const machine = await machineDaemon(db);
    const file = linkTokenFile(machineHome);

    // Before: no operator token anywhere, and linking's setup asks for none.
    const before = (await machine.state()).setup;
    expect(before).toMatchObject({ operatorToken: "absent", linkToken: "made-at-link", approver: null });
    expect(before).not.toHaveProperty("tokenRemedy");
    expect(existsSync(file)).toBe(false);

    // The link command, from a terminal with no token: accepted, and the token file exists now.
    const a = await home.newAttempt("mini");
    const started = await machine.call("/api/hosts/dial-home", { method: "POST", body: { homeUrl: home.url, attempt: a } });
    expect(started.status, await started.clone().text()).toBe(202);
    expect(existsSync(file)).toBe(true);
    const token = readFileSync(file, "utf8").trim();
    expect(token).toMatch(/^[0-9a-f]{64}$/);

    // The pair request was issued here (its code reached the home), and the person approves it at this machine.
    await until(() => typeof home.attempts.get(a)?.code === "string");
    const approved = await machine.call("/api/hosts/pair-decision", { method: "POST", body: { request: home.attempts.get(a)!.code, decision: "approve" } });
    expect(approved.status, await approved.clone().text()).toBe(200);

    // Linked: the home holds exactly this machine's file token, and the dialer connected by presenting it (the home's channel route
    // admits only the token it holds).
    await until(async () => home.hub.isConnected("mini") && (await machine.state()).state === "connected");
    expect(home.heldToken("mini")).toBe(token);
    const status = await machine.state();
    expect(status).toMatchObject({ state: "connected", hostId: "mini", lastLink: { outcome: "approved", attempt: a } });
    expect(status.setup).toMatchObject({ operatorToken: "absent", linkToken: "file" });
    expect(JSON.stringify(status)).not.toContain(token);

    expect((await machine.call("/api/hosts/dial-home", { method: "DELETE" })).status).toBe(200);
    await until(() => !home.hub.isConnected("mini"));
  });

  it("a route that let a request through before linking still does after it, and after a restart: the check stays the environment's", async () => {
    const gated = async (m: Awaited<ReturnType<typeof machineDaemon>>, bearer?: string) => {
      const headers = bearer ? { authorization: `Bearer ${bearer}` } : {};
      // Both are behind the operator check: 401 when it refuses, the route's own answer when it lets the request through.
      const decide = await m.call("/api/hosts/pair-decision", { method: "POST", body: {}, headers });
      const forget = await m.call("/api/hosts/dial-home", { method: "DELETE", headers });
      return [decide.status, forget.status];
    };
    const machine = await machineDaemon(db);
    expect(await gated(machine)).toEqual([400, 200]);

    // A link (its home isn't answering, which doesn't matter here): the token file is made.
    const started = await machine.call("/api/hosts/dial-home", { method: "POST", body: { homeUrl: "http://127.0.0.1:9", attempt: ATTEMPT } });
    expect(started.status, await started.clone().text()).toBe(202);
    const token = readFileSync(linkTokenFile(machineHome), "utf8").trim();

    // After: no bearer, a wrong one, or the file's token, the same answers as before.
    for (const bearer of [undefined, "not-a-token-anyone-has", token]) expect(await gated(machine, bearer)).toEqual([400, 200]);
    // After a restart with the same environment (no operator token) and the file in place: the same.
    const restartedDb = createAllMigrationsTestDb();
    try {
      const restarted = await machineDaemon(restartedDb);
      for (const bearer of [undefined, "not-a-token-anyone-has", token]) expect(await gated(restarted, bearer)).toEqual([400, 200]);
    } finally { restartedDb.close(); }
    // What the daemon records about its checks at start reads the environment only.
    expect((await resolveBearerChecks({ OPENRIG_HOME: machineHome }, undefined)).checks).toEqual({ operator: "absent", terminal: "absent" });
  });

  it("an install with OPENRIG_AUTH_BEARER_TOKEN keeps linking with it, still checks it, and makes no file", async () => {
    const machine = await machineDaemon(db, ENV_TOKEN);
    expect((await machine.state()).setup).toMatchObject({ operatorToken: "configured", linkToken: "environment" });
    // Its check is as before: a terminal without the token is refused.
    expect((await machine.call("/api/hosts/dial-home", { method: "POST", body: { homeUrl: "http://127.0.0.1:9", attempt: ATTEMPT } })).status).toBe(401);
    const started = await machine.call("/api/hosts/dial-home", { method: "POST", body: { homeUrl: "http://127.0.0.1:9", attempt: ATTEMPT },
      headers: { authorization: `Bearer ${ENV_TOKEN}` } });
    expect(started.status, await started.clone().text()).toBe(202);
    expect(existsSync(linkTokenFile(machineHome))).toBe(false);
  });
});

describe("the link token, read live", () => {
  let dir = "", db: Database.Database;
  beforeEach(() => { dir = tempDir("link-token-unit-"); vi.stubEnv("OPENRIG_HOME", dir); db = createAllMigrationsTestDb(); });
  afterEach(() => { vi.unstubAllEnvs(); db.close(); });

  it("with OPENRIG_AUTH_BEARER_TOKEN, pairing hands that token over and the dialer presents it; no file is made", async () => {
    const m = machineRoutes(db, dir, ENV_TOKEN);
    expect(await m.link.make()).toEqual({ ok: true });
    expect(await m.pairGrant(ENV_TOKEN)).toEqual({ status: "approved", token: ENV_TOKEN });
    savedLink(dir); m.dialer.start();
    expect(m.presented).toEqual([ENV_TOKEN]);
    expect(existsSync(linkTokenFile(dir))).toBe(false);
    m.dialer.stop();
  });

  it("a running daemon picks up a token file made after it started: setup, pairing and the dialer all use it, with no restart", async () => {
    const m = machineRoutes(db, dir, null);
    // Started with none: pairing has nothing to hand over, and the saved link can't dial.
    expect(await m.pairGrant()).toEqual({ refused: expect.objectContaining({ error: "pair_target_no_bearer" }) });
    savedLink(dir); m.dialer.start();
    expect(m.dialer.status().state).toBe("no-token");
    expect(m.presented).toEqual([]);
    // The file appears while it runs (made by a link, or put there by the person).
    mkdirSync(join(dir, "secrets"), { recursive: true, mode: 0o700 });
    writeFileSync(linkTokenFile(dir), "token-made-after-start\n", { mode: 0o600 });
    // The same routes and dialer: setup reads it, pairing hands it over, and the dialer presents it.
    const setup = ((await (await m.call("/api/hosts/dial-home")).json()) as { setup: Record<string, unknown> }).setup;
    expect(setup).toMatchObject({ operatorToken: "absent", linkToken: "file" });
    expect(await m.pairGrant()).toEqual({ status: "approved", token: "token-made-after-start" });
    m.dialer.start();
    expect(m.presented).toEqual(["token-made-after-start"]);
    m.dialer.stop();
  });

  // What the person is told about pairing request `code`: the updates settling it.
  const told = (code: string) => db.prepare("SELECT summary, body FROM queue_items WHERE body LIKE ?").all(`Pairing request ${code} from %`) as { summary: string; body: string }[];
  const ask = async (m: ReturnType<typeof machineRoutes>) => {
    const asked = await m.call("/api/hosts/pair-request", { method: "POST", body: { requester: "home" } });
    expect(asked.status).toBe(200);
    return (await asked.json()) as { pairId: string; code: string; approvalQitemId: string };
  };

  it("an approval by an agent's close whose token file is gone by the requester's read hands nothing over, and the person is told that, not that it was handed over", async () => {
    const m = machineRoutes(db, dir, null);
    expect(await m.link.make()).toEqual({ ok: true });
    const { pairId, code, approvalQitemId } = await ask(m);
    await queueRepo(db).update({ qitemId: approvalQitemId, actorSession: "dev-agent@fixture-rig", state: "done", closureReason: "no-follow-on", resolution: "approve" });
    rmSync(linkTokenFile(dir));
    const read = await m.call(`/api/hosts/pair-request/${pairId}`);
    expect(read.status).toBe(409);
    expect(await read.json()).toMatchObject({ error: "pair_target_no_bearer" });
    await until(() => told(code).length > 0);
    expect(told(code)).toEqual([{ summary: expect.stringContaining("nothing handed over"), body: expect.stringContaining("so nothing was handed over") }]);
    expect(JSON.stringify(told(code))).not.toContain("handed to the requesting machine");
  });

  it("an approval decided here whose token file is gone by the requester's read: the person, told it would be handed over, is told it wasn't", async () => {
    const m = machineRoutes(db, dir, null);
    expect(await m.link.make()).toEqual({ ok: true });
    const { pairId, code } = await ask(m);
    expect((await m.call("/api/hosts/pair-decision", { method: "POST", body: { request: code, decision: "approve" } })).status).toBe(200);
    expect(told(code).map((r) => r.body)).toEqual([expect.stringContaining("handed over when the requesting machine next checks, if it's still waiting")]);
    rmSync(linkTokenFile(dir));
    const read = await m.call(`/api/hosts/pair-request/${pairId}`);
    expect(read.status).toBe(409);
    await until(() => told(code).length > 1, 2_000).catch(() => { /* asserted below */ });
    expect(told(code).filter((r) => r.body.includes("so nothing was handed over"))).toHaveLength(1);
    expect(JSON.stringify(told(code))).not.toContain("handed to the requesting machine");
  });

  it("the file is made at first need with mode 0600 in a 0700 secrets folder, exclusively, and never replaced", async () => {
    const link = createLinkToken(null, () => dir);
    const file = linkTokenFile(dir);
    expect(link.current()).toBeNull();
    expect(link.source()).toBe("made-at-link");
    expect(existsSync(file)).toBe(false);
    expect(await link.make()).toEqual({ ok: true });
    if (process.platform !== "win32") {
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(join(dir, "secrets")).mode & 0o777).toBe(0o700);
    }
    const first = link.current();
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(readFileSync(file, "utf8")).toBe(`${first}\n`);
    expect(link.source()).toBe("file");
    // Made once: a second need keeps it.
    expect(await link.make()).toEqual({ ok: true });
    expect(link.current()).toBe(first);
    // One that's already there is the token, as it is.
    writeFileSync(file, "the-persons-own-token\n", { mode: 0o600 });
    expect(await link.make()).toEqual({ ok: true });
    expect(readFileSync(file, "utf8")).toBe("the-persons-own-token\n");
    // One there with nothing usable in it is said, and left alone. The words ask for it to be made readable, since it may hold a
    // token a home relies on, and say what removing it costs.
    writeFileSync(file, "\n", { mode: 0o600 });
    const unusable = await link.make();
    expect(unusable).toEqual({ ok: false, why: expect.stringContaining("OpenRig can't read a token from it. If it's unreadable, make it readable by the user OpenRig runs as") });
    expect(unusable).toEqual({ ok: false, why: expect.stringContaining("any home that already holds that token needs linking again") });
    expect(readFileSync(file, "utf8")).toBe("\n");
  });
});

describe("the link token stays out of shareable bundles", () => {
  const fsOps = {
    readFile: (p: string) => readFileSync(p, "utf8"),
    readFileBuffer: (p: string) => readFileSync(p),
    writeFile: (p: string, c: string) => writeFileSync(p, c, "utf8"),
    exists: (p: string) => existsSync(p),
    walkFiles: (dir: string) => { const r: string[] = []; const w = (d: string, pre: string) => { for (const e of readdirSync(d, { withFileTypes: true })) { if (e.isDirectory()) w(join(d, e.name), pre ? `${pre}/${e.name}` : e.name); else r.push(pre ? `${pre}/${e.name}` : e.name); } }; w(dir, ""); return r; },
  };

  it("a bundle that would carry an OpenRig home's link token is refused, as other credential files are; a file merely named so elsewhere isn't", () => {
    const staging = tempDir("link-token-bundle-");
    // An agent folder that is (or holds) an OpenRig home, with its link token in place. The path is written out rather than taken
    // from linkTokenFile, so where the refusal is missing this fails on the refusal itself.
    const carried = "agents/office/secrets/link-token";
    const carriedHome = join(staging, "agents", "office");
    mkdirSync(join(carriedHome, "secrets"), { recursive: true });
    writeFileSync(join(carriedHome, "agent.yaml"), "name: office\n");
    writeFileSync(join(staging, ...carried.split("/")), "a-carried-link-token\n", { mode: 0o600 });
    expect(() => computeIntegrity(staging, fsOps)).toThrow(/Sensitive paths detected in bundle: agents\/office\/secrets\/link-token/);
    // `rig bundle check` and bundle create share isSensitivePath; a project's own file of that name outside secrets/ isn't flagged.
    expect(isSensitivePath(carried)).toBe(true);
    expect(isSensitivePath("docs/link-token")).toBe(false);
    // The written-out path is where OpenRig makes the file in a home.
    expect(relative(carriedHome, linkTokenFile(carriedHome)).split("\\").join("/")).toBe("secrets/link-token");
  });

  it("a carried home whose folder is named Secrets, as on a case-insensitive volume, is refused too", () => {
    const staging = tempDir("link-token-bundle-case-");
    // On a case-insensitive volume (macOS's default), a home with an existing Secrets folder gets its token there.
    const carried = "agents/office/Secrets/link-token";
    mkdirSync(join(staging, "agents", "office", "Secrets"), { recursive: true });
    writeFileSync(join(staging, "agents", "office", "agent.yaml"), "name: office\n");
    writeFileSync(join(staging, ...carried.split("/")), "a-carried-link-token\n", { mode: 0o600 });
    expect(() => computeIntegrity(staging, fsOps)).toThrow(/Sensitive paths detected in bundle: agents\/office\/Secrets\/link-token/);
    expect(isSensitivePath(carried)).toBe(true);
    expect(isSensitivePath("docs/Link-Token")).toBe(false);
  });

  it("a staging file a crashed first link left beside the token holds a whole token, and is refused too; look-alikes aren't", () => {
    const staging = tempDir("link-token-bundle-staging-");
    // make() writes the token to secrets/link-token.<16 hex>.staging and links it into place; a crash between the two leaves it.
    const carried = "agents/office/secrets/link-token.0123456789abcdef.staging";
    mkdirSync(join(staging, "agents", "office", "secrets"), { recursive: true });
    writeFileSync(join(staging, "agents", "office", "agent.yaml"), "name: office\n");
    writeFileSync(join(staging, ...carried.split("/")), "a-carried-link-token\n", { mode: 0o600 });
    expect(() => computeIntegrity(staging, fsOps)).toThrow(/Sensitive paths detected in bundle: agents\/office\/secrets\/link-token\.0123456789abcdef\.staging/);
    expect(isSensitivePath(carried)).toBe(true);
    expect(isSensitivePath("agents/office/Secrets/link-token.0123456789ABCDEF.staging")).toBe(true);
    // Outside a secrets folder, or not the staging shape, a file is a project's own.
    expect(isSensitivePath("docs/link-token.0123456789abcdef.staging")).toBe(false);
    expect(isSensitivePath("agents/office/secrets/link-token.md")).toBe(false);
    expect(isSensitivePath("agents/office/secrets/link-token.staging")).toBe(false);
  });
});
