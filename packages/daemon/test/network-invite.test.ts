// `rig network invite`'s daemon half: an invitation to an enrolled network for this computer's person, made at the account with this
// installation's key (POST /api/connector/invite) and answered as a link to give them. The daemon's real route against a fake account that
// answers as the account's connector route does: the key only to the enrolled site; an id retries to the same link; the account's refusals
// come back in its own words; nothing is ever mailed from here.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { Hono } from "hono";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RigRepository } from "../src/domain/rig-repository.js";
import type { AccountFetch } from "../src/domain/network/network-installations.js";
import { networkRoutes } from "../src/routes/network.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const KEY = `oik1_cust_inst-1_${"k".repeat(43)}`;
const BEARER = "test-operator-bearer";

class FakeAccount {
  readonly invites: Array<{ url: URL; auth: string | undefined; body: Record<string, unknown> }> = [];
  mode: "ok" | "used" | "full" | "no_inviter" | "older" | "down" | "escapes" | "only_escapes"
    | "echo_plain" | "echo_encoded" | "echo_long" | "echo_conflict" | "down_echo" | "down_echo_long"
    | "link_escapes" | "link_c1" | "link_bidi" | "link_rlm" | "link_isolate" | "link_intl" | "link_bad_port" | "link_bad_host" | "echo_huge" | "field_escapes" = "ok";
  readonly fetch: AccountFetch = async (url, init) => {
    const u = new URL(url);
    const reply = (status: number, json: unknown) => ({ status, json: async () => json });
    if (u.pathname === "/api/connector/enroll" && init.method === "POST") {
      return reply(200, { installation: { id: "inst-1", name: "lab" }, key: KEY, network: { id: "net-one", handle: "team", label: "The team" } });
    }
    if (u.pathname === "/api/connector/invite" && init.method === "POST") {
      const body = JSON.parse(init.body ?? "{}");
      this.invites.push({ url: u, auth: init.headers.Authorization, body });
      if (this.mode === "down") throw new Error("connect ECONNREFUSED");
      // Diagnostic answers that echo what they were sent, Authorization header included.
      const sent = init.headers.Authorization ?? "";
      if (this.mode === "down_echo") throw new Error(`socket closed while sending Authorization: ${sent}`);
      if (this.mode === "down_echo_long") throw new Error(`socket closed ${"z".repeat(160)} ${sent}`);
      if (this.mode === "echo_plain") return reply(401, { error: "bad_key", message: `Key not accepted. You sent Authorization: ${sent}. Enroll again.` });
      if (this.mode === "echo_encoded") return reply(403, { error: "bad_key", message: `Key not accepted for ${sent.replace(/_/g, "%5f").replace("Bearer ", "Bearer%20")} here.` });
      if (this.mode === "echo_conflict") return reply(409, { error: "refused", message: `Refused (${sent}).` });
      if (this.mode === "echo_huge") return reply(409, { error: "refused", message: `${"q".repeat(400_000)} ${sent}` });
      if (this.mode === "echo_long") return reply(502, { message: `Upstream failed: ${"y".repeat(270)} ${sent} end` });
      if (this.mode === "older") return { status: 404, json: async () => { throw new SyntaxError("Unexpected token <"); } };
      if (this.mode === "escapes") return reply(409, { error: "refused", message: "\u001b[2J\u001b[HReplacement output\u0007" });
      if (this.mode === "only_escapes") return reply(409, { error: "refused", message: "\u001b[2J\u001b[H" });
      if (this.mode === "full") return reply(409, { error: "too_many_pending", message: "This network already has 25 invitations waiting." });
      if (this.mode === "no_inviter") return reply(403, { error: "no_inviter", message: "The person who connected this computer isn't in the network any more." });
      if (this.mode === "used") return reply(200, { state: "joined", member: "mem1", network: { id: "net-one", name: "The team" }, message: "They already joined." });
      const invited = { state: "invited", member: "mem1", expiresAt: "2027-01-03T18:00:00.000Z", network: { id: "net-one", name: "The team" }, agent: body.agent ?? "", already: false };
      if (this.mode === "link_escapes") return reply(200, { ...invited, link: "https://account.example/join#t=mi2.tok\u001b[2J\u001b[H" });
      if (this.mode === "link_c1") return reply(200, { ...invited, link: "https://account.example/join#t=mi2.tok\u009b2J" });
      if (this.mode === "link_bidi") return reply(200, { ...invited, link: "https://account.example/join#t=mi2.\u202etok" });
      if (this.mode === "link_rlm") return reply(200, { ...invited, link: "https://account.example/join#t=mi2.\u200ftok" });
      if (this.mode === "link_isolate") return reply(200, { ...invited, link: "https://account.example/join#t=mi2.\u2066tok\u2069" });
      if (this.mode === "link_bad_port") return reply(200, { ...invited, link: "https://account.example:99999/join#t=mi2.tok" });
      if (this.mode === "link_bad_host") return reply(200, { ...invited, link: "https://[::1/join#t=mi2.tok" });
      if (this.mode === "link_intl") return reply(200, { ...invited, link: "https://account.example/\u00e9quipe/join#t=mi2.\u00fc-tok" });
      if (this.mode === "field_escapes") {
        return reply(200, { ...invited, link: `https://account.example/join#t=mi2.${body.op_id}.sig`, agent: "chatgpt\u001b[2J", expiresAt: "soon\u001b[H\u0007" });
      }
      const again = this.invites.filter((x) => x.body.op_id === body.op_id).length > 1;
      return reply(200, { state: "invited", link: `https://account.example/join#t=mi2.${body.op_id}.sig`, member: "mem1", expiresAt: "2027-01-03T18:00:00.000Z",
        network: { id: "net-one", name: "The team" }, agent: body.agent ?? "", already: again });
    }
    return reply(404, { error: "not_found" });
  };
}

let db: Database.Database;
let home: string;
let account: FakeAccount;
let app: Hono;
beforeEach(() => {
  db = cloneAllMigrationsTestDb();
  const rigs = new RigRepository(db);
  home = mkdtempSync(join(tmpdir(), "openrig-network-invite-"));
  account = new FakeAccount();
  app = new Hono();
  app.use("*", async (c, next) => { c.set("rigRepo" as never, rigs as never); await next(); });
  app.route("/api/network", networkRoutes({ bearerToken: BEARER, home, accountFetch: account.fetch, selfHostId: () => "host-a", accountTimeoutMs: 1000, osDisplayName: async () => null }));
});
afterEach(() => { db.close(); rmSync(home, { recursive: true, force: true }); });

const auth = { Authorization: `Bearer ${BEARER}`, "Content-Type": "application/json" };
const enroll = async () => {
  const res = await app.request("/api/network/installations", { method: "POST", headers: auth, body: JSON.stringify({ code: "ec1.good", site: "https://account.example" }) });
  expect(res.status).toBe(201);
  return await res.json() as { id: string };
};
const invite = async (body: Record<string, unknown>, headers: Record<string, string> = auth) => {
  const res = await app.request("/api/network/invite", { method: "POST", headers, body: JSON.stringify(body) });
  return { status: res.status, data: await res.json() as Record<string, any> };
};

describe("an invitation from this computer, through the enrolled account", () => {
  it("makes it with the installation key, names the person and their agent, and answers the link", async () => {
    const enrolled = await enroll();
    const r = await invite({ name: "Dana", opId: "dana-1", agent: "chatgpt" });
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ enrollment: enrolled.id, network: { id: "net-one", handle: "team" }, state: "invited", agent: "chatgpt", already: false,
      link: "https://account.example/join#t=mi2.dana-1.sig", expiresAt: "2027-01-03T18:00:00.000Z" });
    expect(account.invites).toHaveLength(1);
    expect(account.invites[0]!.auth).toBe(`Bearer ${KEY}`);
    expect(account.invites[0]!.url.origin).toBe("https://account.example");
    expect(account.invites[0]!.body).toMatchObject({ name: "Dana", op_id: "dana-1", agent: "chatgpt" });
    expect(typeof account.invites[0]!.body.instance).toBe("string");
    expect(JSON.stringify(r.data)).not.toContain(KEY);
    const again = await invite({ name: "Dana", opId: "dana-1", agent: "chatgpt" });
    expect(again.data).toMatchObject({ state: "invited", already: true });
  });

  it("an id used before says what became of it, with no link", async () => {
    await enroll();
    account.mode = "used";
    const r = await invite({ name: "Dana", opId: "dana-1" });
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ state: "joined", link: null, message: "They already joined." });
  });

  it("refuses before the account: no enrollment, no name, a bad id, an agent it can't name, no operator bearer", async () => {
    expect((await invite({ name: "Dana", opId: "d1" })).data.error).toBe("not_enrolled");
    await enroll();
    expect((await invite({ name: "  ", opId: "d1" })).data.error).toBe("invalid_name");
    expect((await invite({ name: "Dana", opId: "has space" })).data.error).toBe("invalid_op_id");
    expect((await invite({ name: "Dana", opId: "d1", agent: "slack" })).data.error).toBe("invalid_agent");
    expect((await invite({ name: "Dana", opId: "d1" }, { "Content-Type": "application/json" })).status).toBe(401);
    expect(account.invites).toHaveLength(0);
  });

  it("the account's words lose any terminal sequences before they're shown; words that were only sequences give the plain refusal", async () => {
    await enroll();
    account.mode = "escapes";
    expect((await invite({ name: "Dana", opId: "d1" })).data).toMatchObject({ error: "refused", message: "Replacement output" });
    account.mode = "only_escapes";
    expect((await invite({ name: "Dana", opId: "d2" })).data).toMatchObject({ error: "refused", message: "The account refused the invitation." });
  });

  it("a link with characters a terminal acts on (controls, C1, direction marks) is never shown: the person is told to ask again with the same id", async () => {
    await enroll();
    for (const mode of ["link_escapes", "link_c1", "link_bidi", "link_rlm", "link_isolate"] as const) {
      account.mode = mode;
      const r = await invite({ name: "Dana", opId: `l-${mode}` });
      expect(r.status).toBe(503);
      expect(r.data.error).toBe("unavailable");
      expect(r.data.message).toMatch(/isn't shown.*same invitation id/);
      expect(JSON.stringify(r.data)).not.toMatch(/join#t|\\u001b|[\u0080-\u009f\u200f\u202e\u2066\u2069]/i);
    }
  });

  it("a link a URL parser refuses (a bad port, a broken host) is never printed as if it could open", async () => {
    await enroll();
    for (const mode of ["link_bad_port", "link_bad_host"] as const) {
      account.mode = mode;
      const r = await invite({ name: "Dana", opId: `l-${mode}` });
      expect(r.status).toBe(503);
      expect(r.data.error).toBe("unavailable");
      expect(JSON.stringify(r.data)).not.toMatch(/join#t/);
    }
  });

  it("an account answer too long to check for the key is withheld whole, before any matching runs", async () => {
    await enroll();
    account.mode = "echo_huge";
    const started = Date.now();
    const r = await invite({ name: "Dana", opId: "h1" });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(r.status).toBe(409);
    expect(r.data.message).toBe("[its words are withheld: too long to check for the token]");
    expect(JSON.stringify(r.data)).not.toContain(KEY);
  });

  it("any other printable character stays, so an internationalised link still reaches the person as the account sent it", async () => {
    await enroll();
    account.mode = "link_intl";
    const r = await invite({ name: "Dana", opId: "l-intl" });
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ state: "invited", link: "https://account.example/\u00e9quipe/join#t=mi2.\u00fc-tok" });
  });

  it("the account's agent and expiry reach the answer only as an agent kind and a plain time; anything else is dropped", async () => {
    await enroll();
    account.mode = "field_escapes";
    const r = await invite({ name: "Dana", opId: "f1" });
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ state: "invited", link: "https://account.example/join#t=mi2.f1.sig", agent: "", expiresAt: null });
    const named = await invite({ name: "Dana", opId: "f2", agent: "codex" });
    expect(named.data).toMatchObject({ state: "invited", agent: "codex", expiresAt: null });
  });

  it("the account's refusals in its own words; an account without the route, or down, says so", async () => {
    await enroll();
    account.mode = "full";
    expect((await invite({ name: "Dana", opId: "d1" })).data).toMatchObject({ error: "too_many_pending", message: "This network already has 25 invitations waiting." });
    account.mode = "no_inviter";
    expect((await invite({ name: "Dana", opId: "d2" })).data).toMatchObject({ error: "no_inviter" });
    account.mode = "older";
    expect((await invite({ name: "Dana", opId: "d3" })).data).toMatchObject({ error: "not_offered" });
    account.mode = "down";
    const down = await invite({ name: "Dana", opId: "d4" });
    expect(down.status).toBeGreaterThanOrEqual(500);
  });

  it("the installation key never reaches the answer when the account's words echo it, plain, URL-encoded or past the cut; the rest of the words and the status stay", async () => {
    await enroll();
    const keyStart = KEY.slice(0, 5);
    account.mode = "echo_plain";
    const plain = await invite({ name: "Dana", opId: "e1" });
    expect(plain.status).toBe(409);
    expect(plain.data).toMatchObject({ error: "bad_key", message: "Key not accepted. You sent Authorization: Bearer [token removed]. Enroll again." });
    account.mode = "echo_encoded";
    const encoded = await invite({ name: "Dana", opId: "e2" });
    expect(encoded.status).toBe(409);
    expect(encoded.data).toMatchObject({ error: "bad_key", message: "Key not accepted for Bearer%20[token removed] here." });
    account.mode = "echo_conflict";
    const conflict = await invite({ name: "Dana", opId: "e3" });
    expect(conflict.status).toBe(409);
    expect(conflict.data).toMatchObject({ error: "refused", message: "Refused (Bearer [token removed])." });
    // A long answer is cut at 300 characters: the key comes out first, so the cut can't keep its start either.
    account.mode = "echo_long";
    const long = await invite({ name: "Dana", opId: "e4" });
    expect(long.status).toBe(503);
    expect(long.data.error).toBe("unavailable");
    expect(long.data.message).toMatch(/^Upstream failed: y{270} Bearer \[/);
    for (const r of [plain, encoded, conflict, long]) {
      const said = JSON.stringify(r.data);
      expect(said).not.toContain(KEY);
      expect(said).not.toContain(keyStart);
      expect(said.toLowerCase()).not.toContain(KEY.replace(/_/g, "%5f").slice(0, 12).toLowerCase());
    }
  });

  it("a transport error that echoes the key loses it before its words are cut and returned", async () => {
    await enroll();
    account.mode = "down_echo";
    const short = await invite({ name: "Dana", opId: "t1" });
    expect(short.status).toBe(503);
    expect(short.data.message).toContain("couldn't be reached: socket closed while sending Authorization: Bearer [token removed]");
    account.mode = "down_echo_long";
    const long = await invite({ name: "Dana", opId: "t2" });
    expect(long.status).toBe(503);
    expect(long.data.message).toContain(`couldn't be reached: socket closed ${"z".repeat(160)} Bearer [`);
    for (const r of [short, long]) {
      expect(JSON.stringify(r.data)).not.toContain(KEY.slice(0, 5));
    }
  });
});
