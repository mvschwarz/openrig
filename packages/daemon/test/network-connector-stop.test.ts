// A daemon stop while an enrollment's list is with the account. At each start the connector sends every enrollment's
// participant list again, and a pass sends it for a seat whose name changed since its last list. Each list may wait up to
// the account deadline (30 s), while the daemon's whole stop has 10 s. When the stop reaches the connector:
// - a list still waiting for its turn has sent nothing, so it ends at once;
// - the lists already with the account share one grace (3 s, less when the shutdown budget left is short), and an answer
//   that arrives in it is stored before the connector's step ends;
// - then what's still waiting is closed, and an answer read after that is never used: nothing in it is stored, the log
//   says so, and the next start sends the list again.
// An answer the account sent but this daemon never stored is lost. When it carried a key the account gives only once, the
// next list gets no key, and the binding waits. A list sent for a person's command (a connect, a carry, a request's
// relisting) isn't the connector's, and a stop leaves it alone.
// Real SQLite (all migrations), the real binding and installation stores, and an account double that answers the 0.8.2
// identities shape and decides each answer, spending any key in it, as the list arrives. The clock is fake (setTimeout
// only) except in the one case with a real HTTP account and the real fetch.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createServer, type ServerResponse } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RigRepository } from "../src/domain/rig-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { createDaemonShutdown } from "../src/daemon-shutdown.js";
import { NetworkBindingStore, networkCredentialFile, readNetworkCredential, type NetworkBinding } from "../src/domain/network/network-bindings.js";
import { ACCOUNT_DEADLINE_MS, awaitingReconnectWords, noKeyWords, NetworkInstallationStore, type AccountFetch } from "../src/domain/network/network-installations.js";
import { HubError } from "../src/domain/network/hub-client.js";
import { ACCOUNT_STOP_GRACE_MS, ACCOUNT_STOP_MARGIN_MS, NetworkConnectorService, runNetworkBindingPass, type NetworkConnectorDeps } from "../src/domain/network/network-connector.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const HOST = "host-a";
const SITE = "https://account.example";
const KEY = `oik1_cust_inst-1_${"k".repeat(43)}`;
const NETWORK = { id: "net7f3a9c", handle: "acme", label: "Acme" };
const MCP = "https://account.example/n/acme/mcp";
/** The grace and the margin it leaves, as network-connector.ts sets them (checked in the budget cases). */
const GRACE_MS = 3_000;
const MARGIN_MS = 2_000;
/** What a list the stop cut short says, after its enrollment and network. */
const STOPPED = "This daemon is stopping, so this list was cut short: nothing the account answered was stored here, and the daemon's next start sends the list again.";
/** What a binding waiting for its owner's Reconnect says when the account lists it with no new key. */
// The words the product sets, from the one function that makes them, so a wording change can't split the two. They fit the 500 characters
// a binding's last error keeps, whole (the merge with main found them cut mid-word).
const NO_KEY = noKeyWords("dev-a@lab");
it("the no-key words fit the stored last error whole, and with the longest seat name allowed (128) the way back still does", () => {
  expect(NO_KEY.length).toBeLessThanOrEqual(500);
  const longest = noKeyWords(`${"a".repeat(100)}@${"b".repeat(27)}`);
  expect(longest.indexOf("then runs that command again.") + "then runs that command again.".length).toBeLessThanOrEqual(500);
  expect(longest.slice(0, 500)).toContain(`Run rig network connect ${"a".repeat(100)}@${"b".repeat(27)} to ask`);
});
const WAIT = { timeout: 5_000, interval: 10 };
/** How long the real-HTTP stop may take: its 200 ms grace and the abort, far inside the daemon's budget. */
const PROMPT_MS = 2_000;

type Sent = { local?: string; connection?: string };

/** The account. An enroll gets its key. A participant list is answered entry by entry, each seat at its own name at this
 *  machine's id, on the connection it was sent with, or on a new one with its key. A connection whose owner reconnected it
 *  gets a new key once. The answer is decided, and any key in it counts as given, as the list arrives, before the answer
 *  leaves, so closing the call later undoes nothing there. While held, the answer waits. By default the wait ends when the
 *  call is closed, as fetch's does. */
class Account {
  /** Each participant list, as it reached the account. */
  readonly lists: Sent[][] = [];
  /** Held lists whose call was closed before their answer left. */
  closed = 0;
  /** False: a held list's answer comes once released even when its call was closed, as one already read would. */
  honoursAbort = true;
  /** The network won't keep the seats listed: each entry is refused, which ends its binding here. */
  refuse = false;
  /** Every key the account has given, each once. */
  readonly keys: string[] = [];
  private readonly reconnected = new Set<string>();
  private held: Promise<void> | null = null;
  private minted = 0;

  /** The connection's owner reconnects it on the account page: the next list that names it gets a new key, once. */
  reconnect(connection: string): void { this.reconnected.add(connection); }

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
    const answer = { mcp: MCP, network: NETWORK, participants: body.participants.map((entry) => this.answer(entry, body.host)) };
    const held = this.held;
    if (held && !this.honoursAbort) await held;
    else if (held) {
      await new Promise<void>((resolve, reject) => {
        init.signal.addEventListener("abort", () => { this.closed++; reject(init.signal.reason); }, { once: true });
        void held.then(resolve);
      });
    }
    return reply(200, answer);
  };

  private answer(entry: Sent, host: string): Record<string, unknown> {
    const address = `${entry.local}@${host}`;
    if (this.refuse) return { local: entry.local, refused: "address_taken", message: `${address} is already taken on this network`, holder: address };
    const listed = { local: entry.local, hubSeat: address, state: "connected" };
    if (!entry.connection) return { ...listed, connection: `con_${++this.minted}`, bearer: this.give() };
    if (this.reconnected.delete(entry.connection)) return { ...listed, connection: entry.connection, bearer: this.give() };
    return { ...listed, connection: entry.connection };
  }

  private give(): string {
    const key = `bear-${this.keys.length + 1}`;
    this.keys.push(key);
    return key;
  }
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
let renames = 0;
const releases: Array<() => void> = [];
const services: NetworkConnectorService[] = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  db = cloneAllMigrationsTestDb();
  rigs = new RigRepository(db);
  home = mkdtempSync(join(tmpdir(), "openrig-connector-stop-"));
  account = new Account();
  lines = [];
  hubCalls = 0;
  bindings = new NetworkBindingStore(db, home);
  const log = (line: string) => lines.push(line);
  // The account's real deadline, so a list the stop doesn't close stays open far past the grace.
  store = new NetworkInstallationStore(db, home, { fetch: account.fetch, selfHostId: () => HOST, timeoutMs: ACCOUNT_DEADLINE_MS, log });
  deps = { db, queueRepo: new QueueRepository(db, new EventBus(db), { validateRig: () => true }), bindings, home, installations: store, log,
    // Every pass that gets as far as the hub is counted; none here needs one that answers.
    connect: async () => { hubCalls++; throw new HubError("unavailable", "The hub couldn't be reached: connect ECONNREFUSED"); } };
});
afterEach(async () => {
  for (const release of releases.splice(0)) release();
  vi.useRealTimers();
  for (const service of services.splice(0)) await service.stop({ budgetMs: 0 });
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
  db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES (?, ?, ?, 'running', ?)")
    .run(`sess-renamed-${++seq}`, nodeId, `${pod}-${member}@${rigName}`, `${2998 + ++renames}-01-01 00:00:00`);
}

/** This daemon enrolled, with a seat connected through the account. */
async function connected(session: string) {
  const enrolled = await store.enroll(bindings, { code: "code-1", site: SITE });
  return { binding: await store.connect(bindings, { session }), enrollment: enrolled.id };
}

/** A seat whose key the network refused, so its binding waits, listed, for its owner's Reconnect; and its owner has
 *  reconnected it on the account page, so the next list that names its connection gets its new key, once. */
async function waitingForKey() {
  seat("dev", "a");
  const { binding, enrollment } = await connected("dev-a@lab");
  bindings.awaitReconnect(binding.id, awaitingReconnectWords("dev-a@lab", "The network refused this connection's key."));
  account.reconnect("con_1");
  return { id: binding.id, enrollment };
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

/** Whether the promise has settled yet, read after the clock moves. */
function watch(promise: Promise<unknown>): { settled: boolean } {
  const state = { settled: false };
  void promise.then(() => { state.settled = true; }, () => { state.settled = true; });
  return state;
}
/** The fake clock forward by `ms`, with everything that's queued meanwhile run. */
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const flush = () => advance(0);

/** The daemon's own shutdown, with the connector's step as it's wired in index.ts and 3 s of its budget left, so the
 *  grace is 1 s. */
function shutdownWith(service: NetworkConnectorService, markClean: () => void) {
  const exits: number[] = [];
  const receiptPath = join(home, "daemon-shutdown.json");
  createDaemonShutdown({ receiptPath, timeoutMs: MARGIN_MS + 1_000, exit: (code) => exits.push(code), log: () => {}, markClean,
    phases: [["network-connector", (phase) => service.stop({ budgetMs: phase.remainingMs() })]] })("SIGTERM");
  return { exits, receipt: () => JSON.parse(readFileSync(receiptPath, "utf8")) as Record<string, unknown> };
}

const startLine = (enrollment: string) => `network connector: an enrollment's identities couldn't be sent again at start: ${enrollment} (Acme (acme)): ${STOPPED}`;
const passLine = (bindingId: string, from: string, to: string, enrollment: string) =>
  `network ${bindingId}: this binding records ${from} and its seat is ${to} here, so its enrollment's list was to be sent again, and couldn't be: ${enrollment} (Acme (acme)): ${STOPPED}`;

it("a list with the account when the stop begins has the grace; if no answer comes, it's closed when the grace ends and nothing is stored", async () => {
  seat("dev", "a");
  const { binding, enrollment } = await connected("dev-a@lab");
  const release = hold();
  // Used, this answer would end the binding here and remove its key.
  account.refuse = true;
  const service = started();
  await vi.waitFor(() => expect(account.lists).toHaveLength(2), WAIT);
  const stopping = watch(service.stop());
  await advance(GRACE_MS - 1);
  // Red for a stop that closes the list at once, or doesn't wait for it.
  expect(stopping.settled).toBe(false);
  expect(account.closed).toBe(0);
  await advance(1);
  expect(stopping.settled).toBe(true);
  // Red before: the call stayed open (only its 30 s deadline closed it), and nothing was said.
  expect(account.closed).toBe(1);
  expect(lines).toContain(startLine(enrollment));
  release();
  await flush();
  // Red before: the late answer ended the binding during the daemon's stop.
  expect(bindings.get(binding.id)).toMatchObject({ state: "active", hubSeat: `dev-a@lab@${HOST}`, connectionId: "con_1", participantName: "dev-a@lab" });
  expect(readNetworkCredential(home, binding.id)).toBe("bear-1");
});

it("an answer read after the grace ended is never used, and the step waits until that's settled and said", async () => {
  seat("dev", "a");
  const { binding, enrollment } = await connected("dev-a@lab");
  const release = hold();
  // The answer comes even though the call was closed: it was already on its way.
  account.honoursAbort = false;
  account.refuse = true;
  const service = started();
  await vi.waitFor(() => expect(account.lists).toHaveLength(2), WAIT);
  const stopping = watch(service.stop());
  await advance(GRACE_MS);
  // Red before: stop returned without the start's list.
  expect(stopping.settled).toBe(false);
  release();
  await flush();
  expect(stopping.settled).toBe(true);
  expect(lines).toContain(startLine(enrollment));
  // Red before: the binding was ended by an answer that arrived after the stop began.
  expect(bindings.get(binding.id)).toMatchObject({ state: "active", hubSeat: `dev-a@lab@${HOST}`, connectionId: "con_1" });
  expect(readNetworkCredential(home, binding.id)).toBe("bear-1");
});

it("an answer that arrives within the grace is stored before the step ends: a reconnected seat takes the key the account gave it", async () => {
  const { id } = await waitingForKey();
  const release = hold();
  const service = started();
  await vi.waitFor(() => expect(account.lists).toHaveLength(2), WAIT);
  // The account gave the key as the list arrived.
  expect(account.keys).toEqual(["bear-1", "bear-2"]);
  const stopping = watch(service.stop());
  await advance(1_000);
  // Red for a stop that closes the list at once: the key was never stored.
  expect(stopping.settled).toBe(false);
  release();
  await flush();
  expect(stopping.settled).toBe(true);
  expect(bindings.get(id)).toMatchObject({ state: "active", awaitingReconnectAt: null, connectionId: "con_1", credentialRevision: 1 });
  expect(readNetworkCredential(home, id, 1)).toBe("bear-2");
  expect(lines.join("\n")).not.toContain(STOPPED);
});

it("a pass that fails here during the stop doesn't cut the grace short: the start's answer is still stored, and then the step reports the failure", async () => {
  seat("dev", "a");
  const { binding } = await connected("dev-a@lab");
  // Its owner reconnected it, so the start's answer carries a new key: stored only if the list keeps its grace.
  account.reconnect("con_1");
  const release = hold();
  // Once the stop begins, recording the pass's outcome fails here (a local write error), so its round fails.
  let broken = false;
  const failing = new Proxy(bindings, {
    get(target, key) {
      if (key === "recordError" && broken) return () => { throw new Error("disk I/O error"); };
      const value = Reflect.get(target, key, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  let connects = 0;
  const service = started({ bindings: failing, connect: (_url, _token, signal) => {
    connects++;
    // The hub never answers: the stop closes the call.
    return new Promise<never>((_resolve, reject) => signal?.addEventListener("abort", () => reject(new Error("closed")), { once: true }));
  } });
  await vi.waitFor(() => { expect(account.lists).toHaveLength(2); expect(connects).toBe(1); }, WAIT);
  broken = true;
  const stop = service.stop();
  const stopping = watch(stop);
  await advance(1_000);
  // Red before: the pass's failure ended the step at once, and the cutoff closed the start's list with it.
  expect(stopping.settled).toBe(false);
  expect(account.closed).toBe(0);
  release();
  await flush();
  expect(stopping.settled).toBe(true);
  await expect(stop).rejects.toThrow("disk I/O error");
  expect(bindings.get(binding.id)).toMatchObject({ state: "active", connectionId: "con_1", credentialRevision: 1 });
  expect(readNetworkCredential(home, binding.id, 1)).toBe("bear-2");
  expect(lines.join("\n")).not.toContain(STOPPED);
});

it("the key the account spent on an answer still out when the grace ends is lost: the next start's list gets no key, and the binding waits in the existing words with nothing half-written", async () => {
  const { id, enrollment } = await waitingForKey();
  const release = hold();
  const service = started();
  await vi.waitFor(() => expect(account.lists).toHaveLength(2), WAIT);
  const before = bindings.get(id)!;
  // The account counted the key as given as the list arrived, before its answer left.
  expect(account.keys).toEqual(["bear-1", "bear-2"]);
  const stopping = watch(service.stop());
  await advance(GRACE_MS);
  expect(stopping.settled).toBe(true);
  expect(lines).toContain(startLine(enrollment));
  release();
  await flush();
  // Nothing of the answer was stored: the row is as it was, and there's no key file of either revision.
  expect(bindings.get(id)).toEqual(before);
  expect(existsSync(networkCredentialFile(home, id, before.credentialRevision))).toBe(false);
  expect(existsSync(networkCredentialFile(home, id, before.credentialRevision + 1))).toBe(false);

  // The next start sends the same list. The account gave that connection's key already, so it lists it with no key:
  // another ordinary list doesn't bring the key back, and the binding says it's still waiting.
  started();
  await vi.waitFor(() => expect(bindings.get(id)!.lastError).toBe(NO_KEY), WAIT);
  expect(account.lists).toHaveLength(3);
  expect(account.keys).toEqual(["bear-1", "bear-2"]);
  expect(bindings.get(id)).toEqual({ ...before, lastError: NO_KEY, updatedAt: expect.any(String) });
  expect(bindings.get(id)).toMatchObject({ state: "disconnected", awaitingReconnectAt: expect.any(String), connectionId: "con_1" });
  expect(existsSync(networkCredentialFile(home, id, before.credentialRevision + 1))).toBe(false);
});

it("a start list waiting for its turn behind a person's connect ends at once, without the grace; the connect, and a carry's list after it, go on as before", async () => {
  seat("dev", "a");
  seat("dev", "b");
  const { enrollment } = await connected("dev-a@lab");
  const release = hold();
  // A person's connect has the enrollment's turn, and up to 30 s with the account.
  const connecting = store.connect(bindings, { session: "dev-b@lab" });
  await vi.waitFor(() => expect(account.lists).toHaveLength(2), WAIT);
  const service = started();
  const stopping = watch(service.stop());
  // It had sent nothing, so there's no answer to wait for: the step ends with no time passing.
  await flush();
  expect(stopping.settled).toBe(true);
  // Red before: nothing was said, and the start's list waited for its turn and was sent after the stop.
  expect(lines).toContain(startLine(enrollment));
  // A list with no connector stop, as a carry or a request's relisting sends one, still waits for the connect.
  const carried = store.resync(bindings, enrollment);
  await flush();
  expect(account.lists).toHaveLength(2);
  release();
  expect(await connecting).toMatchObject({ localSession: "dev-b@lab", state: "active", hubSeat: `dev-b@lab@${HOST}`, connectionId: "con_2" });
  expect(await carried).toEqual({ resynced: [enrollment], problems: [] });
  // The connect's list and the carry's, and never the stopped start's (red before: four).
  expect(account.lists).toHaveLength(3);
});

it("a renamed seat: the pass's list waiting for its turn ends at once, the start's list with the account gets the grace, the hub isn't reached, and the next start moves the address", async () => {
  const node = seat("dev", "a");
  const { binding, enrollment } = await connected("dev-a@lab");
  rename(node, "dev", "b");
  const release = hold();
  const asked: Array<string | undefined> = [];
  const installations: NetworkConnectorDeps["installations"] = {
    resync: (listed: NetworkBindingStore, only?: string, opts?: Parameters<NetworkInstallationStore["resync"]>[2]) => { asked.push(only); return store.resync(listed, only, opts); },
  };
  const service = started({ installations });
  // The start's list waits on the account, and the first pass's own list for the renamed seat waits for its turn behind it.
  await vi.waitFor(() => { expect(account.lists).toHaveLength(2); expect(asked).toEqual([undefined, enrollment]); }, WAIT);
  const stopping = watch(service.stop());
  await advance(GRACE_MS - 1);
  // Red before: stop waited for the pass, whose list waited for its turn behind a list with up to 30 s on the account.
  expect(stopping.settled).toBe(false);
  expect(lines).toContain(passLine(binding.id, "dev-a@lab", "dev-b@lab", enrollment));
  await advance(1);
  expect(stopping.settled).toBe(true);
  expect(lines).toContain(startLine(enrollment));
  release();
  await flush();
  expect(bindings.get(binding.id)).toMatchObject({ state: "active", hubSeat: `dev-a@lab@${HOST}`, participantName: "dev-a@lab", connectionId: "con_1" });
  expect(hubCalls).toBe(0);

  // The next start sends the list again, and the account's answer moves the address on the same connection.
  started();
  await vi.waitFor(() => expect(bindings.get(binding.id)).toMatchObject({ state: "active", hubSeat: `dev-b@lab@${HOST}`, participantName: "dev-b@lab", connectionId: "con_1" }), WAIT);
});

it("a pass's list for a renamed seat: an answer within the grace moves the address, one read after the cutoff is never used, and either way the pass stops before the hub", async () => {
  const node = seat("dev", "a");
  const { binding, enrollment } = await connected("dev-a@lab");
  rename(node, "dev", "b");
  // The stop has begun, and the grace hasn't ended: the answer is stored.
  const release = hold();
  const stop = new AbortController();
  const inGrace = runNetworkBindingPass(deps, bindings.get(binding.id)!, { signal: stop.signal, accountCutoff: new AbortController().signal });
  await vi.waitFor(() => expect(account.lists).toHaveLength(2), WAIT);
  stop.abort();
  release();
  expect(await inGrace).toMatchObject({ bindingId: binding.id, error: "unavailable" });
  // Red for a stop that closes the list at once: the answer wasn't used.
  expect(bindings.get(binding.id)).toMatchObject({ state: "active", hubSeat: `dev-b@lab@${HOST}`, participantName: "dev-b@lab", connectionId: "con_1" });
  expect(hubCalls).toBe(0);

  // After the cutoff, an answer that was already on its way when the call was closed is never used.
  rename(node, "dev", "c");
  const late = hold();
  account.honoursAbort = false;
  const cut = new AbortController();
  const after = runNetworkBindingPass(deps, bindings.get(binding.id)!, { signal: cut.signal, accountCutoff: cut.signal });
  await vi.waitFor(() => expect(account.lists).toHaveLength(3), WAIT);
  cut.abort();
  late();
  expect(await after).toMatchObject({ error: "unavailable" });
  // Red before: the late answer moved the address, and the pass went on to the hub.
  expect(bindings.get(binding.id)).toMatchObject({ hubSeat: `dev-b@lab@${HOST}`, participantName: "dev-b@lab" });
  expect(hubCalls).toBe(0);
  expect(lines).toContain(passLine(binding.id, "dev-b@lab", "dev-c@lab", enrollment));

  // Control: with no stop, the answer moves the address and the pass goes on to the hub, as before.
  account.honoursAbort = true;
  await runNetworkBindingPass(deps, bindings.get(binding.id)!, { signal: new AbortController().signal });
  expect(bindings.get(binding.id)).toMatchObject({ hubSeat: `dev-c@lab@${HOST}`, participantName: "dev-c@lab", connectionId: "con_1" });
  expect(hubCalls).toBe(1);
});

it.each([
  ["no budget given", undefined, GRACE_MS],
  ["9 s of the budget left", 9_000, GRACE_MS],
  ["2.5 s of the budget left", MARGIN_MS + 500, 500],
  ["only the margin left", MARGIN_MS, 0],
  ["the budget spent", 0, 0],
] as const)("the grace is bounded by the shutdown budget left, keeping the margin for the steps after it (%s)", async (_case, budgetMs, graceMs) => {
  expect([ACCOUNT_STOP_GRACE_MS, ACCOUNT_STOP_MARGIN_MS]).toEqual([GRACE_MS, MARGIN_MS]);
  seat("dev", "a");
  await connected("dev-a@lab");
  hold();
  const service = started();
  await vi.waitFor(() => expect(account.lists).toHaveLength(2), WAIT);
  const stopping = watch(service.stop(budgetMs === undefined ? {} : { budgetMs }));
  if (graceMs > 0) {
    await advance(graceMs - 1);
    expect(stopping.settled).toBe(false);
    await advance(1);
  } else await flush();
  expect(stopping.settled).toBe(true);
  expect(account.closed).toBe(1);
});

it("through the daemon's shutdown with 3 s of its budget left: an answer within the 1 s grace is stored before the daemon marks itself clean, and nothing changes after", async () => {
  const { id } = await waitingForKey();
  const release = hold();
  const service = started();
  await vi.waitFor(() => expect(account.lists).toHaveLength(2), WAIT);
  let atClean: NetworkBinding | undefined;
  const shutdown = shutdownWith(service, () => { atClean = bindings.get(id); });
  await advance(500);
  // Red before: the step passed no budget, or ended without waiting for the list.
  expect(shutdown.exits).toEqual([]);
  release();
  await flush();
  expect(shutdown.exits).toEqual([0]);
  expect(shutdown.receipt()).toMatchObject({ outcome: "clean", phases: [{ name: "network-connector", result: "ok" }] });
  expect(atClean).toMatchObject({ state: "active", credentialRevision: 1 });
  await advance(10_000);
  expect(bindings.get(id)).toEqual(atClean);
});

it("through the daemon's shutdown with 3 s of its budget left: an account that doesn't answer is closed after 1 s, not 3, the daemon marks itself clean, and nothing changes after", async () => {
  const { id, enrollment } = await waitingForKey();
  const release = hold();
  const service = started();
  await vi.waitFor(() => expect(account.lists).toHaveLength(2), WAIT);
  const before = bindings.get(id);
  let atClean: NetworkBinding | undefined;
  const shutdown = shutdownWith(service, () => { atClean = bindings.get(id); });
  await advance(900);
  expect(shutdown.exits).toEqual([]);
  await advance(200);
  // Red before: the step passed no budget; red for a 3 s grace that ignores the budget left.
  expect(shutdown.exits).toEqual([0]);
  expect(shutdown.receipt()).toMatchObject({ outcome: "clean" });
  expect(account.closed).toBe(1);
  expect(lines).toContain(startLine(enrollment));
  expect(atClean).toEqual(before);
  release();
  await advance(10_000);
  expect(bindings.get(id)).toEqual(before);
});

it("against a real account that never answers the start's list, the real fetch is closed when the grace ends", async () => {
  vi.useRealTimers();
  const held: ServerResponse[] = [];
  let closedByClient = 0;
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
      if (++lists > 1) { held.push(res); res.on("close", () => { closedByClient++; }); return; }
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
    // A 200 ms grace: what's left of the budget, past the margin.
    const asked = Date.now();
    await service.stop({ budgetMs: MARGIN_MS + 200 });
    expect(Date.now() - asked).toBeLessThan(PROMPT_MS);
    // Red before: the call stayed open for its 30 s deadline, and nothing was said.
    await vi.waitFor(() => expect(closedByClient).toBe(1), WAIT);
    expect(lines).toContain(startLine(enrolled.id));
    expect(bindings.get(binding.id)).toMatchObject({ state: "active", hubSeat: `dev-a@lab@${HOST}`, connectionId: "con_1" });
  } finally {
    for (const res of held) res.destroy();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
