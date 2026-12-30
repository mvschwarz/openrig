// Plan → work → proof: the reader's parsing, derivation and place server against invented files and an invented daemon.
// No real daemon, no real person.
// Run: node --test test/places-plan-proof.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseSpec, parseProof, parseMissionYaml, parseSliceYaml, derive, layout, evidenceTarget } from "../server/places/lib/planproof.mjs";
import { handle as work, findMission } from "../server/places/work.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";
import { missionMap, slicePage, stageWords, countWords } from "./browser/work-plan-static.mjs";

const SPEC = `---
id: NW.0.1.1
intent: Open the photo sheet in the browser and see every photo at A4.
depends_on: [00-setup]
---

# See the photo sheet in the browser

## Requirements (each with what a person can observe)

- **R1. Whole images.** Every photo fits whole on the sheet. *Observable:* no photo is cropped at A4.
- **R2. Up to two pages per sheet.** *Observable:* print preview shows up to two pages.
- R3 Fast enough: opens in under two seconds.
- **R4. Dark mode.** Follows the system.

## Out of scope
- Printing to a real printer
- Sharing

## Plan basis
Record: GEN-0001 (A4, whole images), answered in Studio
Applies to: R1 and R2
`;
const PROOF = `# Proof

## R1
Verdict: Proven
Evidence:
- proof/a4-whole.png
- https://example.test/run/1
How: the A4 render shows every photo uncropped.

## R2
**Verdict:** Changed
Change:
- kind: what
- was: one page per sheet
- to: up to two pages per sheet
- why: a two-page sheet reads better for 40+ photos
Now: Proven
Evidence: proof/two-pages.png
How: print preview of 48 photos shows two pages.

## R4
Verdict: Dropped
Change:
- kind: what
- why: the app has no dark theme yet
- agreed: Maya's answer on NWX-0007

## R9
Verdict: Proven

## Result
- apps/photo-sheet
`;
const item = (o) => ({ id: o.id, title: o.title ?? o.id, open: o.open ?? true, state: o.state ?? (o.open === false ? "done" : "in-progress"), updatedAt: o.at ?? "2026-11-15T00:00:00Z", assignee: o.assignee ?? { kind: "agent", name: "proj-b-impl", address: "proj-b-impl@nw" }, slice: o.slice ?? null, reference: null, gates: o.gates ?? [] });

test("SPEC: intent, numbered requirements with their observable proof, out of scope, recorded order", () => {
  const s = parseSpec(SPEC);
  assert.equal(s.title, "See the photo sheet in the browser");
  assert.equal(s.intent, "Open the photo sheet in the browser and see every photo at A4.");
  assert.equal(s.id, "NW.0.1.1");
  assert.deepEqual(s.requirements.map((r) => r.id), ["R1", "R2", "R3", "R4"]);
  assert.equal(s.requirements[0].text, "Whole images. Every photo fits whole on the sheet.");
  assert.equal(s.requirements[0].observable, "no photo is cropped at A4.");
  assert.equal(s.requirements[2].observable, null);
  assert.deepEqual(s.outOfScope, ["Printing to a real printer", "Sharing"]);
  assert.deepEqual(s.dependsOn, ["00-setup"]);
  assert.deepEqual(s.planBasis, { record: "GEN-0001 (A4, whole images), answered in Studio", appliesTo: "R1 and R2" });
  assert.equal(parseSpec("---\nagreed: yes\n---\n# T\nThe plan was agreed.\n").planBasis, null, "the word 'agreed' is never a plan basis");
  assert.equal(parseSpec("# T\n").dependsOn, null, "absent order is not recorded (INDETERMINATE), never 'none'");
  assert.deepEqual(parseSpec("---\ndepends_on: []\n---\n# T\n").dependsOn, [], "[] means none");
  const raw = parseSpec("# T\n## Requirements\n- the photos look right\n");
  assert.deepEqual(raw.requirements, []); assert.equal(raw.requirementsRaw, "- the photos look right", "unnumbered: the raw section, unparsed");
});

test("PROOF: verdicts, evidence, how, a change with what it was and why, its outcome, result; proof for an unplanned R", () => {
  const p = parseProof(PROOF);
  assert.deepEqual(p.order, ["R1", "R2", "R4", "R9"]);
  assert.equal(p.sections.R1.verdict, "Proven");
  assert.deepEqual(p.sections.R1.evidence, ["proof/a4-whole.png", "https://example.test/run/1"]);
  assert.equal(p.sections.R1.how, "the A4 render shows every photo uncropped.");
  assert.deepEqual(p.sections.R2.change, { kind: "what", was: "one page per sheet", to: "up to two pages per sheet", why: "a two-page sheet reads better for 40+ photos", agreed: null });
  assert.equal(p.sections.R2.now, "Proven");
  assert.deepEqual(p.sections.R2.evidence, ["proof/two-pages.png"]);
  assert.equal(p.sections.R4.verdict, "Dropped");
  assert.deepEqual(p.result, ["apps/photo-sheet"]);
  assert.equal(parseProof("## R1\nVerdict: Done-ish\n").sections.R1.verdict, null, "an unknown verdict is unreadable, never guessed");
  assert.match(parseProof("## R1 — whole images\nVerdict: Proven\n").sections.R1.malformed, /not exactly R1/, "the heading is exactly ## R<n>");
});

test("derive (draft 2): counts with changed/dropped, the stage checked in order, unknowns first, open work not 'newest'", () => {
  const s = parseSpec(SPEC), p = parseProof(PROOF);
  const d = derive(s, p, [item({ id: "a", open: false, state: "done" })]);
  assert.deepEqual(d.counts, { proven: 2, current: 3, original: 4, changed: 1, dropped: 1, allDropped: false, applicabilityUnknown: false, notKnown: false, provenIds: ["R1", "R2"], unappliedIds: [] }, "an agreed drop leaves the count; Changed + Now: Proven counts");
  assert.deepEqual(d.extra, ["R9"]);
  assert.equal(d.rows.find((r) => r.id === "R3").noSection, true);
  assert.deepEqual(d.unagreed, ["R2"], "a what-change without its agreement can't count toward Done");
  const howOnly = parseProof(PROOF.replace("- kind: what\n- was: one page per sheet", "- kind: how\n- was: one page per sheet"));
  assert.deepEqual(derive(s, howOnly, []).unagreed, [], "a how-only choice needs no agreement");
  const conflicting = parseProof(PROOF.replace("- to: up to two pages per sheet", "- to: exactly one page per sheet"));
  assert.equal(derive(s, conflicting, []).rows.find((r) => r.id === "R2").applicabilityUnknown, undefined, "Changed + Now: Proven is the author's applicability claim; the to text is shown, never judged");
  assert.notEqual(derive(s, conflicting, []).stage.key, "done", "unproved R3 and missing authority remain, without text comparison");
  assert.deepEqual(d.stage, { key: "prove", owed: ["R3", "R2"], note: null });
  assert.deepEqual(derive(s, p, [item({ id: "b", state: "blocked" })]).stage, { key: "build", states: { blocked: 1 } });
  assert.deepEqual(derive(s, p, [], { planBasis: { record: "x", verified: true } }).stage, { key: "plan", agreed: true });
  assert.deepEqual(derive(s, p, [], { planBasis: { record: "x", verified: null } }).stage, { key: "plan", agreed: false }, "an uncheckable citation is shown, not taken as agreement");
  assert.deepEqual(derive(s, p, []).stage, { key: "plan", agreed: false });
  assert.equal(derive(s, p, [], { planBasis: { record: "qitem-x", verified: false } }).stage.agreed, false, "an unreadable basis isn't agreement");
  const backed = (n, extra = "") => `## R${n}\nVerdict: Proven\nEvidence: proof/r${n}.png\nHow: seen in the run.\n${extra}`;
  const allProven = parseProof([1, 2, 3].map((n) => backed(n)).join("") + "## R4\nVerdict: Dropped\nChange:\n- kind: what\n- why: not needed for this result\n- agreed: Maya\n");
  assert.equal(derive(s, allProven, [item({ id: "c", open: false })]).stage.key, "done");
  assert.equal(derive(s, allProven, [item({ id: "c" })]).stage.key, "build", "an open item beside Proven requirements blocks Done; it isn't a contradiction");
  assert.equal(derive(s, allProven, [item({ id: "q", gates: ["qa"] }), item({ id: "c" })]).stage.key, "review", "only an explicit review assignment (gate:qa)");
  assert.equal(derive(s, parseProof("## R1\nVerdict: Proven\n"), []).rows[0].status, "incomplete", "Proven without How or evidence isn't counted");
  assert.equal(derive(s, parseProof(backed(1) + backed(1)), []).stage.key, "unknown", "a duplicate R section");
  assert.equal(derive(parseSpec("# T\n"), null, [item({ id: "d", open: false })]).stage.key, "unknown", "no stable ids");
  assert.equal(derive(s, allProven, [], { itemsKnown: false }).stage.key, "unknown", "the work couldn't be read");
  const dropAll = parseProof([1, 2, 3, 4].map((n) => `## R${n}\nVerdict: Dropped\nChange:\n- why: not needed\n- agreed: Maya\n`).join(""));
  const dd = derive(s, dropAll, [item({ id: "e", open: false })]);
  assert.equal(dd.counts.allDropped, true); assert.notEqual(dd.stage.key, "done", "All requirements dropped is never Done");
  const ow = derive(s, p, [item({ id: "old", at: "2026-11-15T00:00:00Z" }), item({ id: "new", at: "2026-11-15T01:00:00Z" })]).openWork;
  assert.deepEqual(ow.map((x) => x.id), ["old", "new"], "the open-work list as it is, never a 'next' guessed from the newest");
  assert.deepEqual(derive(s, p, [item({ id: "y", assignee: { kind: "you" } })]).needsYou.map((x) => x.id), ["y"]);
  assert.equal(stageWords({ stage: { key: "unknown", why: "x" } }), "Not known");
  assert.equal(countWords(d), "2 of 3 proven · 1 changed · 1 dropped (of 4 originally)", "Changed + Now: Proven counts as recorded");
  const bare = derive(s, parseProof(PROOF.replace("**Verdict:** Changed", "**Verdict:** Proven").replace("Now: Proven\n", "")), [item({ id: "a", open: false })]);
  assert.equal(countWords(bare), "Can't count yet: R2 changed, and its proof isn't tied to the new wording. Recorded as proven: R1, R2.", "a what-change with no Now claim leaves the total Not known");
  assert.equal(countWords(bare, { short: true }), "Not known · 2 recorded as proven");
  assert.equal(bare.stage.reason, "changed", "the stage names why by a code, so Work's Proven column never reads the sentence");
  assert.equal(derive(s, allProven, [], { itemsKnown: false }).stage.reason, undefined, "another unknown has no 'changed' code");
  const known = derive(s, parseProof(PROOF.replace("- kind: what\n- was: one page per sheet", "- kind: how\n- was: one page per sheet")), [item({ id: "a", open: false })]);
  assert.equal(countWords(known), "2 of 3 proven · 1 changed · 1 dropped (of 4 originally)");
});

test("manifests: mission.yaml order and active, slice.yaml execution.depends_on, the map's columns", () => {
  const m = parseMissionYaml("composition:\n  slices:\n    - ref: slices/b/slice.yaml\n      order: 20\n    - ref: slices/a/slice.yaml\n      order: 10\n    - ref: slices/c/slice.yaml\n      order: 30\n      active: false\n");
  assert.deepEqual(m.map((x) => [x.ref, x.active]), [["slices/a/slice.yaml", true], ["slices/b/slice.yaml", true], ["slices/c/slice.yaml", false]]);
  assert.equal(parseMissionYaml("kind: mission\n"), null);
  assert.deepEqual(parseSliceYaml("kind: slice\nexecution:\n  depends_on:\n    - a\n    - b\n").dependsOn, ["a", "b"]);
  assert.deepEqual(parseSliceYaml("execution:\n  depends_on: []\n").dependsOn, []);
  assert.equal(parseSliceYaml("kind: slice\n").dependsOn, null);
  assert.deepEqual(layout([{ key: "a", deps: [] }, { key: "b", deps: ["a"] }, { key: "c", deps: ["b", "a"] }, { key: "x", deps: ["y"] }, { key: "y", deps: ["x"] }]),
    { a: 0, b: 1, c: 2, x: 2, y: 1 }, "a cycle in the records is drawn, never looped");
  assert.deepEqual(evidenceTarget("[the run](https://e.test/r)"), { kind: "url", label: "the run", ref: "https://e.test/r" });
  assert.equal(evidenceTarget("qitem-20261115000000-aaaaaaaa").kind, "item");
  // '../' is a path; the Files resolver keeps it inside a root (places-plan-proof-deferred-and-notes.test.mjs checks the bound).
  assert.equal(evidenceTarget("../../etc/passwd").kind, "path");
  assert.equal(evidenceTarget("/etc/passwd").kind, "text", "an absolute path is never a Files target");
});

// ---- the place server, on real folders under a Files root ----
let dirs = [];
test.afterEach(() => { _closeStores(); _resetAgents(); for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); dirs = []; });
function project() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "plan-proof-")); dirs.push(root);
  const m = path.join(root, "proj-b", "missions", "photo-sheet");
  const w = (p, t) => { fs.mkdirSync(path.dirname(path.join(m, p)), { recursive: true }); fs.writeFileSync(path.join(m, p), t); };
  fs.mkdirSync(path.join(root,"proj-b"),{recursive:true});
  fs.writeFileSync(path.join(root,"proj-b/project.yaml"),"schema: openrig.project/v0alpha1\nmetadata:\n  id: proj-b\n");
  w("mission.yaml", "schema: openrig.mission/v0alpha1\nmetadata:\n  id: NW.0.1\ncomposition:\n  slices:\n    - ref: slices/00-setup/slice.yaml\n      order: 10\n    - ref: slices/01-browser-preview/slice.yaml\n      order: 20\n");
  w("SPEC.md", "---\nintent: Make a printable photo sheet.\n---\n# Photo sheet\n");
  w("slices/00-setup/slice.yaml", "kind: slice\nexecution:\n  depends_on: []\n");
  w("slices/00-setup/SPEC.md", "---\nid: NW.0.1.0\n---\n# Set up the project\n## Requirements\n- R1 It builds.\n");
  w("slices/00-setup/PROOF.md", "## R1\nVerdict: Proven\nEvidence: proof/build.log\nHow: the build log ends in success.\n");
  w("slices/00-setup/proof/build.log", "ok");
  w("slices/01-browser-preview/slice.yaml", "kind: slice\n");
  w("slices/01-browser-preview/SPEC.md", SPEC.replace("[00-setup]", "[NW.0.0.9, 00-setup]"));
  w("slices/01-browser-preview/PROOF.md", PROOF);
  w("slices/01-browser-preview/proof/a4-whole.png", "png");
  return { root, cfg: { daemon: "http://fake", dataDir: path.join(root, ".data"), daemonId: "daemon-test-01", roots: { work: root }, lead: "lead@nw" } };
}
const rows = [
  { qitemId: "qitem-20261115000000-aaaaaaaa", summary: "Fix the A4 margins", state: "in-progress", destinationSession: "proj-b-impl@nw", tags: ["project:proj-b", "mission:photo-sheet", "slice:01-browser-preview"], tsUpdated: "2026-11-15T01:00:00Z" },
  { qitemId: "qitem-20261115000001-bbbbbbbb", summary: "Choose the paper size", state: "pending", destinationSession: "maya@external", humanIntent: "decision", tags: ["project:proj-b", "mission:photo-sheet", "slice:01-browser-preview"], tsUpdated: "2026-11-15T00:30:00Z" },
];
const daemon = async (p) => {
  const u = new URL(p, "http://d");
  if (u.pathname === "/api/rigs") return { status: 200, body: [{ id: "rig-1", name: "proj-b" }] };
  if (u.pathname === "/api/rigs/rig-1/nodes") return { status: 200, body: [{ canonicalSessionName: "proj-b-impl@nw" }] };
  if (u.pathname === "/api/queue/list") { let out = rows; for (const t of u.searchParams.getAll("tag")) out = out.filter((r) => r.tags.includes(t)); return { status: 200, body: out }; }
  return { status: 404, body: null };
};
async function get(url, cfg) {
  const r = { code: 0, body: null };
  const p = new URL(url, "http://x").pathname.replace(/^\/api\/places\/work/, "");
  await work({ method: "GET", url }, {}, { path: p, viewer: { owner: true, name: "Maya", entityId: "maya" }, daemon, json: (_res, code, body) => { r.code = code; r.body = body; return true; }, cfg });
  return r;
}

test("the mission map: slices from mission.yaml, edges only from recorded order, dangling ids named, counts and Needs you", async () => {
  const { root, cfg } = project();
  assert.equal((await findMission(cfg.roots, "photo-sheet")).dir.rel, "proj-b/missions/photo-sheet");
  const r = await get("http://x/api/places/work/plan?mission=photo-sheet", cfg);
  assert.equal(r.code, 200); assert.equal(r.body.ok, true, r.body.why);
  assert.equal(r.body.mission.title, "Photo sheet");
  const [a, b] = r.body.slices;
  assert.deepEqual([a.key, b.key], ["00-setup", "01-browser-preview"]);
  assert.deepEqual(a.deps, []); assert.equal(a.column, 0); assert.equal(a.stage.key, "done");
  assert.deepEqual(b.deps, [{ ref: "NW.0.0.9", key: null }, { ref: "00-setup", key: "00-setup" }], "slice.yaml records none here, so SPEC's order is used; an unknown id stays dangling");
  assert.equal(b.column, 1); assert.equal(b.itemCount, 2); assert.equal(b.needsYou.length, 1); assert.equal(b.depsSource, "SPEC");
  assert.equal(b.stage.key, "unknown", "R2's linked file isn't there, so its Proven claim is Not known");
  assert.match(b.stage.why, /proof\/two-pages\.png/);
  const html = missionMap(r.body, { href: (t) => JSON.stringify(t), lead: "lead@nw" });
  assert.match(html, /After NW\.0\.0\.9, which isn&#39;t in this mission|After NW\.0\.0\.9, which isn't in this mission/); assert.match(html, /Needs you/); assert.match(html, /marker-end/);
  assert.ok(root);
});

test("the slice page: plan and proof joined, evidence resolved inside the root only, the work, its order", async () => {
  const { cfg } = project();
  const r = await get("http://x/api/places/work/plan?slice=01-browser-preview", cfg);
  assert.equal(r.body.ok, true, r.body.why); const s = r.body.slice;
  assert.equal(s.title, "See the photo sheet in the browser");
  const r1 = s.rows.find((x) => x.id === "R1");
  assert.deepEqual(r1.evidence[0].file, { root: "work", path: "proj-b/missions/photo-sheet/slices/01-browser-preview/proof/a4-whole.png" });
  assert.equal(r1.evidence[1].kind, "url");
  assert.equal(s.rows.find((x) => x.id === "R2").evidence[0].missing, true, "a linked file that isn't there says so");
  assert.deepEqual(s.openWork.map((o) => o.title), ["Fix the A4 margins", "Choose the paper size"]);
  assert.equal(s.planBasis.unreadable, true, "GEN-0001 has no ref: tag or map entry here, so it can't be read");
  assert.deepEqual(s.deps.find((x) => x.key).title, "Set up the project");
  const html = slicePage(r.body, { href: (t) => JSON.stringify(t) });
  assert.match(html, /Changed what you get/); assert.match(html, /Agreement not recorded/); assert.match(html, /<s /, "Dropped is struck through");
  assert.match(html, /Proof for a requirement not in the plan: R9/); assert.match(html, />Proven</); assert.doesNotMatch(html, /as recorded\)|Binding not verified/);   // assert.match(html, /Not yet recorded · no proof section/);
  assert.match(html, /How you('|&#39;)ll know: no photo is cropped at A4/); assert.match(html, /The plan('|&#39;)s basis can('|&#39;)t be read: GEN-0001 \(A4, whole images\), answered in Studio/, "an unresolved reference is a pointer that can't be read"); assert.doesNotMatch(html, /not verified · per|Plan agreement not verified/, "a citation is neutral, never a warning");
});

test("no readable folder: the plan says why and nothing is invented", async () => {
  const { cfg } = project();
  assert.equal((await get("http://x/api/places/work/plan?mission=nope", cfg)).body.notFound, true);
  assert.equal((await get("http://x/api/places/work/plan?mission=photo-sheet", { ...cfg, roots: {} })).body.noRoots, true);
  assert.equal((await get("http://x/api/places/work/plan?mission=../x", cfg)).code, 404);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "plan-outside-")); dirs.push(outside);
  fs.mkdirSync(path.join(outside, "missions", "secret"), { recursive: true }); fs.writeFileSync(path.join(outside, "missions", "secret", "mission.yaml"), "");
  fs.symlinkSync(path.join(outside, "missions"), path.join(cfg.roots.work, "missions"));
  assert.equal((await get("http://x/api/places/work/plan?mission=secret", cfg)).body.notFound, true, "a symlink out of the root is never followed");
});

test("a slice is In QA by its records only: open work waiting at a qa gate (qaLinked); a closed qa row or a review gate isn't", async () => {
  const { cfg } = project();
  const at = (/** @type {any[]} */ extra) => async (/** @type {string} */ p) => {
    const u = new URL(p, "http://d");
    if (u.pathname === "/api/queue/list") { let out = [...rows, ...extra]; for (const t of u.searchParams.getAll("tag")) out = out.filter((r) => r.tags.includes(t)); return { status: 200, body: out }; }
    return daemon(p);
  };
  const qa = (/** @type {string} */ state, /** @type {string} */ gate = "qa") => ({ qitemId: `qitem-20261115000009-${state.slice(0, 4).padEnd(8, "c")}`, summary: "QA the sheet", state, destinationSession: "proj-b-qa@nw",
    tags: ["project:proj-b", "mission:photo-sheet", "slice:01-browser-preview", `gate:${gate}`], tsUpdated: "2026-11-15T02:00:00Z" });
  const slice = async (/** @type {any[]} */ extra) => {
    let body; await work({ method: "GET", url: "http://x/api/places/work/plan?mission=photo-sheet" }, {}, { path: "/plan", viewer: { owner: true, name: "Maya", entityId: "maya" },
      daemon: at(extra), json: (_r, _c, b) => { body = b; return true; }, cfg });
    return /** @type {any} */ (body).slices.find((/** @type {any} */ s) => s.key === "01-browser-preview");
  };
  assert.equal((await slice([qa("in-progress")])).qaLinked, true, "open work at a qa gate");
  assert.equal((await slice([qa("done")])).qaLinked, false, "a closed qa row: QA is behind it");
  assert.equal((await slice([qa("in-progress", "review")])).qaLinked, false, "a review gate is In review, not In QA");
  assert.equal((await slice([qa("in-progress", "review")])).reviewLinked, true);
  assert.equal((await slice([])).qaLinked, false);
});
