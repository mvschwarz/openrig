// A daemon stop while an enrollment's list is with the account. At each start the connector sends every enrollment's
// participant list again, and a pass sends it for a seat whose name changed since its last list. Each list may wait up to
// the account deadline (30 s), while the daemon's whole stop has 10 s. The connector's stop closes those lists at once,
// whether they wait for the account or for their turn behind another change, and an answer read after the stop is never
// used: nothing in it is stored, the log says so, and the next start sends the list again. A list sent for a person's
// command (a connect, a carry, a request's relisting) isn't the connector's, and a stop leaves it alone.
// Real SQLite (all migrations), the real binding and installation stores, and an account double that answers the 0.8.2
// identities shape; one case uses a real HTTP account and the real fetch.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createServer, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RigRepository } from "../src/domain/rig-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { NetworkBindingStore, readNetworkCredential } from "../src/domain/network/network-bindings.js";
import { ACCOUNT_DEADLINE_MS, NetworkInstallationStore, type AccountFetch } from "../src/domain/network/network-installations.js";
import { HubError } from "../src/domain/network/hub-client.js";
import { NetworkConnectorService, runNetworkBindingPass, type NetworkConnectorDeps } from "../src/domain/network/network-connector.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const HOST = "host-a";
const SITE = "https://account.example";
const KEY = `oik1_cust_inst-1_${"k".repeat(43)}`;
const NETWORK = { id: "net7f3a9c", handle: "acme", label: "Acme" };
const MCP = "https://account.example/n/acme/mcp";
/** What a list the stop cut short says, after its enrollment and network. */
const STOPPED = "This daemon is stopping, so this list was cut short: nothing the account answered was stored here, and the daemon's next start sends the list again.";
/** How long a stop may take here: far inside the daemon's 10 s, and far short of one list's 30 s with the account. */
const PROMPT_MS = 2_000;
const WAIT = { timeout: 5_000, interval: 10 };

type Sent = { local?: string; connection?: string };

/** The account: an enroll gets its key; a participant list is answered entry by entry, each seat at its own name at this
 *  machine's id, on the connection it was sent with, or a new one with its bearer. While held, a list waits before its
 *  answer; by default the wait ends when the call is closed, as fetch's does. */
class Account {
  /** Each participant list, as it reached the account. */
  readonly lists: Sent[][] = [];
  /** Held lists whose call was closed before they were answered. */
  closed = 0;
  /** False: a held list's answer comes once released even when its call was closed, as one already read would. */
  honoursAbort = true;
  /** The network won't keep the seats listed: each entry is refused, which ends its binding here. */
  refuse = false;
  private held: Promise<void> | null = null;
  private minted = 0;

  hold(): () => void {
    let release!: () => void;
    this.held = new Promise<void>((resolve) => { release = resolve; });
    return () => { this.held = null; release(); };
  }

  readonly fetch: AccountFetch = async (url, init) => {
    if (init.signal.aborted) throw init.signal.reason;
    const reply = (status: number, json: unknown) => ({ status, json: async () => json });
    const path = new URL(url).pathname;
    if (path === "/api/connector/enroll") return reply(200, { installation: { id: "inst-1", name: "lab" }, key: KEY, network: NETWORK });
    const body = JSON.parse(init.body ?? "{}") as { host: string; participants?: Sent[] };
    if (path !== "/api/connector/identities" || !body.participants) return reply(404, { error: "not_found" });
    this.lists.push(body.participants);
    const held = this.held;
    if (held && !this.honoursAbort) await held;
    else if (held) {
      await new Promise<void>((resolve, reject) => {
        init.signal.addEventListener("abort", () => { this.closed++; reject(init.signal.reason); }, { once: true });
        void held.then(resolve);
      });
    }
    return reply(200, { mcp: MCP, network: NETWORK, participants: body.participants.map((entry) => {
      const address = `${entry.local}@${body.host}`;
      if (this.refuse) return { local: entry.local, refused: "address_taken", message: `${address} is already taken on this network`, holder: address };
      if (entry.connection) return { local: entry.local, hubSeat: address, connection: entry.connection, state: "connected" };
      return { local: entry.local, hubSeat: address, connection: `con_${++this.minted}`, state: "connected", bearer: `bear-${this.minted}` };
    }) });
  };
}

let db: Database.Database;
let home: string;
let rigs: RigRepository;
let bindings: NetworkBindingStore;
let store: NetworkInstallationStore;
let account: Account;
let deps: NetworkConnectorDeps;
let lines: string[];
let hubCalls: number;
let seq = 0;
const releases: Array<() => void> = [];
const services: NetworkConnectorService[] = [];

beforeEach(() => {
  db = cloneAllMigrationsTestDb();
  rigs = new RigRepository(db);
  home = mkdtempSync(join(tmpdir(), "openrig-connector-stop-"));
  account = new Account();
  lines = [];
  hubCalls = 0;
  bindings = new NetworkBindingStore(db, home);
  const log = (line: string) => lines.push(line);
  // The account's real deadline, so a list the stop doesn't close stays open well past PROMPT_MS.
  store = new NetworkInstallationStore(db, home, { fetch: account.fetch, selfHostId: () => HOST, timeoutMs: ACCOUNT_DEADLINE_MS, log });
  deps = { db, queueRepo: new QueueRepository(db, new EventBus(db), { validateRig: () => true }), bindings, home, installations: store, log,
    // Every pass that gets as far as the hub is counted; none here needs one that answers.
    connect: async () => { hubCalls++; throw new HubError("unavailable", "The hub couldn't be reached: connect ECONNREFUSED"); } };
});
afterEach(async () => {
  for (const release of releases.splice(0)) release();
  for (const service of services.splice(0)) await service.stop();
  db.close();
  rmSync(home, { recursive: true, force: true });
});

/** A seat as a rig spec makes one: its node `<pod>.<member>` in its pod, with the session `<pod>-<member>@<rig>`. */
function seat(pod: string, member: string, rigName = "lab"): string {
  const rig = rigs.listRigs().find((r) => r.name === rigName) ?? rigs.createRig(rigName);
  const podId = `pod-${rig.id}-${pod}`;
  db.prepare("INSERT OR IGNORE INTO pods (id, rig_id, namespace, label) VALUES (?, ?, ?, ?)").run(podId, rig.id, pod, pod);
  const node = rigs.addNode(rig.id, `${pod}.${member}`, { runtime: "claude-code", podId });
  db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES (?, ?, ?, 'running')").run(`sess-${++seq}`, node.id, `${pod}-${member}@${rigName}`);
  return node.id;
}

/** The seat's pod and member renamed with its node kept: a new logical id and a newer session, so its name here differs
 *  from the one its binding records, and its next pass lists it again first. */
function rename(nodeId: string, pod: string, member: string, rigName = "lab"): void {
  db.prepare("UPDATE nodes SET logical_id = ? WHERE id = ?").run(`${pod}.${member}`, nodeId);
  db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES (?, ?, ?, 'running', '2999-01-01 00:00:00')")
    .run(`sess-renamed-${++seq}`, nodeId, `${pod}-${member}@${rigName}`);
}

/** This daemon enrolled, with a seat connected through the account. */
async function connected(session: string) {
  const enrolled = await store.enroll(bindings, { code: "code-1", site: SITE });
  return { binding: await store.connect(bindings, { session }), enrollment: enrolled.id };
}

function hold(): () => void {
  const release = account.hold();
  releases.push(release);
  return release;
}

function started(extra: Partial<NetworkConnectorDeps> = {}): NetworkConnectorService {
  const service = new NetworkConnectorService({ ...deps, ...extra }, { intervalMs: 30_000, random: () => 0.5 });
  services.push(service);
  service.start();
  return service;
}

/** Whether the promise settles within `ms`. */
async function within(promise: Promise<unknown>, ms = PROMPT_MS): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), ms); });
  try { return await Promise.race([promise.then(() => true), late]); } finally { clearTimeout(timer); }
}

/** Long enough for anything an answer would still set off here. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
const startLine = (enrollment: string) => `network connector: an enrollment's identities couldn't be sent again at start: ${enrollment} (Acme (acme)): ${STOPPED}`;

it("a stop while the start's list waits on an account that doesn't answer closes the call, and the answer is never used", async () => {
  seat("dev", "a");
  const { binding, enrollment } = await connected("dev-a@lab");
  const release = hold();
  // Used, this answer would end the binding here and remove its key.
  account.refuse = true;
  const service = started();
  await vi.waitFor(() => expect(account.lists).toHaveLength(2), WAIT);
  expect(await within(service.stop())).toBe(true);
  // Red before: the call stayed open (only its 30 s deadline closed it), stop didn't wait for it, and nothing was said.
  expect(account.closed).toBe(1);
  expect(lines).toContain(startLine(enrollment));
  release();
  await settle();
  // Red before: the late answer ended the binding during the daemon's stop.
  expect(bindings.get(binding.id)).toMatchObject({ state: "active", hubSeat: `dev-a@lab@${HOST}`, connectionId: "con_1", participantName: "dev-a@lab" });
  expect(readNetworkCredential(home, binding.id)).toBe("bear-1");
});

it("an answer read after the stop began is never used, and stop waits until that's settled and said", async () => {
  seat("dev", "a");
  const { binding, enrollment } = await connected("dev-a@lab");
  const release = hold();
  // The answer comes even though the call was closed: it was already on its way.
  account.honoursAbort = false;
  account.refuse = true;
  const service = started();
  await vi.waitFor(() => expect(account.lists).toHaveLength(2), WAIT);
  const stopping = service.stop();
  release();
  expect(await within(stopping)).toBe(true);
  // Said by the time stop returns. Red before: stop returned without the start's list, and nothing was said.
  expect(lines).toContain(startLine(enrollment));
  await settle();
  // Red before: the binding was ended by an answer that arrived after the stop began.
  expect(bindings.get(binding.id)).toMatchObject({ state: "active", hubSeat: `dev-a@lab@${HOST}`, connectionId: "con_1" });
  expect(readNetworkCredential(home, binding.id)).toBe("bear-1");
});

it("the start's list waiting for its turn behind a person's connect ends at once; the connect, and a carry's list after it, go on as before", async () => {
  seat("dev", "a");
  seat("dev", "b");
  const { enrollment } = await connected("dev-a@lab");
  const release = hold();
  // A person's connect has the enrollment's turn, and up to 30 s with the account.
  const connecting = store.connect(bindings, { session: "dev-b@lab" });
  await vi.waitFor(() => expect(account.lists).toHaveLength(2), WAIT);
  const service = started();
  expect(await within(service.stop())).toBe(true);
  // Red before: nothing was said, and the start's list waited for its turn and was sent after the stop.
  expect(lines).toContain(startLine(enrollment));
  // A list with no connector stop, as a carry or a request's relisting sends one, still waits for the connect.
  const carried = store.resync(bindings, enrollment);
  await settle();
  expect(account.lists).toHaveLength(2);
  release();
  expect(await connecting).toMatchObject({ localSession: "dev-b@lab", state: "active", hubSeat: `dev-b@lab@${HOST}`, connectionId: "con_2" });
  expect(await carried).toEqual({ resynced: [enrollment], problems: [] });
  // The connect's list and the carry's, and never the stopped start's (red before: four).
  expect(account.lists).toHaveLength(3);
});

it("a pass's list for a renamed seat ends with the stop, stores nothing and doesn't reach the hub; the next start moves the address", async () => {
  const node = seat("dev", "a");
  const { binding, enrollment } = await connected("dev-a@lab");
  rename(node, "dev", "b");
  const release = hold();
  const asked: Array<string | undefined> = [];
  const installations: NetworkConnectorDeps["installations"] = {
    resync: (listed: NetworkBindingStore, only?: string, opts?: { signal?: AbortSignal }) => { asked.push(only); return store.resync(listed, only, opts); },
  };
  const service = started({ installations });
  // The start's list waits on the account, and the first pass's own list for the renamed seat waits for its turn behind it.
  await vi.waitFor(() => { expect(account.lists).toHaveLength(2); expect(asked).toEqual([undefined, enrollment]); }, WAIT);
  const returned = await within(service.stop());
  release();
  // Red before: stop waited for the pass, whose list waited for the account for up to 30 s, past the daemon's 10 s.
  expect(returned).toBe(true);
  await settle();
  expect(bindings.get(binding.id)).toMatchObject({ state: "active", hubSeat: `dev-a@lab@${HOST}`, participantName: "dev-a@lab", connectionId: "con_1" });
  expect(hubCalls).toBe(0);
  expect(lines).toEqual(expect.arrayContaining([startLine(enrollment),
    `network ${binding.id}: this binding records dev-a@lab and its seat is dev-b@lab here, so its enrollment's list was to be sent again, and couldn't be: ${enrollment} (Acme (acme)): ${STOPPED}`]));

  // The next start sends the list again, and the account's answer moves the address on the same connection.
  const next = started();
  await vi.waitFor(() => expect(bindings.get(binding.id)).toMatchObject({ state: "active", hubSeat: `dev-b@lab@${HOST}`, participantName: "dev-b@lab", connectionId: "con_1" }), WAIT);
  await next.stop();
});

it("a pass whose renamed seat's answer arrives after the stop stores nothing and stops there; with no stop, the answer moves the address as before", async () => {
  const node = seat("dev", "a");
  const { binding, enrollment } = await connected("dev-a@lab");
  rename(node, "dev", "b");
  const release = hold();
  account.honoursAbort = false;
  const stop = new AbortController();
  const pass = runNetworkBindingPass(deps, bindings.get(binding.id)!, { signal: stop.signal });
  await vi.waitFor(() => expect(account.lists).toHaveLength(2), WAIT);
  stop.abort();
  release();
  expect(await pass).toMatchObject({ bindingId: binding.id, error: "unavailable" });
  // Red before: the late answer moved the address, and the pass went on to the hub.
  expect(bindings.get(binding.id)).toMatchObject({ state: "active", hubSeat: `dev-a@lab@${HOST}`, participantName: "dev-a@lab" });
  expect(hubCalls).toBe(0);
  expect(lines).toContain(`network ${binding.id}: this binding records dev-a@lab and its seat is dev-b@lab here, so its enrollment's list was to be sent again, and couldn't be: ${enrollment} (Acme (acme)): ${STOPPED}`);

  // Control: the same pass under a stop that doesn't come uses the answer and goes on to the hub, as before.
  await runNetworkBindingPass(deps, bindings.get(binding.id)!, { signal: new AbortController().signal });
  expect(bindings.get(binding.id)).toMatchObject({ state: "active", hubSeat: `dev-b@lab@${HOST}`, participantName: "dev-b@lab", connectionId: "con_1" });
  expect(hubCalls).toBe(1);
});

it("against a real account that never answers the start's list, the real fetch is closed by the stop at once", async () => {
  const held: ServerResponse[] = [];
  let lists = 0;
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      const answer = (status: number, body: unknown) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
      const path = new URL(req.url ?? "/", "http://account.invalid").pathname;
      if (path === "/api/connector/enroll") return answer(200, { installation: { id: "inst-1", name: "lab" }, key: KEY, network: NETWORK });
      if (path !== "/api/connector/identities") return answer(404, { error: "not_found" });
      // The connect's list is answered; every later one is never answered.
      if (++lists > 1) { held.push(res); return; }
      const { host } = JSON.parse(raw) as { host: string };
      return answer(200, { mcp: MCP, network: NETWORK,
        participants: [{ local: "dev-a@lab", hubSeat: `dev-a@lab@${host}`, connection: "con_1", state: "connected", bearer: "bear-1" }] });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  try {
    const site = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const real = new NetworkInstallationStore(db, home, { selfHostId: () => HOST, timeoutMs: ACCOUNT_DEADLINE_MS });
    seat("dev", "a");
    const enrolled = await real.enroll(bindings, { code: "code-1", site, allowHttp: true });
    const binding = await real.connect(bindings, { session: "dev-a@lab" });
    const service = started({ installations: real });
    await vi.waitFor(() => expect(held).toHaveLength(1), WAIT);
    expect(await within(service.stop())).toBe(true);
    // Red before: stop returned while the call stayed open for its 30 s, and nothing was said.
    expect(lines).toContain(startLine(enrolled.id));
    expect(bindings.get(binding.id)).toMatchObject({ state: "active", hubSeat: `dev-a@lab@${HOST}`, connectionId: "con_1" });
  } finally {
    for (const res of held) res.destroy();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
