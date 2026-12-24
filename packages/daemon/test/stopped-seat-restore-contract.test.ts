import { afterEach, describe, expect, it, vi } from "vitest";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { createDefaultRestoreRig } from "../src/domain/crash-cart-conductor.js";
import { restoreExistingRigUnattended } from "../src/domain/existing-rig-restore.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const databases: ReturnType<typeof createFullTestDb>[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

/** Build an isolated restore fixture with saved seat history and mocked terminal effects. */
function fixture(opts: { status?: string; noRow?: boolean; token?: string | null; policy?: string; kind?: string; intentional?: boolean; fresh?: boolean; fullSchema?: boolean } = {}) {
  const db = opts.fullSchema ? cloneAllMigrationsTestDb() : createFullTestDb(); databases.push(db);
  const live = new Set<string>();
  const tmux = {
    hasSession: vi.fn(async (name: string) => live.has(name)),
    probeSession: vi.fn(async (name: string) => ({ state: live.has(name) ? "present" : "absent" })),
    createSession: vi.fn(async (name: string) => { live.add(name); return { ok: true }; }),
    killSession: vi.fn(async (name: string) => { live.delete(name); return { ok: true }; }),
    listSessions: vi.fn(async () => [...live].map(name => ({ name }))),
    listWindows: vi.fn(async () => []),
    listPanes: vi.fn(async () => [{ id: "%fixture", index: 0, cwd: "/tmp", width: 80, height: 24, active: true }]),
    getPanePid: vi.fn(async () => 100),
    getPaneCommand: vi.fn(async () => "claude"),
    capturePaneContent: vi.fn(async () => "Claude Code\n❯"),
    sendText: vi.fn(async () => ({ ok: true })),
    sendKeys: vi.fn(async () => ({ ok: true })),
    setSessionOption: vi.fn(async () => ({ ok: true })),
  } as unknown as TmuxAdapter;
  const setup = createTestApp(db, { tmux, wireRuntimeAdapters: true });
  const { rigRepo, sessionRegistry, snapshotCapture } = setup;
  const rig = rigRepo.createRig("stopped-review");
  db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod", rig.id, "Review");
  const node = rigRepo.addNode(rig.id, "dev.worker", { runtime: "claude-code", podId: "pod", cwd: "/tmp" });
  db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', '[]', '[]', 'claude-code')").run(node.id);
  if (!opts.noRow) {
    if (opts.fresh) {
      const predecessor = sessionRegistry.registerSession(node.id, "dev-worker@stopped-review");
      sessionRegistry.updateStatus(predecessor.id, "exited");
    }
    const row = sessionRegistry.registerSession(node.id, "dev-worker@stopped-review", opts.fresh ? "fresh" : undefined);
    sessionRegistry.updateStatus(row.id, opts.status ?? "exited");
    sessionRegistry.updateStartupStatus(row.id, "ready");
    if (opts.token !== null) sessionRegistry.updateResumeToken(row.id, "claude_id", opts.token ?? "00000000-0000-4000-8000-000000000005", "hook");
    if (opts.policy) db.prepare("UPDATE sessions SET restore_policy = ? WHERE id = ?").run(opts.policy, row.id);
    if (opts.intentional) {
      sessionRegistry.markIntentionallyStopped(row.id);
      setup.eventBus.emit({ type: "session.stopped", rigId: rig.id, nodeId: node.id,
        sessionId: row.id, sessionName: row.sessionName, operator: null, reason: "leave this seat down" });
    }
    if (opts.fresh) {
      const generation = sessionRegistry.currentOccupantTenure(node.id)!.generationUuid;
      db.prepare("INSERT INTO events(rig_id,node_id,type,payload) VALUES (?,?,'seat.fresh_launched',?)")
        .run(rig.id, node.id, JSON.stringify({ nodeId: node.id, sessionId: row.id, newGeneration: generation }));
    }
  }
  const snapshot = snapshotCapture.captureSnapshot(rig.id, (opts.kind ?? "manual") as never);
  const post = (path: string, body: unknown = {}) => setup.app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { ...setup, db, tmux, rig, node, snapshot, post, live };
}

// Backlog finding 5 through the public surfaces: a seat stopped before the snapshot, whose earlier
// occupant left a resume token, stops for a decision on apply, and every forecast says so first
// (launch-plan, POST /api/up plan, rig status, restore-check), while the fresh controls still launch.
// Derived from dev-review's contract probe of 3c0f2cb3.
describe("stopped-seat restore contract", () => {
  it("the no-snapshot retry cannot launch a recreated logical seat", async () => {
    const h = fixture({ token: null, policy: "relaunch_fresh" });
    h.db.prepare("UPDATE nodes SET runtime='terminal' WHERE id=?").run(h.node.id);
    h.db.prepare("DELETE FROM snapshots WHERE rig_id=?").run(h.rig.id);
    const response = await h.post(`/api/rigs/${h.rig.id}/nodes/${h.node.id}/launch`);
    const result = await response.json();
    expect(result).toMatchObject({ ok: false, code: "no_usable_snapshot" });
    expect(result.message).toContain(`rig snapshot ${h.rig.id}`);
    const retry = /then run rig launch (\S+) (\S+) again/.exec(result.message);
    expect(retry).not.toBeNull();
    const [, rigRef, nodeRef] = retry!;
    expect((await h.rigLifecycleService.removeNode(h.rig.id, h.node.id)).ok).toBe(true);
    const replacement = h.rigRepo.addNode(h.rig.id, h.node.logicalId, { runtime: "terminal", podId: "pod", cwd: h.node.cwd });
    h.db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', '[]', '[]', 'terminal')").run(replacement.id);
    const row = h.sessionRegistry.registerSession(replacement.id, "dev-worker@stopped-review");
    h.sessionRegistry.markDetached(row.id);
    h.db.prepare("UPDATE sessions SET restore_policy='relaunch_fresh' WHERE id=?").run(row.id);
    h.eventBus.emit({ type: "topology.roster_recorded", rigId: h.rig.id,
      intendedNodeIds: [replacement.id], source: "materialized_topology" });
    h.db.prepare("DELETE FROM snapshots WHERE rig_id=?").run(h.rig.id);
    const snapshot = h.snapshotCapture.captureSnapshot(h.rig.id, "manual");
    expect(h.snapshotRepo.selectRestoreUsable(h.rig.id, snapshot.id).ok).toBe(true);
    const before = h.db.prepare("SELECT * FROM sessions WHERE node_id=?").all(replacement.id);
    const retried = await h.post(`/api/rigs/${rigRef}/nodes/${nodeRef}/launch`);
    expect(retried.status).toBe(404);
    expect(h.tmux.createSession).not.toHaveBeenCalled();
    expect(h.db.prepare("SELECT * FROM sessions WHERE node_id=?").all(replacement.id)).toEqual(before);
    expect(nodeRef).toBe(h.node.id);
  });

  it.each(["before-selection", "under-lifecycle"] as const)("a node-ID launch refuses a recreated seat %s", async phase => {
    const h = fixture({ token: null, policy: "relaunch_fresh", fullSchema: true });
    h.db.prepare("UPDATE nodes SET runtime='terminal' WHERE id=?").run(h.node.id);
    const guard = new SeatDeliveryGuard(h.db, name => resolveGuardTarget(h.db, name));
    h.tmux.deliveryGuard = guard;
    let replacementId = "";
    let before: unknown;
    const replace = async () => {
      expect((await h.rigLifecycleService.removeNode(h.rig.id, h.node.id)).ok).toBe(true);
      const node = h.rigRepo.addNode(h.rig.id, h.node.logicalId, { runtime: "terminal", podId: "pod", cwd: h.node.cwd });
      replacementId = node.id;
      h.db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', '[]', '[]', 'terminal')").run(node.id);
      const row = h.sessionRegistry.registerSession(node.id, "dev-worker@stopped-review");
      h.sessionRegistry.markDetached(row.id);
      h.db.prepare("UPDATE sessions SET restore_policy='relaunch_fresh' WHERE id=?").run(row.id);
      h.eventBus.emit({ type: "topology.roster_recorded", rigId: h.rig.id,
        intendedNodeIds: [node.id], source: "materialized_topology" });
      h.db.prepare("DELETE FROM snapshots WHERE rig_id=?").run(h.rig.id);
      const snapshot = h.snapshotCapture.captureSnapshot(h.rig.id, "manual");
      expect(h.snapshotRepo.selectRestoreUsable(h.rig.id, snapshot.id).ok).toBe(true);
      before = h.db.prepare("SELECT * FROM sessions WHERE node_id=?").all(node.id);
    };
    const launch = h.restoreOrchestrator.launchSingleNode.bind(h.restoreOrchestrator);
    const lifecycle = guard.lifecycle.bind(guard);
    vi.spyOn(h.restoreOrchestrator, "launchSingleNode").mockImplementationOnce(async (...args) => {
      if (phase === "before-selection") await replace();
      else vi.spyOn(guard, "lifecycle").mockImplementationOnce((ids, next, custody, options) =>
        lifecycle(ids, async () => { await replace(); return next(); }, custody, options));
      return launch(...args);
    });
    const response = await h.post(`/api/rigs/${h.rig.id}/nodes/${h.node.id}/launch`);
    expect(replacementId).not.toBe("");
    const result = await response.json();
    expect({ status: response.status, result }).toMatchObject({ status: 409, result: { ok: false, code: "selection_changed" } });
    expect(h.tmux.createSession).not.toHaveBeenCalled();
    expect(h.tmux.sendText).not.toHaveBeenCalled();
    expect(h.db.prepare("SELECT * FROM sessions WHERE node_id=?").all(replacementId)).toEqual(before);
  });

  it.each([false, true])("decision guidance names a per-seat fresh command when other seats run: %s", async otherSeatRunning => {
    const h = fixture();
    if (otherSeatRunning) {
      const other = h.rigRepo.addNode(h.rig.id, "dev.other", { runtime: "claude-code", podId: "pod", cwd: "/tmp" });
      const session = h.sessionRegistry.registerSession(other.id, "dev-other@stopped-review");
      h.sessionRegistry.updateStatus(session.id, "running");
      h.live.add("dev-other@stopped-review");
    }
    // Subset restore is permitted while sibling seats are already running.
    const result = await h.post(`/api/rigs/${h.rig.id}/nodes/launch-subset`, { seats: ["dev.worker"] });
    expect(result.status).toBe(409);
    const body = await result.json();
    const error = body.launched[0].error as string;
    expect(error).toContain("rig seat launch 'dev.worker@stopped-review' --fresh --reason \"<why>\"");
    expect(error).toContain("The recorded token has not been verified");
    expect(error).not.toContain("restore the original session manually");
    expect(error).not.toContain("Re-run with --fresh");
    expect(h.tmux.createSession).not.toHaveBeenCalled();
    expect(h.tmux.killSession).not.toHaveBeenCalled();
    expect(h.live.has("dev-other@stopped-review")).toBe(otherSeatRunning);
  });

  it("recommended selector stays in its rig when another rig has the same logical seat", async () => {
    const h = fixture();
    const other = h.rigRepo.createRig("another-rig");
    h.rigRepo.addNode(other.id, "dev.worker", { runtime: "claude-code", cwd: "/tmp" });
    const response = await h.post(`/api/rigs/${h.rig.id}/nodes/launch-subset`, { seats: ["dev.worker"] });
    expect(response.status).toBe(409);
    const result = await response.json();
    const selector = /rig seat launch '([^']+)' --fresh/.exec(result.launched[0].error)![1]!;
    // This verb shares the fresh-launch seat resolver without starting a provider.
    const selected = await h.post(`/api/seat/set-model/${encodeURIComponent(selector)}`, {
      model: "claude-fable-5", reason: "check suggested seat reference",
    });
    expect(selected.status).toBe(200);
    expect(await selected.json()).toMatchObject({ ok: true, seat: { rigName: "stopped-review", logicalId: "dev.worker" } });
  });

  it.each(["exited", "detached", "unknown", "superseded"])("manual capture with %s history stops before native effects", async status => {
    const h = fixture({ status });
    expect(h.snapshot.data.activeOccupantsByNode?.[h.node.id]).toEqual({ kind: "absent" });
    const result = await h.restoreOrchestrator.restore(h.snapshot.id);
    expect(result).toMatchObject({ ok: true, result: { nodes: [expect.objectContaining({ status: "awaiting-decision" })] } });
    expect(h.tmux.createSession).not.toHaveBeenCalled();
    expect(h.tmux.sendText).not.toHaveBeenCalled();
  });

  it("stopped seat stays absent in auto-rehydrate capture and asks", async () => {
    const h = fixture({ kind: "auto-rehydrate" });
    expect(h.snapshot.data.activeOccupantsByNode?.[h.node.id]).toEqual({ kind: "absent" });
    expect(await h.restoreOrchestrator.restore(h.snapshot.id)).toMatchObject({ ok: true, result: { nodes: [expect.objectContaining({ status: "awaiting-decision" })] } });
    expect(h.tmux.createSession).not.toHaveBeenCalled();
  });

  it("public preview predicts the same decision as apply", async () => {
    const h = fixture();
    const preview = await h.post(`/api/rigs/${h.rig.id}/launch-plan`);
    const plan = await preview.json();
    const status = await (await h.app.request(`/api/rigs/${h.rig.id}/status`)).json();
    const check = await (await h.app.request("/api/restore-check?rig=stopped-review&no_queue=true&no_hooks=true")).json();
    const upPlan = await (await h.post("/api/up", { sourceRef: "stopped-review", plan: true })).json();
    const applied = await h.post(`/api/rigs/${h.rig.id}/up`);
    const result = await applied.json();
    expect(result).toMatchObject({ nodes: [expect.objectContaining({ status: "awaiting-decision" })] });
    expect(h.tmux.createSession).not.toHaveBeenCalled();
    expect(plan.nodes[0]).toMatchObject({ intendedAction: "awaiting-decision", reason: expect.stringContaining("rig seat launch 'dev.worker@stopped-review' --fresh --reason") });
    expect(upPlan.nodes[0].intendedAction).toBe("awaiting-decision");
    expect(JSON.stringify(status)).toContain('"intendedAction":"awaiting-decision"');
    expect(JSON.stringify(status)).toContain("restore-plan: 1 awaiting-decision");
    expect(check.checks.find((item: { check: string }) => item.check.endsWith(".resume-path")).remediation)
      .toBe("No live session to attach. Preview what restore would do for this seat with: rig up stopped-review --existing --plan");
  });

  it.each(["explicit-fresh", "no-token", "relaunch-policy", "never-occupied", "legacy-zero"])("public apply preserves the fresh control: %s", async mode => {
    const h = fixture(mode === "no-token" ? { token: null } : mode === "relaunch-policy" ? { policy: "relaunch_fresh" } : mode === "never-occupied" || mode === "legacy-zero" ? { noRow: true } : {});
    if (mode === "legacy-zero") {
      const data = structuredClone(h.snapshot.data);
      delete data.activeOccupantsByNode;
      delete data.activeSessionIdByNode;
      h.db.prepare("UPDATE snapshots SET data = ? WHERE id = ?").run(JSON.stringify(data), h.snapshot.id);
    }
    const response = await h.post(`/api/rigs/${h.rig.id}/up`, mode === "explicit-fresh" ? { freshLogicalIds: ["dev.worker"] } : {});
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.nodes).toEqual([expect.objectContaining({ logicalId: "dev.worker", status: "fresh-primed" })]);
    expect(h.tmux.createSession).toHaveBeenCalledTimes(1);
  });

  it("subset plan remains read-only and subset apply exposes the decision", async () => {
    const h = fixture();
    const path = `/api/rigs/${h.rig.id}/nodes/launch-subset`;
    const planned = await h.post(path, { seats: ["dev.worker"], plan: true });
    const plan = await planned.json();
    expect(h.tmux.createSession).not.toHaveBeenCalled();
    const applied = await h.post(path, { seats: ["dev.worker"] });
    const result = await applied.json();
    expect(plan).toMatchObject({ ok: true, planOnly: true, targetNodes: [{ logicalId: "dev.worker", nodeId: h.node.id }] });
    expect(applied.status).toBe(409);
    expect(result).toMatchObject({ ok: false, launched: [expect.objectContaining({ status: "awaiting-decision", error: expect.stringContaining("rig seat launch 'dev.worker@stopped-review' --fresh --reason") })] });
    expect(h.tmux.createSession).not.toHaveBeenCalled();
    expect(h.tmux.sendText).not.toHaveBeenCalled();
  });

  it("crash-cart surfaces the exact decision without a native launch", async () => {
    const h = fixture();
    const restore = createDefaultRestoreRig({
      findLatestRestoreUsable: rigId => h.snapshotRepo.findLatestRestoreUsable(rigId),
      selectRestoreUsable: rigId => h.snapshotRepo.selectRestoreUsable(rigId),
      restore: (snapshotId, opts) => h.restoreOrchestrator.restore(snapshotId, opts),
    });
    const result = await restore(h.rig.id);
    expect(result.attention).toEqual([expect.objectContaining({ seat: "dev.worker", need: expect.stringContaining("rig seat launch 'dev.worker@stopped-review' --fresh --reason") })]);
    expect(h.tmux.createSession).not.toHaveBeenCalled();
  });
});

describe("stopped-seat history and guidance", () => {
  // The seat's newest row carries its current restore policy; a token may come from any row.
  it.each([
    ["older resume token, newer relaunch_fresh row", "relaunch_fresh", "resume_if_possible", "fresh-primed"],
    ["older relaunch_fresh row, newer resume token", "resume_if_possible", "relaunch_fresh", "awaiting-decision"],
  ] as const)("%s", async (_label, newerPolicy, olderPolicy, expected) => {
    const h = fixture({ policy: olderPolicy === "resume_if_possible" ? undefined : olderPolicy });
    const later = h.sessionRegistry.registerSession(h.node.id, "dev-worker@stopped-review");
    h.sessionRegistry.updateStatus(later.id, "exited");
    h.sessionRegistry.updateResumeToken(later.id, "claude_id", "00000000-0000-4000-8000-000000000006", "hook");
    if (newerPolicy !== "resume_if_possible") h.db.prepare("UPDATE sessions SET restore_policy = ? WHERE id = ?").run(newerPolicy, later.id);
    h.snapshotCapture.captureSnapshot(h.rig.id, "manual");
    const plan = await (await h.post(`/api/rigs/${h.rig.id}/launch-plan`)).json();
    const applied = await (await h.post(`/api/rigs/${h.rig.id}/up`)).json();
    expect(plan.nodes[0].intendedAction).toBe(expected);
    expect(applied.nodes[0].status).toBe(expected);
    expect(h.tmux.createSession).toHaveBeenCalledTimes(expected === "fresh-primed" ? 1 : 0);
  });

  it("--fresh overrides the decision in forecast and apply", async () => {
    const h = fixture();
    const body = { freshLogicalIds: ["dev.worker"] };
    const plan = await (await h.post(`/api/rigs/${h.rig.id}/launch-plan`, body)).json();
    const applied = await (await h.post(`/api/rigs/${h.rig.id}/up`, body)).json();
    expect(plan.nodes[0].intendedAction).toBe("fresh-primed");
    expect(applied.nodes[0].status).toBe("fresh-primed");
  });

  it.each(["no-token", "relaunch-policy", "never-occupied", "legacy-zero"])("forecast keeps the fresh control: %s", async (mode) => {
    const h = fixture(mode === "no-token" ? { token: null } : mode === "relaunch-policy" ? { policy: "relaunch_fresh" } : { noRow: true });
    if (mode === "legacy-zero") {
      const data = structuredClone(h.snapshot.data);
      delete data.activeOccupantsByNode;
      delete data.activeSessionIdByNode;
      h.db.prepare("UPDATE snapshots SET data = ? WHERE id = ?").run(JSON.stringify(data), h.snapshot.id);
    }
    const plan = await (await h.post(`/api/rigs/${h.rig.id}/launch-plan`)).json();
    expect(plan.nodes[0].intendedAction).toBe("fresh-primed");
    expect(h.tmux.createSession).not.toHaveBeenCalled();
  });

  it("quotes the rig name in restore-check's preview command", async () => {
    const h = fixture();
    h.db.prepare("UPDATE rigs SET name = 'stopped review' WHERE id = ?").run(h.rig.id);
    const check = await (await h.app.request("/api/restore-check?rig=stopped%20review&no_queue=true&no_hooks=true")).json();
    const hint = check.checks.find((item: { check: string }) => item.check.endsWith(".resume-path")).remediation;
    expect(hint).toContain("rig up 'stopped review' --existing --plan");
  });
});

// Original-generation counterpart of stopped-fresh-up: real SQLite and the actual up route,
// with inert terminal/provider effects. Deliberate stop is recorded BEFORE snapshot capture.
const stopCells = [false, true].flatMap(token =>
  ["resume_if_possible", "relaunch_fresh"].flatMap(policy =>
    [false, true].map(fresh => ({ token, policy, fresh }))));
describe("up --existing keeps proved current stops", () => {
  it.each(stopCells)("token=$token policy=$policy fresh=$fresh", async ({ token, policy, fresh }) => {
    const h = fixture({ intentional: true, token: token ? undefined : null, policy });
    const before = h.db.prepare("SELECT * FROM sessions WHERE node_id=?").all(h.node.id);
    const tenure = h.sessionRegistry.currentOccupantTenure(h.node.id);
    const body = { sourceRef: h.rig.name, ...(fresh ? { freshLogicalIds: [h.node.logicalId] } : {}) };
    const changes = h.db.prepare("SELECT total_changes() AS n").get();
    const preview = await h.post("/api/up", { ...body, plan: true });
    const plan = await preview.json();
    expect(h.db.prepare("SELECT total_changes() AS n").get()).toEqual(changes);
    const applied = await h.post("/api/up", body);
    const result = await applied.json();
    expect(preview.status).toBe(200); expect(applied.status).toBe(200);
    expect(plan.nodes[0].intendedAction).toBe(fresh ? "fresh-primed" : "awaiting-decision");
    if (!fresh) {
      const command = "rig seat launch 'dev.worker@stopped-review' --fresh --reason";
      expect(plan.nodes[0].reason).toContain(command);
      expect(result.nodes).toEqual([expect.objectContaining({ logicalId: "dev.worker", status: "awaiting-decision" })]);
      expect(result.keptDown ?? []).toEqual([]);
      expect(result.rigResult).toBe("partially_restored");
      expect(plan.nodes[0].reason).toContain("deliberately stopped");
      expect(plan.nodes[0].freshRequired).toBe(false);
      expect(h.db.prepare("SELECT * FROM sessions WHERE node_id=?").all(h.node.id)).toEqual(before);
      expect(h.sessionRegistry.currentOccupantTenure(h.node.id)).toEqual(tenure);
      expect(h.sessionRegistry.getBindingForNode(h.node.id)).toBeNull();
      expect(h.tmux.createSession).not.toHaveBeenCalled();
      expect(h.tmux.killSession).not.toHaveBeenCalled();
      expect(h.tmux.sendText).not.toHaveBeenCalled();
    } else {
      expect(result.nodes[0].status).toBe("fresh-primed");
      expect(plan.nodes[0].permission?.summary).toEqual(expect.any(String));
      expect(h.tmux.createSession).toHaveBeenCalledTimes(1);
      expect(h.db.prepare("SELECT status,intentionally_stopped FROM sessions WHERE node_id=? ORDER BY id DESC LIMIT 1").get(h.node.id))
        .toEqual({ status: "running", intentionally_stopped: 0 });
    }
  });

  it.each(["older-stop", "missing-tenure", "handover", "adopt", "detached-snapshot", "different-token", "legacy-relation"])(
    "does not infer a current deliberate stop from %s", async mode => {
      const h = fixture({ intentional: true, token: null, policy: "relaunch_fresh" });
      if (mode === "older-stop") {
        const later = h.sessionRegistry.registerSession(h.node.id, "dev-worker@stopped-review");
        h.sessionRegistry.updateStatus(later.id, "exited");
        h.db.prepare("UPDATE sessions SET restore_policy='relaunch_fresh' WHERE id=?").run(later.id);
        h.snapshotCapture.captureSnapshot(h.rig.id, "manual");
      }
      if (mode === "missing-tenure") h.db.prepare("DELETE FROM occupant_tenures WHERE node_id=?").run(h.node.id);
      if (mode === "handover" || mode === "adopt") h.db.prepare("UPDATE occupant_tenures SET kind=? WHERE node_id=?").run(mode, h.node.id);
      if (mode === "legacy-relation") {
        const data = structuredClone(h.snapshot.data);
        delete data.activeOccupantsByNode;
        delete data.activeSessionIdByNode;
        h.db.prepare("UPDATE snapshots SET data=? WHERE id=?").run(JSON.stringify(data), h.snapshot.id);
      }
      if (mode === "detached-snapshot" || mode === "different-token") {
        const data = structuredClone(h.snapshot.data);
        if (mode === "detached-snapshot") data.sessions[0]!.status = "detached";
        else data.sessions[0]!.resumeToken = "different-native-id";
        h.db.prepare("UPDATE snapshots SET data=? WHERE id=?").run(JSON.stringify(data), h.snapshot.id);
      }
      const body = { sourceRef: h.rig.name };
      const plan = await (await h.post("/api/up", { ...body, plan: true })).json();
      const result = await (await h.post("/api/up", body)).json();
      expect(plan.nodes[0].intendedAction).toBe("fresh-primed");
      expect(result.nodes[0].status).toBe("fresh-primed");
      expect(h.tmux.createSession).toHaveBeenCalledTimes(1);
    });

  it("direct snapshot restore keeps its existing initial-seat policy", async () => {
    const h = fixture({ intentional: true, token: null, policy: "relaunch_fresh" });
    expect(await h.restoreOrchestrator.restore(h.snapshot.id)).toMatchObject({
      // No runtime adapters were supplied to this direct call: it still attempts
      // launch, then reports its existing missing-adapter attention result.
      ok: true, result: { nodes: [expect.objectContaining({ status: "attention_required", error: expect.stringContaining("no claude-code runtime adapter") })] },
    });
    expect(h.tmux.createSession).toHaveBeenCalledTimes(1);
  });

  it.each(["cli", "explorer"])("%s up leaves the proved stop while another seat comes back", async entry => {
    const h = fixture({ intentional: true, token: null, policy: "relaunch_fresh" });
    const before = h.db.prepare("SELECT * FROM sessions WHERE node_id=?").all(h.node.id);
    const other = h.rigRepo.addNode(h.rig.id, "dev.other", { runtime: "claude-code", podId: "pod", cwd: "/tmp" });
    h.db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', '[]', '[]', 'claude-code')").run(other.id);
    const snapshot = h.snapshotCapture.captureSnapshot(h.rig.id, "manual");
    const path = entry === "cli" ? "/api/up" : `/api/rigs/${h.rig.id}/up`;
    const body = { sourceRef: h.rig.name };
    const changes = h.db.prepare("SELECT total_changes() AS n").get();
    const plan = await (await h.post(path, { ...body, plan: true })).json();
    expect(h.db.prepare("SELECT total_changes() AS n").get()).toEqual(changes);
    const result = await (await h.post(path, body)).json();
    expect(result.snapshotId).toBe(snapshot.id);
    expect(result.rigResult).toBe("partially_restored");
    expect(plan.nodes.find((n: { logicalId: string }) => n.logicalId === "dev.worker").intendedAction).toBe("kept-down");
    expect(result.nodes.some((n: { logicalId: string }) => n.logicalId === "dev.worker")).toBe(false);
    expect(result.keptDown).toEqual([expect.objectContaining({ logicalId: "dev.worker", restoreCommand: expect.any(String) })]);
    expect(result.nodes.find((n: { logicalId: string }) => n.logicalId === "dev.other").status).toBe("fresh-primed");
    expect(h.tmux.createSession).toHaveBeenCalledTimes(1);
    expect(h.db.prepare("SELECT * FROM sessions WHERE node_id=?").all(h.node.id)).toEqual(before);
  });

  it("whole-rig recovery keeps a fresh-generation no-token/relaunch seat's decision", async () => {
    const h = fixture({ intentional: true, fresh: true, token: null, policy: "relaunch_fresh" });
    const plan = await (await h.post("/api/up", { sourceRef: h.rig.name, plan: true })).json();
    const result = await (await h.post("/api/up", { sourceRef: h.rig.name })).json();
    expect(plan.nodes[0].intendedAction).toBe("awaiting-decision");
    expect(result.nodes).toEqual([expect.objectContaining({ logicalId: "dev.worker", status: "awaiting-decision" })]);
    expect(result.keptDown ?? []).toEqual([]);
    expect(h.tmux.createSession).not.toHaveBeenCalled();
  });


  it("unattended startup keeps its existing initial-seat policy", async () => {
    const h = fixture({ intentional: true, token: null, policy: "relaunch_fresh" });
    expect(await restoreExistingRigUnattended(h, h.rig.id, () => true)).toEqual({ errors: [] });
    expect(h.tmux.createSession).toHaveBeenCalledTimes(1);
  });


  it("whole-rig recovery keeps the newest stopped initial row's decision", async () => {
    const h = fixture({ intentional: true, token: null, policy: "relaunch_fresh" });
    const latest = h.sessionRegistry.registerSession(h.node.id, "dev-worker@stopped-review");
    h.db.prepare("UPDATE sessions SET restore_policy='relaunch_fresh' WHERE id=?").run(latest.id);
    h.sessionRegistry.markIntentionallyStopped(latest.id);
    h.snapshotCapture.captureSnapshot(h.rig.id, "manual");
    const body = { sourceRef: h.rig.name };
    const plan = await (await h.post("/api/up", { ...body, plan: true })).json();
    const result = await (await h.post("/api/up", body)).json();
    expect(plan.nodes[0].reason).toContain("deliberately stopped");
    expect(plan.nodes[0].intendedAction).toBe("awaiting-decision");
    expect(result.nodes).toEqual([expect.objectContaining({ logicalId: "dev.worker", status: "awaiting-decision" })]);
    expect(result.keptDown ?? []).toEqual([]);
    expect(h.tmux.createSession).not.toHaveBeenCalled();
  });

  it.each([false, true].flatMap(token => ["resume_if_possible", "relaunch_fresh"].map(policy => ({ token, policy }))))(
    "whole-rig recovery keeps a restored-then-stopped seat's decision: token=$token policy=$policy", async ({ token, policy }) => {
      const h = fixture({ token: null, policy: "relaunch_fresh" });
      const first = await (await h.post("/api/up", { sourceRef: h.rig.name })).json();
      expect(first.nodes[0].status).toBe("fresh-primed");
      const current = h.sessionRegistry.getSessionsForRig(h.rig.id).sort((a, b) => b.id.localeCompare(a.id))[0]!;
      expect(h.sessionRegistry.currentOccupantTenure(h.node.id)).toMatchObject({ kind: "initial", generationOrdinal: 2 });
      h.db.prepare("UPDATE sessions SET restore_policy=? WHERE id=?").run(policy, current.id);
      if (token) h.sessionRegistry.updateResumeToken(current.id, "claude_id", "00000000-0000-4000-8000-000000000009", "hook");
      const stopped = await h.post(`/api/seat/stop/${encodeURIComponent(current.sessionName)}`, { reason: "leave this restored occupant stopped" });
      expect(stopped.status).toBe(200);
      const snapshot = h.snapshotCapture.captureSnapshot(h.rig.id, "manual");
      const before = h.db.prepare("SELECT * FROM sessions WHERE node_id=? ORDER BY id").all(h.node.id);
      vi.mocked(h.tmux.createSession).mockClear(); vi.mocked(h.tmux.sendText).mockClear();
      const changes = h.db.prepare("SELECT total_changes() AS n").get();
      const body = { sourceRef: h.rig.name };
      const plan = await (await h.post("/api/up", { ...body, plan: true })).json();
      expect(h.db.prepare("SELECT total_changes() AS n").get()).toEqual(changes);
      const result = await (await h.post("/api/up", body)).json();
      expect(result.snapshotId).toBe(snapshot.id);
      expect(plan.nodes[0].reason).toContain("deliberately stopped");
      expect(plan.nodes[0].intendedAction).toBe("awaiting-decision");
      expect(result.nodes).toEqual([expect.objectContaining({ logicalId: "dev.worker", status: "awaiting-decision" })]);
      expect(result.keptDown ?? []).toEqual([]);
      expect(h.db.prepare("SELECT * FROM sessions WHERE node_id=? ORDER BY id").all(h.node.id)).toEqual(before);
      expect(h.tmux.createSession).not.toHaveBeenCalled();
      expect(h.tmux.sendText).not.toHaveBeenCalled();
    });

  it.each(["cli", "explorer"])("%s no-snapshot preview proves the same stop as auto-rehydrate apply", async entry => {
    const h = fixture({ intentional: true, token: null, policy: "relaunch_fresh" });
    const other = h.rigRepo.addNode(h.rig.id, "dev.other", { runtime: "claude-code", podId: "pod", cwd: "/tmp" });
    h.db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', '[]', '[]', 'claude-code')").run(other.id);
    const sibling = h.sessionRegistry.registerSession(other.id, "dev-other@stopped-review");
    h.sessionRegistry.markDetached(sibling.id);
    h.db.prepare("UPDATE sessions SET restore_policy='relaunch_fresh' WHERE id=?").run(sibling.id);
    h.db.prepare("DELETE FROM snapshots WHERE rig_id=?").run(h.rig.id);
    const before = h.db.prepare("SELECT * FROM sessions WHERE node_id=?").all(h.node.id);
    const changes = h.db.prepare("SELECT total_changes() AS n").get();
    const path = entry === "cli" ? "/api/up" : `/api/rigs/${h.rig.id}/up`;
    const body = { sourceRef: h.rig.name };
    const response = await h.post(path, { ...body, plan: true });
    expect(response.status).toBe(200);
    const plan = await response.json();
    expect(plan).toMatchObject({ snapshot: null, wouldCaptureCurrentState: true, mutated: false });
    expect(h.db.prepare("SELECT total_changes() AS n").get()).toEqual(changes);
    expect(h.db.prepare("SELECT count(*) AS n FROM snapshots WHERE rig_id=?").get(h.rig.id)).toEqual({ n: 0 });
    const applied = await h.post(path, body); expect(applied.status).toBe(200);
    const result = await applied.json();
    const pausedPlan = plan.nodes.find((n: { logicalId: string }) => n.logicalId === "dev.worker");
    const pausedResult = result.nodes.find((n: { logicalId: string }) => n.logicalId === "dev.worker");
    expect(pausedPlan).toMatchObject({ intendedAction: "kept-down", reason: expect.stringContaining("deliberately stopped") });
    expect(pausedPlan.restoreCommand).toBe(`rig launch ${h.rig.id} ${h.node.id}`);
    expect(pausedPlan.reason).toContain(pausedPlan.restoreCommand);
    expect(pausedPlan.reason).toContain("inspect the current seat");
    expect(pausedPlan.reason).not.toContain("rig seat launch 'dev.worker@stopped-review'");
    expect(pausedResult).toBeUndefined();
    expect(result.keptDown).toEqual([expect.objectContaining({ logicalId: "dev.worker", restoreCommand: pausedPlan.restoreCommand })]);
    expect(result.snapshotKind).toBe("auto-rehydrate");
    expect(result.rigResult).toBe("partially_restored");
    expect(result.nodes.find((n: { logicalId: string }) => n.logicalId === "dev.other").status).toBe("fresh-primed");
    expect(h.db.prepare("SELECT * FROM sessions WHERE node_id=?").all(h.node.id)).toEqual(before);
    expect(h.tmux.createSession).toHaveBeenCalledTimes(1);
  });

  it.each(["cli", "explorer"])("%s no-snapshot preview uses the auto-rehydrate topology roster for whole-rig fallback", async entry => {
    const h = fixture({ intentional: true, token: null, policy: "relaunch_fresh" });
    h.db.prepare("UPDATE nodes SET runtime='terminal' WHERE id=?").run(h.node.id);
    h.db.prepare("UPDATE node_startup_context SET runtime='terminal' WHERE node_id=?").run(h.node.id);
    const extra = h.rigRepo.addNode(h.rig.id, "dev.extra", { runtime: "claude-code", podId: "pod", cwd: "/tmp" });
    h.db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', '[]', '[]', 'claude-code')").run(extra.id);
    const extraSession = h.sessionRegistry.registerSession(extra.id, "dev-extra@stopped-review");
    h.sessionRegistry.markDetached(extraSession.id);
    h.db.prepare("UPDATE sessions SET restore_policy='relaunch_fresh' WHERE id=?").run(extraSession.id);
    h.db.prepare("DELETE FROM snapshots WHERE rig_id=?").run(h.rig.id);
    // Recorded materialized roster contains only the deliberately stopped terminal seat; dev.extra is outside it.
    h.db.prepare("INSERT INTO events (rig_id, type, payload) VALUES (?, 'topology.roster_recorded', ?)")
      .run(h.rig.id, JSON.stringify({ type: "topology.roster_recorded", rigId: h.rig.id, intendedNodeIds: [h.node.id], source: "materialized_topology" }));
    const changes = h.db.prepare("SELECT total_changes() AS n").get();
    const path = entry === "cli" ? "/api/up" : `/api/rigs/${h.rig.id}/up`;
    const body = { sourceRef: h.rig.name };
    const planRes = await h.post(path, { ...body, plan: true });
    expect(planRes.status).toBe(200);
    const plan = await planRes.json();
    expect(h.db.prepare("SELECT total_changes() AS n").get()).toEqual(changes);
    const terminalPlan = plan.nodes.find((n: { logicalId: string }) => n.logicalId === "dev.worker");
    // Because dev.extra is outside the auto-rehydrate roster, every remaining candidate (dev.worker) was
    // individually stopped, so whole-rig fallback clears its hold in BOTH preview and apply.
    expect(terminalPlan.intendedAction).toBe("fresh-primed");
    expect(terminalPlan.intendedAction).not.toBe("kept-down");
    const applyRes = await h.post(path, body);
    expect(applyRes.status).toBe(200);
    const result = await applyRes.json();
    expect(result.keptDown ?? []).toEqual([]);
    expect(result.nodes).toEqual([expect.objectContaining({ logicalId: "dev.worker", status: "fresh-primed" })]);
    expect(h.tmux.createSession).toHaveBeenCalledTimes(1);
    if (entry === "cli") {
      expect(result.excludedNodes).toEqual([expect.objectContaining({ logicalId: "dev.extra", reason: "current_seat_not_in_intended_roster" })]);
    }
  });

});
