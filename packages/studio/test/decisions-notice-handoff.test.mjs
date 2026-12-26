// A decision's change notice reaches the seat holding the work now: a cited row handed on since is followed to its open successor,
// whose owner is told (the work done under the old version came with it). Names are invented.
import test from "node:test";
import assert from "node:assert/strict";
import { noticeCiters } from "../server/places/lib/decisions.mjs";

function fakeDaemon(rows) {
  const posts = [];
  const d = async (path) => {
    const id = decodeURIComponent(path.replace("/api/queue/", ""));
    return rows[id] ? { status: 200, body: { qitemId: id, ...rows[id] } } : { status: 404, body: null };
  };
  d.post = async (path, body) => { posts.push({ path, body }); return { status: 201, body: {} }; };
  return { d, posts };
}

test("a cited row handed on since: its open successor's owner is told, once, and the row that handed it on isn't", async () => {
  const { d, posts } = fakeDaemon({
    // Core's shape: handedOffTo and closureTarget name the seat; the face's successors name the row.
    "qitem-a": { state: "handed-off", handedOffTo: "dev-qa@bakery", closureTarget: "dev-qa@bakery", destinationSession: "dev-build@bakery", summary: "Booking page",
      successors: [{ qitemId: "qitem-b", destinationSession: "dev-qa@bakery", state: "done", via: "handedOffFrom" }] },
    "qitem-b": { state: "done", closureReason: "handed_off_to", closureTarget: "dev-review@bakery", destinationSession: "dev-qa@bakery",
      successors: [{ qitemId: "qitem-c", destinationSession: "dev-review@bakery", state: "in-progress", via: "handedOffFrom" }] },
    "qitem-c": { state: "in-progress", destinationSession: "dev-review@bakery", summary: "Booking page", tags: ["mission:m1"] },
    "qitem-d": { state: "in-progress", destinationSession: "dev-build@bakery", summary: "Classes page" },
  });
  const r = await noticeCiters(d, [{ qitemId: "qitem-a" }, { qitemId: "qitem-c" }, { qitemId: "qitem-d" }], "Pages: one file.", "owner@external", "op", "Decision changed: Pages");
  const notices = posts.filter((p) => p.path === "/api/queue/create").map((p) => p.body);
  assert.deepEqual(notices.map((n) => n.destinationSession), ["dev-review@bakery", "dev-build@bakery"]);
  assert.match(notices[0].body, /Your open row qitem-c \("Booking page"\) carries work handed on from qitem-a, which cited it\./);
  assert.match(notices[1].body, /Your open row qitem-d \("Classes page"\) cited it\./);
  assert.deepEqual(r, { told: 2, missed: 0 });
});

test("a cited row superseded since (canceled, closure reason superseded): its open replacement's owner is told", async () => {
  const { d, posts } = fakeDaemon({
    "qitem-a": { state: "canceled", closureReason: "superseded", closureTarget: "qitem-b", destinationSession: "dev-build@bakery", summary: "Booking page",
      successors: [{ qitemId: "qitem-b", destinationSession: "dev-build@bakery", state: "in-progress", via: "closureTarget" }] },
    "qitem-b": { state: "in-progress", destinationSession: "dev-build@bakery", summary: "Booking page, again" },
  });
  const r = await noticeCiters(d, [{ qitemId: "qitem-a" }], "Pages: one file.", "owner@external", "op", "Decision changed: Pages");
  const notices = posts.filter((p) => p.path === "/api/queue/create").map((p) => p.body);
  assert.equal(notices.length, 1);
  assert.match(notices[0].body, /Your open row qitem-b \("Booking page, again"\) carries work handed on from qitem-a, which cited it\./);
  assert.deepEqual(r, { told: 1, missed: 0 });
});

// Two Changes at once each write a replacement; the Change route keeps the first written and archives the rival. Its status read agrees.
import { derive } from "../server/places/lib/decisions.mjs";
import { parse, format } from "../server/places/lib/decision-record.mjs";
test("the first replacement written stands: a later rival is never the successor", () => {
  const r = (id, o = {}) => parse(format({ id, title: "CI: x", decision: "x", kind: "standing", "decided-by": "Maya", at: "2026-11-23T05:00:00.000Z", project: "p", ...o })).rec;
  const old = r("decision-20261123-0400-ci"), first = r("decision-20261123-0500-ci", { replaces: old.id }), rival = r("decision-20261123-0501-ci", { replaces: old.id });
  const map = derive([{ rec: old, archivedAt: "x" }, { rec: first, archivedAt: null }, { rec: rival, archivedAt: "y" }]);
  assert.equal(map.get(old.id).replacedBy, first.id);
  assert.equal(map.get(rival.id).status, "retired");
});

test("a row that couldn't be read is counted as not told, and another citation reaching it is still tried", async () => {
  let fails = 1;
  const { d: base, posts } = fakeDaemon({
    "qitem-a": { state: "handed-off", destinationSession: "dev-build@bakery", successors: [{ qitemId: "qitem-c", destinationSession: "dev-review@bakery", state: "in-progress", via: "handedOffFrom" }] },
    "qitem-c": { state: "in-progress", destinationSession: "dev-review@bakery", summary: "Booking page" },
  });
  // The first read of qitem-c fails; the next one (through the second citation) succeeds.
  const d = Object.assign(async (p) => (p.endsWith("qitem-c") && fails-- > 0 ? { status: 503, body: null } : base(p)), { post: base.post });
  const r = await noticeCiters(d, [{ qitemId: "qitem-a" }, { qitemId: "qitem-c" }], "Pages: one file.", "owner@external", "op", "Decision changed: Pages");
  assert.deepEqual(posts.filter((p) => p.path === "/api/queue/create").map((p) => p.body.destinationSession), ["dev-review@bakery"]);
  assert.deepEqual(r, { told: 1, missed: 0 });
  // Unreadable every time: one row not told, counted once.
  const { d: gone } = fakeDaemon({});
  assert.deepEqual(await noticeCiters(gone, [{ qitemId: "qitem-x" }, { qitemId: "qitem-x" }], "t", "owner@external", "op"), { told: 0, missed: 1 });
});
