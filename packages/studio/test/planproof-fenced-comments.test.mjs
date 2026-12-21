import test from "node:test";
import assert from "node:assert/strict";
import { parseSpec, parseProof } from "../server/places/lib/planproof.mjs";

for (const fence of ["```", "~~~~"]) {
  test(`a literal HTML comment in ${fence} does not hide the following plan or proof`, () => {
    const example = `${fence}html\n<!-- unfinished example\n${fence + fence[0]}\n`;
    const comment = "<!--\n## Requirements\n- R9. Hidden example.\n## R9\nVerdict: Proven\n-->\n";
    const spec = parseSpec(`${example}\n## Requirements\n- R1. Keep the real requirement.\n${comment}`);
    assert.equal(spec.reqSection, true);
    assert.deepEqual(spec.requirements.map(({ id, text }) => ({ id, text })), [
      { id: "R1", text: "Keep the real requirement." },
    ]);
    const proof = parseProof(`${example}\n## R1\nVerdict: Proven\nEvidence: https://example.test/proof\nHow: Checked the real result.\n${comment}`);
    assert.deepEqual(proof.order, ["R1"]);
    assert.equal(proof.sections.R1.verdict, "Proven");
  });
}

test("real comments hide example fences and headings while inline comments remain omitted", () => {
  const spec = parseSpec("<!--\n```\n## Requirements\n- R9. Hidden.\n-->\n## Requirements\n- R1. Real <!-- private\nnote -->requirement.\n");
  assert.deepEqual(spec.requirements.map(({ id, text }) => ({ id, text })), [
    { id: "R1", text: "Real requirement." },
  ]);
});
