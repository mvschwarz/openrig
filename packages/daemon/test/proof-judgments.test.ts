import { composeDelivered, extractProofContract } from "../src/domain/review/compose.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { tmpdir } from "node:os";
import YAML from "yaml";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { evidenceAt, proofFs } from "../src/domain/proof/judgments.js";
import { watchProofSources } from "../src/domain/proof/source-watch.js";
import type { EventBus } from "../src/domain/event-bus.js";
import { Hono } from "hono";
import { proofRoutes } from "../src/routes/proof.js";
import { scopesRoutes } from "../src/routes/scopes.js";
import { readSliceReadiness, readMissionReadiness, readProjectReadiness, recordJudgment, type JudgeInput } from "../src/domain/proof/judgments.js";

vi.mock("node:fs", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, readFileSync: vi.fn(actual.readFileSync) };
});

const fixtures: string[] = [];
afterEach(() => { for (const p of fixtures.splice(0)) fs.rmSync(p, { recursive: true, force: true }); });
function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "proof-judgment-"))); fixtures.push(root);
  const missions = join(root, "missions"), mission = join(missions, "trial");
  const write = (p: string, data: string | object) => { fs.mkdirSync(join(p, ".."), { recursive: true }); fs.writeFileSync(p, typeof data === "string" ? data : YAML.stringify(data)); };
  write(join(root, "project.yaml"), { kind: "project", metadata: { id: "trial" }, proofPolicy: { judges: ["judge@trial"] }, missions: { root: "missions" } });
  const members = ["01-alpha", "02-beta"].map((s, i) => ({ ref: `slices/${s}/slice.yaml`, order: i + 1, active: true }));
  write(join(mission, "mission.yaml"), { kind: "mission", metadata: { name: "trial", status: "active" }, composition: { slices: members } });
  for (const [i, s] of ["01-alpha", "02-beta"].entries()) {
    const dir = join(mission, "slices", s);
    write(join(dir, "slice.yaml"), { kind: "slice", metadata: { id: s, status: "draft" }, execution: { depends_on: i ? ["01-alpha"] : [] } });
    write(join(dir, "SPEC.md"), `---\nid: ${s}\nstatus: done\n---\n# ${s}\n\n## Proof contract\n- [x] Prove ${s}.\n`);
    write(join(dir, "proof", "evidence.md"), `Observed outcome for ${s}.\n`);
  }
  const alpha = join(mission, "slices", "01-alpha"), beta = join(mission, "slices", "02-beta");
  function input(scope = "trial/slices/01-alpha", verdict: JudgeInput["verdict"] = "accept"): JudgeInput {
    const item = readSliceReadiness(join(missions, scope)).items[0]!;
    return { scope, item: item.id, verdict, reason: `Independent ${verdict} judgment`, evidence: ["proof/evidence.md"], expectedRevision: item.revision, expectedPrevious: item.judgment?.id ?? null };
  }
  const judge = (v = input(), actor = "judge@trial") => recordJudgment(missions, v, actor, "transport:v1");
  return { root, missions, mission, alpha, beta, write, input, judge };
}

describe("attributed proof judgments and derived readiness", () => {
  it("a slice in Studio's plan shape (SPEC.md R items, no checkbox contract): its Rs are the judged items, and DELIVERED follows them", () => {
    const f = fixture();
    f.write(join(f.alpha, "SPEC.md"), "---\nid: 01-alpha\n---\n# 01-alpha\n\n## Requirements\n\n<!-- For example: - R9. Not a promise. -->\n- R1. Book a class. Observable: it shows under My bookings.\n- **R2.** Cancel it. Observable: the place frees.\n");
    const before = readSliceReadiness(f.alpha);
    expect(before.issues).not.toContain("No authored proof contract");
    expect(before.items.map((i) => [i.id, i.text])).toEqual([["R1", "Book a class."], ["R2", "Cancel it."]]);
    const r1 = before.items[0]!;
    f.judge({ scope: "trial/slices/01-alpha", item: "R1", verdict: "accept", reason: "Booked and saw it", evidence: ["proof/evidence.md"], expectedRevision: r1.revision, expectedPrevious: null });
    const after = readSliceReadiness(f.alpha);
    expect(after.items.find((i) => i.id === "R1")!.state).toBe("accepted");
    expect(after.items.find((i) => i.id === "R2")!.state).toBe("pending");
  });

  it("an exact R id selects that R, even when an earlier R's promise is that id: the judgment is recorded on R2, not R1", () => {
    const f = fixture();
    f.write(join(f.alpha, "SPEC.md"), "---\nid: 01-alpha\n---\n# 01-alpha\n\n## Requirements\n\n- R1. R2 **Observable:** the alias shows.\n- R2. Cancel it. Observable: the place frees.\n");
    const before = readSliceReadiness(f.alpha);
    expect(before.items.map((i) => [i.id, i.text])).toEqual([["R1", "R2"], ["R2", "Cancel it."]]);
    const r2 = before.items[1]!;
    const { judgment } = f.judge({ scope: "trial/slices/01-alpha", item: "R2", verdict: "accept", reason: "Cancelled and saw it free", evidence: ["proof/evidence.md"], expectedRevision: r2.revision, expectedPrevious: null });
    expect(judgment.itemId).toBe("R2");
    const after = readSliceReadiness(f.alpha);
    expect(after.items.find((i) => i.id === "R2")!.state).toBe("accepted");
    expect(after.items.find((i) => i.id === "R1")!.state).toBe("pending");
  });

  it("an R's citation is its own line in SPEC.md, never an earlier example (commented or fenced) that repeats it", () => {
    const f = fixture();
    const spec = "---\nid: 01-alpha\n---\n# 01-alpha\n\n## Requirements\n\n<!-- For example:\n- R1. Book a class. Observable: it shows. -->\n```md\n- R2. Cancel it. Observable: the place frees.\n```\n- R1. Book a class. Observable: it shows.\n- R2. Cancel it. Observable: the place frees.\n";
    f.write(join(f.alpha, "SPEC.md"), spec);
    const lines = spec.split("\n"), at = (text: string) => lines.lastIndexOf(text) + 1;
    expect(readSliceReadiness(f.alpha).items.map((i) => [i.id, i.source])).toEqual([
      ["R1", { file: "SPEC.md", line: at("- R1. Book a class. Observable: it shows.") }], ["R2", { file: "SPEC.md", line: at("- R2. Cancel it. Observable: the place frees.") }]]);
  });

  it("a comment inside a wrapped bold R label is removed as Work removes it: both Rs are judged, each cited at its own line", () => {
    const f = fixture();
    const spec = "---\nid: 01-alpha\n---\n# 01-alpha\n\n## Requirements\n\n- **R1. Book <!-- a note\nover two lines -->a class.** Observable: booking visible.\n- R2. Cancel. Observable: cancellation visible.\n";
    f.write(join(f.alpha, "SPEC.md"), spec);
    const lines = spec.split("\n");
    expect(readSliceReadiness(f.alpha).items.map((i) => [i.id, i.text, i.source.line])).toEqual([
      ["R1", "Book a class.", lines.findIndex((l) => l.startsWith("- **R1.")) + 1], ["R2", "Cancel.", lines.findIndex((l) => l.startsWith("- R2.")) + 1]]);
  });

  it("an accepted R asks for a new judgment when its Observable check changes, as when its promise does", () => {
    const f = fixture();
    const spec = (check: string) => `---\nid: 01-alpha\n---\n# 01-alpha\n\n## Requirements\n\n- R1. Book a class. Observable: ${check}\n`;
    f.write(join(f.alpha, "SPEC.md"), spec("it shows under My bookings."));
    const r1 = readSliceReadiness(f.alpha).items[0]!;
    f.judge({ scope: "trial/slices/01-alpha", item: "R1", verdict: "accept", reason: "Booked and saw it", evidence: ["proof/evidence.md"], expectedRevision: r1.revision, expectedPrevious: null });
    expect(readSliceReadiness(f.alpha).items[0]!.state).toBe("accepted");
    f.write(join(f.alpha, "SPEC.md"), spec("an email confirms it."));
    expect(readSliceReadiness(f.alpha).items[0]!.state).not.toBe("accepted");
  });

  it("an IMPLEMENTATION-PRD.md with no proof contract section leaves the slice's R list as its promises", () => {
    const f = fixture();
    f.write(join(f.alpha, "SPEC.md"), "---\nid: 01-alpha\n---\n# 01-alpha\n\n## Requirements\n\n- R1. Book a class. Observable: it shows.\n- R2. Cancel it. Observable: the place frees.\n");
    f.write(join(f.alpha, "IMPLEMENTATION-PRD.md"), "# Plan\n\n## Approach\n\nA booking form.\n");
    expect(readSliceReadiness(f.alpha).items.map((i) => i.id)).toEqual(["R1", "R2"]);
  });

  it("a Proof contract that holds only a comment authors nothing: the slice's R list is what's judged", () => {
    const f = fixture();
    f.write(join(f.alpha, "SPEC.md"), "---\nid: 01-alpha\n---\n# 01-alpha\n\n## Requirements\n\n- R1. Book a class. Observable: it shows.\n\n## Proof contract\n\n<!-- checkboxes go here -->\n");
    expect(readSliceReadiness(f.alpha).items.map((i) => i.id)).toEqual(["R1"]);
  });

  it("a selector that names two checkbox items (one's id, another's position) is refused; each form alone still selects", () => {
    const f = fixture();
    f.write(join(f.alpha, "SPEC.md"), "---\nid: 01-alpha\n---\n# 01-alpha\n\n## Proof contract\n- [ ] First promise.\n- [ ] Second promise. <!-- proof-item: 1 -->\n");
    const [first, second] = readSliceReadiness(f.alpha).items;
    const judge = (item: string, rev: string) => f.judge({ scope: "trial/slices/01-alpha", item, verdict: "accept", reason: "seen", evidence: ["proof/evidence.md"], expectedRevision: rev, expectedPrevious: null });
    expect(() => judge("1", second!.revision)).toThrow("names more than one item");
    expect(judge("First promise.", first!.revision).judgment.itemId).toBe(first!.id);
    expect(judge("2", second!.revision).judgment.itemId).toBe("1");
  });

  it("a number names the R at that position, even when an earlier R's promise is that number", () => {
    const f = fixture();
    f.write(join(f.alpha, "SPEC.md"), "---\nid: 01-alpha\n---\n# 01-alpha\n\n## Requirements\n\n- R1. 2 **Observable:** the number shows.\n- R2. Cancel it. Observable: the place frees.\n");
    const r2 = readSliceReadiness(f.alpha).items[1]!;
    expect(f.judge({ scope: "trial/slices/01-alpha", item: "2", verdict: "accept", reason: "seen", evidence: ["proof/evidence.md"], expectedRevision: r2.revision, expectedPrevious: null }).judgment.itemId).toBe("R2");
  });

  it("an R's number is matched whatever its case, as an evidence ref reads it: r1 judges R1", () => {
    const f = fixture();
    f.write(join(f.alpha, "SPEC.md"), "---\nid: 01-alpha\n---\n# 01-alpha\n\n## Requirements\n\n- R1. Book a class. Observable: it shows.\n");
    const r1 = readSliceReadiness(f.alpha).items[0]!;
    expect(f.judge({ scope: "trial/slices/01-alpha", item: "r1", verdict: "accept", reason: "seen", evidence: ["proof/evidence.md"], expectedRevision: r1.revision, expectedPrevious: null }).judgment.itemId).toBe("R1");
  });

  it("a checkbox item and an R that share an id keep their own judgments: restoring the checkbox contract restores its acceptance", () => {
    const f = fixture(), file = join(f.alpha, "SPEC.md");
    const checkbox = "---\nid: 01-alpha\n---\n# 01-alpha\n\n## Proof contract\n- [ ] Book a class. <!-- proof-item: R1 -->\n";
    f.write(file, checkbox);
    f.judge();
    expect(readSliceReadiness(f.alpha).items[0]!.state).toBe("accepted");
    f.write(file, "---\nid: 01-alpha\n---\n# 01-alpha\n\n## Requirements\n\n- R1. Book a class. Observable: it shows.\n");
    const r = readSliceReadiness(f.alpha).items[0]!;
    expect([r.id, r.judgment]).toEqual(["R1", null]);
    f.judge({ ...f.input(), verdict: "reject", evidence: undefined });
    expect(readSliceReadiness(f.alpha).items[0]!.state).toBe("rejected");
    f.write(file, checkbox);
    expect(readSliceReadiness(f.alpha).items[0]!.state).toBe("accepted");
  });

  it.each([
    ["copied-receipt", "covered"], ["proof-directory", "covered"], ["slice-directory", "covered"],
    ["copied-receipt", "changed"], ["copied-receipt", "missing"], ["copied-receipt", "hash-free"],
  ])("keeps coverage unknown for a %s from another scope with %s bytes", (moved, bytes) => {
    const f = fixture(), file = join(f.root, "page.html"), receipt = join(f.alpha, "proof/judgments/00000001.md");
    f.write(file, "Reviewed page");
    let original = f.judge({ ...f.input(), subject: { kind: "artifact", ref: file } }).judgment;
    if (bytes === "hash-free") {
      const { id: _id, subjectHash: _hash, ...payload } = original;
      original = { ...payload, id: createHash("sha256").update(JSON.stringify(payload)).digest("hex") };
      f.write(receipt, `---\n${YAML.stringify(original)}---\n`);
    }
    let selected = f.beta;
    if (moved === "slice-directory") {
      selected = join(f.mission, "slices/03-relocated"); fs.renameSync(f.alpha, selected);
    } else {
      f.write(join(selected, "SPEC.md"), fs.readFileSync(join(f.alpha, "SPEC.md"), "utf8"));
      if (moved === "proof-directory") {
        fs.renameSync(join(selected, "proof"), join(selected, "saved-proof"));
        fs.renameSync(join(f.alpha, "proof"), join(selected, "proof"));
      } else {
        fs.mkdirSync(join(selected, "proof/judgments"), { recursive: true });
        fs.copyFileSync(receipt, join(selected, "proof/judgments/00000001.md"));
      }
    }
    if (bytes === "changed") f.write(file, "Replacement page");
    if (bytes === "missing") fs.unlinkSync(file);
    const hash = vi.spyOn(proofFs, "hashFile");
    try {
      const item = readSliceReadiness(selected).items[0]!;
      expect(item).toMatchObject({ state: "unknown", judgment: original, subjectCoverage: { state: "unknown" },
        judges: [{ actor: "judge@trial", subjectCoverage: { state: "unknown" } }] });
      expect(item.subjectCoverage).not.toHaveProperty("currentSha256");
      expect(hash.mock.calls.some(([target]) => target === file)).toBe(false);
    } finally { hash.mockRestore(); }
  });

  it.each(["item", "policy"])("retains item and judge coverage for a same-scope %s change", changed => {
    const f = fixture(), file = join(f.root, "page.html"), spec = join(f.alpha, "SPEC.md");
    f.write(file, "Reviewed page"); f.write(spec, "## Proof contract\n- [ ] The page is usable. <!-- proof-item: page -->\n");
    const original = f.judge({ ...f.input(), subject: { kind: "artifact", ref: file } }).judgment;
    if (changed === "item") f.write(spec, "## Proof contract\n- [ ] The page is accessible. <!-- proof-item: page -->\n");
    else {
      const project = YAML.parse(fs.readFileSync(join(f.root, "project.yaml"), "utf8"));
      project.proofPolicy.everyJudge = true; f.write(join(f.root, "project.yaml"), project);
    }
    expect(readSliceReadiness(f.alpha).items[0]).toMatchObject({ state: "unknown", judgment: original,
      subjectCoverage: { state: "covered" }, judges: [{ actor: "judge@trial", subjectCoverage: { state: "covered" } }] });
  });

  it.each(["slice-file", "slice-directory", "absolute", "project-relative"])("keeps the inferred subject's link name for %s evidence", mode => {
    const f = fixture(), first = join(f.alpha, "proof/first/evidence.md"), second = join(f.alpha, "proof/second/evidence.md");
    f.write(first, "Reviewed evidence"); f.write(second, "Replacement evidence");
    const directory = mode === "slice-directory", link = join(f.alpha, directory ? "proof/current" : "proof/current.md");
    const target = (file: string) => directory ? dirname(file) : file;
    fs.symlinkSync(target(first), link, directory ? "junction" : "file");
    const named = directory ? join(link, "evidence.md") : link;
    const projectRef = relative(f.root, named).split(sep).join("/");
    const raw = mode === "absolute" ? named : mode === "project-relative" ? projectRef : relative(f.alpha, named);
    const evidence = evidenceAt(f.root, f.alpha, raw), request = { ...f.input(), evidence: [raw] };
    const accepted = f.judge(request);
    expect(accepted.judgment.evidence).toEqual([evidence]);
    expect(accepted.judgment.subject).toEqual({ kind: "artifact", ref: evidence.ref });
    expect(f.judge(request)).toMatchObject({ replayed: true, judgment: accepted.judgment });
    fs.unlinkSync(link); fs.symlinkSync(target(second), link, directory ? "junction" : "file");
    expect(readSliceReadiness(f.alpha).items[0]).toMatchObject({ state: "accepted", judgment: accepted.judgment,
      subjectCoverage: { state: "changed", ref: projectRef } });
  });

  it("reports changed and missing subject bytes without rewriting the original verdict", () => {
    const f = fixture(), file = join(f.root, "page.html");
    f.write(file, "<h1>Reviewed page</h1>");
    const request = { ...f.input(), subject: { kind: "artifact" as const, ref: file } };
    const accepted = f.judge(request);
    expect(accepted.readiness.items[0]!.subjectCoverage).toMatchObject({ state: "covered", ref: "page.html" });
    f.write(file, "<h1>Replacement under the same name</h1>");
    const changed = readSliceReadiness(f.alpha);
    expect(changed.items[0]).toMatchObject({ state: "accepted", subjectCoverage: { state: "changed" }, judgment: accepted.judgment });
    expect(changed.revision).not.toBe(accepted.readiness.revision);
    expect(f.judge(request)).toMatchObject({ replayed: true, judgment: accepted.judgment });
    fs.unlinkSync(file);
    expect(readSliceReadiness(f.alpha).items[0]).toMatchObject({ subjectCoverage: { state: "missing" }, judgment: accepted.judgment });
  });

  it("retains an inferred link identity when the verdict is corrected without a new subject", () => {
    const f = fixture(), first = join(f.alpha, "proof/first.md"), second = join(f.alpha, "proof/second.md"), link = join(f.alpha, "proof/current.md");
    f.write(first, "Reviewed evidence"); f.write(second, "Replacement evidence"); fs.symlinkSync(first, link, "file");
    const accepted = f.judge({ ...f.input(), evidence: ["proof/current.md"] });
    const corrected = f.judge({ ...f.input(), evidence: ["proof/current.md"], reason: "Corrected explanation" });
    expect(corrected.judgment.subject).toEqual(accepted.judgment.subject);
    fs.unlinkSync(link); fs.symlinkSync(second, link, "file");
    expect(readSliceReadiness(f.alpha).items[0]).toMatchObject({ state: "accepted", judgment: corrected.judgment,
      subjectCoverage: { state: "changed", ref: "missions/trial/slices/01-alpha/proof/current.md" } });
  });

  it("leaves an explicit parent-segment subject unhashed before resolving its link", () => {
    const f = fixture(), link = join(f.root, "current");
    for (const name of ["first", "second"]) {
      f.write(join(f.root, name, "page.html"), `${name} page`);
      fs.mkdirSync(join(f.root, name, "nested"));
    }
    f.write(join(f.root, "page.html"), "Collapsed path page");
    fs.symlinkSync(join(f.root, "first/nested"), link, "junction");
    const accepted = f.judge({ ...f.input(), subject: { kind: "artifact", ref: "current/../page.html" } });
    fs.unlinkSync(link); fs.symlinkSync(join(f.root, "second/nested"), link, "junction");
    expect(readSliceReadiness(f.alpha).items[0]).toMatchObject({ state: "accepted", judgment: accepted.judgment,
      subjectCoverage: { state: "not-recorded" } });
    expect(accepted.judgment).not.toHaveProperty("subjectHash");
    const correction = f.judge({ ...f.input(), reason: "Corrected explanation" });
    expect(correction.judgment.subject.ref).toBe("current/../page.html");
    expect(correction.judgment).not.toHaveProperty("subjectHash");
  });

  it("keeps legitimate parent-segment evidence and its canonical inferred subject", () => {
    const f = fixture(), file = join(f.root, "page.html"); f.write(file, "Reviewed page");
    const accepted = f.judge({ ...f.input(), evidence: ["../../../../page.html"] });
    expect(accepted.judgment).toMatchObject({ evidence: [{ ref: "page.html" }],
      subject: { kind: "artifact", ref: "page.html" }, subjectHash: { ref: "page.html" } });
    expect(accepted.readiness.items[0]).toMatchObject({ state: "accepted", subjectCoverage: { state: "covered" } });
  });

  it("hashes double dots in a filename when they are not a parent segment", () => {
    const f = fixture(); f.write(join(f.root, "page..html"), "Reviewed page");
    expect(f.judge({ ...f.input(), subject: { kind: "artifact", ref: "page..html" } }).judgment.subjectHash).toMatchObject({ ref: "page..html" });
  });

  it("leaves an inherited hash off after a hash-free correction until a subject is explicit", () => {
    const f = fixture(), first = join(f.alpha, "proof/first.md"), second = join(f.alpha, "proof/second.md"), link = join(f.alpha, "proof/current.md");
    f.write(first, "Reviewed evidence"); f.write(second, "Replacement evidence"); fs.symlinkSync(first, link, "file");
    expect(f.judge({ ...f.input(), evidence: ["proof/current.md"] }).judgment.subjectHash).toMatchObject({
      ref: "missions/trial/slices/01-alpha/proof/current.md" });
    fs.unlinkSync(link);
    const withdrawal = f.judge({ ...f.input(undefined, "withdraw"), evidence: undefined, reason: "Path unavailable" });
    expect(withdrawal.judgment).not.toHaveProperty("subjectHash");
    fs.symlinkSync(first, link, "file");
    const corrected = f.judge({ ...f.input(), evidence: ["proof/current.md"], reason: "Path restored" });
    fs.unlinkSync(link); fs.symlinkSync(second, link, "file");
    expect(readSliceReadiness(f.alpha).items[0]).toMatchObject({ state: "accepted", judgment: corrected.judgment,
      subjectCoverage: { state: "not-recorded" } });
    expect(corrected.judgment).not.toHaveProperty("subjectHash");
    const explicit = f.judge({ ...f.input(), evidence: ["proof/current.md"], subject: { kind: "artifact", ref: link }, reason: "Re-establish named subject" });
    expect(explicit.judgment.subjectHash).toMatchObject({ ref: "missions/trial/slices/01-alpha/proof/current.md" });
    f.write(second, "Another replacement");
    expect(readSliceReadiness(f.alpha).items[0]).toMatchObject({ judgment: explicit.judgment, subjectCoverage: { state: "changed" } });
  });

  it("keeps unreadable subjects unknown and hashing failures advisory when recording", () => {
    const f = fixture(), file = join(f.root, "page.html"); f.write(file, "reviewed");
    const accepted = f.judge({ ...f.input(), subject: { kind: "artifact", ref: file } });
    const hashFile = proofFs.hashFile!;
    const unreadable = vi.spyOn(proofFs, "hashFile").mockImplementation(p => {
      if (p === file) throw new Error("unreadable subject");
      return hashFile(p);
    });
    try {
      expect(readSliceReadiness(f.alpha).items[0]).toMatchObject({ subjectCoverage: { state: "unknown" }, judgment: accepted.judgment });
      expect(f.judge({ ...f.input(undefined, "reject"), subject: { kind: "artifact", ref: file } }).judgment.verdict).toBe("reject");
      expect(readSliceReadiness(f.alpha).items[0]).toMatchObject({ state: "rejected", subjectCoverage: { state: "not-recorded" } });
    } finally { unreadable.mockRestore(); }
  });

  it("leaves older, non-file, missing-at-record and outside subjects not recorded", () => {
    for (const subject of [{ kind: "commit" as const, ref: "abc123" }, { kind: "artifact" as const, ref: "missing.html" },
      { kind: "artifact" as const, ref: join(tmpdir(), "outside-project.html") }]) {
      const f = fixture();
      expect(f.judge({ ...f.input(), subject }).readiness.items[0]!.subjectCoverage.state).toBe("not-recorded");
    }
    const f = fixture(); f.judge();
    const file = join(f.alpha, "proof/judgments/00000001.md");
    const receipt = YAML.parse(/^---\n([\s\S]*?)\n---/.exec(fs.readFileSync(file, "utf8"))![1]!);
    delete receipt.subjectHash;
    const { id: _id, ...payload } = receipt;
    f.write(file, `---\n${YAML.stringify({ ...payload, id: createHash("sha256").update(JSON.stringify(payload)).digest("hex") })}---\n`);
    expect(readSliceReadiness(f.alpha).items[0]).toMatchObject({ state: "accepted", subjectCoverage: { state: "not-recorded" } });
  });

  it("hashes binary evidence and subjects in proof and scopes routes without a whole-file allocation", async () => {
    const f = fixture(), file = join(f.root, "film.bin"), bytes = Buffer.alloc(8 * 1024 * 1024 + 17, 0x81);
    fs.writeFileSync(file, bytes);
    const expected = createHash("sha256").update(bytes).digest("hex");
    const readFile = vi.mocked(fs.readFileSync).getMockImplementation()!;
    const allocationBudget = vi.mocked(fs.readFileSync).mockImplementation((...args: Parameters<typeof fs.readFileSync>) => {
      if (args[0] === file) throw new Error("Fixture cannot allocate an entire film");
      return readFile(...args);
    });
    try {
      expect(evidenceAt(f.root, f.alpha, file)).toEqual({ ref: "film.bin", sha256: expected });
      const accepted = f.judge({ ...f.input(), evidence: [file], subject: { kind: "artifact", ref: file } });
      expect(accepted.judgment.subjectHash).toEqual({ ref: "film.bin", sha256: expected });
      expect(readSliceReadiness(f.alpha).items[0]).toMatchObject({ state: "accepted", subjectCoverage: { state: "covered", currentSha256: expected } });
      const app = new Hono();
      app.use("*", async (c, next) => {
        c.set("sliceIndexer" as never, { isReady: () => true, slicesRoot: f.missions, invalidate() {} } as never);
        await next();
      });
      app.route("/api/proof", proofRoutes()); app.route("/api/scopes", scopesRoutes());
      const proof = await (await app.request("/api/proof?scope=trial/slices/01-alpha")).json();
      const detail = await (await app.request("/api/scopes/slice?mission=trial&slice=01-alpha")).json();
      const mission = await (await app.request("/api/scopes?mission=trial")).json();
      expect(proof).toMatchObject(detail.readiness);
      expect(detail.readiness).toMatchObject({ state: "ready", items: [{ subjectCoverage: { state: "covered" } }] });
      expect(mission.slices.find((s: { dirName: string }) => s.dirName === "01-alpha").readiness).toEqual(detail.readiness);
      expect(mission.readiness.slices.find((s: { id: string }) => s.id === "01-alpha").readiness).toEqual(detail.readiness);
    } finally { allocationBudget.mockImplementation(readFile); }
  });

  it("hashes empty files and keeps escaped symlink subjects advisory", () => {
    const f = fixture(), file = join(f.root, "empty.html"); f.write(file, "");
    const accepted = f.judge({ ...f.input(), subject: { kind: "artifact", ref: "empty.html" } });
    expect(accepted.judgment.subjectHash?.sha256).toBe(createHash("sha256").digest("hex"));
    const outside = fixture(), external = join(outside.root, "external.html"); outside.write(external, "external");
    fs.unlinkSync(file); fs.symlinkSync(external, file);
    expect(readSliceReadiness(f.alpha).items[0]).toMatchObject({ subjectCoverage: { state: "unknown" }, judgment: accepted.judgment });
    const rejected = f.judge({ ...f.input(undefined, "reject"), subject: { kind: "artifact", ref: "empty.html" } });
    expect(rejected.readiness.items[0]).toMatchObject({ state: "rejected", subjectCoverage: { state: "not-recorded" } });
  });

  it("reports each judge's file coverage while retaining their own verdicts", () => {
    const f = fixture();
    f.write(join(f.alpha, "slice.yaml"), { proofPolicy: { judges: ["judge@trial", "other@trial"], everyJudge: true } });
    f.write(join(f.root, "first.html"), "first"); f.write(join(f.root, "second.html"), "second");
    f.judge({ ...f.input(), subject: { kind: "artifact", ref: "first.html" } });
    const before = f.judge({ ...f.input(undefined, "reject"), subject: { kind: "artifact", ref: "second.html" } }, "other@trial");
    f.write(join(f.root, "first.html"), "changed");
    expect(readSliceReadiness(f.alpha).items[0]).toMatchObject({ state: "rejected", judges: [
      { actor: "judge@trial", state: "accepted", subjectCoverage: { state: "changed" } },
      { actor: "other@trial", state: "rejected", subjectCoverage: { state: "covered" } },
    ] });
    expect(readSliceReadiness(f.alpha).revision).not.toBe(before.readiness.revision);
  });

  it("rechecks an artifact's named path after an internal symlink is retargeted", () => {
    const f = fixture();
    f.write(join(f.root, "first.html"), "reviewed"); f.write(join(f.root, "second.html"), "replacement");
    const alias = join(f.root, "page.html"); fs.symlinkSync(join(f.root, "first.html"), alias);
    f.judge({ ...f.input(), subject: { kind: "artifact", ref: "page.html" } });
    fs.unlinkSync(alias); fs.symlinkSync(join(f.root, "second.html"), alias);
    expect(readSliceReadiness(f.alpha).items[0]).toMatchObject({ state: "accepted", subjectCoverage: { state: "changed", ref: "page.html" } });
  });

  it("records absolute subject paths through a project alias, retaining the internal leaf name", () => {
    const f = fixture(), holder = fs.mkdtempSync(join(tmpdir(), "proof-project-alias-")); fixtures.push(holder);
    const alias = join(holder, "project"); fs.symlinkSync(f.root, alias, "junction");
    f.write(join(f.root, "first.html"), "reviewed"); f.write(join(f.root, "second.html"), "replacement");
    const named = join(f.root, "page.html"); fs.symlinkSync(join(f.root, "first.html"), named);
    const result = recordJudgment(join(alias, "missions"), { ...f.input(), subject: { kind: "artifact", ref: join(alias, "page.html") } }, "judge@trial", "transport:v1");
    expect(result.judgment.subjectHash?.ref).toBe("page.html");
    expect(result.readiness.items[0]!.subjectCoverage.state).toBe("covered");
    fs.unlinkSync(named); fs.symlinkSync(join(f.root, "second.html"), named);
    expect(readSliceReadiness(f.alpha).items[0]!.subjectCoverage.state).toBe("changed");
    const outsideLeaf = join(holder, "outside.html"); fs.symlinkSync(named, outsideLeaf);
    expect(f.judge({ ...f.input(undefined, "reject"), subject: { kind: "artifact", ref: outsideLeaf } }).judgment.subjectHash).toBeUndefined();
  });

  it("preserves an internal directory alias when checking the named subject again", () => {
    const f = fixture(); f.write(join(f.root, "first", "page.html"), "reviewed"); f.write(join(f.root, "second", "page.html"), "replacement");
    const alias = join(f.root, "current"); fs.symlinkSync(join(f.root, "first"), alias, "junction");
    const result = f.judge({ ...f.input(), subject: { kind: "artifact", ref: "current/page.html" } });
    expect(result.judgment.subjectHash?.ref).toBe("current/page.html");
    fs.unlinkSync(alias); fs.symlinkSync(join(f.root, "second"), alias, "junction");
    expect(readSliceReadiness(f.alpha).items[0]!.subjectCoverage.state).toBe("changed");
  });

  it.each([
    { catalogAlias: false, first: "first" }, { catalogAlias: true, first: "first" },
    { catalogAlias: false, first: "." }, { catalogAlias: true, first: "." },
  ])("preserves internal directory names through a root alias: %j", ({ catalogAlias, first }) => {
    const f = fixture(), holder = fs.mkdtempSync(join(tmpdir(), "proof-root-directory-alias-")); fixtures.push(holder);
    const rootAlias = join(holder, "project"); fs.symlinkSync(f.root, rootAlias, "junction");
    f.write(join(f.root, first, "page.html"), "reviewed"); f.write(join(f.root, "second", "page.html"), "replacement");
    const current = join(f.root, "current"); fs.symlinkSync(join(f.root, first), current, "junction");
    const result = recordJudgment(catalogAlias ? join(rootAlias, "missions") : f.missions,
      { ...f.input(), subject: { kind: "artifact", ref: join(rootAlias, "current", "page.html") } }, "judge@trial", "transport:v1");
    expect(result.readiness.items[0]!.subjectCoverage.state).toBe("covered");
    fs.unlinkSync(current); fs.symlinkSync(join(f.root, "second"), current, "junction");
    expect(readSliceReadiness(f.alpha).items[0]).toMatchObject({ state: "accepted", judgment: result.judgment,
      subjectCoverage: { state: "changed", ref: "current/page.html" } });
  });

  it("prepares the same evidence identity that judgments use in nested mission roots", async () => {
    const f = fixture(), nested = join(f.root, "work", "initiatives");
    fs.mkdirSync(join(f.root, "work"));
    fs.renameSync(f.missions, nested);
    const alpha = join(nested, "trial", "slices", "01-alpha");
    const app = new Hono();
    app.use("*", async (c, next) => { c.set("sliceIndexer" as never, { isReady: () => true, slicesRoot: nested, invalidate() {} } as never); await next(); });
    app.route("/api/proof", proofRoutes());
    const read = await app.request("/api/proof?scope=trial/slices/01-alpha&evidence=proof/evidence.md");
    expect(read.status).toBe(200);
    const prepared = await read.json(), item = prepared.items[0];
    expect(prepared.preparedEvidence[0].ref).toBe("work/initiatives/trial/slices/01-alpha/proof/evidence.md");
    const input = { scope: "trial/slices/01-alpha", item: item.id, verdict: "accept", reason: "Prepared observed outcome", evidence: ["proof/evidence.md"], expectedEvidence: prepared.preparedEvidence, expectedRevision: item.revision, expectedPrevious: null };
    const post = () => app.request("/api/proof/judge", { method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "judge@trial" }, body: JSON.stringify(input) });
    const evidence = join(alpha, "proof", "evidence.md"), original = fs.readFileSync(evidence);
    fs.writeFileSync(evidence, "Changed after preparation");
    const stale = await post(); expect(stale.status).toBe(409); expect((await stale.json()).error).toBe("evidence_conflict");
    expect(fs.existsSync(join(alpha, "proof", "judgments"))).toBe(false);
    fs.writeFileSync(evidence, original);
    const accepted = await post(); expect(accepted.status, await accepted.clone().text()).toBe(201);
    expect(readSliceReadiness(alpha).state).toBe("ready");
    expect((await post()).status).toBe(200);
  });

  it("lifts one verdict, corrects it, preserves siblings/history, and writes no ancestor status", () => {
    const f = fixture();
    const files = [join(f.root, "project.yaml"), join(f.mission, "mission.yaml"), join(f.alpha, "SPEC.md"), join(f.beta, "SPEC.md")];
    const before = files.map(p => fs.readFileSync(p, "utf8"));
    expect(readSliceReadiness(f.alpha).items[0]!.state).toBe("pending"); // checked/done is not accepted
    const a = f.judge();
    expect(a.readiness.items[0]).toMatchObject({ state: "accepted", judgment: { actor: "judge@trial", verdict: "accept" } });
    expect(readMissionReadiness(f.mission).slices[1]!.eligible).toBe(true);
    const b = f.judge(f.input("trial/slices/02-beta"));
    expect(readProjectReadiness(f.missions).state).toBe("ready");
    const correction = f.judge(f.input(undefined, "reject"));
    expect(correction.judgment.previous).toBe(a.judgment.id);
    expect(readSliceReadiness(f.alpha).items[0]!.state).toBe("rejected");
    expect(readMissionReadiness(f.mission).slices[1]!.eligible).toBe(false);
    expect(readProjectReadiness(f.missions).state).toBe("not-ready");
    expect(readSliceReadiness(f.beta).revision).toBe(b.readiness.revision);
    expect(files.map(p => fs.readFileSync(p, "utf8"))).toEqual(before);
    expect(fs.readFileSync(join(f.alpha, "proof/judgments/00000001.md"), "utf8")).toContain(a.judgment.id);
  });
  it("retains judgment identity and correction history after CRLF conversion", () => {
    const f = fixture(), accepted = f.judge();
    const receipt = join(f.alpha, "proof/judgments/00000001.md");
    f.write(receipt, fs.readFileSync(receipt, "utf8").replace(/\n/g, "\r\n"));
    const current = readSliceReadiness(f.alpha);
    expect(current).toEqual(accepted.readiness);
    const correction = f.judge(f.input(undefined, "reject"));
    expect(correction.judgment.previous).toBe(accepted.judgment.id);
    expect(correction.readiness.items[0]!.state).toBe("rejected");
    f.write(receipt, fs.readFileSync(receipt, "utf8").replace("verdict: accept", "verdict: reject"));
    expect(readSliceReadiness(f.alpha).issues.join()).toContain("changed judgment");
  });
  it("rejects unauthorized actors, wrong revisions and missing evidence without a receipt", () => {
    const f = fixture();
    expect(() => f.judge(f.input(), "other@trial")).toThrow("not a judge");
    expect(() => f.judge({ ...f.input(), expectedRevision: "old" })).toThrow("Item or correction changed");
    expect(() => f.judge({ ...f.input(), evidence: ["missing.md"] })).toThrow("unavailable");
    expect(fs.existsSync(join(f.alpha, "proof/judgments"))).toBe(false);
  });
  it("replays lost responses exactly, refuses conflicting corrections and retains newer truth", () => {
    const f = fixture(), request = f.input();
    const first = f.judge(request);
    expect(f.judge(request).judgment).toEqual(first.judgment);
    const reject = f.input(undefined, "reject"), competing = { ...reject, verdict: "withdraw" as const };
    const rejected = f.judge(reject);
    expect(() => f.judge(competing)).toThrow("Item or correction changed");
    const replay = f.judge(request);
    expect(replay.judgment.id).toBe(first.judgment.id);
    expect(replay.readiness.items[0]!.judgment!.id).toBe(rejected.judgment.id);
    expect(replay.readiness.items[0]!.state).toBe("rejected");
    expect(() => f.judge({ ...f.input(), operationId: rejected.judgment.operationId })).toThrow("different contents");
  });
  it("withdraws without the lost evidence, invalidates item/policy changes, and allows deliberate reaffirmation", () => {
    const f = fixture(), first = f.judge();
    fs.unlinkSync(join(f.alpha, "proof/evidence.md"));
    expect(readSliceReadiness(f.alpha).items[0]!.state).toBe("unknown");
    const withdrawn = f.judge({ ...f.input(undefined, "withdraw"), evidence: undefined });
    expect(withdrawn.readiness.items[0]!.state).toBe("withdrawn");
    f.write(join(f.alpha, "proof/evidence.md"), "Observed outcome for 01-alpha.\n");
    const restored = f.judge({ ...f.input(), replace: true });
    expect(restored.judgment.id).not.toBe(first.judgment.id);
    const spec = join(f.alpha, "SPEC.md"); f.write(spec, fs.readFileSync(spec, "utf8").replace("Prove 01-alpha.", "A materially different promise."));
    expect(readSliceReadiness(f.alpha).items[0]!.state).toBe("pending");
    expect(readSliceReadiness(f.alpha).state).not.toBe("ready");
  });
  it("rebuilds from retained receipts, ignores incomplete unpublished temp bytes, and fails visibly on damaged receipts", () => {
    const f = fixture(), accepted = f.judge();
    f.write(join(f.alpha, "proof/judgments/.write-crashed"), "incomplete temp");
    expect(readSliceReadiness(f.alpha).revision).toBe(accepted.readiness.revision);
    const receipt = join(f.alpha, "proof/judgments/00000001.md");
    f.write(receipt, fs.readFileSync(receipt, "utf8").replace("verdict: accept", "verdict: reject"));
    const current = readSliceReadiness(f.alpha);
    expect(current.state).toBe("unknown"); expect(current.issues.join()).toContain("changed judgment");
    expect(() => f.judge()).toThrow();
  });
  it("adopts non-code and referenced patch equivalence without a synthetic commit or registry", () => {
    const f = fixture();
    const noncode = f.judge();
    expect(noncode.judgment.subject.kind).toBe("artifact");
    f.write(join(f.beta, "proof/comparison.md"), "The adopted patch has the same observed behavior; paths and actual comparison are retained here.");
    const input = { ...f.input("trial/slices/02-beta"), subject: { kind: "patch-equivalent" as const, ref: "adopted-patch" } };
    expect(() => f.judge(input)).toThrow("comparison");
    const accepted = f.judge({ ...input, subject: { ...input.subject, comparison: "proof/comparison.md" }, evidence: ["proof/evidence.md"] });
    expect(accepted.readiness.state).toBe("ready");
    expect(accepted.judgment.evidence.map(e => e.ref)).toEqual(["missions/trial/slices/02-beta/proof/evidence.md", "missions/trial/slices/02-beta/proof/comparison.md"]);
  });
  it("enforces the existing transport identity precedence through the public route", async () => {
    const f = fixture(), app = new Hono();
    app.use("*", async (c, next) => { c.set("sliceIndexer" as never, { isReady: () => true, slicesRoot: f.missions, invalidate: () => {} } as never); await next(); });
    app.route("/api/proof", proofRoutes());
    const post = (actor: string, body: unknown) => app.request("/api/proof/judge", { method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": actor }, body: JSON.stringify(body) });
    const rejected = await post("other@trial", { ...f.input(), actorSession: "judge@trial" });
    expect(rejected.status).toBe(403);
    const accepted = await post("judge@trial", { ...f.input(), actorSession: "other@trial" });
    expect(accepted.status).toBe(201);
    const receipt = await accepted.json();
    const read = await (await app.request("/api/proof?scope=trial/slices/01-alpha")).json();
    expect(read.revision).toBe(receipt.readiness.revision);
    expect(read.items[0].judgment.actor).toBe("judge@trial");
  });
});


describe("retained authority negative controls", () => {
  it("invalidates policy and new children while preserving sibling and publication history", () => {
    const f = fixture(); f.judge(); f.judge(f.input("trial/slices/02-beta"));
    const history = join(f.mission, "publication-receipt.md"); f.write(history, "Published historical cut, unchanged.\n");
    const sibling = readSliceReadiness(f.beta);
    f.write(join(f.alpha, "slice.yaml"), { proofPolicy: { judges: ["new-judge@trial"] } });
    expect(readSliceReadiness(f.alpha).items[0]!.state).toBe("unknown");
    expect(readSliceReadiness(f.beta).revision).toBe(sibling.revision);
    expect(() => f.judge()).toThrow("not a judge");
    const doc = YAML.parse(fs.readFileSync(join(f.mission, "mission.yaml"), "utf8"));
    doc.composition.slices.push({ ref: "slices/03-new/slice.yaml", order: 3, active: true });
    f.write(join(f.mission, "slices/03-new/slice.yaml"), { metadata: { id: "03-new" } });
    f.write(join(f.mission, "slices/03-new/SPEC.md"), "## Proof contract\n- [x] New outcome.\n");
    f.write(join(f.mission, "mission.yaml"), doc);
    const current = readMissionReadiness(f.mission);
    expect(current.slices.find(s => s.scope === "03-new")!.readiness.items[0]!.state).toBe("pending");
    expect(current.state).not.toBe("ready");
    expect(fs.readFileSync(history, "utf8")).toBe("Published historical cut, unchanged.\n");
    f.write(join(f.alpha, "slice.yaml"), { proofPolicy: { judges: "malformed" } });
    expect(readSliceReadiness(f.alpha)).toMatchObject({ configured: true, state: "unknown" });
  });
  it("propagates transitive eligibility and detects a cycle beyond a pending edge", () => {
    const f = fixture(); f.judge(f.input("trial/slices/02-beta"));
    const doc = YAML.parse(fs.readFileSync(join(f.mission, "mission.yaml"), "utf8"));
    doc.composition.slices.push({ ref: "slices/03-new/slice.yaml", order: 3, active: true });
    f.write(join(f.mission, "slices/03-new/slice.yaml"), { execution: { depends_on: ["02-beta"] } });
    f.write(join(f.mission, "slices/03-new/SPEC.md"), "## Proof contract\n- [ ] New outcome.\n");
    f.write(join(f.mission, "mission.yaml"), doc);
    expect(readMissionReadiness(f.mission).slices.find(s => s.scope === "03-new")!.eligible).toBe(false);
    f.write(join(f.beta, "slice.yaml"), { execution: { depends_on: ["01-alpha", "03-new"] } });
    const cycle = readMissionReadiness(f.mission);
    expect(cycle.state).toBe("unknown"); expect(cycle.issues.join()).toContain("Cycle");
  });
  it("binds binary/addressed bytes and refuses changed preparation or nonexistent sections", () => {
    const f = fixture(); fs.writeFileSync(join(f.alpha, "proof/binary.bin"), Buffer.from([0xff, 0x00, 0x80]));
    const refs = ["proof/binary.bin"], prepared = refs.map(ref => evidenceAt(f.root, f.alpha, ref));
    expect(f.judge({ ...f.input(), evidence: refs, expectedEvidence: prepared }).readiness.state).toBe("ready");
    fs.writeFileSync(join(f.alpha, "proof/binary.bin"), Buffer.from([0xff, 0x01, 0x80]));
    expect(() => f.judge({ ...f.input(), evidence: refs, expectedEvidence: prepared })).toThrow("changed since preparation");
    expect(readSliceReadiness(f.alpha).state).toBe("unknown");
    f.write(join(f.alpha, "proof/sections.md"), "## Actual\nObserved comparison.\n");
    expect(() => f.judge({ ...f.input(), evidence: ["proof/sections.md#invented"] })).toThrow("matches no header");
    expect(f.judge({ ...f.input(), evidence: ["proof/sections.md#actual"] }).readiness.state).toBe("ready");
  });
  it("invalidates the changed addressed evidence without invalidating an unrelated section's acceptance", () => {
    const f = fixture(), shared = join(f.root, "shared.md");
    f.write(shared, "## Alpha\nFirst outcome.\n## Beta\nSecond outcome.\n");
    f.judge({ ...f.input(), evidence: [`${shared}#alpha`] });
    const beta = f.judge({ ...f.input("trial/slices/02-beta"), evidence: [`${shared}#beta`] });
    f.write(shared, "## Alpha\nChanged first outcome.\n## Beta\nSecond outcome.\n");
    expect(readSliceReadiness(f.alpha).state).toBe("unknown");
    const retained = readSliceReadiness(f.beta);
    // Addressed evidence still accepts Beta; the advisory subject hash covers the whole shared file.
    expect(retained).toMatchObject({ state: "ready", items: [{ judgment: beta.judgment, subjectCoverage: { state: "changed" } }] });
  });
  it("preserves explicit identity across edits without accepting the changed promise", () => {
    const f = fixture(), spec = join(f.alpha, "SPEC.md");
    f.write(spec, "## Proof contract\n- [ ] First promise. <!-- proof-item: stable -->\n");
    const first = f.judge();
    f.write(spec, "## Proof contract\n- [ ] Changed promise. <!-- proof-item: stable -->\n");
    const item = readSliceReadiness(f.alpha).items[0]!;
    expect(item.id).toBe("stable"); expect(item.state).toBe("unknown"); expect(item.judgment!.id).toBe(first.judgment.id);
    expect(f.judge().judgment.previous).toBe(first.judgment.id);
  });
  it("refuses escaped scope/evidence paths before publishing a receipt", () => {
    const f = fixture(), outside = fs.mkdtempSync(join(tmpdir(), "proof-outside-")); fixtures.push(outside);
    fs.writeFileSync(join(outside, "evidence.md"), "outside boundary");
    fs.symlinkSync(outside, join(f.alpha, "proof/outside"));
    expect(() => f.judge({ ...f.input(), evidence: ["proof/outside/evidence.md"] })).toThrow("escapes");
    expect(() => f.judge({ ...f.input(), scope: "../../" })).toThrow("within");
    expect(fs.existsSync(join(f.alpha, "proof/judgments"))).toBe(false);
  });
  it("does not adopt a copied receipt as judgment on another scope with the same promise", () => {
    const f = fixture();
    f.write(join(f.beta, "SPEC.md"), fs.readFileSync(join(f.alpha, "SPEC.md"), "utf8"));
    f.judge();
    f.write(join(f.beta, "proof/judgments/00000001.md"), fs.readFileSync(join(f.alpha, "proof/judgments/00000001.md"), "utf8"));
    expect(readSliceReadiness(f.beta).items[0]!.state).toBe("unknown");
  });
  /**
   * Verifies that mission readiness resolves composition slices when metadata is omitted (#72),
   * while rejecting malformed metadata values.
   */
  it("tolerates mission without metadata and resolves composition slices (#72)", () => {
    const f = fixture();
    const members = ["01-alpha", "02-beta"].map((s, i) => ({ ref: `slices/${s}/slice.yaml`, order: i + 1, active: true }));
    f.write(join(f.mission, "mission.yaml"), { kind: "mission", composition: { slices: members } });
    const readiness = readMissionReadiness(f.mission);
    expect(readiness.issues).toEqual([]);
    expect(readiness.slices.map(s => s.id)).toEqual(["01-alpha", "02-beta"]);
    expect(readiness.historicalStatus).toBeNull();
    f.write(join(f.mission, "mission.yaml"), { kind: "mission", metadata: "not-a-mapping", composition: { slices: members } });
    const invalid = readMissionReadiness(f.mission);
    expect(invalid.issues).toContain("mission metadata: expected a mapping");
  });
  it("invalidates proof sources when only mission status changes", async () => {
    const f = fixture();
    const manifest = join(f.mission, "mission.yaml");
    const original = fs.readFileSync(manifest, "utf8");
    const before = readMissionReadiness(f.mission);
    const sliceRevision = readSliceReadiness(f.alpha).revision;
    const events: Array<{ type: string; revision: string }> = [];
    let invalidated = 0;
    const watch = await watchProofSources(f.missions, () => { invalidated++; }, {
      emit: (event: { type: string; revision: string }) => events.push(event),
    } as unknown as EventBus);
    try {
      f.write(manifest, original.replace("status: active", "status: draft"));
      const after = readMissionReadiness(f.mission);
      expect(after.historicalStatus).toBe("draft");
      expect(after.revision).not.toBe(before.revision);
      // On macOS, fs.watch arms its recursive FSEvents stream asynchronously, so a write made in the
      // same tick can precede the stream and is never reported (the product's quiet refresh repairs
      // that; this test asserts the push path). Rewrite the unchanged draft bytes until the watcher
      // reports: the semantic basis changes once, so this still yields exactly one event.
      const deadline = Date.now() + 5000;
      while (events.length === 0 && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 250));
        if (events.length === 0) fs.writeFileSync(manifest, fs.readFileSync(manifest));
      }
      expect(events).toHaveLength(1);
      expect(events[0]!.type).toBe("proof.sources_changed");
      expect(invalidated).toBe(1);
      expect(readSliceReadiness(f.alpha).revision).toBe(sliceRevision);
      const changed = watch.observation().revision;
      fs.writeFileSync(manifest, fs.readFileSync(manifest));
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(events).toHaveLength(1);
      expect(watch.observation().revision).toBe(changed);
    } finally { watch.close(); }
  });
  it("pushes changed source truth, keeps sibling basis, and ignores unchanged source bytes", async () => {
    const f = fixture(); f.judge(); const sibling = readSliceReadiness(f.beta).revision;
    const events: Array<{ type: string; revision: string }> = []; let invalidated = 0;
    const watch = await watchProofSources(f.missions, () => { invalidated++; }, { emit: (e: { type: string; revision: string }) => events.push(e) } as unknown as EventBus);
    try {
      // Creation events may interrupt asynchronous setup; count changes only after the initial basis settles.
      await expect.poll(() => watch.observation().state, { timeout: 5000 }).toBe("watching");
      events.length = 0; invalidated = 0;
      const file = join(f.alpha, "proof/evidence.md"); fs.writeFileSync(file, fs.readFileSync(file));
      await new Promise(r => setTimeout(r, 100)); expect(events).toEqual([]);
      fs.writeFileSync(file, "Measured outcome changed.\n");
      await expect.poll(() => events.length, { timeout: 5000 }).toBe(1);
      expect(events[0]!.type).toBe("proof.sources_changed"); expect(invalidated).toBe(1);
      expect(readSliceReadiness(f.alpha).state).toBe("unknown"); expect(readSliceReadiness(f.beta).revision).toBe(sibling);
    } finally { watch.close(); }
  });
  it("observes subject-only edits outside the missions directory", async () => {
    const f = fixture(), file = join(f.root, "page.html"); f.write(file, "original");
    f.judge({ ...f.input(), subject: { kind: "artifact", ref: "page.html" } });
    const events: unknown[] = [];
    const watch = await watchProofSources(f.missions, () => {}, { emit: (event: unknown) => events.push(event) } as unknown as EventBus);
    try {
      await expect.poll(() => watch.observation().state, { timeout: 5000 }).toBe("watching");
      events.length = 0;
      f.write(file, "replacement");
      await expect.poll(() => events.length, { timeout: 5000 }).toBe(1);
      expect(readSliceReadiness(f.alpha).items[0]).toMatchObject({ state: "accepted", subjectCoverage: { state: "changed" } });
    } finally { watch.close(); }
  });
});

async function worker(f: ReturnType<typeof fixture>, input: JudgeInput, crash: "before" | "after" | "stale-read" | "write-error" | "fsync-error" | null = null) {
  const module = new URL("../src/domain/proof/judgments.ts", import.meta.url).href;
  const script = `
    import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
    const crash = ${JSON.stringify(crash)}, original = fs.linkSync;
    if (crash === "write-error" || crash === "fsync-error") {
      const write = fs.writeFileSync, sync = fs.fsyncSync; let receiptFd;
      fs.writeFileSync = (...args) => {
        if (typeof args[0] === "number" && String(args[1]).includes("operationId:")) {
          receiptFd = args[0];
          if (crash === "write-error") { write(args[0], "partial receipt"); throw Object.assign(new Error("injected receipt write"), { code: "EIO" }); }
        }
        return write(...args);
      };
      fs.fsyncSync = fd => {
        if (fd === receiptFd && crash === "fsync-error") throw Object.assign(new Error("injected receipt fsync"), { code: "EIO" });
        return sync(fd);
      }; syncBuiltinESMExports();
    }
    if (crash === "stale-read") {
      let reads = 0; const originalRead = fs.readdirSync;
      fs.readdirSync = (...args) => {
        // Park on a blocking read of stdin, not SIGSTOP: a resume the test sends before this line runs waits in the
        // pipe, where an early SIGCONT would be lost and leave the worker stopped.
        if (String(args[0]).endsWith("/proof/judgments") && ++reads === 2) { process.send({ stopped: crash }); fs.readSync(0, Buffer.alloc(1)); }
        return originalRead(...args);
      }; syncBuiltinESMExports();
    }
    if (crash === "before" || crash === "after") { fs.linkSync = (...args) => {
      if (crash === 'after') original(...args);
      process.send({ stopped: crash }); process.kill(process.pid, 'SIGSTOP');
    }; syncBuiltinESMExports(); }
    const { recordJudgment } = await import(${JSON.stringify(module)});
    process.on('message', () => {
      try { process.send({ result: recordJudgment(${JSON.stringify(f.missions)}, ${JSON.stringify(input)}, 'judge@trial', 'test-worker') }); }
      catch(e) { process.send({ error: e.code, message: e.message }); }
      if (!crash) process.disconnect();
    }); process.send({ ready: true });
  `;
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { stdio: [crash === "stale-read" ? "pipe" : "ignore", "ignore", "pipe", "ipc"] });
  await once(child, "message"); return child;
}
async function request(child: ChildProcess) {
  const reply = once(child, "message"); child.send!("go"); return (await reply)[0];
}
async function kill(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit"); child.kill("SIGKILL"); await exited;
}
describe("real process publication and recovery", () => {
  for (const phase of ["write-error", "fsync-error"] as const) it(`cleans owned temporary receipts after repeated ${phase} failures`, async () => {
    const f = fixture(), input = f.input(), child = await worker(f, input, phase);
    const home = join(f.alpha, "proof", "judgments");
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        expect((await request(child)).error).toBe("EIO");
        expect(readSliceReadiness(f.alpha).items[0]!.state).toBe("pending");
        expect(fs.readdirSync(home)).toEqual([]);
      }
    } finally { await kill(child); }
    const retry = f.judge(input);
    expect(retry.readiness.items[0]!.state).toBe("accepted");
    expect(f.judge(input).judgment.id).toBe(retry.judgment.id);
    expect(fs.readdirSync(home)).toEqual(["00000001.md"]);
    const correction = f.input(undefined, "reject"), failingCorrection = await worker(f, correction, phase);
    try {
      expect((await request(failingCorrection)).error).toBe("EIO");
      expect(readSliceReadiness(f.alpha).items[0]!.judgment!.id).toBe(retry.judgment.id);
      expect(fs.readdirSync(home)).toEqual(["00000001.md"]);
    } finally { await kill(failingCorrection); }
    expect(f.judge(correction).readiness.items[0]!.state).toBe("rejected");
    expect(fs.readdirSync(home)).toEqual(["00000001.md", "00000002.md"]);
  });
  it("publishes one concurrent correction and replays duplicate acceptance safely", async () => {
    const f = fixture(), first = f.judge(), a = await worker(f, f.input(undefined, "reject")), b = await worker(f, f.input(undefined, "withdraw"));
    try {
      const replies = await Promise.all([request(a), request(b)]), winner = replies.find(r => r.result)!.result;
      expect(replies.find(r => r.error)!.error).toBe("revision_conflict");
      expect(winner.judgment.previous).toBe(first.judgment.id);
      expect(readSliceReadiness(f.alpha).items[0]!.judgment!.id).toBe(winner.judgment.id);
      const input = { ...f.input(), replace: true }, c = await worker(f, input), d = await worker(f, input);
      try {
        const duplicates = await Promise.all([request(c), request(d)]), receipt = duplicates.find(r => r.result)!.result.judgment;
        expect(f.judge(input).judgment.id).toBe(receipt.id);
        expect(readSliceReadiness(f.alpha).items[0]!.state).toBe("accepted");
        for (const reply of duplicates) if (reply.result) expect(reply.result.judgment.id).toBe(receipt.id); else expect(reply.error).toBe("revision_conflict");
      } finally { await kill(c); await kill(d); }
    } finally { await kill(a); await kill(b); }
  });
  it("refuses a correction that races between the initial view and the publication scan", async () => {
    const f = fixture(); f.judge();
    const child = await worker(f, f.input(undefined, "reject"), "stale-read");
    try {
      expect(await request(child)).toEqual({ stopped: "stale-read" });
      const intervening = f.judge(f.input(undefined, "withdraw"));
      const reply = once(child, "message"); child.stdin!.write("c");
      expect((await reply)[0].error).toBe("revision_conflict");
      expect(readSliceReadiness(f.alpha).items[0]!.judgment!.id).toBe(intervening.judgment.id);
      expect(readSliceReadiness(f.alpha).items[0]!.state).toBe("withdrawn");
    } finally { await kill(child); }
  });
  for (const crash of ["before", "after"] as const) it(`recovers SIGKILL ${crash} immutable publication in a fresh process`, async () => {
    const f = fixture(), input = f.input(), child = await worker(f, input, crash);
    expect(await request(child)).toEqual({ stopped: crash }); await kill(child);
    const prior = readSliceReadiness(f.alpha);
    expect(prior.items[0]!.state).toBe(crash === "before" ? "pending" : "accepted");
    const restarted = await worker(f, input);
    try {
      const reply = await request(restarted);
      expect(reply.result.replayed).toBe(crash === "after"); expect(reply.result.readiness.items[0].state).toBe("accepted");
      if (crash === "after") expect(reply.result.readiness.revision).toBe(prior.revision);
    } finally { await kill(restarted); }
  });
});


describe("selected proof identity across readers", () => {
  it("keeps same-worded IDs independent through acceptance, correction and reorder", () => {
    const f = fixture();
    const rows = ["- [ ] Repeated outcome. <!-- proof-item: a -->", "- [ ] Repeated outcome. <!-- proof-item: b -->"];
    f.write(join(f.alpha, "SPEC.md"), "## Proof contract\n" + rows.join("\n") + "\n");
    const act = (id: string, verdict: "accept" | "reject") => {
      const item = readSliceReadiness(f.alpha).items.find(i => i.id === id)!;
      return f.judge({ ...f.input(), item: id, expectedRevision: item.revision, expectedPrevious: item.judgment?.id ?? null, verdict, reason: `${id} ${verdict}` });
    };
    const view = () => composeDelivered(extractProofContract(fs.readFileSync(join(f.alpha, "SPEC.md"), "utf8")), [], readSliceReadiness(f.alpha)).items;
    act("a", "accept");
    expect(view().map(i => i.verified)).toEqual(["verified", "missing"]);
    expect(view()[1]!.note).not.toContain("a accept");
    act("b", "accept");
    expect(view().map(i => i.verified)).toEqual(["verified", "verified"]);
    act("a", "reject");
    expect(view().map(i => i.verified)).toEqual(["unverified", "verified"]);
    expect(view()[1]!.note).toContain("b accept");
    f.write(join(f.alpha, "SPEC.md"), "## Proof contract\n" + rows.reverse().join("\n") + "\n");
    expect(view().map(i => i.verified)).toEqual(["verified", "unverified"]);
  });
});


it("notifies scope followers on a node-header change even when proof readiness is unchanged", async () => {
  const f = fixture(), file = join(f.alpha, "SPEC.md");
  const original = fs.readFileSync(file, "utf8"), before = readMissionReadiness(f.mission).revision;
  let scopeChanges = 0;
  const watch = await watchProofSources(f.missions, () => {}, { emit: () => {} } as unknown as EventBus, () => { scopeChanges++; });
  try {
    const updated = original.replace("id: 01-alpha", "id: renamed-alias");
    fs.writeFileSync(file, updated);
    const deadline = Date.now() + 5000;
    while (scopeChanges === 0 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 250));
      if (!scopeChanges) fs.writeFileSync(file, updated);
    }
    expect(scopeChanges).toBeGreaterThan(0);
    expect(readMissionReadiness(f.mission).revision).toBe(before);
  } finally { watch.close(); }
});

describe("an empty active set reads apart from active work that isn't ready (#3614)", () => {
  const revisionOf = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const editMission = (f: ReturnType<typeof fixture>, change: (doc: any) => void) => {
    const file = join(f.mission, "mission.yaml"), doc = YAML.parse(fs.readFileSync(file, "utf8"));
    change(doc); f.write(file, doc);
  };

  it("counts a mission's active slices, and a composition with none reads not-ready with 0", () => {
    const f = fixture();
    expect(readMissionReadiness(f.mission)).toMatchObject({ state: "not-ready", activeSlices: 2, issues: [] });
    editMission(f, doc => { for (const member of doc.composition.slices) member.active = false; });
    const none = readMissionReadiness(f.mission);
    expect(none).toMatchObject({ state: "not-ready", activeSlices: 0, slices: [], issues: [], historicalStatus: "active" });
    expect(none.revision).toBe(revisionOf([none.slices, none.issues, none.historicalStatus]));
  });

  it("keeps a legacy mission and an unreadable composition apart from no active work", () => {
    const f = fixture();
    fs.rmSync(join(f.mission, "mission.yaml"));
    expect(readMissionReadiness(f.mission)).toMatchObject({ state: "legacy", activeSlices: 0 });
    f.write(join(f.mission, "mission.yaml"), { kind: "mission", metadata: { status: "active" }, composition: { slices: "not a list" } });
    const unreadable = readMissionReadiness(f.mission);
    expect(unreadable.state).toBe("unknown");
    expect(unreadable.issues.join(" ")).toContain("composition.slices must be a list");
  });

  it("counts a project's active missions, and a project with none reads not-ready with 0, its revision hashed as before", () => {
    const f = fixture();
    const live = readProjectReadiness(f.missions);
    expect(live).toMatchObject({ state: "not-ready", activeMissions: 1 });
    const { activeSlices, ...hashedAsBefore } = live.missions[0]!;
    expect(activeSlices).toBe(2);
    expect(live.revision).toBe(revisionOf([hashedAsBefore]));
    editMission(f, doc => { doc.metadata.status = "complete"; });
    const finished = readProjectReadiness(f.missions);
    expect(finished).toMatchObject({ state: "not-ready", activeMissions: 0 });
    expect(finished.missions[0]).toMatchObject({ name: "trial", historicalStatus: "complete", activeSlices: 2 });
    expect(finished.revision).toBe(revisionOf([]));
  });
});
