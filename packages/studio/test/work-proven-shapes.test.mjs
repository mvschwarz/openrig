// Work's Proven column reads the shapes the server actually sends. After a what-change with no "Now" claim, the recorded verdicts can all
// still say Proven while their applicability to the new wording is unknown: planproof's derive gives the slice a top-level stage
// { key: "unknown", reason: "changed" } and counts.applicabilityUnknown, and the mission page spreads that onto the slice. Core's scope, when
// it's read, adds scope.stage as a string (the SPEC's own stage), which never says changed. Built through the real work.mjs handler.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handle as work } from "../server/places/work.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";
import { forgetProven } from "../server/places/lib/scope-read.mjs";
import { PROVEN_WORDS, whereWords, sliceStep } from "../web/places/work/plan.mjs";

const SPEC = "---\nid: NW.0.1.1\nintent: See the photo sheet in the browser.\n---\n# Photo sheet\n\n## Requirements\n\n- **R1. Whole images.** No photo is cropped at A4.\n- **R2. Two pages.** Print preview shows up to two pages.\n";
// R1's wording changed (a what-change) and its proof wasn't tied to the new words (no "Now: Proven"); its recorded verdict is still Proven.
const R1_CHANGED = "## R1\nVerdict: Proven\nChange:\n- kind: what\n- was: no photo is cropped at Letter\n- to: no photo is cropped at A4\n- why: the sheet is printed in Europe\n- agreed: Maya\nEvidence: proof/a4.png\nHow: the render shows every photo whole.\n\n";
const R2_PROVEN = "## R2\nVerdict: Proven\nEvidence: proof/two.png\nHow: print preview of 48 photos shows two pages.\n";
const CASES = [
  { name: "R1 changed with applicability unknown, both recorded verdicts Proven", proof: R1_CHANGED + R2_PROVEN, paired: 2 },
  { name: "R1 changed with applicability unknown, R2 not yet proven", proof: R1_CHANGED, paired: 1 },
];

function project(proof) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "proven-shapes-"));
  const m = path.join(root, "proj-b", "missions", "photo-sheet");
  const w = (p, t) => { fs.mkdirSync(path.dirname(path.join(m, p)), { recursive: true }); fs.writeFileSync(path.join(m, p), t); };
  fs.mkdirSync(path.join(root, "proj-b"), { recursive: true });
  fs.writeFileSync(path.join(root, "proj-b", "project.yaml"), "schema: openrig.project/v0alpha1\nmetadata:\n  id: proj-b\n");
  w("mission.yaml", "schema: openrig.mission/v0alpha1\nmetadata:\n  id: NW.0.1\ncomposition:\n  slices:\n    - ref: slices/01-sheet/slice.yaml\n      order: 10\n");
  w("SPEC.md", "---\nintent: Make a printable photo sheet.\n---\n# Photo sheet\n");
  w("slices/01-sheet/slice.yaml", "kind: slice\n");
  w("slices/01-sheet/SPEC.md", SPEC);
  w("slices/01-sheet/PROOF.md", proof);
  w("slices/01-sheet/proof/a4.png", "png"); w("slices/01-sheet/proof/two.png", "png");
  return { root, cfg: { daemon: "http://fake", dataDir: path.join(root, ".data"), daemonId: "daemon-test-01", roots: { work: root }, lead: "lead@nw" } };
}
// Core's scope for the slice when `core` is given (its stage a string, as Core serves it), else none (Studio's own reading only).
const DONE = [{ qitemId: "qitem-20200101000000-aaaaaaaa", summary: "Render the sheet at A4", state: "done", closureReason: "no-follow-on", destinationSession: "proj-b-impl@nw",
  tags: ["project:proj-b", "mission:photo-sheet", "slice:01-sheet"], tsUpdated: "2026-11-15T01:00:00Z" }];
const daemonOf = (core, rows = []) => async (p) => {
  const u = new URL(p, "http://d");
  if (u.pathname === "/api/rigs") return { status: 200, body: [] };
  if (u.pathname === "/api/queue/list") { let out = rows; for (const t of u.searchParams.getAll("tag")) out = out.filter((r) => r.tags.includes(t)); return { status: 200, body: out }; }
  if (core && u.pathname === "/api/scopes") return { status: 200, body: { slices: [{ dirName: "01-sheet", stage: "active", status: "open", proof: { paired: core.paired, total: 2 } }] } };
  if (core && u.pathname === "/api/scopes/slice") return { status: 200, body: { proofContract: [0, 1].map((i) => ({ drops: i < core.paired ? [{ verdict: "PASS" }] : [] })) } };
  return { status: 404, body: null };
};
async function sliceOf(proof, core, rows = []) {
  const { root, cfg } = project(proof);
  try {
    forgetProven();
    const r = { code: 0, body: null };
    await work({ method: "GET", url: "http://x/api/places/work/plan?mission=photo-sheet" }, {}, { path: "/plan", viewer: { owner: true, name: "Maya", entityId: "maya" },
      daemon: daemonOf(core, rows), json: (_res, code, body) => { r.code = code; r.body = body; return true; }, cfg });
    assert.equal(r.code, 200, JSON.stringify(r.body)?.slice(0, 300));
    return r.body.slices.find((s) => s.key === "01-sheet");
  } finally { _closeStores(); _resetAgents(); fs.rmSync(root, { recursive: true, force: true }); }
}

for (const c of CASES) {
  test(`Studio's own reading (no Core scope): ${c.name} reads Changed`, async () => {
    const s = await sliceOf(c.proof, null);
    assert.equal(s.stage?.key, "unknown"); assert.equal(s.stage?.reason, "changed"); assert.equal(s.counts?.applicabilityUnknown, true);
    assert.equal(s.scope, undefined);
    assert.equal(PROVEN_WORDS.of(s), "Changed");
  });
  test(`with Core's scope (a string stage): ${c.name} reads Changed`, async () => {
    const s = await sliceOf(c.proof, { paired: c.paired });
    assert.equal(typeof s.scope?.stage, "string");
    assert.equal(PROVEN_WORDS.of(s), "Changed");
  });
}

// The same row's Where column (and the step board) said Proven beside Proven "Changed", because Core's pairing was
// complete. A changed promise is never Proven anywhere on the row.
test("with Core's scope at 2 of 2: a changed promise with both recorded verdicts Proven reads Changed in Where too, and the board puts it at QA, not Proven", async () => {
  const s = await sliceOf(CASES[0].proof, { paired: 2 }, DONE);
  assert.equal(s.scope.paired, 2); assert.equal(s.scope.total, 2);
  assert.equal(PROVEN_WORDS.of(s), "Changed");
  assert.equal(whereWords(s), "Changed");
  assert.equal(sliceStep(s), "qa");
  assert.equal(s.run?.awaitingProof, true, "its work finished and its proof needs another look (work.mjs run.proven)");
  const plain = await sliceOf(R1_CHANGED.replace(/Change:\n(- .*\n)+/, "") + R2_PROVEN, { paired: 2 }, DONE);
  assert.notEqual(plain.run?.awaitingProof, true, "proven: nothing awaits proof");
  assert.equal(whereWords(plain), "Proven", "no change: Proven as before");
  assert.equal(sliceStep(plain), "proven");
});

test("no change: every promise proven reads Proven, one short reads Not yet, in both shapes", async () => {
  const proven = R1_CHANGED.replace(/Change:\n(- .*\n)+/, "") + R2_PROVEN;
  for (const core of [null, { paired: 2 }]) assert.equal(PROVEN_WORDS.of(await sliceOf(proven, core)), "Proven", JSON.stringify(core));
  const short = R1_CHANGED.replace(/Change:\n(- .*\n)+/, "");
  for (const core of [null, { paired: 1 }]) assert.equal(PROVEN_WORDS.of(await sliceOf(short, core)), "Not yet", JSON.stringify(core));
});

test("Core's scope alone (a slice Studio couldn't read): its string stage never reads Changed", () => {
  assert.equal(PROVEN_WORDS.of({ scope: { stage: "active", paired: 2, total: 2 } }), "Proven");
  assert.equal(PROVEN_WORDS.of({ scope: { stage: "changed", paired: 1, total: 2 } }), "Not yet");
});
