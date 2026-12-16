// Enrolling in an account and connecting seats by name, through the daemon's real network routes, against an account
// that answers the way the account's connector routes do: a one-time code for an installation key, then a participant
// list that answers a bearer for each newly listed name and revokes a name dropped from it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { Hono } from "hono";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { RigRepository } from "../src/domain/rig-repository.js";
import { readNetworkCredential, readPrivateToken } from "../src/domain/network/network-bindings.js";
import { networkInstallationKeyFile, type AccountFetch } from "../src/domain/network/network-installations.js";
import { networkRoutes } from "../src/routes/network.js";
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

class FakeAccount {
  readonly codes = new Set(["ec1.good", "ec1.next"]);
  /** Each enrollment is a new installation with its own key and an empty list. */
  enrollments = 0;
  key = KEY;
  readonly used = new Set<string>();
  instance: string | null = null;
  /** The machine name each enroll carried (undefined when it sent none). */
  readonly enrollNames: Array<string | undefined> = [];
  names = new Map<string, { gen: number; state: "connected" | "revoked" }>();
  readonly elsewhere = new Set(["taken"]);
  readonly puts: string[][] = [];
  readonly leadLists: Array<string[] | undefined> = [];
  /** Each applied list's local seats, by participant name (undefined when it sent none). */
  readonly localSessionLists: Array<Record<string, string> | undefined> = [];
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

  readonly fetch: AccountFetch = async (url, init) => {
    this.calls++;
    this.inits.push({ redirect: init.redirect, signal: init.signal });
    if (this.down) throw new Error("connect ECONNREFUSED");
    if (this.redirectNext) { this.redirectNext = false; throw Object.assign(new TypeError("fetch failed"), { cause: new Error("unexpected redirect") }); }
    if (this.stallNext) { this.stallNext = false; await new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true })); }
    const path = new URL(url).pathname;
    const body = JSON.parse(init.body) as { code?: string; instance?: string; name?: string; participants?: string[]; leads?: string[]; localSessions?: Record<string, string> };
    const reply = (status: number, json: unknown) => ({ status, json: async () => json });
    if (path === "/api/connector/enroll" && init.method === "POST") {
      if (this.used.has(body.code!)) return reply(409, { error: "code_not_current" });
      if (!this.codes.has(body.code!)) return reply(400, { error: "code_not_current" });
      this.used.add(body.code!);
      this.enrollNames.push(body.name);
      this.instance = body.instance!;
      this.enrollments++;
      this.key = `${KEY}${this.enrollments}`;
      this.names = new Map();
      return reply(200, { installation: { id: `inst-${this.enrollments}`, name: "lab" }, key: this.key });
    }
    if (path === "/api/connector/identities" && init.method === "PUT") {
      if (init.headers.Authorization !== `Bearer ${this.key}` || body.instance !== this.instance) return reply(401, { error: "not_enrolled" });
      if (this.delayMs) await sleep(this.delayMs);
      const list = body.participants!;
      expect(list.every(name => typeof name === "string")).toBe(true);
      if (list.some((n) => this.elsewhere.has(n))) return reply(409, { error: "name_taken" });
      if (this.dropFails > 0) { this.dropFails--; return reply(409, { error: "drop_failed" }); }
      this.puts.push(list);
      this.leadLists.push(body.leads);
      this.localSessionLists.push(body.localSessions);
      // Every list Core sends names the local seat of each name on it, and of nothing else; an empty list sends no map.
      expect(Object.keys(body.localSessions ?? {}).sort()).toEqual([...list].sort());
      for (const [name, entry] of this.names) if (!list.includes(name)) entry.state = "revoked";
      const participants = list.map((name) => {
        const entry = this.names.get(name);
        if (entry?.state === "connected") return { name, state: "connected" };
        const gen = (entry?.gen ?? 0) + 1;
        this.names.set(name, { gen, state: "connected" });
        return { name, state: "connected", bearer: `bear-${name}-${gen}` };
      });
      if (this.downAfterPuts !== null && this.puts.length >= this.downAfterPuts) this.down = true;
      if (this.loseNext) { this.loseNext = false; throw new Error("socket hang up"); }
      return reply(200, { participants, mcp: this.mcp, rig: "acct" });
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
  app.route("/api/network", networkRoutes({ home, accountFetch: account.fetch, selfHostId: () => hostId, accountTimeoutMs: 1000 }));
});
afterEach(() => { failRemoval.suffix = null; failRename.suffixes = []; db.close(); rmSync(home, { recursive: true, force: true }); });

function seat(session: string, rigName = "lab"): string {
  const rig = rigs.listRigs().find((r) => r.name === rigName) ?? rigs.createRig(rigName);
  const node = rigs.addNode(rig.id, `n${++seq}`, { runtime: "claude-code" });
  db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES (?, ?, ?, 'running')").run(`s${seq}`, node.id, session);
  return node.id;
}
const post = async (path: string, body: unknown) => {
  const res = await app.request(`/api/network${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, data: await res.json() as Record<string, any> };
};
const enroll = () => post("/installations", { code: "ec1.good", site: "https://account.example" });
const connect = (session: string, name: string) => post("/bindings", { session, participantName: name });
const replace = () => post("/installations", { code: "ec1.next", site: "https://account.example", replace: true });
const status = async () => (await (await app.request("/api/network/bindings")).json()) as {
  bindings: Array<{ id: string; state: string; accountRemoval: string | null; accountRemovedAt: string | null }>; installations: Array<{ installationId: string }> };

describe("the machine name an enroll carries", () => {
  // The account shows an installation by the name it was enrolled with; the installation's key stays `instance`.
  async function enrollWith(opts: { hostname: string; configured?: string }): Promise<number> {
    const named = new Hono();
    named.use("*", async (c, next) => {
      c.set("rigRepo" as never, rigs as never);
      if (opts.configured !== undefined) c.set("settingsStore" as never, { resolveOne: () => ({ value: opts.configured, source: "file" }) } as never);
      await next();
    });
    named.route("/api/network", networkRoutes({ home, accountFetch: account.fetch, selfHostId: () => hostId, accountTimeoutMs: 1000, hostname: () => opts.hostname }));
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

it("connecting by name lists it with the account and binds to the account's MCP front with its bearer; a second seat keeps the first listed", async () => {
  seat("a@lab");
  seat("b@lab");
  const enrolled = await enroll();
  const alpha = await connect("a@lab", "alpha");
  expect(alpha).toMatchObject({ status: 201, data: { localSession: "a@lab", hubUrl: "https://account.example/mcp", hubSeat: "alpha@acct",
    installationId: enrolled.data.id, participantName: "alpha", state: "active" } });
  expect(readNetworkCredential(home, alpha.data.id)).toBe("bear-alpha-1");
  const beta = await connect("b@lab", "beta");
  expect(beta.status).toBe(201);
  expect(account.puts.at(-1)).toEqual(["alpha", "beta"]);
  expect(readNetworkCredential(home, beta.data.id)).toBe("bear-beta-1");
  expect(account.names.get("alpha")).toEqual({ gen: 1, state: "connected" });
});

it("a lost answer to the participant list is recovered on the next connect: the name is dropped and listed again for a fresh bearer", async () => {
  seat("a@lab");
  await enroll();
  account.loseNext = true;
  expect(await connect("a@lab", "alpha")).toMatchObject({ status: 503, data: { error: "account_unavailable" } });
  expect(account.names.get("alpha")).toEqual({ gen: 1, state: "connected" });
  const again = await connect("a@lab", "alpha");
  expect(again.status).toBe(201);
  expect(account.puts.slice(-2)).toEqual([[], ["alpha"]]);
  expect(readNetworkCredential(home, again.data.id)).toBe("bear-alpha-2");
});

it("one deadline covers all of a command's account calls: a connect that needs three lists runs out of time instead of waiting for each", async () => {
  seat("a@lab");
  await enroll();
  account.loseNext = true;
  await connect("a@lab", "alpha");
  // Each list now takes 600 ms against this daemon's 1 s deadline, and recovering the lost answer needs three.
  account.delayMs = 600;
  const late = await connect("a@lab", "alpha");
  expect(late).toMatchObject({ status: 503, data: { error: "account_unavailable" } });
  expect(late.data.message).toContain("this command's time with the account ran out");
  expect(account.puts.at(-1)).toEqual([]);
});

it("a name another connection holds is refused, and a seat that can't be connected sends nothing to the account", async () => {
  seat("a@lab");
  await enroll();
  expect(await connect("a@lab", "taken")).toMatchObject({ status: 409, data: { error: "name_taken" } });
  const calls = account.calls;
  expect(await connect("nobody@lab", "alpha")).toMatchObject({ status: 404, data: { error: "seat_not_found" } });
  expect(await connect("a@lab", "Not A Name")).toMatchObject({ status: 400, data: { error: "invalid_name" } });
  expect(account.calls).toBe(calls);
  const listed = await (await app.request("/api/network/bindings")).json() as { bindings: unknown[] };
  expect(listed.bindings).toHaveLength(0);
});

it("disconnect drops the name at the account; when the account can't be reached the binding still ends, and the retry it names drops it", async () => {
  seat("a@lab");
  seat("b@lab");
  await enroll();
  const alpha = await connect("a@lab", "alpha");
  await connect("b@lab", "beta");
  account.down = true;
  const failed = await post("/bindings/a@lab/disconnect", {});
  expect(failed).toMatchObject({ status: 502, data: { error: "account_update_unconfirmed" } });
  expect(failed.data.message).toContain("couldn't confirm that the account dropped alpha");
  expect(failed.data.message).toContain(`Run \`rig network disconnect ${alpha.data.id}\` again.`);
  expect(account.names.get("alpha")!.state).toBe("connected");
  // Status keeps saying it's unconfirmed until an answered list shows otherwise.
  const status = await (await app.request("/api/network/bindings")).json() as { bindings: Array<{ id: string; accountRemoval: string | null }> };
  expect(status.bindings.find((b) => b.id === alpha.data.id)!.accountRemoval).toBe("unconfirmed");
  account.down = false;
  const ended = await post(`/bindings/${alpha.data.id}/disconnect`, {});
  expect(ended).toMatchObject({ status: 200, data: { state: "disconnected", accountRemoval: "confirmed" } });
  expect(ended.data.accountRemovedAt).not.toBeNull();
  expect(account.puts.at(-1)).toEqual(["beta"]);
  expect(account.names.get("alpha")!.state).toBe("revoked");
  expect(account.names.get("beta")!.state).toBe("connected");
});

it("a bind that fails here after the account listed the name has the account drop it again", async () => {
  seat("a@lab");
  await enroll();
  // The account answers a plain-http front, which this binding has no --allow-http choice for.
  account.mcp = "http://account.example/mcp";
  expect(await connect("a@lab", "alpha")).toMatchObject({ status: 400, data: { error: "http_not_allowed" } });
  expect(account.puts).toEqual([["alpha"], []]);
  expect(account.names.get("alpha")!.state).toBe("revoked");
});

it("a participant list the account couldn't apply is retried once, and a second failure says to try again, not that the name is taken", async () => {
  seat("a@lab");
  seat("b@lab");
  await enroll();
  account.dropFails = 1;
  expect((await connect("a@lab", "alpha")).status).toBe(201);
  expect(account.names.get("alpha")).toEqual({ gen: 1, state: "connected" });
  account.dropFails = 2;
  expect(await connect("b@lab", "beta")).toMatchObject({ status: 503, data: { error: "account_busy" } });
  const listed = await (await app.request("/api/network/bindings")).json() as { bindings: Array<{ localSession: string }> };
  expect(listed.bindings.map((b) => b.localSession)).toEqual(["a@lab"]);
});

it("the installation key goes only to the enrolled site: a redirect isn't followed with it, and a stalled call ends", async () => {
  seat("a@lab");
  account.redirectNext = true;
  expect(await enroll()).toMatchObject({ status: 502, data: { error: "account_redirected" } });
  expect(account.inits.every((i) => i.redirect === "error" && i.signal instanceof AbortSignal)).toBe(true);
  expect(account.used.size).toBe(0);
  await enroll();
  account.stallNext = true;
  const stalled = await connect("a@lab", "alpha");
  expect(stalled).toMatchObject({ status: 503, data: { error: "account_unavailable" } });
  expect(account.inits.every((i) => i.redirect === "error")).toBe(true);
});

it("concurrent account writes keep every active name: two connects started together, and a disconnect racing a connect", async () => {
  seat("a@lab"); seat("b@lab"); seat("c@lab");
  await enroll();
  account.delayMs = 20;
  const [alpha, beta] = await Promise.all([connect("a@lab", "alpha"), connect("b@lab", "beta")]);
  expect([alpha.status, beta.status]).toEqual([201, 201]);
  expect(account.names.get("alpha")!.state).toBe("connected");
  expect(account.names.get("beta")!.state).toBe("connected");
  const [dropped, gamma] = await Promise.all([post(`/bindings/${alpha.data.id}/disconnect`, {}), connect("c@lab", "gamma")]);
  expect(dropped).toMatchObject({ status: 200, data: { accountRemoval: "confirmed" } });
  expect(gamma.status).toBe(201);
  expect(account.names.get("alpha")!.state).toBe("revoked");
  expect(account.names.get("beta")!.state).toBe("connected");
  expect(account.names.get("gamma")!.state).toBe("connected");
  expect(readNetworkCredential(home, gamma.data.id)).toBe(`bear-gamma-1`);
});

it("enroll --replace repairs an installation the account forgot: the old key works until the new code is accepted, and old bindings are ended and named", async () => {
  seat("a@lab"); seat("b@lab");
  const first = await enroll();
  const alpha = await connect("a@lab", "alpha");
  account.forget();
  const refused = await connect("b@lab", "beta");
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
    replaced: { endedBindings: [{ id: alpha.data.id, localSession: "a@lab", participantName: "alpha" }] } } });
  expect(readPrivateToken(keyFile, () => "missing")).toBe(account.key);
  const status = await (await app.request("/api/network/bindings")).json() as { bindings: Array<{ id: string; state: string; accountRemoval: string | null }> };
  expect(status.bindings.find((b) => b.id === alpha.data.id)).toMatchObject({ state: "disconnected", accountRemoval: "old-installation" });
  expect((await connect("b@lab", "beta")).status).toBe(201);
});

it("a lost installation key is repaired the same way, and a failed replace keeps the old enrollment working", async () => {
  seat("a@lab"); seat("b@lab");
  const first = await enroll();
  await connect("a@lab", "alpha");
  // A refused replace leaves the old key in use.
  expect(await post("/installations", { code: "ec1.spent", site: "https://account.example", replace: true })).toMatchObject({ status: 400 });
  expect((await connect("b@lab", "beta")).status).toBe(201);

  rmSync(join(networkInstallationKeyFile(home, first.data.id), ".."), { recursive: true });
  seat("c@lab");
  const missing = await connect("c@lab", "gamma");
  expect(missing).toMatchObject({ status: 404, data: { error: "credential_missing" } });
  expect(missing.data.message).toContain("--replace");
  expect((await post("/installations", { code: "ec1.next", site: "https://account.example", replace: true })).status).toBe(201);
  expect((await connect("c@lab", "gamma")).status).toBe(201);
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
  seat("a@lab");
  await enroll();
  hostId = null;
  const calls = account.calls;
  expect(await connect("a@lab", "alpha")).toMatchObject({ status: 503, data: { error: "instance_unknown" } });
  expect(account.calls).toBe(calls);
});

it("a failed bind whose drop at the account also fails says the account may still list the name", async () => {
  seat("a@lab");
  await enroll();
  account.mcp = "http://account.example/mcp";
  account.downAfterPuts = 1;
  const refused = await connect("a@lab", "alpha");
  expect(refused).toMatchObject({ status: 400, data: { error: "http_not_allowed" } });
  expect(refused.data.message).toContain("OpenRig couldn't confirm the account dropped alpha again");
  expect(account.names.get("alpha")!.state).toBe("connected");
});

it("an unconfirmed removal is confirmed by a later answered list that no longer has the name", async () => {
  seat("a@lab"); seat("b@lab");
  await enroll();
  const alpha = await connect("a@lab", "alpha");
  account.down = true;
  expect((await post(`/bindings/${alpha.data.id}/disconnect`, {})).data.error).toBe("account_update_unconfirmed");
  account.down = false;
  expect((await connect("b@lab", "beta")).status).toBe(201);
  const status = await (await app.request("/api/network/bindings")).json() as { bindings: Array<{ id: string; accountRemoval: string | null }> };
  expect(status.bindings.find((b) => b.id === alpha.data.id)!.accountRemoval).toBe("confirmed");
});

it("a name-only connect without an enrollment says how to enroll", async () => {
  seat("a@lab");
  const refused = await connect("a@lab", "alpha");
  expect(refused).toMatchObject({ status: 404, data: { error: "not_enrolled" } });
  expect(refused.data.message).toContain("rig network enroll <code> --site <site>");
  expect(account.calls).toBe(0);
});

it("an unconfirmed drop from before a replace stays with the old installation: the new installation's lists never confirm it", async () => {
  seat("a@lab"); seat("b@lab");
  await enroll();
  const alpha = await connect("a@lab", "alpha");
  account.down = true;
  expect(await post(`/bindings/${alpha.data.id}/disconnect`, {})).toMatchObject({ status: 502, data: { error: "account_update_unconfirmed" } });
  account.down = false;
  expect(await replace()).toMatchObject({ status: 201, data: { installationId: "inst-2", replaced: { endedBindings: [] } } });
  const alphaNow = async () => (await status()).bindings.find((b) => b.id === alpha.data.id);
  expect(await alphaNow()).toMatchObject({ accountRemoval: "old-installation", accountRemovedAt: null });

  // The new installation's list doesn't have alpha, which was never listed there.
  expect((await connect("b@lab", "beta")).status).toBe(201);
  expect(account.puts.at(-1)).toEqual(["beta"]);
  expect(await alphaNow()).toMatchObject({ accountRemoval: "old-installation", accountRemovedAt: null });
  // Disconnecting it again sends nothing this key could use and claims no drop.
  const puts = account.puts.length;
  expect(await post(`/bindings/${alpha.data.id}/disconnect`, {})).toMatchObject({ status: 200, data: { accountRemoval: "old-installation", accountRemovedAt: null } });
  expect(account.puts.length).toBe(puts);
});

it("a plain local failure to save the binding, with the account's drop failing too, still says the account may list the name", async () => {
  seat("a@lab");
  await enroll();
  db.exec("CREATE TRIGGER fail_bind BEFORE INSERT ON network_bindings BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END");
  account.downAfterPuts = 1;
  const failed = await connect("a@lab", "alpha");
  expect(failed).toMatchObject({ status: 500, data: { error: "binding_write_failed" } });
  expect(failed.data.message).toContain("disk I/O error");
  expect(failed.data.message).toContain("couldn't confirm the account dropped alpha again");
  expect(JSON.stringify(failed.data)).not.toContain("bear-alpha");
  expect(account.names.get("alpha")!.state).toBe("connected");
});

it("a replace whose wait for the installation's turn uses up its deadline sends no code and changes nothing", async () => {
  seat("a@lab");
  const first = await enroll();
  const keyFile = networkInstallationKeyFile(home, first.data.id);
  const oldKey = readPrivateToken(keyFile, () => "missing");
  // A list that overruns holds the installation's turn past the replace's 1 s deadline.
  account.delayMs = 1800;
  const slow = connect("a@lab", "alpha");
  await sleep(50);
  const late = await replace();
  expect(late).toMatchObject({ status: 503, data: { error: "account_unavailable" } });
  expect(late.data.message).toContain("The code wasn't sent");
  expect(account.used.has("ec1.next")).toBe(false);
  expect(readPrivateToken(keyFile, () => "missing")).toBe(oldKey);
  await slow;
});

it("a replace that fails here with only the key file missing leaves no key behind, as before it, and says what the account now has", async () => {
  seat("a@lab");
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
  expect(await connect("a@lab", "alpha")).toMatchObject({ status: 404, data: { error: "credential_missing" } });
});

it("a replace whose old binding can't be ended changes nothing here: the switch and the bindings' end commit together", async () => {
  seat("a@lab");
  const first = await enroll();
  const alpha = await connect("a@lab", "alpha");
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
  seat("a@lab");
  const first = await enroll();
  const alpha = await connect("a@lab", "alpha");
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
  seat("a@lab");
  const first = await enroll();
  const alpha = await connect("a@lab", "alpha");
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
  seat("a@lab");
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
  seat("a@lab");
  const first = await enroll();
  const alpha = await connect("a@lab", "alpha");
  failRemoval.suffix = "key.json.prev";
  const replaced = await replace();
  failRemoval.suffix = null;
  expect(replaced).toMatchObject({ status: 201, data: { installationId: "inst-2", replaced: { endedBindings: [{ id: alpha.data.id, participantName: "alpha" }] } } });
  // This account doesn't offer ending an installation, so the old one's names stay listed there: said first, with the remedy.
  expect(replaced.data.replaced.oldAccount).toBe("unconfirmed");
  expect(replaced.data.replaced.problems).toEqual([
    expect.stringMatching(/^The account couldn't confirm it ended the old installation \(this account doesn't offer ending an installation from here yet\): remove it on the account page/),
    expect.stringMatching(/backup at .*key\.json\.prev couldn't be removed \(EBUSY/),
  ]);
  expect(readPrivateToken(networkInstallationKeyFile(home, first.data.id), () => "missing")).toBe(account.key);
  expect((await status()).bindings.find((b) => b.id === alpha.data.id)).toMatchObject({ state: "disconnected", accountRemoval: "old-installation" });
});


it("exports only topology-declared lead names, keeps string participants, and drops disconnected declarations", async () => {
  const lead = seat("entry@lab"), worker = seat("worker@lab"), ordinary = seat("lead-looking-name@lab");
  const otherLead = seat("entry@other", "other"), otherWorker = seat("worker@other", "other");
  const lab = rigs.listRigs().find(rig => rig.name === "lab")!;
  const other = rigs.listRigs().find(rig => rig.name === "other")!;
  await enroll();
  await connect("lead-looking-name@lab", "named-lead");
  expect(account.leadLists.at(-1)).toBeUndefined();
  rigs.addEdge(lab.id, lead, worker, "delegates_to");
  const first = await connect("entry@lab", "alpha");
  expect(first.status).toBe(201);
  expect(account.leadLists.at(-1)).toEqual(["alpha"]);
  rigs.addEdge(other.id, otherLead, otherWorker, "delegates_to");
  const beta = await connect("entry@other", "beta");
  expect(account.leadLists.at(-1)).toEqual(["alpha", "beta"]);
  // Two delegation roots in lab mean no single representative in that rig; the other rig's declaration remains.
  rigs.addEdge(lab.id, ordinary, worker, "delegates_to");
  await connect("worker@lab", "worker");
  expect(account.leadLists.at(-1)).toEqual(["beta"]);
  await post(`/bindings/${beta.data.id}/disconnect`, {});
  expect(account.leadLists.at(-1)).toBeUndefined();
  expect(account.puts.at(-1)).not.toContain("beta");
});

it("exports a declared lead connected by its derived address rather than its physical session name", async () => {
  const lead = seat("staged-lead@lab"), worker = seat("worker@lab");
  const lab = rigs.listRigs().find(rig => rig.name === "lab")!;
  rigs.addEdge(lab.id, lead, worker, "delegates_to");
  db.prepare("INSERT INTO bindings (id, node_id, tmux_session, attachment_type) VALUES (?, ?, ?, 'tmux')")
    .run("lead-binding", lead, "staged-lead@lab");
  const node = db.prepare("SELECT logical_id FROM nodes WHERE id = ?").get(lead) as { logical_id: string };
  const address = `${node.logical_id.replaceAll(".", "-")}@lab`;
  await enroll();
  expect((await connect(address, "alpha")).status).toBe(201);
  expect(account.leadLists.at(-1)).toEqual(["alpha"]);
  // Later syncs read the existing binding, whose localSession still holds the typed derived address.
  expect((await connect("worker@lab", "worker")).status).toBe(201);
  expect(account.leadLists.at(-1)).toEqual(["alpha"]);
});

it("tells the account which local seat each listed name is, the one connecting included, through disconnect and reconnect", async () => {
  seat("dev-impl@lab"); seat("qa@lab"); seat("other@lab");
  await enroll();
  const alpha = await connect("dev-impl@lab", "alpha");
  expect(alpha.status).toBe(201);
  // The connecting seat is named in the very list that asks for its bearer, before its binding exists.
  expect(account.localSessionLists.at(-1)).toEqual({ alpha: "dev-impl@lab" });
  const beta = await connect("qa@lab", "beta");
  expect(beta.status).toBe(201);
  expect(account.localSessionLists.at(-1)).toEqual({ alpha: "dev-impl@lab", beta: "qa@lab" });
  await post(`/bindings/${alpha.data.id}/disconnect`, {});
  expect(account.localSessionLists.at(-1)).toEqual({ beta: "qa@lab" });
  // Another seat asking for the disconnected name is named as itself, so the account can tell it isn't alpha's seat.
  const again = await connect("other@lab", "alpha");
  expect(again.status).toBe(201);
  expect(account.localSessionLists.at(-1)).toEqual({ beta: "qa@lab", alpha: "other@lab" });
  await post(`/bindings/${beta.data.id}/disconnect`, {});
  await post(`/bindings/${again.data.id}/disconnect`, {});
  // An empty list sends no map, as before.
  expect(account.puts.at(-1)).toEqual([]);
  expect(account.localSessionLists.at(-1)).toBeUndefined();
});

it("names a seat by its one canonical name whichever spelling connects it, and a seat with no pod by the name it used", async () => {
  const rig = rigs.listRigs().find((r) => r.name === "lab") ?? rigs.createRig("lab");
  const node = rigs.addNode(rig.id, "dev.impl", { runtime: "claude-code" });
  db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES (?, ?, 'staged-x@lab', 'running')").run(`s${++seq}`, node.id);
  db.prepare("INSERT INTO bindings (id, node_id, tmux_session, attachment_type) VALUES (?, ?, 'staged-x@lab', 'tmux')").run("impl-binding", node.id);
  seat("flat@lab");
  await enroll();
  // Connected by its physical session name: the account hears its canonical name.
  const first = await connect("staged-x@lab", "alpha");
  expect(first.status).toBe(201);
  expect(account.localSessionLists.at(-1)).toEqual({ alpha: "dev-impl@lab" });
  await post(`/bindings/${first.data.id}/disconnect`, {});
  // Reconnected by its derived address: the same string, so the account sees the same seat.
  const again = await connect("dev-impl@lab", "alpha");
  expect(again.status).toBe(201);
  expect(account.localSessionLists.at(-1)).toEqual({ alpha: "dev-impl@lab" });
  // A seat with no pod (a flat legacy rig) keeps the name it connected with.
  expect((await connect("flat@lab", "beta")).status).toBe(201);
  expect(account.localSessionLists.at(-1)).toEqual({ alpha: "dev-impl@lab", beta: "flat@lab" });
});
