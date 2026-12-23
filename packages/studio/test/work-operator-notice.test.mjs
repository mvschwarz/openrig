// OpenRig's notices to its operator agent ("OpenRig: your guidance has just changed.", "OpenRig: Studio has moved.") are OpenRig's
// bookkeeping, not work: Work folds them, and Latest (Work's, and Home's Today, which reads it) leaves them out. Known by Core's own
// markers, never a title alone: from daemon@kernel AND either Core's notice tag (exact key) or, for rows written before the tag, the
// operator as destination AND the exact line. Anything else stays work.
import test from "node:test";
import assert from "node:assert/strict";
import { workBookkeeping } from "../server/places/lib/housekeeping.mjs";
import { handle } from "../server/places/work.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";
test.afterEach(() => { _closeStores(); _resetAgents(); });

const GUIDANCE = "OpenRig: your guidance has just changed.", MOVED = "OpenRig: Studio has moved.";
const row = (/** @type {any} */ over) => ({ qitemId: "qitem-20261211120000-0123456789abcdef", state: "done", sourceSession: "daemon@kernel", destinationSession: "operator-agent@kernel", tags: [], summary: GUIDANCE, ...over });

test("Core's notices: tagged (any wording), and the older untagged ones by the operator and the exact line", () => {
  assert.equal(workBookkeeping(row({ tags: ["openrig-notice:guidance-changed"], summary: "OpenRig: your guidance changed (reworded)." })), "operator-notice");
  assert.equal(workBookkeeping(row({ tags: ["openrig-notice:studio-moved"], summary: "Studio moved to a new address.", destinationSession: "lead@team" })), "operator-notice", "the tag alone with the sender");
  assert.equal(workBookkeeping(row({})), "operator-notice", "untagged: the guidance line to the operator");
  assert.equal(workBookkeeping(row({ summary: MOVED })), "operator-notice", "untagged: the Studio line to the operator");
});

test("a connected seat's standing instructions for its network, from OpenRig, are its own to read, not work: every marker agreeing", () => {
  const notice = (/** @type {any} */ over) => ({ qitemId: "qitem-network-instructions-0123456789abcdef-89abcdef", state: "pending", sourceSession: "daemon@kernel",
    destinationSession: "dev-lead@team", tags: ["openrig-notice:network-instructions", "network-binding:netb-00000000000000000001"],
    summary: "OpenRig: your standing instructions for the network Acme (acme)", ...over });
  assert.equal(workBookkeeping(notice({})), "network-instructions");
  assert.equal(workBookkeeping(notice({ sourceSession: "dev-build@team" })), null, "not from daemon@kernel");
  assert.equal(workBookkeeping(notice({ tags: [] })), null, "untagged");
  assert.equal(workBookkeeping(notice({ qitemId: "qitem-network-instructions-0123" })), null, "an id of another shape");
});

test("what stays work: another line, another sender, another destination, another tag", () => {
  assert.equal(workBookkeeping(row({ summary: "Please restart the network module." })), null, "a real request from daemon@kernel to the operator");
  for (const from of ["maya@external", "dev-build@team"]) assert.equal(workBookkeeping(row({ sourceSession: from })), null, `the same line from ${from}`);
  assert.equal(workBookkeeping(row({ destinationSession: "lead@team" })), null, "the same line, untagged, to someone else");
  assert.equal(workBookkeeping(row({ sourceSession: "dev-build@team", tags: ["openrig-notice:guidance-changed"] })), null, "the tag, not from daemon@kernel");
  for (const tag of ["openrig-notice:other", "openrig-notice:guidance-changed-later", "openrig-notice", "roster-ready"])
    assert.equal(workBookkeeping(row({ tags: [tag], summary: "Something else" })), null, `daemon@kernel with ${tag}: never a prefix`);
  assert.equal(workBookkeeping(row({ summary: `${GUIDANCE} ` })), null, "the exact line only");
});

test("Latest (Work's, and Home's Today through it) leaves the notices out and keeps the work beside them", async () => {
  const rows = [row({ qitemId: "qitem-20261211120000-aaaaaaaaaaaaaaaa", tsUpdated: "2026-12-11T12:00:00Z" }),
    row({ qitemId: "qitem-20261211110000-bbbbbbbbbbbbbbbb", summary: MOVED, tags: ["openrig-notice:studio-moved"], tsUpdated: "2026-12-11T11:00:00Z" }),
    row({ qitemId: "qitem-20261211100000-cccccccccccccccc", summary: "Ship the release", sourceSession: "lead@team", destinationSession: "dev-build@team", tsUpdated: "2026-12-11T10:00:00Z" })];
  let body;
  await handle({ method: "GET", url: "http://x/api/places/work/latest" }, {}, { path: "/latest", viewer: { owner: true, entityId: "maya" }, cfg: { daemon: "http://invented", roots: {} },
    json: (/** @type {any} */ _r, /** @type {any} */ _s, /** @type {any} */ b) => { body = b; return true; },
    daemon: async (/** @type {string} */ p) => { const u = new URL(p, "http://fake");
      if (u.pathname === "/api/queue/list") return { status: 200, body: u.searchParams.get("state") ? rows : [] };
      if (/\/transitions$/.test(u.pathname)) return { status: 200, body: [] };
      return { status: 404, body: null }; } });
  assert.equal(/** @type {any} */ (body).ok, true);
  assert.deepEqual(/** @type {any} */ (body).items.map((/** @type {any} */ i) => i.title), ["Ship the release"]);
});
