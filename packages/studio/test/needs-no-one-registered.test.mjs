// A newcomer who declined registering a person at setup : Core has no one registered, so its every view shows
// everything, and the operator sends the team's asks to human@host. Studio's Needs you must list them and let the owner answer, never
// "Choose who you're viewing as" with nobody to choose. Unreadable people stay unknown (choose who); a registered person is unchanged.
// Invented ids; a stubbed daemon, never the real one.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHost } from "../server/host.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { personOf, personAddress, _closeStores, _resetAgents } from "../server/places/lib/context.mjs";
import { actingAs, handle as needs, _resetNeedsCache } from "../server/places/needs.mjs";
import { queryFor } from "../server/places/work.mjs";
import { classify } from "../server/places/lib/items.mjs";

async function viewerWith(t, { humans, customer = undefined }) {
  /** @type {any} */ let got = null;
  const cfg = { port: 0, origins: [], daemon: "http://daemon.invalid", bearer: "", owner: { name: "Sam" }, people: {}, roots: {}, appsRoot: null, ...(customer ? { customer } : {}) };
  const handler = await createHost(cfg, {
    fetchImpl: async (u) => (String(u).includes("/api/gateway/connections") ? (humans === null ? new Response("no", { status: 500 }) : new Response(JSON.stringify({ humans }))) : new Response("{}", { status: 404 })),
    accessGate: null,
    places: { needs: async (/** @type {any} */ _q, /** @type {any} */ _s, /** @type {any} */ args) => { got = args.viewer; return args.json(200, { ok: true }); } },
  });
  const server = http.createServer(handler); await new Promise((r) => server.listen(0, "127.0.0.1", () => r(null)));
  t.after(() => { server.close(); handler.close?.(); });
  cfg.port = /** @type {any} */ (server.address()).port;
  await (await fetch(`http://127.0.0.1:${cfg.port}/api/places/needs/items`)).json();
  return got;
}

test("no one registered: the owner views as Core's unattributed person, answers as human@host, and an ask to human@host is theirs", async (t) => {
  const v = await viewerWith(t, { humans: [] });
  assert.equal(v.entityId, "human"); assert.equal(v.actorSession, "human@host"); assert.equal(v.unattributed, true);
  const person = personOf(v); assert.ok(person, "Needs you has a person to read for (no 'Choose who')");
  assert.equal(actingAs(v, { person }), "human@host");
  assert.equal(classify("human@host", { person }).kind, "you", "the operator's ask to human@host reads as yours");
});

test("a configured customer still answers as itself; unreadable people stay unknown; a registered person is unchanged", async (t) => {
  assert.equal((await viewerWith(t, { humans: [], customer: "owner@external" })).actorSession, "owner@external");
  const unread = await viewerWith(t, { humans: null });
  assert.equal(unread.entityId, null, "people unread: never guessed"); assert.equal(personOf(unread), null);
  const one = await viewerWith(t, { humans: [{ entityId: "sam", displayName: "Sam" }] });
  assert.equal(one.entityId, "sam"); assert.equal(one.actorSession, null);
});

// Every place that keys on the person's address reads human@host there, never human@external.
const HUMAN = { owner: true, entityId: "human", unattributed: true, actorSession: "human@host", actorLocal: true };
test("the person's address is human@host: Work's Needs you view and Needs you's Decided read the asks the operator sent there", async (t) => {
  const person = personOf(HUMAN);
  assert.equal(personAddress(person), "human@host"); assert.equal(personAddress({ entityId: "sam" }), "sam@external"); assert.equal(personAddress(null), null);
  assert.equal(/** @type {any} */ (queryFor({ view: "needs-you" }, { person })).get("destinationSession"), "human@host");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "needs-human-"));
  t.after(() => { _closeStores(); _resetAgents(); _resetNeedsCache(); fs.rmSync(dir, { recursive: true, force: true }); });
  const AT = new Date(Date.now() - 3600_000).toISOString();
  const row = { qitemId: "qitem-20261208041900-a1b2c3d4", sourceSession: "operator-agent@kernel", destinationSession: "human@host", humanIntent: "decision", state: "done",
    summary: "dev-build asks: post in the morning or the afternoon?", body: "Morning or afternoon?", resolution: "Morning", answers: [{ text: "Morning", at: AT, by: "human@host" }], tags: [], tsCreated: AT, tsUpdated: AT };
  const reads = [];
  const d = async (/** @type {string} */ p) => { const u = new URL(p, "http://d"); reads.push(p);
    if (u.pathname === "/api/rigs") return { status: 200, body: [] };
    if (u.pathname === "/api/team-operations/capabilities") return { status: 200, body: { capabilities: { "needs-me.read": "supported" } } };
    if (u.pathname === "/api/attention") return { status: 200, body: { scope: "instance", items: [], sources: [{ source: "queue", state: "available" }] } };
    if (u.pathname === "/api/queue/list") return { status: 200, body: u.searchParams.get("destinationSession") === "human@host" && u.searchParams.get("state") === "done" ? [row] : [] };
    if (u.pathname.startsWith("/api/queue/")) return { status: 200, body: u.pathname.endsWith("/transitions") ? [] : row };
    return { status: 404, body: null }; };
  /** @type {any} */ (d).get = d; /** @type {any} */ (d).post = async () => ({ status: 500, body: null });
  const r = { code: 0, body: /** @type {any} */ (null) };
  const cfg = { daemon: "http://f-human", dataDir: path.join(dir, "data"), daemonId: "daemon-human-01", roots: { work: dir } };
  await needs({ method: "GET", url: "http://x/api/places/needs/items?layer=decided", headers: {} }, {}, { path: "items", viewer: HUMAN, daemon: d, cfg,
    json: (/** @type {any} */ _r, /** @type {number} */ c, /** @type {any} */ b) => { r.code = c; r.body = b; return true; }, readBody: async () => "{}" });
  assert.equal(r.code, 200);
  assert.ok(reads.some((p) => p.includes("destinationSession=human%40host")), "Decided reads human@host");
  assert.ok(!reads.some((p) => p.includes("human%40external")), "never human@external");
  assert.deepEqual(r.body.items.map((/** @type {any} */ i) => i.id), [row.qitemId], "the answered ask is in Decided");
  assert.equal(r.body.items[0].ask.recorded.by.kind, "you", "answered by you (human@host)");
});
