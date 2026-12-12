// pairing a machine the home can't reach, over a connection the machine opens. The authority is today's: the home's owner makes
// the attempt, the machine's person approves on the machine, and the token crosses only on the first decided read. Then the machine's
// own daemon (HomeDialer) saves where home is and dials the live channel itself. Pairing the same machine again replaces its token.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { createNodeWebSocket } from "@hono/node-ws";
import { serve, type ServerType } from "@hono/node-server";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReverseChannelHub, reverseChannelContext, registerReverseChannelRoute } from "../src/domain/hosts/reverse-channel.js";
import { ReverseAttempts, registerAttemptRoutes, attemptAllows } from "../src/domain/hosts/reverse-attempt.js";
import { HomeDialer } from "../src/domain/hosts/home-dialer.js";
import { hostsRoutes } from "../src/routes/hosts.js";
import type { HumanFragment, LoadResult } from "../src/domain/gateway/human-registry.js";
import { loadHostRegistry } from "../src/domain/hosts/hosts-registry-reader.js";

const servers: ServerType[] = [];
const listen = (app: Hono, inject: (s: ServerType) => void) => new Promise<number>((resolve) => {
  const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port));
  inject(server); servers.push(server);
});
const until = async (cond: () => boolean, ms = 8_000) => {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error("condition not met in time"); await new Promise((r) => setTimeout(r, 20)); }
};

const OWNER = "home-owner-token";
const MACHINE_TOKEN = "machine-own-operator-token";
let homeDir = "", machineDir = "", homePort = 0, machinePort = 0;
const hub = new ReverseChannelHub({ pingMs: 200 });
let attempts: ReverseAttempts;
// The machine's pairing target, as today's /api/hosts/pair-request does it: a request with a code, decided by its person.
const decisions = new Map<string, "approved" | "denied">();
const handedOver: string[] = [];
let decidedAt = 0, tokenReadAt = 0;
// The machine's own pairing refusal (as /api/hosts/pair-request answers with nobody to approve), when a case sets it.
let refusePair: { error: string; message: string } | { status: number; raw: string } | null = null;

async function machineDaemon(): Promise<number> {
  const app = new Hono();
  const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });
  let n = 0;
  app.post("/api/hosts/pair-request", async (c) => {
    if (refusePair) return "raw" in refusePair ? new Response(refusePair.raw, { status: refusePair.status }) : c.json(refusePair, 409);
    const id = `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
    return c.json({ pairId: id, code: String(100000 + n), requester: (await c.req.json() as { requester: string }).requester });
  });
  app.get("/api/hosts/pair-request/:id", (c) => {
    const d = decisions.get(c.req.param("id"));
    if (!d) return c.json({ status: "pending" });
    decisions.delete(c.req.param("id"));   // the first decided read is the only one that carries the token
    if (d === "approved") { tokenReadAt = Date.now(); handedOver.push(c.req.param("id")); return c.json({ status: "approved", token: MACHINE_TOKEN }); }
    return c.json({ status: "denied" });
  });
  app.get("/api/info", (c) => c.req.header("authorization") === `Bearer ${MACHINE_TOKEN}` ? c.json({ name: "the mini" }) : c.json({ error: "unauthorized" }, 401));
  app.get("/api/hosts/pair-decision", (c) => c.json({ error: "never over an attempt" }, 418));
  return listen(app, injectWebSocket as never);
}

async function homeDaemon(): Promise<number> {
  const app = new Hono();
  app.use("*", reverseChannelContext(hub));
  const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });
  registerReverseChannelRoute(app, upgradeWebSocket as never, hub, { loadRegistry: () => loadHostRegistry(join(homeDir, "hosts.yaml")) });
  attempts = new ReverseAttempts(hub, { home: () => homeDir, registryPath: () => join(homeDir, "hosts.yaml"), pollMs: 50 });
  const guard = async (c: import("hono").Context, next: import("hono").Next) => {
    if (c.req.header("authorization") !== `Bearer ${OWNER}`) return c.json({ error: "unauthorized" }, 401);
    await next();
  };
  registerAttemptRoutes(app, upgradeWebSocket as never, hub, attempts, guard as never, { dialUrl: () => "https://box-r.example.test" });
  return listen(app, injectWebSocket as never);
}

beforeAll(async () => {
  homeDir = mkdtempSync(join(tmpdir(), "c4-home-"));
  machineDir = mkdtempSync(join(tmpdir(), "c4-machine-"));
  machinePort = await machineDaemon();
  homePort = await homeDaemon();
});
afterAll(() => { for (const s of servers) s.close(); rmSync(homeDir, { recursive: true, force: true }); rmSync(machineDir, { recursive: true, force: true }); });

const owner = (path: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${homePort}${path}`, { ...init, headers: { authorization: `Bearer ${OWNER}`, "content-type": "application/json", ...(init.headers ?? {}) } });
async function newAttempt(id: string): Promise<string> {
  const r = await owner("/api/hosts/reverse-attempts", { method: "POST", body: JSON.stringify({ id, requester: "Home machine" }) });
  expect(r.status).toBe(200);
  const j = await r.json() as { attempt: string; command: string };
  expect(j.command).toBe(`rig host dial-home https://box-r.example.test --attempt ${j.attempt}`);
  return j.attempt;
}
const dialer = () => new HomeDialer({ home: () => machineDir, token: MACHINE_TOKEN, localUrl: () => `http://127.0.0.1:${machinePort}` });

describe("pairing over an attempt connection", () => {
  it("the owner's attempt API is behind the operator bearer and off the reverse-channel prefix; an attempt is claimed only by an upgrade", async () => {
    expect((await fetch(`http://127.0.0.1:${homePort}/api/hosts/reverse-attempts`, { method: "POST", body: "{}" })).status).toBe(401);
    const a = await newAttempt("mini");
    // A plain GET can't burn it (426 before the claim), and a made-up id is refused.
    expect((await fetch(`http://127.0.0.1:${homePort}/api/reverse-channel/attempt/${a}`)).status).toBe(426);
    expect(attempts.get(a)?.used).toBe(false);
    expect((await owner(`/api/hosts/reverse-attempts/${a}`)).status).toBe(200);
    expect(attemptAllows("POST", "/api/hosts/pair-request")).toBe(true);
    expect(attemptAllows("GET", "/api/hosts/pair-request/00000000-0000-4000-8000-000000000001")).toBe(true);
    for (const [m, p] of [["POST", "/api/hosts/pair-decision"], ["GET", "/api/queue/list"], ["GET", "/api/hosts/pair-request/../../queue/list"], ["DELETE", "/api/hosts/pair-request"]])
      expect(attemptAllows(m!, p!), `${m} ${p}`).toBe(false);
  });

  it("links: the person's approval on the machine comes before the token; then the machine saves where home is and dials in itself", async () => {
    const a = await newAttempt("mini");
    const d = dialer();
    const linking = d.link(`http://127.0.0.1:${homePort}`, a);
    await until(() => d.status().state === "linking" && (d.status() as { code: string | null }).code !== null && attempts.get(a)?.code !== undefined);
    expect((d.status() as { code: string }).code).toBe(attempts.get(a)?.code);
    expect(handedOver).toEqual([]);                       // nothing crossed before the person decided
    const pairId = `00000000-0000-4000-8000-${String(Number(attempts.get(a)!.code) - 100000).padStart(12, "0")}`;
    decidedAt = Date.now(); decisions.set(pairId, "approved");
    const result = await linking;
    expect(result).toMatchObject({ outcome: "approved", hostId: "mini" });
    expect(tokenReadAt).toBeGreaterThanOrEqual(decidedAt);
    // The home: the token file (0600) and a reverse entry with no address.
    const file = join(homeDir, "secrets", "host-mini.token");
    expect(readFileSync(file, "utf8").trim()).toBe(MACHINE_TOKEN);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const reg = loadHostRegistry(join(homeDir, "hosts.yaml"));
    expect(reg.ok && reg.registry.reverseHosts).toEqual([expect.objectContaining({ id: "mini", transport: "reverse", bearer_file: file })]);
    // The machine: where home is, no secret; and it's dialing.
    expect(JSON.parse(readFileSync(join(machineDir, "dial-home.json"), "utf8"))).toMatchObject({ homeUrl: `http://127.0.0.1:${homePort}`, hostId: "mini" });
    expect(readFileSync(join(machineDir, "dial-home.json"), "utf8")).not.toContain(MACHINE_TOKEN);
    // The home registers the socket before this daemon handles its own open event, so wait for both sides, not only the home's.
    await until(() => hub.isConnected("mini") && d.status().state === "connected");
    expect(d.status()).toMatchObject({ state: "connected", hostId: "mini", lastLink: { outcome: "approved" } });
    d.stop();
    await until(() => !hub.isConnected("mini"));
  });

  it("a fresh daemon start reads dial-home.json and dials again with no attempt (the link survives restarts)", async () => {
    const d = dialer();
    d.start();
    await until(() => hub.isConnected("mini") && d.status().state === "connected");
    expect(d.status()).toMatchObject({ state: "connected" });
    d.stop();
    await until(() => !hub.isConnected("mini"));
  });

  it("a denied attempt hands nothing over and leaves an earlier link as it was", async () => {
    const before = handedOver.length;
    const a = await newAttempt("mini");
    const d = dialer();
    const linking = d.link(`http://127.0.0.1:${homePort}`, a);
    await until(() => attempts.get(a)?.status === "pending");
    const pairId = `00000000-0000-4000-8000-${String(Number(attempts.get(a)!.code) - 100000).padStart(12, "0")}`;
    decisions.set(pairId, "denied");
    expect(await linking).toMatchObject({ outcome: "denied" });
    expect(handedOver.length).toBe(before);
    expect(existsSync(join(machineDir, "dial-home.json"))).toBe(true);
    d.stop();
  });

  it("pairing the same machine again replaces its token file, only after approval; an id another machine holds is refused", async () => {
    const file = join(homeDir, "secrets", "host-mini.token");
    const a = await newAttempt("mini");
    expect(attempts.get(a)?.events[0]?.what).toContain("again");
    const d = dialer();
    const linking = d.link(`http://127.0.0.1:${homePort}`, a);
    await until(() => attempts.get(a)?.status === "pending");
    const pairId = `00000000-0000-4000-8000-${String(Number(attempts.get(a)!.code) - 100000).padStart(12, "0")}`;
    decisions.set(pairId, "approved");
    expect(await linking).toMatchObject({ outcome: "approved", hostId: "mini" });
    expect(readFileSync(file, "utf8").trim()).toBe(MACHINE_TOKEN);
    expect(attempts.get(a)?.events.at(-1)?.what).toContain("replaced");
    d.stop();
    // An http host's id can't be taken over by an attempt.
    const { addHostEntry } = await import("../src/domain/hosts/hosts-registry-writer.js");
    expect(addHostEntry({ id: "vps", transport: "http", url: "http://vps:7433" }, join(homeDir, "hosts.yaml")).ok).toBe(true);
    const r = await owner("/api/hosts/reverse-attempts", { method: "POST", body: JSON.stringify({ id: "vps" }) });
    expect(r.status).toBe(400);
    expect((await r.json() as { message: string }).message).toContain("already another machine's id");
  });

  // dev3's first-time walk: the machine's own refusal ("nobody here to approve") reached neither dial-home nor the person, only "failed".
  it("a pairing this machine refuses over the attempt: dial-home's result carries the machine's own reason", async () => {
    const NOBODY = "No person is registered on the target host, so nobody there can be asked to approve pairing. On the target, register one: rig gateway human add <entityId> --display-name <name> --delivery-class B --default.";
    refusePair = { error: "pair_human_required", message: NOBODY };
    try {
      const a = await newAttempt("mini");
      const d = dialer();
      const result = await d.link(`http://127.0.0.1:${homePort}`, a);
      expect(result).toMatchObject({ outcome: "failed", why: NOBODY });
      expect(d.status()).toMatchObject({ lastLink: { outcome: "failed", attempt: a, why: NOBODY } });
      expect(attempts.get(a)).toMatchObject({ status: "failed", why: NOBODY, used: true });   // a dial that met the refusal used the attempt
      d.stop();
    } finally { refusePair = null; }
  });

  it.each([
    { body: "Internal Server Error", status: 500, kind: "a plain-text body" },
    { body: "{}", status: 409, kind: "JSON with no message" },
  ])("a pairing refused with $kind still says it used the attempt: its HTTP status is the reason", async ({ body, status }) => {
    refusePair = { status, raw: body };
    try {
      const a = await newAttempt("mini");
      const d = dialer();
      const result = await d.link(`http://127.0.0.1:${homePort}`, a);
      expect(result).toMatchObject({ outcome: "failed", why: `Its pairing request answered HTTP ${status} with no reason given.` });
      expect(d.status()).toMatchObject({ lastLink: { outcome: "failed", attempt: a, why: `Its pairing request answered HTTP ${status} with no reason given.` } });
      expect(attempts.get(a)).toMatchObject({ status: "failed", used: true });
      d.stop();
    } finally { refusePair = null; }
  });

  it("a link its setup check refuses leaves the home's attempt unused, and the same command links once the person is registered", async () => {
    const person = { entityId: "ada", address: "ada@external", class: "human" } as HumanFragment;
    let people: LoadResult = { ok: false, error: "no person", noHumans: true } as LoadResult;
    const d = dialer();
    const machineApp = new Hono(); machineApp.route("/api/hosts", hostsRoutes({ bearerToken: MACHINE_TOKEN, homeDialer: d, humanRegistry: () => people }));
    const a = await newAttempt("mini");
    const link = () => machineApp.request("/api/hosts/dial-home", { method: "POST", headers: { authorization: `Bearer ${MACHINE_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ homeUrl: `http://127.0.0.1:${homePort}`, attempt: a }) });
    const refused = await link();
    expect(refused.status).toBe(409);
    expect((await refused.json() as { error: string }).error).toBe("link_setup_needed");
    expect(attempts.get(a)).toMatchObject({ used: false, status: "waiting-for-machine" });
    people = { ok: true, entities: [person] };
    expect((await link()).status).toBe(202);
    await until(() => attempts.get(a)?.status === "pending");
    const pairId = `00000000-0000-4000-8000-${String(Number(attempts.get(a)!.code) - 100000).padStart(12, "0")}`;
    decisions.set(pairId, "approved");
    await until(() => d.status().lastLink?.outcome === "approved");
    expect(d.status().lastLink).toMatchObject({ outcome: "approved", attempt: a });
    expect(d.status().lastLink).not.toHaveProperty("why");
    d.stop();
    await until(() => !hub.isConnected("mini"));
  });
});
