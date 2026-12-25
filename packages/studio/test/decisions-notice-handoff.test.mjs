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
