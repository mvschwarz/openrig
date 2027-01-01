// Workstreams: themes of work across missions, services, rigs and teams. Created, edited and retired through Needs you's routes (by a
// person on the Workstreams page or an agent asked to), and the one rule (lib/workstreams.mjs) for which workstream a row is in.
// An invented daemon; no real person.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handle as needs } from "../server/places/needs.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";
import { streamsOf, factsOf } from "../server/places/lib/workstreams.mjs";

const daemon = async () => ({ status: 404, body: null });
daemon.post = async () => ({ status: 404, body: null });
const MAYA = { owner: true, name: "Maya", entityId: "maya" };
const dirs = [];
const cfgOf = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "ws-")); dirs.push(d); return { daemon: `http://fake-ws-${dirs.length}`, dataDir: path.join(d, "data"), daemonId: "daemon-test-01", roots: { work: d }, lead: "orch-lead@team" }; };
async function call(cfg, { method = "POST", p, body, viewer = MAYA }) {
  const r = { code: 0, body: null };
  const json = (_res, code, b) => { r.code = code; r.body = b; return true; };
  const handled = await needs({ method, url: `http://x/api/places/needs/${p}`, body }, {}, { path: p, viewer, daemon, json, readBody: async () => JSON.stringify(body ?? {}), cfg });
  return { handled, ...r };
}
const record = (cfg) => JSON.parse(fs.readFileSync(path.join(cfg.dataDir, "workstreams.json"), "utf8"));
test.afterEach(() => { _closeStores(); _resetAgents(); });
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

test("a workstream is created with what it covers, each list deduplicated, its lead and who made it recorded", async () => {
  const cfg = cfgOf();
  const r = await call(cfg, { p: "workstreams", body: { id: "launch", name: "Launch", code: "LCH", coordinator: "owner-lead@shop", about: "Getting the shop open.",
    slices: ["04-shop-hours", " 04-shop-hours"], missions: ["mission-x"], rigs: ["shop"], teams: ["web@shop"], services: ["support"], tags: ["launch"], by: "advisor-lead@kernel" } });
  assert.equal(r.code, 200, JSON.stringify(r.body));
  const s = record(cfg).streams[0];
  assert.deepEqual([s.slices, s.missions, s.rigs, s.teams, s.services, s.tags], [["04-shop-hours"], ["mission-x"], ["shop"], ["web@shop"], ["support"], ["launch"]]);
  assert.deepEqual([s.coordinator, s.about, s.createdBy, s.askedBy], ["owner-lead@shop", "Getting the shop open.", "Maya", "advisor-lead@kernel"]);
  assert.equal(record(cfg).schema, "openrig.studio-workstreams.v1");
  assert.equal((await call(cfg, { p: "workstreams", body: { id: "launch", name: "Launch", code: "LCH", coordinator: "owner-lead@shop", about: "Getting the shop open.", slices: ["04-shop-hours"], missions: ["mission-x"], rigs: ["shop"], teams: ["web@shop"], services: ["support"], tags: ["launch"] } })).code, 200, "the same create again changes nothing");
  const differ = await call(cfg, { p: "workstreams", body: { id: "launch", name: "Launch", code: "LCH", rigs: ["other"] } });
  assert.equal(differ.code, 409); assert.match(differ.body.why, /Open it and choose Edit to change it/);
  const listed = await call(cfg, { method: "GET", p: "workstreams" });
  assert.deepEqual(listed.body.streams.map((x) => x.id), ["launch"]);
});

test("workstreams overlap: two can cover the same slice or rig (a theme cuts across)", async () => {
  const cfg = cfgOf();
  assert.equal((await call(cfg, { p: "workstreams", body: { id: "launch", name: "Launch", code: "LCH", slices: ["checkout"], rigs: ["shop"] } })).code, 200);
  assert.equal((await call(cfg, { p: "workstreams", body: { id: "growth", name: "Growth", code: "GRO", slices: ["checkout"], rigs: ["shop"] } })).code, 200);
  assert.equal(record(cfg).streams.length, 2);
});

test("an edit changes only what's sent, records who, keeps id, code and unknown keys; bad input is refused and nothing is written", async () => {
  const cfg = cfgOf();
  await call(cfg, { p: "workstreams", body: { id: "launch", name: "Launch", code: "LCH", coordinator: "lead@team", slices: ["a-0"] } });
  const f = path.join(cfg.dataDir, "workstreams.json");
  fs.writeFileSync(f, JSON.stringify({ ...record(cfg), keepMe: 7, streams: record(cfg).streams.map((s) => ({ ...s, note: "kept" })) }));
  const r = await call(cfg, { p: "workstreams/edit", body: { id: "launch", name: "Launch week", missions: ["mission-x"], slices: [], by: "advisor-lead@kernel" } });
  assert.equal(r.code, 200, JSON.stringify(r.body));
  const s = record(cfg).streams[0];
  assert.deepEqual([s.name, s.code, s.coordinator, s.note, s.slices, s.missions, record(cfg).keepMe, s.editedBy, s.askedBy], ["Launch week", "LCH", "lead@team", "kept", [], ["mission-x"], 7, "Maya", "advisor-lead@kernel"]);
  assert.ok(Date.parse(s.editedAt));
  assert.equal((await call(cfg, { p: "workstreams/edit", body: { id: "launch", coordinator: "" } })).body.stream.coordinator, null, "an empty lead clears it");
  assert.equal(record(cfg).streams[0].askedBy, undefined, "a person's own edit after an agent's: no agent is named as having asked for it");
  const before = fs.readFileSync(f, "utf8");
  assert.equal((await call(cfg, { p: "workstreams/edit", body: { id: "launch", coordinator: null } })).code, 200);
  assert.equal(fs.readFileSync(f, "utf8"), before, "the same values again write nothing");
  assert.equal((await call(cfg, { p: "workstreams/edit", body: { id: "nope", name: "X" } })).code, 404);
  assert.match((await call(cfg, { p: "workstreams/edit", body: { id: "launch", code: "NEW" } })).body.why, /code doesn't change/);
  assert.equal((await call(cfg, { p: "workstreams/edit", body: { id: "launch", rigs: "shop" } })).code, 400);
  assert.match((await call(cfg, { p: "workstreams/edit", body: { id: "launch", teams: ["web"] } })).body.why, /isn't a team \(pod@rig\)/);
  assert.match((await call(cfg, { p: "workstreams/edit", body: { id: "launch", slices: ["../x"] } })).body.why, /isn't a slice id/);
  assert.match((await call(cfg, { p: "workstreams/edit", body: { id: "launch", rigs: Array.from({ length: 201 }, (_, i) => `r-${i}`) } })).body.why, /at most 200/);
  assert.match((await call(cfg, { p: "workstreams/edit", body: { id: "launch", coordinator: "nobody" } })).body.why, /member@rig/);
  assert.match((await call(cfg, { p: "workstreams/edit", body: { id: "launch", name: "two\nlines" } })).body.why, /short name/);
  assert.equal((await call(cfg, { p: "workstreams", body: { id: "big", name: "Big", code: "BIG", slices: ["ok", "no way"] } })).code, 400);
  assert.equal(fs.readFileSync(f, "utf8"), before, "nothing was written");
  assert.equal((await call(cfg, { p: "workstreams/edit", body: { id: "launch", about: "Opening week." }, viewer: null })).code, 200, "no pick needed to change a team setting");
  assert.match((await call(cfg, { p: "workstreams", body: { id: "launch", name: "Launch party", code: "LP" } })).body.why, /^There's already a workstream Launch week \(LCH\) with the id launch\. Open it and choose Edit/, "a person's words, never a route name");
});

test("retiring a workstream takes it out and keeps its code from ever being used again", async () => {
  const cfg = cfgOf();
  await call(cfg, { p: "workstreams", body: { id: "launch", name: "Launch", code: "LCH" } });
  const r = await call(cfg, { p: "workstreams/retire", body: { id: "launch", by: "advisor-lead@kernel" } });
  assert.equal(r.body.retired.askedBy, "advisor-lead@kernel");
  assert.equal(r.code, 200); assert.equal(r.body.retired.id, "launch"); assert.ok(Date.parse(r.body.retired.retiredAt));
  assert.deepEqual([record(cfg).streams, record(cfg).retiredCodes], [[], ["LCH"]]);
  assert.deepEqual(record(cfg).retired.map((x) => [x.id, x.code, x.retiredBy]), [["launch", "LCH", "Maya"]], "who retired it is kept");
  assert.match((await call(cfg, { p: "workstreams", body: { id: "launch2", name: "Launch", code: "LCH" } })).body.why, /LCH is taken/);
  assert.deepEqual((await call(cfg, { method: "GET", p: "workstreams" })).body.retiredCodes, ["LCH"], "the list names retired codes, so a code made from a name skips them");
  assert.equal((await call(cfg, { p: "workstreams/retire", body: { id: "launch" } })).code, 404);
});

test("the rule: a row's own workstream tags first, then each workstream that covers it, most specific first", () => {
  const streams = [
    { id: "kitchen-ops", rigs: ["ops"] }, { id: "launch", missions: ["mission-x"], teams: ["web@shop"] }, { id: "payments", slices: ["refunds"] },
    { id: "press", tags: ["press"] }, { id: "support", services: ["help-desk"] }, { id: "BAD id", rigs: ["ops"] },
  ];
  const f = (tags, dest = "pay-lead@shop") => streamsOf(factsOf({ tags, destinationSession: dest }), streams);
  assert.deepEqual(f(["slice:refunds", "mission:mission-x"]), { workstream: "payments", alsoIn: ["launch"] });
  assert.deepEqual(f(["slice:refunds", "workstream:growth"]), { workstream: "growth", alsoIn: ["payments"] }, "a tag wins, registered or not");
  assert.deepEqual(f(["press", "slice:refunds"]), { workstream: "press", alsoIn: ["payments"] }, "a covered tag is the most specific");
  assert.deepEqual(f(["service:help-desk"], "web-dev@shop"), { workstream: "support", alsoIn: ["launch"] }, "service, then team");
  assert.deepEqual(f([], "ops-a@ops"), { workstream: "kitchen-ops", alsoIn: [] }, "a rig; a bad registry id is never matched");
  assert.deepEqual(f(["slice:unlisted"], "x@nowhere"), { workstream: null, alsoIn: [] }, "nothing covers it: none, never guessed");
  assert.deepEqual(factsOf({ tags: [], sourceSession: "web-dev@shop" }, "web-dev@shop").team, "web@shop", "the seat whose work it is can be named");
  assert.equal(factsOf({ tags: [], destinationSession: "advisor@kernel" }).team, "advisor@kernel", "a seat with no dash is its own pod");
  assert.equal(factsOf({ tags: [], destinationSession: "maya@external", sourceSession: "pay-lead@shop" }).rig, "shop", "a card to a person: the seat that asked");
  assert.equal(factsOf({ tags: [], destinationSession: "human@mac-mini", sourceSession: "pay-lead@shop" }).rig, "shop", "the unattributed terminal person too");
  assert.equal(factsOf({ tags: [], destinationSession: "web-dev@site", sourceSession: "pay-lead@shop" }).rig, "site", "otherwise the seat doing it");
  // A Needs you card is addressed to a person: it's the asking seat's work, so a workstream covering that seat's rig or team files it,
  // as a team digest files the same row in the asking team's post.
  const card = factsOf({ tags: [], sourceSession: "lab-lead@shop", destinationSession: "owner@external" });
  assert.deepEqual([card.team, card.rig], ["lab@shop", "shop"]);
  assert.equal(streamsOf(card, [{ id: "lab", rigs: ["shop"] }]).workstream, "lab");
});

test("Needs you and Work file a row by the rule: its slice's workstream, others in alsoIn, and the code for its ref", async () => {
  const { requestContext } = await import("../server/places/lib/context.mjs");
  const cfg = cfgOf();
  assert.equal((await call(cfg, { p: "workstreams", body: { id: "payments", name: "Payments", code: "PAY", slices: ["refunds"] } })).code, 200);
  assert.equal((await call(cfg, { p: "workstreams", body: { id: "growth", name: "Growth", code: "GRO", rigs: ["shop"] } })).code, 200);
  _closeStores();
  const c = await requestContext({ viewer: MAYA, daemon, cfg });
  const row = (tags, dest = "maya@external") => ({ qitemId: "qitem-20261204-slice-test", state: "pending", tags, sourceSession: "booking-lead@shop", destinationSession: dest, body: "Can gift cards be refunded?", tsCreated: "2026-12-04T20:00:00Z", tsUpdated: "2026-12-04T20:00:00Z" });
  assert.equal(c.item(row(["slice:refunds", "mission:shop"]))?.workstream, "payments", "its slice's workstream");
  assert.equal(c.item(row(["slice:refunds", "workstream:growth"]))?.workstream, "growth", "a workstream tag wins");
  assert.equal(c.item(row(["slice:unlisted"]))?.workstream, "growth", "a card a shop seat asked: the shop rig's workstream, as that seat's post files it");
  assert.equal(c.item({ ...row(["slice:unlisted"]), sourceSession: "someone@elsewhere" })?.workstream, null, "nothing covers it: not linked, never guessed");
  const both = c.item(row(["slice:refunds"], "booking-dev@shop"));
  assert.deepEqual([both.workstream, both.alsoIn], ["payments", ["growth"]], "the slice first, the rig's workstream also");
  assert.equal(c.stream(c.item(row(["slice:refunds"])).workstream).code, "PAY", "so its ref uses the workstream's code");
});

test("behind a door, Ada signed in and viewing as Maya: the workstream records Ada as who made, edited and retired it, never Maya", async () => {
  const cfg = cfgOf();
  const ADA = { owner: true, name: "Maya", entityId: "maya", viewEntityId: "maya", people: [{ id: "maya", name: "Maya" }, { id: "ada", name: "Ada" }], actorEntityId: "ada", actorSession: null, actorLocal: false };
  assert.equal((await call(cfg, { p: "workstreams", body: { id: "launch", name: "Launch", code: "LCH", coordinator: "lead@team" }, viewer: ADA })).code, 200);
  assert.equal((await call(cfg, { p: "workstreams/edit", body: { id: "launch", name: "Launch week" }, viewer: ADA })).code, 200);
  const s = record(cfg).streams[0];
  assert.equal(s.createdBy ?? s.editedBy, "Ada"); assert.equal(s.editedBy, "Ada");
  // Someone admitted with no person here and no email: no name, never the viewed person.
  const NOBODY = { ...ADA, actorEntityId: null };
  assert.equal((await call(cfg, { p: "workstreams/edit", body: { id: "launch", name: "Launch two" }, viewer: NOBODY })).code, 200);
  assert.notEqual(record(cfg).streams[0].editedBy, "Maya");
});
