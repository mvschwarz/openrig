// The network's own settings, read and changed through an enrolled account for Studio's Settings: the daemon's real routes
// against a fake account that answers the way the account's connector pickup route does. The installation key goes only to the
// enrolled site; only the fields the contract names pass, bounded; each change reaches the account as the account takes it; an
// account that doesn't offer the read, can't be reached in time, or refuses the key reads as none available, never an error.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { Hono } from "hono";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RigRepository } from "../src/domain/rig-repository.js";
import type { AccountFetch } from "../src/domain/network/network-installations.js";
import { networkRoutes } from "../src/routes/network.js";
import { networkSettingsRoutes } from "../src/routes/network-settings.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const KEY = `oik1_cust_inst-1_${"k".repeat(43)}`;
const STEPS = ["now", "10m", "1h", "6h", "requests"];
// The account's answer field for field as its pickup route sends it, with invented values.
const ANSWER = {
  network: { id: "net-one", name: "The team", handle: "team", extra: "x" },
  steps: STEPS,
  words: {
    title: "How fast agents pick up work", line: "A request always wakes them at once.",
    step: { now: "Right away", "10m": "About every 10 minutes", "1h": "About hourly", "6h": "A few times a day", requests: "Requests only", soon: "Not a step" },
    stepInLine: { now: "right away", "10m": "about every 10 minutes", "1h": "about hourly", "6h": "a few times a day", requests: "requests only" },
    requestsHint: "Messages wait for its next run.", inherited: "<type> setting: <step>", own: "Just this agent: <step>", change: "Change for this agent",
    useType: "Use the <type> setting", secret: "never passed",
  },
  rows: [
    { typeId: "chatgpt-dot", type: "ChatGPT dots", step: "10m", from: "type", default: "1h" },
    { typeId: "claude-ai", type: "Claude chats", step: "1h", from: "default", default: "1h" },
    { typeId: "odd", type: "Odd", step: "every second", from: "type", default: "1h" },
  ],
  agents: [
    { agent: "ada@chats@chatgpt", typeId: "chatgpt-dot", type: "ChatGPT dots", step: "now", from: "agent", default: "1h", by: "Ada", connection: "con_should_not_pass" },
    { agent: "bo@chats@claude", typeId: "claude-ai", type: "Claude chats", step: "1h", from: "default", default: "1h" },
    { agent: "flat@n-team01", typeId: "claude-ai", type: "Claude chats", step: "1h", from: "default", default: "1h" },
  ],
  settings: {
    about: { name: "The team", description: "Glazeyard, a pottery studio" },
    edition: { time: "07:00", tz: "America/Los_Angeles" },
    arrives: { at: "06:55", tz: "America/Los_Angeles" },
    words: {
      title: "Settings", lede: "How the agents on this network work.",
      about: { heading: "Name and what it's for", nameLabel: "Network name", nameHint: "People you invite see this name.", label: "What does this team run? (optional)", placeholder: "A pottery studio", hint: "Agents read this." },
      advisor: { heading: "Advisor", line: "The agent that writes the Press.", current: "Advisor: <name>", change: "Change" },
      frontPage: { heading: "Morning front page", line: "When the front page is due.", timeLabel: "Time", zoneLabel: "Time zone", due: "Posts are due by <post> and journals by <journal>.",
        running: "Lately it arrives about <time>.", notYet: "No front page written yet.", noneChosen: "Not set yet.", clock: "an implementer's note" },
      save: "Save", saving: "Saving…", saved: "Saved.", failed: "That didn't save. Refresh and try again.",
    },
  },
};

class FakeAccount {
  readonly reads: Array<{ url: URL; auth: string | undefined; redirect: string }> = [];
  readonly writes: Array<{ url: URL; auth: string | undefined; body: unknown }> = [];
  mode: "ok" | "older" | "not_enrolled" | "ended" | "down" | "stall" | "garbled" = "ok";
  /** How the next write is answered: [status, body]. */
  writeAnswer: [number, unknown] = [200, { pickupSpeeds: {} }];
  /** What a good read answers. */
  answer: unknown = ANSWER;
  readonly fetch: AccountFetch = async (url, init) => {
    const u = new URL(url);
    const reply = (status: number, json: unknown) => ({ status, json: async () => json });
    if (u.pathname === "/api/connector/enroll" && init.method === "POST") {
      return reply(200, { installation: { id: "inst-1", name: "lab" }, key: KEY, network: { id: "net-one", handle: "team", label: "The team" } });
    }
    if (u.pathname === "/api/connector/pickup" && init.method === "PUT") {
      this.writes.push({ url: u, auth: init.headers.Authorization, body: JSON.parse(init.body ?? "null") });
      if (this.mode === "down") throw new Error("connect ECONNREFUSED");
      return reply(...this.writeAnswer);
    }
    if (u.pathname === "/api/connector/pickup" && init.method === "GET") {
      this.reads.push({ url: u, auth: init.headers.Authorization, redirect: init.redirect });
      if (this.mode === "down") throw new Error("connect ECONNREFUSED");
      if (this.mode === "stall") await new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }));
      if (this.mode === "older") return { status: 404, json: async () => { throw new SyntaxError("Unexpected token <"); } };
      if (this.mode === "not_enrolled") return reply(401, { error: "not_enrolled", message: "This rig isn't connected to the account any more." });
      if (this.mode === "ended") return reply(403, { error: "ended", message: "This rig isn't connected to the account any more." });
      if (this.mode === "garbled") return reply(200, { steps: "now", rows: [] });
      return reply(200, this.answer);
    }
    return reply(404, { error: "not_found" });
  };
}

let db: Database.Database;
let home: string;
let account: FakeAccount;
let app: Hono;
let hostId: string | null;
const BEARER = "test-operator-bearer";
beforeEach(() => {
  hostId = "host-a";
  db = cloneAllMigrationsTestDb();
  const rigs = new RigRepository(db);
  home = mkdtempSync(join(tmpdir(), "openrig-network-settings-"));
  account = new FakeAccount();
  app = new Hono();
  app.use("*", async (c, next) => { c.set("rigRepo" as never, rigs as never); await next(); });
  app.route("/api/network/settings", networkSettingsRoutes({ bearerToken: BEARER, home, accountFetch: account.fetch, selfHostId: () => hostId, accountTimeoutMs: 300 }));
  app.route("/api/network", networkRoutes({ home, accountFetch: account.fetch, selfHostId: () => hostId, accountTimeoutMs: 1000, osDisplayName: async () => null }));
});
afterEach(() => { db.close(); rmSync(home, { recursive: true, force: true }); });

const enroll = async (site = "https://account.example") => {
  const res = await app.request("/api/network/installations", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: "ec1.good", site }) });
  expect(res.status).toBe(201);
  return await res.json() as { id: string };
};
const read = async (query: Record<string, string> = {}, bearer: string | null = BEARER) => {
  const res = await app.request(`/api/network/settings?${new URLSearchParams(query)}`, { headers: bearer ? { Authorization: `Bearer ${bearer}` } : {} });
  return { status: res.status, data: await res.json() as Record<string, any> };
};
const write = async (body: unknown, query: Record<string, string> = {}, bearer: string | null = BEARER) => {
  const res = await app.request(`/api/network/settings?${new URLSearchParams(query)}`, { method: "PUT", headers: { "Content-Type": "application/json", ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
    body: typeof body === "string" ? body : JSON.stringify(body) });
  return { status: res.status, data: await res.json() as Record<string, any> };
};

describe("the network's settings, through the enrolled account", () => {
  it("reads them with the installation key and passes the known fields only, bounded", async () => {
    const enrolled = await enroll();
    const r = await read();
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ enrollment: enrolled.id, network: { id: "net-one", handle: "team" }, site: "https://account.example/", available: true, reason: null });
    expect(r.data.account).toEqual({ id: "net-one", name: "The team" });
    expect(r.data.steps).toEqual(STEPS);
    // A step's words only for a listed step; a word the contract doesn't name never passes.
    expect(Object.keys(r.data.words.step)).toEqual(STEPS);
    expect(r.data.words.secret).toBeUndefined();
    expect(r.data.words.inherited).toBe("<type> setting: <step>");
    // A row whose step isn't a listed one is left out.
    expect(r.data.rows.map((x: any) => x.typeId)).toEqual(["chatgpt-dot", "claude-ai"]);
    // An agent by its address only: never a connection id, never the flat slug@n-<id> form.
    expect(r.data.agents).toEqual([
      { agent: "ada@chats@chatgpt", typeId: "chatgpt-dot", type: "ChatGPT dots", step: "now", from: "agent", default: "1h", by: "Ada" },
      { agent: "bo@chats@claude", typeId: "claude-ai", type: "Claude chats", step: "1h", from: "default", default: "1h" },
    ]);
    expect(r.data.settings.about).toEqual({ name: "The team", description: "Glazeyard, a pottery studio" });
    expect(r.data.settings.edition).toEqual({ time: "07:00", tz: "America/Los_Angeles" });
    expect(r.data.settings.arrives).toEqual({ at: "06:55", tz: "America/Los_Angeles" });
    expect(r.data.settings.advisor).toBeNull();
    expect(r.data.settings.words.advisor.current).toBe("Advisor: <name>");
    expect(r.data.settings.words.frontPage.clock).toBeUndefined();
    expect(JSON.stringify(r.data)).not.toContain("con_should_not_pass");
    expect(JSON.stringify(r.data)).not.toContain(KEY);
    const [call] = account.reads;
    expect(call.url.origin).toBe("https://account.example");
    expect(Object.fromEntries(call.url.searchParams)).toEqual({ instance: "host-a" });
    expect(call.auth).toBe(`Bearer ${KEY}`);
    expect(call.redirect).toBe("error");
  });

  it("an odd time, zone or arrival is never passed as one", async () => {
    await enroll();
    account.answer = { ...ANSWER, settings: { ...ANSWER.settings, edition: { time: "7am", tz: "America/Los_Angeles" }, arrives: { at: "<b>", tz: "not a zone!" } } };
    const r = await read();
    expect(r.data.settings.edition).toBeNull();
    expect(r.data.settings.arrives).toEqual({ at: "", tz: "UTC" });
  });

  it("an older account (404 with no answer), a refused key, an odd answer and an account out of reach read as none available, never an error", async () => {
    await enroll();
    for (const [mode, reason] of [["older", "not_offered"], ["not_enrolled", "not_enrolled"], ["ended", "ended"], ["down", "unavailable"], ["stall", "unavailable"], ["garbled", "unexpected"]] as const) {
      account.mode = mode;
      const r = await read();
      expect([r.status, r.data.available, r.data.reason, r.data.steps], mode).toEqual([200, false, reason, undefined]);
    }
  });

  it("each change reaches the account as the account takes it, with the instance and the key", async () => {
    await enroll();
    const changes = [
      { speeds: { "chatgpt-dot": "6h", "claude-ai": "now" } },
      { agent: "ada@chats@chatgpt", step: "1h" },
      { agent: "ada@chats@chatgpt", step: null },
      { about: { name: "Harbor", description: "Boats" } },
      { about: { description: "" } },
      { edition: { time: "06:30", tz: "Europe/Berlin" } },
    ];
    for (const change of changes) {
      const r = await write(change);
      expect([r.status, r.data.ok, r.data.reason], JSON.stringify(change)).toEqual([200, true, null]);
    }
    expect(account.writes.map((w) => w.body)).toEqual(changes.map((c) => ({ instance: "host-a", ...c })));
    expect(account.writes.every((w) => w.auth === `Bearer ${KEY}` && w.url.origin === "https://account.example")).toBe(true);
  });

  it("refuses what isn't one change of the right shape, before anything is sent", async () => {
    await enroll();
    for (const change of [
      {}, null, "not json", [], { speeds: {} }, { speeds: { "chatgpt-dot": "every second" } }, { speeds: ["now"] }, { speeds: { "Bad Type": "now" } },
      { agent: "flat@n-team01", step: "now" }, { agent: "ada@chats@chatgpt" }, { agent: "ada@chats@chatgpt", step: 5 },
      { about: { name: "" } }, { about: { name: "x".repeat(121) } }, { about: { owner: "me" } }, { about: {} },
      { edition: { time: "25:00", tz: "UTC" } }, { edition: { time: "07:00", tz: "<script>" } }, { edition: { time: "07:00" } },
      { speeds: { "chatgpt-dot": "now" }, about: { name: "Two at once" } },
    ]) {
      const r = await write(change);
      expect([r.status, r.data.error], JSON.stringify(change)).toEqual([400, "invalid_settings"]);
    }
    expect(account.writes).toHaveLength(0);
    expect((await write("x".repeat(9000))).status).toBe(413);
  });

  it("the account's refusals come back with their reason and the account's own words", async () => {
    await enroll();
    const cases: Array<[[number, unknown], string, string | undefined]> = [
      [[409, { error: "again", message: "Someone else changed this at the same moment. Read it again, then save." }], "again", "Someone else changed this at the same moment. Read it again, then save."],
      [[409, { error: "name_taken", message: "You already have a network with that name. Pick another." }], "name_taken", "You already have a network with that name. Pick another."],
      [[400, { error: "bad_request", message: "The account couldn't read that." }], "bad_request", "The account couldn't read that."],
      [[404, { error: "not_found", message: "No connected agent on this network has that address." }], "not_found", "No connected agent on this network has that address."],
      [[401, { error: "not_enrolled" }], "not_enrolled", undefined],
      [[403, { error: "ended" }], "ended", undefined],
      [[503, { error: "unavailable" }], "unavailable", undefined],
    ];
    for (const [answer, reason, message] of cases) {
      account.writeAnswer = answer;
      const r = await write({ about: { name: "Harbor" } });
      expect([r.status, r.data.ok, r.data.reason, r.data.message], reason).toEqual([200, false, reason, message]);
    }
    account.mode = "down";
    const down = await write({ about: { name: "Harbor" } });
    expect([down.status, down.data.ok, down.data.reason]).toEqual([200, false, "unavailable"]);
  });

  it("needs the operator bearer, an enrollment, and a named one when there are several", async () => {
    expect((await read({}, null)).status).toBe(401);
    expect((await write({ about: { name: "Harbor" } }, {}, null)).status).toBe(401);
    const notEnrolled = await read();
    expect([notEnrolled.status, notEnrolled.data.error]).toEqual([404, "not_enrolled"]);
    await enroll();
    expect((await read({ network: "net-one" })).data.available).toBe(true);
    const unknown = await read({ network: "net-two" });
    expect([unknown.status, unknown.data.error]).toEqual([404, "network_not_found"]);
  });

  it("never sends without the daemon's host id", async () => {
    await enroll();
    hostId = null;
    const r = await read();
    expect([r.status, r.data.error]).toEqual([503, "instance_unknown"]);
    expect((await write({ about: { name: "Harbor" } })).data.error).toBe("instance_unknown");
    expect(account.reads).toHaveLength(0);
    expect(account.writes).toHaveLength(0);
  });
});
