// Work's library says the Operator is down, never that it's reading, while the Operator's newest start ended needing attention. The
// Operator is found as "Not right?" finds it (Core's catalog names the kernel for the library's project, then the kernel's operator.agent
// seat), and the reason is the one Core recorded for that start. The actual server's plan reads and the actual page. Invented files and Core.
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
/** Core as Work sees it: its catalog names the kernel for the library's project, and the kernel's nodes, the Operator as given. */
const core = (/** @type {any} */ operator) => async (/** @type {string} */ p) => {
  const u = new URL(p, "http://core");
  if (u.pathname === "/api/scopes/projects") return { status: 200, body: { projects: [{ id: "staff", rigs: ["kernel"] }] } };
  if (u.pathname === "/api/ps") return { status: 200, body: [{ rigId: "r-kernel", rigName: "kernel" }] };
  if (u.pathname === "/api/rigs/r-kernel/nodes") return { status: 200, body: [
    { logicalId: "advisor.lead", canonicalSessionName: "advisor-lead@kernel", nodeKind: "agent", startupStatus: "ready", storedStartupStatus: "ready", latestError: null },
    { logicalId: "operator.agent", canonicalSessionName: "operator-agent@kernel", nodeKind: "agent", ...operator }] };
  return { status: 200, body: [] };
};
async function read(/** @type {any} */ cfg, /** @type {string} */ q, /** @type {any} */ operator) {
  let body;
  await handle({ method: "GET", url: `http://x/api/places/work/plan?${q}` }, {}, { path: "/plan", viewer: { owner: true, entityId: "maya" }, cfg,
    json: (/** @type {any} */ _r, /** @type {any} */ _s, /** @type {any} */ b) => { body = b; return true; }, daemon: core(operator) });
  return /** @type {any} */ (body);
}
const words = (/** @type {string} */ h) => h.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
const page = (/** @type {any} */ plan) => { let out = ""; libraryHome({}, { project: "staff" }, { items: [] }, plan, ctx, (_el, t) => { out = toHtml(t); }); return out; };

const REASON = "Startup requires attention: Claude is waiting for workspace trust approval";
const DOWN = { startupStatus: "attention_required", storedStartupStatus: "attention_required", latestError: REASON, latestErrorStage: "readiness_check" };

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

test("a ready Operator keeps the reading line, and a library whose Operator Core doesn't name changes nothing", async () => {
  const cfg = library();
  const ready = await read(cfg, "project=staff&missions=1", { startupStatus: "ready", storedStartupStatus: "ready", latestError: null });
  assert.equal("down" in ready.library.status, false);
  assert.ok(words(page(ready)).includes("Your Operator is reading your sessions: 12 of 48 so far."));
  forgetCatalog(); _forgetMissions();
  let body;
  await handle({ method: "GET", url: "http://x/api/places/work/plan?project=staff&missions=1" }, {}, { path: "/plan", viewer: { owner: true, entityId: "maya" }, cfg,
    json: (/** @type {any} */ _r, /** @type {any} */ _s, /** @type {any} */ b) => { body = b; return true; }, daemon: async () => ({ status: 200, body: [] }) });
  assert.equal("down" in /** @type {any} */ (body).library.status, false, "Core names no rig for the project: no Operator, so nothing is said about it");
});

test("with no reason recorded, Work still says the Operator is down, and that the reason wasn't recorded", async () => {
  const cfg = library();
  const ms = await read(cfg, "project=staff&missions=1", { startupStatus: "attention_required", storedStartupStatus: "attention_required", latestError: null, latestErrorStage: null });
  assert.deepEqual(ms.library.status.down, { why: null });
  assert.equal(progressWords(ms.library.status), "Your Operator is down: the reason wasn't recorded. New items won't appear here until it's running again.");
  // Before any project is filed, the down line alone: never "starting" or "in a minute".
  const first = words(toHtml(firstLookTpl({ notStarted: true, down: { why: null } })));
  assert.ok(first.includes(LWORDS.down(null)), first);
  assert.doesNotMatch(first, /starting|in a minute/);
});
