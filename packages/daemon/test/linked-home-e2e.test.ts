// END TO END: a person at the home answers a card that lives on a computer linked to it. The home's real Mission Control forward
// (body hostId) goes out over a real reverse channel, which the linked computer's real dialer opened; the linked computer's real route
// and write contract record it as "<name> on <home>, as <home> reported". The linked computer is a default install: it dialed with a
// link token and has no operator token of its own. Right after a first link it hasn't learned its home's id yet (the dialer reads it
// from the home's /healthz once the channel opens), and the link's own mark admits the answer then too. Two daemons on loopback.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { createNodeWebSocket } from "@hono/node-ws";
import { serve, type ServerType } from "@hono/node-server";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { MissionControlWriteContract } from "../src/domain/mission-control/mission-control-write-contract.js";
import { MissionControlActionLog } from "../src/domain/mission-control/mission-control-action-log.js";
import { missionControlRoutes } from "../src/routes/mission-control.js";
import { setSelfHostId } from "../src/domain/hosts/fanout-contract.js";
import { validateHostRegistry, type HostRegistry } from "../src/domain/hosts/hosts-registry-reader.js";
import { ReverseChannelHub, registerReverseChannelRoute, reverseChannelContext, runReverseChannelDialer } from "../src/domain/hosts/reverse-channel.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const HOME_ID = "host-home5e7a";
const LINK_TOKEN = "the-link-token-this-computer-dialed-with";
process.env.LAPTOP_LINK_TOKEN = LINK_TOKEN;
const PERSON = "maya@external";
const SAID = "Maya Lin on Maya's Studio, as Maya's Studio reported";

const servers: ServerType[] = [];
const listen = (app: Hono, inject?: (s: ServerType) => void) => new Promise<number>((resolve) => {
  const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port));
  inject?.(server); servers.push(server);
});
const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error("condition not met in time"); await new Promise((r) => setTimeout(r, 10)); }
};

// ---- the linked computer: a default install (no operator token), its real route and write contract ----
let db: Database.Database;
let repo: QueueRepository;
let openrigHome: string;
let learned: string | null = HOME_ID;   // the home's id as this computer has learned it (dial-home.json's homeHostId), or not yet
let laptopPort = 0;
async function laptopDaemon(): Promise<number> {
  const app = new Hono();
  app.use("*", async (c, next) => {
    const bus = new EventBus(db);
    c.set("queueRepo" as never, repo as never); c.set("eventBus" as never, bus as never);
    c.set("missionControlWriteContract" as never, new MissionControlWriteContract({ db, eventBus: bus, queueRepo: repo, actionLog: new MissionControlActionLog(db), homeHostId: () => learned }) as never);
    await next();
  });
  app.route("/api/mission-control", missionControlRoutes({}));
  return listen(app);
}

// ---- the home: its real Mission Control forward, over the channel the laptop dials ----
const loaded = validateHostRegistry({ hosts: [{ id: "laptop", transport: "reverse", bearer_env: "LAPTOP_LINK_TOKEN" }] }, "test");
if (!loaded.ok) throw new Error(loaded.error);
const registry: HostRegistry = loaded.registry;
const hub = new ReverseChannelHub({ pingMs: 200 });
let homePort = 0;
async function homeDaemon(): Promise<number> {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("hostRegistryLoader" as never, (() => ({ ok: true, registry })) as never);
    c.set("remoteFetchImpl" as never, (async () => { throw new Error("the home never dials the laptop"); }) as never);
    await next();
  });
  app.use("*", reverseChannelContext(hub));
  const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });
  registerReverseChannelRoute(app, upgradeWebSocket as never, hub, { loadRegistry: () => ({ ok: true, registry }), env: { LAPTOP_LINK_TOKEN: LINK_TOKEN } });
  app.route("/api/mission-control", missionControlRoutes());
  return listen(app, injectWebSocket as never);
}

let dialer: AbortController | null = null;
beforeAll(async () => {
  setSelfHostId(HOME_ID);   // the home stamps its own id on what it forwards (X-OpenRig-Relay)
  laptopPort = await laptopDaemon();
  homePort = await homeDaemon();
});
afterAll(() => { dialer?.abort(); for (const s of servers) s.close(); setSelfHostId(null); });
beforeEach(async () => {
  openrigHome = mkdtempSync(join(tmpdir(), "linked-home-e2e-"));
  vi.stubEnv("OPENRIG_HOME", openrigHome);
  db = createAllMigrationsTestDb();
  repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
  learned = HOME_ID;
  dialer = new AbortController();
  void runReverseChannelDialer({ homeUrl: `http://127.0.0.1:${homePort}`, hostId: "laptop", token: LINK_TOKEN, localUrl: `http://127.0.0.1:${laptopPort}`,
    signal: dialer.signal, random: () => 0.5 });
  await until(() => hub.isConnected("laptop"));
});
afterEach(async () => { dialer?.abort(); dialer = null; await until(() => !hub.isConnected("laptop")); vi.unstubAllEnvs(); db.close(); rmSync(openrigHome, { recursive: true, force: true }); });

/** What the home's Studio sends its own Core for a person in its room: the card's machine (hostId), the person, the home's notes. */
const forward = (qitemId: string) => fetch(`http://127.0.0.1:${homePort}/api/mission-control/action`, { method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ verb: "answer", qitemId, actorSession: PERSON, decision: "Ship it", hostId: "laptop",
    auditNotes: { operationId: "op-e2e", route: "linked-home", person: { name: "Maya Lin", id: PERSON }, home: "Maya's Studio" } }) });
const ask = () => repo.create({ sourceSession: "writer@team", destinationSession: "sam@external", body: "Ship the draft?", summary: "Ship the draft?",
  humanIntent: "decision", evidenceRef: "/fixture/ask", nudge: false } as never);
const replyOf = (qitemId: string) => repo.list({ limit: 50 }).find((r) => r.replyTo === qitemId);

describe("a home's forward reaches a linked computer and is recorded as its person's", () => {
  it("the home Core's forward over the link: recorded as the person on the home, on a default install with no operator token", async () => {
    const card = await ask();
    const res = await forward(card.qitemId);
    expect(res.status, await res.clone().text()).toBe(200);
    const reply = replyOf(card.qitemId);
    expect(reply).toMatchObject({ sourceSession: PERSON, destinationSession: "writer@team" });
    expect(reply!.body).toContain(`Answered by ${SAID}, on sam@external's ask in OpenRig.`);
  });

  it("right after a first link, before this computer has learned its home's id: the link's own mark admits it", async () => {
    learned = null;
    const card = await ask();
    const res = await forward(card.qitemId);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(replyOf(card.qitemId)!.body).toContain(`Answered by ${SAID}`);
  });

  it("a computer that learned another home's id refuses the forward, recording nothing, and says why", async () => {
    learned = "host-0b1d2e3f";
    const card = await ask();
    const res = await forward(card.qitemId);
    // The home's forward passes the linked computer's refusal on by its code (its own words stay on the computer that refused).
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ error: "remote_action_failed", hostId: "laptop", remoteStatus: 400, detail: "answer_not_recorded" });
    expect(replyOf(card.qitemId)).toBeUndefined();
    expect(repo.getById(card.qitemId)?.state).toBe("pending");
  });
});
