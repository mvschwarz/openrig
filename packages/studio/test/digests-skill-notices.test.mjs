// "Things finished" counted OpenRig's own setup notices. They're OpenRig's, whatever network tag they carry.
import test from "node:test";
import assert from "node:assert/strict";
import { systemRow } from "../../daemon/assets/plugins/openrig-core/skills/digests/scripts/digests.mjs";

test("OpenRig's own notices are never the team's work; a request that came through the network still is", () => {
  const notice = { qitemId: "qitem-network-instructions-abc", sourceSession: "daemon@kernel", destinationSession: "advisor@kernel",
    tags: ["openrig-notice:network-instructions", "network-binding:b1", "network-guidance-words:9f"], summary: "OpenRig: your standing instructions for the network Home" };
  assert.equal(systemRow(notice), true, "the standing-instructions notice, network-tagged");
  assert.equal(systemRow({ sourceSession: "advisor@kernel", tags: ["compaction", "restore-delivery", "attempt:1"] }), true, "a restore notice");
  assert.equal(systemRow({ sourceSession: "watchdog@system", tags: [] }), true, "a watchdog reminder (the Press's own included)");
  assert.equal(systemRow({ sourceSession: "daemon@kernel", tags: ["openrig-notice:guidance-changed"] }), true);
  assert.equal(systemRow({ sourceSession: "daemon@kernel", tags: ["network-hub-item:qitem-1", "network-binding:b1"] }), false, "a person's ask via the network");
  assert.equal(systemRow({ sourceSession: "builder@bakery", tags: ["workstream:menu"] }), false, "a teammate's work");
});

// One Press per network: a machine's own front page was written where no one reads it, while the network's Press had none. A machine
// whose Advisor is its network's default Advisor writes no front page of its own.
test("only a machine whose seat is its network's default Advisor stands its front page down; anything else writes it as before", async () => {
  const { networkBound, NETWORK_FRONT_PAGE } = await import("../../daemon/assets/plugins/openrig-core/skills/digests/scripts/digests.mjs");
  const st = (...bs) => () => ({ bindings: bs });
  const you = (map) => (id) => { if (!(id in map)) throw new Error("hub unreachable"); return { team: { you: map[id] } }; };
  assert.equal(networkBound(st({ id: "b1", state: "active" }), you({ b1: { defaultAdvisor: true } })), true, "the Advisor");
  assert.equal(networkBound(st({ id: "b1", state: "active" }), you({ b1: {} })), false, "on the network, not its Advisor");
  assert.equal(networkBound(st({ id: "b1", state: "active" }, { id: "b2", state: "active" }), you({ b2: { defaultAdvisor: true } })), true, "one of two bindings is");
  assert.equal(networkBound(st({ id: "b1", state: "revoked" }), you({ b1: { defaultAdvisor: true } })), false, "an ended binding");
  assert.equal(networkBound(st(), you({})), false);
  assert.equal(networkBound(() => { throw new Error("daemon down"); }, you({})), false, "unknown: the local page, as before");
  assert.equal(networkBound(st({ id: "b1", state: "active" }), you({})), false, "the hub unreadable: as before");
  assert.match(NETWORK_FRONT_PAGE, /network's daily check/);
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../../daemon/assets/plugins/openrig-core/skills/digests/scripts/digests.mjs", import.meta.url), "utf8");
  const guard = src.indexOf('const standDown = what === "front-page" && verb === "draft" && networkBound() ? NETWORK_FRONT_PAGE : null;');
  const postDraft = src.indexOf('if (what === "post" && verb === "draft")'), carries = src.indexOf("if (standDown) return say({ ...fp, standDown: true, why: standDown");
  const settle = src.indexOf("try { if (author) settleFrontPage(");
  assert.ok(guard >= 0 && postDraft >= 0 && carries >= 0 && settle >= 0, "each piece is there");
  assert.ok(guard < postDraft, "decided before any draft is made");
  assert.ok(settle < carries, "the network's Advisor keeps its daily front-page time too");
  const skill = fs.readFileSync(new URL("../../daemon/assets/plugins/openrig-core/skills/digests/SKILL.md", import.meta.url), "utf8");
  assert.match(skill, /\*\*`standDown`:\*\* this machine's Advisor is its network's default Advisor/);
  assert.match(skill, /the draft still carries this machine's `page`, `figures`, `needs` and\s+`sinceLastPost`/);
});
