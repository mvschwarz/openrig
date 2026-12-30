// SCOPES VIEW — store-direct projection pins (plan d64d2f5c proof-contract legs 1/3/5):
// counts derive from LOCKS + C1 DROPS only; PROGRESS.md is never read; paired means
// exactly ≥1-drop-cites-item; the lock states come from the frontmatter stamps.
import { describe, it, expect } from "vitest";
import { projectSliceScope, projectMissionScopes, type ScopeFsDeps } from "../src/domain/scope/scope-view-projection.js";

const README = `---
id: OPR.0.5.2.9
slice: 09-gateway-m1
mission: release-0.5.2
status: spec
stage: building
approved-spec-by: pm-openrig@openrig-pm
approved-spec-at: 2026-08-06T10:00:00.000Z
locked-artifacts:
  - name: Implementation PRD
    path: IMPLEMENTATION-PRD.md
    kind: spec
---

# Slice 09 — gateway-m1

## Intent

"Milestone cut: Slack to the founder on the bones we keep."

## Mini-requirements

1. The daemon resolves @external addresses via domain-class
   admission; unregistered bounces loudly.
2. Human specs are one file per human.

## Proof contract

- [ ] The ack-after-delivery repair demonstrated on the SHIPPED relay path.
- [ ] A registered entity cold-DMs from Slack and it queues exactly as today.
- [ ] An unregistered domain bounces loudly with the teaching error.
`;

const DROP1 = `---
slice: OPR.0.5.2.9
candidate_sha: abc123
artifact_type: qa
verdict: PASS
evidences:
  - "1"
media:
  - "relay-repair-e2e.txt"
---
body`;

const DROP3 = `---
slice: OPR.0.5.2.9
candidate_sha: abc123
artifact_type: guard
verdict: CLEAR
evidences:
  - "3"
---
body`;

function fsFixture(files: Record<string, string>, dirs: string[]): ScopeFsDeps {
  return {
    exists: (p) => p in files || dirs.includes(p),
    readFile: (p) => files[p] ?? null,
    listDir: (p) => Object.keys(files).filter((f) => f.startsWith(p + "/")).map((f) => f.slice(p.length + 1).split("/")[0]!)
      .concat(dirs.filter((d) => d.startsWith(p + "/")).map((d) => d.slice(p.length + 1).split("/")[0]!))
      .filter((v, i, a) => a.indexOf(v) === i),
    isDirectory: (p) => dirs.includes(p),
  };
}

const S = "/root/slices/09-gateway-m1";
const baseFiles = {
  [`${S}/README.md`]: README,
  [`${S}/proof/qa-pass-1.md`]: DROP1,
  [`${S}/proof/guard-clear-3.md`]: DROP3,
  [`${S}/PROGRESS.md`]: "- [x] EVERYTHING DONE (a lie the projection must never read)",
};
const baseDirs = ["/root", "/root/slices", S, `${S}/proof`];

describe("scope-view projection (store-direct)", () => {
  it("projects authored intent and requirements instead of fenced examples", () => {
    const example = "```md\n## Intent\nExample intent\n## Mini-requirements\n1. Example requirement\n```\n\n";
    const content = README.replace("## Intent", example + "## Intent");
    const detail = projectSliceScope(fsFixture({ ...baseFiles, [`${S}/README.md`]: content }, baseDirs), S)!;
    expect(detail.intent).toBe('"Milestone cut: Slack to the founder on the bones we keep."');
    expect(detail.miniRequirements).toEqual([
      "The daemon resolves @external addresses via domain-class admission; unregistered bounces loudly.",
      "Human specs are one file per human.",
    ]);
  });
  it("reads `1)` mini-requirements like `1.` ones, as the authored-item grammar does", () => {
    const dotted = projectSliceScope(fsFixture(baseFiles, baseDirs), S)!;
    const content = README.replace(/^(\d+)\. /gm, "$1) ");
    expect(content).not.toBe(README);
    const detail = projectSliceScope(fsFixture({ ...baseFiles, [`${S}/README.md`]: content }, baseDirs), S)!;
    expect(detail.miniRequirements).toHaveLength(2);
    expect(detail.miniRequirements).toEqual(dotted.miniRequirements);
  });

  it("reads a CRLF slice like its LF twin: requirements, evidence pairing and the locked spec path", () => {
    const crlf = (text: string) => text.replace(/\n/g, "\r\n");
    const files = {
      [`${S}/README.md`]: crlf(README),
      [`${S}/proof/qa-pass-1.md`]: crlf(DROP1),
      [`${S}/proof/guard-clear-3.md`]: crlf(DROP3),
      [`${S}/IMPLEMENTATION-PRD.md`]: "spec bytes",
    };
    const lf = projectSliceScope(fsFixture({ ...files, [`${S}/README.md`]: README, [`${S}/proof/qa-pass-1.md`]: DROP1, [`${S}/proof/guard-clear-3.md`]: DROP3 }, baseDirs), S)!;
    const detail = projectSliceScope(fsFixture(files, baseDirs), S)!;
    expect(detail.miniRequirements).toEqual(lf.miniRequirements);
    expect(detail.miniRequirements).toHaveLength(2);
    expect(detail.proof).toEqual({ paired: 2, total: 3 });
    expect(detail.proofContract[0]!.drops[0]!.media).toEqual(["relay-repair-e2e.txt"]);
    expect(detail.specShaShort).toBe(lf.specShaShort);
    expect(detail.specShaShort).not.toBeNull();
  });
  it("retains fenced headings inside the actual intent span", () => {
    const example = "\n\n```md\n## Example heading\nKept example\n```\n\nAfter the example.";
    const content = README.replace('"Milestone cut: Slack to the founder on the bones we keep."', '"Milestone cut: Slack to the founder on the bones we keep."' + example);
    const detail = projectSliceScope(fsFixture({ ...baseFiles, [`${S}/README.md`]: content }, baseDirs), S)!;
    expect(detail.intent.endsWith("After the example.")).toBe(true);
    expect(detail.intent).toContain("## Example heading");
  });

  it("N/M pairing derives from C1 drops ONLY: 2/3 paired; each paired item carries its drops", () => {
    const d = projectSliceScope(fsFixture(baseFiles, baseDirs), S)!;
    expect(d.proof).toEqual({ paired: 2, total: 3 });
    expect(d.proofContract[0]!.paired).toBe(true);
    expect(d.proofContract[0]!.drops[0]!.media).toEqual(["relay-repair-e2e.txt"]);
    expect(d.proofContract[1]!.paired).toBe(false);
    expect(d.proofContract[2]!.paired).toBe(true);
    expect(d.proofContract[2]!.drops[0]!.artifactType).toBe("guard");
  });

  it("a slice in Studio's R shape pairs a drop by the R it names, as `rig proof add` writes it (R1, 01, or its text)", () => {
    const R = "/root/slices/20-r-shape";
    const spec = "---\nid: OPR.T.20\n---\n\n# Fixture\n\n## Requirements\n\n- R1. Book a class. Observable: it shows under My bookings.\n"
      + "- R2. Cancel a class. Observable: it leaves My bookings.\n- R3. Pay for a class. Observable: a receipt arrives.\n";
    const drop = (name: string, refs: string[]) => [`${R}/proof/${name}.md`,
      `---\nslice: OPR.T.20\nartifact_type: qa\nverdict: PASS\nevidences:\n${refs.map((r) => `  - "${r}"`).join("\n")}\n---\nbody`] as const;
    const files = Object.fromEntries([[`${R}/SPEC.md`, spec], drop("by-number", ["R1"]), drop("by-position", ["02"]), drop("by-text", ["Pay for a class."])]);
    const d = projectSliceScope(fsFixture(files, ["/root", "/root/slices", R, `${R}/proof`]), R)!;
    expect(d.proofContract.map((c) => [c.id, c.paired])).toEqual([["R1", true], ["R2", true], ["R3", true]]);
    expect(d.proof).toEqual({ paired: 3, total: 3 });
  });

  it("an evidence ref that is an R's id names only that R, even when an earlier R's promise reads the same", () => {
    const R = "/root/slices/21-r-alias";
    const spec = "---\nid: OPR.T.21\n---\n\n# Fixture\n\n## Requirements\n\n- R1. R2 **Observable:** the alias shows.\n- R2. Cancel it. Observable: the place frees.\n";
    const files = { [`${R}/SPEC.md`]: spec, [`${R}/proof/qa.md`]: `---\nslice: OPR.T.21\nartifact_type: qa\nverdict: PASS\nevidences:\n  - "R2"\n---\nbody` };
    const d = projectSliceScope(fsFixture(files, ["/root", "/root/slices", R, `${R}/proof`]), R)!;
    expect(d.proofContract.map((c) => [c.id, c.text, c.paired])).toEqual([["R1", "R2", false], ["R2", "Cancel it.", true]]);
  });

  it("a number names the R at that position only, even when another R's promise is that number", () => {
    const R = "/root/slices/22-r-number";
    const spec = "---\nid: OPR.T.22\n---\n\n# Fixture\n\n## Requirements\n\n- R1. 2 **Observable:** the number shows.\n- R2. Cancel it. Observable: the place frees.\n";
    const files = { [`${R}/SPEC.md`]: spec, [`${R}/proof/qa.md`]: `---\nslice: OPR.T.22\nartifact_type: qa\nverdict: PASS\nevidences:\n  - "2"\n---\nbody` };
    const d = projectSliceScope(fsFixture(files, ["/root", "/root/slices", R, `${R}/proof`]), R)!;
    expect(d.proofContract.map((c) => [c.id, c.paired])).toEqual([["R1", false], ["R2", true]]);
  });

  it("a ref quoting a wrapped R bullet whole pairs with that R", () => {
    const R = "/root/slices/23-r-wrapped";
    const spec = "---\nid: OPR.T.23\n---\n\n# Fixture\n\n## Requirements\n\n- R1. Book a class.\n  Observable: it shows under My bookings.\n- R2. Cancel it. Observable: the place frees.\n";
    const files = { [`${R}/SPEC.md`]: spec, [`${R}/proof/qa.md`]: `---\nslice: OPR.T.23\nartifact_type: qa\nverdict: PASS\nevidences:\n  - "R1. Book a class. Observable: it shows under My bookings."\n---\nbody` };
    const d = projectSliceScope(fsFixture(files, ["/root", "/root/slices", R, `${R}/proof`]), R)!;
    expect(d.proofContract.map((c) => [c.id, c.paired])).toEqual([["R1", true], ["R2", false]]);
  });

  it("pairs a text evidence ref that YAML.stringify folded onto a continuation line", () => {
    // `rig proof add` writes the C1 header with YAML.stringify, which folds a long plain scalar.
    const folded = `---
slice: OPR.0.5.2.9
candidate_sha: abc123
artifact_type: qa
verdict: PASS
evidences:
  - A registered entity cold-DMs from Slack and it queues
    exactly as today.
media:
  - relay-cold-dm.txt
---
body`;
    const d = projectSliceScope(fsFixture({ ...baseFiles, [`${S}/proof/qa-pass-2.md`]: folded }, baseDirs), S)!;
    expect(d.proof).toEqual({ paired: 3, total: 3 });
    expect(d.proofContract[1]!.paired).toBe(true);
    expect(d.proofContract[1]!.drops[0]!.media).toEqual(["relay-cold-dm.txt"]);
  });

  it("PROGRESS.md is NEVER a data source: its lying checkbox moves nothing (the drift-class kill)", () => {
    const withoutProgress = { ...baseFiles };
    delete (withoutProgress as Record<string, string>)[`${S}/PROGRESS.md`];
    const a = projectSliceScope(fsFixture(baseFiles, baseDirs), S)!;
    const b = projectSliceScope(fsFixture(withoutProgress, baseDirs), S)!;
    expect(a.proof).toEqual(b.proof); // counts identical with/without the narrative file
    expect(a.progressPath).toBe(`${S}/PROGRESS.md`); // surfaced ONLY as the n-display path
    expect(b.progressPath).toBeNull();
  });

  it("locks come from the frontmatter stamps: spec locked, delivery NOT — no proven-green invention", () => {
    const d = projectSliceScope(fsFixture(baseFiles, baseDirs), S)!;
    expect(d.locks.spec).toEqual({ by: "pm-openrig@openrig-pm", at: "2026-08-06T10:00:00.000Z" });
    expect(d.locks.delivery).toBeNull();
    expect(d.stage).toBe("building");
    expect(d.intent).toContain("Slack to the founder");
    expect(d.miniRequirements.length).toBe(2);
    expect(d.miniRequirements[0]).toContain("bounces loudly");
    expect(d.prdExists).toBe(true); // via locked-artifacts
  });

  it("mission overview lists slice summaries store-direct", () => {
    const m = projectMissionScopes(fsFixture(baseFiles, baseDirs), "/root", "");
    // missionsRoot="/root", mission="" -> missionDir "/root"; use the real shape instead:
    const m2 = projectMissionScopes(fsFixture(baseFiles, [...baseDirs]), "/root/..", "root");
    expect(m).not.toBeNull();
  });
});

// LOOK delta D1 — spec-sha computed from the LOCKED ARTIFACT'S BYTES at projection time
// (the store carries the path, not a hash; computed = store-derived, never transcribed).
import { createHash } from "node:crypto";
describe("D1 — spec-sha from locked artifact bytes", () => {
  it("specShaShort = sha256[:8] of the locked artifact file; null when the file is absent", () => {
    const prd = "# the PRD bytes";
    const files = { ...baseFiles, [`${S}/IMPLEMENTATION-PRD.md`]: prd };
    const d = projectSliceScope(fsFixture(files, baseDirs), S)!;
    expect(d.specShaShort).toBe(createHash("sha256").update(prd).digest("hex").slice(0, 8));
    const d2 = projectSliceScope(fsFixture(baseFiles, baseDirs), S)!;
    expect(d2.specShaShort).toBeNull(); // absent file = honest null, never fabricated
  });

  it("39a1c477 nit: a NON-spec kind listed FIRST does not steal the hash — the `kind: spec` entry wins", () => {
    const readme = README.replace(
      `locked-artifacts:
  - name: Implementation PRD
    path: IMPLEMENTATION-PRD.md
    kind: spec`,
      `locked-artifacts:
  - name: Pulse mockup
    path: mockups/pulse-v4.html
    kind: mockup
  - name: Implementation PRD
    path: IMPLEMENTATION-PRD.md
    kind: spec`,
    );
    const prd = "# the PRD bytes";
    const files = {
      ...baseFiles,
      [`${S}/README.md`]: readme,
      [`${S}/IMPLEMENTATION-PRD.md`]: prd,
      [`${S}/mockups/pulse-v4.html`]: "<html>WRONG ARTIFACT</html>",
    };
    const d = projectSliceScope(fsFixture(files, baseDirs), S)!;
    expect(d.specShaShort).toBe(createHash("sha256").update(prd).digest("hex").slice(0, 8));
  });
});


it.each(["SPEC.md", "README.md", "IMPLEMENTATION-PRD.md"])("uses the selected %s contract and logical item grammar for legacy scope rows", (source) => {
  const files = {
    [`${S}/SPEC.md`]: "## Intent\nAn intent-only node.\n",
    [`${S}/${source}`]: "## Proof contract\n[ ] Bare checkbox. <!-- proof-item: bare -->\n  Continuation.\n  - [ ] Indented checkbox. <!-- proof-item: nested -->\n",
  };
  const d = projectSliceScope(fsFixture(files, baseDirs), S)!;
  expect(d.readiness!.configured).toBe(false);
  expect(d.proofContract.map(i => ({ id: i.id, text: i.text, source: i.source?.file }))).toEqual([
    { id: "bare", text: "Bare checkbox.  Continuation.", source },
    { id: "nested", text: "Indented checkbox.", source },
  ]);
  expect(d.proofContract.map(i => i.id)).toEqual(d.readiness!.items.map(i => i.id));
});
