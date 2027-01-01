// A question for another admitted person is mailed to THAT person (the hub's person:<name>), not the owner; a name the hub can't match, or
// matches twice, goes to the owner instead, under a fresh request id. The machine's own person keeps person:owner. Invented people and ids;
// a stubbed Core and network.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { notifyPass, requestIdOf, othersOf, SETTLE_MS, RETRY_MS, mailsOf } from "../server/places/needs-notify.mjs";
import createCoreNetwork from "../modules/network/core.mjs";
import { storeFor, _closeStores } from "../server/places/lib/context.mjs";

const A = "qitem-20261214100001-aaaaaaaaaaaaaaaa", B = "qitem-20261214100002-bbbbbbbbbbbbbbbb", C = "qitem-20261214100003-cccccccccccccccc";
const T0 = Date.parse("2026-12-14T10:00:00Z");

function world(t, { byView = { owner: [A], blair: [B] }, humans = [{ entityId: "owner", displayName: "Rowan" }, { entityId: "blair", displayName: "Blair" }], refuse = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "needs-notify-named-"));
  t.after(() => { _closeStores(); fs.rmSync(dir, { recursive: true, force: true }); });
  const cfg = { dataDir: dir, origins: ["https://studio.example.test"] };
  const state = { sends: /** @type {any[]} */ ([]), rows: /** @type {Record<string, any>} */ ({}) };
  const get = async (/** @type {string} */ p) => {
    const u = new URL(p, "http://d"), view = u.searchParams.get("view");
    if (u.pathname === "/api/attention" && !view) return { status: 200, body: { items: [], perspective: { actingAs: { person: "owner@external" } } } };
    if (u.pathname === "/api/attention") return { status: 200, body: { items: (byView[view] ?? []).map((id) => ({ kind: "action", id: `queue:${id}`, asker: "build@team", summary: `Question ${id.slice(-4)}?` })) } };
    if (u.pathname === "/api/gateway/connections") return humans === null ? { status: 503, body: null } : { status: 200, body: { humans } };
    const id = decodeURIComponent(u.pathname.split("/").pop() ?? "");
    if (u.pathname.startsWith("/api/queue/") && state.rows[id]) return { status: 200, body: { qitemId: id, ...state.rows[id] } };
    return { status: 404, body: null };
  };
  const net = { notifyOwner: async (/** @type {any} */ x) => { state.sends.push(x); const c = refuse[x.to ?? ""]; return c ? { ok: false, refused: true, why: `The hub refused it: no (${c}).`, code: c } : { ok: true, id: x.requestId }; } };
  let now = T0;
  const pass = () => notifyPass({ cfg, get, net, now: () => now });
  return { cfg, state, pass, at: (/** @type {number} */ t) => { now = t; } };
}
const settle = async (/** @type {any} */ w) => { await w.pass(); w.at(T0 + SETTLE_MS); return w.pass(); };

test("a named person's held notice stays final and leaves their question open", async (t) => {
  const w = world(t, { byView: { owner: [], blair: [B] } });
  await settle(w);
  assert.equal(w.state.sends.length, 1); assert.equal(w.state.sends[0].to, "Blair");
  const id = w.state.sends[0].requestId;
  w.state.rows[id] = { state: "done", resolution: "The owner has had today's notices, so this goes in their daily email. It's in Needs you now.", tsUpdated: "2026-12-14T10:06:00Z" };
  w.at(T0 + SETTLE_MS + 60_000); await w.pass();
  assert.equal(mailsOf(w.cfg, "blair").get(B)?.state, "held");
  w.at(T0 + 10 * RETRY_MS); await w.pass();
  assert.equal(w.state.sends.length, 1, "the named person's daily email owns this notice now");
});

test("the owner's question goes to person:owner as before; Blair's to Blair, in a mail of its own", async (t) => {
  const w = world(t), r = await settle(w);
  assert.deepEqual(r.sent, [A]);
  assert.deepEqual(r.named, [{ person: "blair", sent: [B], to: "Blair" }]);
  assert.deepEqual(w.state.sends.map((x) => [x.to ?? "(owner)", x.requestId, x.link]), [
    ["(owner)", requestIdOf("owner", [A], 1, T0 + SETTLE_MS), `https://studio.example.test/needs?open=${A}`],
    ["Blair", requestIdOf("blair", [B], 1, T0 + SETTLE_MS), `https://studio.example.test/needs?open=${B}`]]);
  assert.equal(w.state.sends[1].summary, "asker=build\nQuestion bbbb?");
  assert.equal(mailsOf(w.cfg, "blair").get(B)?.state, "sending", "Blair's card shows its mail to Blair");
  w.at(T0 + SETTLE_MS + 60_000); await w.pass();
  assert.equal(w.state.sends.length, 2, "never mailed twice");
});

for (const code of ["destination_not_found", "destination_ambiguous"]) {
  test(`the hub has ${code === "destination_not_found" ? "no such person" : "two people by that name"}: the owner is told instead, under a fresh id`, async (t) => {
    const w = world(t, { byView: { owner: [], blair: [B] }, refuse: { Blair: code } }), r = await settle(w);
    assert.deepEqual(w.state.sends.map((x) => x.to ?? "(owner)"), ["Blair", "(owner)"]);
    assert.notEqual(w.state.sends[1].requestId, w.state.sends[0].requestId, "never the refused request's id");
    assert.equal(w.state.sends[1].requestId, requestIdOf("blair owner", [B], 1, T0 + SETTLE_MS));
    assert.deepEqual(r.named, [{ person: "blair", sent: [B], to: "owner" }]);
    const rec = storeFor(w.cfg).read("notify").data.cards[B];
    assert.equal(rec.sent.req, w.state.sends[1].requestId, "the card follows the mail that went");
  });
}

test("any other refusal isn't redirected: the card says it couldn't go, and retries as usual", async (t) => {
  const w = world(t, { byView: { owner: [], blair: [B] }, refuse: { Blair: "hub_unavailable" } }), r = await settle(w);
  assert.equal(w.state.sends.length, 1);
  assert.equal(r.named[0].to, "Blair"); assert.match(r.named[0].refused, /hub refused/);
  assert.equal(storeFor(w.cfg).read("notify").data.cards[B].outcome.state, "couldnt");
});

test("a person Core lists with no name is mailed through the owner; a failed people read mails no one else", async (t) => {
  const w = world(t, { byView: { owner: [], blair: [B] }, humans: [{ entityId: "owner", displayName: "Rowan" }, { entityId: "blair" }] });
  await settle(w);
  assert.deepEqual(w.state.sends.map((x) => x.to ?? "(owner)"), ["(owner)"]);
  const w2 = world(t, { humans: null }); const r2 = await settle(w2);
  assert.deepEqual(w2.state.sends.map((x) => x.to ?? "(owner)"), ["(owner)"]); assert.equal(r2.named, undefined);
});

test("a card in both lists is mailed once (the machine's person's); Later and Withdrawn are never mailed", async (t) => {
  const w = world(t, { byView: { owner: [A], blair: [A, B, C] } });
  await storeFor(w.cfg).update("attention", (d) => ({ data: { ...d, byPerson: { blair: { [C]: { layer: "withdrawn", at: "x" } } } }, result: null }));
  const r = await settle(w);
  assert.deepEqual(r.sent, [A]); assert.deepEqual(r.named, [{ person: "blair", sent: [B], to: "Blair" }]);
});

test("othersOf: Core's people other than this machine's, each { id, name }", async () => {
  const get = async () => ({ status: 200, body: { humans: [{ entityId: "owner", displayName: "Rowan" }, { entityId: "blair", displayName: " Blair\n" }, { entityId: "../x", displayName: "bad" }] } });
  assert.deepEqual(await othersOf(get, "owner"), [{ id: "blair", name: "Blair" }]);
  // The hub's reserved word is never a person's name to it: a person shown as "Owner" goes to the owner explicitly (to: none).
  const get2 = async () => ({ status: 200, body: { humans: [{ entityId: "sam", displayName: " OWNER " }] } });
  assert.deepEqual(await othersOf(get2, "owner"), [{ id: "sam", name: "" }]);
});

test("the network module: a named person's notice goes as person:<name>; the hub's destination code comes back as code", async () => {
  const posts = []; let answer = { status: 201, body: { state: "sent" } };
  const deps = { get: async (p) => (p === "/api/network/bindings" ? { status: 200, body: { bindings: [{ id: "netb-0001", state: "active", localSession: "lead@team", hubSeat: "lead@team@host-1a2b3c4d", connectionId: "con_lead", networkId: "netaaaa", network: { network: { id: "netaaaa", label: "Bench" } } }] } } : { status: 404, body: null }),
    post: async (p, b) => { posts.push(b); return answer; }, lead: "lead@team", ownSeats: () => [], secret: Buffer.alloc(32, 7), log: () => {} };
  const n = createCoreNetwork({}, deps);
  const req = "qitem-20261214100009-dddddddddddddddd";
  assert.equal((await n.notifyOwner({ requestId: req, summary: "asker=build", link: "https://s.example.test/needs", to: "Blair" })).ok, true);
  assert.equal(posts.at(-1).peer, "person:Blair");
  await n.notifyOwner({ requestId: req, summary: "asker=build", link: "https://s.example.test/needs" });
  assert.equal(posts.at(-1).peer, "person:owner", "no name: the owner, as before");
  answer = { status: 201, body: { state: "refused", message: "The hub refused it: There's no person called 'Blair' on Bench. Nothing was sent. (destination_not_found). x is closed failed with that reason." } };
  const r = await n.notifyOwner({ requestId: req, summary: "asker=build", link: "https://s.example.test/needs", to: "Blair" });
  assert.deepEqual([r.ok, r.code], [false, "destination_not_found"]);
  answer = { status: 201, body: { state: "refused", message: "The hub refused it: busy (hub_unavailable)." } };
  assert.equal((await n.notifyOwner({ requestId: req, summary: "asker=build", link: "https://s.example.test/needs", to: "Blair" })).code, undefined);
});
