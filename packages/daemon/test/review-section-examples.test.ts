import { describe, expect, it } from "vitest";
import { extractProofContract, extractSection } from "../src/domain/review/compose.js";
import { classifyScopeItem } from "../src/domain/scope/scope-audit.js";

describe("authored review sections around examples", () => {
  it.each(["```", "~~~"])("does not end a proof contract at an example heading inside %s", marker => {
    const document = ["## Proof contract", "- [ ] first promise", `${marker}md`, "## Example heading", "- [ ] example promise", marker,
      "- [ ] second promise", "## Other section", "- [ ] unrelated"].join("\n");
    expect(extractProofContract(document).map(item => item.rawText)).toEqual(["first promise", "second promise"]);
  });
  it("does not select a proof contract heading from a fenced example", () => {
    const document = ["```md", "## Proof contract", "- [ ] example", "```", "## Proof contract", "- [ ] actual"].join("\n");
    expect(extractProofContract(document).map(item => item.rawText)).toEqual(["actual"]);
  });
  it("preserves the selected section's source bytes", () => {
    const body = "prose\r\n```md\r\n## example\r\n```\r\nmore prose";
    expect(extractSection(`## Intent\r\n${body}\r\n## Next\r\nother`, "Intent")).toBe(body);
  });
  it("ignores commented headings before and inside the authored contract", () => {
    const document = ["<!--", "## Proof contract", "- [ ] hidden", "-->", "## Proof contract", "- [ ] first",
      "<!--", "## Hidden boundary", "- [ ] hidden", "-->", "- [ ] second"].join("\n");
    expect(extractProofContract(document).map(item => item.rawText)).toEqual(["first", "second"]);
  });
  it("keeps shorter, mismatched and annotated closers inside the example", () => {
    const document = ["## Proof contract", "- [ ] first", "````md", "```", "~~~", "```` annotated",
      "## Example", "- [ ] example", "`````", "- [ ] second"].join("\n");
    expect(extractProofContract(document).map(item => item.rawText)).toEqual(["first", "second"]);
  });
  it("does not let example sections satisfy the scope audit", () => {
    const result = classifyScopeItem({
      id: null, path: "/work/slices/01-example", readmeFrontmatterRaw: "id: OPR.99.0.2.1\nstatus: placeholder",
      progressFileExists: true, readmeOnlyMarker: false, isActiveRelease: true, level: "slice",
      readmeContent: "```md\n## Intent\nexample intent\n## Proof contract\n- [ ] example promise\n```",
      implementationPrdContent: null,
    });
    expect(result.findings.map(finding => finding.kind)).toContain("missing_intent_section");
    expect(result.findings.map(finding => finding.kind)).toContain("proof_contract_missing_or_malformed");
  });
});
