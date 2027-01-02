// Enrolling in an account and connecting seats as themselves, through the daemon's real network routes, against an account
// that answers the way the account's connector routes do in OpenRig 0.8.2: a one-time code for an installation key, then a
// participant list where each seat is listed by its own name (`local`, pod-seat@rig) and, once it has one, its connection;
// the account answers each entry by the key it was sent with: its address at this machine's id, its connection, a bearer
// for a newly listed seat, and the network. A connection left out of the list is revoked there.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import type { ProviderHoldShown } from "../src/domain/wake-records.js";
import type { ArbitratedSeatState } from "../src/domain/activity-taxonomy.js";
import Database from "better-sqlite3";
import { Hono } from "hono";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { RigRepository } from "../src/domain/rig-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { OPENRIG_SENDER } from "../src/lib/pane-envelope.js";
import { readNetworkCredential, readPrivateToken } from "../src/domain/network/network-bindings.js";
import { NetworkBindingStore } from "../src/domain/network/network-bindings.js";
import { NetworkInstallationStore, networkInstallationKeyFile, type AccountFetch } from "../src/domain/network/network-installations.js";
import { networkRoutes } from "../src/routes/network.js";
import { NETWORK_INSTRUCTIONS_TAG, networkInstructionsKey } from "../src/domain/network/network-instructions.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

/** Makes removing an existing path with this ending fail, the way a busy file does; and moving one, the way a read-only
 *  disk does. */
const failRemoval = vi.hoisted(() => ({ suffix: null as string | null }));
const failRename = vi.hoisted(() => ({ suffixes: [] as string[] }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return {
    ...real,
    rmSync: (...args: Parameters<typeof real.rmSync>) => {
      if (failRemoval.suffix && String(args[0]).endsWith(failRemoval.suffix) && real.existsSync(String(args[0]))) throw Object.assign(new Error("EBUSY: resource busy or locked, rm"), { code: "EBUSY" });
      return real.rmSync(...args);
    },
    renameSync: (...args: Parameters<typeof real.renameSync>) => {
      if (failRename.suffixes.some((suffix) => String(args[0]).endsWith(suffix))) throw Object.assign(new Error("EROFS: read-only file system, rename"), { code: "EROFS" });
      return real.renameSync(...args);
    },
  };
});

const KEY = `oik1_cust_inst-1_${"k".repeat(43)}`;
const NETWORK = { id: "net7f3a9c", handle: "acme", label: "Acme" };

/** One entry of the participant list as OpenRig 0.8.2 sends it. */
type Sent = { local?: string; connection?: string; previous?: string; held?: string };

class FakeAccount {
  readonly codes = new Set(["ec1.good", "ec1.next"]);
  /** Each enrollment is a new installation with its own key and an empty list. */
  enrollments = 0;
  key = KEY;
  readonly used = new Set<string>();
  instance: string | null = null;
  /** The machine name each enroll carried (undefined when it sent none). */
  readonly enrollNames: Array<string | undefined> = [];
  /** The `display_name` each enroll carried, or undefined when it carried none. */
  readonly enrollDisplayNames: Array<string | undefined> = [];
  /** This installation's participants by connection: the address each is at, and whether it's still listed. */
  connections = new Map<string, { local: string; address: string; gen: number; state: "connected" | "revoked" }>();
  /** How many bearers each name has had, across connections. */
  private gens = new Map<string, number>();
  private minted = 0;
  /** Addresses another machine on the network holds. */
  readonly taken = new Set<string>();
  readonly puts: Sent[][] = [];
  readonly leadLists: Array<string[] | undefined> = [];
  /** Each list's runtimes, as it was sent (undefined when it carried none). */
  readonly runtimeLists: Array<Record<string, string> | undefined> = [];
  /** Each identities call that carried no participant list, as it was sent. */
  readonly runtimeOnly: Array<Record<string, unknown>> = [];
  /** Each identities call's provider holds, as sent (undefined when it carried none). */
  readonly holdsSeen: unknown[] = [];
  /** How the account answers provider holds: "none", as an account from before holds does; "echo", acknowledging the time
   *  sent; or another time to acknowledge. */
  holdsAck: "none" | "echo" | string = "none";
  /** An account that takes runtimes only with a participant list: a call without one is refused. */
  needsParticipants = false;
  seatStatesSupported = false;
  /** Another answer to a call without a participant list (a refusal of those runtimes, say), as it comes. */
  runtimesAnswer: { status: number; body: unknown } | null = null;
  /** Another answer to a participant list, as it comes: an account on an earlier hub refusing this version's names, say. */
  participantsAnswer: { status: number; body: unknown } | null = null;
  calls = 0;
  readonly inits: Array<{ redirect: string; signal: AbortSignal }> = [];
  /** Makes the next call fail the way fetch does on a redirect it won't follow. */
  redirectNext = false;
  /** The next call never answers. */
  stallNext = false;
  /** The next participant list is applied, then its answer is lost. */
  loseNext = false;
  down = false;
  mcp = "https://account.example/mcp";
  /** The next participant lists the account can't apply, because something else changed the installation. */
  dropFails = 0;
  /** How long a participant list waits before it's applied, so concurrent requests overlap. */
  delayMs = 0;
  /** After this many applied lists, the account goes down. */
  downAfterPuts: number | null = null;

  /** The owner removed this installation on the account page. */
  forget(): void { this.instance = null; }

  /** The latest participant listed under this name, as the account holds it now. */
  named(local: string): { connection: string; gen: number; state: "connected" | "revoked" } | undefined {
    const found = [...this.connections].filter(([, p]) => p.local === local).at(-1);
    return found && { connection: found[0], gen: found[1].gen, state: found[1].state };
  }

  readonly fetch: AccountFetch = async (url, init) => {
    this.calls++;
    this.inits.push({ redirect: init.redirect, signal: init.signal });
    if (this.down) throw new Error("connect ECONNREFUSED");
    if (this.redirectNext) { this.redirectNext = false; throw Object.assign(new TypeError("fetch failed"), { cause: new Error("unexpected redirect") }); }
    if (this.stallNext) { this.stallNext = false; await new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true })); }
    const path = new URL(url).pathname;
    const body = JSON.parse(init.body!) as { code?: string; instance?: string; host?: string; name?: string; display_name?: string; participants?: Sent[]; leads?: string[];
      runtimes?: Record<string, string> };
    const reply = (status: number, json: unknown) => ({ status, json: async () => json });
    if (path === "/api/connector/enroll" && init.method === "POST") {
      if (this.used.has(body.code!)) return reply(409, { error: "code_not_current" });
      if (!this.codes.has(body.code!)) return reply(400, { error: "code_not_current" });
      this.used.add(body.code!);
      this.enrollNames.push(body.name);
      this.enrollDisplayNames.push(body.display_name);
      this.instance = body.instance!;
      this.enrollments++;
      this.key = `${KEY}${this.enrollments}`;
      this.connections = new Map();
      return reply(200, { installation: { id: `inst-${this.enrollments}`, name: "lab" }, key: this.key, network: NETWORK });
    }
    if (path === "/api/connector/identities" && init.method === "PUT") {
      if (init.headers.Authorization !== `Bearer ${this.key}` || body.instance !== this.instance) return reply(401, { error: "not_enrolled" });
      if (this.delayMs) await sleep(this.delayMs);
      if (!("participants" in body)) {
        // Runtimes on their own: an account that needs a participant list refuses it; one that takes them changes no membership.
        this.runtimeOnly.push(body);
        const holds = (body as { providerHolds?: { observedAt: string } }).providerHolds;
        this.holdsSeen.push(holds);
        if (this.runtimesAnswer) return reply(this.runtimesAnswer.status, this.runtimesAnswer.body);
        if (this.needsParticipants) return reply(400, { error: "bad_names" });
        const ack = holds && this.holdsAck !== "none"
          ? { providerHolds: { accepted: true, observedAt: this.holdsAck === "echo" ? holds.observedAt : this.holdsAck } } : {};
        return reply(200, { runtimes: Object.keys(body.runtimes ?? {}).length, ...ack, ...(this.seatStatesSupported ? { seatStates: { accepted: true, refreshSeconds: 60, staleAfterSeconds: 180 } } : {}) });
      }
      if (this.participantsAnswer) return reply(this.participantsAnswer.status, this.participantsAnswer.body);
      const list = body.participants!;
      // OpenRig 0.8.2 sends each seat by its own name, and its address's location as `host`: never a plain name.
      expect(list.every((entry) => typeof entry === "object" && typeof entry.local === "string")).toBe(true);
      expect(body.host).toBe(body.instance);
      if (this.dropFails > 0) { this.dropFails--; return reply(409, { error: "drop_failed" }); }
      this.puts.push(list);
      this.leadLists.push(body.leads);
      this.runtimeLists.push(body.runtimes);
      const kept = new Set<string>();
      const participants = list.map((entry) => {
        const local = entry.local!;
        const address = `${local}@${body.host}`;
        if (this.taken.has(address)) return { local, refused: "address_taken", message: `${address} is already taken on this network`, holder: address };
        // A seat sent by its connection moves to the name it's sent as now; one sent without, still listed under that
        // name (an earlier answer was lost), is that same participant, with no new bearer.
        const known = entry.connection ? this.connections.get(entry.connection)
          : [...this.connections.values()].find((p) => p.local === local && p.state === "connected");
        const connection = entry.connection ?? [...this.connections].find(([, p]) => p === known)?.[0];
        if (known && known.state === "connected" && connection) {
          known.local = local; known.address = address; kept.add(connection);
          return { local, hubSeat: address, connection, state: "connected" };
        }
        const gen = (this.gens.get(local) ?? 0) + 1;
        this.gens.set(local, gen);
        const minted = `con_${++this.minted}`;
        this.connections.set(minted, { local, address, gen, state: "connected" });
        kept.add(minted);
        return { local, hubSeat: address, connection: minted, state: "connected", bearer: `bear-${local.slice(0, local.indexOf("@"))}-${gen}` };
      });
      for (const [connection, p] of this.connections) if (!kept.has(connection)) p.state = "revoked";
      if (this.downAfterPuts !== null && this.puts.length >= this.downAfterPuts) this.down = true;
      if (this.loseNext) { this.loseNext = false; throw new Error("socket hang up"); }
      return reply(200, { participants, mcp: this.mcp, network: NETWORK });
    }
    return reply(404, { error: "not_found" });
  };
}

let db: Database.Database;
let home: string;
let rigs: RigRepository;
let account: FakeAccount;
let app: Hono;
let seq = 0;
let hostId: string | null = "host-a";
beforeEach(() => {
  hostId = "host-a";
  db = cloneAllMigrationsTestDb();
  rigs = new RigRepository(db);
  home = mkdtempSync(join(tmpdir(), "openrig-network-account-"));
  account = new FakeAccount();
  app = new Hono();
  app.use("*", async (c, next) => { c.set("rigRepo" as never, rigs as never); await next(); });
  app.route("/api/network", networkRoutes({ home, accountFetch: account.fetch, selfHostId: () => hostId, accountTimeoutMs: 1000, hostname: () => "lab-box-1",
    osDisplayName: async () => null }));
});
afterEach(() => { failRemoval.suffix = null; failRename.suffixes = []; db.close(); rmSync(home, { recursive: true, force: true }); });

/** A seat as a rig spec makes one: its node `<pod>.<member>` in its pod, and its session `<pod>-<member>@<rig>` (or the
 *  session given, for a seat that kept another name). */
function seat(pod: string, member: string, rigName = "lab", session = `${pod}-${member}@${rigName}`): string {
  const rig = rigs.listRigs().find((r) => r.name === rigName) ?? rigs.createRig(rigName);
  const podId = `pod-${rig.id}-${pod}`;
  db.prepare("INSERT OR IGNORE INTO pods (id, rig_id, namespace, label) VALUES (?, ?, ?, ?)").run(podId, rig.id, pod, pod);
  const node = rigs.addNode(rig.id, `${pod}.${member}`, { runtime: "claude-code", podId });
  db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES (?, ?, ?, 'running')").run(`s${++seq}`, node.id, session);
  return node.id;
}
const post = async (path: string, body: unknown) => {
  const res = await app.request(`/api/network${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, data: await res.json() as Record<string, any> };
};
const enroll = () => post("/installations", { code: "ec1.good", site: "https://account.example" });
/** A seat connects as itself: there's no other name to give. */
const connect = (session: string) => post("/bindings", { session });
const replace = () => post("/installations", { code: "ec1.next", site: "https://account.example", replace: true });
const status = async () => (await (await app.request("/api/network/bindings")).json()) as {
  bindings: Array<{ id: string; state: string; accountRemoval: string | null; accountRemovedAt: string | null }>; installations: Array<{ installationId: string }> };

describe("the machine name an enroll carries", () => {
  // The account shows an installation by the name it was enrolled with; the installation's key stays `instance`.
  async function enrollWith(opts: { hostname: string; configured?: string; osName?: () => Promise<string | null> }): Promise<number> {
    const named = new Hono();
    named.use("*", async (c, next) => {
      c.set("rigRepo" as never, rigs as never);
      if (opts.configured !== undefined) c.set("settingsStore" as never, { resolveOne: () => ({ value: opts.configured, source: "file" }) } as never);
      await next();
    });
    named.route("/api/network", networkRoutes({ home, accountFetch: account.fetch, selfHostId: () => hostId, accountTimeoutMs: 1000, hostname: () => opts.hostname,
      osDisplayName: opts.osName ?? (async () => null) }));
    const res = await named.request("/api/network/installations", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: "ec1.good", site: "https://account.example" }) });
    return res.status;
  }

  it("sends the machine's hostname, while the account still keys it on the host id", async () => {
    expect(await enrollWith({ hostname: "lab-box-1" })).toBe(201);
    expect(account.enrollNames).toEqual(["lab-box-1"]);
    expect(account.instance).toBe("host-a");
  });

  it("sends the configured display name before the hostname", async () => {
    expect(await enrollWith({ hostname: "lab-box-1", configured: "Build box" })).toBe(201);
    expect(account.enrollNames).toEqual(["Build box"]);
  });

  it("sends no name when none is known, rather than inventing one", async () => {
    rigs.createRig("lab"); rigs.createRig("ops");
    expect(await enrollWith({ hostname: "localhost" })).toBe(201);
    expect(account.enrollNames).toEqual([undefined]);
  });
});

describe("the display name an enroll carries: the name the person gave this computer", () => {
  // The account's enroll takes a top-level `display_name` string as the new installation's name; without one, the account
  // names it itself. `name` and `instance` go as before, whatever happens here.
  async function enrollWith(opts: { hostname?: string; configured?: string; osName: () => Promise<string | null> }): Promise<number> {
    const named = new Hono();
    named.use("*", async (c, next) => {
      c.set("rigRepo" as never, rigs as never);
      if (opts.configured !== undefined) c.set("settingsStore" as never, { resolveOne: () => ({ value: opts.configured, source: "file" }) } as never);
      await next();
    });
    named.route("/api/network", networkRoutes({ home, accountFetch: account.fetch, selfHostId: () => hostId, accountTimeoutMs: 1000,
      hostname: () => opts.hostname ?? "lab-box-1", osDisplayName: opts.osName }));
    const res = await named.request("/api/network/installations", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: "ec1.good", site: "https://account.example" }) });
    return res.status;
  }

  it("sends the operating system's name for this computer, beside the unchanged name and instance", async () => {
    expect(await enrollWith({ osName: async () => "Sam's Mac mini" })).toBe(201);
    expect(account.enrollDisplayNames).toEqual(["Sam's Mac mini"]);
    expect(account.enrollNames).toEqual(["lab-box-1"]);
    expect(account.instance).toBe("host-a");
  });

  it("sends the configured host.name first, without asking the operating system", async () => {
    let asked = 0;
    expect(await enrollWith({ configured: "Build box", osName: async () => { asked++; return "Sam's Mac mini"; } })).toBe(201);
    expect(account.enrollDisplayNames).toEqual(["Build box"]);
    expect(account.enrollNames).toEqual(["Build box"]);
    expect(asked).toBe(0);
  });

  it.each([
    ["the operating system has none (Linux with no pretty hostname)", async () => null],
    ["the lookup fails", async () => { throw new Error("hostnamectl: command not found"); }],
  ] as const)("sends no display_name when %s, and the enroll goes on as before", async (_case, osName) => {
    expect(await enrollWith({ osName })).toBe(201);
    expect(account.enrollDisplayNames).toEqual([undefined]);
    expect(account.enrollNames).toEqual(["lab-box-1"]);
    expect(account.instance).toBe("host-a");
  });
});

it("enrolling trades the code for a key kept privately; a used code is refused with its reason; a second code at the site goes to the account", async () => {
  const enrolled = await enroll();
  expect(enrolled).toMatchObject({ status: 201, data: { site: "https://account.example/", installationId: "inst-1", name: "lab" } });
  expect(enrolled.data.id).toMatch(/^neti-[0-9a-f]{20}$/);
  expect(account.instance).toBe("host-a");
  const keyFile = networkInstallationKeyFile(home, enrolled.data.id);
  expect(statSync(keyFile).mode & 0o777).toBe(0o600);
  expect(readPrivateToken(keyFile, () => "missing")).toBe(account.key);
  const listed = await (await app.request("/api/network/bindings")).text();
  expect(listed).toContain(enrolled.data.id);
  expect(listed).not.toContain(KEY);

  // One OpenRig can be enrolled in several networks at a site, so a second code goes to the account; this one is spent.
  // (Several-network behaviour is covered in network-installations-several.test.ts.)
  const again = await enroll();
  expect(again).toMatchObject({ status: 409, data: { error: "code_not_current" } });
  const calls = account.calls;
  expect(await post("/installations", { code: "ec1.good", site: "http://other.example", allowHttp: false })).toMatchObject({ status: 400, data: { error: "http_not_allowed" } });
  expect(account.calls).toBe(calls);

  // The same code at another site: the account says it's spent. The words don't claim how long a code lasts or how often it works.
  const spent = await post("/installations", { code: "ec1.good", site: "https://second.example" });
  expect(spent).toMatchObject({ status: 409, data: { error: "code_not_current" } });
  expect(spent.data.message).toBe("The account refused the code (code_not_current). Get a new code from your account page.");
});

it("connecting lists the seat by its own name and binds to the account's MCP front with its bearer, as the address and connection the account answered; a second seat keeps the first listed by its connection", async () => {
  seat("dev", "a");
  seat("dev", "b");
  const enrolled = await enroll();
  const alpha = await connect("dev-a@lab");
  expect(alpha).toMatchObject({ status: 201, data: { localSession: "dev-a@lab", hubUrl: "https://account.example/mcp", hubSeat: "dev-a@lab@host-a",
    connectionId: "con_1", networkId: "net7f3a9c", installationId: enrolled.data.id, participantName: "dev-a@lab", state: "active" } });
  expect(readNetworkCredential(home, alpha.data.id)).toBe("bear-dev-a-1");
  const beta = await connect("dev-b@lab");
  expect(beta.status).toBe(201);
  expect(account.puts.at(-1)).toEqual([{ local: "dev-a@lab", connection: "con_1" }, { local: "dev-b@lab" }]);
  expect(readNetworkCredential(home, beta.data.id)).toBe("bear-dev-b-1");
  expect(account.named("dev-a@lab")).toEqual({ connection: "con_1", gen: 1, state: "connected" });
});

it("a lost answer to the participant list is recovered on the next connect: the seat is dropped and listed again for a fresh bearer", async () => {
  seat("dev", "a");
  await enroll();
  account.loseNext = true;
  expect(await connect("dev-a@lab")).toMatchObject({ status: 503, data: { error: "account_unavailable" } });
  expect(account.named("dev-a@lab")).toEqual({ connection: "con_1", gen: 1, state: "connected" });
  const again = await connect("dev-a@lab");
  expect(again.status).toBe(201);
  expect(account.puts.slice(-2)).toEqual([[], [{ local: "dev-a@lab" }]]);
  expect(readNetworkCredential(home, again.data.id)).toBe("bear-dev-a-2");
  expect(again.data.connectionId).toBe("con_2");
});

// An account whose hub doesn't take this version's names refuses the participant list as names (bad_names), though every
// name in it keeps the network's rule. The words keep the account's own, say the hub may not be updated yet (never that it
// isn't), and say what's kept: the enrollment stays and the seat isn't connected. Red before: only the account's words,
// which blamed a valid name. Once the hub takes the list, the same connect works as it always has.
it("a names refusal of a seat that keeps the rule says the hub may not be updated yet, keeps the enrollment and connects nothing", async () => {
  seat("web", "probe");
  const enrolled = await enroll();
  account.participantsAnswer = { status: 400, body: { error: "bad_names", message: "Names are lowercase letters, digits and inner dashes." } };
  const refused = await connect("web-probe@lab");
  expect(refused).toMatchObject({ status: 400, data: { error: "bad_names" } });
  expect(refused.data.message).toBe(`The account refused web-probe@lab: "Names are lowercase letters, digits and inner dashes." `
    + "web-probe@lab keeps OpenRig's network name rule, as does every name sent with it, so the account's network hub may not be updated "
    + `for this version of OpenRig yet. web-probe@lab isn't connected, and this machine's enrollment (${enrolled.data.id}) is kept. If `
    + "that's the cause, connect again once the hub is updated.");
  const after = await status();
  expect(after.bindings).toEqual([]);
  expect(after.installations).toMatchObject([{ installationId: "inst-1" }]);
  account.participantsAnswer = null;
  expect(await connect("web-probe@lab")).toMatchObject({ status: 201,
    data: { participantName: "web-probe@lab", hubSeat: "web-probe@lab@host-a", installationId: enrolled.data.id, state: "active" } });
});

// A name that breaks the network's rule is still refused here first, in the rule's words, and the account isn't asked; any
// other refusal of the list keeps the account's own words, with no guess about the hub.
it("a seat that breaks the rule is refused here before the account is asked; another 400 from the account keeps its own words", async () => {
  seat("dev", "research-helper");
  seat("dev", "a");
  await enroll();
  const calls = account.calls;
  const broken = await connect("dev-research-helper@lab");
  expect(broken).toMatchObject({ status: 400, data: { error: "seat_name_not_allowed" } });
  expect(broken.data.message).toContain("dev-research-helper@lab can't join the network: its member 'research-helper' has a dash.");
  expect(account.calls).toBe(calls);
  account.participantsAnswer = { status: 400, body: { error: "bad_request", message: "The participant list is malformed." } };
  expect(await connect("dev-a@lab")).toMatchObject({ status: 400, data: { error: "bad_request", message: "The participant list is malformed." } });
});

it("one deadline covers all of a command's account calls: a connect that needs three lists runs out of time instead of waiting for each", async () => {
  seat("dev", "a");
  await enroll();
  account.loseNext = true;
  await connect("dev-a@lab");
  // Each list now takes 600 ms against this daemon's 1 s deadline, and recovering the lost answer needs three.
  account.delayMs = 600;
  const late = await connect("dev-a@lab");
  expect(late).toMatchObject({ status: 503, data: { error: "account_unavailable" } });
  expect(late.data.message).toContain("this command's time with the account ran out");
  expect(account.puts.at(-1)).toEqual([]);
});

it("an address another machine on the network holds is refused for that seat in the network's words, and a seat that can't be connected sends nothing to the account", async () => {
  seat("dev", "a");
  seat("dev", "research-helper");
  await enroll();
  account.taken.add("dev-a@lab@host-a");
  const taken = await connect("dev-a@lab");
  expect(taken).toMatchObject({ status: 409, data: { error: "address_taken" } });
  expect(taken.data.message).toBe("The network refused dev-a@lab: dev-a@lab@host-a is already taken on this network. Another machine on this network has this machine's id (host-a), so their seats would share addresses. No binding was made.");
  const calls = account.calls;
  expect(await connect("nobody@lab")).toMatchObject({ status: 404, data: { error: "seat_not_found" } });
  expect(await connect("dev-research-helper@lab")).toMatchObject({ status: 400, data: { error: "seat_name_not_allowed" } });
  expect(await post("/bindings", { session: "dev-a@lab", participantName: "alpha" })).toMatchObject({ status: 400, data: { error: "name_not_chosen" } });
  expect(account.calls).toBe(calls);
  const listed = await (await app.request("/api/network/bindings")).json() as { bindings: unknown[] };
  expect(listed.bindings).toHaveLength(0);
});

it("disconnect drops the seat at the account; when the account can't be reached the binding still ends, and the retry it names drops it", async () => {
  seat("dev", "a");
  seat("dev", "b");
  await enroll();
  const alpha = await connect("dev-a@lab");
  await connect("dev-b@lab");
  account.down = true;
  const failed = await post("/bindings/dev-a@lab/disconnect", {});
  expect(failed).toMatchObject({ status: 502, data: { error: "account_update_unconfirmed" } });
  expect(failed.data.message).toContain("couldn't confirm that the account dropped dev-a@lab");
  expect(failed.data.message).toContain(`Run \`rig network disconnect ${alpha.data.id}\` again.`);
  expect(account.named("dev-a@lab")!.state).toBe("connected");
  // Status keeps saying it's unconfirmed until an answered list shows otherwise.
  const status = await (await app.request("/api/network/bindings")).json() as { bindings: Array<{ id: string; accountRemoval: string | null }> };
  expect(status.bindings.find((b) => b.id === alpha.data.id)!.accountRemoval).toBe("unconfirmed");
  account.down = false;
  const ended = await post(`/bindings/${alpha.data.id}/disconnect`, {});
  expect(ended).toMatchObject({ status: 200, data: { state: "disconnected", accountRemoval: "confirmed" } });
  expect(ended.data.accountRemovedAt).not.toBeNull();
  expect(account.puts.at(-1)).toEqual([{ local: "dev-b@lab", connection: "con_2" }]);
  expect(account.named("dev-a@lab")!.state).toBe("revoked");
  expect(account.named("dev-b@lab")!.state).toBe("connected");
});

it("a bind that fails here after the account listed the seat has the account drop it again", async () => {
  seat("dev", "a");
  await enroll();
  // The account answers a plain-http front, which this binding has no --allow-http choice for.
  account.mcp = "http://account.example/mcp";
  expect(await connect("dev-a@lab")).toMatchObject({ status: 400, data: { error: "http_not_allowed" } });
  expect(account.puts).toEqual([[{ local: "dev-a@lab" }], []]);
  expect(account.named("dev-a@lab")!.state).toBe("revoked");
});

it("a participant list the account couldn't apply is retried once, and a second failure says to try again, not that the seat is refused", async () => {
  seat("dev", "a");
  seat("dev", "b");
  await enroll();
  account.dropFails = 1;
  expect((await connect("dev-a@lab")).status).toBe(201);
  expect(account.named("dev-a@lab")).toEqual({ connection: "con_1", gen: 1, state: "connected" });
  account.dropFails = 2;
  expect(await connect("dev-b@lab")).toMatchObject({ status: 503, data: { error: "account_busy" } });
  const listed = await (await app.request("/api/network/bindings")).json() as { bindings: Array<{ localSession: string }> };
  expect(listed.bindings.map((b) => b.localSession)).toEqual(["dev-a@lab"]);
});

it("the installation key goes only to the enrolled site: a redirect isn't followed with it, and a stalled call ends", async () => {
  seat("dev", "a");
  account.redirectNext = true;
  expect(await enroll()).toMatchObject({ status: 502, data: { error: "account_redirected" } });
  expect(account.inits.every((i) => i.redirect === "error" && i.signal instanceof AbortSignal)).toBe(true);
  expect(account.used.size).toBe(0);
  await enroll();
  account.stallNext = true;
  const stalled = await connect("dev-a@lab");
  expect(stalled).toMatchObject({ status: 503, data: { error: "account_unavailable" } });
  expect(account.inits.every((i) => i.redirect === "error")).toBe(true);
});

it("concurrent account writes keep every active seat: two connects started together, and a disconnect racing a connect", async () => {
  seat("dev", "a"); seat("dev", "b"); seat("dev", "c");
  await enroll();
  account.delayMs = 20;
  const [alpha, beta] = await Promise.all([connect("dev-a@lab"), connect("dev-b@lab")]);
  expect([alpha.status, beta.status]).toEqual([201, 201]);
  expect(account.named("dev-a@lab")!.state).toBe("connected");
  expect(account.named("dev-b@lab")!.state).toBe("connected");
  const [dropped, gamma] = await Promise.all([post(`/bindings/${alpha.data.id}/disconnect`, {}), connect("dev-c@lab")]);
  expect(dropped).toMatchObject({ status: 200, data: { accountRemoval: "confirmed" } });
  expect(gamma.status).toBe(201);
  expect(account.named("dev-a@lab")!.state).toBe("revoked");
  expect(account.named("dev-b@lab")!.state).toBe("connected");
  expect(account.named("dev-c@lab")!.state).toBe("connected");
  expect(readNetworkCredential(home, gamma.data.id)).toBe("bear-dev-c-1");
});

it("enroll --replace repairs an installation the account forgot: the old key works until the new code is accepted, and old bindings are ended and named", async () => {
  seat("dev", "a"); seat("dev", "b");
  const first = await enroll();
  const alpha = await connect("dev-a@lab");
  account.forget();
  const refused = await connect("dev-b@lab");
  expect(refused).toMatchObject({ status: 401, data: { error: "not_enrolled" } });
  expect(refused.data.message).toContain("rig network enroll <code> --site https://account.example/ --replace");
  // A plain enroll never replaces: its code goes to the account, which refuses this spent one.
  expect(await enroll()).toMatchObject({ status: 409, data: { error: "code_not_current" } });

  // A refused new code changes nothing.
  const keyFile = networkInstallationKeyFile(home, first.data.id);
  const oldKey = readPrivateToken(keyFile, () => "missing");
  expect(await post("/installations", { code: "ec1.spent", site: "https://account.example", replace: true })).toMatchObject({ status: 400 });
  expect(readPrivateToken(keyFile, () => "missing")).toBe(oldKey);

  const replaced = await post("/installations", { code: "ec1.next", site: "https://account.example", replace: true });
  expect(replaced).toMatchObject({ status: 201, data: { id: first.data.id, installationId: "inst-2",
    replaced: { endedBindings: [{ id: alpha.data.id, localSession: "dev-a@lab", participantName: "dev-a@lab" }] } } });
  expect(readPrivateToken(keyFile, () => "missing")).toBe(account.key);
  const status = await (await app.request("/api/network/bindings")).json() as { bindings: Array<{ id: string; state: string; accountRemoval: string | null }> };
  expect(status.bindings.find((b) => b.id === alpha.data.id)).toMatchObject({ state: "disconnected", accountRemoval: "old-installation" });
  expect((await connect("dev-b@lab")).status).toBe(201);
});

it("a lost installation key is repaired the same way, and a failed replace keeps the old enrollment working", async () => {
  seat("dev", "a"); seat("dev", "b");
  const first = await enroll();
  await connect("dev-a@lab");
  // A refused replace leaves the old key in use.
  expect(await post("/installations", { code: "ec1.spent", site: "https://account.example", replace: true })).toMatchObject({ status: 400 });
  expect((await connect("dev-b@lab")).status).toBe(201);

  rmSync(join(networkInstallationKeyFile(home, first.data.id), ".."), { recursive: true });
  seat("dev", "c");
  const missing = await connect("dev-c@lab");
  expect(missing).toMatchObject({ status: 404, data: { error: "credential_missing" } });
  expect(missing.data.message).toContain("--replace");
  expect((await post("/installations", { code: "ec1.next", site: "https://account.example", replace: true })).status).toBe(201);
  expect((await connect("dev-c@lab")).status).toBe(201);
});

it("a replace that fails here after the account accepted the new code puts the old key back", async () => {
  const first = await enroll();
  const keyFile = networkInstallationKeyFile(home, first.data.id);
  const oldKey = readPrivateToken(keyFile, () => "missing");
  db.exec("CREATE TRIGGER fail_replace BEFORE UPDATE ON network_installations BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END");
  const res = await app.request("/api/network/installations", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code: "ec1.next", site: "https://account.example", replace: true }) });
  expect(res.status).toBe(500);
  expect(account.used.has("ec1.next")).toBe(true);
  expect(readPrivateToken(keyFile, () => "missing")).toBe(oldKey);
  expect(readdirSync(dirname(keyFile))).toEqual(["key.json"]);
  const status = await (await app.request("/api/network/bindings")).json() as { installations: Array<{ installationId: string }> };
  expect(status.installations.map((i) => i.installationId)).toEqual(["inst-1"]);
});

it("an unresolved host id reads as try again, not enroll again, and sends nothing", async () => {
  seat("dev", "a");
  await enroll();
  hostId = null;
  const calls = account.calls;
  expect(await connect("dev-a@lab")).toMatchObject({ status: 503, data: { error: "instance_unknown" } });
  expect(account.calls).toBe(calls);
});

it("a failed bind whose drop at the account also fails says the account may still list the seat", async () => {
  seat("dev", "a");
  await enroll();
  account.mcp = "http://account.example/mcp";
  account.downAfterPuts = 1;
  const refused = await connect("dev-a@lab");
  expect(refused).toMatchObject({ status: 400, data: { error: "http_not_allowed" } });
  expect(refused.data.message).toContain("OpenRig couldn't confirm the account dropped dev-a@lab again");
  expect(account.named("dev-a@lab")!.state).toBe("connected");
});

it("an unconfirmed removal is confirmed by a later answered list that no longer has its connection", async () => {
  seat("dev", "a"); seat("dev", "b");
  await enroll();
  const alpha = await connect("dev-a@lab");
  account.down = true;
  expect((await post(`/bindings/${alpha.data.id}/disconnect`, {})).data.error).toBe("account_update_unconfirmed");
  account.down = false;
  expect((await connect("dev-b@lab")).status).toBe(201);
  const status = await (await app.request("/api/network/bindings")).json() as { bindings: Array<{ id: string; accountRemoval: string | null }> };
  expect(status.bindings.find((b) => b.id === alpha.data.id)!.accountRemoval).toBe("confirmed");
});

it("a connect without an enrollment says how to enroll", async () => {
  seat("dev", "a");
  const refused = await connect("dev-a@lab");
  expect(refused).toMatchObject({ status: 404, data: { error: "not_enrolled" } });
  expect(refused.data.message).toContain("rig network enroll <code> --site <site>");
  expect(account.calls).toBe(0);
});

it("an unconfirmed drop from before a replace stays with the old installation: the new installation's lists never confirm it", async () => {
  seat("dev", "a"); seat("dev", "b");
  await enroll();
  const alpha = await connect("dev-a@lab");
  account.down = true;
  expect(await post(`/bindings/${alpha.data.id}/disconnect`, {})).toMatchObject({ status: 502, data: { error: "account_update_unconfirmed" } });
  account.down = false;
  expect(await replace()).toMatchObject({ status: 201, data: { installationId: "inst-2", replaced: { endedBindings: [] } } });
  const alphaNow = async () => (await status()).bindings.find((b) => b.id === alpha.data.id);
  expect(await alphaNow()).toMatchObject({ accountRemoval: "old-installation", accountRemovedAt: null });

  // The new installation's list doesn't have dev-a@lab, which was never listed there.
  expect((await connect("dev-b@lab")).status).toBe(201);
  expect(account.puts.at(-1)).toEqual([{ local: "dev-b@lab" }]);
  expect(await alphaNow()).toMatchObject({ accountRemoval: "old-installation", accountRemovedAt: null });
  // Disconnecting it again sends nothing this key could use and claims no drop.
  const puts = account.puts.length;
  expect(await post(`/bindings/${alpha.data.id}/disconnect`, {})).toMatchObject({ status: 200, data: { accountRemoval: "old-installation", accountRemovedAt: null } });
  expect(account.puts.length).toBe(puts);
});

it("a plain local failure to save the binding, with the account's drop failing too, still says the account may list the seat", async () => {
  seat("dev", "a");
  await enroll();
  db.exec("CREATE TRIGGER fail_bind BEFORE INSERT ON network_bindings BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END");
  account.downAfterPuts = 1;
  const failed = await connect("dev-a@lab");
  expect(failed).toMatchObject({ status: 500, data: { error: "binding_write_failed" } });
  expect(failed.data.message).toContain("disk I/O error");
  expect(failed.data.message).toContain("couldn't confirm the account dropped dev-a@lab again");
  expect(JSON.stringify(failed.data)).not.toContain("bear-dev-a");
  expect(account.named("dev-a@lab")!.state).toBe("connected");
});

it("a replace whose wait for the installation's turn uses up its deadline sends no code and changes nothing", async () => {
  seat("dev", "a");
  const first = await enroll();
  const keyFile = networkInstallationKeyFile(home, first.data.id);
  const oldKey = readPrivateToken(keyFile, () => "missing");
  // A list that overruns holds the installation's turn past the replace's 1 s deadline.
  account.delayMs = 1800;
  const slow = connect("dev-a@lab");
  await sleep(50);
  const late = await replace();
  expect(late).toMatchObject({ status: 503, data: { error: "account_unavailable" } });
  expect(late.data.message).toContain("The code wasn't sent");
  expect(account.used.has("ec1.next")).toBe(false);
  expect(readPrivateToken(keyFile, () => "missing")).toBe(oldKey);
  await slow;
});

it("a replace that fails here with only the key file missing leaves no key behind, as before it, and says what the account now has", async () => {
  seat("dev", "a");
  const first = await enroll();
  const keyFile = networkInstallationKeyFile(home, first.data.id);
  rmSync(keyFile);
  db.exec("CREATE TRIGGER fail_replace BEFORE UPDATE ON network_installations BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END");
  const failed = await replace();
  expect(failed).toMatchObject({ status: 500, data: { error: "replace_failed" } });
  expect(failed.data.message).toContain("nothing here changed");
  expect(failed.data.message).toContain("a new installation whose key nothing here holds");
  expect(readdirSync(dirname(keyFile))).toEqual([]);
  expect((await status()).installations.map((i) => i.installationId)).toEqual(["inst-1"]);
  db.exec("DROP TRIGGER fail_replace");
  expect(await connect("dev-a@lab")).toMatchObject({ status: 404, data: { error: "credential_missing" } });
});

it("a replace whose old binding can't be ended changes nothing here: the switch and the bindings' end commit together", async () => {
  seat("dev", "a");
  const first = await enroll();
  const alpha = await connect("dev-a@lab");
  const keyFile = networkInstallationKeyFile(home, first.data.id);
  const oldKey = readPrivateToken(keyFile, () => "missing");
  db.exec("CREATE TRIGGER fail_end BEFORE UPDATE OF state ON network_bindings BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END");
  expect(await replace()).toMatchObject({ status: 500, data: { error: "replace_failed" } });
  expect(readPrivateToken(keyFile, () => "missing")).toBe(oldKey);
  expect(readdirSync(dirname(keyFile))).toEqual(["key.json"]);
  const now = await status();
  expect(now.installations.map((i) => i.installationId)).toEqual(["inst-1"]);
  expect(now.bindings.find((b) => b.id === alpha.data.id)).toMatchObject({ state: "active" });
});

it("a failed replace whose old key can't be put back names where each key is, not that nothing changed", async () => {
  seat("dev", "a");
  const first = await enroll();
  const alpha = await connect("dev-a@lab");
  const keyFile = networkInstallationKeyFile(home, first.data.id);
  const oldKey = readPrivateToken(keyFile, () => "missing");
  db.exec("CREATE TRIGGER fail_end BEFORE UPDATE OF state ON network_bindings BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END");
  failRename.suffixes = ["key.json.prev"];
  const failed = await replace();
  failRename.suffixes = [];
  expect(failed).toMatchObject({ status: 500, data: { error: "replace_failed" } });
  // The new key reached key.json before the transaction failed, so it's there now, beside the earlier one.
  expect(failed.data.message).toContain("Its record and bindings here are unchanged, but its key files need a step by hand. The earlier key couldn't be put back (EROFS");
  expect(failed.data.message).toContain(`it's at ${keyFile}.prev, and ${keyFile} holds the new installation's key. Move ${keyFile}.prev back to ${keyFile} before you go on.`);
  expect(failed.data.message).toContain(`a new installation whose key is in ${keyFile} until then`);
  expect(failed.data.message).not.toContain("nothing here");
  expect(readdirSync(dirname(keyFile)).sort()).toEqual(["key.json", "key.json.prev"]);
  expect(readPrivateToken(keyFile, () => "missing")).toBe(account.key);
  expect(readPrivateToken(`${keyFile}.prev`, () => "missing")).toBe(oldKey);
  const now = await status();
  expect(now.installations.map((i) => i.installationId)).toEqual(["inst-1"]);
  expect(now.bindings.find((b) => b.id === alpha.data.id)).toMatchObject({ state: "active" });
});

it("a failed replace keeps its labelled error when the put-back and the staged key's removal both fail", async () => {
  seat("dev", "a");
  const first = await enroll();
  const alpha = await connect("dev-a@lab");
  const keyFile = networkInstallationKeyFile(home, first.data.id);
  const oldKey = readPrivateToken(keyFile, () => "missing");
  // The staged key can't take key.json's place, the earlier key can't come back, and the staged key can't be removed.
  failRename.suffixes = ["key.json.next", "key.json.prev"];
  failRemoval.suffix = "key.json.next";
  const failed = await replace();
  failRename.suffixes = [];
  failRemoval.suffix = null;
  expect(failed).toMatchObject({ status: 500, data: { error: "replace_failed" } });
  expect(failed.data.message).toContain("couldn't switch to it (EROFS: read-only file system, rename)");
  expect(failed.data.message).toContain(`The earlier key couldn't be put back (EROFS: read-only file system, rename); it's at ${keyFile}.prev. Move ${keyFile}.prev back to ${keyFile} before you go on.`);
  expect(failed.data.message).toContain(`The staged new key couldn't be removed (EBUSY: resource busy or locked, rm): delete ${keyFile}.next by hand.`);
  expect(failed.data.message).toContain(`a new installation whose key is in ${keyFile}.next until then`);
  expect(readdirSync(dirname(keyFile)).sort()).toEqual(["key.json.next", "key.json.prev"]);
  expect(readPrivateToken(`${keyFile}.prev`, () => "missing")).toBe(oldKey);
  expect(readPrivateToken(`${keyFile}.next`, () => "missing")).toBe(account.key);
  const now = await status();
  expect(now.installations.map((i) => i.installationId)).toEqual(["inst-1"]);
  expect(now.bindings.find((b) => b.id === alpha.data.id)).toMatchObject({ state: "active" });
});

it("a failed replace with no earlier key whose new key can't be removed says to delete it, and where the new key is", async () => {
  seat("dev", "a");
  const first = await enroll();
  const keyFile = networkInstallationKeyFile(home, first.data.id);
  rmSync(keyFile);
  db.exec("CREATE TRIGGER fail_replace BEFORE UPDATE ON network_installations BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END");
  failRemoval.suffix = "/key.json";
  const failed = await replace();
  failRemoval.suffix = null;
  db.exec("DROP TRIGGER fail_replace");
  expect(failed).toMatchObject({ status: 500, data: { error: "replace_failed" } });
  expect(failed.data.message).toContain(`The new key couldn't be removed (EBUSY: resource busy or locked, rm): delete ${keyFile} by hand.`);
  expect(failed.data.message).toContain(`a new installation whose key is in ${keyFile} until then`);
  expect(failed.data.message).not.toContain("nothing here");
  expect(readdirSync(dirname(keyFile))).toEqual(["key.json"]);
  expect(readPrivateToken(keyFile, () => "missing")).toBe(account.key);
  expect((await status()).installations.map((i) => i.installationId)).toEqual(["inst-1"]);
});

it("a replace whose old key's backup can't be removed after the switch still ends the old bindings, and reports the cleanup", async () => {
  seat("dev", "a");
  const first = await enroll();
  const alpha = await connect("dev-a@lab");
  failRemoval.suffix = "key.json.prev";
  const replaced = await replace();
  failRemoval.suffix = null;
  expect(replaced).toMatchObject({ status: 201, data: { installationId: "inst-2", replaced: { endedBindings: [{ id: alpha.data.id, participantName: "dev-a@lab" }] } } });
  // This account doesn't offer ending an installation, so the old one's names stay listed there: said first, with the remedy.
  expect(replaced.data.replaced.oldAccount).toBe("unconfirmed");
  expect(replaced.data.replaced.problems).toEqual([
    expect.stringMatching(/^The account couldn't confirm it ended the old installation \(this account doesn't offer ending an installation from here yet\): remove it on the account page/),
    expect.stringMatching(/backup at .*key\.json\.prev couldn't be removed \(EBUSY/),
  ]);
  expect(readPrivateToken(networkInstallationKeyFile(home, first.data.id), () => "missing")).toBe(account.key);
  expect((await status()).bindings.find((b) => b.id === alpha.data.id)).toMatchObject({ state: "disconnected", accountRemoval: "old-installation" });
});


it("exports only topology-declared leads, by their own names, and drops disconnected declarations", async () => {
  const lead = seat("dev", "entry"), worker = seat("dev", "worker"), ordinary = seat("lead", "looking");
  const otherLead = seat("dev", "entry", "other"), otherWorker = seat("dev", "worker", "other");
  const lab = rigs.listRigs().find(rig => rig.name === "lab")!;
  const other = rigs.listRigs().find(rig => rig.name === "other")!;
  await enroll();
  await connect("lead-looking@lab");
  // Every list names its leads, none when no seat is a rig's declared lead.
  expect(account.leadLists.at(-1)).toEqual([]);
  rigs.addEdge(lab.id, lead, worker, "delegates_to");
  const first = await connect("dev-entry@lab");
  expect(first.status).toBe(201);
  expect(account.leadLists.at(-1)).toEqual(["dev-entry@lab"]);
  rigs.addEdge(other.id, otherLead, otherWorker, "delegates_to");
  const beta = await connect("dev-entry@other");
  expect(account.leadLists.at(-1)).toEqual(["dev-entry@lab", "dev-entry@other"]);
  // Two delegation roots in lab mean no single representative in that rig; the other rig's declaration remains.
  rigs.addEdge(lab.id, ordinary, worker, "delegates_to");
  await connect("dev-worker@lab");
  expect(account.leadLists.at(-1)).toEqual(["dev-entry@other"]);
  await post(`/bindings/${beta.data.id}/disconnect`, {});
  expect(account.leadLists.at(-1)).toEqual([]);
  expect(account.puts.at(-1)!.map((entry) => entry.local)).not.toContain("dev-entry@other");
});

it("a seat that kept a session name other than its own pod-seat@rig can't join, whichever address it's named by: it's refused in words and nothing is sent", async () => {
  // An adopted seat keeps its terminal's name, while its records say it's dev-lead@lab.
  const lead = seat("dev", "lead", "lab", "staged-lead@lab");
  db.prepare("INSERT INTO bindings (id, node_id, tmux_session, attachment_type) VALUES (?, ?, ?, 'tmux')").run("lead-binding", lead, "staged-lead@lab");
  await enroll();
  const calls = account.calls;
  // Red before: the rule said pod-member@rig.
  const words = "staged-lead@lab can't join the network: its session name 'staged-lead@lab' isn't 'dev-lead@lab', the name its records give it. A seat's name on a network is pod-seat@rig with exactly one dash: its pod and its member are each lowercase letters and digits only (a-z, 0-9), and its rig is letters, digits, dashes and underscores, at most 128 characters in all.";
  for (const session of ["staged-lead@lab", "dev-lead@lab"]) {
    expect(await connect(session)).toEqual({ status: 400, data: { error: "seat_name_not_allowed", message: words } });
  }
  expect(account.calls).toBe(calls);
  expect((await status()).bindings).toHaveLength(0);
});

it("a binding the account's answer ends here tells its open requests, through the routes' own store, so they don't wait silently", async () => {
  // The daemon's routes with its queue, as the daemon serves them.
  const queue = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
  const routed = new Hono();
  routed.use("*", async (c, next) => { c.set("rigRepo" as never, rigs as never); c.set("queueRepo" as never, queue as never); await next(); });
  routed.route("/api/network", networkRoutes({ home, accountFetch: account.fetch, selfHostId: () => hostId, accountTimeoutMs: 1000, hostname: () => "lab-box-1",
    osDisplayName: async () => null }));
  const send = async (path: string, body: unknown) => {
    const res = await routed.request(`/api/network${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, data: await res.json() as Record<string, any> };
  };
  seat("dev", "a");
  seat("dev", "b");
  expect((await send("/installations", { code: "ec1.good", site: "https://account.example" })).status).toBe(201);
  const alpha = await send("/bindings", { session: "dev-a@lab" });
  expect(alpha).toMatchObject({ status: 201, data: { connectionId: "con_1" } });
  // A request dev-a@lab sent through its binding, still open, recorded with its connection.
  await queue.create({ qitemId: "req-open", sourceSession: "dev-a@lab", destinationSession: OPENRIG_SENDER, body: "Review the release notes", nudge: false });
  db.prepare(`INSERT INTO network_requests (local_qitem_id, binding_id, node_id, hub_url, hub_seat, connection_id, peer, peer_connection, hub_qitem_id, body_sha256, created_at)
    VALUES ('req-open', ?, ?, ?, ?, 'con_1', 'sam@team@host-b', 'con_sam', 'hub-open', 'sha', '2026-12-01T00:00:00.000Z')`)
    .run(alpha.data.id, alpha.data.nodeId, alpha.data.hubUrl, alpha.data.hubSeat);
  // Another machine on the network now holds dev-a@lab's address: the next list's answer refuses it, sent by its connection.
  account.taken.add("dev-a@lab@host-a");
  expect((await send("/bindings", { session: "dev-b@lab" })).status).toBe(201);
  expect((await status()).bindings.find((b) => b.id === alpha.data.id)).toMatchObject({ state: "disconnected" });
  // Through the account, a new connection isn't this one. Red before: it said a new binding for the same seat and connection
  // picks it up again, which connecting the seat again through the account doesn't promise.
  const words = "The network binding this request was sent through has ended, so its answer can't be read here. The outcome is unknown, and this item stays open. "
    + "A new binding for the same seat picks it up only if the account gives it the same connection again. If none does and it's still needed, send it again with rig network request.";
  // Red before: nothing told the request its binding ended, so it waited with no word.
  expect(queue.listTransitions("req-open").at(-1)!.transitionNote).toBe(words);
  expect(db.prepare("SELECT last_error FROM network_requests WHERE local_qitem_id = 'req-open'").get()).toEqual({ last_error: words });
});

it("a seat the account's answer ends here, through the routes' own store, closes its standing instructions, and a close that fails is logged", async () => {
  const queue = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
  const routed = new Hono();
  routed.use("*", async (c, next) => { c.set("rigRepo" as never, rigs as never); c.set("queueRepo" as never, queue as never); await next(); });
  routed.route("/api/network", networkRoutes({ home, accountFetch: account.fetch, selfHostId: () => hostId, accountTimeoutMs: 1000, hostname: () => "lab-box-1",
    osDisplayName: async () => null }));
  const send = async (path: string, body: unknown) => {
    const res = await routed.request(`/api/network${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, data: await res.json() as Record<string, any> };
  };
  seat("dev", "a");
  seat("dev", "b");
  expect((await send("/installations", { code: "ec1.good", site: "https://account.example" })).status).toBe(201);
  const alpha = await send("/bindings", { session: "dev-a@lab" });
  expect(alpha.status).toBe(201);
  // dev-a@lab's standing instructions for this connection, still open; closing them fails.
  const key = networkInstructionsKey(new NetworkBindingStore(db, home).get(alpha.data.id)!);
  expect(key).toMatch(/^qitem-network-instructions-[0-9a-f]{16}$/);
  const notice = `${key}-0000abcd`;
  await queue.create({ qitemId: notice, sourceSession: OPENRIG_SENDER, destinationSession: "dev-a@lab", body: "Standing instructions", tags: [NETWORK_INSTRUCTIONS_TAG], nudge: false });
  const update = queue.update.bind(queue);
  const failing = vi.spyOn(queue, "update").mockImplementation((input) => {
    if (input.qitemId === notice) throw new Error("database is locked");
    return update(input);
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    // Another machine on the network now holds dev-a@lab's address: the next list's answer refuses it, and it ends here.
    account.taken.add("dev-a@lab@host-a");
    expect((await send("/bindings", { session: "dev-b@lab" })).status).toBe(201);
    expect((await status()).bindings.find((b) => b.id === alpha.data.id)).toMatchObject({ state: "disconnected" });
    expect(queue.getById(notice)!.state).toBe("pending");
    // Red before: the routes' store gave the binding-end hook no log, so the failed close was dropped. The line reads as the
    // daemon's own network log does: its "[network]" prefix, then the hook's "network <binding>:".
    expect(warn.mock.calls.flat().join(" ")).toContain(`[network] network ${alpha.data.id}: The seat's standing instructions for this connection couldn't be closed (database is locked)`);
  } finally {
    warn.mockRestore();
    failing.mockRestore();
  }
});

describe("each listed seat's runtime", () => {
  const setRuntime = (nodeId: string, runtime: string | null) => db.prepare("UPDATE nodes SET runtime = ? WHERE id = ?").run(runtime, nodeId);
  /** The installation store as a newly started daemon has it: nothing sent yet from this process. */
  const freshProcess = async () => {
    vi.resetModules();
    const fresh = await import("../src/domain/network/network-installations.js");
    return new fresh.NetworkInstallationStore(db, home, { fetch: account.fetch, selfHostId: () => hostId, timeoutMs: 1000 });
  };
  /** The store the daemon's routes use, in the process that connected the seats. */
  const sameProcess = () => new NetworkInstallationStore(db, home, { fetch: account.fetch, selfHostId: () => hostId, timeoutMs: 1000 });
  const enrolled = (store: { list(): Array<{ id: string }> }) => store.list()[0]! as Parameters<NetworkInstallationStore["refreshRuntimes"]>[1];

  it("goes with the participant list, keyed by each seat's own name; a seat whose runtime isn't known, or isn't a plain word, is left out", async () => {
    seat("dev", "a");
    const b = seat("dev", "b"), c = seat("dev", "c"), d = seat("dev", "d");
    setRuntime(b, "codex"); setRuntime(c, null); setRuntime(d, "Not A Runtime");
    await enroll();
    await connect("dev-c@lab");
    // Red before: no list carried runtimes at all.
    expect(account.runtimeLists.at(-1)).toBeUndefined();
    await connect("dev-a@lab");
    expect(account.runtimeLists.at(-1)).toEqual({ "dev-a@lab": "claude-code" });
    await connect("dev-b@lab");
    await connect("dev-d@lab");
    expect(account.puts.at(-1)!.map((entry) => entry.local)).toEqual(["dev-c@lab", "dev-a@lab", "dev-b@lab", "dev-d@lab"]);
    expect(account.runtimeLists.at(-1)).toEqual({ "dev-a@lab": "claude-code", "dev-b@lab": "codex" });
  });

  it("after a restart, the start's own list carries the runtimes, so a refresh then sends nothing more", async () => {
    seat("dev", "a");
    const b = seat("dev", "b");
    setRuntime(b, "codex");
    await enroll();
    await connect("dev-a@lab");
    await connect("dev-b@lab");
    const bindings = new NetworkBindingStore(db, home);
    const puts = account.puts.length;
    const store = await freshProcess();
    expect(await store.resync(bindings)).toMatchObject({ problems: [] });
    expect(account.puts.length).toBe(puts + 1);
    expect(account.runtimeLists.at(-1)).toEqual({ "dev-a@lab": "claude-code", "dev-b@lab": "codex" });
    expect(await store.refreshRuntimes(bindings, enrolled(store))).toBe("unchanged");
    expect(account.runtimeOnly).toHaveLength(0);
    expect(account.puts.length).toBe(puts + 1);
  });

  it("a connected seat's runtime that changes goes on its own, once: no participant list, so no membership, key or binding changes", async () => {
    const a = seat("dev", "a"), b = seat("dev", "b");
    setRuntime(b, "codex");
    await enroll();
    const alpha = await connect("dev-a@lab"), beta = await connect("dev-b@lab");
    const bindings = new NetworkBindingStore(db, home);
    const before = { puts: account.puts.length, connections: JSON.stringify([...account.connections]),
      credentials: [alpha, beta].map((x) => readNetworkCredential(home, x.data.id)), bindings: JSON.stringify(bindings.list()) };
    const unchanged = () => {
      expect(account.puts.length).toBe(before.puts);
      expect(JSON.stringify([...account.connections])).toBe(before.connections);
      expect([alpha, beta].map((x) => readNetworkCredential(home, x.data.id))).toEqual(before.credentials);
      expect(JSON.stringify(new NetworkBindingStore(db, home).list())).toBe(before.bindings);
    };
    // In the process that listed them, the account already has them.
    const store = sameProcess();
    expect(await store.refreshRuntimes(bindings, enrolled(store))).toBe("unchanged");
    expect(account.runtimeOnly).toHaveLength(0);
    // A seat's runtime changes (a provider switch, say): that goes, once, by the seat's own name.
    setRuntime(a, "codex");
    expect(await store.refreshRuntimes(bindings, enrolled(store))).toBe("sent");
    expect(account.runtimeOnly).toEqual([{ instance: "host-a", runtimes: { "dev-a@lab": "codex", "dev-b@lab": "codex" } }]);
    unchanged();
    expect(await store.refreshRuntimes(bindings, enrolled(store))).toBe("unchanged");
    expect(account.runtimeOnly).toHaveLength(1);
  });

  it("an account that refuses runtimes without a participant list: said once, asked again in an hour even when they change, never sent a list", async () => {
    const a = seat("dev", "a");
    await enroll();
    await connect("dev-a@lab");
    const bindings = new NetworkBindingStore(db, home);
    const puts = account.puts.length;
    account.needsParticipants = true;
    const store = sameProcess();
    setRuntime(a, "codex");
    await expect(store.refreshRuntimes(bindings, enrolled(store))).rejects.toMatchObject({ code: "bad_names" });
    expect(await store.refreshRuntimes(bindings, enrolled(store))).toBe("unchanged");
    expect(account.runtimeOnly).toHaveLength(1);
    // A runtime that changes within the hour waits for it too: the account refused the call, not those runtimes. Red
    // before: the changed runtimes went at once.
    setRuntime(a, "pi");
    expect(await store.refreshRuntimes(bindings, enrolled(store))).toBe("unchanged");
    expect(account.runtimeOnly).toHaveLength(1);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 3_600_001 });
    try {
      expect(await store.refreshRuntimes(bindings, enrolled(store))).toBe("refused");
    } finally { vi.useRealTimers(); }
    expect(account.runtimeOnly).toHaveLength(2);
    expect(account.runtimeOnly.at(-1)).toMatchObject({ runtimes: { "dev-a@lab": "pi" } });
    expect(account.puts.length).toBe(puts);
  });

  it("a participant list the account takes keeps a bad_names hour: changed runtimes still wait it", async () => {
    const a = seat("dev", "a");
    seat("dev", "b");
    await enroll();
    await connect("dev-a@lab");
    const bindings = new NetworkBindingStore(db, home);
    account.needsParticipants = true;
    const store = sameProcess();
    setRuntime(a, "codex");
    await expect(store.refreshRuntimes(bindings, enrolled(store))).rejects.toMatchObject({ code: "bad_names" });
    expect(account.runtimeOnly).toHaveLength(1);
    // Another seat connects: its participant list, which carries the runtimes, is taken.
    expect((await connect("dev-b@lab")).status).toBe(201);
    expect(account.runtimeLists.at(-1)).toEqual({ "dev-a@lab": "codex", "dev-b@lab": "claude-code" });
    // A runtime changes within the hour. Red before: the taken list cleared the hold, so the runtimes went on their own
    // again and were refused again.
    setRuntime(a, "pi");
    await expect(store.refreshRuntimes(bindings, enrolled(store))).resolves.toBe("unchanged");
    expect(account.runtimeOnly).toHaveLength(1);
  });

  it.each([
    ["a refusal of those runtimes (400 bad_runtimes)", 400, { error: "bad_runtimes" }, "bad_runtimes"],
    ["a refusal with no code (400)", 400, {}, "runtimes_refused"],
    ["a rate limit (429)", 429, { error: "rate_limited" }, "rate_limited"],
  ])("after %s, the same runtimes wait the hour, and changed ones go on the next round", async (_case, status, body, code) => {
    const a = seat("dev", "a");
    await enroll();
    await connect("dev-a@lab");
    const bindings = new NetworkBindingStore(db, home);
    const puts = account.puts.length;
    account.runtimesAnswer = { status, body };
    const store = sameProcess();
    setRuntime(a, "codex");
    await expect(store.refreshRuntimes(bindings, enrolled(store))).rejects.toMatchObject({ code });
    expect(await store.refreshRuntimes(bindings, enrolled(store))).toBe("unchanged");
    expect(account.runtimeOnly).toHaveLength(1);
    // Only bad_names says the account doesn't take runtimes on their own. Red before: every refusal held changed
    // runtimes for the hour too.
    account.runtimesAnswer = null;
    setRuntime(a, "pi");
    expect(await store.refreshRuntimes(bindings, enrolled(store))).toBe("sent");
    expect(account.runtimeOnly).toHaveLength(2);
    expect(account.runtimeOnly.at(-1)).toMatchObject({ runtimes: { "dev-a@lab": "pi" } });
    expect(account.puts.length).toBe(puts);
  });

  it("a refresh that fails isn't sent again at once; one whose list is changing now waits for that change, which carries it", async () => {
    const a = seat("dev", "a");
    seat("dev", "b");
    await enroll();
    await connect("dev-a@lab");
    const bindings = new NetworkBindingStore(db, home);
    const store = sameProcess();
    setRuntime(a, "codex");
    account.down = true;
    await expect(store.refreshRuntimes(bindings, enrolled(store))).rejects.toMatchObject({ code: "account_unavailable" });
    const calls = account.calls;
    expect(await store.refreshRuntimes(bindings, enrolled(store))).toBe("unchanged");
    expect(account.calls).toBe(calls);
    account.down = false;

    // A connect holds the list's turn: the refresh leaves it, and the connect's own list carries the new runtime.
    setRuntime(a, "pi");
    account.delayMs = 50;
    const connecting = connect("dev-b@lab");
    await sleep(10);
    expect(await store.refreshRuntimes(bindings, enrolled(store))).toBe("busy");
    expect((await connecting).status).toBe(201);
    expect(account.runtimeLists.at(-1)).toEqual({ "dev-a@lab": "pi", "dev-b@lab": "claude-code" });
    expect(await store.refreshRuntimes(bindings, enrolled(store))).toBe("unchanged");
    expect(account.runtimeOnly).toHaveLength(0);
  });

  it("a refresh holds the list's turn for a third of the account deadline at most, so a connect waiting behind it keeps its time", async () => {
    const a = seat("dev", "a");
    seat("dev", "b");
    await enroll();
    await connect("dev-a@lab");
    const bindings = new NetworkBindingStore(db, home);
    const store = sameProcess();
    setRuntime(a, "codex");
    // The account never answers the refresh; a connect comes in right behind it.
    account.stallNext = true;
    const started = Date.now();
    const refresh = store.refreshRuntimes(bindings, enrolled(store)).then(() => "answered", (error: { code?: string }) => error.code);
    await sleep(5);
    const connecting = connect("dev-b@lab");
    // Red before: it held the turn for the whole deadline (1 s here), so the connect behind it ran out of time.
    expect(await refresh).toBe("account_unavailable");
    expect(Date.now() - started).toBeLessThan(700);
    expect((await connecting).status).toBe(201);
  });

  it("an enrollment with no connected seat, or none whose runtime is known, sends nothing", async () => {
    const a = seat("dev", "a");
    await enroll();
    const bindings = new NetworkBindingStore(db, home);
    const store = await freshProcess();
    expect(await store.refreshRuntimes(bindings, enrolled(store))).toBe("none");
    setRuntime(a, null);
    await connect("dev-a@lab");
    expect(account.runtimeLists.at(-1)).toBeUndefined();
    const calls = account.calls;
    const restarted = await freshProcess();
    expect(await restarted.refreshRuntimes(bindings, enrolled(restarted))).toBe("none");
    expect(account.calls).toBe(calls);
  });
});

// An old binding names its own network, never the one its enrollment was replaced with: disconnecting it reads its own network's id
// (the CLI's "in <network id>"), not the replacement's name.
it("an enrollment replaced with another network: the old binding's disconnect and status don't name the replacement", async () => {
  seat("dev", "a");
  await enroll();
  const alpha = await connect("dev-a@lab");
  const own = alpha.data.networkId as string;
  // The enrollment now holds another network, as a replacement onto it leaves it.
  db.prepare("UPDATE network_installations SET network_id = 'netbeta00000000000000000000000', network_handle = 'beta', network_label = 'Beta' WHERE id = ?")
    .run(alpha.data.network.enrollment);
  const status = await (await app.request("/api/network/bindings")).json() as { bindings: Array<{ id: string; network: { network: unknown } | null }> };
  expect(status.bindings.find((b) => b.id === alpha.data.id)!.network?.network ?? null).toBeNull();
  const ended = await post(`/bindings/${alpha.data.id}/disconnect`, {});
  expect(ended.status).toBe(200);
  expect(ended.data.networkId).toBe(own);
  // Never the replacement: its own network (when the account's answer names it again), or none, so the CLI shows its id.
  const named = ended.data.network?.network ?? null;
  expect(named === null || named.id === own).toBe(true);
  expect(JSON.stringify(ended.data)).not.toContain("Beta");
});


describe("connected seats' execution metadata", () => {
  async function prepared(providerHold?: (nodeId: string, now: Date) => ProviderHoldShown | null | "unknown") {
    const nodeId = seat("dev", "a");
    await enroll(); await connect("dev-a@lab");
    const bindings = new NetworkBindingStore(db, home); let now = Date.now() + 1000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    let activity: ArbitratedSeatState | null = { seatNodeId: nodeId, activity: "unknown", needsInput: { count: 0, reason: null }, needsInputEvidence: { rung: "self-report", observedAt: new Date(now).toISOString() },
      usageLimit: { rung: "lifecycle-hooks", observedAt: new Date(now - 1000).toISOString(), resetsAt: new Date(now + 3_600_000).toISOString() },
      decidedBy: "lifecycle-hooks", seq: 1, changedAt: new Date(now).toISOString(), rungs: [], lastSwap: null };
    let stopped = false, unread = false;
    const store = new NetworkInstallationStore(db, home, { fetch: account.fetch, selfHostId: () => hostId, timeoutMs: 1000, now: () => new Date(now),
      seatState: () => { if (unread) throw new Error("unread cached state"); return { stopped, activity }; }, providerHold });
    const inst = store.setInventorySharing(store.list()[0]!.id, "off"); account.seatStatesSupported = true;
    return { store, bindings, inst, nodeId, clock, advance: (ms: number) => { now += ms;
      // Model the next canonical source observation, not merely a later getter of an older clear.
      if (activity?.needsInputEvidence) activity = { ...activity, needsInputEvidence: { ...activity.needsInputEvidence, observedAt: new Date(now).toISOString() } };
    }, set: (next: Partial<ArbitratedSeatState>) => { activity = { ...activity!, ...next }; },
      unread: () => { unread = true; }, stop: () => { stopped = true; }, refresh: () => store.refreshRuntimes(bindings, store.list().find(i => i.id === inst.id)!) };
  }
  const shownHold = (until = Date.now() + 60_000): ProviderHoldShown => ({ kind: "usage_limit", until: new Date(until).toISOString(), since: new Date(Date.now() - 1000).toISOString(), resetStated: true });
  function timestampedState(w: Awaited<ReturnType<typeof prepared>>, kind: "prompt" | "limit") {
    const reset = new Date(Date.now() + 3_600_000).toISOString();
    const observe = () => w.set(kind === "prompt"
      ? { activity: "idle-at-prompt", usageLimit: null, needsInput: { count: 1, reason: "permission_prompt" },
        needsInputEvidence: { rung: "needs-input-chrome", observedAt: new Date(Date.now()).toISOString() } }
      : { activity: "unknown", needsInput: { count: 0, reason: null },
        usageLimit: { rung: "lifecycle-hooks", observedAt: new Date(Date.now()).toISOString(), resetsAt: reset } });
    observe();
    return { observe, field: kind === "prompt" ? "prompt" : "usageLimit" };
  }
  it.each(["prompt", "limit"] as const)("nested observation timestamps alone keep %s reports coalesced for sixty seconds", async kind => {
    const w = await prepared();
    try {
      const s = timestampedState(w, kind);
      await w.refresh();
      const first = (account.runtimeOnly.at(-1)! as any).seatStates["dev-a@lab"][s.field].observedAt;
      const count = account.runtimeOnly.length;
      w.advance(15_000); s.observe();
      expect(await w.refresh()).toBe("unchanged");
      expect(account.runtimeOnly).toHaveLength(count);
      w.advance(45_000); s.observe();
      expect(await w.refresh()).toBe("sent");
      const sent = (account.runtimeOnly.at(-1)! as any).seatStates["dev-a@lab"];
      expect(sent[s.field].observedAt).not.toBe(first);
      expect(sent[s.field].observedAt).toBe(new Date(Date.now()).toISOString());
    } finally { w.clock.mockRestore(); }
  });
  it.each(["prompt", "limit"] as const)("nested observation timestamps alone preserve the %s transient retry delay", async kind => {
    const w = await prepared();
    try {
      const s = timestampedState(w, kind);
      account.runtimesAnswer = { status: 503, body: { error: "unavailable" } };
      await expect(w.refresh()).rejects.toMatchObject({ code: "account_unavailable" });
      const count = account.runtimeOnly.length;
      w.advance(15_000); s.observe();
      const outcome = await w.refresh().catch((error: { code: string }) => error.code);
      expect({ outcome, calls: account.runtimeOnly.length - count }).toEqual({ outcome: "unchanged", calls: 0 });
      w.advance(285_000); s.observe(); account.runtimesAnswer = null;
      expect(await w.refresh()).toBe("sent");
      expect(account.runtimeOnly).toHaveLength(count + 1);
    } finally { w.clock.mockRestore(); }
  });
  it.each(["prompt", "limit"] as const)("a real %s change still retries immediately after a transient failure", async kind => {
    const w = await prepared();
    try {
      const s = timestampedState(w, kind);
      account.runtimesAnswer = { status: 503, body: { error: "unavailable" } };
      await expect(w.refresh()).rejects.toMatchObject({ code: "account_unavailable" });
      w.advance(15_000); s.observe(); account.runtimesAnswer = null;
      if (kind === "prompt") w.set({ needsInput: { count: 1, reason: "selection_prompt" } });
      else w.set({ usageLimit: { rung: "lifecycle-hooks", observedAt: new Date(Date.now()).toISOString(),
        resetsAt: new Date(Date.now() + 7_200_000).toISOString() } });
      expect(await w.refresh()).toBe("sent");
      const sent = (account.runtimeOnly.at(-1)! as any).seatStates["dev-a@lab"];
      if (kind === "prompt") expect(sent.prompt.reason).toBe("selection_prompt");
      else expect(sent.usageLimit.resetsAt).toBe(new Date(Date.now() + 7_200_000).toISOString());
    } finally { w.clock.mockRestore(); }
  });
  it("omits an unread usage limit beneath a recognized prompt on the actual identities refresh", async () => {
    const w = await prepared(() => null);
    try {
      account.holdsAck = "echo";
      w.set({ activity: "unknown", decidedBy: null, usageLimit: null,
        needsInput: { count: 1, reason: "permission_prompt" } });
      db.prepare("UPDATE nodes SET runtime = 'codex' WHERE id = ?").run(w.nodeId);
      expect(await w.refresh()).toBe("sent");
      const sent = account.runtimeOnly.at(-1)! as any;
      expect(sent).not.toHaveProperty("seatStates");
      expect(sent.providerHolds.seats).toEqual({ "dev-a@lab": null });
      expect(sent.runtimes).toEqual({ "dev-a@lab": "codex" });
    } finally { w.clock.mockRestore(); }
  });
  it.each([403, 429])("keeps a runtime-only refusal's hour across a readable status change (%i)", async status => {
    const w = await prepared();
    try {
      w.set({ activity: "unknown", usageLimit: null, needsInputEvidence: null });
      db.prepare("UPDATE nodes SET runtime = 'codex' WHERE id = ?").run(w.nodeId);
      account.runtimesAnswer = { status, body: { error: "runtime_denied" } };
      await expect(w.refresh()).rejects.toMatchObject({ code: "runtime_denied" });
      expect(account.runtimeOnly.at(-1)).not.toHaveProperty("seatStates");
      const count = account.runtimeOnly.length;
      w.set({ activity: "working", needsInputEvidence: { rung: "self-report", observedAt: new Date(Date.now()).toISOString() } });
      const outcomes = [await w.refresh().catch((error: { code: string }) => error.code)];
      w.advance(15_000);
      outcomes.push(await w.refresh().catch((error: { code: string }) => error.code));
      expect({ outcomes, calls: account.runtimeOnly.length - count }).toEqual({ outcomes: ["unchanged", "unchanged"], calls: 0 });
      w.advance(3_600_000 - 15_000); account.runtimesAnswer = null;
      expect(await w.refresh()).toBe("sent");
      expect(account.runtimeOnly).toHaveLength(count + 1);
      expect(account.runtimeOnly.at(-1)).toHaveProperty("seatStates");
    } finally { w.clock.mockRestore(); }
  });
  it("a runtime-only refusal still permits genuinely changed runtimes with newly readable status", async () => {
    const w = await prepared();
    try {
      w.set({ activity: "unknown", usageLimit: null, needsInputEvidence: null });
      db.prepare("UPDATE nodes SET runtime = 'codex' WHERE id = ?").run(w.nodeId);
      account.runtimesAnswer = { status: 403, body: { error: "runtime_denied" } };
      await expect(w.refresh()).rejects.toMatchObject({ code: "runtime_denied" });
      w.set({ activity: "working", needsInputEvidence: { rung: "self-report", observedAt: new Date(Date.now()).toISOString() } });
      db.prepare("UPDATE nodes SET runtime = 'pi' WHERE id = ?").run(w.nodeId); account.runtimesAnswer = null;
      expect(await w.refresh()).toBe("sent");
      expect(account.runtimeOnly.at(-1)).toMatchObject({ runtimes: { "dev-a@lab": "pi" } });
      expect(account.runtimeOnly.at(-1)).toHaveProperty("seatStates");
    } finally { w.clock.mockRestore(); }
  });
  it("composed refresh carries provider holds and observed seat state in one metadata-only call", async () => {
    let hold: ProviderHoldShown | null = null;
    const w = await prepared(() => hold);
    try {
      hold = shownHold(); account.holdsAck = "echo";
      const calls = account.runtimeOnly.length, lists = account.puts.length, minted = account.minted, before = w.bindings.list();
      expect(await w.refresh()).toBe("sent");
      expect(account.runtimeOnly).toHaveLength(calls + 1);
      const sent = account.runtimeOnly.at(-1)! as any;
      expect(sent.providerHolds.seats["dev-a@lab"]).toEqual(hold);
      expect(sent.seatStates["dev-a@lab"].usageLimit).not.toBeNull();
      expect(sent).not.toHaveProperty("participants");
      expect(account.puts.length).toBe(lists); expect(account.minted).toBe(minted); expect(w.bindings.list()).toEqual(before);
      expect(await w.refresh()).toBe("unchanged");
    } finally { w.clock.mockRestore(); }
  });
  it("composed refresh clears an expired wake hold without clearing the observed usage limit after its reset", async () => {
    let hold: ProviderHoldShown | null = null;
    const w = await prepared((_id, now) => hold && Date.parse(hold.until) > now.getTime() ? hold : null);
    try {
      hold = shownHold(Date.now() + 1000); account.holdsAck = "echo";
      w.set({ usageLimit: { rung: "lifecycle-hooks", observedAt: new Date(Date.now() - 1000).toISOString(), resetsAt: hold.until } });
      await w.refresh(); w.advance(60_000);
      expect(await w.refresh()).toBe("sent");
      const sent = account.runtimeOnly.at(-1)! as any;
      expect(sent.providerHolds.seats["dev-a@lab"]).toBeNull();
      expect(sent.seatStates["dev-a@lab"].usageLimit).not.toBeNull();
    } finally { w.clock.mockRestore(); }
  });
  it("composed refresh omits an unknown observation without adding a provider wake refusal", async () => {
    const w = await prepared(() => null);
    try {
      account.holdsAck = "echo"; w.unread();
      expect(await w.refresh()).toBe("sent");
      const sent = account.runtimeOnly.at(-1)! as any;
      expect(sent).not.toHaveProperty("seatStates");
      expect(sent.providerHolds.seats).toEqual({ "dev-a@lab": null });
    } finally { w.clock.mockRestore(); }
  });
  it("composed refresh retries both runtimes and provider holds after status-only 4xx while status backs off", async () => {
    let hold: ProviderHoldShown | null = null;
    const w = await prepared(() => hold);
    try {
      hold = shownHold(); account.holdsAck = "echo";
      account.runtimesAnswer = { status: 422, body: { error: "status_not_supported" } };
      const lists = account.puts.length;
      await expect(w.refresh()).rejects.toMatchObject({ code: "status_not_supported" });
      expect(account.runtimeOnly.at(-1)).toHaveProperty("seatStates");
      expect(account.runtimeOnly.at(-1)).toHaveProperty("providerHolds");
      account.runtimesAnswer = null; w.advance(1000);
      expect(await w.refresh()).toBe("sent");
      const retried = account.runtimeOnly.at(-1)! as any;
      expect(retried).not.toHaveProperty("seatStates");
      expect(retried.providerHolds.seats["dev-a@lab"]).toEqual(hold);
      expect(retried.runtimes).toEqual({ "dev-a@lab": "claude-code" });
      expect(account.puts.length).toBe(lists);
    } finally { w.clock.mockRestore(); }
  });
  it("composed refresh keeps acknowledged provider holds fresh while unacknowledged status waits its hour", async () => {
    const w = await prepared(() => null);
    try {
      account.holdsAck = "echo"; account.seatStatesSupported = false;
      await w.refresh(); w.advance(60_000);
      expect(await w.refresh()).toBe("sent");
      expect(account.runtimeOnly.at(-1)).not.toHaveProperty("seatStates");
      expect(account.runtimeOnly.at(-1)).toHaveProperty("providerHolds");
    } finally { w.clock.mockRestore(); }
  });
  it("publishes only existing connected seats with inventory off, without changing membership or credentials", async () => {
    const w = await prepared();
    try {
      const before = w.bindings.list(), puts = account.puts.length, minted = account.minted;
      expect(await w.refresh()).toBe("sent");
      const body = account.runtimeOnly.at(-1)! as { seatStates: Record<string, { keyHash: string; connection: string; usageLimit: unknown }> };
      const binding = before[0]!;
      expect(body.seatStates["dev-a@lab"]).toMatchObject({ version: 1, connection: binding.connectionId, activity: "unknown", prompt: null });
      expect(body.seatStates["dev-a@lab"]!.keyHash).toBe(createHash("sha256").update(readNetworkCredential(home, binding.id, binding.credentialRevision)).digest("hex"));
      expect(JSON.stringify(body)).not.toContain('"token"');
      expect(w.store.list().find(i => i.id === w.inst.id)!.inventorySharing).toBe("off");
      expect(w.bindings.list()).toEqual(before); expect(account.puts.length).toBe(puts); expect(account.minted).toBe(minted);
      expect(body).not.toHaveProperty("participants");
    } finally { w.clock.mockRestore(); }
  });
  it("coalesces unchanged facts for sixty seconds, sends prompt/clear changes next round and keeps a limit past reset", async () => {
    const w = await prepared();
    try {
      await w.refresh(); const first = account.runtimeOnly.at(-1)!;
      w.advance(15_000); expect(await w.refresh()).toBe("unchanged");
      w.advance(45_000); expect(await w.refresh()).toBe("sent");
      expect((account.runtimeOnly.at(-1)! as any).seatStates["dev-a@lab"].observedAt).not.toBe((first as any).seatStates["dev-a@lab"].observedAt);
      w.advance(3_600_000); expect(await w.refresh()).toBe("sent");
      expect((account.runtimeOnly.at(-1)! as any).seatStates["dev-a@lab"].usageLimit).not.toBeNull();
      w.set({ usageLimit: null, activity: "idle-at-prompt" });
      expect(await w.refresh()).toBe("sent");
      expect((account.runtimeOnly.at(-1)! as any).seatStates["dev-a@lab"]).toMatchObject({ activity: "idle", usageLimit: null, prompt: null });
      w.set({ needsInput: { count: 1, reason: "selection_prompt" }, needsInputEvidence: { rung: "self-report", observedAt: new Date(Date.now()).toISOString() } });
      expect(await w.refresh()).toBe("sent");
      expect((account.runtimeOnly.at(-1)! as any).seatStates["dev-a@lab"]).toMatchObject({ activity: "needs-input", prompt: { reason: "selection_prompt" } });
    } finally { w.clock.mockRestore(); }
  });
  it("does not turn unread/unknown state into a clear, or publish ended or waiting-for-rekey bindings", async () => {
    const w = await prepared();
    try {
      await w.refresh(); const count = account.runtimeOnly.length;
      w.unread(); w.advance(60_000); expect(await w.refresh()).toBe("unchanged"); expect(account.runtimeOnly.length).toBe(count);
      w.bindings.disconnect(w.bindings.list()[0]!.id, "test");
      expect(await w.refresh()).toBe("unchanged"); expect(account.runtimeOnly.length).toBe(count);
    } finally { w.clock.mockRestore(); }
  });
  it("a binding waiting for its owner to reconnect cannot report a fresh state", async () => {
    const w = await prepared();
    try {
      await w.refresh(); const count = account.runtimeOnly.length;
      w.bindings.awaitReconnect(w.bindings.list()[0]!.id, "test refused credential");
      w.advance(60_000); expect(await w.refresh()).toBe("unchanged");
      expect(account.runtimeOnly.length).toBe(count);
    } finally { w.clock.mockRestore(); }
  });
  it.each([400, 422])("a %i refusal of optional status retries runtimes alone next round, without holding them for an hour", async status => {
    const w = await prepared();
    try {
      const before = w.bindings.list(), puts = account.puts.length;
      account.runtimesAnswer = { status, body: { error: "seat_states_unsupported" } };
      await expect(w.refresh()).rejects.toMatchObject({ code: "seat_states_unsupported" });
      expect(account.runtimeOnly.at(-1)).toHaveProperty("seatStates");
      account.runtimesAnswer = null;
      w.advance(15_000);
      expect(await w.refresh()).toBe("sent");
      expect(account.runtimeOnly.at(-1)).not.toHaveProperty("seatStates");
      db.prepare("UPDATE nodes SET runtime = 'codex' WHERE id = ?").run(w.nodeId);
      expect(await w.refresh()).toBe("sent");
      expect(account.runtimeOnly.at(-1)).toMatchObject({ runtimes: { "dev-a@lab": "codex" } });
      expect(account.runtimeOnly.at(-1)).not.toHaveProperty("seatStates");
      w.advance(3_600_000);
      expect(await w.refresh()).toBe("sent");
      expect(account.runtimeOnly.at(-1)).toHaveProperty("seatStates");
      expect(account.puts.length).toBe(puts);
      expect(w.bindings.list()).toEqual(before);
    } finally { w.clock.mockRestore(); }
  });
  it("an older Cloud acknowledgement suppresses unsupported metadata, still sends changed runtimes, and never sends a participant-list fallback", async () => {
    const w = await prepared();
    try {
      account.seatStatesSupported = false; const puts = account.puts.length;
      expect(await w.refresh()).toBe("sent");
      w.advance(60_000); expect(await w.refresh()).toBe("unchanged");
      db.prepare("UPDATE nodes SET runtime = 'codex' WHERE id = ?").run(w.nodeId);
      expect(await w.refresh()).toBe("sent"); expect(account.runtimeOnly.at(-1)).not.toHaveProperty("seatStates");
      w.advance(3_600_000); account.seatStatesSupported = true;
      expect(await w.refresh()).toBe("sent"); expect(account.runtimeOnly.at(-1)).toHaveProperty("seatStates"); expect(account.puts.length).toBe(puts);
    } finally { w.clock.mockRestore(); }
  });
  it("keeps the status capability backoff across an explicit full participant resync", async () => {
    const w = await prepared();
    try {
      account.seatStatesSupported = false;
      expect(await w.refresh()).toBe("sent"); const count = account.runtimeOnly.length, puts = account.puts.length;
      expect(await w.store.resync(w.bindings)).toMatchObject({ problems: [] });
      w.advance(60_000); expect(await w.refresh()).toBe("unchanged"); expect(account.runtimeOnly.length).toBe(count);
      db.prepare("UPDATE nodes SET runtime = 'codex' WHERE id = ?").run(w.nodeId);
      expect(await w.refresh()).toBe("sent"); expect(account.runtimeOnly.at(-1)).not.toHaveProperty("seatStates");
      w.advance(3_600_000); account.seatStatesSupported = true;
      expect(await w.refresh()).toBe("sent"); expect(account.runtimeOnly.at(-1)).toHaveProperty("seatStates");
      expect(account.puts.length).toBe(puts + 1, "only the explicit resync sent a participant list");
    } finally { w.clock.mockRestore(); }
  });
  it("replaces past unsupported flags when the later send has only a transient failure", async () => {
    const w = await prepared();
    try {
      account.runtimesAnswer = { status: 400, body: { error: "bad_names" } };
      await expect(w.refresh()).rejects.toMatchObject({ code: "bad_names" });
      w.advance(3_600_000); account.runtimesAnswer = { status: 503, body: { error: "unavailable" } };
      await expect(w.refresh()).rejects.toMatchObject({ code: "account_unavailable" });
      w.set({ activity: "working", usageLimit: null }); account.runtimesAnswer = null;
      expect(await w.refresh()).toBe("sent", "a changed observation retains the existing early retry after a transient failure");
    } finally { w.clock.mockRestore(); }
  });
  it("transient and permanent metadata refusals retain the existing bounded retry without changing a binding", async () => {
    const w = await prepared();
    try {
      const before = w.bindings.list(), puts = account.puts.length;
      account.runtimesAnswer = { status: 503, body: { error: "unavailable" } };
      await expect(w.refresh()).rejects.toMatchObject({ code: "account_unavailable" });
      w.advance(60_000); expect(await w.refresh()).toBe("unchanged");
      w.advance(240_000); account.runtimesAnswer = null; expect(await w.refresh()).toBe("sent");
      w.set({ usageLimit: null, activity: "working" }); account.runtimesAnswer = { status: 400, body: { error: "bad_names" } };
      await expect(w.refresh()).rejects.toMatchObject({ code: "bad_names" });
      w.advance(15_000);
      await expect(w.refresh()).rejects.toMatchObject({ code: "bad_names" });
      expect(account.runtimeOnly.at(-1)).not.toHaveProperty("seatStates", "the retry isolates a refusal of runtimes themselves");
      w.advance(60_000); expect(await w.refresh()).toBe("unchanged");
      expect(w.bindings.list()).toEqual(before); expect(account.puts.length).toBe(puts);
    } finally { w.clock.mockRestore(); }
  });
});

describe("each listed seat's provider hold", () => {
  type Shown = { kind: "usage_limit" | "signed_out" | "provider_error" | "billing"; until: string; since: string; resetStated: boolean };
  const LIMIT: Shown = { kind: "usage_limit", until: "2027-01-01T15:00:00.000Z", since: "2027-01-01T10:00:00.000Z", resetStated: true };
  let clock: Date;
  const holds = new Map<string, Shown | "unknown">();
  let unreadable = false;
  /** The store as a newly started daemon has it (nothing sent from this process), reading holds from `holds`. */
  const store = async () => {
    vi.resetModules();
    const fresh = await import("../src/domain/network/network-installations.js");
    return new fresh.NetworkInstallationStore(db, home, { fetch: account.fetch, selfHostId: () => hostId, timeoutMs: 1000, now: () => clock,
      providerHold: (nodeId) => { if (unreadable) throw new Error("database is locked"); return holds.get(nodeId) ?? null; } });
  };
  const enrolled = (s: { list(): Array<{ id: string }> }) => s.list()[0]! as Parameters<NetworkInstallationStore["refreshRuntimes"]>[1];
  const later = (ms: number) => { clock = new Date(clock.getTime() + ms); };
  /** Two connected seats, dev-a@lab held by a usage limit and dev-b@lab not. */
  const twoSeats = async () => {
    const a = seat("dev", "a");
    seat("dev", "b");
    await enroll();
    await connect("dev-a@lab");
    await connect("dev-b@lab");
    holds.set(a, LIMIT);
    return { a, bindings: new NetworkBindingStore(db, home) };
  };
  beforeEach(() => { clock = new Date("2027-01-01T10:00:00.000Z"); holds.clear(); unreadable = false; });

  it("every listed seat goes, held or null; once acknowledged, the same holds go again only a minute later, read then", async () => {
    const { bindings } = await twoSeats();
    account.holdsAck = "echo";
    const s = await store();
    expect(await s.refreshRuntimes(bindings, enrolled(s))).toBe("sent");
    // Red before: no call carried holds.
    expect(account.holdsSeen.at(-1)).toEqual({ observedAt: "2027-01-01T10:00:00.000Z", seats: { "dev-a@lab": LIMIT, "dev-b@lab": null } });
    // The runtimes go beside them, as a runtimes-only call: no participant list, so no membership or key changes.
    expect(account.runtimeOnly.at(-1)).not.toHaveProperty("participants");
    expect(account.runtimeOnly.at(-1)!.runtimes).toEqual({ "dev-a@lab": "claude-code", "dev-b@lab": "claude-code" });
    const calls = account.runtimeOnly.length;
    later(15_000);
    expect(await s.refreshRuntimes(bindings, enrolled(s))).toBe("unchanged");
    later(45_000);
    expect(await s.refreshRuntimes(bindings, enrolled(s))).toBe("sent");
    expect(account.runtimeOnly.length).toBe(calls + 1);
    expect(account.holdsSeen.at(-1)).toEqual({ observedAt: "2027-01-01T10:01:00.000Z", seats: { "dev-a@lab": LIMIT, "dev-b@lab": null } });
  });

  it("an account from before holds answers 200 with no providerHolds: the runtimes are taken, and the same holds wait the runtimes' hour; changed ones go at once", async () => {
    const { a, bindings } = await twoSeats();
    account.holdsAck = "none";
    const s = await store();
    expect(await s.refreshRuntimes(bindings, enrolled(s))).toBe("sent");
    const calls = account.runtimeOnly.length;
    later(60_000);
    expect(await s.refreshRuntimes(bindings, enrolled(s))).toBe("unchanged");
    later(58 * 60_000);
    // Red before: sent again each minute.
    expect(await s.refreshRuntimes(bindings, enrolled(s))).toBe("unchanged");
    expect(account.runtimeOnly.length).toBe(calls);
    later(60_000);
    expect(await s.refreshRuntimes(bindings, enrolled(s))).toBe("sent");
    expect(account.runtimeOnly.length).toBe(calls + 1);
    // A changed map still goes at once, inside the hour.
    later(15_000);
    holds.delete(a);
    expect(await s.refreshRuntimes(bindings, enrolled(s))).toBe("sent");
    expect(account.holdsSeen.at(-1)).toMatchObject({ seats: { "dev-a@lab": null, "dev-b@lab": null } });
    // Once it acknowledges, it's told a minute after that.
    account.holdsAck = "echo";
    later(60 * 60_000);
    expect(await s.refreshRuntimes(bindings, enrolled(s))).toBe("sent");
    later(30_000);
    expect(await s.refreshRuntimes(bindings, enrolled(s))).toBe("unchanged");
    later(30_000);
    expect(await s.refreshRuntimes(bindings, enrolled(s))).toBe("sent");
  });

  it("a hold that clears goes at once, as null for that seat", async () => {
    const { a, bindings } = await twoSeats();
    account.holdsAck = "echo";
    const s = await store();
    expect(await s.refreshRuntimes(bindings, enrolled(s))).toBe("sent");
    later(15_000);
    holds.delete(a);
    expect(await s.refreshRuntimes(bindings, enrolled(s))).toBe("sent");
    expect(account.holdsSeen.at(-1)).toEqual({ observedAt: "2027-01-01T10:00:15.000Z", seats: { "dev-a@lab": null, "dev-b@lab": null } });
  });

  it("an acknowledgement of another time isn't taken for this send: the holds go again a minute later", async () => {
    const { bindings } = await twoSeats();
    account.holdsAck = "echo";
    const s = await store();
    expect(await s.refreshRuntimes(bindings, enrolled(s))).toBe("sent");
    later(60_000);
    // The account answers the 10:01 send with the 10:00 time, an older acknowledgement.
    account.holdsAck = "2027-01-01T10:00:00.000Z";
    expect(await s.refreshRuntimes(bindings, enrolled(s))).toBe("sent");
    expect(account.holdsSeen.at(-1)).toMatchObject({ observedAt: "2027-01-01T10:01:00.000Z" });
    const calls = account.runtimeOnly.length;
    account.holdsAck = "echo";
    later(30_000);
    expect(await s.refreshRuntimes(bindings, enrolled(s))).toBe("unchanged");
    later(30_000);
    expect(await s.refreshRuntimes(bindings, enrolled(s))).toBe("sent");
    expect(account.runtimeOnly.length).toBe(calls + 1);
    expect(account.holdsSeen.at(-1)).toMatchObject({ observedAt: "2027-01-01T10:02:00.000Z" });
  });

  it("holds that can't be read aren't sent, never as every seat clear; runtimes that changed still go", async () => {
    const { bindings } = await twoSeats();
    account.holdsAck = "echo";
    const s = await store();
    expect(await s.refreshRuntimes(bindings, enrolled(s))).toBe("sent");
    unreadable = true;
    later(60_000);
    // Nothing else changed: nothing goes.
    expect(await s.refreshRuntimes(bindings, enrolled(s))).toBe("unchanged");
    const b = db.prepare("SELECT id FROM nodes WHERE logical_id = 'dev.b'").get() as { id: string };
    db.prepare("UPDATE nodes SET runtime = 'codex' WHERE id = ?").run(b.id);
    expect(await s.refreshRuntimes(bindings, enrolled(s))).toBe("sent");
    expect(account.runtimeOnly.at(-1)).not.toHaveProperty("providerHolds");
    expect(account.runtimeOnly.at(-1)!.runtimes).toEqual({ "dev-a@lab": "claude-code", "dev-b@lab": "codex" });
    // Readable again: they go at once, since the account last heard them over a minute ago.
    unreadable = false;
    expect(await s.refreshRuntimes(bindings, enrolled(s))).toBe("sent");
    expect(account.holdsSeen.at(-1)).toMatchObject({ observedAt: "2027-01-01T10:01:00.000Z" });
  });

  it("an account that takes nothing without a participant list (bad_names) isn't asked again within its hour, even when a hold changes", async () => {
    const { a, bindings } = await twoSeats();
    account.needsParticipants = true;
    const s = await store();
    await expect(s.refreshRuntimes(bindings, enrolled(s))).rejects.toMatchObject({ code: "bad_names" });
    const calls = account.runtimeOnly.length;
    holds.delete(a);
    later(15_000);
    expect(await s.refreshRuntimes(bindings, enrolled(s))).toBe("unchanged");
    expect(account.runtimeOnly.length).toBe(calls);
  });

  it("a refused call that carried no holds keeps its hour: the unchanged holds wait it too, so the refused runtimes aren't sent again; changed holds go at once", async () => {
    const { a, bindings } = await twoSeats();
    account.holdsAck = "echo";
    const s = await store();
    // The refusal's hour runs on the wall clock (Date.now()) and the holds' minute on the store's clock, so both move
    // together here, from the store's time: a refusal hour cut short would send the holds inside it.
    vi.useFakeTimers({ toFake: ["Date"], now: clock.getTime() });
    const both = (ms: number) => { later(ms); vi.setSystemTime(clock); };
    try {
      expect(await s.refreshRuntimes(bindings, enrolled(s))).toBe("sent");
      // Inside the holds' minute only a runtime changes: that call carries no holds, and the account refuses it.
      both(15_000);
      const b = db.prepare("SELECT id FROM nodes WHERE logical_id = 'dev.b'").get() as { id: string };
      db.prepare("UPDATE nodes SET runtime = 'codex' WHERE id = ?").run(b.id);
      account.runtimesAnswer = { status: 429, body: { error: "rate_limited" } };
      await expect(s.refreshRuntimes(bindings, enrolled(s))).rejects.toMatchObject({ code: "rate_limited" });
      expect(account.runtimeOnly.at(-1)).not.toHaveProperty("providerHolds");
      const calls = account.runtimeOnly.length;
      // The holds' minute comes round with nothing changed. Red before: they went, and the refused runtimes with them.
      both(45_000);
      expect(await s.refreshRuntimes(bindings, enrolled(s))).toBe("unchanged");
      // 58 minutes 45 seconds after the refusal: still inside its hour.
      both(58 * 60_000);
      expect(await s.refreshRuntimes(bindings, enrolled(s))).toBe("unchanged");
      expect(account.runtimeOnly.length).toBe(calls);
      // An hour after the refusal, they go again, asked once more and not thrown again.
      both(75_000);
      expect(await s.refreshRuntimes(bindings, enrolled(s))).toBe("refused");
      expect(account.runtimeOnly.length).toBe(calls + 1);
      expect(account.holdsSeen.at(-1)).toMatchObject({ seats: { "dev-a@lab": LIMIT, "dev-b@lab": null } });
      // A changed hold still goes at once, inside the new hour, with the runtimes beside it.
      account.runtimesAnswer = null;
      both(15_000);
      holds.delete(a);
      expect(await s.refreshRuntimes(bindings, enrolled(s))).toBe("sent");
      expect(account.runtimeOnly.length).toBe(calls + 2);
      expect(account.holdsSeen.at(-1)).toMatchObject({ seats: { "dev-a@lab": null, "dev-b@lab": null } });
      expect(account.runtimeOnly.at(-1)!.runtimes).toEqual({ "dev-a@lab": "claude-code", "dev-b@lab": "codex" });
    } finally { vi.useRealTimers(); }
  });

  it("a seat whose hold Core can't say is left out of the map, never sent as a clear; with none it can say, no holds go", async () => {
    const { a, bindings } = await twoSeats();
    const b = db.prepare("SELECT id FROM nodes WHERE logical_id = 'dev.b'").get() as { id: string };
    holds.set(b.id, "unknown");
    account.holdsAck = "echo";
    const s = await store();
    expect(await s.refreshRuntimes(bindings, enrolled(s))).toBe("sent");
    // Red before: "dev-b@lab": null, an explicit clear. The account reads a seat absent from seats as unknown.
    expect(account.holdsSeen.at(-1)).toEqual({ observedAt: "2027-01-01T10:00:00.000Z", seats: { "dev-a@lab": LIMIT } });
    expect(account.runtimeOnly.at(-1)!.runtimes).toEqual({ "dev-a@lab": "claude-code", "dev-b@lab": "claude-code" });
    // Known again (clear): that's a change, so it goes at once.
    later(15_000);
    holds.delete(b.id);
    expect(await s.refreshRuntimes(bindings, enrolled(s))).toBe("sent");
    expect(account.holdsSeen.at(-1)).toMatchObject({ seats: { "dev-a@lab": LIMIT, "dev-b@lab": null } });
    // Neither seat sayable: no providerHolds block at all (and nothing else changed, so nothing goes).
    holds.set(a, "unknown"); holds.set(b.id, "unknown");
    later(60_000);
    expect(await s.refreshRuntimes(bindings, enrolled(s))).toBe("unchanged");
  });

  it("without a holds reader, nothing about holds is sent", async () => {
    await twoSeats();
    const bindings = new NetworkBindingStore(db, home);
    vi.resetModules();
    const fresh = await import("../src/domain/network/network-installations.js");
    const s = new fresh.NetworkInstallationStore(db, home, { fetch: account.fetch, selfHostId: () => hostId, timeoutMs: 1000 });
    // A fresh process sends the runtimes once (no list since it started), and never holds.
    expect(await s.refreshRuntimes(bindings, enrolled(s))).toBe("sent");
    expect(await s.refreshRuntimes(bindings, enrolled(s))).toBe("unchanged");
    expect(account.runtimeOnly.length).toBeGreaterThan(0);
    expect(account.runtimeOnly.every((call) => !("providerHolds" in call))).toBe(true);
  });
});
