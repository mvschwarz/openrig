// One OpenRig enrolled in several networks at one account site, through the daemon's real network routes, against an
// account that keeps one installation per network and machine: a code is for one network; a second code for a network
// this machine already has is refused as already enrolled (and the code isn't spent); the participant list answers the
// network's rig (`n-<id>`) and MCP front (`<site>/n/<handle>/mcp`); and unenroll ends an installation and its names.
import { afterEach, beforeEach, expect, it } from "vitest";
import Database from "better-sqlite3";
import { Hono } from "hono";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { RigRepository } from "../src/domain/rig-repository.js";
import { NetworkBindingStore, networkCredentialFile } from "../src/domain/network/network-bindings.js";
import { answeredNetwork, networkInstallationKeyFile, type AccountFetch } from "../src/domain/network/network-installations.js";
import { networkRoutes } from "../src/routes/network.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const SITE = "https://account.example/";
const NETWORKS: Record<string, { handle: string; label: string }> = {
  netalpha: { handle: "hhalpha", label: "Alpha" },
  netbeta: { handle: "hhbeta", label: "Beta" },
  netgamma: { handle: "hhgamma", label: "Beta" }, // the same label as netbeta: labels aren't unique
};

interface Install { id: string; code: string; delivered: boolean; key: string; network: string; instance: string; ended: boolean; names: Map<string, "connected" | "revoked"> }

class FakeAccount {
  readonly codes = new Map([["a.1", "netalpha"], ["a.2", "netalpha"], ["b.1", "netbeta"], ["b.2", "netbeta"], ["g.1", "netgamma"]]);
  readonly used = new Set<string>();
  readonly installs = new Map<string, Install>();
  /** Whether answers carry the explicit `network` field (older accounts don't). */
  explicit = true;
  unenrollOffered = true;
  down = false;
  readonly calls: string[] = [];
  private seq = 0;

  live(network: string, instance: string): Install | undefined {
    return [...this.installs.values()].find((i) => i.network === network && i.instance === instance && !i.ended);
  }
  networkOf(id: string) { return { id, ...NETWORKS[id]! }; }

  readonly fetch: AccountFetch = async (url, init) => {
    const path = new URL(url).pathname;
    this.calls.push(`${init.method} ${path}`);
    if (this.down) throw new Error("connect ECONNREFUSED");
    const body = JSON.parse(init.body) as { code?: string; instance?: string; participants?: string[] };
    const reply = (status: number, json: unknown) => ({ status, json: async () => json });
    const bearer = init.headers.Authorization?.replace(/^Bearer /, "") ?? "";
    if (path === "/api/connector/enroll" && init.method === "POST") {
      const network = this.codes.get(body.code!);
      if (!network) return reply(409, { error: "code_not_current" });
      const live = this.live(network, body.instance!);
      if (live) {
        if (live.code !== body.code || live.delivered) return reply(409, { error: "already_enrolled", ...(this.explicit ? { network: this.networkOf(network) } : {}) });
        // Same-code retry before delivery rekeys the installation: only its newest key works.
        this.installs.delete(live.key);
        live.key = `key-retry-${++this.seq}-${"k".repeat(40)}`;
        this.installs.set(live.key, live);
        return reply(200, { installation: { id: live.id, name: "lab" }, key: live.key, ...(this.explicit ? { network: this.networkOf(network) } : {}) });
      }
      if (this.used.has(body.code!)) return reply(409, { error: "code_not_current" });
      this.used.add(body.code!);
      const n = ++this.seq;
      const install: Install = { id: `inst-${n}`, code: body.code!, delivered: false, key: `key-${n}-${"k".repeat(40)}`, network, instance: body.instance!, ended: false, names: new Map() };
      this.installs.set(install.key, install);
      return reply(200, { installation: { id: install.id, name: "lab" }, key: install.key, ...(this.explicit ? { network: this.networkOf(network) } : {}) });
    }
    const install = this.installs.get(bearer);
    if (path === "/api/connector/identities" && init.method === "PUT") {
      if (!install || install.ended || install.instance !== body.instance) return reply(401, { error: "not_enrolled" });
      install.delivered = true;
      const list = body.participants!;
      for (const [name] of install.names) if (!list.includes(name)) install.names.set(name, "revoked");
      const participants = list.map((name) => {
        const fresh = install.names.get(name) !== "connected";
        install.names.set(name, "connected");
        return { name, state: "connected", ...(fresh ? { bearer: `bear-${install.network}-${name}` } : {}) };
      });
      const handle = NETWORKS[install.network]!.handle;
      // As the account answers today: the rig is read from a participant's seat, so it's '' when the list is empty.
      return reply(200, { participants, mcp: `https://account.example/n/${handle}/mcp`, rig: list.length ? `n-${install.network}` : "",
        ...(this.explicit ? { network: this.networkOf(install.network) } : {}) });
    }
    if (path === "/api/connector/unenroll" && init.method === "POST") {
      if (!this.unenrollOffered) return reply(404, { error: "not_found" });
      if (!install) return reply(401, { error: "not_enrolled" });
      install.ended = true; // idempotent: an ended installation answers ok too
      for (const [name] of install.names) install.names.set(name, "revoked");
      return reply(200, { ok: true });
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
beforeEach(() => {
  db = cloneAllMigrationsTestDb();
  rigs = new RigRepository(db);
  home = mkdtempSync(join(tmpdir(), "openrig-network-several-"));
  account = new FakeAccount();
  app = new Hono();
  app.use("*", async (c, next) => { c.set("rigRepo" as never, rigs as never); await next(); });
  app.route("/api/network", networkRoutes({ home, accountFetch: account.fetch, selfHostId: () => "host-a", accountTimeoutMs: 1000, osDisplayName: async () => null }));
});
afterEach(() => { db.close(); rmSync(home, { recursive: true, force: true }); });

function seat(session: string): string {
  const rig = rigs.listRigs().find((r) => r.name === "lab") ?? rigs.createRig("lab");
  const node = rigs.addNode(rig.id, `n${++seq}`, { runtime: "claude-code" });
  db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES (?, ?, ?, 'running')").run(`s${seq}`, node.id, session);
  return node.id;
}
const post = async (path: string, body: unknown) => {
  const res = await app.request(`/api/network${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, data: await res.json() as Record<string, any> };
};
const enroll = (code: string, extra: Record<string, unknown> = {}) => post("/installations", { code, site: SITE, ...extra });
const connect = (session: string, name: string, network?: string) => post("/bindings", { session, participantName: name, ...(network ? { network } : {}) });
const unenroll = (ref: string) => post(`/installations/${encodeURIComponent(ref)}/unenroll`, {});
const status = async () => (await (await app.request("/api/network/bindings")).json()) as {
  bindings: Array<{ id: string; state: string; stateReason: string | null; hubUrl: string; accountRemoval: string | null; network: { enrollment: string; network: { id: string; handle: string | null; label: string | null } | null } | null }>;
  installations: Array<{ id: string; installationId: string; network: { id: string; handle: string | null; label: string | null } | null }> };

it("reads a network from an explicit field, or from the rig and MCP front of an older answer", () => {
  expect(answeredNetwork({ network: { id: "netx", handle: "hx", label: "X" }, rig: "n-other" })).toEqual({ id: "netx", handle: "hx", label: "X", explicit: true });
  expect(answeredNetwork({ rig: "n-netx", mcp: "https://a.example/n/hx/mcp" })).toEqual({ id: "netx", handle: "hx", label: null, explicit: false });
  expect(answeredNetwork({ rig: "acct", mcp: "https://a.example/mcp" })).toBeNull();
  expect(answeredNetwork(null)).toBeNull();
});

it("a second network enrolls beside the first; each keeps its own key, and status names both", async () => {
  const alpha = await enroll("a.1");
  expect(alpha).toMatchObject({ status: 201, data: { network: { id: "netalpha", handle: "hhalpha", label: "Alpha" } } });
  const beta = await enroll("b.1");
  expect(beta).toMatchObject({ status: 201, data: { network: { id: "netbeta", handle: "hhbeta", label: "Beta" } } });
  expect(beta.data.id).not.toBe(alpha.data.id);
  expect(existsSync(networkInstallationKeyFile(home, alpha.data.id))).toBe(true);
  expect(existsSync(networkInstallationKeyFile(home, beta.data.id))).toBe(true);
  expect((await status()).installations.map((i) => i.network?.label)).toEqual(["Alpha", "Beta"]);
});

it("a code for a network this OpenRig already has is refused, naming that enrollment and how to replace it; nothing is added", async () => {
  const alpha = await enroll("a.1");
  const again = await enroll("a.2");
  expect(again.status).toBe(409);
  expect(again.data.error).toBe("already_enrolled");
  expect(again.data.message).toContain(`already enrolled in Alpha (hhalpha) at ${SITE} (${alpha.data.id})`);
  expect(again.data.message).toContain("--replace --network hhalpha");
  expect((await status()).installations).toHaveLength(1);
  expect(account.used.has("a.2")).toBe(false);
});

it("an enrollment whose network isn't known yet learns it from its own list before a new code goes, and a failure there doesn't stop the enroll", async () => {
  account.explicit = false; // an account from before networks were named in its answers
  const legacy = await enroll("a.1");
  expect(legacy.data.network).toBeNull();
  seat("a@lab");
  // Its own first list already names it, from the rig and MCP front of the answer.
  expect((await connect("a@lab", "a")).status).toBe(201);
  expect((await status()).installations[0]!.network).toEqual({ id: "netalpha", handle: "hhalpha", label: null });

  // Forget it, as an enrollment from before this change would be: the next enroll re-sends its list first (its one name).
  db.prepare("UPDATE network_installations SET network_id = NULL, network_handle = NULL, network_label = NULL WHERE id = ?").run(legacy.data.id);
  account.calls.length = 0;
  const beta = await enroll("b.1");
  expect(beta.status).toBe(201);
  expect(account.calls).toEqual(["PUT /api/connector/identities", "POST /api/connector/enroll"]);
  const [first, second] = (await status()).installations;
  expect(first!.network).toEqual({ id: "netalpha", handle: "hhalpha", label: null });
  expect([...account.installs.values()].find((i) => i.network === "netalpha")!.names.get("a")).toBe("connected");
  // An older account's enroll answer doesn't name the network, and an enrollment with no names is never sent an empty
  // list to learn it (it would read back no rig anyway): it stays not yet known, and the next enroll still goes ahead.
  expect(second!.network).toBeNull();
  account.calls.length = 0;

  // An enrollment that can't be asked (its key is gone) stays not yet known too, and the new enroll still goes ahead.
  db.prepare("UPDATE network_installations SET network_id = NULL, network_handle = NULL WHERE id = ?").run(first!.id);
  rmSync(networkInstallationKeyFile(home, first!.id));
  const gamma = await enroll("g.1");
  expect(gamma.status).toBe(201);
  expect(account.calls).toEqual(["POST /api/connector/enroll"]);
  const after = (await status()).installations;
  expect(after.find((i) => i.id === first!.id)!.network).toBeNull();
  expect(after.find((i) => i.id === second!.id)!.network).toBeNull();
});

it("with several networks, connect takes the named one, the seat's earlier one, or lists the choices; a label two networks share isn't enough", async () => {
  await enroll("a.1");
  await enroll("b.1");
  seat("dev@lab");
  const unnamed = await connect("dev@lab", "dev");
  expect(unnamed).toMatchObject({ status: 409, data: { error: "network_selection_needed" } });
  expect(unnamed.data.message).toContain("Alpha (hhalpha): hhalpha; Beta (hhbeta): hhbeta");
  const named = await connect("dev@lab", "dev", "Beta");
  expect(named).toMatchObject({ status: 201, data: { hubUrl: "https://account.example/n/hhbeta/mcp" } });
  // Disconnected, the seat connects again through the network it used, with no selector.
  expect((await post(`/bindings/${named.data.id}/disconnect`, {})).status).toBe(200);
  const again = await connect("dev@lab", "dev2");
  expect(again).toMatchObject({ status: 201, data: { hubUrl: "https://account.example/n/hhbeta/mcp", network: { network: { handle: "hhbeta", label: "Beta" } } } });

  await enroll("g.1"); // a second "Beta"
  seat("other@lab");
  const label = await connect("other@lab", "other", "Beta");
  expect(label).toMatchObject({ status: 409, data: { error: "network_selection_needed" } });
  expect(await connect("other@lab", "other", "hhgamma")).toMatchObject({ status: 201, data: { hubUrl: "https://account.example/n/hhgamma/mcp" } });
  expect(await connect("other@lab", "x", "nope")).toMatchObject({ status: 404, data: { error: "network_not_found" } });
});

it("one enrollment keeps today's connect, with no selector", async () => {
  await enroll("a.1");
  seat("dev@lab");
  expect(await connect("dev@lab", "dev")).toMatchObject({ status: 201, data: { hubUrl: "https://account.example/n/hhalpha/mcp" } });
});

it("unenroll ends one network: its seats disconnect and its installation ends at the account; the other network keeps working", async () => {
  const alpha = await enroll("a.1");
  await enroll("b.1");
  seat("a@lab"); seat("b@lab");
  const ab = await connect("a@lab", "a", "hhalpha");
  const bb = await connect("b@lab", "b", "hhbeta");
  const out = await unenroll("hhalpha");
  expect(out).toMatchObject({ status: 200, data: { account: "confirmed", endedBindings: [{ id: ab.data.id, localSession: "a@lab", participantName: "a" }] } });
  expect(out.data.endedAt).toEqual(expect.any(String));
  expect(existsSync(dirname(networkInstallationKeyFile(home, alpha.data.id)))).toBe(false);
  const now = await status();
  expect(now.installations.map((i) => i.network?.handle)).toEqual(["hhbeta"]);
  expect(now.bindings.find((b) => b.id === ab.data.id)).toMatchObject({ state: "disconnected", accountRemoval: "confirmed" });
  expect(now.bindings.find((b) => b.id === bb.data.id)).toMatchObject({ state: "active", network: { network: { handle: "hhbeta" } } });
  const betaInstall = [...account.installs.values()].find((i) => i.network === "netbeta")!;
  expect(betaInstall.ended).toBe(false);
  expect(betaInstall.names.get("b")).toBe("connected");

  // Re-enroll the same network with a new code: nothing else moves.
  const back = await enroll("a.2");
  expect(back).toMatchObject({ status: 201, data: { network: { handle: "hhalpha" } } });
  expect((await status()).bindings.find((b) => b.id === bb.data.id)!.state).toBe("active");
});

it("an unenroll the account can't confirm still ends it here, says so, and names the account page", async () => {
  await enroll("a.1");
  seat("a@lab");
  const ab = await connect("a@lab", "a");
  account.down = true;
  const out = await unenroll("hhalpha");
  expect(out).toMatchObject({ status: 200, data: { account: "unconfirmed" } });
  expect(out.data.accountProblem).toContain("couldn't be reached");
  expect((await status()).bindings.find((b) => b.id === ab.data.id)).toMatchObject({ state: "disconnected", accountRemoval: "unconfirmed" });
  account.down = false;
  account.unenrollOffered = false;
  await enroll("b.1");
  const older = await unenroll("hhbeta");
  expect(older).toMatchObject({ status: 200, data: { account: "unconfirmed" } });
  expect(older.data.accountProblem).toContain("doesn't offer ending an installation");
});

it("with several networks, a bare --replace lists the choices, and a named one replaces only that network", async () => {
  await enroll("a.1");
  await enroll("b.1");
  seat("a@lab"); seat("b@lab");
  const ab = await connect("a@lab", "a", "hhalpha");
  const bb = await connect("b@lab", "b", "hhbeta");
  expect(await enroll("a.2", { replace: true })).toMatchObject({ status: 409, data: { error: "network_selection_needed" } });
  // The owner removed the Alpha installation on the account page, so a new Alpha code is accepted.
  [...account.installs.values()].find((i) => i.network === "netalpha")!.ended = true;
  const replaced = await enroll("a.2", { replace: "hhalpha" });
  expect(replaced).toMatchObject({ status: 201, data: { network: { handle: "hhalpha" }, replaced: { oldAccount: "confirmed", endedBindings: [{ id: ab.data.id }] } } });
  const now = await status();
  expect(now.bindings.find((b) => b.id === bb.data.id)!.state).toBe("active");
  expect(now.installations).toHaveLength(2);
});

it("the credential sweep removes an ended enrollment's leftover key folder and keeps the active ones", async () => {
  const alpha = await enroll("a.1");
  const beta = await enroll("b.1");
  await unenroll("hhalpha");
  const leftover = networkInstallationKeyFile(home, alpha.data.id);
  mkdirSync(dirname(leftover), { recursive: true });
  writeFileSync(leftover, "old");
  const swept = new NetworkBindingStore(db, home).sweepCredentials();
  expect(swept.removed).toContain(alpha.data.id);
  expect(existsSync(dirname(leftover))).toBe(false);
  expect(existsSync(networkInstallationKeyFile(home, beta.data.id))).toBe(true);
});

it("the migration keeps an enrollment from before it, allows two at a site, and keeps one active row per network", () => {
  const insert = db.prepare("INSERT INTO network_installations (id, site, installation_id, name, allow_http, created_at, network_id, ended_at) VALUES (?, ?, ?, NULL, 0, 't', ?, ?)");
  insert.run("neti-00000000000000000001", SITE, "i1", null, null);
  insert.run("neti-00000000000000000002", SITE, "i2", null, null);
  insert.run("neti-00000000000000000003", SITE, "i3", "netalpha", null);
  expect(() => insert.run("neti-00000000000000000004", SITE, "i4", "netalpha", null)).toThrow(/UNIQUE/);
  insert.run("neti-00000000000000000005", SITE, "i5", "netalpha", "2026-12-03T00:00:00Z");
  expect(db.prepare("SELECT count(*) AS n FROM network_installations").get()).toEqual({ n: 4 });
});

function rebuild(fetch: AccountFetch) {
  app = new Hono();
  app.use("*", async (c, next) => { c.set("rigRepo" as never, rigs as never); await next(); });
  app.route("/api/network", networkRoutes({ home, accountFetch: fetch, selfHostId: () => "host-a", accountTimeoutMs: 1000, osDisplayName: async () => null }));
}

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

it("a replacement queued behind unenroll sends no code into an ended enrollment", async () => {
  await enroll("a.1");
  await enroll("b.1");
  const started = gate(), finish = gate();
  const original = account.fetch;
  rebuild(async (url, init) => {
    if (new URL(url).pathname.endsWith("/unenroll")) { started.release(); await finish.promise; }
    return original(url, init);
  });
  const ending = unenroll("hhalpha");
  await started.promise;
  const replacing = enroll("a.2", { replace: "hhalpha" });
  await new Promise<void>((resolve) => setImmediate(resolve));
  finish.release();

  expect((await ending).status).toBe(200);
  expect(await replacing).toMatchObject({ status: 404, data: { error: "network_not_found" } });
  expect(account.used.has("a.2")).toBe(false);
  expect((await status()).installations.map((i) => i.network?.handle)).toEqual(["hhbeta"]);
  expect((await enroll("a.2")).status).toBe(201);
});

/** A disconnect sent while unenroll waits on the account, for a binding of the network being unenrolled. `accountUp` is
 *  whether the account answers the unenroll once it's let through. */
async function disconnectBehindUnenroll(accountUp: boolean) {
  await enroll("a.1");
  seat("a@lab");
  const made = await connect("a@lab", "a");
  expect(made.status).toBe(201);
  const started = gate(), finish = gate();
  const original = account.fetch;
  rebuild(async (url, init) => {
    if (new URL(url).pathname.endsWith("/unenroll")) {
      started.release(); await finish.promise;
      if (!accountUp) throw new Error("connect ECONNREFUSED");
    }
    return original(url, init);
  });
  const ending = unenroll("hhalpha");
  await started.promise;
  const sent = account.calls.length;
  const disconnecting = post(`/bindings/${made.data.id}/disconnect`, {});
  await new Promise<void>((resolve) => setImmediate(resolve));
  finish.release();
  const ended = await ending, disconnected = await disconnecting;
  // From the disconnect on, nothing but the unenroll itself reaches the account (an unreachable account records nothing).
  const after = account.calls.slice(sent).filter((call) => call !== "POST /api/connector/unenroll");
  return { ended, disconnected, after };
}

it("a disconnect queued behind unenroll answers with the account's confirmed end, not a false 502", async () => {
  const { ended, disconnected, after } = await disconnectBehindUnenroll(true);
  expect(ended).toMatchObject({ status: 200, data: { account: "confirmed" } });
  expect(disconnected).toMatchObject({ status: 200, data: { state: "disconnected", accountRemoval: "confirmed" } });
  expect(after).toEqual([]);
});

it("a disconnect queued behind an unconfirmed unenroll reports that, not 'run disconnect again'", async () => {
  const { ended, disconnected, after } = await disconnectBehindUnenroll(false);
  expect(ended).toMatchObject({ status: 200, data: { account: "unconfirmed" } });
  // The enrollment is ended, so another disconnect couldn't do more: the account page is the remedy, which status shows.
  expect(disconnected).toMatchObject({ status: 200, data: { state: "disconnected", accountRemoval: "unconfirmed" } });
  expect(after).toEqual([]);
});

it("same-code recovery retries serialize rekeys and retain the account's last accepted key", async () => {
  await enroll("a.1");
  seat("a@lab");
  const original = account.fetch, started = gate(), finish = gate();
  let calls = 0, inflight = 0, max = 0;
  rebuild(async (url, init) => {
    const answer = await original(url, init);
    if (new URL(url).pathname.endsWith("/enroll") && JSON.parse(init.body).code === "a.1" && answer.status === 200) {
      // The first account transaction committed before the second request reads its generation.
      // Hold only its response: these are not two transactions competing against the same generation.
      inflight++;
      max = Math.max(max, inflight);
      if (++calls === 1) { started.release(); await finish.promise; }
      inflight--;
    }
    return answer;
  });
  const one = enroll("a.1");
  await started.promise;
  const two = enroll("a.1");
  await new Promise<void>((resolve) => setImmediate(resolve));
  finish.release();

  expect((await one).status).toBe(201);
  expect((await two).status).toBe(201);
  expect((await connect("a@lab", "a")).status).toBe(201);
  expect(max).toBe(1);
});

it("an unknown enrollment's busy turn cannot stop another network's fresh code", async () => {
  await enroll("a.1");
  seat("a@lab");
  await connect("a@lab", "a");
  db.prepare("UPDATE network_installations SET network_id = NULL, network_handle = NULL, network_label = NULL").run();
  const original = account.fetch, entered = gate(), finish = gate();
  // Hold a legitimate participant operation ahead of the optional learning turn.
  rebuild(async (url, init) => {
    if (new URL(url).pathname.endsWith("/identities")) { entered.release(); await finish.promise; }
    return original(url, init);
  });
  seat("a2@lab");
  const busy = connect("a2@lab", "a2");
  await entered.promise;
  const second = enroll("b.1");
  // Observe the queue after the 333 ms learning budget; this fake deliberately holds a real participant turn.
  await new Promise((resolve) => setTimeout(resolve, 400));
  const sent = account.calls.filter((call) => call === "POST /api/connector/enroll").length;
  finish.release();
  await busy;

  expect((await second).status).toBe(201);
  expect(sent).toBe(2);
});

it("a retry code for Beta cannot replace Alpha or strand Beta's current key", async () => {
  const a = await enroll("a.1"), b = await enroll("b.1");
  seat("a@lab");
  seat("b@lab");
  seat("b2@lab");
  const ab = await connect("a@lab", "a", "hhalpha");
  // Beta has not delivered an identities list, so its same-code retry may rekey.
  const answer = await enroll("b.1", { replace: "hhalpha" });

  expect(answer.status).toBe(409);
  const now = await status();
  expect(now.installations.find((i) => i.id === a.data.id)?.installationId).toBe(a.data.installationId);
  expect(now.bindings.find((i) => i.id === ab.data.id)?.state).toBe("active");
  expect(now.installations.find((i) => i.id === b.data.id)?.installationId).toBe(b.data.installationId);
  expect((await connect("b2@lab", "b2", "hhbeta")).status).toBe(201);
});

it("a held enrollment response for Alpha does not serialize Beta's different code", async () => {
  const original = account.fetch, accepted = gate(), finish = gate();
  rebuild(async (url, init) => {
    const answer = await original(url, init);
    if (new URL(url).pathname.endsWith("/enroll") && JSON.parse(init.body).code === "a.1") { accepted.release(); await finish.promise; }
    return answer;
  });
  const alpha = enroll("a.1");
  await accepted.promise;
  let betaFinished = false;
  const beta = enroll("b.1").then((answer) => { betaFinished = true; return answer; });
  await new Promise<void>((resolve) => setImmediate(resolve));
  const before = betaFinished;
  finish.release();

  expect((await alpha).status).toBe(201);
  expect((await beta).status).toBe(201);
  expect(before).toBe(true);
  expect((await status()).installations).toHaveLength(2);
});

it("a delivered same-code retry is refused without disturbing that network", async () => {
  await enroll("a.1");
  seat("a@lab");
  seat("a2@lab");
  await connect("a@lab", "a");

  expect(await enroll("a.1")).toMatchObject({ status: 409, data: { error: "already_enrolled" } });
  expect((await connect("a2@lab", "a2")).status).toBe(201);
});

/** Two account sites whose networks read alike: the same handle and label (each site mints its own handles, so nothing
 *  stops that), and in one case the same network id too. Each site keeps one installation per network and machine. The ids
 *  are read at each answer, so a test can set site B's to text it learns later (an enrollment id here, say). */
function twoSites(networkIds: [string, string]) {
  const sites = ["https://a.example/", "https://b.example/"];
  const installs = new Map<string, { site: string; names: string[]; ended: boolean }>();
  let n = 0;
  const fetch: AccountFetch = async (url, init) => {
    const { origin, pathname } = new URL(url);
    const at = sites.indexOf(`${origin}/`);
    const body = JSON.parse(init.body) as { code?: string; participants?: string[] };
    const reply = (status: number, json: unknown) => ({ status, json: async () => json });
    const network = { id: networkIds[at]!, handle: "same-handle", label: "Journey" };
    if (pathname === "/api/connector/enroll") {
      if (body.code !== `code-${at}`) return reply(409, { error: "code_not_current" });
      const key = `key-${++n}-${"k".repeat(40)}`;
      installs.set(key, { site: sites[at]!, names: [], ended: false });
      return reply(200, { installation: { id: `inst-${n}`, name: "lab" }, key, network });
    }
    const install = installs.get(init.headers.Authorization?.replace(/^Bearer /, "") ?? "");
    if (!install || install.site !== sites[at] || install.ended) return reply(401, { error: "not_enrolled" });
    if (pathname === "/api/connector/identities") {
      const before = install.names;
      install.names = body.participants!;
      return reply(200, { participants: install.names.map((name) => ({ name, state: "connected", ...(before.includes(name) ? {} : { bearer: `bear-${at}-${name}` }) })),
        mcp: `${origin}/n/same-handle/mcp`, rig: `n-${network.id}`, network });
    }
    if (pathname === "/api/connector/unenroll") { install.ended = true; return reply(200, { ok: true }); }
    return reply(404, { error: "not_found" });
  };
  return { fetch, installs };
}

it.each([
  ["distinct network ids", (): [string, string] => ["net-a", "net-b"], false],
  ["the same network id too", (): [string, string] => ["net-x", "net-x"], false],
  // Another site's network id is any text: here it's the first enrollment's own id here, so that id names two rows unless an
  // id here is taken first.
  ["site B's network id is site A's enrollment id here", (): [string, string] => ["net-a", "set after A enrolls"], true],
] as const)("two sites whose networks share a handle and label (%s): each printed choice is usable and reaches only its own enrollment", async (_, ids, bIsA) => {
  const networkIds = ids();
  const sites = twoSites(networkIds);
  rebuild(sites.fetch);
  const a = await post("/installations", { code: "code-0", site: "https://a.example" });
  if (bIsA) networkIds[1] = a.data.id;
  const b = await post("/installations", { code: "code-1", site: "https://b.example" });
  expect([a.status, b.status]).toEqual([201, 201]);
  // Put B first in storage regardless of randomly minted ids or enrollment timing. The displayed choices stay A, B.
  db.prepare("UPDATE network_installations SET created_at = ? WHERE id = ?").run("2026-01-02T00:00:00.000Z", a.data.id);
  db.prepare("UPDATE network_installations SET created_at = ? WHERE id = ?").run("2026-01-01T00:00:00.000Z", b.data.id);
  if (bIsA) expect(b.data.network.id).toBe(a.data.id);
  seat("dev@lab");
  const unnamed = await connect("dev@lab", "dev");
  expect(unnamed).toMatchObject({ status: 409, data: { error: "network_selection_needed" } });
  // The two read alike, so each names its site, and each choice is its enrollment id: the shared handle names both.
  const listed = `Journey (same-handle) at https://a.example/: ${a.data.id}; Journey (same-handle) at https://b.example/: ${b.data.id}.`;
  expect(unnamed.data.message).toContain(listed);
  // Asking by the shared handle lists the same usable choices, so the remedy doesn't loop.
  const byHandle = await connect("dev@lab", "dev", "same-handle");
  expect(byHandle).toMatchObject({ status: 409, data: { error: "network_selection_needed" } });
  expect(byHandle.data.message).toContain(listed);
  // Each printed choice connects through its own enrollment and site only.
  for (const [i, chosen, origin] of [[1, a, "https://a.example"], [2, b, "https://b.example"]] as const) {
    seat(`s${i}@lab`);
    expect(await connect(`s${i}@lab`, `s${i}`, chosen.data.id)).toMatchObject({ status: 201,
      data: { hubUrl: `${origin}/n/same-handle/mcp`, network: { enrollment: chosen.data.id } } });
  }
  expect([...sites.installs.values()].map((i) => [i.site, i.names])).toEqual([["https://a.example/", ["s1"]], ["https://b.example/", ["s2"]]]);
  // Unenroll by a printed choice ends only that enrollment.
  expect(await unenroll(a.data.id)).toMatchObject({ status: 200 });
  expect((await status()).installations.map((i) => i.id)).toEqual([b.data.id]);
  expect([...sites.installs.values()].map((i) => i.ended)).toEqual([true, false]);
});

it("a bare replacement with its own undelivered retry code keeps the renewed installation live", async () => {
  const a = await enroll("a.1");
  const again = await enroll("a.1", { replace: true });

  expect(again.status).toBe(201);
  expect(again.data.installationId).toBe(a.data.installationId);
  expect(again.data.replaced).toBeUndefined();
  expect(account.live("netalpha", "host-a")?.ended).toBe(false);
  seat("a@lab");
  expect((await connect("a@lab", "a")).status).toBe(201);
});

it("an unenroll whose binding credential can't be removed after the account confirms still ends the enrollment, and the sweep removes it later", async () => {
  await enroll("a.1");
  seat("a@lab");
  const ab = await connect("a@lab", "a");
  // A name the credential cleanup must remove but can't (a directory, so removing it as a file fails, for root too).
  const stuck = join(dirname(networkCredentialFile(home, ab.data.id)), "credential-99.json");
  mkdirSync(stuck, { recursive: true });
  const out = await unenroll("hhalpha");
  expect(out).toMatchObject({ status: 200, data: { account: "confirmed", endedAt: expect.any(String) } });
  expect(out.data.problems.join(" ")).toContain(ab.data.id);
  expect((await status()).installations).toEqual([]);
  expect((await status()).bindings.find((b) => b.id === ab.data.id)).toMatchObject({ state: "disconnected", accountRemoval: "confirmed" });
  rmSync(stuck, { recursive: true });
  expect(new NetworkBindingStore(db, home).sweepCredentials().removed).toContain(ab.data.id);
  expect(existsSync(dirname(networkCredentialFile(home, ab.data.id)))).toBe(false);
});

it("a name-only connect goes back through the seat's latest connection, whatever later cleanup or contact touched", async () => {
  await enroll("a.1");
  await enroll("b.1");
  seat("dev@lab");
  const viaAlpha = await connect("dev@lab", "dev", "hhalpha");
  expect((await post(`/bindings/${viaAlpha.data.id}/disconnect`, {})).status).toBe(200);
  const viaBeta = await connect("dev@lab", "dev2", "hhbeta");
  expect((await post(`/bindings/${viaBeta.data.id}/disconnect`, {})).status).toBe(200);
  // The older binding is touched later, as a late account confirmation or a contact record does.
  db.prepare("UPDATE network_bindings SET updated_at = ? WHERE id = ?").run("2999-01-01T00:00:00.000Z", viaAlpha.data.id);
  expect(await connect("dev@lab", "dev3")).toMatchObject({ status: 201, data: { hubUrl: "https://account.example/n/hhbeta/mcp" } });
});

it("a replacement whose earlier key can't be read still completes: the account's end is unconfirmed and the rest of the cleanup runs", async () => {
  const alpha = await enroll("a.1");
  seat("a@lab");
  const ab = await connect("a@lab", "a");
  // Readable by others, so the key reader refuses it once the replacement has moved it aside.
  chmodSync(networkInstallationKeyFile(home, alpha.data.id), 0o644);
  [...account.installs.values()].find((i) => i.network === "netalpha")!.ended = true;
  const replaced = await enroll("a.2", { replace: "hhalpha" });
  expect(replaced).toMatchObject({ status: 201, data: { network: { handle: "hhalpha" },
    replaced: { oldAccount: "unconfirmed", endedBindings: [{ id: ab.data.id }] } } });
  expect(replaced.data.replaced.problems.join(" ")).toContain("couldn't confirm it ended the old installation");
  expect(existsSync(`${networkInstallationKeyFile(home, alpha.data.id)}.prev`)).toBe(false);
  expect((await status()).bindings.find((b) => b.id === ab.data.id)!.state).toBe("disconnected");
  seat("a2@lab");
  expect((await connect("a2@lab", "a2")).status).toBe(201);
});

it("a connect queued behind an unenroll sends nothing with the ended enrollment and is answered as a connect made after it", async () => {
  await enroll("a.1");
  await enroll("b.1");
  seat("x@lab"); seat("y@lab");
  // x connected through Alpha before, so its name-only connect waits on Alpha's turn.
  const earlier = await connect("x@lab", "x", "hhalpha");
  expect((await post(`/bindings/${earlier.data.id}/disconnect`, {})).status).toBe(200);
  const started = gate(), finish = gate();
  const original = account.fetch;
  rebuild(async (url, init) => {
    if (new URL(url).pathname.endsWith("/unenroll")) { started.release(); await finish.promise; }
    return original(url, init);
  });
  const ending = unenroll("hhalpha");
  await started.promise;
  const nameOnly = connect("x@lab", "x2");
  const named = connect("y@lab", "y", "hhalpha");
  await new Promise<void>((resolve) => setImmediate(resolve));
  finish.release();

  expect((await ending).status).toBe(200);
  // With Alpha gone, x has no earlier connection left and Beta is the one enrollment: it connects there.
  expect(await nameOnly).toMatchObject({ status: 201, data: { hubUrl: "https://account.example/n/hhbeta/mcp" } });
  // Naming Alpha is answered as it would be after the unenroll: no enrollment by that name, and the others listed.
  const refused = await named;
  expect(refused).toMatchObject({ status: 404, data: { error: "network_not_found" } });
  expect(refused.data.message).toContain("Beta (hhbeta): hhbeta");
  const alphaInstall = [...account.installs.values()].find((i) => i.network === "netalpha")!;
  expect([...alphaInstall.names.keys()].filter((n) => n !== "x")).toEqual([]);
});

it("an unenroll stopped before it ends the enrollment keeps the installation key, so running it again completes it", async () => {
  const alpha = await enroll("a.1");
  // The stop: the write that ends the enrollment fails.
  db.exec("CREATE TEMP TRIGGER stop_unenroll BEFORE UPDATE OF ended_at ON network_installations BEGIN SELECT RAISE(ABORT, 'stopped here'); END");
  // The stop isn't one of the store's own errors, so its answer is the server's plain 500: only its status is read.
  const stopped = await app.request("/api/network/installations/hhalpha/unenroll", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  expect(stopped.status).toBe(500);
  expect(existsSync(networkInstallationKeyFile(home, alpha.data.id))).toBe(true);
  expect((await status()).installations.map((i) => i.id)).toEqual([alpha.data.id]);
  db.exec("DROP TRIGGER stop_unenroll");
  expect(await unenroll("hhalpha")).toMatchObject({ status: 200, data: { account: "confirmed", endedAt: expect.any(String) } });
  expect(existsSync(dirname(networkInstallationKeyFile(home, alpha.data.id)))).toBe(false);
});

it("a connect that chooses again after its enrollment ended keeps its first deadline: once that's spent, nothing more is sent", async () => {
  await enroll("a.1");
  await enroll("b.1");
  seat("x@lab");
  const earlier = await connect("x@lab", "x", "hhalpha");
  expect((await post(`/bindings/${earlier.data.id}/disconnect`, {})).status).toBe(200);
  account.calls.length = 0;
  const started = gate(), finish = gate();
  const original = account.fetch;
  rebuild(async (url, init) => {
    if (new URL(url).pathname.endsWith("/unenroll")) { started.release(); await finish.promise; }
    return original(url, init);
  });
  const ending = unenroll("hhalpha");
  await started.promise;
  // x's name-only connect waits on Alpha's turn, and its time with the account (1 s in these tests) runs while it waits.
  const waiting = connect("x@lab", "x2");
  await new Promise((resolve) => setTimeout(resolve, 1_200));
  finish.release();

  expect((await ending).status).toBe(200);
  // Alpha ended, so it chooses Beta, but its one deadline is spent: nothing goes to Beta.
  const answer = await waiting;
  expect(answer).toMatchObject({ status: 503, data: { error: "account_unavailable" } });
  expect(answer.data.message).toContain("ran out");
  expect(account.calls.filter((call) => call === "PUT /api/connector/identities")).toEqual([]);
  expect([...account.installs.values()].find((i) => i.network === "netbeta")!.names.size).toBe(0);
});

it("two connections made in the same millisecond: a name-only connect goes back through the later one", async () => {
  await enroll("a.1");
  await enroll("b.1");
  seat("dev@lab");
  const viaAlpha = await connect("dev@lab", "dev", "hhalpha");
  expect((await post(`/bindings/${viaAlpha.data.id}/disconnect`, {})).status).toBe(200);
  const viaBeta = await connect("dev@lab", "dev2", "hhbeta");
  expect((await post(`/bindings/${viaBeta.data.id}/disconnect`, {})).status).toBe(200);
  // The same creation time, and ids that sort the other way round: only the order they were made in says Beta is later.
  const remake = (from: string, to: string) => {
    db.prepare("UPDATE network_bindings SET id = ?, created_at = ? WHERE id = ?").run(to, "2026-12-04T09:00:00.000Z", from);
    db.prepare("UPDATE network_binding_removals SET binding_id = ? WHERE binding_id = ?").run(to, from);
  };
  remake(viaAlpha.data.id, `netb-${"f".repeat(20)}`);
  remake(viaBeta.data.id, `netb-${"0".repeat(20)}`);
  expect(await connect("dev@lab", "dev3")).toMatchObject({ status: 201, data: { hubUrl: "https://account.example/n/hhbeta/mcp" } });
});

it("a replacement whose earlier key is missing still completes: nothing is sent without it, and the account's end is unconfirmed", async () => {
  const alpha = await enroll("a.1");
  seat("a@lab");
  const ab = await connect("a@lab", "a");
  rmSync(networkInstallationKeyFile(home, alpha.data.id));
  [...account.installs.values()].find((i) => i.network === "netalpha")!.ended = true;
  account.calls.length = 0;
  const replaced = await enroll("a.2", { replace: "hhalpha" });
  expect(replaced).toMatchObject({ status: 201, data: { network: { handle: "hhalpha" },
    replaced: { oldAccount: "unconfirmed", endedBindings: [{ id: ab.data.id }] } } });
  expect(replaced.data.replaced.problems.join(" ")).toContain("remove it on the account page");
  expect(account.calls).not.toContain("POST /api/connector/unenroll");
  seat("a2@lab");
  expect((await connect("a2@lab", "a2")).status).toBe(201);
});

it("two unenrolls of the same network: the second answers with the first's confirmed outcome and records nothing over it", async () => {
  const alpha = await enroll("a.1");
  await enroll("b.1");
  const started = gate(), finish = gate();
  const original = account.fetch;
  let held = false;
  rebuild(async (url, init) => {
    if (new URL(url).pathname.endsWith("/unenroll") && !held) { held = true; started.release(); await finish.promise; }
    return original(url, init);
  });
  const first = unenroll("hhalpha");
  await started.promise;
  const second = unenroll("hhalpha");
  await new Promise<void>((resolve) => setImmediate(resolve));
  finish.release();

  expect(await first).toMatchObject({ status: 200, data: { account: "confirmed" } });
  expect(await second).toMatchObject({ status: 200, data: { account: "confirmed", endedBindings: [] } });
  expect(db.prepare("SELECT account_unenroll FROM network_installations WHERE id = ?").get(alpha.data.id)).toEqual({ account_unenroll: "confirmed" });
  expect(account.calls.filter((call) => call === "POST /api/connector/unenroll")).toHaveLength(1);
});
