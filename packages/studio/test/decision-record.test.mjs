// The decision record's one shape (server/places/lib/decision-record.mjs): what's written is what's read, nothing invalid is
// written, and a body that isn't a decision is never guessed at.
import test from "node:test";
import assert from "node:assert/strict";
import { decisionId, format, parse, validate, tagsOf, toApi, covers, ID_RE, SCHEMA } from "../server/places/lib/decision-record.mjs";

const AT = "2026-11-23T04:41:07.000Z";
const base = () => ({
  id: decisionId("Importer database: SQLite", AT), title: "Importer database: SQLite",
  decision: "SQLite for the importer.", reason: "People trying it locally need no setup. Production keeps Postgres.",
  kind: "standing", "decided-by": "Maya", "decided-by-id": "maya", at: AT, "asked-by": "dev-review@greystone",
  path: ["dev-review@greystone", "dev-build@greystone"], source: "qitem-20261123044100-abcdef12", project: "importer", rig: "greystone",
  words: "Use SQLite for the importer; keep Postgres in production.",
});

test("an id is readable, UTC and built from the title's subject", () => {
  assert.equal(decisionId("Importer database: SQLite", AT), "decision-20261123-0441-importer-database");
  assert.equal(decisionId("v0.4 release notes: publish", "2026-11-23T23:59:00Z"), "decision-20261123-2359-v0-4-release-notes");
  assert.equal(decisionId("Café ünïcode: yes", AT), "decision-20261123-0441-cafe-unicode");
  assert.equal(decisionId(":::", AT), "decision-20261123-0441-decision");
  assert.match(decisionId("a".repeat(300), AT), ID_RE);
});

test("format then parse gives back the same record, words included", () => {
  const body = format(base());
  // An agent reads it with JSON.parse alone: the schema and the API's own field names.
  const j = JSON.parse(body);
  assert.equal(j.schema, SCHEMA);
  assert.equal(j.id, "decision-20261123-0441-importer-database");
  assert.equal(j.decidedBy.name, "Maya");
  const p = parse(body);
  assert.equal(p.ok, true, p.why);
  assert.deepEqual(toApi(p.rec), {
    id: "decision-20261123-0441-importer-database", title: "Importer database: SQLite", decision: "SQLite for the importer.",
    reason: "People trying it locally need no setup. Production keeps Postgres.", kind: "standing",
    decidedBy: { name: "Maya", entityId: "maya" }, at: AT, askedBy: "dev-review@greystone",
    path: ["dev-review@greystone", "dev-build@greystone"], source: { qitemId: "qitem-20261123044100-abcdef12" },
    scope: { project: "importer", rig: "greystone" }, words: "Use SQLite for the importer; keep Postgres in production.",
  });
});

test("multi-line values fold to one line; the person's words keep their lines", () => {
  const body = format({ ...base(), decision: "SQLite\nfor the importer.", words: "line one\n\nline three" });
  const p = parse(body);
  assert.equal(p.rec.decision, "SQLite for the importer.");
  assert.equal(p.rec.words, "line one\n\nline three");
  assert.equal(parse(format({ ...base(), words: "a\n---\nb" })).rec.words, "a\n---\nb");
});

test("nothing invalid is written: each required field and each rule refuses", () => {
  for (const k of ["id", "title", "decision", "kind", "decided-by", "at"]) {
    const r = { ...base() }; delete r[k];
    assert.equal(validate(r).ok, false, k);
    assert.throws(() => format(r), /not a valid decision/);
  }
  const bad = [
    { id: "decision-2026-x" }, { kind: "forever" }, { at: "yesterday" }, { until: "soon" }, { source: "no spaces allowed" },
    { "asked-by": "not an address" }, { path: ["ok@rig", "nope"] }, { slice: "04-database" /* no mission */ },
    { replaces: "decision-20261123-0441-importer-database" /* itself */ }, { title: "x".repeat(121) }, { words: "w".repeat(4001) },
  ];
  for (const b of bad) assert.equal(validate({ ...base(), ...b }).ok, false, JSON.stringify(b).slice(0, 60));
});

test("a body that isn't a v1 decision is refused, not guessed", () => {
  assert.equal(parse("just a note").ok, false);
  assert.equal(parse(JSON.stringify({ schema: "openrig.decision/v2", id: "x" })).ok, false);
  assert.equal(parse(JSON.stringify({ title: "no schema" })).ok, false);
  assert.equal(parse(null).ok, false);
  // A v1 body missing a required key is refused by the same validation the writer runs.
  assert.equal(parse(JSON.stringify({ schema: SCHEMA, id: "decision-20261123-0441-x", title: "T" })).ok, false);
});

test("an unknown key from a later version is ignored, not an error", () => {
  const body = JSON.stringify({ ...JSON.parse(format(base())), futureKey: "whatever" });
  assert.equal(parse(body).ok, true);
});

test("tags name the kind, the deepest work node and the rig", () => {
  assert.deepEqual(tagsOf(validate(base()).rec), ["decision", "standing", "scope:importer", "rig:greystone"]);
  const deep = validate({ ...base(), mission: "mission-x", slice: "04-database", kind: "one-time", replaces: "decision-20261122-0101-old" }).rec;
  assert.deepEqual(tagsOf(deep), ["decision", "one-time", "scope:importer/mission-x/04-database", "rig:greystone", "replaces:decision-20261122-0101-old"]);
});

test("a decision covers its node and everything under it; a rig-only one covers that rig", () => {
  const proj = { project: "importer" }, mis = { project: "importer", mission: "m1" }, rigOnly = { rig: "greystone" };
  assert.equal(covers(proj, { project: "importer", mission: "m1", slice: "s1" }), true);
  assert.equal(covers(mis, { project: "importer", mission: "m1", slice: "s9" }), true);
  assert.equal(covers(mis, { project: "importer", mission: "m2" }), false);
  assert.equal(covers(mis, { project: "importer" }), false, "a mission's decision doesn't cover the whole project");
  assert.equal(covers(proj, { project: "other" }), false);
  assert.equal(covers(rigOnly, { rig: "greystone", project: "x" }), true);
  assert.equal(covers(rigOnly, { rig: "other" }), false);
  assert.equal(covers({}, { rig: "greystone" }), false);
});

// A network's decision (a person said it in their chat; the connector copies the network's record into the stream with scope.network)
// covers the work that network sent this machine, and nothing else: work from no network, or from another, isn't settled by it.
test("a network's decision covers that network's work only, and its record keeps the network", () => {
  const body = JSON.stringify({ schema: SCHEMA, id: "decision-20261225-1002-refund-window", title: "Refund window", decision: "Keep it at 30 days",
    reason: null, kind: "standing", decidedBy: { name: "Avery", entityId: "con_avery" }, at: "2026-12-25T10:02:00.000Z",
    scope: { network: "net_harbor" }, source: { network: "net_harbor", via: "chat", app: null }, words: null });
  const p = parse(body);
  assert.equal(p.ok, true, p.why);
  const scope = toApi(p.rec).scope;
  assert.deepEqual(scope, { network: "net_harbor" });
  assert.equal(covers(scope, { network: "net_harbor", rig: "greystone" }), true);
  assert.equal(covers(scope, { network: "net_harbor", project: "importer", rig: "greystone" }), true);
  assert.equal(covers(scope, { network: "net_other", rig: "greystone" }), false);
  assert.equal(covers(scope, { rig: "greystone", project: "importer" }), false, "work from no network isn't settled by a network's decision");
  // A network and a node together: both must hold.
  assert.equal(covers({ network: "net_harbor", project: "importer" }, { network: "net_harbor", project: "importer" }), true);
  assert.equal(covers({ network: "net_harbor", project: "importer" }, { project: "importer" }), false);
  assert.equal(covers({ network: "net_harbor", project: "importer" }, { network: "net_harbor", project: "billing" }), false);
  assert.equal(validate({ ...base(), network: "not a name" }).ok, false);
});

// What real agents wrote.
test("an asker's proposal: on its own line, inline in a one-line body, or a topic the answer completes", async () => {
  const { proposalOf } = await import("../server/places/lib/decision-record.mjs");
  assert.deepEqual(proposalOf("Which DB?\nDecision title: Importer database: SQLite\nStanding: yes"), { title: "Importer database: SQLite", kind: "standing" });
  assert.deepEqual(proposalOf("Options A or B. My pick: B. Decision title: Importer database: SQLite. Standing: yes"), { title: "Importer database: SQLite", kind: "standing" });
  assert.deepEqual(proposalOf("… a placeholder. Decision title: Importer retry policy: <attempts> tries, <wait> backoff. Standing: yes"), { title: "Importer retry policy", kind: "standing", topicOnly: true });
  assert.deepEqual(proposalOf("Decision title: Importer retry policy\nStanding: no"), { title: "Importer retry policy", kind: "one-time", topicOnly: true });
  assert.deepEqual(proposalOf("No proposal here. The decision title is up to you."), { title: null, kind: null });
});

// The ask's area and the reach within it.
import { reachScope, reachesIn, reachOf, areaKey, areaOf, defaultReach } from "../server/places/lib/decision-record.mjs";
test("a reach within the ask's area; asked-in round-trips; a mission with no project is an area", () => {
  const area = { project: "p", mission: "m", slice: "s" };
  assert.deepEqual(reachScope(area, "mission"), { project: "p", mission: "m" });
  assert.deepEqual(reachScope(area, "slice"), area);
  assert.deepEqual(reachScope(area, "project"), { project: "p" });
  assert.deepEqual(reachScope({ project: "p" }, "slice"), { project: "p" }, "a level the area lacks gives the nearest it has");
  // A kernel's ask: a mission and slice, no project. The mission is the widest level it has.
  assert.deepEqual(reachScope({ mission: "m", slice: "s" }, "project"), { mission: "m" });
  assert.deepEqual(reachScope({ mission: "m", slice: "s" }, "mission"), { mission: "m" });
  assert.deepEqual(reachScope({ mission: "m", slice: "s" }, "slice"), { mission: "m", slice: "s" });
  assert.deepEqual(reachScope({}, "mission"), {});
  assert.deepEqual(reachesIn({ mission: "m", slice: "s" }), ["slice", "mission"]);
  assert.equal(defaultReach({ mission: "m", slice: "s" }), "mission"); assert.equal(defaultReach({ project: "p" }), "project"); assert.equal(defaultReach({}), "rig");
  assert.deepEqual(reachesIn(area), ["slice", "mission", "project"]);
  assert.deepEqual(reachesIn({ project: "p" }), ["project"]);
  assert.deepEqual(reachesIn({ mission: "m" }), ["mission"]); assert.deepEqual(reachesIn({}), []);
  assert.equal(reachOf({ project: "p", mission: "m" }), "mission"); assert.equal(reachOf({ rig: "r" }), null);
  assert.equal(areaKey(area), "p/m/s"); assert.deepEqual(areaOf("p/m"), { project: "p", mission: "m" }); assert.equal(areaKey({ mission: "m" }), "/m"); assert.equal(areaKey({ mission: "m", slice: "s" }), "/m/s"); assert.deepEqual(areaOf("/m/s"), { mission: "m", slice: "s" }); assert.equal(areaKey({ slice: "s" }), undefined);
  const rec = { id: "decision-20261123-0441-importer-database", title: "T: x", decision: "x", kind: "standing", "decided-by": "Maya", at: "2026-11-23T04:41:00.000Z", project: "p", mission: "m", "asked-in": "p/m/s" };
  const back = parse(format(rec));
  assert.equal(back.ok, true); assert.equal(back.rec["asked-in"], "p/m/s");
  assert.equal(validate({ ...rec, "asked-in": "p/../s" }).ok, false);
  const kernel = parse(format({ ...rec, project: undefined, "asked-in": "/m/s" }));
  assert.equal(kernel.ok, true); assert.deepEqual(toApi(kernel.rec).askedIn, { mission: "m", slice: "s" });
  assert.equal(validate({ ...rec, "asked-in": "/" }).ok, false); assert.equal(validate({ ...rec, "asked-in": "//s" }).ok, false);
});

// A network and a rig together: both hold, as a network and a project do (a combined scope can be written by any local writer).
// A network's id is the binding's (one word of up to 200 characters, any punctuation), kept exactly as the connector copies it.
test("a network's decision that also names a rig covers only that rig's work from the network; any binding id is a network", () => {
  assert.equal(covers({ network: "net_harbor", project: "importer", rig: "greystone" }, { network: "net_harbor", project: "importer", rig: "bakery" }), false);
  assert.equal(covers({ network: "net_harbor", project: "importer", rig: "greystone" }, { network: "net_harbor", project: "importer", rig: "greystone" }), true);
  assert.equal(covers({ network: "net_harbor", rig: "greystone" }, { network: "net_harbor", rig: "bakery" }), false);
  // Without a network, unchanged: a work node decides, and a rig is the fallback area.
  assert.equal(covers({ project: "importer", rig: "greystone" }, { project: "importer", rig: "bakery" }), true);
  for (const id of ["net:harbor", "net/harbor+1", "n".repeat(200)]) {
    const v = validate({ ...base(), network: id });
    assert.equal(v.ok, true, `${id}: ${v.why}`); assert.equal(toApi(v.rec).scope.network, id);
  }
  for (const id of ["two words", "n".repeat(201)]) assert.equal(validate({ ...base(), network: id }).ok, false);
});
