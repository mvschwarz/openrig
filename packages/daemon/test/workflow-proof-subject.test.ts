import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import { dirname, join, relative } from "node:path";
import { tmpdir } from "node:os";
import YAML from "yaml";
import { createHash } from "node:crypto";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { WorkflowRuntime } from "../src/domain/workflow-runtime.js";
import { proofFs, readProofSubject, readSliceReadiness, recordJudgment, type JudgmentVerdict } from "../src/domain/proof/judgments.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const fault = vi.hoisted(() => ({ ledger: null as string | null }));
vi.mock("node:fs", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, readdirSync: (...args: Parameters<typeof actual.readdirSync>) => {
    if (args[0] === fault.ledger) throw Object.assign(new Error("Unreadable ledger"), { code: "EACCES" });
    return actual.readdirSync(...args);
  } };
});
const cleanup: Array<() => void> = [];
afterEach(() => { fault.ledger = null; vi.restoreAllMocks(); for (const close of cleanup.splice(0)) close(); });

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "workflow-proof-")));
  const db = createAllMigrationsTestDb();
  cleanup.push(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const bus = new EventBus(db), queue = new QueueRepository(db, bus, { validateRig: () => true });
  const runtime = new WorkflowRuntime({ db, eventBus: bus, queueRepo: queue });
  const write = (file: string, value: unknown) => { fs.mkdirSync(join(file, ".."), { recursive: true }); fs.writeFileSync(file, typeof value === "string" ? value : YAML.stringify(value)); };
  const mission = join(root, "missions", "trial"), slice = join(mission, "slices", "01-build"), page = join(root, "artifacts", "page.html");
  write(join(root, "project.yaml"), { kind: "project", metadata: { id: "trial" }, lifecycle: { profile: "review-v0" }, proofPolicy: { judges: ["judge@rig"] }, missions: { root: "missions" } });
  write(join(mission, "mission.yaml"), { kind: "mission", metadata: { name: "trial", status: "active" }, composition: { slices: [{ ref: "slices/01-build/slice.yaml", order: 1, active: true }] } });
  write(join(slice, "slice.yaml"), { kind: "slice", metadata: { id: "review", status: "active" }, composition: { mission: "../../mission.yaml" } });
  write(join(slice, "SPEC.md"), "## Proof contract\n- [ ] The page is usable.\n");
  write(join(slice, "proof", "review.md"), "Observed the page in use."); write(page, "<h1>Reviewed page</h1>");
  const acceptance = { candidate: "page-v1", verdicts: ["CLEAR"], evidence_ref: "review.md" };
  const subject = { ref: "../artifacts/page.html", scope: "../missions/trial/slices/01-build" };
  const start = async (proofSubject: unknown = subject, graph = false) => {
    const specPath = join(root, "workflows", "release.yaml");
    write(specPath, { workflow: { id: "proof-step", version: 1, entry: { role: "reviewer" },
      roles: { reviewer: { preferred_targets: ["judge@rig"] } }, steps: [{ id: "review", actor_role: "reviewer", allowed_exits: ["done", "waiting"],
        ...(graph ? { depends_on: [] } : {}), acceptance: { ...acceptance, ...(proofSubject === null ? {} : { proof_subject: proofSubject }) } }] } });
    return runtime.instantiate({ specPath, rootObjective: "Review page", createdBySession: "owner@rig" });
  };
  const judge = (verdict: JudgmentVerdict = "accept") => {
    const item = readSliceReadiness(slice).items[0]!;
    return recordJudgment(join(root, "missions"), { scope: "trial/slices/01-build", item: item.id, verdict,
      subject: { kind: "artifact", ref: "artifacts/page.html" }, evidence: ["proof/review.md"], reason: "Observed outcome",
      expectedRevision: item.revision, expectedPrevious: item.judgment?.id ?? null }, "judge@rig", "transport:v1");
  };
  const project = (run: Awaited<ReturnType<typeof start>>, exit: "done" | "waiting" = "done") => runtime.project({ instanceId: run.instance.instanceId,
    currentPacketId: run.entryQitemId, exit, actorSession: "judge@rig",
    closureEvidence: { evidence_ref: "proof/review.md", acceptance: { candidate: acceptance.candidate, verdict: "CLEAR", evidence_ref: acceptance.evidence_ref } } });
  return { root, mission, slice, page, runtime, db, write, start, judge, project, acceptance, subject };
}

function nestedProject(f: ReturnType<typeof fixture>) {
  const root = join(f.root, "nested"), mission = join(root, "missions/trial"), slice = join(mission, "slices/01-build");
  const page = join(root, "artifacts/page.html"), alias = join(f.root, "slice-alias");
  f.write(join(root, "project.yaml"), { kind: "project", metadata: { id: "nested" }, proofPolicy: { judges: ["judge@rig"] } });
  f.write(join(mission, "mission.yaml"), { kind: "mission", metadata: { name: "trial" } });
  f.write(join(slice, "slice.yaml"), { kind: "slice", metadata: { id: "review" } });
  f.write(join(slice, "SPEC.md"), "## Proof contract\n- [ ] The page is usable.\n");
  f.write(join(slice, "proof/review.md"), "Observed the nested project's page.");
  f.write(page, "<h1>Different nested page</h1>");
  const item = readSliceReadiness(slice).items[0]!;
  const judgment = recordJudgment(join(root, "missions"), { scope: "trial/slices/01-build", item: item.id, verdict: "accept",
    subject: { kind: "artifact", ref: "artifacts/page.html" }, evidence: ["proof/review.md"], reason: "Observed nested page",
    expectedRevision: item.revision, expectedPrevious: null }, "judge@rig", "transport:v1").judgment;
  fs.symlinkSync(slice, alias, "junction");
  return { root, slice, page, alias, judgment };
}

describe("workflow acceptance proof subject (advisory)", () => {
  it("uses the resolved scope's project for both the subject and its judgment", () => {
    const f = fixture(), nested = nestedProject(f);
    expect(fs.readFileSync(f.page, "utf8")).not.toBe(fs.readFileSync(nested.page, "utf8"));
    expect(readProofSubject(nested.slice, f.page)).toMatchObject({ state: "unknown", judgment: null });
    expect(readProofSubject(nested.slice, nested.page)).toMatchObject({ state: "covered", judgment: nested.judgment });
    expect(readProofSubject(nested.alias, f.page)).toMatchObject({ state: "unknown", judgment: null });
    expect(readProofSubject(nested.alias, nested.page)).toMatchObject({ state: "covered", judgment: nested.judgment });
  });

  it.each(["parent", "nested"])("keeps linked nested-project coverage advisory for the %s subject", async subject => {
    const f = fixture(), nested = nestedProject(f), receipt = join(nested.slice, "proof/judgments/00000001.md");
    const before = fs.readFileSync(receipt, "utf8");
    const run = await f.start({ ref: subject === "parent" ? f.page : nested.page, scope: nested.alias });
    const expected = subject === "parent" ? { state: "unknown", judgment: null }
      : { state: "covered", judgment: nested.judgment, readiness: "accepted" };
    expect(f.runtime.inspect(run.instance.instanceId).frontier[0]!.proofSubject).toMatchObject(expected);
    expect(await f.project(run)).toMatchObject({ instance: { status: "completed" }, proofSubject: expected });
    expect(fs.readFileSync(receipt, "utf8")).toBe(before);
    expect(readSliceReadiness(nested.slice).items[0]).toMatchObject({ state: "accepted", judgment: nested.judgment });
  });

  it.each(["parent", "nested"])("keeps a scope link leaving the %s project unknown", async origin => {
    const f = fixture(), nested = nestedProject(f), other = fixture();
    const target = origin === "parent" ? other : f, original = target.judge().judgment;
    const alias = join(origin === "parent" ? f.root : nested.root, "outward-slice-alias");
    fs.symlinkSync(target.slice, alias, "junction");
    expect(readProofSubject(target.slice, target.page)).toMatchObject({ state: "covered", judgment: original });
    expect(readProofSubject(alias, target.page)).toMatchObject({ state: "unknown", judgment: null });
    const run = await f.start({ ref: target.page, scope: alias });
    expect(f.runtime.inspect(run.instance.instanceId).frontier[0]!.proofSubject).toMatchObject({ state: "unknown", judgment: null });
    expect(await f.project(run)).toMatchObject({ instance: { status: "completed" }, proofSubject: { state: "unknown", judgment: null } });
  });

  it.each([false, true])("rereads bytes and advances with the original verdict on the graph=%s path", async graph => {
    const f = fixture(), original = f.judge().judgment, run = await f.start(f.subject, graph);
    const receipt = join(f.slice, "proof/judgments/00000001.md"), before = fs.readFileSync(receipt, "utf8");
    expect(f.runtime.inspect(run.instance.instanceId).frontier[0]!.proofSubject).toMatchObject({ state: "covered", judgment: original });
    f.write(f.page, "<h1>Replacement</h1>");
    const count = f.db.prepare("SELECT count(*) AS n FROM workflow_step_trails").get();
    expect(f.runtime.inspect(run.instance.instanceId).frontier[0]!.proofSubject).toMatchObject({ state: "changed", judgment: original });
    expect(f.db.prepare("SELECT count(*) AS n FROM workflow_step_trails").get()).toEqual(count);
    const result = await f.project(run);
    expect(result).toMatchObject({ instance: { status: "completed" }, proofSubject: { state: "changed", judgment: original, readiness: "accepted" } });
    expect(fs.readFileSync(receipt, "utf8")).toBe(before);
    expect(f.runtime.trailLog.listForInstance(run.instance.instanceId)[0]!.closureEvidence).not.toHaveProperty("proofSubject");
  });

  it.each(["missing", "unknown", "not-recorded", "reject", "bad-scope", "bad-ref", "no-scope", "bad-ledger", "unreadable-ledger"] as const)("reports %s without holding the step", async scenario => {
    const f = fixture();
    if (scenario !== "not-recorded" && scenario !== "bad-ref") f.judge(scenario === "reject" ? "reject" : "accept");
    if (scenario === "missing") fs.unlinkSync(f.page);
    if (scenario === "unknown") {
      const hash = proofFs.hashFile!;
      vi.spyOn(proofFs, "hashFile").mockImplementation(file => { if (file === f.page) throw new Error("Unreadable subject"); return hash(file); });
    }
    if (scenario === "bad-ledger") f.write(join(f.slice, "proof/judgments/00000001.md"), "broken receipt");
    if (scenario === "unreadable-ledger") fault.ledger = join(f.slice, "proof/judgments");
    const subject = scenario === "bad-scope" ? { ...f.subject, scope: "../missing-slice" }
      : scenario === "bad-ref" ? { ...f.subject, ref: "missing.html" }
      : scenario === "no-scope" ? { ref: f.subject.ref } : f.subject;
    const run = await f.start(subject), result = await f.project(run);
    const state = scenario === "reject" ? "covered" : scenario.startsWith("bad-") || scenario.endsWith("ledger") || scenario === "no-scope" ? "unknown" : scenario;
    expect(result).toMatchObject({ instance: { status: "completed" }, proofSubject: { state } });
    if (scenario === "reject") expect(result.proofSubject).toMatchObject({ judgment: { verdict: "reject" }, readiness: "rejected" });
  });

  it("uses the compiled instance's stepSlices before an explicit fallback", async () => {
    const f = fixture();
    f.write(join(f.slice, "slice.yaml"), { kind: "slice", metadata: { id: "review", status: "active" }, composition: { mission: "../../mission.yaml" },
      execution: { actor_role: "reviewer", preferred_targets: ["judge@rig"], allowed_exits: ["done"], acceptance: { ...f.acceptance,
        proof_subject: { ref: "../../../../artifacts/page.html", scope: "missing-fallback" } } } });
    const original = f.judge().judgment;
    expect(f.runtime.compileLifecycle(join(f.mission, "mission.yaml"), "proof-bound-step").unknowns).toEqual([]);
    const run = await f.runtime.instantiateLifecycle({ missionPath: join(f.mission, "mission.yaml"), operationKey: "proof-bound-step", rootObjective: "Review", createdBySession: "owner@rig" });
    expect(run.instance.scope?.stepSlices).toEqual({ review: "01-build" });
    const result = await f.project(run);
    expect(result.proofSubject).toMatchObject({ state: "covered", scope: f.slice, judgment: original });
  });

  it.each(["review", "TRI.1.0.0.1"])("retains a bound subject when a sibling depends on %s", async dependency => {
    const f = fixture(), missionPath = join(f.mission, "mission.yaml"), sibling = join(f.mission, "slices/02-check");
    f.write(join(f.slice, "SPEC.md"), "---\nid: TRI.1.0.0.1\n---\n## Proof contract\n- [ ] The page is usable.\n");
    f.write(join(f.slice, "slice.yaml"), { kind: "slice", metadata: { id: "review", status: "active" },
      composition: { mission: "../../mission.yaml" }, execution: { actor_role: "reviewer", preferred_targets: ["judge@rig"],
        allowed_exits: ["done"], acceptance: { ...f.acceptance, proof_subject: { ref: f.page } } } });
    f.write(join(sibling, "slice.yaml"), { kind: "slice", metadata: { id: "check", status: "active" },
      composition: { mission: "../../mission.yaml" }, execution: { actor_role: "reviewer", preferred_targets: ["judge@rig"],
        allowed_exits: ["done"], depends_on: [dependency] } });
    f.write(missionPath, { kind: "mission", metadata: { name: "trial", status: "active" }, composition: { slices: [
      { ref: "slices/01-build/slice.yaml", order: 1, active: true }, { ref: "slices/02-check/slice.yaml", order: 2, active: true }] } });
    const original = f.judge().judgment;
    const run = await f.runtime.instantiateLifecycle({ missionPath, operationKey: "dependency-proof",
      rootObjective: "Review", createdBySession: "owner@rig" });
    const expected = { state: "covered", scope: f.slice, judgment: original };
    expect(f.runtime.inspect(run.instance.instanceId).frontier[0]!.proofSubject).toMatchObject(expected);
    expect((await f.project(run)).proofSubject).toMatchObject(expected);
    expect(f.runtime.trailLog.listForInstance(run.instance.instanceId)).toHaveLength(1);
  });

  it.each(["nested/slices", "work"])("reads the recorded member under %s instead of rebuilding its path", async location => {
    const f = fixture(), slice = join(f.mission, location, "01-build"), missionPath = join(f.mission, "mission.yaml");
    fs.mkdirSync(dirname(slice), { recursive: true }); fs.renameSync(f.slice, slice);
    f.write(missionPath, { kind: "mission", metadata: { name: "trial", status: "active" },
      composition: { slices: [{ ref: relative(f.mission, join(slice, "slice.yaml")), order: 1, active: true }] } });
    f.write(join(slice, "slice.yaml"), { kind: "slice", metadata: { id: "review", status: "active" },
      composition: { mission: relative(slice, missionPath) }, execution: { actor_role: "reviewer", preferred_targets: ["judge@rig"],
        allowed_exits: ["done"], acceptance: { ...f.acceptance, proof_subject: { ref: f.page, scope: "missing-fallback" } } } });
    const item = readSliceReadiness(slice).items[0]!;
    const original = location === "work" ? null : recordJudgment(join(f.root, "missions"), { scope: relative(join(f.root, "missions"), slice), item: item.id,
      verdict: "accept", subject: { kind: "artifact", ref: "artifacts/page.html" }, evidence: ["proof/review.md"],
      reason: "Observed relocated member", expectedRevision: item.revision, expectedPrevious: null }, "judge@rig", "transport:v1").judgment;
    const run = await f.runtime.instantiateLifecycle({ missionPath, operationKey: "recorded-member", rootObjective: "Review", createdBySession: "owner@rig" });
    const expected = { state: original ? "covered" : "not-recorded", scope: slice, judgment: original };
    expect(f.runtime.inspect(run.instance.instanceId).frontier[0]!.proofSubject).toMatchObject(expected);
    expect((await f.project(run)).proofSubject).toMatchObject(expected);
  });

  it("reports an unmatched subject that cannot be opened as unknown without holding the step", async () => {
    const f = fixture(), run = await f.start(), open = fs.openSync;
    vi.spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof fs.openSync>) => {
      if (args[0] === f.page) throw Object.assign(new Error("Unreadable subject"), { code: "EACCES" });
      return open(...args);
    });
    expect(f.runtime.inspect(run.instance.instanceId).frontier[0]!.proofSubject).toMatchObject({ state: "unknown", judgment: null });
    expect(await f.project(run)).toMatchObject({ instance: { status: "completed" }, proofSubject: { state: "unknown", judgment: null } });
  });

  it.each(["directory-link", "recorded-path", "sibling-link"])("preserves the recorded member for a bound %s before reading its ledger", async mode => {
    const f = fixture(), member = join(f.mission, "work/01-build"), missionPath = join(f.mission, "mission.yaml");
    fs.mkdirSync(dirname(member), { recursive: true }); fs.renameSync(f.slice, member);
    f.write(missionPath, { kind: "mission", metadata: { name: "trial", status: "active" },
      composition: { slices: [{ ref: "work/01-build/slice.yaml", order: 1, active: true }] } });
    f.write(join(member, "slice.yaml"), { kind: "slice", metadata: { id: "review", status: "active" }, composition: { mission: "../../mission.yaml" },
      execution: { actor_role: "reviewer", preferred_targets: ["judge@rig"], allowed_exits: ["done"],
        acceptance: { ...f.acceptance, proof_subject: { ref: f.page, scope: "missing-fallback" } } } });
    const run = await f.runtime.instantiateLifecycle({ missionPath, operationKey: "mission-boundary", rootObjective: "Review", createdBySession: "owner@rig" });
    const other = mode === "sibling-link" ? join(f.mission, "slices/02-neighbor") : join(f.root, "missions/trial-neighbor/slices/01-build");
    const ledger = join(other, "proof/judgments");
    f.write(join(other, "slice.yaml"), { kind: "slice", metadata: { id: "neighbor" } });
    f.write(join(other, "SPEC.md"), "## Proof contract\n- [ ] An unrelated promise.\n");
    fs.mkdirSync(ledger, { recursive: true });
    if (mode !== "recorded-path") {
      fs.renameSync(member, join(f.mission, "work/saved-member")); fs.symlinkSync(other, member, "junction");
    } else {
      const binding = { ...run.instance.lifecycleBinding, sources: run.compilation.sources.map(source =>
        source.kind === "slice" ? { ...source, path: join(other, "slice.yaml") } : source) };
      f.db.prepare("UPDATE workflow_instances SET lifecycle_binding_json = ? WHERE instance_id = ?")
        .run(JSON.stringify(binding), run.instance.instanceId);
    }
    const reads = vi.spyOn(fs, "readdirSync");
    const inspected = f.runtime.inspect(run.instance.instanceId).frontier[0]!.proofSubject, projected = await f.project(run);
    expect({ inspected, projected }).toMatchObject({ inspected: { state: "unknown", judgment: null },
      projected: { instance: { status: "completed" }, proofSubject: { state: "unknown", judgment: null } } });
    expect(reads.mock.calls.some(([file]) => file === ledger)).toBe(false);
  });

  it.each(["linked", "missing"])("reports a %s bound manifest as unknown before reading proof", async mode => {
    const f = fixture(), manifest = join(f.slice, "slice.yaml");
    f.write(manifest, { kind: "slice", metadata: { id: "review", status: "active" }, composition: { mission: "../../mission.yaml" },
      execution: { actor_role: "reviewer", preferred_targets: ["judge@rig"], allowed_exits: ["done"],
        acceptance: { ...f.acceptance, proof_subject: { ref: f.page } } } });
    const run = await f.runtime.instantiateLifecycle({ missionPath: join(f.mission, "mission.yaml"), operationKey: "manifest-identity",
      rootObjective: "Review", createdBySession: "owner@rig" });
    // No judgment is recorded: this checks the bound file's identity, independently of any proof policy or verdict.
    const saved = join(f.slice, "saved-slice.yaml");
    fs.renameSync(manifest, saved);
    if (mode === "linked") fs.symlinkSync(saved, manifest, "file");
    const reads = vi.spyOn(fs, "readdirSync");
    const inspected = f.runtime.inspect(run.instance.instanceId).frontier[0]!.proofSubject, projected = await f.project(run);
    expect({ inspected, projected }).toMatchObject({ inspected: { state: "unknown", judgment: null },
      projected: { instance: { status: "completed" }, proofSubject: { state: "unknown", judgment: null } } });
    expect(reads.mock.calls.some(([file]) => file === join(f.slice, "proof/judgments"))).toBe(false);
  });

  it("refreshes coverage on an absorbed waiting replay without another trail row", async () => {
    const f = fixture(); f.judge(); const run = await f.start();
    await f.project(run, "waiting"); f.write(f.page, "changed while waiting");
    const before = f.db.prepare("SELECT count(*) AS n FROM workflow_step_trails").get();
    expect(await f.project(run, "waiting")).toMatchObject({ absorbedReplay: true, proofSubject: { state: "changed" } });
    expect(f.db.prepare("SELECT count(*) AS n FROM workflow_step_trails").get()).toEqual(before);
  });

  it("resolves a slice-local subject at the slice manifest", async () => {
    const f = fixture(), page = join(f.slice, "proof/output.html"); f.write(page, "Slice-local output");
    const item = readSliceReadiness(f.slice).items[0]!;
    recordJudgment(join(f.root, "missions"), { scope: "trial/slices/01-build", item: item.id, verdict: "accept",
      subject: { kind: "artifact", ref: "missions/trial/slices/01-build/proof/output.html" }, evidence: ["proof/review.md"], reason: "Observed local output",
      expectedRevision: item.revision, expectedPrevious: null }, "judge@rig", "transport:v1");
    const slicePath = join(f.slice, "slice.yaml"), slice = YAML.parse(fs.readFileSync(slicePath, "utf8"));
    slice.execution = { actor_role: "reviewer", preferred_targets: ["judge@rig"], allowed_exits: ["done"],
      acceptance: { ...f.acceptance, proof_subject: { ref: "proof/output.html" } } }; f.write(slicePath, slice);
    const run = await f.runtime.instantiateLifecycle({ missionPath: join(f.mission, "mission.yaml"), operationKey: "local-output", rootObjective: "Review", createdBySession: "owner@rig" });
    expect((await f.project(run)).proofSubject).toMatchObject({ state: "covered", scope: f.slice, ref: page });
  });

  it("keeps unselected steps unchanged and still enforces the existing string contract", async () => {
    const f = fixture(), run = await f.start(null);
    expect(f.runtime.inspect(run.instance.instanceId).frontier[0]).not.toHaveProperty("proofSubject");
    await expect(f.runtime.project({ instanceId: run.instance.instanceId, currentPacketId: run.entryQitemId, exit: "done", actorSession: "judge@rig" }))
      .rejects.toMatchObject({ code: "acceptance_payload_required" });
    expect(await f.project(run)).not.toHaveProperty("proofSubject");
  });

  it("keeps an older hash-free receipt visible as not-recorded", async () => {
    const f = fixture(); f.judge();
    const receipt = join(f.slice, "proof/judgments/00000001.md");
    const { id: _id, subjectHash: _hash, ...payload } = YAML.parse(/^---\n([\s\S]*?)\n---/.exec(fs.readFileSync(receipt, "utf8"))![1]!);
    f.write(receipt, `---\n${YAML.stringify({ ...payload, id: createHash("sha256").update(JSON.stringify(payload)).digest("hex") })}---\n`);
    expect((await f.project(await f.start())).proofSubject).toMatchObject({ state: "not-recorded", judgment: { verdict: "accept" }, readiness: "accepted" });
  });

  it.each(["judgments", "proof", "slice"])("reports a receipt relocated with its %s as unknown without holding advancement", async moved => {
    const f = fixture(), original = f.judge().judgment, selected = join(f.mission, "slices/02-relocated");
    if (moved === "slice") fs.renameSync(f.slice, selected);
    else {
      f.write(join(selected, "slice.yaml"), { kind: "slice", metadata: { id: "relocated" } });
      f.write(join(selected, "SPEC.md"), fs.readFileSync(join(f.slice, "SPEC.md"), "utf8"));
      const part = moved === "proof" ? "proof" : "proof/judgments";
      fs.mkdirSync(dirname(join(selected, part)), { recursive: true });
      fs.renameSync(join(f.slice, part), join(selected, part));
    }
    const run = await f.start({ ...f.subject, scope: selected });
    const inspected = f.runtime.inspect(run.instance.instanceId).frontier[0]!.proofSubject, projected = await f.project(run);
    const expected = { state: "unknown", judgment: original, readiness: "unknown", coverage: { state: "unknown" } };
    expect({ inspected, projected }).toMatchObject({ inspected: expected,
      projected: { instance: { status: "completed" }, proofSubject: expected } });
    expect(original.scope).not.toBe(relative(f.root, selected).split("\\").join("/"));
  });

  it.each(["item", "policy"])("retains same-scope coverage when the %s changes", async changed => {
    const f = fixture(), spec = join(f.slice, "SPEC.md");
    f.write(spec, "## Proof contract\n- [ ] The page is usable. <!-- proof-item: page -->\n");
    const original = f.judge().judgment;
    if (changed === "item") f.write(spec, "## Proof contract\n- [ ] The page is accessible. <!-- proof-item: page -->\n");
    else {
      const file = join(f.root, "project.yaml"), project = YAML.parse(fs.readFileSync(file, "utf8"));
      project.proofPolicy = { judges: ["another@rig"] }; f.write(file, project);
    }
    const run = await f.start(), expected = { state: "covered", judgment: original, readiness: "unknown" };
    expect(f.runtime.inspect(run.instance.instanceId).frontier[0]!.proofSubject).toMatchObject(expected);
    expect((await f.project(run)).proofSubject).toMatchObject(expected);
  });

  it("recognizes the same slice scope through a project-root alias", async () => {
    const f = fixture(), original = f.judge().judgment, alias = join(f.root, "alias");
    fs.symlinkSync(f.root, alias, "junction");
    const run = await f.start({ ...f.subject, scope: join(alias, "missions/trial/slices/01-build") });
    const expected = { state: "covered", judgment: original, readiness: "accepted" };
    expect(f.runtime.inspect(run.instance.instanceId).frontier[0]!.proofSubject).toMatchObject(expected);
    expect((await f.project(run)).proofSubject).toMatchObject(expected);
  });

  it("does not read another ledger to satisfy an empty selected slice", async () => {
    const f = fixture(), other = join(f.mission, "slices", "02-other");
    f.write(join(other, "SPEC.md"), "## Proof contract\n- [ ] Another promise.\n"); f.write(join(other, "slice.yaml"), { metadata: { id: "other" } });
    f.write(join(other, "proof/review.md"), "Other evidence");
    const item = readSliceReadiness(other).items[0]!;
    recordJudgment(join(f.root, "missions"), { scope: "trial/slices/02-other", item: item.id, expectedRevision: item.revision,
      expectedPrevious: null, verdict: "accept", reason: "Other slice", subject: { kind: "artifact", ref: "artifacts/page.html" }, evidence: ["proof/review.md"] }, "judge@rig", "transport:v1");
    expect((await f.project(await f.start())).proofSubject).toMatchObject({ state: "not-recorded", judgment: null, scope: f.slice });
  });

  it("retains the existing acceptance mismatch refusal on an opted-in step", async () => {
    const f = fixture(), run = await f.start({ ...f.subject, ref: "missing.html" });
    await expect(f.runtime.project({ instanceId: run.instance.instanceId, currentPacketId: run.entryQitemId, exit: "done", actorSession: "judge@rig",
      closureEvidence: { acceptance: { candidate: "wrong", verdict: "CLEAR", evidence_ref: "review.md" } } })).rejects.toMatchObject({ code: "acceptance_payload_mismatch" });
    expect(f.runtime.inspect(run.instance.instanceId).instance.status).toBe("active");
  });

  it.each(["mission", "project-folder", "contract-removed"] as const)("keeps an unresolved %s read unknown", async scenario => {
    const f = fixture();
    const projectPath = join(f.root, "project.yaml"), slicePath = join(f.slice, "slice.yaml");
    const project = YAML.parse(fs.readFileSync(projectPath, "utf8"));
    delete project.proofPolicy; f.write(projectPath, project);
    const slice = YAML.parse(fs.readFileSync(slicePath, "utf8"));
    slice.proofPolicy = { judges: ["judge@rig"] }; f.write(slicePath, slice);
    f.judge();
    if (scenario === "contract-removed") {
      fs.unlinkSync(join(f.slice, "SPEC.md")); delete slice.proofPolicy; f.write(slicePath, slice);
      expect(readSliceReadiness(f.slice).history).toHaveLength(1);
    }
    const scope = scenario === "mission" ? "../missions/trial" : scenario === "project-folder" ? "../artifacts" : f.subject.scope;
    expect((await f.project(await f.start({ ...f.subject, scope }))).proofSubject).toMatchObject({ state: "unknown" });
  });

  it.each(["project-profile", "mission-extend", "mission-override", "legacy-mission"] as const)("resolves each %s step against its authoring manifest", async mode => {
    const f = fixture(); f.judge();
    const step = (id: string, ref: string, scope: string) => ({ id, actor_role: "reviewer", allowed_exits: ["done"], depends_on: [],
      acceptance: { ...f.acceptance, proof_subject: { ref, scope } } });
    const workflow = { entry: { role: "reviewer" }, roles: { reviewer: { preferred_targets: ["judge@rig"] } },
      steps: [step("release", "artifacts/page.html", "missions/trial/slices/01-build")] };
    const projectPath = join(f.root, "project.yaml"), missionPath = join(f.mission, "mission.yaml");
    if (mode !== "legacy-mission") {
      const project = YAML.parse(fs.readFileSync(projectPath, "utf8"));
      project.lifecycle.profiles = { "review-v0": { required_steps: ["release"], workflow } }; f.write(projectPath, project);
    }
    if (mode !== "project-profile") {
      const mission = YAML.parse(fs.readFileSync(missionPath, "utf8"));
      mission.lifecycle = { profile: "review-v0", ...(mode === "legacy-mission" ? {} : { mode: mode === "mission-extend" ? "extend" : "override" }),
        workflow: { ...workflow, steps: [step(mode === "mission-extend" ? "extra" : "release", "../../artifacts/page.html", "slices/01-build")] } };
      if (mode === "mission-extend") {
        delete mission.lifecycle.workflow.entry;
        mission.lifecycle.workflow.steps[0].depends_on = ["release"];
      }
      f.write(missionPath, mission);
    }
    const compiled = f.runtime.compileLifecycle(missionPath, "author-base");
    expect(compiled.unknowns).toEqual([]);
    expect(compiled.eligible).toBe(true);
    const run = await f.runtime.instantiateLifecycle({ missionPath, operationKey: "author-base", rootObjective: "Review", createdBySession: "owner@rig" });
    const frontier = f.runtime.inspect(run.instance.instanceId).frontier;
    expect(frontier).toHaveLength(1);
    for (const step of frontier) expect(step.proofSubject).toMatchObject({ state: "covered", scope: f.slice });
    if (mode === "mission-extend") {
      await f.project(run);
      expect(f.runtime.inspect(run.instance.instanceId).frontier[0]!.proofSubject).toMatchObject({ state: "covered", scope: f.slice });
    }
  });

  it.each([null, false, "", {}, { ref: "" }, { ref: "proof/output.html", scope: 7 }, { ref: "proof/output.html", extra: true }, "proof/output.html"])("validates slice-authored proof_subject %j", async subject => {
    const f = fixture();
    const slicePath = join(f.slice, "slice.yaml"), slice = YAML.parse(fs.readFileSync(slicePath, "utf8"));
    slice.execution = { actor_role: "reviewer", preferred_targets: ["judge@rig"], allowed_exits: ["done"],
      acceptance: { ...f.acceptance, proof_subject: subject } }; f.write(slicePath, slice);
    expect(() => f.runtime.compileLifecycle(join(f.mission, "mission.yaml"), "invalid-subject")).toThrow();
  });

  it.each([false, null, { candidate: "page-v1", verdicts: ["CLEAR"], evidence_ref: "review.md", extra: true }])("preserves optional and extra slice acceptance fields without the opt-in: %j", async acceptance => {
    const f = fixture();
    const slicePath = join(f.slice, "slice.yaml"), slice = YAML.parse(fs.readFileSync(slicePath, "utf8"));
    slice.execution = { actor_role: "reviewer", preferred_targets: ["judge@rig"], allowed_exits: ["done"], acceptance }; f.write(slicePath, slice);
    const compiled = f.runtime.compileLifecycle(join(f.mission, "mission.yaml"), "legacy-acceptance");
    expect(compiled.eligible).toBe(true);
    expect(compiled.workflowSpec!.steps[0]!.acceptance).toEqual(acceptance || undefined);
  });

  it.each([{}, { candidate: "page-v1", verdicts: [], evidence_ref: "review.md" }, { candidate: "page-v1" }])("rejects incomplete slice acceptance without the opt-in: %j", acceptance => {
    const f = fixture(), slicePath = join(f.slice, "slice.yaml"), slice = YAML.parse(fs.readFileSync(slicePath, "utf8"));
    slice.execution = { actor_role: "reviewer", preferred_targets: ["judge@rig"], allowed_exits: ["done"], acceptance }; f.write(slicePath, slice);
    expect(() => f.runtime.compileLifecycle(join(f.mission, "mission.yaml"), "incomplete-acceptance")).toThrow();
  });

  it("rejects extra acceptance keys on an opted-in slice", () => {
    const f = fixture(), slicePath = join(f.slice, "slice.yaml"), slice = YAML.parse(fs.readFileSync(slicePath, "utf8"));
    slice.execution = { actor_role: "reviewer", preferred_targets: ["judge@rig"], allowed_exits: ["done"],
      acceptance: { ...f.acceptance, extra: true, proof_subject: { ref: f.page } } }; f.write(slicePath, slice);
    expect(() => f.runtime.compileLifecycle(join(f.mission, "mission.yaml"), "extra-acceptance")).toThrow(expect.objectContaining({ code: "spec_unknown_key" }));
  });

  it.each([[{}, "spec_field_invalid"], [{ ref: "" }, "spec_field_invalid"], [{ ref: "page.html", scope: 7 }, "spec_field_invalid"],
    [{ ref: "page.html", extra: true }, "spec_unknown_key"]] as const)("rejects an invalid opt-in declaration %j", async (subject, code) => {
    const f = fixture(); await expect(f.start(subject)).rejects.toMatchObject({ code });
  });
});
