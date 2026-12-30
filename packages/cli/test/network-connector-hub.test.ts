// The outbound connector against a real hub: the daemon's routes behind `rig mcp serve --http` with a grant per
// participant, reached by the connector's own MCP client. A second, local queue takes the work, and what happens there
// comes back to the hub item: queued, picked up, the result, and a revoked grant ending the binding.
//
// Core's own MCP server isn't a network hub of OpenRig 0.8.2: its items carry no connection ids and its rig_team has no
// `you`, which are the network hub's side of that release. So each binding reaches it through networkHub below, which adds
// only those to the real session; the queue under it, and everything these tests prove about it, is Core's own.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { serve, type ServerType } from "@hono/node-server";
import type Database from "better-sqlite3";
import { createTestApp } from "../../daemon/test/helpers/test-app.js";
import { createDb } from "../../daemon/src/db/connection.js";
import { migrate } from "../../daemon/src/db/migrate.js";
import { ALL_MIGRATIONS } from "../../daemon/src/db/all-migrations.js";
import { EventBus } from "../../daemon/src/domain/event-bus.js";
import { QueueRepository } from "../../daemon/src/domain/queue-repository.js";
import { OutboxHandler } from "../../daemon/src/domain/outbox-handler.js";
import { RigRepository } from "../../daemon/src/domain/rig-repository.js";
import { NetworkBindingStore } from "../../daemon/src/domain/network/network-bindings.js";
import { networkClosedElsewhere, networkLocalItemId, runNetworkBindingPass, type NetworkConnectorDeps } from "../../daemon/src/domain/network/network-connector.js";
import { connectMcpHub, type HubConnect, type HubItem } from "../../daemon/src/domain/network/hub-client.js";
import { runStuckSweep } from "../../daemon/src/domain/queue-stuck-sweep.js";
import { addGrant, revokeGrant, startMcpHttpServer } from "../src/mcp-http.js";
import { NETWORK_INSTRUCTIONS_TAG } from "../../daemon/src/domain/network/network-instructions.js";

/** The seat's local work: every item but the standing instructions OpenRig gives a connected seat (network-instructions.ts). */
const workOf = (repo: Pick<QueueRepository, "list">, limit: number) => repo.list({ limit }).filter((i) => !(i.tags ?? []).includes(NETWORK_INSTRUCTIONS_TAG));

let hubDb: Database.Database;
let localDb: Database.Database;
let hubHome: string;
let localHome: string;
let hubRepo: QueueRepository;
let daemon: ServerType;
let hubUrl: string;
let tokenFile: string;
const closers: Array<() => Promise<void>> = [];
const saved = { home: process.env.OPENRIG_HOME, session: process.env.OPENRIG_SESSION_NAME };

/** This seat's participant as a 0.8.2 network knows it: its address (the seat's own name at this machine's id), its
 *  connection and its network. */
const ADDRESS = "dev-impl@lab@host-1a2b3c4d";
const CONNECTION = "con_alex";
const NETWORK = "net7f3a9c";
/** The connection a 0.8.2 network hub would give each of Core's hub seats here. */
const CONNECTIONS: Record<string, string> = { "alex@team": CONNECTION, "lead@team": "con_lead", "other@team": "con_other" };

/** Core's own hub session with what a 0.8.2 network hub adds to its answers, and nothing else: each item's parties'
 *  connections beside their addresses, a team read (rig_team) that answers this participant's address, connection and
 *  network (`you`) and each member's connection, and a create addressed to a connection, which reaches that connection's
 *  seat. The address strings on items stay Core's own: the connector shows them and never matches work by them. */
const networkHub: HubConnect = async (url, token, signal) => {
  const core = await connectMcpHub(url, token, signal);
  const withIds = <T extends HubItem>(item: T): T => ({ ...item,
    sourceConnection: CONNECTIONS[item.sourceSession] ?? null, destinationConnection: CONNECTIONS[item.destinationSession] ?? null });
  const seatOf = (destination: string) => Object.keys(CONNECTIONS).find((seat) => CONNECTIONS[seat] === destination) ?? destination;
  return { ...core,
    listOwned: async (state, limit) => (await core.listOwned(state, limit)).map(withIds),
    show: async (qitemId) => withIds(await core.show(qitemId)),
    create: async (input) => withIds(await core.create(input.destination === undefined ? input : { ...input, destination: seatOf(input.destination) })),
    team: async () => ({ you: { address: ADDRESS, connection: CONNECTION, network: NETWORK },
      seats: Object.entries(CONNECTIONS).map(([session, connection]) => ({ session, connection })) }),
  };
};

const queue = (db: Database.Database) => {
  const repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true, loadHumanRegistry: () => ({ ok: true as const, entities: [] }) });
  repo.attachOutbox(new OutboxHandler(db));
  return repo;
};

beforeEach(async () => {
  hubDb = createDb(":memory:");
  migrate(hubDb, ALL_MIGRATIONS);
  hubHome = fs.mkdtempSync(path.join(os.tmpdir(), "network-hub-"));
  localHome = fs.mkdtempSync(path.join(os.tmpdir(), "network-local-"));
  process.env.OPENRIG_HOME = hubHome;
  process.env.OPENRIG_SESSION_NAME = "env-seat@elsewhere";
  tokenFile = path.join(hubHome, "mcp-http-tokens.json");
  hubRepo = queue(hubDb);
  const inert = async () => ({ ok: false, error: "inert fixture" });
  const { app } = createTestApp(hubDb, { appDeps: {
    sessionTransport: { resolveSessions: async () => ({ ok: false, code: "not_found", error: "inert fixture" }), send: inert, capture: inert, broadcast: inert } as never,
    queueRepo: hubRepo,
  } });
  daemon = await new Promise<ServerType>((resolve) => { const s = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolve(s)); });
  const served = await startMcpHttpServer({ daemonUrl: `http://127.0.0.1:${(daemon.address() as AddressInfo).port}`, host: "127.0.0.1", port: 0, tokenFile });
  closers.push(() => served.close());
  hubUrl = served.url;

  localDb = createDb(":memory:");
  migrate(localDb, ALL_MIGRATIONS);
  const rigs = new RigRepository(localDb);
  const node = rigs.addNode(rigs.createRig("lab").id, "impl", { runtime: "claude-code" });
  localDb.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('s1', ?, 'dev-impl@lab', 'running')").run(node.id);
});

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  await new Promise<void>((resolve) => daemon.close(() => resolve()));
  hubDb.close();
  localDb.close();
  fs.rmSync(hubHome, { recursive: true, force: true });
  fs.rmSync(localHome, { recursive: true, force: true });
  if (saved.home === undefined) delete process.env.OPENRIG_HOME; else process.env.OPENRIG_HOME = saved.home;
  if (saved.session === undefined) delete process.env.OPENRIG_SESSION_NAME; else process.env.OPENRIG_SESSION_NAME = saved.session;
});

it("takes a cut pending page from Core's hub without parsing its page note as JSON", async () => {
  const token = await addGrant(tokenFile, { name: "alex", seat: "alex@team", rigs: ["team"], roots: [], workspace: false, owner: false });
  const tasks = [];
  for (let i = 0; i < 26; i++) tasks.push(await hubRepo.create({ sourceSession: "lead@team", destinationSession: "alex@team", summary: `Task ${i}`, body: `Body ${i}`, nudge: false } as never));
  const localRepo = queue(localDb);
  const bindings = new NetworkBindingStore(localDb, localHome);
  const binding = bindings.create({ session: "dev-impl@lab", hubUrl, hubSeat: ADDRESS, token, allowHttp: true });
  const result = await runNetworkBindingPass({ db: localDb, queueRepo: localRepo, bindings, home: localHome, connect: networkHub }, binding);
  expect(result.error).toBeUndefined();
  expect(result.taken).toBe(26);
  expect(workOf(localRepo, 50)).toHaveLength(26);
  for (const task of tasks) expect(hubRepo.getById(task.qitemId)!.state).toBe("in-progress");
  expect(bindings.get(binding.id)!.lastError).toBeNull();
});

it("takes the participant's item over the wire, carries pickup and the result back, and a revoked grant ends the binding", async () => {
  const token = await addGrant(tokenFile, { name: "alex", seat: "alex@team", rigs: ["team"], roots: [], workspace: false, owner: false });
  // Longer than a list preview, with its end marked, so a shortened body would show.
  const body = `Summarize the release notes. ${"Context. ".repeat(400)}END-OF-BODY`;
  const task = await hubRepo.create({ sourceSession: "lead@team", destinationSession: "alex@team", summary: "Summarize the notes", body, nudge: false } as never);

  const localRepo = queue(localDb);
  const bindings = new NetworkBindingStore(localDb, localHome);
  // The test hub listens on loopback http, so the binding records the person's --allow-http choice. Made with a hub URL,
  // it learns its connection and network from the hub's team read on its first pass.
  const binding = bindings.create({ session: "dev-impl@lab", hubUrl, hubSeat: ADDRESS, token, allowHttp: true });
  const deps: NetworkConnectorDeps = { db: localDb, queueRepo: localRepo, bindings, home: localHome, connect: networkHub };
  const pass = () => runNetworkBindingPass(deps, bindings.get(binding.id)!);
  const notes = () => hubRepo.listTransitions(task.qitemId).map((t) => t.transitionNote).filter(Boolean);

  const first = await pass();
  expect(first.error).toBeUndefined();
  expect(first).toMatchObject({ taken: 1 });
  expect(bindings.get(binding.id)).toMatchObject({ hubSeat: ADDRESS, connectionId: CONNECTION, networkId: NETWORK, lastError: null });
  const [local] = workOf(localRepo, 50);
  expect(local).toMatchObject({ sourceSession: "daemon@kernel", destinationSession: "dev-impl@lab", summary: "From lead@team via network hub: Summarize the notes", state: "pending" });
  expect(local!.body!.split("\n")[0]).toBe(`From lead@team through the network hub ${hubUrl}, as ${ADDRESS} (hub item ${task.qitemId}).`);
  expect(local!.body).toContain(body);
  expect(hubRepo.getById(task.qitemId)!.state).toBe("in-progress");
  expect(notes().at(-1)).toBe("Queued for the connected local seat. Not picked up yet.");
  expect(hubRepo.listTransitions(task.qitemId).find((t) => t.state === "in-progress")?.actorSession).toMatch(/^alex@team/);

  expect(await pass()).toMatchObject({ taken: 0, pickupsSent: 0 });
  expect(workOf(localRepo, 50)).toHaveLength(1);

  localRepo.claim({ qitemId: local!.qitemId, destinationSession: "dev-impl@lab" });
  expect(await pass()).toMatchObject({ pickupsSent: 1 });
  expect(notes().at(-1)).toMatch(/^Picked up by the local seat at /);
  expect(hubRepo.getById(task.qitemId)!.state).toBe("in-progress");

  await localRepo.update({ qitemId: local!.qitemId, actorSession: "dev-impl@lab", state: "done", closureReason: "no-follow-on", resolution: "Three changes; none breaking." });
  expect(await pass()).toMatchObject({ resultsSent: 1 });
  expect(hubRepo.getById(task.qitemId)).toMatchObject({ state: "done", resolution: "Three changes; none breaking." });
  expect(bindings.get(binding.id)!.lastError).toBeNull();

  // A failure and a cancel close the hub item the way its queue takes them: failed, and done with closure reason canceled.
  const failing = await hubRepo.create({ sourceSession: "lead@team", destinationSession: "alex@team", summary: "Build it", body: "Build the release.", nudge: false } as never);
  const dropped = await hubRepo.create({ sourceSession: "lead@team", destinationSession: "alex@team", summary: "Skip it", body: "Maybe not.", nudge: false } as never);
  expect(await pass()).toMatchObject({ taken: 2 });
  const byHub = (id: string) => workOf(localRepo, 50).find((i) => (i.tags ?? []).includes(`network-hub-item:${id}`))!;
  await localRepo.update({ qitemId: byHub(failing.qitemId).qitemId, actorSession: "dev-impl@lab", state: "failed", transitionNote: "The build broke." });
  await localRepo.update({ qitemId: byHub(dropped.qitemId).qitemId, actorSession: "dev-impl@lab", state: "done", closureReason: "canceled", resolution: "Not needed." });
  expect(await pass()).toMatchObject({ resultsSent: 2 });
  expect(hubRepo.getById(failing.qitemId)).toMatchObject({ state: "failed", resolution: "The build broke." });
  expect(hubRepo.getById(dropped.qitemId)).toMatchObject({ state: "done", closureReason: "canceled", resolution: "Not needed." });

  // Two items the requester fails on the hub while they're queued here. Our failed and done results then aren't ours to
  // deliver: the hub items keep their failure, and the receipts say closed elsewhere.
  const theirs = [
    await hubRepo.create({ sourceSession: "lead@team", destinationSession: "alex@team", summary: "One", body: "First.", nudge: false } as never),
    await hubRepo.create({ sourceSession: "lead@team", destinationSession: "alex@team", summary: "Two", body: "Second.", nudge: false } as never),
  ];
  expect(await pass()).toMatchObject({ taken: 2 });
  for (const item of theirs) await hubRepo.update({ qitemId: item.qitemId, actorSession: "lead@team", state: "failed", resolution: "Dropped by the requester." } as never);
  await localRepo.update({ qitemId: byHub(theirs[0]!.qitemId).qitemId, actorSession: "dev-impl@lab", state: "failed", transitionNote: "Could not finish." });
  await localRepo.update({ qitemId: byHub(theirs[1]!.qitemId).qitemId, actorSession: "dev-impl@lab", state: "done", closureReason: "no-follow-on", resolution: "Finished it." });
  expect(await pass()).toMatchObject({ resultsSent: 0 });
  for (const item of theirs) expect(hubRepo.getById(item.qitemId)).toMatchObject({ state: "failed", resolution: "Dropped by the requester." });
  expect(localDb.prepare("SELECT DISTINCT outcome FROM network_receipts WHERE hub_qitem_id IN (?, ?)").all(theirs[0]!.qitemId, theirs[1]!.qitemId)).toEqual([{ outcome: "closed_on_hub" }]);

  // An operator on the hub hands the original on to another seat while it's queued here. It's closed to the connector:
  // nothing is written to it, the original and its successor are unchanged, status shows it, and it isn't retried.
  const handed = await hubRepo.create({ sourceSession: "lead@team", destinationSession: "alex@team", summary: "Three", body: "Third.", nudge: false } as never);
  expect(await pass()).toMatchObject({ taken: 1 });
  const { created: successor } = await hubRepo.handoff({ qitemId: handed.qitemId, fromSession: "lead@team", toSession: "other@team", nudge: false });
  const before = hubRepo.listTransitions(handed.qitemId).length;
  await localRepo.update({ qitemId: byHub(handed.qitemId).qitemId, actorSession: "dev-impl@lab", state: "done", closureReason: "no-follow-on", resolution: "Done here." });
  expect(await pass()).toMatchObject({ resultsSent: 0 });
  expect(hubRepo.getById(handed.qitemId)!.state).toBe("handed-off");
  expect(hubRepo.listTransitions(handed.qitemId)).toHaveLength(before);
  expect(hubRepo.getById(successor.qitemId)).toMatchObject({ state: "pending", destinationSession: "other@team" });
  expect(networkClosedElsewhere(localDb, binding.id)).toContainEqual(expect.objectContaining({ hubItem: handed.qitemId, localItem: byHub(handed.qitemId).qitemId,
    note: expect.stringContaining("closed elsewhere (handed-off") }));
  await pass();
  expect(hubRepo.listTransitions(handed.qitemId)).toHaveLength(before);

  await revokeGrant(tokenFile, "alex");
  expect(await pass()).toMatchObject({ error: "revoked" });
  expect(bindings.get(binding.id)!.state).toBe("revoked");
});

it("a lead's aggregate over its own local child work comes back once on the original hub request, and an open parent publishes nothing early", async () => {
  const token = await addGrant(tokenFile, { name: "alex", seat: "alex@team", rigs: ["team"], roots: [], workspace: false, owner: false });
  const task = await hubRepo.create({ sourceSession: "lead@team", destinationSession: "alex@team", summary: "Ship the fix", body: "Fix the bug and have it reviewed.", nudge: false } as never);
  const localRepo = queue(localDb);
  const bindings = new NetworkBindingStore(localDb, localHome);
  const binding = bindings.create({ session: "dev-impl@lab", hubUrl, hubSeat: ADDRESS, token, allowHttp: true });
  const pass = () => runNetworkBindingPass({ db: localDb, queueRepo: localRepo, bindings, home: localHome, connect: networkHub }, bindings.get(binding.id)!);
  const hubItem = () => hubRepo.getById(task.qitemId)!;

  expect(await pass()).toMatchObject({ taken: 1 });
  const [parent] = workOf(localRepo, 50);
  localRepo.claim({ qitemId: parent!.qitemId, destinationSession: "dev-impl@lab" });

  // The lead delegates through ordinary local rows and waits on each in turn.
  const build = await localRepo.create({ sourceSession: "dev-impl@lab", destinationSession: "builder@lab", summary: "Build the fix", body: "Fix the bug.", nudge: false } as never);
  const review = await localRepo.create({ sourceSession: "dev-impl@lab", destinationSession: "reviewer@lab", summary: "Review the fix", body: "Review the build.", nudge: false } as never);
  await localRepo.update({ qitemId: parent!.qitemId, actorSession: "dev-impl@lab", state: "blocked", blockedOn: build.qitemId, transitionNote: "Waiting on the build." });
  expect(await pass()).toMatchObject({ pickupsSent: 1, resultsSent: 0 });
  expect(hubItem()).toMatchObject({ state: "in-progress", resolution: null });

  localRepo.claim({ qitemId: build.qitemId, destinationSession: "builder@lab" });
  await localRepo.update({ qitemId: build.qitemId, actorSession: "builder@lab", state: "done", closureReason: "no-follow-on", resolution: "Built: the fix is in commit abc123." });
  await localRepo.update({ qitemId: parent!.qitemId, actorSession: "dev-impl@lab", state: "blocked", blockedOn: review.qitemId, transitionNote: "Waiting on the review." });
  // A finished child isn't a result: the parent is still open, so nothing final goes to the hub.
  expect(await pass()).toMatchObject({ resultsSent: 0 });
  expect(hubItem()).toMatchObject({ state: "in-progress", resolution: null });

  localRepo.claim({ qitemId: review.qitemId, destinationSession: "reviewer@lab" });
  await localRepo.update({ qitemId: review.qitemId, actorSession: "reviewer@lab", state: "done", closureReason: "no-follow-on", resolution: "Reviewed: approve." });
  const children = [localRepo.getById(build.qitemId)!, localRepo.getById(review.qitemId)!];
  const aggregate = children.map((child) => child.resolution).join(" ");
  await localRepo.update({ qitemId: parent!.qitemId, actorSession: "dev-impl@lab", state: "done", closureReason: "no-follow-on", resolution: aggregate });
  expect(await pass()).toMatchObject({ resultsSent: 1 });
  expect(hubItem()).toMatchObject({ state: "done", closureReason: "no-follow-on", resolution: "Built: the fix is in commit abc123. Reviewed: approve." });

  // Once: a further pass writes nothing, and the children's own words never reached the hub as notes.
  const transitions = hubRepo.listTransitions(task.qitemId);
  await pass();
  expect(hubRepo.listTransitions(task.qitemId)).toHaveLength(transitions.length);
  expect(transitions.filter((t) => t.state === "done")).toHaveLength(1);
  expect(transitions.map((t) => t.transitionNote ?? "").join("\n")).not.toMatch(/Waiting on|Built:.*\n.*Reviewed:/);
});

it("an item the seat holds past the hub's stall threshold: the hub's stuck sweep asks the participant, and the connector answers it there instead of carrying it to the seat", async () => {
  const token = await addGrant(tokenFile, { name: "alex", seat: "alex@team", rigs: ["team"], roots: [], workspace: false, owner: false });
  const task = await hubRepo.create({ sourceSession: "lead@team", destinationSession: "alex@team", summary: "Review the plan", body: "Review the plan.", nudge: false } as never);
  const localRepo = queue(localDb);
  const bindings = new NetworkBindingStore(localDb, localHome);
  const binding = bindings.create({ session: "dev-impl@lab", hubUrl, hubSeat: ADDRESS, token, allowHttp: true });
  const pass = () => runNetworkBindingPass({ db: localDb, queueRepo: localRepo, bindings, home: localHome, connect: networkHub }, bindings.get(binding.id)!);
  expect(await pass()).toMatchObject({ taken: 1 });

  // Ten minutes on, with the seat still working on it here: nothing new has reached the hub item since it was queued.
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(Date.now() + 10 * 60_000);
    const swept = await runStuckSweep({ db: hubDb, queueRepo: hubRepo, resolveOrchestrator: () => null, sessionConfirmedMissing: () => false });
    const found = swept.findings.find((f) => f.qitemId === task.qitemId && f.action === "created");
    // The hub's finding goes to the claimant: the participant this binding connects.
    expect(hubRepo.getById(found!.findingQitemId)).toMatchObject({ destinationSession: "alex@team", state: "pending" });
    expect(await pass()).toMatchObject({ taken: 0, findingsAnswered: 1 });
    // The seat holds only the work it was sent; the finding is answered on the hub.
    expect(workOf(localRepo, 50)).toHaveLength(1);
    expect(hubRepo.getById(found!.findingQitemId)).toMatchObject({ state: "done", closureReason: "no-follow-on",
      resolution: `${ADDRESS} holds ${task.qitemId} through a connected OpenRig: it's queued for the seat there and not picked up yet. That OpenRig follows it and brings its result back to ${task.qitemId}.` });
    expect(hubRepo.getById(task.qitemId)!.state).toBe("in-progress");
    // Answered, the same stall isn't asked about again: the sweep files a new finding only on newer evidence.
    vi.setSystemTime(Date.now() + 5 * 60_000);
    const again = await runStuckSweep({ db: hubDb, queueRepo: hubRepo, resolveOrchestrator: () => null, sessionConfirmedMissing: () => false });
    expect(again.findings.filter((f) => f.qitemId === task.qitemId && f.action === "created")).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

it("a participant the network renames keeps its connection: the item it holds stays one local item under the same id, and new work still reaches it", async () => {
  const token = await addGrant(tokenFile, { name: "alex", seat: "alex@team", rigs: ["team"], roots: [], workspace: false, owner: false });
  const task = await hubRepo.create({ sourceSession: "lead@team", destinationSession: "alex@team", summary: "Before", body: "Before the rename.", nudge: false } as never);
  const localRepo = queue(localDb);
  const bindings = new NetworkBindingStore(localDb, localHome);
  const binding = bindings.create({ session: "dev-impl@lab", hubUrl, hubSeat: ADDRESS, token, allowHttp: true });
  const pass = () => runNetworkBindingPass({ db: localDb, queueRepo: localRepo, bindings, home: localHome, connect: networkHub }, bindings.get(binding.id)!);
  expect(await pass()).toMatchObject({ taken: 1 });
  const [held] = workOf(localRepo, 50);
  // The local id is derived from the seat's node, the connection and the hub item: never the address.
  expect(held!.qitemId).toBe(networkLocalItemId({ nodeId: binding.nodeId, connectionId: CONNECTION }, task.qitemId));

  // The hub answers a new address for the same connection (a rename or a location fix), written on the same binding.
  const renamed = "ops-impl@lab@host-1a2b3c4d";
  bindings.updateFromHub(binding.id, { hubSeat: renamed, connection: CONNECTION, network: NETWORK });
  localRepo.claim({ qitemId: held!.qitemId, destinationSession: "dev-impl@lab" });
  const after = await hubRepo.create({ sourceSession: "lead@team", destinationSession: "alex@team", summary: "After", body: "After the rename.", nudge: false } as never);
  expect(await pass()).toMatchObject({ taken: 1, pickupsSent: 1 });
  const local = workOf(localRepo, 50);
  expect(local).toHaveLength(2);
  expect(local.filter((i) => (i.tags ?? []).includes(`network-hub-item:${task.qitemId}`)).map((i) => i.qitemId)).toEqual([held!.qitemId]);
  expect(local.find((i) => (i.tags ?? []).includes(`network-hub-item:${after.qitemId}`))!.body!.split("\n")[0])
    .toBe(`From lead@team through the network hub ${hubUrl}, as ${renamed} (hub item ${after.qitemId}).`);
  expect(bindings.get(binding.id)).toMatchObject({ hubSeat: renamed, connectionId: CONNECTION, networkId: NETWORK, lastError: null });
});

it("Core's own hub, which sends none of 0.8.2's ids: a binding made with its URL learns none and takes nothing, and one with its ids takes none of the work sent without them; both say why", async () => {
  const token = await addGrant(tokenFile, { name: "alex", seat: "alex@team", rigs: ["team"], roots: [], workspace: false, owner: false });
  const task = await hubRepo.create({ sourceSession: "lead@team", destinationSession: "alex@team", summary: "Unmatched", body: "Sent without ids.", nudge: false } as never);
  const localRepo = queue(localDb);
  const bindings = new NetworkBindingStore(localDb, localHome);
  // No 0.8.2 double: the connector's own client against Core's hub as it is.
  const deps: NetworkConnectorDeps = { db: localDb, queueRepo: localRepo, bindings, home: localHome };

  // Made with a hub URL, it would learn its connection and network from the hub's team read, which gives no `you` here.
  const direct = bindings.create({ session: "dev-impl@lab", hubUrl, hubSeat: ADDRESS, token, allowHttp: true });
  expect(await runNetworkBindingPass(deps, direct)).toMatchObject({ error: "hub_ids", taken: 0 });
  expect(bindings.get(direct.id)).toMatchObject({ state: "active", connectionId: null, networkId: null,
    lastError: expect.stringMatching(/^Waiting for the hub's ids for this participant \(its connection and network\), so no work is taken yet\./) });
  bindings.disconnect(direct.id);

  // With its ids, as an account answers them: the hub's item, which names no connection, isn't taken as this one's.
  const listed = bindings.create({ session: "dev-impl@lab", hubUrl, hubSeat: ADDRESS, token, allowHttp: true, connection: CONNECTION, network: NETWORK });
  expect(await runNetworkBindingPass(deps, listed)).toMatchObject({ error: "hub_ids", taken: 0 });
  expect(bindings.get(listed.id)!.lastError).toBe("The hub sent work without connection ids (1 item), so it wasn't taken: this version of OpenRig takes only work the hub addresses to this participant's connection. A hub for this version of OpenRig sends them.");
  expect(workOf(localRepo, 50)).toHaveLength(0);
  expect(hubRepo.getById(task.qitemId)!.state).toBe("pending");
});
