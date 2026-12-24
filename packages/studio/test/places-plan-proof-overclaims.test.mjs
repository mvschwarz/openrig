// The Work reader: each counter-record below once let the page claim
// more than its records establish. Run: node --test test/places-plan-proof-overclaims.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseSpec, parseProof, derive } from "../server/places/lib/planproof.mjs";
import { handle as work, findMission } from "../server/places/work.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";
import { fakeEl, toHtml as htmlString } from './browser/tpl-string.mjs';   // Work draws with lit-html; this keeps its HTML as text

const spec = (req, extra = "") => `# Slice\n\n## Requirements\n- **R1.** ${req} *Observable:* seen.\n${extra}`;
const done = { id: "x", title: "x", open: false, state: "done", assignee: { kind: "agent" }, gates: [] };

test("1: a Proven section carrying a what-change is checked before it counts (never Done on an incompatible promise)", () => {
  const p = parseProof("## R1\nVerdict: Proven\nEvidence: proof/a.png\nHow: seen.\nChange:\n- kind: what\n- was: Never crop photos.\n- to: Crop photos.\n- why: faster\n");
  const d = derive(parseSpec(spec("Never crop photos.")), p, [done]);
  assert.equal(d.rows[0].applicabilityUnknown, true, "the recorded current promise isn't SPEC's wording: shown, not counted finished");
  assert.notEqual(d.stage.key, "done");
  const agreedless = parseProof("## R1\nVerdict: Proven\nEvidence: proof/a.png\nHow: seen.\nChange:\n- kind: what\n- was: Crop photos.\n- to: Never crop photos.\n- why: owner asked\n");
  const d2 = derive(parseSpec(spec("Never crop photos.")), agreedless, [done]);
  assert.deepEqual(d2.unagreed, ["R1"], "a what-change on a Proven verdict still needs its authority");
  assert.notEqual(d2.stage.key, "done");
});

test("2: promise comparison keeps operators, signs and units", () => {
  const p = parseProof("## R1\nVerdict: Changed\nChange:\n- kind: what\n- was: Latency under 1 s.\n- to: Latency ≥ 200 ms.\n- why: x\n- agreed: Maya\nNow: Proven\nEvidence: proof/a.png\nHow: measured.\n");
  assert.equal(derive(parseSpec(spec("Latency ≤ 200 ms.")), p, [done]).stage.key, "done", "one complete what-change with Now: Proven is the author's recorded applicability claim; Studio compares no text");
  assert.equal(derive(parseSpec(spec("Latency ≥ 200 ms.")), p, [done]).stage.key, "done", "no text equality either way");
  assert.equal(derive(parseSpec(spec("Latency ≥ 200 ms.")), p, [done]).rows[0].status, "changed-proven", "the per-R claim still shows as recorded");
  assert.equal(derive(parseSpec(spec("Return `2*3`.")), parseProof("## R1\nVerdict: Changed\nChange:\n- kind: what\n- was: x\n- to: Return `23`.\n- why: y\n- agreed: M\nNow: Proven\nEvidence: proof/a.png\nHow: z.\n"), [done]).stage.key, "done", "no text is compared or normalized: the recorded Now claim is the author's");
  assert.equal(derive(parseSpec(spec("Keep whole photos.")), parseProof("## R1\nVerdict: Proven\nEvidence: proof/a.png\nHow: z.\nChange:\n- kind: how\n- was: grid\n- to: flexbox\n- why: simpler layout\n"), [done]).stage.key, "done", "a how-change's to isn't compared with the promise");
  assert.equal(derive(parseSpec(spec("Keep whole photos.")), parseProof("## R1\nVerdict: Proven\nEvidence: proof/a.png\nHow: z.\nChange:\n- kind: what\n- was: Keep whole photos.\n- to: Crop photos.\n- why: w\nChange:\n- kind: what\n- was: a\n- to: b\n- why: v\n"), [done]).rows[0].status, "unknown", "a second what-change is a contradiction, never last-wins");
  // Uniqueness is for kind: what only; a how-change beside it is valid and never decides the verdict.
  assert.notEqual(derive(parseSpec(spec("Keep whole photos.")), parseProof("## R1\nVerdict: Proven\nEvidence: proof/a.png\nHow: z.\nChange:\n- kind: what\n- was: Keep whole photos.\n- to: Crop photos.\n- why: w\nChange:\n- kind: how\n- why: v\n"), [done]).rows[0].status, "unknown", "what + how is valid");
});

// ---- the place server ----
let dirs = [];
test.afterEach(() => { _closeStores(); _resetAgents(); for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); dirs = []; });
function tree(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "plan-overclaims-")); dirs.push(root);
  if (Object.keys(files).some(p => p.startsWith("missions/") && String(files[p]).startsWith("composition:"))) files = { "project.yaml": "schema: openrig.project/v0alpha1\nmetadata:\n  id: alpha\n", ...files };
  files = Object.fromEntries(Object.entries(files).map(([p,t]) => [p, p.startsWith("missions/") && p.endsWith("/mission.yaml") && t.startsWith("composition:") ? "schema: openrig.mission/v0alpha1\nmetadata:\n  id: M.1\n" + t : t]));
  for (const [p, t] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true }); fs.writeFileSync(path.join(root, p), t); }
  return { daemon: "http://fake", dataDir: path.join(root, ".data"), daemonId: "daemon-test-01", roots: { work: root }, lead: "lead@nw" };
}
const PROVEN = "## R1\nVerdict: Proven\nEvidence: proof/a.png\nHow: seen.\n";
const sliceFiles = (m, k, extraSpec = "") => ({ [`${m}/slices/${k}/SPEC.md`]: "---\nid: S." + k + "\n---\n" + spec("Works.", extraSpec), [`${m}/slices/${k}/PROOF.md`]: PROVEN, [`${m}/slices/${k}/proof/a.png`]: "png" });
const daemonOf = (rows) => async (p) => {
  const u = new URL(p, "http://d");
  if (u.pathname === "/api/rigs") return { status: 200, body: [] };
  if (u.pathname === "/api/queue/list") { let out = rows; for (const t of u.searchParams.getAll("tag")) out = out.filter((r) => (r.tags ?? []).includes(t)); return { status: 200, body: out }; }
  return { status: 404, body: null };
};
async function get(url, cfg, rows = []) {
  const r = { code: 0, body: null };
  await work({ method: "GET", url }, {}, { path: new URL(url, "http://x").pathname.replace(/^\/api\/places\/work/, ""), viewer: { owner: true, name: "Maya", entityId: "maya" },
    daemon: typeof rows === "function" ? rows : daemonOf(rows), json: (_res, code, body) => { r.code = code; r.body = body; return true; }, cfg });
  return r;
}
const row = (id, state, tags) => ({ qitemId: id, summary: id, state, destinationSession: "qa@nw", tags: tags.some(t => t.startsWith("project:")) ? tags : ["project:alpha", ...tags], tsUpdated: "2026-11-15T00:00:00Z" });

test("3: an item bound to two slices keeps both bindings (its open gate holds the second slice too)", async () => {
  const cfg = tree({ "missions/m/mission.yaml": "composition:\n  slices:\n    - ref: slices/a/slice.yaml\n    - ref: slices/b/slice.yaml\n", ...sliceFiles("missions/m", "a"), ...sliceFiles("missions/m", "b"),
    "missions/m/slices/a/slice.yaml": "kind: slice\n", "missions/m/slices/b/slice.yaml": "kind: slice\n" });
  const r = await get("http://x/api/places/work/plan?mission=m", cfg, [row("qitem-20261115000000-aaaaaaaa", "in-progress", ["mission:m", "slice:a", "slice:b", "gate:qa"])]);
  assert.equal(r.body.ok, true, r.body.why);
  assert.deepEqual(r.body.slices.map((s) => s.stage.key), ["review", "review"]);
});

test("4: a requested project narrows even a single mission folder", async () => {
  const cfg = tree({ ...sliceFiles("beta/missions/photos", "a"), "beta/missions/photos/mission.yaml": "composition:\n  slices:\n    - ref: slices/a/slice.yaml\n", "beta/missions/photos/slices/a/slice.yaml": "kind: slice\n" });
  const r = await get("http://x/api/places/work/plan?mission=photos&project=alpha", cfg);
  assert.equal(r.body.ok, false); assert.equal(r.body.notFound, true, "beta's proof is never paired with alpha's work");
});

test("5: an unreadable row or an unknown state leaves completion Not known", async () => {
  const cfg = tree({ ...sliceFiles("missions/m", "a"), "missions/m/mission.yaml": "composition:\n  slices:\n    - ref: slices/a/slice.yaml\n", "missions/m/slices/a/slice.yaml": "kind: slice\n" });
  const odd = await get("http://x/api/places/work/plan?mission=m", cfg, [row("qitem-20261115000000-aaaaaaaa", "mystery", ["mission:m", "slice:a"])]);
  assert.equal(odd.body.slices[0].stage.key, "unknown");
  const bad = await get("http://x/api/places/work/plan?mission=m", cfg, [{ qitemId: 7, tags: ["mission:m", "slice:a"] }]);
  assert.equal(bad.body.slices[0].stage.key, "unknown"); assert.match(bad.body.itemsWhy, /couldn't be read/);
  assert.equal((await get("http://x/api/places/work/plan?mission=m", cfg, [row("qitem-20261115000000-aaaaaaaa", "done", ["mission:m", "slice:a"])])).body.slices[0].stage.key, "done");
});

test("6: a slice is found and bound by its stable SPEC id as well as its folder", async () => {
  const cfg = tree({ "missions/m/mission.yaml": "composition:\n  slices:\n    - ref: slices/01-preview/slice.yaml\n", "missions/m/slices/01-preview/slice.yaml": "kind: slice\n",
    "missions/m/slices/01-preview/SPEC.md": "---\nid: NW.0.1.1\n---\n" + spec("Works."), "missions/m/slices/01-preview/PROOF.md": PROVEN, "missions/m/slices/01-preview/proof/a.png": "png" });
  const rows = [row("qitem-20261115000000-aaaaaaaa", "in-progress", ["mission:m", "slice:NW.0.1.1"])];
  for (const slice of ["01-preview", "NW.0.1.1"]) {
    const r = await get(`http://x/api/places/work/plan?mission=m&slice=${slice}`, cfg, rows);
    assert.equal(r.body.ok, true, r.body.why); assert.equal(r.body.slice.key, "01-preview");
    assert.deepEqual(r.body.slice.items.map((i) => i.id), ["qitem-20261115000000-aaaaaaaa"], "the table shows what the plan derived from");
  }
});

test("7: a manifest that exists but can't be read never falls back to the folders", async () => {
  const cfg = tree({ ...sliceFiles("missions/m", "a"), "missions/m/mission.yaml": "x".repeat(513 * 1024) });
  const r = await get("http://x/api/places/work/plan?mission=m", cfg);
  assert.equal(r.body.ok, false); assert.match(r.body.why, /slice list can't be read \(too large to read here\)/);
});

test("8: evidence and basis paths resolve as Files links do (encoded names, Markdown pointers)", async () => {
  const cfg = tree({ "missions/m/mission.yaml": "composition:\n  slices:\n    - ref: slices/a/slice.yaml\n", "missions/m/slices/a/slice.yaml": "kind: slice\n",
    "missions/m/slices/a/SPEC.md": spec("Works.", "\n## Plan basis\nRecord: [direction](missing.md)\nApplies to: R1\n"),
    "missions/m/slices/a/PROOF.md": "## R1\nVerdict: Proven\nEvidence: [screen](proof/screen%20shot.png)\nHow: seen.\n", "missions/m/slices/a/proof/screen shot.png": "png" });
  const r = await get("http://x/api/places/work/plan?mission=m&slice=a", cfg);
  assert.equal(r.body.slice.rows[0].status, "proven", "the encoded name finds 'screen shot.png'");
  assert.equal(r.body.slice.planBasis.unreadable, true, "a Markdown pointer to a missing file can't be read; it isn't prose");
});

test("a dropped promise needs reason and authority, not a replacement promise", () => {
  const p = parseProof("## R1\nVerdict: Dropped\nChange:\n- kind: what\n- why: no longer needed\n- agreed: recorded direction\n");
  const d = derive(parseSpec(spec("Works.")), p, [done]);
  assert.equal(d.rows[0].status, "dropped");
  assert.equal(d.counts.allDropped, true);
  assert.notEqual(d.stage.key, "done");
});

test("recorded project identity works in a generic project directory; conflicts override path names", async () => {
  const cfg = tree({ ...sliceFiles("project/missions/m", "a"),
    "project/project.yaml": "schema: openrig.project/v0alpha1\nkind: project\nmetadata:\n  id: alpha\n" });
  assert.ok((await findMission(cfg.roots, "m", "alpha")).dir);
  assert.equal((await findMission(cfg.roots, "m", "beta")).missing, true);
  // A misleading ancestor path cannot override the project's own recorded id.
  fs.renameSync(path.join(cfg.roots.work, "project"), path.join(cfg.roots.work, "beta"));
  assert.equal((await findMission(cfg.roots, "m", "beta")).missing, true);
  assert.ok((await findMission(cfg.roots, "m", "alpha")).dir);
});

test("the legacy generic project remains readable, with completion unknown until identity is recorded", async () => {
  const cfg = tree({ ...sliceFiles("project/missions/m", "a"),
    "project/project.yaml": "schema: openrig.project/v0alpha1\nkind: project\nmissions:\n  root: missions\n" });
  const r = await get("http://x/api/places/work/plan?mission=m&project=alpha", cfg,
    [row("qitem-20261115000000-aaaaaaaa", "done", ["project:alpha", "mission:m", "slice:a"])]);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.slices[0].stage.key, "unknown");
  assert.match(r.body.itemsWhy, /can't confirm which project/);
});

test("a literal project folder without a recorded id is an address, not verified identity", async () => {
  const cfg = tree(sliceFiles("alpha/missions/m", "a"));
  const r = await get("http://x/api/places/work/plan?mission=m&project=alpha", cfg);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.itemsKnown, false);
  assert.equal(r.body.slices[0].stage.key, "unknown");
});

test("conflicting mission ids cannot join proof to work", async () => {
  const cfg = tree({ ...sliceFiles("missions/m", "a"),
    "missions/m/SPEC.md": "---\nid: M.2\n---\n# Mission\n",
    "missions/m/mission.yaml": "schema: openrig.mission/v0alpha1\nmetadata:\n  id: M.1\n" });
  const r = await get("http://x/api/places/work/plan?mission=m", cfg);
  assert.equal(r.body.ok, false);
  assert.match(r.body.why, /two different recorded ids/);
});

test("an existing composition outside Files roots cannot become a folder-list fallback", async () => {
  const cfg = tree(sliceFiles("missions/m", "a"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "plan-composition-outside-")); dirs.push(outside);
  fs.writeFileSync(path.join(outside, "mission.yaml"), "composition:\n  slices: []\n");
  fs.symlinkSync(path.join(outside, "mission.yaml"), path.join(cfg.roots.work, "missions/m/mission.yaml"));
  const r = await get("http://x/api/places/work/plan?mission=m", cfg);
  assert.equal(r.body.ok, false);
  assert.match(r.body.why, /slice list can't be read/);
});

test("a bare URL plan basis stays an external link without fetching it", async () => {
  const cfg = tree(sliceFiles("missions/m", "a", "\n## Plan basis\nRecord: https://example.test/direction\nApplies to: R1\n"));
  const r = await get("http://x/api/places/work/plan?mission=m&slice=a", cfg);
  assert.equal(r.body.slice.planBasis.url, "https://example.test/direction");
  assert.equal(r.body.slice.planBasis.unreadable, undefined);
});

test("a Markdown basis follows its file target, not a reference in its label", async () => {
  const cfg = tree({ ...sliceFiles("missions/m", "a", "\n## Plan basis\nRecord: [GEN-0001](direction.md)\nApplies to: R1\n"), "missions/m/slices/a/direction.md": "# Recorded direction\n" });
  const r = await get("http://x/api/places/work/plan?mission=m&slice=a", cfg);
  assert.ok(r.body.slice.planBasis.file);
  assert.equal(r.body.slice.planBasis.item, undefined);
});

test("recorded mission ids join both exact aliases once and support the sidebar's id route", async () => {
  const cfg = tree({ ...sliceFiles("project/missions/photos", "a"),
    "project/project.yaml": "schema: openrig.project/v0alpha1\nmetadata:\n  id: alpha\n",
    "project/missions/photos/mission.yaml": "schema: openrig.mission/v0alpha1\nmetadata:\n  name: photos\n  id: NW.0.1\ncomposition:\n  slices:\n    - ref: slices/a/slice.yaml\n" });
  const rows = [row("qitem-20261115000000-aaaaaaaa", "pending", ["project:alpha", "mission:photos", "mission:NW.0.1", "slice:a", "gate:qa"])];
  for (const mission of ["photos", "NW.0.1"]) {
    const r = await get(`http://x/api/places/work/plan?mission=${mission}&project=alpha`, cfg, rows);
    assert.equal(r.body.ok, true, r.body.why);
    assert.equal(r.body.items.length, 1, "a row bound to both aliases is counted once");
    assert.equal(r.body.slices[0].stage.key, "review");
    assert.equal(r.body.slices[0].itemCount, 1);
    assert.equal(r.body.mission.recordedId, "NW.0.1");
  }
  const capped = await get("http://x/api/places/work/plan?mission=photos&project=alpha", cfg, Array(2000).fill(rows[0]));
  assert.equal(capped.body.items.length, 1);
  assert.equal(capped.body.itemsKnown, false, "each query's cap is retained even after deduplication");
  assert.equal(capped.body.slices[0].stage.key, "unknown");
});

test("missing mission identity exposes possibly related work without claiming its completion", async () => {
  const cfg = tree({ ...sliceFiles("project/missions/photos", "a"),
    "project/project.yaml": "schema: openrig.project/v0alpha1\nmetadata:\n  id: alpha\n" });
  const r = await get("http://x/api/places/work/plan?mission=photos&project=alpha", cfg,
    [row("qitem-20261115000000-aaaaaaaa", "done", ["project:alpha", "mission:NW.0.1", "slice:a"])]);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.slices[0].stage.key, "unknown");
  assert.equal(r.body.slices[0].itemCount, 0);
  assert.equal(r.body.items.length, 0);
  assert.deepEqual(r.body.mayBeRelated[0].missions, ["NW.0.1"]);
  assert.match(r.body.itemsWhy, /no recorded id/);
});

test("an item changing between alias reads cannot establish complete terminal work", async () => {
  const cfg = tree({ ...sliceFiles("missions/photos", "a"), "missions/photos/mission.yaml": "schema: openrig.mission/v0alpha1\nmetadata:\n  id: NW.0.1\ncomposition:\n  slices:\n    - ref: slices/a/slice.yaml\n" });
  const r = row("qitem-20261115000000-aaaaaaaa", "done", ["mission:photos", "mission:NW.0.1", "slice:a"]);
  const daemon = async (p) => {
    const u = new URL(p, "http://d");
    if (u.pathname === "/api/queue/list") return { status: 200, body: [{ ...r, state: u.searchParams.getAll("tag").includes("mission:NW.0.1") ? "pending" : "done" }] };
    return { status: 200, body: [] };
  };
  const result = await get("http://x/api/places/work/plan?mission=photos", cfg, daemon);
  assert.equal(result.body.slices[0].stage.key, "unknown");
  assert.equal(result.body.itemsKnown, false);
});

test("the page distinguishes absent apps from unavailable or malformed registry records", async () => {
  const { default: place } = await import("../web/places/work/index.mjs");
  const savedDocument = globalThis.document; globalThis.document = { querySelector: () => ({}) };
  try {
    for (const [registry, expected] of [[{ ok: true, apps: [] }, "not found"], [{ ok: false }, "can't check right now"], [{ ok: true }, "can't check right now"], [{ ok: true, apps: [null] }, "can't check right now"]]) {
      const el = fakeEl({ innerHTML: "" }), plan = { ok: true, mission: { id: "m" }, slice: { key: "a", title: "Slice", deps: null, result: ["App: demo"], resultLinks: [{ kind: "app", label: "App: demo", ref: "demo" }], items: [] } };
      await place.main(el, { mission: "m", slice: "a" }, { href: (x) => JSON.stringify(x), api: async (p) => p === "/api/studio/apps" ? registry : p.startsWith("/api/places/work/plan?") ? plan : { ok: true, items: [] } }, new AbortController().signal);
      assert.ok(el.innerHTML.includes(expected), expected);
    }
  } finally { if (savedDocument === undefined) delete globalThis.document; else globalThis.document = savedDocument; }
});
