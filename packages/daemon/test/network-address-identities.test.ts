// OpenRig 0.8.2's agent address on the account path. A computer seat joins a network as its own name, `pod-seat@rig`
// read from Core's records of its node (never chosen, never split from a session string), at this machine's id: its
// address is `<local>@<selfHostId>`. The account answers each seat's address, the connection it issued and the network,
// and Core stores what it answers, checked, on the same binding. Real SQLite (all migrations), the real binding and
// installation stores, and an account double that answers the 0.8.2 identities shape: one entry per entry sent, each
// echoing the key it was sent with, in an order Core never relies on. An entry sent by the name it had before 0.8.2 that
// matches nothing is refused there as not found, in the hub's own words.
import { afterEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RigRepository } from "../src/domain/rig-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { NetworkBindingStore, readNetworkCredential, type NetworkBinding, type NetworkBindingError } from "../src/domain/network/network-bindings.js";
import { NetworkInstallationStore, type AccountFetch, type NetworkInstallation } from "../src/domain/network/network-installations.js";
import { noteEndedBindingRequests } from "../src/domain/network/network-requests.js";
import { OPENRIG_SENDER } from "../src/lib/pane-envelope.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const SITE = "https://account.example";
const NETWORK = { id: "net7f3a9c", handle: "acme", label: "Acme" };
const MCP = "https://account.example/n/acme/mcp";
// Red before: the rule's words said pod-member@rig.
const RULE = "A seat's name on a network is pod-seat@rig with exactly one dash: its pod and its member are each lowercase letters and digits only (a-z, 0-9), and its rig is letters, digits, dashes and underscores, at most 128 characters in all.";
/** The rename's remedy for a seat with a binding here: carry it. */
const renamed = (part: string) => `A rename of its ${part} in its rig spec makes a new seat; rig network connect <new seat> --binding <binding id> moves this binding and work there.`;
/** The rename's remedy for a seat with no binding: connect the renamed seat. */
const renamedFirst = (part: string) => `A rename of its ${part} in its rig spec, then launching the rig again, makes a new seat to connect with rig network connect <new seat>.`;
/** Said first in a refusal that keeps a binding active: its seat connects again only once that binding is disconnected. */
const disconnectFirst = (id: string, seat = "<seat>") => `Its binding here (${id}) is still active, so run rig network disconnect ${id} first, then rig network connect ${seat}.`;
/** The kernel's seats, as `specs/rigs/launch/kernel/rig.yaml` declares them: pod and member. */
const KERNEL = [["advisor", "lead"], ["operator", "agent"], ["queue", "worker"]] as const;

/** One entry of the participant list as OpenRig 0.8.2 sends it. */
type Sent = { local?: string; connection?: string; previous?: string; held?: string };
interface Body { instance: string; host: string; hostLabel?: string; participants: Sent[]; leads: string[]; runtimes?: Record<string, string> }
/** `disconnected`: its owner disconnected it on the account and holds it there. `revive`: its owner reconnected it there, so
 *  the next list that names it gets a new key for the same connection. */
interface Participant { installation: string; connection: string; previous: string | null; address: string | null; state: "connected" | "held" | "revoked" | "disconnected"; revive?: boolean }

/** The account and its one network. Every installation (one per enrolled machine) lists its own participants; an address
 *  is unique across the network. */
class Account {
  readonly bodies: Body[] = [];
  readonly participants: Participant[] = [];
  calls = 0;
  /** Answer in the reverse of the order sent: the order is a guarantee, never what Core matches by. */
  reverse = false;
  /** Change an answer before it's sent, as a hub of another shape, or one with a fault, would answer. */
  rewrite: ((answer: { participants: Array<Record<string, unknown>>; mcp: string; network?: unknown }) => unknown) | null = null;
  /** Refuse the whole participant list with this answer, as an account whose hub doesn't take this version's list would. */
  refuseList: { status: number; body: unknown } | null = null;
  private readonly keys = new Map<string, { id: string; instance: string }>();
  private installs = 0;
  private connections = 0;
  private bearers = 0;

  /** A participant listed before 0.8.2, under the name it was listed as then: the hub's migration gave it a connection. */
  seed(installation: string, previous: string, connection: string): void {
    this.participants.push({ installation, connection, previous, address: null, state: "connected" });
  }
  holding(address: string): Participant | undefined { return this.participants.find((p) => p.state !== "revoked" && p.address === address); }
  byConnection(connection: string): Participant | undefined { return this.participants.find((p) => p.connection === connection); }

  readonly fetch: AccountFetch = async (url, init) => {
    this.calls++;
    const path = new URL(url).pathname;
    const reply = (status: number, json: unknown) => ({ status, json: async () => json });
    const body = JSON.parse(init.body ?? "{}") as Record<string, unknown>;
    if (path === "/api/connector/enroll" && init.method === "POST") {
      const id = `inst-${++this.installs}`;
      const key = `key-${this.installs}-${"k".repeat(40)}`;
      this.keys.set(key, { id, instance: body.instance as string });
      return reply(200, { installation: { id, name: "lab" }, key, network: NETWORK });
    }
    if (path === "/api/connector/identities" && init.method === "PUT") {
      const install = this.keys.get((init.headers.Authorization ?? "").replace(/^Bearer /, ""));
      if (!install || install.instance !== body.instance) return reply(401, { error: "not_enrolled" });
      const sent = body as unknown as Body;
      this.bodies.push(sent);
      if (this.refuseList) return reply(this.refuseList.status, this.refuseList.body);
      const mine = this.participants.filter((p) => p.installation === install.id && p.state !== "revoked");
      const kept = new Set<Participant>();
      const answer = sent.participants.map((entry): Record<string, unknown> => {
        const found = entry.connection ? mine.find((p) => p.connection === entry.connection)
          : entry.previous ? mine.find((p) => p.previous === entry.previous) : undefined;
        // Each answer echoes its entry's key: `local`, and for one matched by the name it had before 0.8.2, `previous`.
        const echo = !entry.connection && entry.previous ? { previous: entry.previous } : {};
        if (entry.held) {
          // A held seat sent by an earlier name that matches nothing is refused as not found, in the hub's words.
          if (!found && !entry.connection && entry.previous) {
            return { held: entry.held, ...echo, refused: "not_found", message: "OpenRig has no agent for this seat on this computer. Rename it in its rig spec and connect it again." };
          }
          if (!found) return { held: entry.held, ...echo, ...(entry.connection ? { connection: entry.connection } : {}) };
          found.state = "held"; found.address = null; kept.add(found);
          return { held: "name_rule", connection: found.connection, ...echo };
        }
        const local = entry.local!;
        const address = `${local}@${sent.host}`;
        const holder = this.holding(address);
        // A seat sent by name alone that this installation already lists there is that same participant: an earlier
        // answer was lost, so no new bearer.
        const participant = found ?? (!entry.connection && !entry.previous && holder?.installation === install.id ? holder : undefined);
        if (holder && holder !== participant) return { local, ...echo, refused: "address_taken", message: `${address} is already taken on this network`, holder: address };
        // An earlier name that matches nothing is refused as not found: no connection, no bearer, the hub's words.
        if (!participant && !entry.connection && entry.previous) {
          return { local, ...echo, refused: "not_found", message: `OpenRig has no agent from before for ${local} on this computer, so it wasn't connected. Connect it again with: rig network connect ${local}` };
        }
        if (!participant && entry.connection) {
          return { local, ...echo, refused: "participant_unknown", message: `no participant here was listed as ${entry.connection}` };
        }
        let bearer: string | null = null;
        let p = participant;
        if (!p) {
          p = { installation: install.id, connection: `con_${++this.connections}`, previous: null, address, state: "connected" };
          this.participants.push(p);
          bearer = `bear-${++this.bearers}`;
        }
        // Held by its owner: moved to its address in place, answered disconnected with no key, and kept.
        if (p.state === "disconnected") {
          p.address = address; kept.add(p);
          return { local, ...echo, hubSeat: address, connection: p.connection, state: "disconnected" };
        }
        // Reconnected by its owner: the same connection, with a new key.
        if (p.revive) { delete p.revive; bearer = `bear-${++this.bearers}`; }
        p.address = address; p.state = "connected"; kept.add(p);
        return { local, ...echo, hubSeat: address, connection: p.connection, state: "connected", ...(bearer ? { bearer } : {}) };
      });
      // The list replaces the installation's whole set: a participant left out is removed.
      for (const p of mine) if (!kept.has(p)) p.state = "revoked";
      const out = { participants: this.reverse ? [...answer].reverse() : answer, mcp: MCP, network: NETWORK };
      return reply(200, this.rewrite ? this.rewrite(out) : out);
    }
    return reply(404, { error: "not_found" });
  };
}

/** A machine running OpenRig: its own database, home and id. */
interface Computer { db: Database.Database; home: string; rigs: RigRepository; bindings: NetworkBindingStore; store: NetworkInstallationStore; selfHostId: string | null }

let account = new Account();
const computers: Computer[] = [];
let seq = 0;
afterEach(() => {
  for (const c of computers.splice(0)) { c.db.close(); rmSync(c.home, { recursive: true, force: true }); }
  account = new Account();
});

/** `onBindingEnded`: the hook the daemon gives the store for a binding it ends on its own. */
function computer(selfHostId: string | null, onBindingEnded?: (binding: NetworkBinding) => void): Computer {
  const db = cloneAllMigrationsTestDb();
  const home = mkdtempSync(join(tmpdir(), "openrig-network-address-"));
  const c = { db, home, rigs: new RigRepository(db), bindings: new NetworkBindingStore(db, home), selfHostId } as Computer;
  c.store = new NetworkInstallationStore(db, home, { fetch: account.fetch, selfHostId: () => c.selfHostId, machineName: () => "lab-box-1", timeoutMs: 2000,
    ...(onBindingEnded ? { onBindingEnded } : {}) });
  computers.push(c);
  return c;
}

/** A seat as a rig spec makes one: its node `<pod>.<member>` in its pod (`pod` null: in none), with the session
 *  `<pod>-<member>@<rig>`, or the one given for a seat that kept another name. */
function seat(c: Computer, pod: string | null, member: string, rigName = "lab", session?: string): string {
  const rig = c.rigs.listRigs().find((r) => r.name === rigName) ?? c.rigs.createRig(rigName);
  const podId = pod === null ? null : `pod-${rig.id}-${pod}`;
  if (podId) c.db.prepare("INSERT OR IGNORE INTO pods (id, rig_id, namespace, label) VALUES (?, ?, ?, ?)").run(podId, rig.id, pod, pod);
  const node = c.rigs.addNode(rig.id, pod === null ? member : `${pod}.${member}`, { runtime: "claude-code", ...(podId ? { podId } : {}) });
  c.db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES (?, ?, ?, 'running')")
    .run(`sess-${++seq}`, node.id, session ?? (pod === null ? `${member}@${rigName}` : `${pod}-${member}@${rigName}`));
  return node.id;
}

/** The seat's pod and member renamed with its node kept: the same id, with a new logical id and a new current session.
 *  No command does this today (a rename in the rig spec, then down and up, makes a new node); the state is made here. */
function rename(c: Computer, nodeId: string, pod: string, member: string, rigName = "lab"): void {
  c.db.prepare("UPDATE nodes SET logical_id = ? WHERE id = ?").run(`${pod}.${member}`, nodeId);
  c.db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES (?, ?, ?, 'running', '2999-01-01 00:00:00')")
    .run(`sess-renamed-${++seq}`, nodeId, `${pod}-${member}@${rigName}`);
}

const enroll = (c: Computer) => c.store.enroll(c.bindings, { code: "code-1", site: SITE });

/** A binding made through the account before 0.8.2: its participant name, its address in the old shape, and no connection
 *  or network yet. */
function legacyBinding(c: Computer, enrolled: NetworkInstallation, nodeId: string, participantName: string, n: number): string {
  const id = `netb-${String(n).padStart(20, "0")}`;
  const at = `2026-12-01T00:00:0${n}.000Z`;
  const session = (c.db.prepare("SELECT session_name FROM sessions WHERE node_id = ? ORDER BY created_at DESC, id DESC LIMIT 1").get(nodeId) as { session_name: string }).session_name;
  c.db.prepare(`INSERT INTO network_bindings (id, node_id, local_session, hub_url, hub_seat, state, created_at, updated_at, installation_id, participant_name, account_installation_id)
    VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)`).run(id, nodeId, session, MCP, `${participantName}@n-${NETWORK.id}`, at, at, enrolled.id, participantName, enrolled.installationId);
  return id;
}

/** A binding from before 0.8.2 made with its participant's token, so its credential is here: listed under the name it had
 *  then, its old flat seat, and no connection or network yet. */
function legacyWithToken(c: Computer, enrolled: NetworkInstallation, session: string, participantName: string): string {
  const made = c.bindings.create({ session, hubUrl: MCP, hubSeat: `${session}@${c.selfHostId}`, token: "tok-before",
    installation: { id: enrolled.id, name: participantName, account: enrolled.installationId } });
  c.db.prepare("UPDATE network_bindings SET hub_seat = ? WHERE id = ?").run(`${participantName}@n-${NETWORK.id}`, made.id);
  return made.id;
}

async function refusal(run: Promise<unknown>): Promise<NetworkBindingError> {
  try { await run; } catch (error) { return error as NetworkBindingError; }
  throw new Error("expected a refusal");
}

it("connect lists the seat by its own name with this machine's id as its host, and the binding holds the address, connection and network the account answered as soon as connect returns", async () => {
  const c = computer("host-a");
  const alpha = seat(c, "dev", "alpha"), beta = seat(c, "dev", "beta");
  c.rigs.addEdge(c.rigs.listRigs().find((r) => r.name === "lab")!.id, alpha, beta, "delegates_to");
  const enrolled = await enroll(c);
  const made = await c.store.connect(c.bindings, { session: "dev-alpha@lab" });
  // The first list: the seat by its own name, this machine's id as instance and host, that the account may name this
  // computer's location on its network instead (locations: 1), its name for display only, and
  // the lead (dev-alpha@lab delegates to dev-beta@lab) by its own name too, and what the seat runs, by that name.
  expect(account.bodies[0]).toEqual({ instance: "host-a", host: "host-a", locations: 1, hostLabel: "lab-box-1", participants: [{ local: "dev-alpha@lab" }], leads: ["dev-alpha@lab"],
    runtimes: { "dev-alpha@lab": "claude-code" } });
  // Connect is synchronous: the binding is stored, active, with the ids the account answered, before it returns.
  expect(c.bindings.get(made.id)).toMatchObject({ state: "active", nodeId: alpha, localSession: "dev-alpha@lab", hubUrl: MCP, hubSeat: "dev-alpha@lab@host-a",
    connectionId: "con_1", networkId: "net7f3a9c", installationId: enrolled.id, participantName: "dev-alpha@lab", accountInstallationId: "inst-1" });
  expect(readNetworkCredential(c.home, made.id)).toBe("bear-1");

  const second = await c.store.connect(c.bindings, { session: "dev-beta@lab" });
  // A seat already listed is sent with its connection; the new one by name alone.
  expect(account.bodies[1]).toEqual({ instance: "host-a", host: "host-a", locations: 1, hostLabel: "lab-box-1",
    participants: [{ local: "dev-alpha@lab", connection: "con_1" }, { local: "dev-beta@lab" }], leads: ["dev-alpha@lab"],
    runtimes: { "dev-alpha@lab": "claude-code", "dev-beta@lab": "claude-code" } });
  expect(second).toMatchObject({ hubSeat: "dev-beta@lab@host-a", connectionId: "con_2", networkId: "net7f3a9c", participantName: "dev-beta@lab" });
  expect(c.bindings.get(made.id)).toMatchObject({ id: made.id, hubSeat: "dev-alpha@lab@host-a", connectionId: "con_1" });
});

it.each([
  ["a dashed member", "dev", "research-helper", "lab", "dev-research-helper@lab", `dev-research-helper@lab can't join the network: its member 'research-helper' has a dash. ${RULE} ${renamedFirst("member")}`],
  ["a dashed pod", "my-pod", "lead", "lab", "my-pod-lead@lab", `my-pod-lead@lab can't join the network: its pod 'my-pod' has a dash. ${RULE} ${renamedFirst("pod")}`],
  ["an uppercase member", "dev", "Lead", "lab", "dev-Lead@lab", `dev-Lead@lab can't join the network: its member 'Lead' has an uppercase letter. ${RULE} ${renamedFirst("member")}`],
  ["an underscore in a member", "dev", "qa_lead", "lab", "dev-qa_lead@lab", `dev-qa_lead@lab can't join the network: its member 'qa_lead' has an underscore. ${RULE} ${renamedFirst("member")}`],
  // Red before: "so it has no pod-member name".
  ["a seat in no pod", null, "impl", "lab", "impl@lab", `impl@lab can't join the network: it isn't in a pod, so it has no pod-seat name. ${RULE} ${renamedFirst("pod")}`],
  ["a rig with an @", "dev", "lead", "la@b", "dev-lead@la@b", `dev-lead@la@b can't join the network: its rig 'la@b' has an @. ${RULE} ${renamedFirst("rig")}`],
  ["a name over 128 characters", "dev", "lead", "r".repeat(130), `dev-lead@${"r".repeat(130)}`, `dev-lead@${"r".repeat(130)} can't join the network: its name is 139 characters. ${RULE} ${renamedFirst("pod, member or rig")}`],
] as const)("%s is refused before anything is sent, in words naming the seat, the part and the rule", async (_case, pod, member, rigName, session, words) => {
  const c = computer("host-a");
  seat(c, pod, member, rigName);
  await enroll(c);
  const calls = account.calls;
  const refused = await refusal(c.store.connect(c.bindings, { session }));
  expect(refused).toMatchObject({ code: "seat_name_not_allowed", status: 400 });
  // The seat has no binding to carry, so the remedy is to connect the renamed seat. Red before: it named --binding.
  expect(refused.message).toBe(words);
  expect(refused.message).not.toContain("--binding");
  expect(account.calls).toBe(calls);
  expect(account.bodies).toEqual([]);
  expect(c.bindings.list()).toEqual([]);
});

it.each([
  ["dev", "alpha", "lab"],
  ["orch", "lead", "acme"],
  ["dev", "impl2", "my-rig_2"],
  ["dev", "qa", "Lab"],
] as const)("a seat that keeps the rule joins as its own name, unchanged: %s-%s@%s", async (pod, member, rigName) => {
  const c = computer("host-1a2b3c4d");
  seat(c, pod, member, rigName);
  await enroll(c);
  const session = `${pod}-${member}@${rigName}`;
  const made = await c.store.connect(c.bindings, { session });
  expect(account.bodies.at(-1)!.participants).toEqual([{ local: session }]);
  expect(made).toMatchObject({ localSession: session, participantName: session, hubSeat: `${session}@host-1a2b3c4d`, connectionId: "con_1", state: "active" });
});

it.each([
  ["Kernel", "a reserved name in another case"],
  ["LOCALHOST", "a reserved name in capitals"],
  ["host", "a reserved name"],
  [".hidden", "a first character that isn't a letter or digit"],
  ["h".repeat(65), "65 characters"],
])("a machine whose id is %s (%s) can't be a location, and nothing is sent", async (id) => {
  const c = computer(id);
  seat(c, "dev", "alpha");
  await enroll(c);
  const calls = account.calls;
  const refused = await refusal(c.store.connect(c.bindings, { session: "dev-alpha@lab" }));
  expect(refused).toMatchObject({ code: "location_not_allowed", status: 409 });
  expect(refused.message).toBe(`This machine's id, '${id}', can't be its location on a network: a location starts with a letter or digit, then up to 63 letters, digits, dots, dashes or underscores, and isn't kernel, host, local, external or localhost in any case. The id is set once, at the daemon's first start (from host.name, when that's set then), and this version of OpenRig can't change it afterwards, so this machine can't join a network.`);
  expect(account.calls).toBe(calls);
  expect(c.bindings.list()).toEqual([]);
});

it("a machine id with capitals, a dot or an underscore is a location as it is, never folded", async () => {
  const c = computer("Host_Seven");
  seat(c, "dev", "alpha");
  await enroll(c);
  expect(await c.store.connect(c.bindings, { session: "dev-alpha@lab" })).toMatchObject({ hubSeat: "dev-alpha@lab@Host_Seven" });
  expect(account.bodies[0]).toMatchObject({ instance: "Host_Seven", host: "Host_Seven" });
});

it("an answered address that isn't the seat's own name at this machine's id is refused naming both, never stored, and the seat is dropped again", async () => {
  const c = computer("host-a");
  seat(c, "dev", "alpha");
  await enroll(c);
  account.rewrite = (answer) => ({ ...answer, participants: answer.participants.map((p) => (p.hubSeat ? { ...p, hubSeat: `${p.local}@host-b` } : p)) });
  const refused = await refusal(c.store.connect(c.bindings, { session: "dev-alpha@lab" }));
  expect(refused).toMatchObject({ code: "account_unexpected", status: 502 });
  expect(refused.message).toBe("The account answered the address dev-alpha@lab@host-b for dev-alpha@lab, but this seat's address is dev-alpha@lab@host-a: its own name at this computer's location on the network. Nothing was stored.");
  expect(c.bindings.list()).toEqual([]);
  expect(account.bodies.map((b) => b.participants)).toEqual([[{ local: "dev-alpha@lab" }], []]);
  expect(account.byConnection("con_1")!.state).toBe("revoked");
});

it("a taken address is refused in the network's words, naming this machine's id: no binding", async () => {
  const c = computer("host-a");
  seat(c, "dev", "alpha");
  await enroll(c);
  // Another machine on the network has the same id, so it already holds this seat's address.
  account.participants.push({ installation: "inst-other", connection: "con_other", previous: null, address: "dev-alpha@lab@host-a", state: "connected" });
  const refused = await refusal(c.store.connect(c.bindings, { session: "dev-alpha@lab" }));
  expect(refused).toMatchObject({ code: "address_taken", status: 409 });
  expect(refused.message).toBe("The network refused dev-alpha@lab: dev-alpha@lab@host-a is already taken on this network. Another computer on this network has this computer's location (host-a), so their seats would share addresses. No binding was made.");
  expect(c.bindings.list()).toEqual([]);
});

it.each([
  ["without its network", (answer: Record<string, unknown>) => ({ participants: answer.participants, mcp: answer.mcp }),
    "The account's answer named no network (its network field), which this version of OpenRig needs to know which network its seats are on. Nothing was stored; the account may not support this version's network addresses yet."],
  ["of the earlier shape, its rig at the top and no network", (answer: Record<string, unknown>) => ({ participants: [{ name: "alpha", state: "connected", bearer: "bear-old" }], mcp: answer.mcp, rig: `n-${NETWORK.id}` }),
    "The account's answer named no network (its network field), which this version of OpenRig needs to know which network its seats are on. Nothing was stored; the account may not support this version's network addresses yet."],
  // Every entry unreadable is the earlier shape, still refused whole; one unreadable entry beside others isn't (below).
  // Red before: "answered a participant without its local name".
  ["of the earlier shape, its participants by name", (answer: Record<string, unknown>) => ({ participants: [{ name: "alpha", state: "connected", bearer: "bear-old" }], mcp: answer.mcp, network: NETWORK }),
    "The account answered its participants without their local names (local), the shape earlier OpenRig versions used. Nothing was stored; the account may not support this version's network addresses yet."],
] as const)("an answer %s is refused in words, never read another way, and nothing is stored", async (_case, rewrite, words) => {
  const c = computer("host-a");
  seat(c, "dev", "alpha");
  await enroll(c);
  account.rewrite = rewrite as (answer: Record<string, unknown>) => unknown;
  const refused = await refusal(c.store.connect(c.bindings, { session: "dev-alpha@lab" }));
  expect(refused).toMatchObject({ code: "account_unexpected", status: 502 });
  expect(refused.message).toBe(words);
  expect(c.bindings.list()).toEqual([]);
});

it("a listed seat answered without its connection is refused in words, never stored, and the seat is dropped again", async () => {
  const c = computer("host-a");
  seat(c, "dev", "alpha");
  await enroll(c);
  account.rewrite = (answer) => ({ ...answer, participants: answer.participants.map(({ connection: _connection, ...rest }) => rest) });
  const refused = await refusal(c.store.connect(c.bindings, { session: "dev-alpha@lab" }));
  expect(refused).toMatchObject({ code: "account_unexpected", status: 502 });
  expect(refused.message).toBe("The account listed dev-alpha@lab without its connection (connection), which this version of OpenRig matches its work by. Nothing was stored.");
  expect(c.bindings.list()).toEqual([]);
  expect(account.bodies.at(-1)!.participants).toEqual([]);
});

it("at the start-time list, a binding from before 0.8.2 is sent once by the name it was listed as, and gets its connection on the same binding; its requests take it too", async () => {
  const c = computer("host-a");
  const alpha = seat(c, "dev", "alpha");
  const enrolled = await enroll(c);
  const id = legacyBinding(c, enrolled, alpha, "alpha", 1);
  account.seed("inst-1", "alpha", "con_alex");
  const request = c.db.prepare(`INSERT INTO network_requests (local_qitem_id, binding_id, node_id, hub_url, hub_seat, peer, hub_qitem_id, body_sha256, created_at, settled_at)
    VALUES (?, ?, ?, ?, 'alpha@n-net7f3a9c', 'peer@n-net7f3a9c', ?, 'sha', '2026-12-01T00:00:00.000Z', ?)`);
  request.run("q-open", id, alpha, MCP, "hub-open", null);
  request.run("q-settled", id, alpha, MCP, "hub-settled", "2026-12-02T00:00:00.000Z");

  expect(await c.store.resync(c.bindings)).toEqual({ resynced: [enrolled.id], problems: [] });
  expect(account.bodies.at(-1)).toEqual({ instance: "host-a", host: "host-a", locations: 1, hostLabel: "lab-box-1", participants: [{ local: "dev-alpha@lab", previous: "alpha" }], leads: [],
    runtimes: { "dev-alpha@lab": "claude-code" } });
  expect(c.bindings.get(id)).toMatchObject({ id, state: "active", hubSeat: "dev-alpha@lab@host-a", connectionId: "con_alex", networkId: "net7f3a9c", participantName: "dev-alpha@lab" });
  // Settled ones too, so a same-id retry of one is read as that request. Red before: q-settled kept no connection.
  expect(c.db.prepare("SELECT local_qitem_id AS id, connection_id AS connection FROM network_requests ORDER BY local_qitem_id").all())
    .toEqual([{ id: "q-open", connection: "con_alex" }, { id: "q-settled", connection: "con_alex" }]);
  expect(c.bindings.list()).toHaveLength(1);

  // Once it has its connection, it's sent by it, never by `previous` again.
  await c.store.resync(c.bindings);
  expect(account.bodies.at(-1)!.participants).toEqual([{ local: "dev-alpha@lab", connection: "con_alex" }]);
  expect(c.bindings.get(id)).toMatchObject({ id, connectionId: "con_alex", hubSeat: "dev-alpha@lab@host-a" });
});

it("a binding whose seat breaks the name rule is sent held, never left out: it keeps its answered connection, stays active and shows the rule's words, then resumes on that connection once its seat is renamed", async () => {
  const c = computer("host-a");
  const helper = seat(c, "dev", "research-helper");
  const enrolled = await enroll(c);
  const id = legacyBinding(c, enrolled, helper, "helper", 1);
  account.seed("inst-1", "helper", "con_helper");
  const words = `dev-research-helper@lab can't join the network: its member 'research-helper' has a dash. ${RULE} ${renamed("member")}`;

  await c.store.resync(c.bindings);
  // No name is sent for it: it's held, by the name it was listed as before 0.8.2.
  expect(account.bodies.at(-1)!.participants).toEqual([{ held: "name_rule", previous: "helper" }]);
  // A held seat has no name on the network, so no runtime goes for it.
  expect(account.bodies.at(-1)!.runtimes).toBeUndefined();
  expect(c.bindings.get(id)).toMatchObject({ id, state: "active", connectionId: "con_helper", networkId: "net7f3a9c", lastError: words,
    hubSeat: "helper@n-net7f3a9c", participantName: "helper" });
  expect(account.byConnection("con_helper")!.state).toBe("held");

  // Held with its connection from then on.
  await c.store.resync(c.bindings);
  expect(account.bodies.at(-1)!.participants).toEqual([{ held: "name_rule", connection: "con_helper" }]);
  expect(c.bindings.get(id)).toMatchObject({ state: "active", connectionId: "con_helper", lastError: words });

  // The owner renames the member in its rig spec: the same connection moves to the new address.
  rename(c, helper, "dev", "helper");
  await c.store.resync(c.bindings);
  expect(account.bodies.at(-1)!.participants).toEqual([{ local: "dev-helper@lab", connection: "con_helper" }]);
  expect(account.bodies.at(-1)!.runtimes).toEqual({ "dev-helper@lab": "claude-code" });
  expect(c.bindings.get(id)).toMatchObject({ id, state: "active", connectionId: "con_helper", networkId: "net7f3a9c", hubSeat: "dev-helper@lab@host-a",
    participantName: "dev-helper@lab" });
  expect(account.byConnection("con_helper")).toMatchObject({ state: "connected", address: "dev-helper@lab@host-a" });
  expect(c.bindings.list()).toHaveLength(1);
});

it("each answer is matched by the key its entry echoes, never by its place: two held seats, a listed one and a refused one, answered in reverse, each get their own", async () => {
  const c = computer("host-a");
  const alpha = seat(c, "dev", "alpha"), helper = seat(c, "dev", "research-helper"), qa = seat(c, "dev", "qa_lead"), beta = seat(c, "dev", "beta");
  const enrolled = await enroll(c);
  const ids = { alpha: legacyBinding(c, enrolled, alpha, "alpha", 1), helper: legacyBinding(c, enrolled, helper, "helper", 2),
    qa: legacyBinding(c, enrolled, qa, "qalead", 3), beta: legacyBinding(c, enrolled, beta, "beta", 4) };
  account.seed("inst-1", "alpha", "con_alex");
  account.seed("inst-1", "helper", "con_helper");
  account.seed("inst-1", "qalead", "con_qalead");
  // The hub can't match beta: it isn't listed under that name there.
  account.reverse = true;

  await c.store.resync(c.bindings);
  expect(account.bodies.at(-1)!.participants).toEqual([{ local: "dev-alpha@lab", previous: "alpha" }, { held: "name_rule", previous: "helper" },
    { held: "name_rule", previous: "qalead" }, { local: "dev-beta@lab", previous: "beta" }]);
  expect(c.bindings.get(ids.alpha)).toMatchObject({ state: "active", connectionId: "con_alex", hubSeat: "dev-alpha@lab@host-a", participantName: "dev-alpha@lab" });
  expect(c.bindings.get(ids.helper)).toMatchObject({ state: "active", connectionId: "con_helper",
    lastError: `dev-research-helper@lab can't join the network: its member 'research-helper' has a dash. ${RULE} ${renamed("member")}` });
  expect(c.bindings.get(ids.qa)).toMatchObject({ state: "active", connectionId: "con_qalead",
    lastError: `dev-qa_lead@lab can't join the network: its member 'qa_lead' has an underscore. ${RULE} ${renamed("member")}` });
  // The one the hub can't match is refused as not found: its binding is kept as it is, with no connection, in the hub's words.
  // Red before: that refusal ended beta's binding.
  expect(c.bindings.get(ids.beta)).toMatchObject({ state: "active", connectionId: null, hubSeat: "beta@n-net7f3a9c",
    lastError: `${disconnectFirst(ids.beta, "dev-beta@lab")} OpenRig has no agent from before for dev-beta@lab on this computer, so it wasn't connected. Connect it again with: rig network connect dev-beta@lab.` });
});

it("a renamed seat keeps its connection and its binding: the next list sends its new name by that connection, and its address moves", async () => {
  const c = computer("host-a");
  const alpha = seat(c, "dev", "alpha");
  await enroll(c);
  const made = await c.store.connect(c.bindings, { session: "dev-alpha@lab" });
  expect(made).toMatchObject({ hubSeat: "dev-alpha@lab@host-a", connectionId: "con_1" });
  rename(c, alpha, "dev", "gamma");
  await c.store.resync(c.bindings);
  expect(account.bodies.at(-1)!.participants).toEqual([{ local: "dev-gamma@lab", connection: "con_1" }]);
  expect(c.bindings.get(made.id)).toMatchObject({ id: made.id, state: "active", connectionId: "con_1", networkId: "net7f3a9c", hubSeat: "dev-gamma@lab@host-a",
    participantName: "dev-gamma@lab" });
  expect(c.bindings.list()).toHaveLength(1);
  // The old address is free on the network; the connection is the participant's.
  expect(account.holding("dev-alpha@lab@host-a")).toBeUndefined();
  expect(account.byConnection("con_1")).toMatchObject({ state: "connected", address: "dev-gamma@lab@host-a" });
});

it("the kernel's three seats on two computers on one network: each joins as its own name at its machine's id, distinct addresses, all bound; a third machine with the first's id is refused", async () => {
  const one = computer("host-1a2b3c4d"), two = computer("host-5e6f7a8b");
  for (const c of [one, two]) {
    for (const [pod, member] of KERNEL) seat(c, pod, member, "kernel");
    await enroll(c);
    for (const [pod, member] of KERNEL) await c.store.connect(c.bindings, { session: `${pod}-${member}@kernel` });
  }
  const bound = [one, two].flatMap((c) => c.bindings.active());
  expect(bound.map((b) => b.hubSeat).sort()).toEqual([
    "advisor-lead@kernel@host-1a2b3c4d", "advisor-lead@kernel@host-5e6f7a8b", "operator-agent@kernel@host-1a2b3c4d",
    "operator-agent@kernel@host-5e6f7a8b", "queue-worker@kernel@host-1a2b3c4d", "queue-worker@kernel@host-5e6f7a8b"]);
  expect(new Set(bound.map((b) => b.connectionId)).size).toBe(6);
  expect(bound.every((b) => b.state === "active" && b.networkId === "net7f3a9c" && b.connectionId !== null)).toBe(true);
  // Each machine sent its own id as the host, and its seats by the same names.
  expect(account.bodies.map((b) => b.host)).toEqual([...Array(3).fill("host-1a2b3c4d"), ...Array(3).fill("host-5e6f7a8b")]);
  expect(account.bodies[2]!.participants.map((p) => p.local).sort()).toEqual(["advisor-lead@kernel", "operator-agent@kernel", "queue-worker@kernel"]);
  expect(account.bodies[5]!.participants.map((p) => p.local).sort()).toEqual(["advisor-lead@kernel", "operator-agent@kernel", "queue-worker@kernel"]);

  // A third machine with the first one's id would share its addresses: the network refuses it, and it's said why.
  const three = computer("host-1a2b3c4d");
  seat(three, "advisor", "lead", "kernel");
  await enroll(three);
  const refused = await refusal(three.store.connect(three.bindings, { session: "advisor-lead@kernel" }));
  expect(refused).toMatchObject({ code: "address_taken", status: 409 });
  expect(refused.message).toContain("Another computer on this network has this computer's location (host-1a2b3c4d)");
  expect(three.bindings.list()).toEqual([]);
  expect(one.bindings.active().map((b) => b.hubSeat).sort()).toEqual(["advisor-lead@kernel@host-1a2b3c4d", "operator-agent@kernel@host-1a2b3c4d", "queue-worker@kernel@host-1a2b3c4d"]);
});

// An entry sent by the name it had before 0.8.2 (`previous`, with no connection yet), as the hub answers it: matched to the
// participant it already is, with or without its owner's disconnect; or refused, not found or taken. A refusal keeps the
// binding as it is (no connection stored, its credential kept), with the words saying what to do; and a bearer answered for
// it is a new participant, never stored on this binding's connection.
describe("an entry sent by the name it had before 0.8.2", () => {
  /** One seat with a binding from before 0.8.2 and its credential, on an enrolled computer; `seeded`: the hub's migration
   *  gave its participant that connection. */
  async function before082(seeded: string | null) {
    const c = computer("host-a");
    seat(c, "dev", "alpha");
    const enrolled = await enroll(c);
    const id = legacyWithToken(c, enrolled, "dev-alpha@lab", "alpha");
    if (seeded) account.seed("inst-1", "alpha", seeded);
    return { c, id };
  }
  /** The binding as it was before the answer. */
  const asItWas = { state: "active", connectionId: null, networkId: null, hubSeat: "alpha@n-net7f3a9c", participantName: "alpha" };

  it("matched to the participant it already is, with no bearer: its connection is stored on the same binding", async () => {
    const { c, id } = await before082("con_alex");
    await c.store.resync(c.bindings);
    expect(account.bodies.at(-1)!.participants).toEqual([{ local: "dev-alpha@lab", previous: "alpha" }]);
    // Control: this passed before the change too.
    expect(c.bindings.get(id)).toMatchObject({ id, state: "active", connectionId: "con_alex", networkId: "net7f3a9c", hubSeat: "dev-alpha@lab@host-a",
      participantName: "dev-alpha@lab", lastError: null });
    expect(readNetworkCredential(c.home, id)).toBe("tok-before");
  });

  const OWNER_HOLDS = "The account has dev-alpha@lab disconnected: its owner holds it there. It takes no network work here, and its key isn't used. OpenRig keeps it "
    + "listed with the account, so the connection keeps its work and history: once its owner reconnects it on the account page, run rig network connect dev-alpha@lab "
    + "(or restart this daemon) and it takes its new key.";

  it("matched but disconnected by its owner on the account: stored on the same binding, which ends here and waits, listed, for its owner's Reconnect", async () => {
    const { c, id } = await before082("con_alex");
    account.byConnection("con_alex")!.state = "disconnected";
    await c.store.resync(c.bindings);
    // Red before: kept active with its old key, which the network refuses, and told its owner to run rig network connect,
    // which refuses an active binding ("Disconnect it first"); a disconnect drops the connection at the account.
    expect(c.bindings.get(id)).toMatchObject({ id, state: "disconnected", stateReason: OWNER_HOLDS, awaitingReconnectAt: expect.any(String),
      connectionId: "con_alex", hubSeat: "dev-alpha@lab@host-a" });
    expect(() => readNetworkCredential(c.home, id)).toThrow();
  });

  it("a binding waiting for its owner's Reconnect stays in every list, so the account keeps it; after the Reconnect, the same binding takes the new key", async () => {
    const { c, id } = await before082("con_alex");
    account.byConnection("con_alex")!.state = "disconnected";
    await c.store.resync(c.bindings);
    await c.store.resync(c.bindings);
    // Red before: the next list left it out, so the account dropped the connection its owner held.
    expect(account.bodies.at(-1)!.participants).toEqual([{ local: "dev-alpha@lab", connection: "con_alex" }]);
    expect(account.byConnection("con_alex")!.state).toBe("disconnected");
    expect(c.bindings.get(id)).toMatchObject({ state: "disconnected", awaitingReconnectAt: expect.any(String), lastError: OWNER_HOLDS });
    // Still held: connecting the seat here says so, and makes no second participant.
    await expect(c.store.connect(c.bindings, { session: "dev-alpha@lab" })).rejects.toMatchObject({ code: "awaiting_reconnect", status: 409, message: OWNER_HOLDS });
    expect(account.participants.filter((p) => p.state !== "revoked")).toHaveLength(1);
    // Its owner reconnects it on the account page; connecting the seat here sends the list, and the answer's new key goes to
    // the same binding, active again with its id, connection and address.
    account.byConnection("con_alex")!.state = "connected";
    account.byConnection("con_alex")!.revive = true;
    const back = await c.store.connect(c.bindings, { session: "dev-alpha@lab" });
    // Red before: the answer's new key was never stored, so the binding could take no work again.
    expect(back).toMatchObject({ id, state: "active", stateReason: null, awaitingReconnectAt: null, connectionId: "con_alex", hubSeat: "dev-alpha@lab@host-a", lastError: null });
    expect(readNetworkCredential(c.home, id, back.credentialRevision)).toBe("bear-1");
    expect(account.participants.filter((p) => p.state !== "revoked")).toHaveLength(1);
    // A later answer with no key keeps the key it holds.
    await c.store.resync(c.bindings);
    expect(readNetworkCredential(c.home, id, c.bindings.get(id)!.credentialRevision)).toBe("bear-1");
    // The person's own disconnect ends the wait: it isn't listed again, and the account drops it.
    account.byConnection("con_alex")!.state = "disconnected";
    await c.store.resync(c.bindings);
    expect(c.bindings.get(id)).toMatchObject({ state: "disconnected", awaitingReconnectAt: expect.any(String) });
    c.bindings.disconnect(id);
    expect(c.bindings.get(id)).toMatchObject({ state: "disconnected", awaitingReconnectAt: null });
    expect(await c.store.removeAtAccount(c.bindings, c.bindings.get(id)!)).toMatchObject({ accountRemovedAt: expect.any(String) });
    expect(account.byConnection("con_alex")!.state).toBe("revoked");
  });

  it("matching nothing, refused as not found: kept as it is with the hub's words, no connection stored and its credential kept", async () => {
    const { c, id } = await before082(null);
    await c.store.resync(c.bindings);
    expect(account.bodies.at(-1)!.participants).toEqual([{ local: "dev-alpha@lab", previous: "alpha" }]);
    // Red before: the refusal ended the binding and removed its credential.
    // Red before: the words named only rig network connect, which a binding still active for the seat refuses.
    expect(c.bindings.get(id)).toMatchObject({ ...asItWas,
      lastError: `${disconnectFirst(id, "dev-alpha@lab")} OpenRig has no agent from before for dev-alpha@lab on this computer, so it wasn't connected. Connect it again with: rig network connect dev-alpha@lab.` });
    expect(readNetworkCredential(c.home, id)).toBe("tok-before");
    // The steps as written: the connect alone is refused while the binding is active, and goes through once it's disconnected.
    await expect(c.store.connect(c.bindings, { session: "dev-alpha@lab" })).rejects.toMatchObject({ code: "seat_already_connected" });
    c.bindings.disconnect(id);
    expect(await c.store.connect(c.bindings, { session: "dev-alpha@lab" })).toMatchObject({ state: "active", hubSeat: "dev-alpha@lab@host-a" });
  });

  it("refused as not found in long words: the stored error keeps the whole disconnect and connect step, then the account's words", async () => {
    const { c, id } = await before082(null);
    // 420 characters of plain advice: it's shown as its first 400, and the binding's stored error keeps 500.
    const advice = `OpenRig has no agent from before for dev-alpha@lab on this computer, so it wasn't connected. ${Array(6).fill("The account page lists the participants it knows for this computer.").join(" ")}`.slice(0, 420);
    account.rewrite = (answer) => ({ ...answer, participants: answer.participants.map((p) => ({ ...p, message: advice })) });
    await c.store.resync(c.bindings);
    const stored = c.bindings.get(id)!;
    expect(stored).toMatchObject(asItWas);
    // Red before: the step came after the account's 400 characters, so the 500 kept cut it off inside the binding id.
    expect(stored.lastError).toContain(disconnectFirst(id, "dev-alpha@lab"));
    expect(stored.lastError).toContain("OpenRig has no agent from before for dev-alpha@lab on this computer, so it wasn't connected.");
  });

  // The start-time re-send of a binding from before 0.8.2, to an account whose hub doesn't take this version's list: refused as
  // names (bad_names), though the name sent keeps the rule. The words keep the account's own, say the hub may not be updated
  // yet, and say what's kept: the enrollment, and the binding as it was, still waiting for its ids. Red before: only the
  // account's words, which blamed a name that keeps the rule. The binding and its credential are untouched either way.
  it("refused as names by an account whose hub may not take this version yet: kept as it is and waiting, in words that don't blame the name", async () => {
    const { c, id } = await before082("con_alex");
    account.refuseList = { status: 400, body: { error: "bad_names", message: "Names are lowercase letters, digits and inner dashes." } };
    const { problems } = await c.store.resync(c.bindings);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("The account refused this machine's participant list: \"Names are lowercase letters, digits and inner dashes.\" "
      + "Every name in it keeps OpenRig's network name rule, so the account's network hub may not be updated for this version of OpenRig yet.");
    expect(problems[0]).toMatch(/This machine's enrollment \(neti-[0-9a-f]{20}\) and its seats' bindings are kept as they were, and one still waiting for its hub ids keeps waiting/);
    expect(problems[0]).not.toMatch(/Nothing was changed|renamed|disconnect/);
    expect(c.bindings.get(id)).toMatchObject(asItWas);
    expect(readNetworkCredential(c.home, id)).toBe("tok-before");
  });

  it("refused because its address is taken: kept as it is, with the network's words", async () => {
    const { c, id } = await before082("con_alex");
    account.participants.push({ installation: "inst-other", connection: "con_other", previous: null, address: "dev-alpha@lab@host-a", state: "connected" });
    await c.store.resync(c.bindings);
    // Red before: the refusal ended the binding and removed its credential.
    expect(c.bindings.get(id)).toMatchObject({ ...asItWas,
      lastError: "The network refused dev-alpha@lab: dev-alpha@lab@host-a is already taken on this network. Another computer on this network has this computer's location (host-a), so their seats would share addresses. Nothing was changed here." });
    expect(readNetworkCredential(c.home, id)).toBe("tok-before");
  });

  it("revived by the account after a plain drop, answered with its new bearer: the same binding takes the connection and the new key", async () => {
    const { c, id } = await before082(null);
    // The account revives the participant this binding already was (its row there was dropped, not held by its owner): its
    // connection, and a new key, since the old one is dead there.
    account.rewrite = (answer) => ({ ...answer, participants: answer.participants.map((p) => ({ local: p.local, previous: p.previous,
      hubSeat: "dev-alpha@lab@host-a", connection: "con_revived", state: "connected", bearer: "bear-new" })) });
    await c.store.resync(c.bindings);
    // Red before: the binding refused the key and stayed on its old one, which the network no longer takes.
    const revived = c.bindings.get(id)!;
    expect(revived).toMatchObject({ state: "active", connectionId: "con_revived", hubSeat: "dev-alpha@lab@host-a", lastError: null });
    // The new key is the binding's current credential; the old key's revision is behind it.
    expect(revived.credentialRevision).toBeGreaterThan(0);
    expect(readNetworkCredential(c.home, id, revived.credentialRevision)).toBe("bear-new");
  });

  it("answered with a new bearer at another machine's address: nothing is stored, the binding keeps its key, and the mismatch is said", async () => {
    const { c, id } = await before082(null);
    account.rewrite = (answer) => ({ ...answer, participants: answer.participants.map((p) => ({ local: p.local, previous: p.previous,
      hubSeat: "dev-alpha@lab@host-b", connection: "con_revived", state: "connected", bearer: "bear-new" })) });
    await c.store.resync(c.bindings);
    // Red before: revived at host-b's address on con_revived with the new key, and the key it held removed.
    expect(c.bindings.get(id)).toMatchObject({ ...asItWas, credentialRevision: 0,
      lastError: "The account answered the address dev-alpha@lab@host-b for dev-alpha@lab, but this seat's address is dev-alpha@lab@host-a: its own name at this computer's location on the network. Nothing was stored." });
    expect(readNetworkCredential(c.home, id)).toBe("tok-before");
  });

  it("a held seat matching nothing is refused as not found: kept as it is, with the hub's words", async () => {
    const c = computer("host-a");
    const helper = seat(c, "dev", "research-helper");
    const enrolled = await enroll(c);
    const id = legacyBinding(c, enrolled, helper, "helper", 1);
    await c.store.resync(c.bindings);
    expect(account.bodies.at(-1)!.participants).toEqual([{ held: "name_rule", previous: "helper" }]);
    // Red before: read as held without a connection, so the binding said only that, never the hub's words.
    expect(c.bindings.get(id)).toMatchObject({ id, state: "active", connectionId: null, hubSeat: "helper@n-net7f3a9c",
      lastError: `${disconnectFirst(id)} OpenRig has no agent for this seat on this computer. Rename it in its rig spec and connect it again.` });
  });
});

it("an entry the answer leaves out isn't a removal: its binding and credential stay, it's said, and the next answer goes on as before", async () => {
  const c = computer("host-a");
  seat(c, "dev", "alpha"); seat(c, "dev", "beta");
  await enroll(c);
  const alpha = await c.store.connect(c.bindings, { session: "dev-alpha@lab" });
  const beta = await c.store.connect(c.bindings, { session: "dev-beta@lab" });
  account.rewrite = (answer) => ({ ...answer, participants: answer.participants.filter((p) => p.local !== "dev-beta@lab") });
  await c.store.resync(c.bindings);
  // Red before: beta's binding ended ("didn't list dev-beta@lab, so it isn't on the network any more") and its credential went.
  expect(c.bindings.get(beta.id)).toMatchObject({ state: "active", connectionId: "con_2",
    lastError: "The account's answer had no entry for dev-beta@lab, which this machine sent, so nothing was changed for it here; it's sent again with the next list." });
  expect(readNetworkCredential(c.home, beta.id)).toBe("bear-2");
  expect(c.bindings.get(alpha.id)).toMatchObject({ state: "active", connectionId: "con_1" });
  // The next complete answer: nothing to reconnect.
  account.rewrite = null;
  await c.store.resync(c.bindings);
  expect(account.bodies.at(-1)!.participants).toEqual(expect.arrayContaining([{ local: "dev-beta@lab", connection: "con_2" }]));
  expect(c.bindings.get(beta.id)).toMatchObject({ state: "active", connectionId: "con_2", hubSeat: "dev-beta@lab@host-a" });
});

it("an entry that can't be read matches nothing: the rest of the answer applies, and the binding it was for says its answer didn't come", async () => {
  const c = computer("host-a");
  const alphaNode = seat(c, "dev", "alpha");
  seat(c, "dev", "beta");
  const enrolled = await enroll(c);
  const alpha = await c.store.connect(c.bindings, { session: "dev-alpha@lab" });
  const beta = await c.store.connect(c.bindings, { session: "dev-beta@lab" });
  rename(c, alphaNode, "dev", "gamma");
  // Beta's entry in the shape earlier versions used, by name: this version can't read it.
  account.rewrite = (answer) => ({ ...answer, participants: answer.participants.map((p) => (p.local === "dev-beta@lab" ? { name: "beta", state: "connected" } : p)) });
  // Red before: the whole answer was refused as the earlier shape, so this reported a problem and alpha's new address wasn't stored.
  expect(await c.store.resync(c.bindings)).toEqual({ resynced: [enrolled.id], problems: [] });
  expect(c.bindings.get(alpha.id)).toMatchObject({ state: "active", connectionId: "con_1", hubSeat: "dev-gamma@lab@host-a", participantName: "dev-gamma@lab" });
  expect(c.bindings.get(beta.id)).toMatchObject({ state: "active", connectionId: "con_2", hubSeat: "dev-beta@lab@host-a",
    lastError: "The account's answer had no entry for dev-beta@lab, which this machine sent, so nothing was changed for it here; it's sent again with the next list." });
  expect(readNetworkCredential(c.home, beta.id)).toBe("bear-2");
});

it("a seat sent by its connection that the account refuses is off the network: its binding ends, and the store's hook tells its open requests", async () => {
  let onEnded: (binding: NetworkBinding) => void = () => {};
  const c = computer("host-a", (binding) => onEnded(binding));
  const queue = new QueueRepository(c.db, new EventBus(c.db), { validateRig: () => true });
  const ended: Array<[string, string]> = [];
  // As the daemon wires it (startup.ts, routes/network.ts): the ended binding's open requests are told.
  onEnded = (binding) => { ended.push([binding.id, binding.state]); noteEndedBindingRequests({ db: c.db, queueRepo: queue }, binding); };
  seat(c, "dev", "alpha");
  await enroll(c);
  const alpha = await c.store.connect(c.bindings, { session: "dev-alpha@lab" });
  // An open request alpha sent through this binding, recorded with its connection.
  await queue.create({ qitemId: "req-open", sourceSession: "dev-alpha@lab", destinationSession: OPENRIG_SENDER, body: "Review the release notes", nudge: false });
  c.db.prepare(`INSERT INTO network_requests (local_qitem_id, binding_id, node_id, hub_url, hub_seat, connection_id, peer, peer_connection, hub_qitem_id, body_sha256, created_at)
    VALUES ('req-open', ?, ?, ?, ?, 'con_1', 'sam@team@host-b', 'con_sam', 'hub-open', 'sha', '2026-12-01T00:00:00.000Z')`).run(alpha.id, alpha.nodeId, MCP, alpha.hubSeat);
  account.rewrite = (answer) => ({ ...answer, participants: answer.participants.map((p) => ({ local: p.local, refused: "participant_unknown", message: "no participant here has the connection con_1" })) });
  await c.store.resync(c.bindings);
  // Control: an explicit refusal of a seat sent by its connection still ends its binding (it passed before the change too).
  expect(c.bindings.get(alpha.id)).toMatchObject({ state: "disconnected",
    stateReason: "The network refused dev-alpha@lab (participant_unknown): no participant here has the connection con_1. Its binding here ended. Connect it again with rig network connect dev-alpha@lab." });
  expect(() => readNetworkCredential(c.home, alpha.id)).toThrow();
  // Red before: the store had no hook, so the request was never told its binding ended.
  expect(ended).toEqual([[alpha.id, "disconnected"]]);
  // Through the account, a new connection isn't this one. Red before: it said a new binding for the same seat and connection
  // picks it up again, which connecting the seat again through the account doesn't promise.
  const words = "The network binding this request was sent through has ended, so its answer can't be read here. The outcome is unknown, and this item stays open. "
    + "A new binding for the same seat picks it up only if the account gives it the same connection again. If none does and it's still needed, send it again with rig network request.";
  expect(queue.listTransitions("req-open").at(-1)!.transitionNote).toBe(words);
  expect(c.db.prepare("SELECT last_error FROM network_requests WHERE local_qitem_id = 'req-open'").get()).toEqual({ last_error: words });
});
