import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { noticeRosterReady, rosterReadyNoticeId } from "../src/domain/roster-ready-notice.js";
import { PodRepository } from "../src/domain/pod-repository.js";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { previewSeatRenamePaths } from "../src/domain/seat-rename-paths.js";

describe("Rig lifecycle routes", () => {
  let db: Database.Database;
  let setup: ReturnType<typeof createTestApp>;

  beforeEach(() => {
    db = createFullTestDb();
    setup = createTestApp(db);
  });

  afterEach(() => {
    db.close();
  });

  it("whole-rig DELETE keeps completed move acknowledgements when a later member conflicts", async () => {
    migrate(db, ALL_MIGRATIONS);
    const root = mkdtempSync(join(tmpdir(), "delete-rename-"));
    try {
      const rig = setup.rigRepo.createRig("delete-rename");
      const nodes = ["first", "second"].map(member => {
        const node = setup.rigRepo.addNode(rig.id, `build.${member}`, { runtime: "codex" });
        const session = setup.sessionRegistry.registerSession(node.id, `build-${member}@delete-rename`);
        setup.sessionRegistry.markIntentionallyStopped(session.id);
        const from = join(root, `old-${member}`), to = join(root, `build-${member}`);
        mkdirSync(from); writeFileSync(join(from, "RECAP.md"), member);
        const moves = previewSeatRenamePaths([{ from, to, kind: "directory", root }]);
        db.prepare(`INSERT INTO seat_renames (rename_id,node_id,from_logical_id,to_logical_id,from_session,to_session,request_json,result_json,path_moves_pending)
          VALUES (?, ?, ?, ?, ?, ?, ?, '{}', 1)`).run(member, node.id, `old.${member}`, node.logicalId,
          `old-${member}@delete-rename`, session.sessionName, JSON.stringify({ plan: { moves } }));
        return { node, from, to };
      });
      mkdirSync(nodes[1]!.to); writeFileSync(join(nodes[1]!.to, "RECAP.md"), "conflict");
      const guard = new SeatDeliveryGuard(db, name => resolveGuardTarget(db, name));
      setup.tmuxAdapter.deliveryGuard = guard;
      setup.rigRepo.recoverSeatRename = id => setup.nodeLauncher.finishPendingSeatRename(id);
      const response = await setup.app.request(`/api/rigs/${rig.id}`, { method: "DELETE" });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ ok: false, code: "seat_path_move_pending", error: expect.stringContaining("--rename-id") });
      expect(setup.rigRepo.getRig(rig.id)?.nodes).toHaveLength(2);
      expect(db.prepare("SELECT rename_id,path_moves_pending FROM seat_renames ORDER BY seq").all()).toEqual([
        { rename_id: "first", path_moves_pending: 0 }, { rename_id: "second", path_moves_pending: 1 }]);
      expect(existsSync(nodes[0]!.from)).toBe(false);
      expect(existsSync(nodes[0]!.to)).toBe(true);
      expect(existsSync(nodes[1]!.from)).toBe(true);
      expect(db.prepare("SELECT 1 FROM events WHERE type='rig.deleted' AND rig_id=?").get(rig.id)).toBeUndefined();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it.each(["nodes/dev.worker", "pods/dev", "release"])("%s returns a conflict and preserves the seat when rename recovery is unavailable", async target => {
    migrate(db, ALL_MIGRATIONS);
    const rig = setup.rigRepo.createRig("pending-removal");
    const pod = new PodRepository(db).createPod(rig.id, "dev", "Development");
    const node = setup.rigRepo.addNode(rig.id, "dev.worker", { podId: pod.id, runtime: "codex" });
    db.prepare(`INSERT INTO seat_renames (rename_id,node_id,from_logical_id,to_logical_id,from_session,to_session,request_json,result_json,path_moves_pending)
      VALUES ('pending',?,'old.worker','dev.worker','old-worker@pending-removal','dev-worker@pending-removal','{}','{}',1)`).run(node.id);
    const response = await setup.app.request(`/api/rigs/${rig.id}/${target}`, target === "release"
      ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ delete: true }) }
      : { method: "DELETE" });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, code: "seat_path_move_pending", error: expect.stringContaining("--rename-id") });
    expect(setup.rigRepo.getRig(rig.id)?.nodes.map(node => node.id)).toContain(node.id);
  });

  it.each(["nodes/infra.server", "pods/infra"])("%s removal ignores its roster notice but still protects ordinary work", async target => {
    migrate(db, ALL_MIGRATIONS);
    const rig = setup.rigRepo.createRig("notice-removal");
    const expanded = await setup.rigExpansionService.expand({ rigId: rig.id, pod: { id: "infra", label: "infra",
      members: [{ id: "server", runtime: "terminal", agentRef: "builtin:terminal", profile: "none", cwd: "/tmp" }], edges: [] } });
    if (!expanded.ok) throw new Error(JSON.stringify(expanded));
    const session = expanded.nodes[0]!.sessionName;
    const queue = new QueueRepository(db, setup.eventBus);
    expect(await noticeRosterReady(queue, rig.id, [session])).toEqual([]);
    const work = await queue.create({ sourceSession: "other@notice-removal", destinationSession: session, body: "real work", nudge: false });
    const blocked = await setup.app.request(`/api/rigs/${rig.id}/${target}`, { method: "DELETE" });
    expect(blocked.status).toBe(409);
    expect((await blocked.json()).activeQitemIds).toEqual([work.qitemId]);
    db.prepare("UPDATE queue_items SET state = 'done' WHERE qitem_id = ?").run(work.qitemId);
    const removed = await setup.app.request(`/api/rigs/${rig.id}/${target}`, { method: "DELETE" });
    expect(removed.status).toBe(200);
    expect(queue.getById(rosterReadyNoticeId(rig.id, session))).toMatchObject({ state: "done", resolution: "seat removed" });
  });

  it.each(["nodes/infra.server", "pods/infra"])("%s removal closes notices from an archived generation of the same seat", async target => {
    migrate(db, ALL_MIGRATIONS);
    const prior = setup.rigRepo.createRig("notice-replacement");
    setup.rigRepo.archiveRig(prior.id);
    const rig = setup.rigRepo.createRig("notice-replacement");
    const expanded = await setup.rigExpansionService.expand({ rigId: rig.id, pod: { id: "infra", label: "infra",
      members: [{ id: "server", runtime: "terminal", agentRef: "builtin:terminal", profile: "none", cwd: "/tmp" }], edges: [] } });
    if (!expanded.ok) throw new Error(JSON.stringify(expanded));
    const session = expanded.nodes[0]!.sessionName;
    const queue = new QueueRepository(db, setup.eventBus);
    await noticeRosterReady(queue, prior.id, [session]);
    await noticeRosterReady(queue, rig.id, [session]);
    const other = await queue.create({ sourceSession: "other@notice-replacement", destinationSession: session,
      qitemId: rosterReadyNoticeId("ordinary-work", session), body: "ordinary work with a notice-shaped id", nudge: false });
    const blocked = await setup.app.request(`/api/rigs/${rig.id}/${target}`, { method: "DELETE" });
    expect(blocked.status).toBe(409);
    expect((await blocked.json()).activeQitemIds).toEqual([other.qitemId]);
    expect(queue.getById(rosterReadyNoticeId(prior.id, session))?.state).toBe("pending");
    db.prepare("UPDATE queue_items SET state = 'done' WHERE qitem_id = ?").run(other.qitemId);
    const events: number[] = [];
    setup.eventBus.subscribe(event => { events.push(event.seq); });
    const removed = await setup.app.request(`/api/rigs/${rig.id}/${target}`, { method: "DELETE" });
    expect(removed.status).toBe(200);
    expect(events).toEqual([...events].sort((a, b) => a - b));
    for (const id of [prior.id, rig.id]) {
      expect(queue.getById(rosterReadyNoticeId(id, session))).toMatchObject({ state: "done", resolution: "seat removed" });
    }
  });

  it("removal closes only the archived seat notice when a live replacement owns its name", async () => {
    migrate(db, ALL_MIGRATIONS);
    const prior = setup.rigRepo.createRig("notice-live-owner");
    const expand = (rigId: string) => setup.rigExpansionService.expand({ rigId, pod: { id: "infra", label: "infra",
      members: [{ id: "server", runtime: "terminal", agentRef: "builtin:terminal", profile: "none", cwd: "/tmp" }], edges: [] } });
    const oldSeat = await expand(prior.id);
    if (!oldSeat.ok) throw new Error(JSON.stringify(oldSeat));
    setup.rigRepo.archiveRig(prior.id);
    const current = setup.rigRepo.createRig("notice-live-owner");
    const replacement = await expand(current.id);
    if (!replacement.ok) throw new Error(JSON.stringify(replacement));
    const session = replacement.nodes[0]!.sessionName;
    expect(oldSeat.nodes[0]!.sessionName).toBe(session);
    const queue = new QueueRepository(db, setup.eventBus);
    await noticeRosterReady(queue, prior.id, [session]);
    await noticeRosterReady(queue, current.id, [session]);
    const work = await queue.create({ sourceSession: "other@notice-live-owner", destinationSession: session, body: "live work", nudge: false });
    vi.mocked(setup.tmuxAdapter.killSession).mockClear();
    const response = await setup.app.request(`/api/rigs/${prior.id}/nodes/infra.server`, { method: "DELETE" });
    expect(response.status).toBe(200);
    expect(queue.getById(rosterReadyNoticeId(prior.id, session))).toMatchObject({ state: "done", resolution: "seat removed" });
    expect(queue.getById(rosterReadyNoticeId(current.id, session))?.state).toBe("pending");
    expect(queue.getById(work.qitemId)).toMatchObject({ state: "pending", destinationSession: session });
    expect(setup.rigRepo.getRig(current.id)?.nodes).toHaveLength(1);
    expect(setup.tmuxAdapter.killSession).not.toHaveBeenCalled();
  });

  it("rolls back roster notice closure when seat removal cannot commit", async () => {
    migrate(db, ALL_MIGRATIONS);
    const rig = setup.rigRepo.createRig("notice-rollback");
    const expanded = await setup.rigExpansionService.expand({ rigId: rig.id, pod: { id: "infra", label: "infra",
      members: [{ id: "server", runtime: "terminal", agentRef: "builtin:terminal", profile: "none", cwd: "/tmp" }], edges: [] } });
    if (!expanded.ok) throw new Error(JSON.stringify(expanded));
    const session = expanded.nodes[0]!.sessionName;
    const queue = new QueueRepository(db, setup.eventBus);
    await noticeRosterReady(queue, rig.id, [session]);
    vi.spyOn(setup.rigRepo, "deleteNode").mockImplementationOnce(() => { throw new Error("test removal rollback"); });
    const response = await setup.app.request(`/api/rigs/${rig.id}/nodes/infra.server`, { method: "DELETE" });
    expect(response.status).toBe(500);
    expect(queue.getById(rosterReadyNoticeId(rig.id, session))?.state).toBe("pending");
    expect(setup.rigRepo.getRig(rig.id)?.nodes).toHaveLength(1);
  });

  it.each([
    ["nodes/infra.server", false], ["nodes/infra.server", true],
    ["pods/infra", false], ["pods/infra", true],
  ] as const)("preserves work arriving during %s removal (fallback=%s)", async (target, fallback) => {
    migrate(db, ALL_MIGRATIONS);
    const rig = setup.rigRepo.createRig("removal-arrival");
    const expand = (id: string, member: string) => setup.rigExpansionService.expand({ rigId: rig.id,
      pod: { id, label: id, members: [{ id: member, runtime: "terminal", agentRef: "builtin:terminal", profile: "none", cwd: "/tmp" }], edges: [] } });
    const worker = await expand("infra", "server");
    const receiver = await expand("safe", "fallback");
    expect(worker.ok && receiver.ok).toBe(true);
    if (!worker.ok || !receiver.ok) return;
    const session = worker.nodes[0]!.sessionName;
    const fallbackSession = receiver.nodes[0]!.sessionName;
    const queue = new QueueRepository(db, setup.eventBus);
    Object.assign(setup.tmuxAdapter, { deliveryGuard: new SeatDeliveryGuard(db, name => resolveGuardTarget(db, name)) });
    vi.mocked(setup.tmuxAdapter.hasSession).mockResolvedValue(true);
    const stopped: string[] = [];
    setup.eventBus.subscribe(event => { if (event.type === "session.detached") stopped.push(event.sessionName); });
    let arrived = "";
    vi.mocked(setup.tmuxAdapter.killSession).mockImplementationOnce(async () => {
      arrived = (await queue.create({ sourceSession: "source@removal-arrival", destinationSession: session,
        body: "accepted while tmux was stopping", nudge: false })).qitemId;
      return { ok: true };
    });

    const response = await setup.app.request(`/api/rigs/${rig.id}/${target}${fallback ? `?fallback=${encodeURIComponent(fallbackSession)}` : ""}`, { method: "DELETE" });
    const result = await response.json();
    const nodes = setup.rigRepo.getRig(rig.id)!.nodes.map(node => node.logicalId);
    if (fallback) {
      expect(response.status).toBe(200);
      expect(result.reroutedQitemIds).toContain(arrived);
      expect(queue.getById(arrived)?.destinationSession).toBe(fallbackSession);
      expect(nodes).not.toContain("infra.server");
    } else {
      expect(response.status).toBe(409);
      expect(result.code).toBe("active_qitems");
      expect(result.activeQitemIds).toContain(arrived);
      expect(result.sessionsKilled).toBe(1);
      expect(nodes).toContain("infra.server");
      expect(queue.getById(arrived)?.destinationSession).toBe(session);
      expect(result.error).toContain(`session '${session}' was stopped and stays stopped`);
      if (target.startsWith("nodes/")) expect(result).toMatchObject({ retained: true, sessionStopped: true });
      else expect(result.nodes).toMatchObject([{ logicalId: "infra.server", status: "failed", code: "active_qitems",
        retained: true, sessionStopped: true, sessionsKilled: 1, activeQitemIds: [arrived] }]);
      expect(db.prepare("SELECT status, intentionally_stopped FROM sessions WHERE session_name = ?").get(session))
        .toEqual({ status: "exited", intentionally_stopped: 1 });
      expect(stopped).toEqual([session]);
    }
    expect(queue.getById(arrived)?.state).toBe("pending");
  });

  it("reports partial pod removal honestly when work arrives while a later member stops", async () => {
    migrate(db, ALL_MIGRATIONS);
    const rig = setup.rigRepo.createRig("partial-arrival");
    const expanded = await setup.rigExpansionService.expand({ rigId: rig.id,
      pod: { id: "infra", label: "Infrastructure", members: ["a", "b"].map(id => ({
        id, runtime: "terminal", agentRef: "builtin:terminal", profile: "none", cwd: "/tmp",
      })), edges: [] } });
    expect(expanded.ok).toBe(true);
    if (!expanded.ok) return;
    const second = expanded.nodes.find(node => node.logicalId === "infra.b")!;
    const queue = new QueueRepository(db, setup.eventBus);
    Object.assign(setup.tmuxAdapter, { deliveryGuard: new SeatDeliveryGuard(db, name => resolveGuardTarget(db, name)) });
    let arrived = "";
    vi.mocked(setup.tmuxAdapter.killSession).mockImplementation(async session => {
      if (session === second.sessionName) arrived = (await queue.create({ sourceSession: "source@partial-arrival",
        destinationSession: session, body: "late work", nudge: false })).qitemId;
      return { ok: true };
    });

    const response = await setup.app.request(`/api/rigs/${rig.id}/pods/infra`, { method: "DELETE" });
    expect(response.status).toBe(207);
    const result = await response.json();
    expect(result).toMatchObject({ status: "partial", sessionsKilled: 2, removedLogicalIds: ["infra.a"],
      nodes: [{ logicalId: "infra.a", status: "removed", sessionsKilled: 1 },
        { logicalId: "infra.b", status: "failed", sessionsKilled: 1, code: "active_qitems", retained: true, sessionStopped: true }] });
    expect(result.nodes[1].error).toContain(arrived);
    expect(setup.rigRepo.getRig(rig.id)!.nodes.map(node => node.logicalId)).toEqual(["infra.b"]);
    expect(queue.getById(arrived)?.destinationSession).toBe(second.sessionName);
  });

  it("completes a pod shrink whose unused fallback stops running after the pod-level check", async () => {
    migrate(db, ALL_MIGRATIONS);
    const rig = setup.rigRepo.createRig("unused-fallback");
    const expand = (id: string, members: string[]) => setup.rigExpansionService.expand({ rigId: rig.id,
      pod: { id, label: id, members: members.map(member => ({ id: member, runtime: "terminal", agentRef: "builtin:terminal",
        profile: "none", cwd: "/tmp" })), edges: [] } });
    const worker = await expand("infra", ["a", "b"]);
    const receiver = await expand("safe", ["fallback"]);
    expect(worker.ok && receiver.ok).toBe(true);
    if (!worker.ok || !receiver.ok) return;
    const fallbackSession = receiver.nodes[0]!.sessionName;
    Object.assign(setup.tmuxAdapter, { deliveryGuard: new SeatDeliveryGuard(db, name => resolveGuardTarget(db, name)) });
    vi.mocked(setup.tmuxAdapter.hasSession).mockResolvedValueOnce(true).mockResolvedValue(false);
    vi.mocked(setup.tmuxAdapter.killSession).mockResolvedValue({ ok: true });

    const response = await setup.app.request(`/api/rigs/${rig.id}/pods/infra?fallback=${encodeURIComponent(fallbackSession)}`, { method: "DELETE" });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: "ok", sessionsKilled: 2, removedLogicalIds: ["infra.a", "infra.b"], reroutedQitemIds: [] });
    expect(setup.tmuxAdapter.hasSession).toHaveBeenCalledTimes(1);
    expect(setup.rigRepo.getRig(rig.id)!.nodes.map(node => node.logicalId)).toEqual(["safe.fallback"]);
  });

  it.each(["nodes/infra.server", "pods/infra"])("reports the real code and effects when the fallback is lost before late work in %s removal", async (target) => {
    migrate(db, ALL_MIGRATIONS);
    const rig = setup.rigRepo.createRig("lost-fallback");
    const expand = (id: string, member: string) => setup.rigExpansionService.expand({ rigId: rig.id,
      pod: { id, label: id, members: [{ id: member, runtime: "terminal", agentRef: "builtin:terminal", profile: "none", cwd: "/tmp" }], edges: [] } });
    const worker = await expand("infra", "server");
    const receiver = await expand("safe", "fallback");
    expect(worker.ok && receiver.ok).toBe(true);
    if (!worker.ok || !receiver.ok) return;
    const session = worker.nodes[0]!.sessionName;
    const fallbackSession = receiver.nodes[0]!.sessionName;
    const queue = new QueueRepository(db, setup.eventBus);
    Object.assign(setup.tmuxAdapter, { deliveryGuard: new SeatDeliveryGuard(db, name => resolveGuardTarget(db, name)) });
    const early = (await queue.create({ sourceSession: "source@lost-fallback", destinationSession: session,
      body: "queued before removal", nudge: false })).qitemId;
    let fallbackRunning = true;
    vi.mocked(setup.tmuxAdapter.hasSession).mockImplementation(async () => fallbackRunning);
    let late = "";
    vi.mocked(setup.tmuxAdapter.killSession).mockImplementationOnce(async () => {
      late = (await queue.create({ sourceSession: "source@lost-fallback", destinationSession: session,
        body: "accepted while tmux was stopping", nudge: false })).qitemId;
      fallbackRunning = false;
      return { ok: true };
    });

    const response = await setup.app.request(`/api/rigs/${rig.id}/${target}?fallback=${encodeURIComponent(fallbackSession)}`, { method: "DELETE" });
    expect(response.status).toBe(409);
    const result = await response.json();
    expect(result).toMatchObject({ code: "fallback_not_running", sessionsKilled: 1, fallbackDestination: fallbackSession,
      reroutedQitemIds: [early], activeQitemIds: [late] });
    if (target.startsWith("nodes/")) expect(result).toMatchObject({ retained: true, sessionStopped: true });
    else expect(result.nodes).toMatchObject([{ logicalId: "infra.server", status: "failed", code: "fallback_not_running",
      retained: true, sessionStopped: true, sessionsKilled: 1, activeQitemIds: [late] }]);
    expect(result.error).not.toContain("No queue or topology changes were made");
    expect(result.error).toContain(early);
    expect(result.error).toContain(late);
    expect(result.error).toContain("stays stopped");
    expect(queue.getById(early)?.destinationSession).toBe(fallbackSession);
    expect(queue.getById(late)).toMatchObject({ destinationSession: session, state: "pending" });
    expect(setup.rigRepo.getRig(rig.id)!.nodes.map(node => node.logicalId)).toContain("infra.server");
    expect(db.prepare("SELECT status, intentionally_stopped FROM sessions WHERE session_name = ?").get(session))
      .toEqual({ status: "exited", intentionally_stopped: 1 });
  });

  it("POST /api/sessions/:sessionRef/unclaim releases a claimed session and reactivates discovery", async () => {
    const rig = setup.rigRepo.createRig("claim-rig");
    const discovered = setup.discoveryRepo.upsertDiscoveredSession({
      tmuxSession: "manual-claim-session",
      tmuxPane: "%1",
      cwd: "/tmp",
      activeCommand: "codex",
      runtimeHint: "codex",
      confidence: "high",
    });

    setup.rigRepo.addNode(rig.id, "external.helper", { runtime: "codex" });
    const claimed = await setup.claimService.bind({
      discoveredId: discovered.id,
      rigId: rig.id,
      logicalId: "external.helper",
    });
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) return;

    const res = await setup.app.request(`/api/sessions/${claimed.sessionId}/unclaim`, {
      method: "POST",
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.sessionId).toBe(claimed.sessionId);

    const sessions = setup.sessionRegistry.getSessionsForRig(rig.id);
    expect(sessions.find((session) => session.id === claimed.sessionId)?.status).toBe("detached");

    const rigState = setup.rigRepo.getRig(rig.id);
    const node = rigState?.nodes.find((candidate) => candidate.logicalId === "external.helper");
    expect(node?.binding).toBeNull();

    const rediscovered = setup.discoveryRepo.getDiscoveredSession(discovered.id);
    expect(rediscovered?.status).toBe("active");
    expect(rediscovered?.claimedNodeId).toBeNull();
  });

  it("POST /api/rigs/:rigId/release releases claimed sessions without killing tmux and deletes the rig", async () => {
    const rig = setup.rigRepo.createRig("release-rig");
    const discoveredA = setup.discoveryRepo.upsertDiscoveredSession({
      tmuxSession: "manual-release-a",
      tmuxPane: "%11",
      cwd: "/tmp",
      activeCommand: "codex",
      runtimeHint: "codex",
      confidence: "high",
    });
    const discoveredB = setup.discoveryRepo.upsertDiscoveredSession({
      tmuxSession: "manual-release-b",
      tmuxPane: "%12",
      cwd: "/tmp",
      activeCommand: "codex",
      runtimeHint: "codex",
      confidence: "high",
    });

    setup.rigRepo.addNode(rig.id, "external.a", { runtime: "codex" });
    setup.rigRepo.addNode(rig.id, "external.b", { runtime: "codex" });

    const boundA = await setup.claimService.bind({
      discoveredId: discoveredA.id,
      rigId: rig.id,
      logicalId: "external.a",
    });
    const boundB = await setup.claimService.bind({
      discoveredId: discoveredB.id,
      rigId: rig.id,
      logicalId: "external.b",
    });
    expect(boundA.ok).toBe(true);
    expect(boundB.ok).toBe(true);

    const res = await setup.app.request(`/api/rigs/${rig.id}/release`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ delete: true }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.deleted).toBe(true);
    expect(body.status).toBe("ok");
    expect(body.released).toHaveLength(2);
    expect(setup.rigRepo.getRig(rig.id)).toBeNull();
    expect(setup.discoveryRepo.getDiscoveredSession(discoveredA.id)?.status).toBe("active");
    expect(setup.discoveryRepo.getDiscoveredSession(discoveredB.id)?.status).toBe("active");

    const killSession = setup.tmuxAdapter.killSession as ReturnType<typeof import("vitest").vi.fn>;
    expect(killSession).not.toHaveBeenCalled();
  });

  it("POST /api/rigs/:rigId/release refuses rigs containing launched nodes", async () => {
    const rig = setup.rigRepo.createRig("release-mixed-rig");
    const launchedNode = setup.rigRepo.addNode(rig.id, "dev.impl", { runtime: "codex" });
    setup.sessionRegistry.registerSession(launchedNode.id, "dev-impl@release-mixed-rig");

    const res = await setup.app.request(`/api/rigs/${rig.id}/release`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ delete: true }),
    });

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.code).toBe("contains_launched_nodes");
    expect(body.launchedLogicalIds).toEqual(["dev.impl"]);
    expect(setup.rigRepo.getRig(rig.id)).not.toBeNull();
  });

  it("DELETE /api/rigs/:rigId/nodes/:nodeRef kills the session and removes the node", async () => {
    const rig = setup.rigRepo.createRig("remove-rig");
    const expanded = await setup.rigExpansionService.expand({
      rigId: rig.id,
      pod: {
        id: "infra",
        label: "Infrastructure",
        members: [{ id: "server", runtime: "terminal", agentRef: "builtin:terminal", profile: "none", cwd: "/tmp" }],
        edges: [],
      },
    });
    expect(expanded.ok).toBe(true);
    const materializedNode = setup.rigRepo.getRig(rig.id)?.nodes.find((candidate) => candidate.logicalId === "infra.server");
    expect(materializedNode).toBeDefined();
    const materializedRoster = db.prepare(
      "SELECT payload FROM events WHERE rig_id = ? AND type = 'topology.roster_recorded' ORDER BY seq DESC LIMIT 1",
    ).get(rig.id) as { payload: string };
    expect(JSON.parse(materializedRoster.payload)).toMatchObject({
      intendedNodeIds: [materializedNode!.id],
      source: "materialized_topology",
    });

    const res = await setup.app.request(`/api/rigs/${rig.id}/nodes/infra.server`, {
      method: "DELETE",
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.logicalId).toBe("infra.server");

    const rigState = setup.rigRepo.getRig(rig.id);
    expect(rigState?.nodes.find((candidate) => candidate.logicalId === "infra.server")).toBeUndefined();

    const events = db.prepare("SELECT type FROM events WHERE type = 'node.removed'").all() as Array<{ type: string }>;
    expect(events).toHaveLength(1);
    const roster = db.prepare(
      "SELECT payload FROM events WHERE rig_id = ? AND type = 'topology.roster_recorded' ORDER BY seq DESC LIMIT 1",
    ).get(rig.id) as { payload: string };
    expect(JSON.parse(roster.payload)).toMatchObject({
      intendedNodeIds: [],
      source: "materialized_topology",
    });
  });

  it("DELETE /api/rigs/:rigId/nodes/:nodeRef refuses removal while active qitems target the session", async () => {
    const rig = setup.rigRepo.createRig("remove-active-qitem-rig");
    const expanded = await setup.rigExpansionService.expand({
      rigId: rig.id,
      pod: {
        id: "infra",
        label: "Infrastructure",
        members: [{ id: "server", runtime: "terminal", agentRef: "builtin:terminal", profile: "none", cwd: "/tmp" }],
        edges: [],
      },
    });
    expect(expanded.ok).toBe(true);
    if (!expanded.ok) return;

    const sessionName = expanded.nodes[0]?.sessionName;
    expect(sessionName).toBeTruthy();
    if (!sessionName) return;

    const queueRepo = new QueueRepository(db, setup.eventBus);
    const qitem = await queueRepo.create({
      sourceSession: "source@remove-active-qitem-rig",
      destinationSession: sessionName,
      body: "must survive seat removal",
      nudge: false,
    });
    const killSession = setup.tmuxAdapter.killSession as ReturnType<typeof import("vitest").vi.fn>;
    killSession.mockClear();

    const res = await setup.app.request(`/api/rigs/${rig.id}/nodes/infra.server`, {
      method: "DELETE",
    });

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.code).toBe("active_qitems");
    expect(body.activeQitemIds).toEqual([qitem.qitemId]);
    expect(body.error).toContain(`rig queue fallback ${qitem.qitemId} --destination <live-seat>`);
    expect(killSession).not.toHaveBeenCalled();
    expect(setup.rigRepo.getRig(rig.id)?.nodes.find((candidate) => candidate.logicalId === "infra.server")).toBeDefined();
    expect(db.prepare("SELECT destination_session, state FROM queue_items WHERE qitem_id = ?").get(qitem.qitemId)).toEqual({
      destination_session: sessionName,
      state: "pending",
    });
  });

  it("DELETE /api/rigs/:rigId/nodes/:nodeRef reroutes active qitems to an explicit running fallback before removal", async () => {
    const rig = setup.rigRepo.createRig("remove-fallback-rig");
    const expanded = await setup.rigExpansionService.expand({
      rigId: rig.id,
      pod: {
        id: "infra",
        label: "Infrastructure",
        members: [
          { id: "server", runtime: "terminal", agentRef: "builtin:terminal", profile: "none", cwd: "/tmp" },
          { id: "fallback", runtime: "terminal", agentRef: "builtin:terminal", profile: "none", cwd: "/tmp" },
        ],
        edges: [],
      },
    });
    expect(expanded.ok).toBe(true);
    if (!expanded.ok) return;

    const targetSession = expanded.nodes.find((node) => node.logicalId === "infra.server")?.sessionName;
    const fallbackSession = expanded.nodes.find((node) => node.logicalId === "infra.fallback")?.sessionName;
    expect(targetSession).toBeTruthy();
    expect(fallbackSession).toBeTruthy();
    if (!targetSession || !fallbackSession) return;

    const queueRepo = new QueueRepository(db, setup.eventBus);
    const qitem = await queueRepo.create({
      sourceSession: "source@remove-fallback-rig",
      destinationSession: targetSession,
      body: "must move with the removal",
      nudge: false,
    });
    const hasSession = setup.tmuxAdapter.hasSession as ReturnType<typeof import("vitest").vi.fn>;
    hasSession.mockResolvedValue(true);

    const res = await setup.app.request(
      `/api/rigs/${rig.id}/nodes/infra.server?fallback=${encodeURIComponent(fallbackSession)}`,
      { method: "DELETE" },
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.fallbackDestination).toBe(fallbackSession);
    expect(body.reroutedQitemIds).toEqual([qitem.qitemId]);
    expect(setup.rigRepo.getRig(rig.id)?.nodes.map((node) => node.logicalId)).toEqual(["infra.fallback"]);
    expect(db.prepare("SELECT qitem_id, destination_session, state FROM queue_items WHERE qitem_id = ?").get(qitem.qitemId)).toEqual({
      qitem_id: qitem.qitemId,
      destination_session: fallbackSession,
      state: "pending",
    });
  });

  it("DELETE /api/rigs/:rigId/nodes/:nodeRef refuses a non-running fallback before changing queue or topology", async () => {
    const rig = setup.rigRepo.createRig("remove-stopped-fallback-rig");
    const expanded = await setup.rigExpansionService.expand({
      rigId: rig.id,
      pod: {
        id: "infra",
        label: "Infrastructure",
        members: [
          { id: "server", runtime: "terminal", agentRef: "builtin:terminal", profile: "none", cwd: "/tmp" },
          { id: "fallback", runtime: "terminal", agentRef: "builtin:terminal", profile: "none", cwd: "/tmp" },
        ],
        edges: [],
      },
    });
    expect(expanded.ok).toBe(true);
    if (!expanded.ok) return;
    const targetSession = expanded.nodes.find((node) => node.logicalId === "infra.server")?.sessionName;
    const fallbackNode = expanded.nodes.find((node) => node.logicalId === "infra.fallback");
    expect(targetSession).toBeTruthy();
    expect(fallbackNode?.sessionName).toBeTruthy();
    if (!targetSession || !fallbackNode?.sessionName) return;
    db.prepare("UPDATE sessions SET status = 'exited' WHERE session_name = ?").run(fallbackNode.sessionName);

    const queueRepo = new QueueRepository(db, setup.eventBus);
    const qitem = await queueRepo.create({
      sourceSession: "source@remove-stopped-fallback-rig",
      destinationSession: targetSession,
      body: "must not move to a stopped seat",
      nudge: false,
    });
    const killSession = setup.tmuxAdapter.killSession as ReturnType<typeof import("vitest").vi.fn>;
    killSession.mockClear();

    const res = await setup.app.request(
      `/api/rigs/${rig.id}/nodes/infra.server?fallback=${encodeURIComponent(fallbackNode.sessionName)}`,
      { method: "DELETE" },
    );

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(expect.objectContaining({ ok: false, code: "fallback_not_running" }));
    expect(killSession).not.toHaveBeenCalled();
    expect(setup.rigRepo.getRig(rig.id)?.nodes.map((node) => node.logicalId).sort()).toEqual(["infra.fallback", "infra.server"]);
    expect(db.prepare("SELECT destination_session, state FROM queue_items WHERE qitem_id = ?").get(qitem.qitemId)).toEqual({
      destination_session: targetSession,
      state: "pending",
    });
  });

  it("DELETE /api/rigs/:rigId/nodes/:nodeRef refuses a stale running fallback absent from tmux", async () => {
    const rig = setup.rigRepo.createRig("remove-stale-fallback-rig");
    const expanded = await setup.rigExpansionService.expand({
      rigId: rig.id,
      pod: {
        id: "infra",
        label: "Infrastructure",
        members: [
          { id: "server", runtime: "terminal", agentRef: "builtin:terminal", profile: "none", cwd: "/tmp" },
          { id: "fallback", runtime: "terminal", agentRef: "builtin:terminal", profile: "none", cwd: "/tmp" },
        ],
        edges: [],
      },
    });
    expect(expanded.ok).toBe(true);
    if (!expanded.ok) return;
    const targetSession = expanded.nodes.find((node) => node.logicalId === "infra.server")?.sessionName;
    const fallbackSession = expanded.nodes.find((node) => node.logicalId === "infra.fallback")?.sessionName;
    expect(targetSession).toBeTruthy();
    expect(fallbackSession).toBeTruthy();
    if (!targetSession || !fallbackSession) return;

    const queueRepo = new QueueRepository(db, setup.eventBus);
    const qitem = await queueRepo.create({
      sourceSession: "source@remove-stale-fallback-rig",
      destinationSession: targetSession,
      body: "must stay with the target when fallback is absent",
      nudge: false,
    });
    const hasSession = setup.tmuxAdapter.hasSession as ReturnType<typeof import("vitest").vi.fn>;
    hasSession.mockClear();
    hasSession.mockResolvedValue(false);

    const res = await setup.app.request(
      `/api/rigs/${rig.id}/nodes/infra.server?fallback=${encodeURIComponent(fallbackSession)}`,
      { method: "DELETE" },
    );

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(expect.objectContaining({ ok: false, code: "fallback_not_running" }));
    expect(hasSession).toHaveBeenCalledTimes(1);
    expect(hasSession).toHaveBeenCalledWith(fallbackSession);
    expect(setup.rigRepo.getRig(rig.id)?.nodes.map((node) => node.logicalId).sort()).toEqual(["infra.fallback", "infra.server"]);
    expect(db.prepare("SELECT destination_session, state FROM queue_items WHERE qitem_id = ?").get(qitem.qitemId)).toEqual({
      destination_session: targetSession,
      state: "pending",
    });
  });

  it("DELETE /api/rigs/:rigId/nodes/:nodeRef refuses the removed seat as its own fallback", async () => {
    const rig = setup.rigRepo.createRig("remove-self-fallback-rig");
    const expanded = await setup.rigExpansionService.expand({
      rigId: rig.id,
      pod: {
        id: "infra",
        label: "Infrastructure",
        members: [{ id: "server", runtime: "terminal", agentRef: "builtin:terminal", profile: "none", cwd: "/tmp" }],
        edges: [],
      },
    });
    expect(expanded.ok).toBe(true);
    if (!expanded.ok) return;
    const sessionName = expanded.nodes[0]?.sessionName;
    expect(sessionName).toBeTruthy();
    if (!sessionName) return;

    const res = await setup.app.request(
      `/api/rigs/${rig.id}/nodes/infra.server?fallback=${encodeURIComponent(sessionName)}`,
      { method: "DELETE" },
    );

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(expect.objectContaining({ ok: false, code: "fallback_in_target" }));
    expect(setup.rigRepo.getRig(rig.id)?.nodes.map((node) => node.logicalId)).toEqual(["infra.server"]);
  });

  it("removes a running external_cli seat without a tmux server or stopping the caller's program", async () => {
    migrate(db, ALL_MIGRATIONS);
    const exec = vi.fn(async () => { throw new Error("no server running on /tmp/tmux-1000/fixture"); });
    const tmux = new TmuxAdapter(exec);
    tmux.deliveryGuard = new SeatDeliveryGuard(db, name => resolveGuardTarget(db, name));
    setup = createTestApp(db, { tmux });
    const rig = setup.rigRepo.createRig("remove-external");
    const node = setup.rigRepo.addNode(rig.id, "external.helper", { runtime: "terminal" });
    const attached = await setup.selfAttachService.attachToNode({
      rigId: rig.id, logicalId: node.logicalId, displayName: "raw@remove-external", cwd: "/tmp",
    });
    expect(attached.ok).toBe(true);
    if (!attached.ok) return;
    expect(setup.sessionRegistry.getBindingForNode(node.id)).toMatchObject({ attachmentType: "external_cli", tmuxSession: null });
    expect(setup.sessionRegistry.getSessionsForRig(rig.id).find(session => session.nodeId === node.id))
      .toMatchObject({ origin: "claimed", status: "running" });
    exec.mockClear();
    const kill = vi.spyOn(tmux, "killSession");
    const response = await setup.app.request(`/api/rigs/${rig.id}/nodes/${node.id}`, { method: "DELETE" });
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(body).toMatchObject({ ok: true, sessionsKilled: 0 });
    expect(setup.rigRepo.getRig(rig.id)?.nodes.some(candidate => candidate.id === node.id)).toBe(false);
    expect(kill).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalled();
  });

  it("DELETE /api/rigs/:rigId/nodes/:nodeRef preserves a previously detached claimed session while removing the node", async () => {
    const rig = setup.rigRepo.createRig("remove-detached-rig");
    const discovered = setup.discoveryRepo.upsertDiscoveredSession({
      tmuxSession: "phase4-detached-remove",
      tmuxPane: "%44",
      cwd: "/tmp",
      activeCommand: "zsh",
      runtimeHint: "terminal",
      confidence: "high",
    });

    setup.rigRepo.addNode(rig.id, "external.helper", { runtime: "codex" });
    const claimed = await setup.claimService.bind({
      discoveredId: discovered.id,
      rigId: rig.id,
      logicalId: "external.helper",
    });
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) return;

    const unclaim = await setup.app.request(`/api/sessions/${claimed.sessionId}/unclaim`, {
      method: "POST",
    });
    expect(unclaim.status).toBe(200);

    const res = await setup.app.request(`/api/rigs/${rig.id}/nodes/external.helper`, {
      method: "DELETE",
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.sessionsKilled).toBe(0);

    const killSession = setup.tmuxAdapter.killSession as ReturnType<typeof import("vitest").vi.fn>;
    expect(killSession).not.toHaveBeenCalled();
    expect(setup.rigRepo.getRig(rig.id)?.nodes.find((candidate) => candidate.logicalId === "external.helper")).toBeUndefined();
  });

  it("DELETE /api/rigs/:rigId/pods/:podRef removes all nodes in the pod and deletes the pod", async () => {
    const rig = setup.rigRepo.createRig("shrink-rig");
    const seed = await setup.rigExpansionService.expand({
      rigId: rig.id,
      pod: {
        id: "dev",
        label: "Development",
        members: [
          { id: "impl", runtime: "terminal", agentRef: "builtin:terminal", profile: "none", cwd: "/tmp" },
          { id: "qa", runtime: "terminal", agentRef: "builtin:terminal", profile: "none", cwd: "/tmp" },
        ],
        edges: [{ from: "impl", to: "qa", kind: "delegates_to" }],
      },
    });
    expect(seed.ok).toBe(true);

    const res = await setup.app.request(`/api/rigs/${rig.id}/pods/dev`, {
      method: "DELETE",
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.namespace).toBe("dev");
    expect(body.removedLogicalIds).toEqual(["dev.impl", "dev.qa"]);

    const podRows = db.prepare("SELECT id FROM pods WHERE rig_id = ?").all(rig.id) as Array<{ id: string }>;
    expect(podRows).toHaveLength(0);
    const rigState = setup.rigRepo.getRig(rig.id);
    expect(rigState?.nodes).toHaveLength(0);

    const podEvents = db.prepare("SELECT type FROM events WHERE type = 'pod.deleted'").all() as Array<{ type: string }>;
    expect(podEvents).toHaveLength(1);
  });

  it("DELETE /api/rigs/:rigId/pods/:podRef reroutes member work to an explicit fallback outside the pod", async () => {
    const rig = setup.rigRepo.createRig("shrink-fallback-rig");
    const dev = await setup.rigExpansionService.expand({
      rigId: rig.id,
      pod: {
        id: "dev",
        label: "Development",
        members: [
          { id: "impl", runtime: "terminal", agentRef: "builtin:terminal", profile: "none", cwd: "/tmp" },
          { id: "qa", runtime: "terminal", agentRef: "builtin:terminal", profile: "none", cwd: "/tmp" },
        ],
        edges: [],
      },
    });
    const ops = await setup.rigExpansionService.expand({
      rigId: rig.id,
      pod: {
        id: "ops",
        label: "Operations",
        members: [{ id: "fallback", runtime: "terminal", agentRef: "builtin:terminal", profile: "none", cwd: "/tmp" }],
        edges: [],
      },
    });
    expect(dev.ok).toBe(true);
    expect(ops.ok).toBe(true);
    if (!dev.ok || !ops.ok) return;
    const fallbackSession = ops.nodes[0]?.sessionName;
    expect(fallbackSession).toBeTruthy();
    if (!fallbackSession) return;

    const queueRepo = new QueueRepository(db, setup.eventBus);
    const qitems = await Promise.all(dev.nodes.map((node) => queueRepo.create({
      sourceSession: "source@shrink-fallback-rig",
      destinationSession: node.sessionName!,
      body: `must move before ${node.logicalId} is removed`,
      nudge: false,
    })));
    qitems.push(await queueRepo.create({
      sourceSession: "source@shrink-fallback-rig",
      destinationSession: dev.nodes[0]!.sessionName!,
      body: "pending work must move too",
      nudge: false,
    }));
    const hasSession = setup.tmuxAdapter.hasSession as ReturnType<typeof import("vitest").vi.fn>;
    hasSession.mockResolvedValue(true);
    db.prepare("UPDATE queue_items SET state = 'in-progress' WHERE qitem_id = ?").run(qitems[0]!.qitemId);
    db.prepare("UPDATE queue_items SET state = 'blocked' WHERE qitem_id = ?").run(qitems[1]!.qitemId);

    const res = await setup.app.request(
      `/api/rigs/${rig.id}/pods/dev?fallback=${encodeURIComponent(fallbackSession)}`,
      { method: "DELETE" },
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.fallbackDestination).toBe(fallbackSession);
    expect(body.reroutedQitemIds).toEqual(qitems.map((qitem) => qitem.qitemId).sort());
    expect(setup.rigRepo.getRig(rig.id)?.nodes.map((node) => node.logicalId)).toEqual(["ops.fallback"]);
    const expectedStates = ["in-progress", "blocked", "pending"];
    qitems.forEach((qitem, index) => {
      expect(db.prepare("SELECT destination_session, state FROM queue_items WHERE qitem_id = ?").get(qitem.qitemId)).toEqual({
        destination_session: fallbackSession,
        state: expectedStates[index],
      });
    });
  });

  it("DELETE /api/rigs/:rigId/pods/:podRef refuses active work before removing an earlier pod member", async () => {
    const rig = setup.rigRepo.createRig("shrink-active-qitem-rig");
    const expanded = await setup.rigExpansionService.expand({
      rigId: rig.id,
      pod: {
        id: "dev",
        label: "Development",
        members: [
          { id: "impl", runtime: "terminal", agentRef: "builtin:terminal", profile: "none", cwd: "/tmp" },
          { id: "qa", runtime: "terminal", agentRef: "builtin:terminal", profile: "none", cwd: "/tmp" },
        ],
        edges: [],
      },
    });
    expect(expanded.ok).toBe(true);
    if (!expanded.ok) return;
    const qaSession = expanded.nodes.find((node) => node.logicalId === "dev.qa")?.sessionName;
    expect(qaSession).toBeTruthy();
    if (!qaSession) return;
    const queueRepo = new QueueRepository(db, setup.eventBus);
    const qitem = await queueRepo.create({
      sourceSession: "source@shrink-active-qitem-rig",
      destinationSession: qaSession,
      body: "later member work blocks the whole shrink",
      nudge: false,
    });

    const res = await setup.app.request(`/api/rigs/${rig.id}/pods/dev`, { method: "DELETE" });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(expect.objectContaining({
      ok: false,
      code: "active_qitems",
      activeQitemIds: [qitem.qitemId],
    }));
    expect(setup.rigRepo.getRig(rig.id)?.nodes.map((node) => node.logicalId).sort()).toEqual(["dev.impl", "dev.qa"]);
  });

  it("DELETE /api/rigs/:rigId/pods/:podRef refuses a fallback inside the removed pod before mutation", async () => {
    const rig = setup.rigRepo.createRig("shrink-in-pod-fallback-rig");
    const expanded = await setup.rigExpansionService.expand({
      rigId: rig.id,
      pod: {
        id: "dev",
        label: "Development",
        members: [
          { id: "impl", runtime: "terminal", agentRef: "builtin:terminal", profile: "none", cwd: "/tmp" },
          { id: "qa", runtime: "terminal", agentRef: "builtin:terminal", profile: "none", cwd: "/tmp" },
        ],
        edges: [],
      },
    });
    expect(expanded.ok).toBe(true);
    if (!expanded.ok) return;
    const fallbackSession = expanded.nodes.find((node) => node.logicalId === "dev.qa")?.sessionName;
    expect(fallbackSession).toBeTruthy();
    if (!fallbackSession) return;

    const res = await setup.app.request(
      `/api/rigs/${rig.id}/pods/dev?fallback=${encodeURIComponent(fallbackSession)}`,
      { method: "DELETE" },
    );

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(expect.objectContaining({ ok: false, code: "fallback_in_target" }));
    expect(setup.rigRepo.getRig(rig.id)?.nodes.map((node) => node.logicalId).sort()).toEqual(["dev.impl", "dev.qa"]);
  });

  it("DELETE /api/rigs/:rigId/pods/:podRef returns partial state when a later node removal fails", async () => {
    const rig = setup.rigRepo.createRig("shrink-partial-rig");
    const seed = await setup.rigExpansionService.expand({
      rigId: rig.id,
      pod: {
        id: "dev",
        label: "Development",
        members: [
          { id: "impl", runtime: "terminal", agentRef: "builtin:terminal", profile: "none", cwd: "/tmp" },
          { id: "qa", runtime: "terminal", agentRef: "builtin:terminal", profile: "none", cwd: "/tmp" },
        ],
        edges: [{ from: "impl", to: "qa", kind: "delegates_to" }],
      },
    });
    expect(seed.ok).toBe(true);

    const killSession = setup.tmuxAdapter.killSession as ReturnType<typeof import("vitest").vi.fn>;
    killSession
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: false, code: "kill_failed", message: "tmux timeout" });

    const res = await setup.app.request(`/api/rigs/${rig.id}/pods/dev`, {
      method: "DELETE",
    });

    expect(res.status).toBe(207);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.status).toBe("partial");
    expect(body.removedLogicalIds).toEqual(["dev.impl"]);
    expect(body.sessionsKilled).toBe(1);
    expect(body.nodes).toEqual([
      expect.objectContaining({ logicalId: "dev.impl", status: "removed", sessionsKilled: 1 }),
      expect.objectContaining({ logicalId: "dev.qa", status: "failed", sessionsKilled: 0 }),
    ]);
    expect(body.nodes[1].error).toContain("tmux timeout");

    const rigState = setup.rigRepo.getRig(rig.id);
    expect(rigState?.nodes.map((node) => node.logicalId)).toEqual(["dev.qa"]);

    const podRows = db.prepare("SELECT namespace FROM pods WHERE rig_id = ?").all(rig.id) as Array<{ namespace: string }>;
    expect(podRows.map((pod) => pod.namespace)).toEqual(["dev"]);

    const podEvents = db.prepare("SELECT type FROM events WHERE type = 'pod.deleted'").all() as Array<{ type: string }>;
    expect(podEvents).toHaveLength(0);
  });
});
