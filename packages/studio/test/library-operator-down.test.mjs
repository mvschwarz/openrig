// Work's library says the Operator is down, never that it's reading, while the Operator's newest start failed or ended needing
// attention; when Core can't be read, it says Studio couldn't check, never down or reading. The Operator is found as "Not right?" finds
// it (Core's catalog names the kernel for the library's project, then the kernel's operator.agent seat), and the reason is the one Core
// recorded for that start (startupError), never an earlier start's. The actual server's plan reads and the actual page. Invented files
// and Core.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { toHtml } from "./browser/tpl-string.mjs";
import { makeRouter } from "../web/shell/router.mjs";
import work from "../web/places/work/index.mjs";
import { LWORDS, libraryHome, progressWords, firstLookTpl } from "../web/places/work/library.mjs";
import { handle, forgetCatalog, _forgetMissions } from "../server/places/work.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";

const R = makeRouter([work]), ctx = { href: R.href, api: async () => ({ ok: true }), go: () => {} };
const dirs = [];
// Work's catalog read and its served missions are kept between reads: each test, and each fake Core, starts fresh.
test.beforeEach(() => { forgetCatalog(); _forgetMissions(); });
test.afterEach(() => { _closeStores(); _resetAgents(); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

function library() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "library-down-")), data = fs.mkdtempSync(path.join(os.tmpdir(), "library-down-data-")); dirs.push(root, data);
  const files = {
    "projects/staff/project.yaml": "schema: openrig.project/v0alpha1\nkind: project\nmetadata:\n  id: staff\n  name: Your work\n",
    "projects/staff/SOURCES.md": "# Sources\n\n## Status\n\n12 of 48 sessions read.\n",
    "projects/staff/missions/orchard/SPEC.md": "---\nid: orchard\nintent: A neighbourhood newsletter.\n---\n\n# Mission — Orchard\n",
    "projects/staff/missions/orchard/mission.yaml": "schema: openrig.mission/v0alpha1\nmetadata:\n  id: orchard\ncomposition:\n  slices: []\n",
  };
  for (const [p, s] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true }); fs.writeFileSync(path.join(root, p), s); }
  return { daemon: "http://invented", dataDir: data, daemonId: `invented-${path.basename(root)}`, roots: { workspace: root } };
}
/** Core as Work sees it: its catalog names the kernel for the library's project, and the kernel's nodes, the Operator as given. A read
 *  given in `fail` answers as Core does when it can't be read. */
const core = (/** @type {any} */ operator, /** @type {{ catalog?: any, ps?: any, nodes?: any }} */ fail = {}) => async (/** @type {string} */ p) => {
  const u = new URL(p, "http://core");
  if (u.pathname === "/api/scopes/projects") return fail.catalog ?? { status: 200, body: { projects: [{ id: "staff", rigs: ["kernel"] }] } };
  if (u.pathname === "/api/ps") return fail.ps ?? { status: 200, body: [{ rigId: "r-kernel", rigName: "kernel" }] };
  if (u.pathname === "/api/rigs/r-kernel/nodes") return fail.nodes ?? { status: 200, body: [
    { logicalId: "advisor.lead", canonicalSessionName: "advisor-lead@kernel", nodeKind: "agent", startupStatus: "ready", storedStartupStatus: "ready", latestError: null },
    { logicalId: "operator.agent", canonicalSessionName: "operator-agent@kernel", nodeKind: "agent", ...operator }] };
  return { status: 200, body: [] };
};
async function read(/** @type {any} */ cfg, /** @type {string} */ q, /** @type {any} */ operator, /** @type {{ catalog?: any, ps?: any, nodes?: any }} */ fail = {}) {
  let body;
  await handle({ method: "GET", url: `http://x/api/places/work/plan?${q}` }, {}, { path: "/plan", viewer: { owner: true, entityId: "maya" }, cfg,
    json: (/** @type {any} */ _r, /** @type {any} */ _s, /** @type {any} */ b) => { body = b; return true; }, daemon: core(operator, fail) });
  return /** @type {any} */ (body);
}
const words = (/** @type {string} */ h) => h.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
const page = (/** @type {any} */ plan) => { let out = ""; libraryHome({}, { project: "staff" }, { items: [] }, plan, ctx, (_el, t) => { out = toHtml(t); }); return out; };

const REASON = "Startup requires attention: Claude is waiting for workspace trust approval";
// startupError is the current session's own failure (Core's node inventory); latestError can be an earlier start's.
const DOWN = { startupStatus: "attention_required", storedStartupStatus: "attention_required", latestError: REASON, startupError: REASON, latestErrorStage: "readiness_check" };

test("Work shows the Operator down, not reading, while its newest start ended needing attention, with the recorded reason", async () => {
  const cfg = library();
  const ms = await read(cfg, "project=staff&missions=1", DOWN);
  assert.equal(ms.ok, true, ms.why);
  assert.deepEqual(ms.library.status, { read: 12, total: 48, reading: true, line: "12 of 48 sessions read.", down: { why: `readiness check: ${REASON}` } });
  const h = page(ms), said = words(h);
  assert.match(said, /Orchard/, "the filed project is still listed");
  assert.ok(said.includes(`Your Operator is down: readiness check: ${REASON}. New items won't appear here until it's running again.`), said);
  assert.doesNotMatch(said, /reading your sessions|appear here in a minute/, "never that it's reading");
  assert.match(h, /<p class="lib-progress" role="status"><span class="or-dot bad"/);
  // A project's own page in the library says the same.
  const m = await read(cfg, "project=staff&mission=orchard", DOWN);
  assert.equal(m.ok, true, m.why);
  assert.deepEqual(m.mission.library.status.down, { why: `readiness check: ${REASON}` });
});

test("Work shows the Operator down when its newest start plainly failed too, with the recorded reason", async () => {
  const cfg = library();
  const failed = "Readiness timeout after 30s — harness did not become interactive: the pane returned to a shell";
  const ms = await read(cfg, "project=staff&missions=1", { startupStatus: "failed", storedStartupStatus: "failed", latestError: failed, startupError: failed, latestErrorStage: null });
  assert.deepEqual(ms.library.status.down, { why: failed });
  const said = words(page(ms));
  assert.ok(said.includes(`Your Operator is down: ${failed}. New items won't appear here until it's running again.`), said);
  assert.doesNotMatch(said, /reading your sessions/);
});

test("a ready Operator keeps the reading line, and a library whose Operator Core doesn't name changes nothing", async () => {
  const cfg = library();
  const ready = await read(cfg, "project=staff&missions=1", { startupStatus: "ready", storedStartupStatus: "ready", latestError: null });
  assert.equal("down" in ready.library.status, false);
  assert.equal("operatorUnread" in ready.library.status, false);
  assert.ok(words(page(ready)).includes("Your Operator is reading your sessions: 12 of 48 so far."));
  forgetCatalog(); _forgetMissions();
  let body;
  await handle({ method: "GET", url: "http://x/api/places/work/plan?project=staff&missions=1" }, {}, { path: "/plan", viewer: { owner: true, entityId: "maya" }, cfg,
    json: (/** @type {any} */ _r, /** @type {any} */ _s, /** @type {any} */ b) => { body = b; return true; },
    // Core's catalog lists the project with no rig: Core has been read, and it names no Operator for it.
    daemon: async (/** @type {string} */ p) => (new URL(p, "http://core").pathname === "/api/scopes/projects"
      ? { status: 200, body: { projects: [{ id: "staff", rigs: [] }] } } : { status: 200, body: [] }) });
  const status = /** @type {any} */ (body).library.status;
  assert.equal("down" in status || "operatorUnread" in status, false, "Core names no rig for the project: no Operator, so nothing is said about it");
});

test("when Core's catalog, rigs or nodes can't be read, Work shows no reading line and says it couldn't check the Operator, never that it's down", async () => {
  const cfg = library();
  for (const fail of [{ ps: { status: 503, body: null } }, { nodes: { status: 503, body: null } }]) {
    forgetCatalog(); _forgetMissions();
    const ms = await read(cfg, "project=staff&missions=1", DOWN, fail);
    assert.equal(ms.ok, true, ms.why);
    assert.deepEqual(ms.library.status, { read: 12, total: 48, reading: true, line: "12 of 48 sessions read.", operatorUnread: true }, JSON.stringify(fail));
    const h = page(ms), said = words(h);
    assert.ok(said.includes(LWORDS.unchecked), said);
    assert.equal(LWORDS.unchecked, "Studio couldn't check your Operator just now.");
    assert.doesNotMatch(said, /reading your sessions|appear here in a minute|is down/, "neither reading nor down");
    assert.match(h, /<p class="lib-progress" role="status"><span class="or-dot unknown"/);
  }
  // Core's catalog, which names the rig to check, unread before Studio has any copy of it: not checked either.
  forgetCatalog(); _forgetMissions();
  const noCatalog = await read(cfg, "project=staff&missions=1", DOWN, { catalog: { status: 503, body: null } });
  assert.equal(noCatalog.ok, true, noCatalog.why);
  assert.deepEqual(noCatalog.library.status, { read: 12, total: 48, reading: true, line: "12 of 48 sessions read.", operatorUnread: true }, "catalog unread");
  // Before any project is filed, that line alone.
  const first = words(toHtml(firstLookTpl({ read: 3, total: 48, reading: true, operatorUnread: true })));
  assert.ok(first.includes(LWORDS.unchecked), first);
  assert.doesNotMatch(first, /reading your sessions|in a minute/);
});

test("a catalog answer with no list Studio can read, or a project whose rigs Core couldn't read, is unchecked; a rig late in Core's list is still found", async () => {
  const cfg = library();
  for (const catalog of [
    { status: 200, body: null },   // Core answered with a body Studio couldn't read
    { status: 200, body: { projects: [{ id: "staff", rigs: null, rigsError: "Catalog rigs must be a list of rig names." }] } },
  ]) {
    forgetCatalog(); _forgetMissions();
    const ms = await read(cfg, "project=staff&missions=1", DOWN, { catalog });
    assert.equal(ms.ok, true, ms.why);
    assert.deepEqual(ms.library.status, { read: 12, total: 48, reading: true, line: "12 of 48 sessions read.", operatorUnread: true }, JSON.stringify(catalog));
  }
  // Core's rig list isn't capped: the project's rig after 60 others is the one checked.
  forgetCatalog(); _forgetMissions();
  const others = Array.from({ length: 60 }, (_, i) => ({ rigId: `r-${i}`, rigName: `a-team-${String(i).padStart(2, "0")}` }));
  const late = await read(cfg, "project=staff&missions=1", DOWN, { ps: { status: 200, body: [...others, { rigId: "r-kernel", rigName: "kernel" }] } });
  assert.deepEqual(late.library.status.down, { why: `readiness check: ${REASON}` });
  // More of the project's own rigs than one read checks: unchecked, never "no Operator".
  forgetCatalog(); _forgetMissions();
  const many = Array.from({ length: 51 }, (_, i) => `team-${i}`);
  const crowded = await read(cfg, "project=staff&missions=1", DOWN, { catalog: { status: 200, body: { projects: [{ id: "staff", rigs: many }] } },
    ps: { status: 200, body: many.map((name) => ({ rigId: `r-${name}`, rigName: name })) } });
  assert.equal(crowded.library.status.operatorUnread, true);
});

test("a project after the first 200 in Core's catalog is unchecked, never \"no Operator\"; missing from a complete catalog, nothing is said", async () => {
  const cfg = library();
  const others = (/** @type {number} */ n) => Array.from({ length: n }, (_, i) => ({ id: `other-${String(i).padStart(3, "0")}`, rigs: [] }));
  const staff = { id: "staff", rigs: ["kernel"] };
  // Core listed 201 projects and the library's is the 201st: Studio keeps 200, so it can't say this one has no Operator.
  const cut = await read(cfg, "project=staff&missions=1", DOWN, { catalog: { status: 200, body: { projects: [...others(200), staff] } } });
  assert.equal(cut.ok, true, cut.why);
  assert.deepEqual(cut.library.status, { read: 12, total: 48, reading: true, line: "12 of 48 sessions read.", operatorUnread: true });
  // The 200th is kept and checked.
  forgetCatalog(); _forgetMissions();
  const kept = await read(cfg, "project=staff&missions=1", DOWN, { catalog: { status: 200, body: { projects: [...others(199), staff] } } });
  assert.deepEqual(kept.library.status.down, { why: `readiness check: ${REASON}` });
  // A complete catalog without the project: Core names no Operator for it, so nothing is said about one.
  forgetCatalog(); _forgetMissions();
  const absent = await read(cfg, "project=staff&missions=1", DOWN, { catalog: { status: 200, body: { projects: others(200) } } });
  assert.equal(absent.ok, true, absent.why);
  assert.equal("down" in absent.library.status || "operatorUnread" in absent.library.status, false);
});

test("with no reason recorded, Work still says the Operator is down, and that the reason wasn't recorded", async () => {
  const cfg = library();
  const ms = await read(cfg, "project=staff&missions=1", { startupStatus: "attention_required", storedStartupStatus: "attention_required", latestError: null, startupError: null, latestErrorStage: null });
  assert.deepEqual(ms.library.status.down, { why: null });
  // A start that needs attention with no failure of its own (a restore's check) says the same, never an earlier start's error.
  forgetCatalog(); _forgetMissions();
  const earlier = await read(cfg, "project=staff&missions=1", { startupStatus: "attention_required", storedStartupStatus: "attention_required",
    latestError: "an earlier start's error", startupError: null, latestErrorStage: null });
  assert.deepEqual(earlier.library.status.down, { why: null });
  assert.equal(progressWords(ms.library.status), "Your Operator is down: the reason wasn't recorded. New items won't appear here until it's running again.");
  // Before any project is filed, the down line alone: never "starting" or "in a minute".
  const first = words(toHtml(firstLookTpl({ notStarted: true, down: { why: null } })));
  assert.ok(first.includes(LWORDS.down(null)), first);
  assert.doesNotMatch(first, /starting|in a minute/);
});
