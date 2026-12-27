import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { PodRepository } from "../src/domain/pod-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { seatRoutes } from "../src/routes/seat.js";
import { mcpTokenFilePath, readStoredGrants } from "../src/domain/mcp-grant-store.js";
import { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import { SeatAddressIdentity } from "../src/domain/seat-address-identity.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { SeatRenameLifecycle } from "../src/domain/seat-rename-lifecycle.js";
import { NodeLauncher } from "../src/domain/node-launcher.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { ClaudeCompactionEnforcer } from "../src/domain/claude-compaction-enforcer.js";

describe("the native rename API", () => {
  let db: Database.Database, home: string, rigId: string, nodeId: string;
  let rigs: RigRepository, sessions: SessionRegistry, queue: QueueRepository, tmux: TmuxAdapter, app: Hono;
  const invalidate = vi.fn(), pending = vi.fn(() => null);
  const source = "dev-maker@demo", destination = "build-maker@demo";
  const add = (id: string, address: string) => {
    const [namespace, member] = id.split(".") as [string, string];
    const pods = new PodRepository(db), pod = pods.getPodByNamespace(rigId, namespace) ?? pods.createPod(rigId, namespace, namespace);
    const node = rigs.addNode(rigId, id, { runtime: "claude-code", podId: pod.id, cwd: join(home, "project"),
      launchRecipe: { version: 1, rigRoot: join(home, "specs"), rigSpec: { version: "1", name: "demo", pods: [
        { id: namespace, label: namespace, members: [{ id: member, agentRef: "worker", profile: "default", runtime: "claude-code", cwd: join(home, "project") }], edges: [] }], edges: [] } } });
    const session = sessions.registerSession(node.id, address);
    sessions.updateStatus(session.id, "running"); sessions.markIntentionallyStopped(session.id);
    return node;
  };
  const request = (body: unknown) => app.request("/api/seat/rename", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const fakeGrants = () => ({ principals: [{ name: "local-reader", tokenSha256: "made-up-only", seat: source,
    peerSeats: [source, "dev-peer@demo"], rigs: ["demo"], roots: ["/kept"], objects: { queue: ["read"] }, readOnly: true, workspace: false, owner: false, createdAt: "fixture" }] });
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "rename-api-")); mkdirSync(join(home, "project"));
    vi.stubEnv("OPENRIG_HOME", home); vi.stubEnv("OPENRIG_TOPOLOGY_ROOT", join(home, "topology"));
    db = cloneAllMigrationsTestDb(); rigs = new RigRepository(db); sessions = new SessionRegistry(db);
    const eventBus = new EventBus(db); queue = new QueueRepository(db, eventBus, { validateRig: () => true });
    rigId = rigs.createRig("demo").id; nodeId = add("dev.maker", source).id;
    tmux = new TmuxAdapter(async () => { throw new Error("No real process is used"); });
    tmux.deliveryGuard = new SeatDeliveryGuard(db, name => resolveGuardTarget(db, name));
    vi.spyOn(tmux, "probeSession").mockResolvedValue({ state: "absent" });
    invalidate.mockClear(); pending.mockReset().mockReturnValue(null);
    app = new Hono(); app.use("*", async (c, next) => {
      for (const [key, value] of Object.entries({ rigRepo: rigs, sessionRegistry: sessions, queueRepo: queue, eventBus, tmuxAdapter: tmux,
        compactionEnforcer: { getOwedRestore: pending, getPreparationState: () => null, invalidateOccupant: () => {} },
        occupantInvalidator: { invalidateRetiringOccupant: invalidate } })) c.set(key as never, value);
      await next();
    }); app.route("/api/seat", seatRoutes);
    writeFileSync(mcpTokenFilePath(home), JSON.stringify(fakeGrants()));
  });
  afterEach(() => { db.close(); vi.unstubAllEnvs(); vi.restoreAllMocks(); rmSync(home, { recursive: true, force: true }); });

  it("previews without writing, pins grants before release, moves files and retries by identity after reuse", async () => {
    const row = await queue.create({ sourceSession: "human@people", destinationSession: source, returnRoute: source, body: "kept", nudge: false });
    const tree = (name: string) => join(home, "topology", "rigs", "demo", "seats", name);
    mkdirSync(tree("dev-maker"), { recursive: true }); writeFileSync(join(tree("dev-maker"), "RECAP.md"), "earned bytes");
    const bytes = readFileSync(mcpTokenFilePath(home), "utf8"), dump = db.prepare("SELECT COUNT(*) AS n FROM seat_renames").get();
    const preview = await request({ source, to: "build.maker", dryRun: true, operator: "owner@demo" });
    const plan = await preview.json();
    expect(preview.status).toBe(200); expect(plan.readiness.canApply).toBe(true);
    expect(plan.bindings.grants).toEqual([{ name: "local-reader", references: [{ address: source, nodeId }] }]);
    expect(JSON.stringify(plan)).not.toContain("made-up-only"); expect(JSON.stringify(plan.bindings)).not.toContain("check");
    expect(readFileSync(mcpTokenFilePath(home), "utf8")).toBe(bytes);
    expect(db.prepare("SELECT COUNT(*) AS n FROM seat_renames").get()).toEqual(dump);
    const input = { source, to: "build.maker", renameId: "native-one", reason: "new role", operator: "owner@demo" };
    invalidate.mockImplementationOnce(() => { expect(existsSync(`${mcpTokenFilePath(home)}.lock`)).toBe(true); });
    const applied = await request(input); expect(await applied.json()).toMatchObject({ ok: true, state: "complete", nodeId });
    expect(queue.getById(row.qitemId)).toMatchObject({ destinationSession: destination, returnRoute: destination });
    expect(readFileSync(join(tree("build-maker"), "RECAP.md"), "utf8")).toBe("earned bytes"); expect(existsSync(tree("dev-maker"))).toBe(false);
    expect(readStoredGrants(mcpTokenFilePath(home))?.[0]).toEqual({ ...fakeGrants().principals[0], seatNodes: { [source]: nodeId } });
    expect(invalidate).toHaveBeenCalledOnce();
    const later = add("dev.maker", source); expect(later.id).not.toBe(nodeId);
    const replayed = await request(input); expect(await replayed.json()).toMatchObject({ ok: true, nodeId, to: destination });
    expect(invalidate).toHaveBeenCalledOnce(); // An old retry cannot invalidate the later holder.
    expect(queue.list({ destinationSession: source, limit: 100 }).map(item => item.qitemId)).not.toContain(row.qitemId);
    expect((await request({ ...input, to: "other.maker" })).status).toBe(409);
  });

  it("does not mistake the stopped occupant's cached compaction debt for an undelivered marker", async () => {
    pending.mockReturnValue({ stage: "restore_prompt" } as never);
    const result = await request({ source, to: "build.maker", renameId: "old-debt", reason: "role", operator: "owner@demo" });
    expect(await result.json()).toMatchObject({ ok: true, state: "complete", nodeId });
    expect(invalidate).toHaveBeenCalledOnce();
  });

  it("does not release a name when an exact native setting still refers to it", async () => {
    vi.stubEnv("OPENRIG_ACP_TO", source);
    const result = await request({ source, to: "build.maker", dryRun: true, operator: "owner@demo" });
    expect((await result.json()).message).toContain("OPENRIG_ACP_TO");
    expect(db.prepare("SELECT logical_id FROM nodes WHERE id=?").get(nodeId)).toEqual({ logical_id: "dev.maker" });
  });

  it.each(["same", "different", "unknown-saved", "unknown-marker", "hook-rotation"] as const)("checks the shipped marker against the saved conversation: %s", async kind => {
    const original = "conversation-before", current = "conversation-after", cwd = join(home, "project");
    const transcript = join(home, `${original}.jsonl`), newer = join(home, `${current}.jsonl`);
    for (const [file, sessionId] of [[transcript, original], [newer, current]])
      writeFileSync(file!, JSON.stringify({ sessionId, cwd, message: { role: "user", content: "Synthetic work." } }) + "\n");
    const hook = (script: string, input: object) => {
      const result = spawnSync(process.execPath, [join(import.meta.dirname, "../assets/plugins/openrig-core", script)], {
        input: JSON.stringify({ cwd, ...input }), encoding: "utf8", timeout: 15_000,
        env: { ...process.env, HOME: home, OPENRIG_HOME: home, RIGGED_HOME: undefined, OPENRIG_SESSION_NAME: source,
          CLAUDE_CONFIG_DIR: join(home, ".claude"), OPENRIG_COMPACTION_OUT_ROOT: join(home, "packets") },
      });
      expect(result.status, result.stderr).toBe(0);
      return result.stdout;
    };
    hook("skills/claude-compaction-restore/scripts/precompact-hook.mjs", {
      transcript_path: transcript, ...(kind === "unknown-marker" ? {} : { session_id: original }),
    });
    const marker = join(home, "compaction", "restore-pending", `${source}.json`);
    const bytes = readFileSync(marker, "utf8");
    expect(JSON.parse(bytes)).toMatchObject({ sessionId: kind === "unknown-marker" ? null : original, deliveredAt: null });
    for (let i = 0; i < 2; i++) expect(hook("hooks/scripts/compaction-restore-bridge.cjs", {
      hook_event_name: "UserPromptSubmit", transcript_path: newer, session_id: current,
    })).toBe("");
    expect(readFileSync(marker, "utf8")).toBe(bytes);
    const session = { id: sessions.findResumeContextByName(source)!.sessionId };
    if (kind === "hook-rotation") {
      const process = { pid: 4242, startedAt: "synthetic-process-start" };
      sessions.recordResumeLaunch(session.id, original);
      sessions.recordResumeLaunchProcess(session.id, original, process);
      sessions.updateResumeToken(session.id, "claude_id", original, "scrape");
      expect(sessions.recordHookSessionIdentity(session.id, "claude_id", current,
        { source: "resume", currentGeneration: true, resumeLaunch: original, launchedProcess: process })).toBe(true);
      expect(db.prepare("SELECT resume_rotated_from FROM sessions WHERE id=?").get(session.id)).toEqual({ resume_rotated_from: original });
    } else if (kind !== "unknown-saved") sessions.updateResumeToken(session.id, "claude_id", kind === "same" ? original : current, "hook");
    const result = await request({ source, to: "build.maker", renameId: `marker-${kind}`, reason: "role", operator: "owner@demo" });
    if (kind === "different" || kind === "hook-rotation") {
      expect(await result.json()).toMatchObject({ ok: true, state: "complete", nodeId });
      expect(readFileSync(join(home, "compaction", "restore-pending", `${destination}.json`), "utf8")).toBe(bytes);
      expect(existsSync(marker)).toBe(false);
    } else {
      expect(result.status).toBe(409);
      expect((await result.json()).message).toContain("start it once");
      expect(db.prepare("SELECT logical_id FROM nodes WHERE id=?").get(nodeId)).toEqual({ logical_id: "dev.maker" });
      expect(hook("hooks/scripts/compaction-restore-bridge.cjs", {
        hook_event_name: "UserPromptSubmit", transcript_path: transcript, session_id: original,
      })).toContain("additionalContext");
    }
  });

  it("refuses a changed private grant check without printing credential bytes or hashes", async () => {
    const service = new SeatRenameLifecycle(db, new SeatAddressIdentity(db, queue, new WatchdogJobsRepository(db)), tmux.deliveryGuard!, tmux,
      { topologyRoot: () => join(home, "topology"), configConflicts: () => [], native: { home, transcriptsRoot: join(home, "transcripts"),
        invalidate } });
    const plan = await service.preview(nodeId, "build.maker");
    const changed = fakeGrants(); changed.principals[0]!.roots = ["/changed"];
    writeFileSync(mcpTokenFilePath(home), JSON.stringify(changed));
    await expect(service.apply({ renameId: "changed", plan, actor: "owner@demo", reason: "role" })).rejects.toThrow(/grants changed/);
    expect(db.prepare("SELECT COUNT(*) AS n FROM seat_renames").get()).toEqual({ n: 0 });
    writeFileSync(mcpTokenFilePath(home), '{"principals": secret-material-broken');
    const result = await request({ source, to: "build.maker", dryRun: true, operator: "owner@demo" });
    expect(JSON.stringify(await result.json())).not.toContain("secret-material");
  });

  it("an interrupted native move retains its pinned grants and completes once before the old name can be reused", async () => {
    const tree = join(home, "topology", "rigs", "demo", "seats", "dev-maker"); mkdirSync(tree, { recursive: true });
    writeFileSync(join(tree, "RECAP.md"), "earned bytes");
    const extra = join(home, "compaction", "post-compact-extra"); mkdirSync(extra, { recursive: true });
    writeFileSync(join(extra, `${source}.md`), "own instruction\n");
    let moves = 0;
    const beforeMove = vi.fn();
    const service = new SeatRenameLifecycle(db, new SeatAddressIdentity(db, queue, new WatchdogJobsRepository(db)), tmux.deliveryGuard!, tmux,
      { topologyRoot: () => join(home, "topology"), configConflicts: () => [],
        move: (a, b) => { if (++moves === 2) throw new Error("power loss during file list"); renameSync(a, b); },
        native: { home, transcriptsRoot: join(home, "transcripts"),
          beforeMove, invalidate } });
    const plan = await service.preview(nodeId, "build.maker");
    await expect(service.apply({ renameId: "interrupted", plan, actor: "owner@demo", reason: "role" })).rejects.toThrow("power loss");
    expect(readStoredGrants(mcpTokenFilePath(home))?.[0]?.seatNodes).toEqual({ [source]: nodeId });
    expect(() => add("dev.maker", source)).toThrow(/unfinished rename/);
    expect(invalidate).not.toHaveBeenCalled();
    expect(await service.retry({ renameId: "interrupted", source, to: "build.maker", reason: "role", actor: "owner@demo" })).toMatchObject({ state: "complete", nodeId });
    expect(readFileSync(join(extra, `${destination}.md`), "utf8")).toBe("own instruction\n");
    expect(invalidate).toHaveBeenCalledOnce(); expect(beforeMove).toHaveBeenCalledTimes(2);
    add("dev.maker", source);
    await service.retry({ renameId: "interrupted", source, to: "build.maker", reason: "role", actor: "owner@demo" });
    expect(invalidate).toHaveBeenCalledOnce(); expect(beforeMove).toHaveBeenCalledTimes(2);
  });

  it("a held native grant-writer lock refuses without releasing the name or changing its token file", async () => {
    const bytes = readFileSync(mcpTokenFilePath(home), "utf8");
    writeFileSync(`${mcpTokenFilePath(home)}.lock`, "fixture lock");
    const result = await request({ source, to: "build.maker", renameId: "locked", reason: "role", operator: "owner@demo" });
    expect(result.status).toBe(409); expect((await result.json()).message).toContain("writer lock");
    expect(db.prepare("SELECT logical_id FROM nodes WHERE id=?").get(nodeId)).toEqual({ logical_id: "dev.maker" });
    expect(readFileSync(mcpTokenFilePath(home), "utf8")).toBe(bytes);
  });

  it.each(["done", "ended", "preparing", "map-only"] as const)("a native start after rename owes the same %s history as an ordinary stopped-seat start", async phase => {
    const control = add("dev.control", "dev-control@demo");
    const eventBus = new EventBus(db), settings = new SettingsStore(join(home, "config.json"));
    settings.set("policies.claude_compaction.enabled", "true");
    vi.spyOn(tmux, "createSession").mockResolvedValue({ ok: true });
    vi.spyOn(tmux, "listWindows").mockResolvedValue([]);
    vi.spyOn(tmux, "listPanes").mockResolvedValue([{ id: "%1", index: 0, cwd: join(home, "project"), width: 80, height: 24, active: true }]);
    const transport = new SessionTransport({ db, rigRepo: rigs, sessionRegistry: sessions, eventBus, tmuxAdapter: tmux, listProcesses: async () => [] });
    vi.spyOn(transport, "send").mockResolvedValue({ ok: true });
    const observed: unknown[] = [];
    for (const [id, before, rename] of [[control.id, "dev-control@demo", false], [nodeId, source, true]] as const) {
      const generation = sessions.currentOccupantTenure(id)!.generationUuid, now = Date.now();
      const directory = join(home, "compaction", "preparation", before, "finished");
      if (phase !== "preparing") {
        mkdirSync(directory, { recursive: true });
        writeFileSync(join(directory, "RESTORE-MAP.md"), "finished map\n");
      }
      const record = { daemon: "before-restart", attemptId: "finished", session: before, occupantGeneration: generation,
        mode: "manual", phase, delivery: "delivered", deadlineAt: null, sends: 1, mapPath: join(directory, "RESTORE-MAP.md"),
        marker: "fixture", compactInstruction: "", preparationRoot: null, updatedAt: now, compactSubmitted: true,
        compactWriteAt: now - 10, admittedOrder: 1,
        ...(phase === "done" ? { doneAt: now } : { reason: "compaction_cancelled", endedAt: now, cancelledOrder: 2 }) };
      const old = new ClaudeCompactionEnforcer(settings, transport, { openrigHome: home, daemonInstance: "old-controller", now: () => now,
        resolveOccupantGeneration: name => sessions.currentOccupantGenerationForSession(name) });
      if (phase === "preparing") {
        await old.maybeAutoCompact({ sessionName: before, runtime: "claude-code", cwd: join(home, "project"), usedPercentage: 90 });
        expect(old.getPreparationState(before)).toMatchObject({ status: "waiting" });
        const attempt = old.getPreparationState(before)!;
        expect(JSON.parse(readFileSync(join(attempt.mapPath, "..", "COMPACTION-STATE.json"), "utf8"))).toMatchObject({ phase: "preparing", occupantGeneration: generation });
      } else if (phase !== "map-only") {
        writeFileSync(join(directory, "COMPACTION-STATE.json"), JSON.stringify(record));
        old.recoverAfterRestart({ sessionName: before, runtime: "claude-code", cwd: join(home, "project") }, null);
      }
      if (phase === "done") expect(await old.maybeAutoCompact({ sessionName: before, runtime: "claude-code", usedPercentage: 90 })).toMatchObject({ reason: "post_restore_cooldown" });
      else if (phase === "ended") expect(old.getPreparationState(before)).toMatchObject({ status: "stopped", reason: "compaction_cancelled" });
      if (rename) {
        const service = new SeatRenameLifecycle(db, new SeatAddressIdentity(db, queue, new WatchdogJobsRepository(db)), tmux.deliveryGuard!, tmux,
          { topologyRoot: () => join(home, "topology"), configConflicts: () => [], native: { home, transcriptsRoot: join(home, "transcripts"),
            beforeMove: name => old.invalidateOccupant(name), invalidate: () => {} } });
        await service.apply({ renameId: `comparison-${phase}`, plan: await service.preview(id, "build.maker"), reason: "fixture", actor: "owner@demo" });
        expect(existsSync(join(home, "compaction", "preparation", before))).toBe(false);
        expect(old.getPreparationState(before)).toBeNull(); expect(old.getOwedRestore(before)).toBeNull();
      }
      const logical = rename ? "build.maker" : "dev.control", address = rename ? destination : before;
      const launcher = new NodeLauncher({ db, rigRepo: rigs, sessionRegistry: sessions, eventBus, tmuxAdapter: tmux, listProcesses: async () => [] });
      const started = await launcher.launchNode(rigId, logical, { sessionName: address });
      expect(started).toMatchObject({ ok: true, sessionName: address });
      expect(sessions.currentOccupantTenure(id)!.generationUuid).not.toBe(generation);
      const uptake = vi.fn(async () => {});
      const current = new ClaudeCompactionEnforcer(settings, transport, { openrigHome: home, daemonInstance: "new-controller", now: () => now,
        resolveOccupantGeneration: name => sessions.currentOccupantGenerationForSession(name), onRestoreUptakeUnknown: uptake });
      current.recoverAfterRestart({ sessionName: address, runtime: "claude-code", cwd: join(home, "project") }, null);
      await current.drainPendingPreparedCompact({ sessionName: address, runtime: "claude-code" });
      observed.push({ owed: current.getOwedRestore(address), preparation: current.getPreparationState(address), manual: current.getManualCompactionState(address),
        unconfirmed: current.getUnconfirmedCompaction(address), notices: uptake.mock.calls.length });
    }
    expect(observed[1]).toEqual(observed[0]);
    expect(observed[0]).toEqual({ owed: null, preparation: null, manual: null, unconfirmed: null, notices: 0 });
  });
});
