import { delegatedPostureFixture } from "./helpers/delegated-posture.js";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { HealthPolicyStore } from "../src/domain/health-policy.js";
import { HealthCheckpointSource } from "../src/domain/health-checkpoints.js";
import { PassiveCeremonySource } from "../src/domain/health-passive-ceremony.js";
import { HealthProjectionService } from "../src/domain/health-detectors.js";
import { HealthDiagnosisService } from "../src/domain/health-diagnosis.js";
import { healthAuthority, readHealthArtifact } from "../src/domain/health-context.js";
import type { CeremonyProgressAssessment } from "../src/domain/health-projection.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const cleanup: Array<() => void> = [];
afterEach(() => { vi.useRealTimers(); cleanup.splice(0).reverse().forEach((f) => f()); });
async function setup(count = 30) {
  const home = mkdtempSync(join(tmpdir(), "passive-ceremony-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const workspace = join(home, "workspace"); const slice = join(workspace, "missions", "mission", "slices", "work");
  mkdirSync(join(slice, "proof"), { recursive: true });
  writeFileSync(join(workspace, "project.yaml"), "kind: project\nmetadata: {id: project}\n");
  writeFileSync(join(workspace, "SPEC.md"), "# Product intent\nHuman judgment, durable work.");
  writeFileSync(join(workspace, "missions/mission/mission.yaml"), "kind: mission\ncomposition:\n  slices:\n    - {ref: slices/work/slice.yaml, order: 10, active: true}\nsdlc:\n  defaults:\n    components: [journey.probe, build.minimal-gap, qa.public-journey, integrate.one-outcome]\n");
  writeFileSync(join(workspace, "missions/mission/SPEC.md"), "# Mission\nOne meaningful product journey.");
  writeFileSync(join(slice, "SPEC.md"), "---\nid: slice-1\nmission: mission\n---\n# Build the product\nOne author-excluded whole-outcome evaluation.");
  writeFileSync(join(slice, "slice.yaml"), "kind: slice\ncomposition:\n  mission: ../../mission.yaml\n");
  const proof = join(slice, "proof", "outcome.md");
  writeFileSync(proof, "# Outcome proof\nThe public product journey works. Corrections belong to this same outcome.");
  const db = createAllMigrationsTestDb(); cleanup.push(() => db.close());
  const queue = new QueueRepository(db, new EventBus(db), { loadHumanRegistry: () => ({ ok: true, entities: [
    { entityId: "operator", class: "human", displayName: "Fixture operator", address: "operator@external", connectorBindings: [{ kind: "slack", connectorRef: "fixture", secretsRef: "fixture", role: "primary" }], prefs: { deliveryClass: "A" } },
  ] }) });
  const policy = new HealthPolicyStore(home, () => ({ warningPercent: 95, criticalPercent: 99 }));
  let now = "2026-09-05T12:00:00.000Z";
  const tags = ["mission:mission", "slice:slice-1"];
  const row = await queue.create({ qitemId: "root", sourceSession: "builder@rig", destinationSession: "owner@rig", body: "Build product", tags, nudge: false });
  db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run(now, row.qitemId);
  db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run(now, row.qitemId);
  for (let i = 1; i < count; i++) db.prepare("INSERT INTO queue_transitions(qitem_id,ts,state,actor_session) VALUES(?,?,?,?)").run(row.qitemId, new Date(Date.parse(now) + i * 1000).toISOString(), "in-progress", "builder@rig");
  now = new Date(Date.parse(now) + count * 1000).toISOString();
  const source = new PassiveCeremonySource(workspace, queue, policy, () => now);
  const projection = new HealthProjectionService(source, () => policy.read(), delegatedPostureFixture);
  const checkpoints = new HealthCheckpointSource(home, queue, policy, () => now, workspace);
  let ready = false;
  const readiness = vi.fn(async () => ({ ready, reason: "isolated fixture readiness" }));
  const service = new HealthDiagnosisService({ queue, projection, policy, now: () => now, humanReadiness: readiness,
    authority: (r) => healthAuthority(workspace, checkpoints, r), resolveEvidence: (path) => readHealthArtifact(workspace, path) });
  const send = vi.fn(async () => ({ ok: true, verified: true })); queue.attachTransport({ send });
  const p = policy.read().policy;
  policy.apply({ ...p, diagnosis: { ...p.diagnosis, enabled: true, owner: "owner@rig", cooldownSeconds: 60 } }, "operator@rig");
  const assessment = (conclusion: CeremonyProgressAssessment["conclusion"] = "established"): CeremonyProgressAssessment => ({ basis: projection.list().records[0]!.ceremony!.basis,
    conclusion, outcomes: conclusion === "established" ? [{ id: "one-public-outcome", observedAt: "2026-09-05T12:00:20.000Z", evidenceRefs: [proof] }] : [],
    boundedAuthority: conclusion === "indeterminate" ? null : false, boundary: "One whole-outcome evaluation; all correction candidates belong to it", evidenceRefs: [proof, join(slice, "SPEC.md")], missingFacts: conclusion === "indeterminate" ? ["No complete product-outcome census for the exact interval"] : [] });
  const dispose = (id: string, progress: CeremonyProgressAssessment, actor = "owner@rig") => service.dispose(id, actor, { verdict: progress.conclusion === "indeterminate" ? "insufficient evidence" : progress.conclusion === "false-positive" ? "false positive" : "established pathology",
    causalStart: null, steering: "Follow the authored outcome boundary", uncertainty: "Check beyond this packet", evidenceRefs: [proof], progress }, "transport:v1");
  return { home, workspace, slice, proof, db, queue, source, projection, service, send, policy, assessment, dispose, readiness, setReady: (value: boolean) => { ready = value; }, time: (at: string) => { now = at; } };
}

it("automatically admits suspicion without a checkpoint or denominator; owner judgment confirms the same canonical episode", async () => {
  const t = await setup();
  const before = t.db.prepare("SELECT total_changes() AS n").get(); const bytes = readFileSync(t.proof);
  const first = t.projection.list().records[0]!;
  expect(first).toMatchObject({ status: "indeterminate", severity: "info", ceremony: { stage: "needs-diagnosis", transitionIds: expect.any(Array) } });
  expect(first.explanation).toContain("no ratio is computed"); expect(first.explanation).not.toContain("30.0:1");
  expect(first.ceremony!.context.some((r) => r.path.endsWith("mission.yaml") && r.state === "available")).toBe(true);
  expect(t.db.prepare("SELECT total_changes() AS n").get()).toEqual(before);
  await Promise.all([t.service.evaluate("system:health", true), t.service.evaluate("system:health", true)]);
  const occurrence = t.service.list()[0]!;
  expect(t.service.list()).toHaveLength(1); expect(t.send).toHaveBeenCalledTimes(1);
  expect(occurrence.packet.instructions).toContain("not the whole story");
  expect(occurrence.packet.instructions).toContain("No separate checkpoint");
  expect(occurrence.authority).toContainEqual(expect.objectContaining({ level: "slice", state: "available" }));
  t.dispose(occurrence.row.qitemId, t.assessment());
  const confirmed = t.projection.get(first.id)!;
  expect(confirmed).toMatchObject({ status: "active", severity: "warning", ceremony: { stage: "confirmed", assessment: { actor: "owner@rig", identityProvenance: "transport:v1" } } });
  expect(confirmed.explanation).toContain("30.0:1");
  expect(t.service.show(occurrence.row.qitemId).finding).toEqual(confirmed);
  expect(t.service.list()[0]!.finding).toEqual(confirmed);
  for (let i = 0; i < 5; i++) await t.service.evaluate("system:health", true);
  expect(t.service.list()).toHaveLength(1); expect(t.send).toHaveBeenCalledTimes(1);
  expect(readFileSync(t.proof)).toEqual(bytes); expect(t.queue.getById("root")!.state).toBe("pending");
});

it("keeps proportionate/high-consequence assessment quiet and unknown progress honestly indeterminate", async () => {
  const t = await setup(); const id = (await t.service.evaluate("system:health", true)).actions[0]!.qitemId;
  t.dispose(id, t.assessment("indeterminate"));
  expect(t.projection.list().records[0]).toMatchObject({ status: "indeterminate", ceremony: { stage: "indeterminate" } });
  expect(t.projection.list().records[0]!.explanation).not.toContain("30.0:1");
  t.dispose(id, { ...t.assessment(), boundedAuthority: true, boundary: "One consequence-bound operation with a bounded effect and explicit stop conditions" });
  expect(t.projection.list().records).toEqual([]);
  expect(t.projection.list({ status: "cleared" }).records[0]?.ceremony?.stage).toBe("cleared");
  await t.service.evaluate("system:health", true); expect(t.send).toHaveBeenCalledTimes(1);
});

it("small activity never mints a diagnosis; false positive does not invent a denominator", async () => {
  const small = await setup(12); expect(small.projection.list().records).toEqual([]);
  expect((await small.service.evaluate("system:health", true)).actions).toEqual([]);
  const t = await setup(); const id = (await t.service.evaluate("system:health", true)).actions[0]!.qitemId;
  t.dispose(id, t.assessment("false-positive"));
  const clear = t.projection.list({ status: "cleared" }).records[0]!;
  expect(clear.ceremony?.stage).toBe("cleared"); expect(clear.explanation).toContain("no ratio is computed");
});

it("rejects stale basis, wrong custody, missing refs, duplicate outcomes and invented timestamps", async () => {
  const t = await setup(); const id = (await t.service.evaluate("system:health", true)).actions[0]!.qitemId;
  const a = t.assessment();
  expect(() => t.dispose(id, a, "peer@rig")).toThrow("owner_required");
  expect(() => t.dispose(id, { ...a, evidenceRefs: ["missing.md"] })).toThrow("evidence_unavailable");
  expect(() => t.dispose(id, { ...a, outcomes: [...a.outcomes, ...a.outcomes] })).toThrow("unique");
  expect(() => t.dispose(id, { ...a, outcomes: [{ ...a.outcomes[0]!, observedAt: "2026-01-01T00:00:00Z" }] })).toThrow("inside");
  writeFileSync(t.proof, "Changed accepted outcome evidence");
  expect(() => t.dispose(id, a)).toThrow("basis_changed");
  t.dispose(id, t.assessment());
  writeFileSync(t.proof, "Evidence changed again");
  expect(t.projection.list().records[0]?.ceremony?.stage).toBe("indeterminate");
  expect(t.projection.list().records[0]!.explanation).not.toContain("30.0:1");
});

it("retains uncertainty and the episode boundary when a false-positive assessment names missing facts", async () => {
  const t = await setup(); const p = t.policy.read().policy;
  t.policy.apply({ ...p, human: { address: "operator@external", conditions: ["confirmed ceremony"] } }, "operator@rig");
  t.setReady(true);
  const first = t.projection.list().records[0]!;
  const id = (await t.service.evaluate("system:health", true)).actions[0]!.qitemId;
  const missingFacts = ["A complete product-outcome census for the observed interval"];
  t.dispose(id, { ...t.assessment("false-positive"), missingFacts });
  expect(t.projection.get(first.id)).toMatchObject({ status: "indeterminate", ceremony: { stage: "indeterminate", assessment: { result: { missingFacts } } } });
  expect(t.service.show(id).receipts.filter((r) => r.action === "disposition").at(-1)?.episodeCleared).toBe(false);
  await expect(t.service.notify(id, "owner@rig")).rejects.toThrow("confirmed_active");
  expect(t.readiness).not.toHaveBeenCalled();

  for (let i = 0; i < 20; i++) t.db.prepare("INSERT INTO queue_transitions(qitem_id,ts,state,actor_session) VALUES(?,?,?,?)").run("root", `2026-09-05T12:02:${String(i).padStart(2, "0")}.000Z`, "pending", "builder@rig");
  t.time("2026-09-05T12:02:30.000Z");
  expect(t.projection.list().records).toHaveLength(1);
  expect(t.projection.list().records[0]).toMatchObject({ id: first.id, status: "indeterminate" });
  expect(t.projection.get(first.id)?.ceremony?.transitionIds).toHaveLength(50);
  await t.service.evaluate("system:health", true);
  expect(t.service.list()).toHaveLength(1); expect(t.send).toHaveBeenCalledTimes(1);
  expect(t.queue.list({ tag: "health-human" })).toHaveLength(0);

  t.dispose(id, t.assessment("false-positive"));
  expect(t.projection.get(first.id)).toMatchObject({ status: "cleared", ceremony: { stage: "cleared" } });
});

it("neither recursive diagnosis traffic nor prose closures become product progress; old source cannot wake", async () => {
  const t = await setup(); await t.service.evaluate("system:health", true);
  const id = t.service.list()[0]!.row.qitemId;
  for (let i = 0; i < 25; i++) t.queue.update({ qitemId: id, actorSession: "owner@rig", transitionNote: "progress claimed, product shipped" });
  expect(t.projection.list().records).toHaveLength(1);
  expect(t.projection.list().records[0]!.ceremony!.transitionIds).toHaveLength(30);
  t.time("2026-09-05T13:00:00Z");
  // A quiet lineage is read successfully, so the read is fresh; its last activity does not move.
  const quiet = t.projection.list().records[0]!;
  expect(quiet.freshness.state).toBe("fresh");
  expect(quiet.lastObservedAt).toBe("2026-09-05T12:00:29.000Z");
  // An existing occurrence is not re-presented for a lineage that stayed quiet.
  const actions = (await t.service.evaluate("system:health", true)).actions;
  expect(actions.map((a) => a.action)).toEqual(["deferred"]);
  expect(t.send).toHaveBeenCalledTimes(1); expect(t.service.list()).toHaveLength(1);
});

it("admits a quiet unassessed lineage once; repeated reads of unchanged evidence do not summon the owner again", async () => {
  const t = await setup();
  t.time("2026-09-05T13:00:00Z");
  expect(t.projection.list().records[0]).toMatchObject({ status: "indeterminate", freshness: { state: "fresh" }, ceremony: { stage: "needs-diagnosis" } });
  expect((await t.service.evaluate("system:health", true)).actions.map((a) => a.action)).toEqual(["create"]);
  for (let i = 0; i < 3; i++) {
    t.time(`2026-09-05T${14 + i}:00:00Z`);
    expect((await t.service.evaluate("system:health", true)).actions.map((a) => a.action)).toEqual(["deferred"]);
  }
  expect(t.send).toHaveBeenCalledTimes(1); expect(t.service.list()).toHaveLength(1);
});

it("a matching false-positive assessment recorded after the lineage went quiet clears it; changed evidence reopens it", async () => {
  const t = await setup(); const id = (await t.service.evaluate("system:health", true)).actions[0]!.qitemId;
  t.time("2026-09-05T13:00:00Z");
  t.dispose(id, t.assessment("false-positive"));
  expect(t.projection.list({ status: "cleared" }).records[0]).toMatchObject({ status: "cleared", freshness: { state: "fresh" }, lastObservedAt: "2026-09-05T12:00:29.000Z", ceremony: { stage: "cleared" } });
  writeFileSync(t.proof, "Evidence changed after the assessment");
  expect(t.projection.list().records[0]).toMatchObject({ status: "indeterminate", ceremony: { stage: "indeterminate" } });
});

it("a quiet lineage is never confirmed, even by an established assessment at the confirming ratio", async () => {
  const t = await setup(); const id = (await t.service.evaluate("system:health", true)).actions[0]!.qitemId;
  t.time("2026-09-05T13:00:00Z");
  t.dispose(id, t.assessment());
  expect(t.projection.list().records[0]).toMatchObject({ status: "indeterminate", severity: "info", ceremony: { stage: "indeterminate" } });
  expect(t.projection.list({ status: "active" }).records).toEqual([]);
});

it("incomplete or unavailable evidence stays indeterminate after the lineage went quiet", async () => {
  const t = await setup(); const id = (await t.service.evaluate("system:health", true)).actions[0]!.qitemId;
  t.time("2026-09-05T13:00:00Z");
  t.dispose(id, t.assessment("false-positive"));
  expect(t.projection.list({ status: "cleared" }).records).toHaveLength(1);
  // Retention clips the opening transition: the cleared interval is no longer fully readable.
  t.db.prepare("UPDATE queue_transitions SET ts = '2026-09-01T00:00:00.000Z' WHERE transition_id = 1").run();
  expect(t.projection.list({ status: "cleared" }).records).toEqual([]);
  expect(t.projection.list().records[0]).toMatchObject({ status: "indeterminate", ceremony: { stage: "indeterminate" } });
  // A failed read reports the source unavailable and clears nothing.
  vi.spyOn(t.source, "read").mockImplementation(() => { throw new Error("health_passive_queue_window_truncated"); });
  expect(t.projection.list({ status: "cleared" }).records).toEqual([]);
  expect(t.projection.coverage()).toEqual([expect.objectContaining({ status: "unavailable", reason: "health_passive_queue_window_truncated" })]);
});


it("a later qualifying interval after a cleared assessment gets a new episode; repeated reads keep both identities", async () => {
  const t = await setup(); const id = (await t.service.evaluate("system:health", true)).actions[0]!.qitemId;
  const first = t.projection.list().records[0]!;
  t.dispose(id, t.assessment("false-positive"));
  for (let i = 0; i < 20; i++) t.db.prepare("INSERT INTO queue_transitions(qitem_id,ts,state,actor_session) VALUES(?,?,?,?)").run("root", `2026-09-05T12:02:${String(i).padStart(2, "0")}.000Z`, "pending", "builder@rig");
  t.time("2026-09-05T12:02:30.000Z");
  const next = t.projection.list().records[0]!;
  expect(next.id).not.toBe(first.id); expect(next.ceremony?.transitionIds).toHaveLength(20);
  expect(t.projection.get(first.id)?.status).toBe("cleared");
  expect(t.projection.get(next.id)).toEqual(next);
  await t.service.evaluate("system:health", true); await t.service.evaluate("system:health", true);
  expect(t.service.list()).toHaveLength(2); expect(t.send).toHaveBeenCalledTimes(2);
});

it("confirmed policy sends one human request; suspicion, uncertainty, unavailable readiness and repeated evaluations cannot post", async () => {
  const t = await setup(); const p = t.policy.read().policy;
  t.policy.apply({ ...p, human: { address: "operator@external", conditions: ["confirmed ceremony"] } }, "operator@rig");
  await t.service.evaluate("system:health", true);
  const id = t.service.list()[0]!.row.qitemId;
  await expect(t.service.notify(id, "owner@rig")).rejects.toThrow("confirmed_active");
  expect(t.readiness).not.toHaveBeenCalled(); expect(t.queue.list({ tag: "health-human" })).toHaveLength(0);
  t.dispose(id, t.assessment("indeterminate"));
  await t.service.evaluate("system:health", true); expect(t.readiness).not.toHaveBeenCalled();
  t.dispose(id, t.assessment());
  const preview = await t.service.evaluate("system:health", false);
  expect(preview.actions.some((a) => a.action === "notify")).toBe(true); expect(t.readiness).not.toHaveBeenCalled();
  await t.service.evaluate("system:health", true);
  expect(t.service.show(id).notificationReadiness?.ready).toBe(false);
  expect(t.queue.list({ tag: "health-human" })).toHaveLength(0);
  const failedCount = t.queue.listTransitions(id).length;
  await t.service.evaluate("system:health", true); expect(t.queue.listTransitions(id)).toHaveLength(failedCount);
  t.setReady(true);
  await Promise.all([t.service.evaluate("system:health", true), t.service.evaluate("system:health", true)]);
  const humans = t.queue.list({ tag: "health-human" }); expect(humans).toHaveLength(1);
  expect(t.service.show(id).humanDelivery?.outcome).not.toBe("posted");
  const checks = t.readiness.mock.calls.length;
  await t.service.evaluate("system:health", true); expect(t.readiness).toHaveBeenCalledTimes(checks);
  const key = `${humans[0]!.qitemId}:${t.queue.transitionLog.latestOwnerNotificationForQitem(humans[0]!.qitemId)!.transitionId}`;
  t.queue.update({ qitemId: humans[0]!.qitemId, actorSession: "connector@fixture", transitionNote: `slack-owner-notification-transport-failed notification_key=${key} error=fixture-offline` });
  expect(t.service.show(id).humanDelivery?.outcome).toBe("transport-failed");
  expect(t.projection.list().records[0]!.ceremony!.transitionIds).toHaveLength(30);
});


it("keeps distinct same-time family identities and refuses a changed transition basis", async () => {
  const t = await setup();
  const first = t.projection.list().records[0]!;
  const id = (await t.service.evaluate("system:health", true)).actions[0]!.qitemId;
  const assessment = t.assessment();
  t.db.prepare("UPDATE queue_transitions SET actor_session = 'corrected@rig' WHERE transition_id = ?").run(first.ceremony!.transitionIds[0]);
  expect(() => t.dispose(id, assessment)).toThrow("basis_changed");
  t.db.prepare("INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,tags,body) VALUES('independent','2026-09-05T12:00:00.000Z','2026-09-05T12:00:00.000Z','a@rig','b@rig','pending',?, 'same scope, distinct outcome')").run(JSON.stringify(["mission:mission", "slice:slice-1"]));
  for (let i = 0; i < 20; i++) t.db.prepare("INSERT INTO queue_transitions(qitem_id,ts,state,actor_session) VALUES('independent',?,'pending','a@rig')").run(`2026-09-05T12:00:${String(i).padStart(2, "0")}.000Z`);
  const records = t.projection.list().records;
  expect(records).toHaveLength(2); expect(new Set(records.map((r) => r.id)).size).toBe(2);
  expect(records.every((r) => r.startedAt === first.startedAt)).toBe(true);
});

it("cannot turn a clipped interval into a complete census or confirmation", async () => {
  const t = await setup();
  t.db.prepare("UPDATE queue_transitions SET ts = '2026-09-01T00:00:00.000Z' WHERE transition_id = 1").run();
  const record = t.projection.list().records[0]!;
  expect(record.status).toBe("indeterminate"); expect(record.ceremony?.stage).toBe("indeterminate");
  expect(record.explanation).toContain("before retained observation window");
  expect((await t.service.evaluate("system:health", true)).actions).toEqual([]);
});


it("includes the typed workflow acceptance join after the queue closure without treating it as an outcome count", async () => {
  const t = await setup();
  t.db.prepare("INSERT INTO workflow_instances(instance_id,workflow_name,workflow_version,created_by_session,created_at) VALUES('run','journey','1','owner@rig','2026-09-05T12:00:00Z')").run();
  const acceptance = { acceptance: { candidate: "exact-candidate", verdict: "CLEAR", evidence_ref: t.proof } };
  t.db.prepare("INSERT INTO workflow_step_trails(trail_id,instance_id,step_id,step_role,closed_at,closure_reason,closure_evidence_json,actor_session,prior_qitem_id) VALUES('trail','run','accept','evaluator','2026-09-05T12:00:29.500Z','done',?,'owner@rig','root')").run(JSON.stringify(acceptance));
  const finding = t.projection.list().records[0]!;
  expect(finding.ceremony?.workflowReceipts).toEqual([{ trailId: "trail", instanceId: "run", stepId: "accept", qitemId: "root", closureReason: "done", actor: "owner@rig", at: "2026-09-05T12:00:29.500Z", evidence: acceptance }]);
  expect(finding.ceremony?.stage).toBe("needs-diagnosis"); expect(finding.explanation).toContain("no ratio is computed");
  expect(finding.lastObservedAt).toBe("2026-09-05T12:00:29.500Z");
});

// Each family is one undelegated row with `n` in-window transitions, in the fixture's slice.
function addFamilies(t: Awaited<ReturnType<typeof setup>>, counts: number[], prefix = "family") {
  const item = t.db.prepare("INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,tags,body) VALUES(?,?,?,'a@rig','b@rig','pending',?,'family')");
  const transition = t.db.prepare("INSERT INTO queue_transitions(qitem_id,ts,state,actor_session) VALUES(?,?,'pending','a@rig')");
  counts.forEach((n, i) => {
    const id = `${prefix}-${String(i).padStart(3, "0")}`;
    item.run(id, "2026-09-05T11:59:00.000Z", "2026-09-05T11:59:00.000Z", JSON.stringify(["mission:mission", "slice:slice-1"]));
    for (let k = 0; k < n; k++) transition.run(id, new Date(Date.parse("2026-09-05T11:59:00.000Z") + k * 1000).toISOString());
  });
}

it("finds every family's closed boundaries with one lineage-tag read per evaluation, not one queue scan per family", async () => {
  const t = await setup();
  addFamilies(t, [22, 22, 22]);
  const original = t.queue.db.prepare;
  const tagReads: string[] = [];
  t.queue.db.prepare = function(sql: string) {
    if (sql.includes("health-lineage") || sql.includes("json_each(queue_items.tags)")) tagReads.push(sql);
    return original.call(this, sql);
  } as typeof t.queue.db.prepare;
  let lineages: string[];
  try { lineages = t.projection.records().map((r) => r.ceremony!.lineageId).sort(); } finally { t.queue.db.prepare = original; }
  expect(lineages).toEqual(["family-000", "family-001", "family-002", "root"]);
  expect(tagReads).toHaveLength(1);
});

it("reads the lineage tags through migration 183's partial index, not a scan of every queue row", async () => {
  const t = await setup();
  addFamilies(t, [22]);
  const original = t.queue.db.prepare;
  const tagReads: string[] = [];
  t.queue.db.prepare = function(sql: string) {
    if (sql.includes("health-lineage")) tagReads.push(sql);
    return original.call(this, sql);
  } as typeof t.queue.db.prepare;
  try { expect(t.projection.records().map((r) => r.ceremony!.lineageId).sort()).toEqual(["family-000", "root"]); } finally { t.queue.db.prepare = original; }
  expect(tagReads).toHaveLength(1);
  const plan = (t.queue.db.prepare(`EXPLAIN QUERY PLAN ${tagReads[0]}`).all() as Array<{ detail: string }>).map((row) => row.detail);
  expect(plan.join(" | ")).toContain("idx_queue_items_health_lineage");
  expect(plan).not.toContain("SCAN queue_items");
});

it("past the family limit evaluates exactly the busiest families and reports the rest as omitted, not healthy", async () => {
  const t = await setup();
  // root has 30 transitions; 198 families have 22; three tie at 21. The limit keeps root,
  // the 198 and the lowest-ID tie, and omits the other two ties.
  addFamilies(t, [...Array<number>(198).fill(22), 21, 21, 21]);
  const read = vi.spyOn(t.queue.transitionLog, "listForQitemWindow");
  const lineages = t.projection.records().map((r) => r.ceremony!.lineageId).sort();
  expect(lineages).toHaveLength(200);
  expect(lineages).toContain("root"); expect(lineages).toContain("family-198");
  expect(lineages).not.toContain("family-199"); expect(lineages).not.toContain("family-200");
  // Omitted families are never read, so nothing about them can be concluded.
  expect(new Set(read.mock.calls.map((c) => c[0]))).toEqual(new Set(lineages));
  expect(t.projection.list({ limit: 200 })).toMatchObject({ total: 200, coverage: [{ source: "passive-ceremony", unit: "handoff families",
    limit: 200, total: 202, evaluated: 200, omitted: 2, partial: true, screened: 0, deepCandidates: 202, order: expect.stringContaining("most transitions first, then lineage ID") }] });
  expect(t.projection.records().map((r) => r.ceremony!.lineageId).sort()).toEqual(lineages);
});

it("covers every family past 200 when the rest are below the ceremony threshold, reading none of them", async () => {
  const t = await setup();
  // root has 30 transitions; 250 families have 19 (threshold 20), so none can qualify.
  addFamilies(t, Array<number>(250).fill(19));
  const read = vi.spyOn(t.queue.transitionLog, "listForQitemWindow");
  expect(t.projection.records().map((r) => r.ceremony!.lineageId)).toEqual(["root"]);
  expect(new Set(read.mock.calls.map((c) => c[0]))).toEqual(new Set(["root"]));
  const [coverage] = t.projection.list({ limit: 200 }).coverage;
  expect(coverage).toMatchObject({ unit: "handoff families", total: 251, evaluated: 251, omitted: 0, partial: false, limit: 200, screened: 250, deepCandidates: 1 });
  expect(coverage!.order).toContain("below the ceremony threshold");
});

it("spends the 200 deep budget only on families that can qualify and omits only their overflow", async () => {
  const t = await setup();
  // root plus 201 families at the threshold exceed the budget by 2; 50 below it are screened, not omitted.
  addFamilies(t, [...Array<number>(201).fill(20), ...Array<number>(50).fill(5)]);
  const lineages = t.projection.records().map((r) => r.ceremony!.lineageId);
  expect(lineages).toHaveLength(200);
  expect(t.projection.list({ limit: 200 }).coverage).toEqual([expect.objectContaining({ total: 252, evaluated: 250, omitted: 2, partial: true, limit: 200, screened: 50, deepCandidates: 202 })]);
});

it("screens on live and archived transitions together: a family split across the archive still qualifies", async () => {
  const t = await setup();
  addFamilies(t, [24, ...Array<number>(240).fill(19)]);
  // Retention archived the 5 oldest of family-000: 19 live plus 5 archived is 24 in the window.
  t.db.prepare(`INSERT INTO queue_transitions_archive (transition_id, qitem_id, ts, state, transition_note, actor_session, closure_reason, closure_target, archived_at)
    SELECT transition_id, qitem_id, ts, state, transition_note, actor_session, closure_reason, closure_target, '2026-09-05T12:00:10.000Z' FROM queue_transitions
    WHERE qitem_id = 'family-000' AND transition_id IN (SELECT transition_id FROM queue_transitions WHERE qitem_id = 'family-000' ORDER BY ts LIMIT 5)`).run();
  t.db.prepare("DELETE FROM queue_transitions WHERE transition_id IN (SELECT transition_id FROM queue_transitions_archive WHERE qitem_id = 'family-000')").run();
  expect((t.db.prepare("SELECT COUNT(*) n FROM queue_transitions WHERE qitem_id = 'family-000'").get() as { n: number }).n).toBe(19);
  expect(t.projection.records().map((r) => r.ceremony!.lineageId).sort()).toEqual(["family-000", "root"]);
  expect(t.projection.list({ limit: 200 }).coverage).toEqual([expect.objectContaining({ total: 242, evaluated: 242, omitted: 0, partial: false, screened: 240, deepCandidates: 2 })]);
});

function archiveRows(t: Awaited<ReturnType<typeof setup>>, qitemId: string, where = "1 = 1", ...args: string[]) {
  t.db.prepare(`INSERT INTO queue_transitions_archive (transition_id, qitem_id, ts, state, transition_note, actor_session, closure_reason, closure_target, archived_at)
    SELECT transition_id, qitem_id, ts, state, transition_note, actor_session, closure_reason, closure_target, '2026-09-05T12:00:10.000Z' FROM queue_transitions WHERE qitem_id = ? AND ${where}`).run(qitemId, ...args);
  t.db.prepare(`DELETE FROM queue_transitions WHERE qitem_id = ? AND transition_id IN (SELECT transition_id FROM queue_transitions_archive WHERE qitem_id = ?) AND ${where}`).run(qitemId, qitemId, ...args);
}
const lineageIds = (t: Awaited<ReturnType<typeof setup>>) => t.projection.records().map((r) => r.ceremony!.lineageId).sort();
const coverageOf = (t: Awaited<ReturnType<typeof setup>>) => t.projection.list({ limit: 200 }).coverage;

it("discovers a family whose in-window transitions are all archived", async () => {
  const t = await setup();
  addFamilies(t, [24, 3]);
  archiveRows(t, "family-000");
  expect((t.db.prepare("SELECT COUNT(*) n FROM queue_transitions WHERE qitem_id = 'family-000'").get() as { n: number }).n).toBe(0);
  expect(lineageIds(t)).toEqual(["family-000", "root"]);
  expect(coverageOf(t)).toEqual([expect.objectContaining({ total: 3, evaluated: 3, omitted: 0, partial: false, screened: 1, deepCandidates: 2 })]);
});

it("counts a handed-off member that exists only in the archive toward its family", async () => {
  const t = await setup();
  addFamilies(t, [10]);
  t.db.prepare("INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,tags,body,handed_off_from) VALUES('family-000-child','2026-09-05T11:59:00.000Z','2026-09-05T11:59:00.000Z','a@rig','b@rig','pending',?,'child','family-000')")
    .run(JSON.stringify(["mission:mission", "slice:slice-1"]));
  const add = t.db.prepare("INSERT INTO queue_transitions(qitem_id,ts,state,actor_session) VALUES('family-000-child',?,'pending','a@rig')");
  for (let k = 0; k < 15; k++) add.run(new Date(Date.parse("2026-09-05T11:59:00.000Z") + k * 1000).toISOString());
  archiveRows(t, "family-000-child");
  expect(lineageIds(t)).toEqual(["family-000", "root"]);
});

it("counts a qitem stored in both tables once, with both counts summed, and ignores archived rows outside the window", async () => {
  const t = await setup();
  addFamilies(t, [24, 10]);
  archiveRows(t, "family-000", "ts < ?", "2026-09-05T11:59:12.000Z");
  const live = (t.db.prepare("SELECT COUNT(*) n FROM queue_transitions WHERE qitem_id = 'family-000'").get() as { n: number }).n;
  expect(live).toBe(12);
  // family-001 has 10 live rows and 15 archived rows far outside the window: it must not qualify.
  const old = t.db.prepare("INSERT INTO queue_transitions_archive (transition_id, qitem_id, ts, state, transition_note, actor_session, closure_reason, closure_target, archived_at) VALUES(?,?,?,'pending',NULL,'a@rig',NULL,NULL,'2026-09-05T12:00:10.000Z')");
  for (let k = 0; k < 15; k++) old.run(9_000_000 + k, "family-001", new Date(Date.parse("2026-01-01T00:00:00.000Z") + k * 1000).toISOString());
  expect(lineageIds(t)).toEqual(["family-000", "root"]);
  expect(coverageOf(t)).toEqual([expect.objectContaining({ total: 3, evaluated: 3, omitted: 0, partial: false, screened: 1, deepCandidates: 2 })]);
});

it("reads a schema without an archive table from the live table alone", async () => {
  const t = await setup();
  addFamilies(t, [24, 3]);
  t.db.exec("DROP TABLE queue_transitions_archive");
  // A queue built on a schema with no archive, as an old database presents it.
  const queue = new QueueRepository(t.db, new EventBus(t.db));
  const source = new PassiveCeremonySource(t.workspace, queue, t.policy, () => "2026-09-05T12:00:30.000Z");
  const read = new HealthProjectionService(source, () => t.policy.read(), delegatedPostureFixture);
  expect(read.records().map((r) => r.ceremony!.lineageId).sort()).toEqual(["family-000", "root"]);
  expect(read.list({ limit: 200 }).coverage).toEqual([expect.objectContaining({ total: 3, evaluated: 3, omitted: 0, partial: false })]);
});

it("throws on the combined live and archived discovery past 2000 qitems, and accepts exactly 2000", async () => {
  const t = await setup();
  addFamilies(t, Array<number>(1999).fill(1));
  for (let i = 1000; i < 1999; i++) archiveRows(t, `family-${String(i).padStart(3, "0")}`);
  expect(() => t.source.read()).not.toThrow();
  addFamilies(t, [1], "extra");
  archiveRows(t, "extra-000");
  expect(() => t.source.read()).toThrow("health_passive_queue_window_truncated");
});

it("a family that does not qualify on counted transitions stays evaluated, and a real stale family stays a finding", async () => {
  const t = await setup();
  addFamilies(t, [...Array<number>(240).fill(2), 25]);
  const lineages = t.projection.records().map((r) => r.ceremony!.lineageId).sort();
  expect(lineages).toEqual(["family-240", "root"]);
  expect(t.projection.list({ limit: 200 }).coverage).toEqual([expect.objectContaining({ total: 242, evaluated: 242, omitted: 0, partial: false })]);
});

it("at the family limit evaluates every family as before and reports complete coverage", async () => {
  const t = await setup();
  addFamilies(t, [...Array<number>(197).fill(22), 3, 2]);
  expect(t.projection.records().map((r) => r.ceremony!.lineageId)).toHaveLength(198);
  expect(t.projection.list({ limit: 200 }).coverage).toEqual([expect.objectContaining({ total: 200, evaluated: 200, omitted: 0, partial: false })]);
});

it("the scheduled evaluation records partial coverage instead of failing past the family limit", async () => {
  const t = await setup();
  addFamilies(t, Array<number>(201).fill(20));
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  t.service.start();
  await vi.advanceTimersByTimeAsync(60000);
  await t.service.stop();
  expect(t.service.status().lastEvaluation).toMatchObject({ error: null,
    coverage: [{ source: "passive-ceremony", total: 202, evaluated: 200, omitted: 2, partial: true }] });
  expect(t.service.list()).toHaveLength(1);
});

it("the scheduled evaluation keeps its own coverage when another health read runs during delivery", async () => {
  const t = await setup();
  addFamilies(t, Array<number>(201).fill(20));
  // A health-list request served while the evaluation awaits delivery replaces the source's latest coverage.
  t.send.mockImplementation(async () => { addFamilies(t, [20, 20, 20], "late"); t.projection.list(); return { ok: true, verified: true }; });
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  t.service.start();
  await vi.advanceTimersByTimeAsync(60000);
  await t.service.stop();
  expect(t.send).toHaveBeenCalledTimes(1);
  expect(t.projection.coverage()).toMatchObject([{ total: 205, omitted: 5 }]);
  expect(t.service.status().lastEvaluation).toMatchObject({ error: null, coverage: [{ total: 202, evaluated: 200, omitted: 2, partial: true }] });
});

it("a skipped evaluation reports no coverage, never coverage left by an earlier read", async () => {
  const t = await setup();
  const p = t.policy.read().policy;
  t.policy.apply({ ...p, diagnosis: { ...p.diagnosis, enabled: false } }, "operator@rig");
  t.projection.list();
  expect(t.projection.coverage()).toHaveLength(1);
  expect((await t.service.evaluate("system:health", true)).coverage).toBeNull();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  t.service.start();
  await vi.advanceTimersByTimeAsync(60000);
  await t.service.stop();
  expect(t.service.status().lastEvaluation).toMatchObject({ error: null, coverage: null });
});


// #613: exercise the real bounded readers; a failed source is not an empty healthy read.
it.each([
  "queue_window_truncated", "lineage_cycle_or_limit", "family_member_limit",
  "transition_window_truncated", "workflow_receipts_truncated", "episode_history_truncated",
  "diagnosis_history_truncated", "scope_membership_limit", "proof_directory_limit",
  "lineage_parent_unavailable",
])("reports health_passive_%s as unavailable without stale census counts", async (reason) => {
  const t = await setup();
  expect(t.projection.list().records).toHaveLength(1);
  if (reason === "queue_window_truncated") addFamilies(t, Array(2000).fill(1));
  if (reason === "lineage_cycle_or_limit") t.db.prepare("UPDATE queue_items SET handed_off_from = 'root' WHERE qitem_id = 'root'").run();
  if (reason === "lineage_parent_unavailable") t.db.prepare("UPDATE queue_items SET handed_off_from = 'missing' WHERE qitem_id = 'root'").run();
  if (reason === "family_member_limit") {
    addFamilies(t, Array(1000).fill(1));
    t.db.prepare("UPDATE queue_items SET handed_off_from = 'root' WHERE qitem_id <> 'root'").run();
  }
  if (reason === "transition_window_truncated") {
    const insert = t.db.prepare("INSERT INTO queue_transitions(qitem_id,ts,state,actor_session) VALUES('root','2026-09-05T12:00:01.000Z','pending','a@rig')");
    t.db.transaction(() => { for (let i = 0; i < 10000; i++) insert.run(); })();
  }
  if (reason === "workflow_receipts_truncated") {
    t.db.prepare("INSERT INTO workflow_instances(instance_id,workflow_name,workflow_version,created_by_session,created_at) VALUES('run','journey','1','a@rig','2026-09-05T12:00:00Z')").run();
    const insert = t.db.prepare("INSERT INTO workflow_step_trails(trail_id,instance_id,step_id,step_role,closed_at,closure_reason,actor_session,prior_qitem_id) VALUES(?,'run','accept','evaluator','2026-09-05T12:00:29.500Z','done','a@rig','root')");
    for (let i = 0; i < 201; i++) insert.run(`trail-${i}`);
  }
  if (reason === "episode_history_truncated" || reason === "diagnosis_history_truncated") {
    addFamilies(t, Array(reason === "episode_history_truncated" ? 201 : 1).fill(0), "diagnosis");
    t.db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id LIKE 'diagnosis-%'").run(JSON.stringify(["health-lineage:root", "health-diagnosis"]));
    if (reason === "diagnosis_history_truncated") {
      const insert = t.db.prepare("INSERT INTO queue_transitions(qitem_id,ts,state,actor_session) VALUES('diagnosis-000','2026-09-05T12:00:01.000Z','pending','a@rig')");
      for (let i = 0; i < 1001; i++) insert.run();
    }
  }
  if (reason === "scope_membership_limit") {
    const slices = Array.from({ length: 201 }, (_, i) => {
      const ref = `slices/work/member-${i}.yaml`;
      writeFileSync(join(t.workspace, "missions/mission", ref), "kind: slice\n");
      return { ref, order: i };
    });
    writeFileSync(join(t.workspace, "missions/mission/mission.yaml"), JSON.stringify({ kind: "mission", composition: { slices } }));
  }
  if (reason === "proof_directory_limit") for (let i = 0; i < 100; i++) writeFileSync(join(t.slice, "proof", `extra-${i}.md`), "proof");
  // Direct source access still retains the genuine error. Projection alone isolates it.
  expect(() => t.source.read()).toThrow(`health_passive_${reason}`);
  const result = t.projection.list();
  expect(result.records).toEqual([]);
  expect(result.coverage).toEqual([{ source: "passive-ceremony", status: "unavailable", partial: true,
    evaluatedAt: expect.any(String), reason: `health_passive_${reason}` }]);
});

it("does not read disabled ceremony sources or retain their earlier coverage", async () => {
  const t = await setup();
  t.projection.list();
  expect(t.projection.coverage()).toHaveLength(1);
  const read = vi.spyOn(t.source, "read");
  const p = t.policy.read().policy;
  t.policy.apply({ ...p, disabledDetectors: ["process.ceremony-amplification"] }, "operator@rig");
  expect(t.projection.list()).toMatchObject({ records: [] });
  expect(read).not.toHaveBeenCalled();
  expect(t.projection.coverage()).toEqual([]);
  t.policy.apply(p, "operator@rig");
  expect(t.projection.list().records).toHaveLength(1);
  expect(read).toHaveBeenCalledTimes(1);
});


it.each(["health_checkpoint_source_limit", "health_checkpoint_too_large"])("#613 additional: isolates %s", async (reason) => {
  const t = await setup();
  const dir = join(t.home, "health/checkpoints");
  mkdirSync(dir, { recursive: true });
  if (reason === "health_checkpoint_source_limit") {
    for (let i = 0; i < 201; i++) writeFileSync(join(dir, `${i.toString(16).padStart(64, "0")}.json`), "{}");
  } else writeFileSync(join(dir, `${"0".repeat(64)}.json`), "x".repeat(1048577));
  const source = new HealthCheckpointSource(t.home, t.queue, t.policy);
  expect(() => source.read()).toThrow(reason);
  expect(new HealthProjectionService(source).list().coverage).toEqual([{ source: "health-checkpoints",
    evaluatedAt: expect.any(String), status: "unavailable", partial: true, reason }]);
});
it("#613 additional: retains the distinct over-depth lineage refusal as unavailable", async () => {
  const t = await setup();
  addFamilies(t, Array(1000).fill(0), "ancestor");
  const link = t.db.prepare("UPDATE queue_items SET handed_off_from = ? WHERE qitem_id = ?");
  link.run("ancestor-000", "root");
  for (let i = 0; i < 999; i++) link.run(`ancestor-${String(i+1).padStart(3, "0")}`, `ancestor-${String(i).padStart(3, "0")}`);
  expect(() => t.source.read()).toThrow("health_passive_lineage_cycle_or_limit");
  expect(t.projection.list().coverage?.[0]).toMatchObject({ status: "unavailable", reason: "health_passive_lineage_cycle_or_limit" });
});
it("#613 additional: disabled real checkpoint source never opens malformed files", async () => {
  const t = await setup();
  const dir = join(t.home, "health/checkpoints");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${"0".repeat(64)}.json`), "malformed");
  const p = t.policy.read().policy;
  t.policy.apply({ ...p, disabledDetectors: ["process.ceremony-amplification"] }, "operator@rig");
  const source = new HealthCheckpointSource(t.home, t.queue, t.policy);
  const read = vi.spyOn(source, "read");
  expect(new HealthProjectionService(source, () => t.policy.read()).list().records).toEqual([]);
  expect(read).not.toHaveBeenCalled();
});

it("#2762: the daemon's own actors, including the bare claim-generation `system`, are not coordination", async () => {
  const t = await setup(15);
  const insert = t.db.prepare("INSERT INTO queue_transitions(qitem_id,ts,state,actor_session) VALUES(?,?,?,?)");
  const daemonActors = ["system", "watchdog@system", "queue@system", "stuck-sweep@system", "wake-ladder@system"];
  for (const [i, actor] of [...daemonActors, ...daemonActors].entries()) insert.run("root", `2026-09-05T12:00:${String(16 + i).padStart(2, "0")}.000Z`, "in-progress", actor);
  t.time("2026-09-05T12:00:30.000Z");
  expect(t.projection.list().records).toHaveLength(0);
  for (let i = 0; i < 5; i++) insert.run("root", `2026-09-05T12:00:${30 + i}.000Z`, "in-progress", "builder@rig");
  t.time("2026-09-05T12:00:40.000Z");
  const [observation] = t.source.read();
  expect(observation?.coordinationTransitions).toBe(20);
  const counted = t.db.prepare(`SELECT transition_id AS id FROM queue_transitions WHERE qitem_id = 'root' AND actor_session NOT IN (${daemonActors.map(() => "?").join(",")}) ORDER BY transition_id`).all(...daemonActors) as Array<{ id: number }>;
  expect(observation?.ceremony?.transitionIds).toEqual(counted.map((r) => r.id));
});

it("#2762: a disposition recorded before the filter that cut at a daemon transition still closes its segment at its own end", async () => {
  const t = await setup(); const id = (await t.service.evaluate("system:health", true)).actions[0]!.qitemId;
  const first = t.projection.list().records[0]!;
  t.dispose(id, t.assessment("false-positive"));
  // Rewrite the cleared disposition as an older daemon recorded it: its cut is a watchdog transition the filter now drops.
  const watchdog = t.db.prepare("INSERT INTO queue_transitions(qitem_id,ts,state,actor_session,transition_note) VALUES(?,?,?,?,?)")
    .run("root", "2026-09-05T12:00:31.000Z", "blocked", "watchdog@system", "park wake fired: watchdog job-1; delivery=delivered; awaiting owner consumption").lastInsertRowid as number;
  const row = t.db.prepare("SELECT transition_id AS tid, transition_note AS note FROM queue_transitions WHERE qitem_id = ? ORDER BY transition_id DESC").all(id) as Array<{ tid: number; note: string }>;
  const disposition = row.find((r) => r.note?.includes('"action":"disposition"'))!;
  const receipt = JSON.parse(disposition.note) as { finding: { ceremony: { transitionIds: number[] }; window: { endedAt: string } } };
  receipt.finding.ceremony.transitionIds.push(watchdog);
  t.db.prepare("UPDATE queue_transitions SET transition_note = ? WHERE transition_id = ?").run(JSON.stringify(receipt), disposition.tid);
  for (let i = 0; i < 20; i++) t.db.prepare("INSERT INTO queue_transitions(qitem_id,ts,state,actor_session) VALUES(?,?,?,?)").run("root", `2026-09-05T12:02:${String(i).padStart(2, "0")}.000Z`, "pending", "builder@rig");
  t.time("2026-09-05T12:02:30.000Z");
  const closed = t.source.read().find((o) => o.episodeKey === "root")!;
  expect(closed.ceremony?.transitionIds).toEqual(first.ceremony?.transitionIds);
  expect(closed.source.query.endedAt).toBe(receipt.finding.window.endedAt);
  expect(t.projection.get(first.id)?.status).toBe("cleared");
});

it("#2889 follow-up: a resumed episode keeps its id and diagnosis when its first transition after the cut stops counting", async () => {
  const t = await setup(); const first = t.projection.list().records[0]!;
  const id0 = (await t.service.evaluate("system:health", true)).actions[0]!.qitemId;
  t.dispose(id0, t.assessment("false-positive"));
  const insert = t.db.prepare("INSERT INTO queue_transitions(qitem_id,ts,state,actor_session) VALUES(?,?,?,?)");
  const opener = insert.run("root", "2026-09-05T12:02:00.000Z", "pending", "builder@rig").lastInsertRowid as number;
  for (let i = 1; i <= 20; i++) insert.run("root", `2026-09-05T12:02:${String(i).padStart(2, "0")}.000Z`, "pending", "builder@rig");
  t.time("2026-09-05T12:02:30.000Z");
  const resumed = t.projection.list().records.find((r) => r.id !== first.id)!;
  expect(resumed).toBeDefined();
  expect((await t.service.evaluate("system:health", true)).actions).toContainEqual(expect.objectContaining({ findingId: resumed.id, action: "create" }));
  const diagnoses = t.service.list().length;
  // A later change to what counts (here an upgrade that drops daemon@kernel) turns the episode's first transition
  // after the cut into bookkeeping: the open episode and its diagnosis keep their identity.
  t.db.prepare("UPDATE queue_transitions SET actor_session = ? WHERE transition_id = ?").run("daemon@kernel", opener);
  t.time("2026-09-05T12:04:00.000Z");
  expect(t.projection.list().records.filter((r) => r.id !== first.id).map((r) => r.id)).toEqual([resumed.id]);
  const { actions } = await t.service.evaluate("system:health", true);
  expect(actions.map((a) => a.action)).not.toContain("create");
  expect(t.service.list()).toHaveLength(diagnoses);
});

it("#3192 review: a resumed episode keeps its id when its non-counting opener ages out of the window", async () => {
  const t = await setup();
  const first = t.projection.list().records[0]!;
  const id0 = (await t.service.evaluate("system:health", true)).actions[0]!.qitemId;
  t.dispose(id0, t.assessment("false-positive"));
  const insert = t.db.prepare("INSERT INTO queue_transitions(qitem_id,ts,state,actor_session) VALUES(?,?,?,?)");
  // The first raw transition after the cut is daemon bookkeeping (never counted) and is a day older than the counted ones.
  insert.run("root", "2026-09-05T12:02:00.000Z", "pending", "daemon@kernel");
  for (let i = 0; i < 20; i++) insert.run("root", `2026-09-06T12:00:${String(i).padStart(2, "0")}.000Z`, "pending", "builder@rig");
  t.time("2026-09-06T12:01:00.000Z");   // the opener is still inside the 24 h window
  const resumed = t.projection.list().records.filter((r) => r.id !== first.id);
  expect(resumed).toHaveLength(1);
  expect((await t.service.evaluate("system:health", true)).actions).toContainEqual(expect.objectContaining({ findingId: resumed[0]!.id, action: "create" }));
  const diagnoses = t.service.list().length;
  t.time("2026-09-06T12:05:00.000Z");   // the opener ages out; the counted transitions stay fresh
  expect(t.projection.list().records.filter((r) => r.id !== first.id).map((r) => r.id)).toEqual([resumed[0]!.id]);
  const { actions } = await t.service.evaluate("system:health", true);
  expect(actions.map((a) => a.action)).not.toContain("create");
  expect(t.service.list()).toHaveLength(diagnoses);
});

it("#3192 review: the opener is found in a dormant member of the family, not only in the touched ones", async () => {
  const t = await setup();
  const first = t.projection.list().records[0]!;
  const id0 = (await t.service.evaluate("system:health", true)).actions[0]!.qitemId;
  t.dispose(id0, t.assessment("false-positive"));
  // The first raw transition after the cut is a non-counting one on a child; the counted ones stay on the root.
  await t.queue.create({ qitemId: "child", sourceSession: "builder@rig", destinationSession: "owner@rig", body: "Part", tags: ["mission:mission", "slice:slice-1"], nudge: false });
  t.db.prepare("UPDATE queue_items SET handed_off_from = ? WHERE qitem_id = ?").run("root", "child");
  t.db.prepare("UPDATE queue_transitions SET ts = ?, actor_session = ? WHERE qitem_id = ?").run("2026-09-05T12:02:00.000Z", "daemon@kernel", "child");
  const insert = t.db.prepare("INSERT INTO queue_transitions(qitem_id,ts,state,actor_session) VALUES(?,?,?,?)");
  for (let i = 0; i < 20; i++) insert.run("root", `2026-09-06T12:00:${String(i).padStart(2, "0")}.000Z`, "pending", "builder@rig");
  t.time("2026-09-06T12:01:00.000Z");
  const resumed = t.projection.list().records.filter((r) => r.id !== first.id);
  expect(resumed).toHaveLength(1);
  expect((await t.service.evaluate("system:health", true)).actions).toContainEqual(expect.objectContaining({ findingId: resumed[0]!.id, action: "create" }));
  const diagnoses = t.service.list().length;
  t.time("2026-09-06T12:05:00.000Z");   // the child, and with it the opener, leaves the window
  expect(t.projection.list().records.filter((r) => r.id !== first.id).map((r) => r.id)).toEqual([resumed[0]!.id]);
  const { actions } = await t.service.evaluate("system:health", true);
  expect(actions.map((a) => a.action)).not.toContain("create");
  expect(t.service.list()).toHaveLength(diagnoses);
});

it("#3192 review: a family that crosses the member limit keeps its resumed episode's name and says how it is read", async () => {
  const t = await setup();
  const first = t.projection.list().records[0]!;
  const id0 = (await t.service.evaluate("system:health", true)).actions[0]!.qitemId;
  t.dispose(id0, t.assessment("false-positive"));
  const insert = t.db.prepare("INSERT INTO queue_transitions(qitem_id,ts,state,actor_session) VALUES(?,?,?,?)");
  // The opener is a non-counting transition on the root, an active member, before the counted ones.
  insert.run("root", "2026-09-06T11:59:00.000Z", "pending", "daemon@kernel");
  for (let i = 0; i < 20; i++) insert.run("root", `2026-09-06T12:00:${String(i).padStart(2, "0")}.000Z`, "pending", "builder@rig");
  t.time("2026-09-06T12:01:00.000Z");
  const before = t.projection.list().records.filter((r) => r.id !== first.id);
  expect(before.map((r) => r.startedAt)).toEqual(["2026-09-06T11:59:00.000Z"]);
  // 1001 dormant children under the root: the family walk stops at its limit.
  t.db.exec("CREATE TEMP TABLE kid AS SELECT * FROM queue_items WHERE qitem_id = 'root'");
  const rename = t.db.prepare("UPDATE kid SET qitem_id = ?, handed_off_from = 'root'");
  const copy = t.db.prepare("INSERT INTO queue_items SELECT * FROM kid");
  for (let i = 0; i < 1001; i++) { rename.run(`kid-${i}`); copy.run(); }
  const after = t.projection.list().records.filter((r) => r.id !== first.id);
  expect(after.map((r) => [r.id, r.startedAt])).toEqual([[before[0]!.id, "2026-09-06T11:59:00.000Z"]]);
  expect(after[0]!.ceremony!.missingFacts).toContainEqual(expect.stringContaining("exceeds 1000 members"));
  expect(before[0]!.ceremony!.missingFacts).not.toContainEqual(expect.stringContaining("exceeds 1000 members"));
});

it("#3192 review: the opener is read from the archive when retention moved the member that opened the episode", async () => {
  const t = await setup();
  const first = t.projection.list().records[0]!;
  const id0 = (await t.service.evaluate("system:health", true)).actions[0]!.qitemId;
  t.dispose(id0, t.assessment("false-positive"));
  await t.queue.create({ qitemId: "child", sourceSession: "builder@rig", destinationSession: "owner@rig", body: "Part", tags: ["mission:mission", "slice:slice-1"], nudge: false });
  t.db.prepare("UPDATE queue_items SET handed_off_from = ? WHERE qitem_id = ?").run("root", "child");
  t.db.prepare("UPDATE queue_transitions SET ts = ?, actor_session = ? WHERE qitem_id = ?").run("2026-09-05T12:02:00.000Z", "daemon@kernel", "child");
  const insert = t.db.prepare("INSERT INTO queue_transitions(qitem_id,ts,state,actor_session) VALUES(?,?,?,?)");
  for (let i = 0; i < 20; i++) insert.run("root", `2026-09-06T12:00:${String(i).padStart(2, "0")}.000Z`, "pending", "builder@rig");
  t.time("2026-09-06T12:01:00.000Z");
  const resumed = t.projection.list().records.filter((r) => r.id !== first.id);
  expect(resumed).toHaveLength(1);
  expect((await t.service.evaluate("system:health", true)).actions).toContainEqual(expect.objectContaining({ findingId: resumed[0]!.id, action: "create" }));
  // The episode is named by the first raw transition after the cut: the child's, a day older than the counted ones.
  expect(resumed[0]!.startedAt).toBe("2026-09-05T12:02:00.000Z");
  const diagnoses = t.service.list().length;
  // Retention moves the opening member's transitions to the archive (the queue row itself stays), as queue-retention does.
  t.db.prepare(`INSERT INTO queue_transitions_archive (transition_id, qitem_id, ts, state, transition_note, actor_session, closure_reason, closure_target, archived_at)
    SELECT transition_id, qitem_id, ts, state, transition_note, actor_session, closure_reason, closure_target, ? FROM queue_transitions WHERE qitem_id = ?`).run("2026-09-06T12:04:00.000Z", "child");
  t.db.prepare("DELETE FROM queue_transitions WHERE qitem_id = ?").run("child");
  insert.run("root", "2026-09-06T12:04:30.000Z", "pending", "builder@rig");   // one more counted transition after naming
  t.time("2026-09-06T12:05:00.000Z");
  expect(t.projection.list().records.filter((r) => r.id !== first.id).map((r) => [r.id, r.startedAt]))
    .toEqual([[resumed[0]!.id, "2026-09-05T12:02:00.000Z"]]);
  const { actions } = await t.service.evaluate("system:health", true);
  expect(actions.map((a) => a.action)).not.toContain("create");
  expect(t.service.list()).toHaveLength(diagnoses);
});

it("#3192 review: a family whose root's transitions were archived by retention is still read", async () => {
  const t = await setup();
  expect(t.projection.list().records).toHaveLength(1);
  t.db.prepare(`INSERT INTO queue_transitions_archive (transition_id, qitem_id, ts, state, transition_note, actor_session, closure_reason, closure_target, archived_at)
    SELECT transition_id, qitem_id, ts, state, transition_note, actor_session, closure_reason, closure_target, ? FROM queue_transitions WHERE qitem_id = ? AND ts < ?`)
    .run("2026-09-05T12:00:10.000Z", "root", "2026-09-05T12:00:05.000Z");
  t.db.prepare("DELETE FROM queue_transitions WHERE qitem_id = ? AND ts < ?").run("root", "2026-09-05T12:00:05.000Z");
  const list = t.projection.list();
  expect(list.records).toHaveLength(1);
  expect(list.records[0]!.startedAt).toBe("2026-09-05T12:00:00.000Z");
  expect(list.coverage).not.toContainEqual(expect.objectContaining({ state: "unavailable" }));
});

it("#3192 review: an over-limit family falls back alone; the families before and after it keep their full-history opener", async () => {
  const t = await setup();
  const tags = JSON.stringify(["mission:mission", "slice:slice-1"]);
  const item = t.db.prepare("INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,tags,body) VALUES(?,?,?,'a@rig','b@rig','pending',?,'family')");
  const insert = t.db.prepare("INSERT INTO queue_transitions(qitem_id,ts,state,actor_session) VALUES(?,?,?,?)");
  for (const id of ["aaa", "zzz"]) {
    item.run(id, "2026-09-05T12:00:00.000Z", "2026-09-05T12:00:00.000Z", tags);
    for (let i = 0; i < 30; i++) insert.run(id, `2026-09-05T12:00:${String(i).padStart(2, "0")}.000Z`, "pending", "a@rig");
  }
  const firsts = t.projection.list().records;
  expect(firsts.map((r) => r.ceremony!.lineageId).sort()).toEqual(["aaa", "root", "zzz"]);
  // The owner cooldown presents one diagnosis per 60 s: evaluate until each first episode has one.
  const created: Array<{ findingId: string; qitemId: string }> = [];
  for (let i = 0; i < 6 && created.length < 3; i++) {
    created.push(...(await t.service.evaluate("system:health", true)).actions.filter((a) => a.action === "create"));
    t.time(new Date(Date.parse("2026-09-05T12:00:30.000Z") + (i + 1) * 61000).toISOString());
  }
  expect(created).toHaveLength(3);
  for (const r of firsts) {
    const qitemId = created.find((a) => a.findingId === r.id)!.qitemId;
    t.dispose(qitemId, { ...t.assessment("false-positive"), basis: r.ceremony!.basis });
  }
  const firstIds = new Set(firsts.map((r) => r.id));
  // root: 1001 dormant children, over the family member limit.
  t.db.exec("CREATE TEMP TABLE kid AS SELECT * FROM queue_items WHERE qitem_id = 'root'");
  const rename = t.db.prepare("UPDATE kid SET qitem_id = ?, handed_off_from = 'root'");
  const copy = t.db.prepare("INSERT INTO queue_items SELECT * FROM kid");
  for (let i = 0; i < 1001; i++) { rename.run(`kid-${i}`); copy.run(); }
  // aaa and zzz: a dormant child whose non-counting transition opens the resumed episode.
  for (const id of ["aaa", "zzz"]) {
    item.run(`${id}-child`, "2026-09-05T12:02:00.000Z", "2026-09-05T12:02:00.000Z", tags);
    t.db.prepare("UPDATE queue_items SET handed_off_from = ? WHERE qitem_id = ?").run(id, `${id}-child`);
    insert.run(`${id}-child`, "2026-09-05T12:02:00.000Z", "pending", "daemon@kernel");
  }
  for (const id of ["aaa", "root", "zzz"]) for (let i = 0; i < 20; i++) insert.run(id, `2026-09-06T12:00:${String(i).padStart(2, "0")}.000Z`, "pending", "builder@rig");
  t.time("2026-09-06T12:01:00.000Z");
  const resumed = t.projection.list().records.filter((r) => !firstIds.has(r.id));
  const by = (rs: typeof resumed) => Object.fromEntries(rs.map((r) => [r.ceremony!.lineageId, r]));
  const now1 = by(resumed);
  expect(Object.keys(now1).sort()).toEqual(["aaa", "root", "zzz"]);
  // The normal families are named by their full-history opener (the child's transition), with no limit fact.
  for (const id of ["aaa", "zzz"]) {
    expect(now1[id]!.startedAt).toBe("2026-09-05T12:02:00.000Z");
    expect(now1[id]!.ceremony!.missingFacts).not.toContainEqual(expect.stringContaining("exceeds 1000 members"));
  }
  // Only the over-limit family falls back to its window's first transition, and says so.
  expect(now1.root!.startedAt).toBe("2026-09-06T12:00:00.000Z");
  expect(now1.root!.ceremony!.missingFacts).toContainEqual(expect.stringContaining("exceeds 1000 members"));
  const resumedIds = new Set(Object.values(now1).map((r) => r.id));
  const creates: string[] = [];
  creates.push(...(await t.service.evaluate("system:health", true)).actions.filter((a) => a.action === "create").map((a) => a.findingId));
  expect(creates).toHaveLength(1);
  // Retention archives the openers of aaa and zzz; one more counted transition arrives on each family.
  for (const id of ["aaa-child", "zzz-child"]) {
    t.db.prepare(`INSERT INTO queue_transitions_archive (transition_id, qitem_id, ts, state, transition_note, actor_session, closure_reason, closure_target, archived_at)
      SELECT transition_id, qitem_id, ts, state, transition_note, actor_session, closure_reason, closure_target, ? FROM queue_transitions WHERE qitem_id = ?`).run("2026-09-06T12:04:00.000Z", id);
    t.db.prepare("DELETE FROM queue_transitions WHERE qitem_id = ?").run(id);
  }
  for (const id of ["aaa", "root", "zzz"]) insert.run(id, "2026-09-06T12:04:30.000Z", "pending", "builder@rig");
  t.time("2026-09-06T12:05:00.000Z");
  const now2 = by(t.projection.list().records.filter((r) => !firstIds.has(r.id)));
  expect(Object.fromEntries(Object.entries(now2).map(([k, r]) => [k, r.id]))).toEqual(Object.fromEntries(Object.entries(now1).map(([k, r]) => [k, r.id])));
  creates.push(...(await t.service.evaluate("system:health", true)).actions.filter((a) => a.action === "create").map((a) => a.findingId));
  // Every diagnosis presented is for an episode named before the archive: none for a renamed one.
  expect(creates.length).toBeGreaterThanOrEqual(1);
  expect(creates.every((id) => resumedIds.has(id))).toBe(true);
  expect(t.service.list()).toHaveLength(3 + creates.length);
});

it("includes uppercase and mixed-case .md proof artifacts in passive ceremony context while ignoring non-markdown files", async () => {
  const t = await setup();
  const upperProof = join(t.slice, "proof", "QA-OUTCOME.MD");
  const mixedProof = join(t.slice, "proof", "Followup.Md");
  writeFileSync(upperProof, "# Uppercase proof\nVerified end-to-end.");
  writeFileSync(mixedProof, "# Mixed-case proof\nFollow-up check.");
  writeFileSync(join(t.slice, "proof", "capture.PNG"), "png");
  writeFileSync(join(t.slice, "proof", "notes.TXT"), "text");
  writeFileSync(join(t.slice, "proof", "extra.MDX"), "mdx");

  const first = t.projection.list().records[0]!;
  const proofContext = first.ceremony!.context.filter((r) => r.role === "proof artifact to inspect, not accepted-outcome count");
  expect(proofContext.map((r) => ({ path: r.path, state: r.state })).sort((a, b) => a.path.localeCompare(b.path))).toEqual(
    [
      { path: mixedProof, state: "available" },
      { path: t.proof, state: "available" },
      { path: upperProof, state: "available" },
    ].sort((a, b) => a.path.localeCompare(b.path)),
  );
  expect(first.ceremony!.context.some((r) => /\.(?:PNG|TXT|MDX)$/i.test(r.path))).toBe(false);
});
