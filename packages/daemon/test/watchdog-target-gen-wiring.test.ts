import { describe, it, expect, vi } from "vitest";
import { readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { resolveAddressedLastRecordedGeneration, resolveAddressedOccupantGeneration, resolveExternalCliOccupant, resolveGuardTarget, watchdogTargetNameCarried } from "../src/domain/seat-delivery-guard.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { WatchdogHistoryLog } from "../src/domain/watchdog-history-log.js";
import { WatchdogPolicyEngine } from "../src/domain/watchdog-policy-engine.js";
import { EventBus } from "../src/domain/event-bus.js";
import { makeContextUsageThresholdPolicy } from "../src/domain/policies/context-usage-threshold.js";

// GHOST-STAGE (i-c) WIRING PIN. The fire-time target-generation gate in WatchdogPolicyEngine is INERT
// unless startup injects the REAL live-generation resolver — with resolveTargetGeneration absent the
// gate no-ops and a generation-bound wake fires at the successor (the dead-invalidator class). The
// engine is constructed deep in startup (not unit-constructable), so this pins the enable path at
// source: a drop of the wiring line fails HERE, before it can ship a silently-disabled gate.
describe("(i-c) wiring pin — startup injects the real target-generation resolver into the watchdog", () => {
  const src = readFileSync(
    fileURLToPath(new URL("../src/startup.ts", import.meta.url)),
    "utf-8",
  );

  it("passes resolveTargetGeneration to the WatchdogPolicyEngine, wired to the live occupant-generation", () => {
    expect(src).toMatch(/const resolveWatchdogTargetGeneration = \(sessionName: string\) => \{\s*return resolveAddressedOccupantGeneration\(db, sessionRegistry, sessionName\);\s*\}/);
    expect(src).toMatch(/resolveTargetGeneration:\s*resolveWatchdogTargetGeneration/);
    expect(src).toMatch(/occupantGeneration:\s*resolveWatchdogTargetGeneration/);
    expect(src).toMatch(/resolveLastRecordedTargetGeneration:\s*sessionName => resolveAddressedLastRecordedGeneration\(db, sessionName\)/);
    // Without it a context watch on an ambiguous name ends for good instead of measuring again once it resolves.
    expect(src).toMatch(/targetNameCarried:\s*\(s\)\s*=>\s*watchdogTargetNameCarried\(db, sessionRegistry, s\)/);
  });

  it("passes the queue's terminal-timer resolver to the pre-delivery seam", () => {
    expect(src).toMatch(
      /resolvePreDeliveryTerminalReason:\s*\(\{ jobId \}\)\s*=>\s*queueRepoInstance\.resolveWatchdogPreDeliveryTerminalReason\(jobId\)/,
    );
  });

  it("gives scheduled occurrence delivery the daemon's shared durable outbox", () => {
    expect(src).toMatch(/deliver:\s*recordWatchdogWakes\(makeWatchdogDeliver\(\{\s*sessionTransport,\s*outbox:\s*outboxHandlerInstance/);
  });
});

describe("the watchdog's target generation is the addressed seat's, not the newest row's with that name", () => {
  const SEAT = "dev-impl@seat-rig";
  function seed() {
    const db = cloneAllMigrationsTestDb();
    const rigs = new RigRepository(db), sessions = new SessionRegistry(db);
    const start = (nodeId: string) => { const s = sessions.registerSession(nodeId, SEAT); sessions.updateStatus(s.id, "running");
      sessions.updateBinding(nodeId, { tmuxSession: SEAT, tmuxPane: "%1" }); return s.id; };
    const down = (nodeId: string, sessionId: string) => { sessions.markDetached(sessionId); sessions.clearBinding(nodeId); };
    const generation = (nodeId: string) => sessions.currentOccupantTenure(nodeId)!.generationUuid;
    return { db, rigs, sessions, start, down, generation };
  }

  it("reads the current seat while an archived generation of it holds a newer row under the name", async () => {
    const { db, rigs, sessions, start, down, generation } = seed();
    // rig up, rig down; rig up the same spec again (the stopped rig is archived); rig down.
    const old = rigs.createRig("seat-rig"), oldNode = rigs.addNode(old.id, "dev.impl", { runtime: "codex" });
    down(oldNode.id, start(oldNode.id));
    rigs.archiveRig(old.id);
    const current = rigs.createRig("seat-rig"), node = rigs.addNode(current.id, "dev.impl", { runtime: "codex" });
    down(node.id, start(node.id));
    // The old rig unarchived and restored, stopped and archived again: its row under the name is now the newest.
    rigs.unarchiveRig(old.id);
    await new Promise((resolve) => setTimeout(resolve, 2)); // a later millisecond, so its row sorts newer
    down(oldNode.id, start(oldNode.id));
    rigs.archiveRig(old.id);
    expect(sessions.currentOccupantGenerationForSession(SEAT)).toBe(generation(oldNode.id));

    expect(resolveAddressedOccupantGeneration(db, sessions, SEAT)).toBe(generation(node.id));
    // Started again, the seat's new generation is the one read.
    start(node.id);
    expect(resolveGuardTarget(db, SEAT)?.occupant).toBe(generation(node.id));
    expect(sessions.currentOccupantGenerationForSession(SEAT)).toBe(generation(node.id));
    db.close();
  });

  it("reads an external-CLI seat's own generation when its watch names the external session", () => {
    const { db, rigs, sessions, generation } = seed();
    const NAME = "work-term@seat-rig";
    const rig = rigs.createRig("seat-rig");
    const node = rigs.addNode(rig.id, "dev.ext", { runtime: "codex" });
    // As self-attach records an external-CLI seat: the session and the binding carry the external name, no tmux session.
    sessions.updateStatus(sessions.registerSession(node.id, NAME).id, "running");
    sessions.updateBinding(node.id, { attachmentType: "external_cli", externalSessionName: NAME });
    // The guard's address rules don't match an external session name; the watchdog's fallback does.
    expect(resolveGuardTarget(db, NAME)).toBeNull();
    expect(resolveAddressedOccupantGeneration(db, sessions, NAME)).toBe(generation(node.id));
    // A second unarchived external binding with that name: neither seat is read.
    const other = rigs.addNode(rig.id, "dev.ext2", { runtime: "codex" });
    sessions.updateBinding(other.id, { attachmentType: "external_cli", externalSessionName: NAME });
    expect(resolveExternalCliOccupant(db, NAME)).toBeNull();
    db.close();
  });

  it("reads a live seat's current generation, as before", () => {
    const { db, rigs, sessions, start, generation } = seed();
    const node = rigs.addNode(rigs.createRig("seat-rig").id, "dev.impl", { runtime: "codex" });
    start(node.id);
    expect(resolveGuardTarget(db, SEAT)?.occupant).toBe(generation(node.id));
    expect(resolveGuardTarget(db, SEAT)?.occupant).toBe(sessions.currentOccupantGenerationForSession(SEAT));
    db.close();
  });

  it.each(["guard", "external-cli"] as const)("leaves a %s successor unbound when its tenure mint fails", async kind => {
    const { db, rigs, sessions, generation } = seed();
    try {
      const name = kind === "guard" ? SEAT : "work-term@seat-rig";
      const node = rigs.addNode(rigs.createRig("seat-rig").id, "dev.impl", { runtime: "codex" });
      sessions.registerSession(node.id, name);
      sessions.updateBinding(node.id, kind === "guard" ? { tmuxSession: name, tmuxPane: "%1" }
        : { attachmentType: "external_cli", externalSessionName: name });
      const predecessor = generation(node.id);
      expect(resolveAddressedOccupantGeneration(db, sessions, name)).toBe(predecessor);
      const jobs = new WatchdogJobsRepository(db);
      const job = jobs.register({ policy: "periodic-reminder", targetSession: name, intervalSeconds: 60,
        registeredBySession: "ops@test", targetGenerationUuid: predecessor, specYaml: "message: Old generation's job\n" });
      sessions.registerSession(node.id, name);
      const recorded = generation(node.id);
      expect(recorded).not.toBe(predecessor);
      db.exec("CREATE TRIGGER reject_tenure BEFORE INSERT ON occupant_tenures BEGIN SELECT RAISE(ABORT, 'fixture tenure write failed'); END");
      const successor = sessions.registerSession(node.id, name);
      expect(db.prepare("SELECT occupant_tenure_unknown FROM sessions WHERE id = ?").get(successor.id)).toEqual({ occupant_tenure_unknown: 1 });
      expect(resolveAddressedOccupantGeneration(db, sessions, name)).toBeNull();
      expect(resolveAddressedLastRecordedGeneration(db, name)).toBe(recorded);
      let writes = 0;
      const engine = new WatchdogPolicyEngine({ jobsRepo: jobs, historyLog: new WatchdogHistoryLog(db), eventBus: new EventBus(db),
        resolveTargetGeneration: session => resolveAddressedOccupantGeneration(db, sessions, session),
        resolveLastRecordedTargetGeneration: session => resolveAddressedLastRecordedGeneration(db, session),
        deliver: async () => { writes++; return { status: "ok" }; } });
      expect((await engine.evaluate(job)).history).toMatchObject({ skipReason: "target_generation_mismatch",
        evaluationNotes: { liveGeneration: null, lastRecordedGeneration: recorded } });
      expect(writes).toBe(0);
      db.exec("DROP TRIGGER reject_tenure");
      sessions.registerSession(node.id, name);
      expect(resolveAddressedOccupantGeneration(db, sessions, name)).toBe(generation(node.id));
      expect(generation(node.id)).not.toBe(predecessor);
    } finally { db.close(); }
  });

  it("keeps a database lookup error distinct from a successful unknown result", () => {
    const { db, sessions } = seed();
    expect(resolveAddressedOccupantGeneration(db, sessions, SEAT)).toBeNull();
    db.close();
    expect(() => resolveAddressedOccupantGeneration(db, sessions, SEAT)).toThrow();
  });

  it.each([
    { archived: false, state: "running" }, { archived: true, state: "running" },
    { archived: true, state: "detached" }, { archived: true, state: "stopped-intent" },
    { archived: true, state: "external-canonical" }, { archived: true, state: "no-session" },
  ] as const)("waits once, then quietly, for readable current tenure ($archived/$state)", async ({ archived, state }) => {
    const { db, rigs, sessions, start, generation } = seed();
    try {
      const rig = rigs.createRig("seat-rig");
      const node = rigs.addNode(rig.id, "dev.impl", { runtime: "codex" });
      const resume = () => {
        if (state !== "external-canonical") return start(node.id);
        const session = sessions.registerSession(node.id, "work-term@seat-rig");
        sessions.updateStatus(session.id, "running");
        sessions.updateBinding(node.id, { attachmentType: "external_cli", externalSessionName: "work-term@seat-rig" });
        return session.id;
      };
      if (state !== "no-session") resume();
      if (archived) rigs.archiveRig(rig.id);
      const predecessor = state === "no-session" ? null : generation(node.id);
      const namedFile = fileURLToPath(new URL("./watchdog-target-gen-wiring.test.ts", import.meta.url));
      const jobs = new WatchdogJobsRepository(db);
      const job = jobs.register({ policy: "context-usage-threshold", targetSession: SEAT, intervalSeconds: 60,
        registeredBySession: "ops@test", watchedFilePath: namedFile, thresholdBytes: 1,
        specYaml: `message: Named-file threshold\ncontext:\n  watched_file: ${JSON.stringify(namedFile)}\n` });
      db.exec("CREATE TRIGGER reject_tenure BEFORE INSERT ON occupant_tenures BEGIN SELECT RAISE(ABORT, 'fixture tenure write failed'); END");
      if (state !== "no-session") {
        const latest = sessions.registerSession(node.id, state === "external-canonical" ? "work-term@seat-rig" : SEAT);
        sessions.updateStatus(latest.id, "running");
        if (state === "detached") { sessions.markDetached(latest.id); sessions.clearBinding(node.id); }
        if (state === "stopped-intent") sessions.markIntentionallyStopped(latest.id);
      }
      expect(resolveGuardTarget(db, SEAT)?.nodeId).toBe(node.id);
      expect(resolveAddressedOccupantGeneration(db, sessions, SEAT)).toBeNull();
      expect(resolveAddressedLastRecordedGeneration(db, SEAT)).toBe(predecessor);
      const measure = vi.fn(() => statSync(namedFile).size);
      const deliver = vi.fn(async () => ({ status: "ok" as const }));
      const sample = vi.fn(() => null);
      const history = new WatchdogHistoryLog(db), bus = new EventBus(db);
      const emitted = vi.fn(); bus.subscribe(emitted);
      let time = Date.parse("2026-12-24T10:00:00Z");
      const engine = new WatchdogPolicyEngine({ jobsRepo: jobs, historyLog: history, eventBus: bus, now: () => new Date(time),
        resolveTargetGeneration: session => resolveAddressedOccupantGeneration(db, sessions, session),
        resolveLastRecordedTargetGeneration: session => resolveAddressedLastRecordedGeneration(db, session),
        targetNameCarried: session => watchdogTargetNameCarried(db, sessions, session), resolveContextUsage: sample, deliver,
        additionalPolicies: [makeContextUsageThresholdPolicy({ measure })] });
      expect((await engine.evaluate(job)).outcome).toMatchObject({ action: "skip", reason: "occupant_generation_unresolved" });
      expect(measure).not.toHaveBeenCalled();
      expect(deliver).not.toHaveBeenCalled();
      expect(jobs.getByIdOrThrow(job.jobId)).toMatchObject({ state: "active", lastFiredGeneration: null, lastFireAt: null });
      expect(history.listForJob(job.jobId)).toHaveLength(1);
      expect(emitted).toHaveBeenCalledOnce();
      for (let tick = 0; tick < 100; tick++) {
        time += 60_000;
        expect(await engine.evaluate(jobs.getByIdOrThrow(job.jobId))).toMatchObject({
          outcome: { action: "skip", reason: "occupant_generation_unresolved" }, history: null, meaningful: false });
      }
      expect(history.listForJob(job.jobId)).toHaveLength(1);
      expect(db.prepare("SELECT count(*) AS n FROM events WHERE type='watchdog.evaluation_skipped'").get()).toEqual({ n: 1 });
      expect(emitted).toHaveBeenCalledOnce();
      db.exec("DROP TRIGGER reject_tenure");
      resume();
      expect((await engine.evaluate(jobs.getByIdOrThrow(job.jobId))).outcome.action).toBe("send");
      expect(measure).toHaveBeenCalledOnce();
      expect(deliver).toHaveBeenCalledOnce();
      expect(sample).not.toHaveBeenCalled();
      expect(jobs.getByIdOrThrow(job.jobId).lastFiredGeneration).toBe(generation(node.id));
      expect(jobs.getByIdOrThrow(job.jobId).lastFiredGeneration).not.toBe(predecessor);
      expect((await engine.evaluate(jobs.getByIdOrThrow(job.jobId))).outcome.action).toBe("skip");
      expect(measure).toHaveBeenCalledOnce();
    } finally { db.close(); }
  });

  it.each(["external", "ambiguous"] as const)("ends an archived %s watch without a selected node", async kind => {
    const { db, rigs, sessions, start } = seed();
    try {
      const rig = rigs.createRig("seat-rig");
      const node = rigs.addNode(rig.id, "dev.impl", { runtime: "codex" });
      const name = kind === "external" ? "work-term@seat-rig" : SEAT;
      if (kind === "external") {
        sessions.updateStatus(sessions.registerSession(node.id, name).id, "running");
        sessions.updateBinding(node.id, { attachmentType: "external_cli", externalSessionName: name });
      } else start(node.id);
      expect(resolveAddressedOccupantGeneration(db, sessions, name)).not.toBeNull();
      rigs.archiveRig(rig.id);
      if (kind === "ambiguous") {
        const next = rigs.createRig("seat-rig");
        const replacement = rigs.addNode(next.id, "dev.impl", { runtime: "codex" });
        start(replacement.id);
        rigs.archiveRig(next.id);
      }
      expect(resolveGuardTarget(db, name)).toBeNull();
      expect(resolveAddressedOccupantGeneration(db, sessions, name)).toBeNull();
      const jobs = new WatchdogJobsRepository(db), history = new WatchdogHistoryLog(db), bus = new EventBus(db);
      const deliver = vi.fn(async () => ({ status: "ok" as const }));
      const job = jobs.register({ policy: "context-usage-threshold", targetSession: name, intervalSeconds: 60,
        registeredBySession: "ops@test", thresholdTokens: 1, specYaml: "message: Context threshold\n" });
      const engine = new WatchdogPolicyEngine({ jobsRepo: jobs, historyLog: history, eventBus: bus, deliver,
        resolveTargetGeneration: session => resolveAddressedOccupantGeneration(db, sessions, session),
        targetNameCarried: session => watchdogTargetNameCarried(db, sessions, session) });
      expect((await engine.evaluate(job)).outcome).toMatchObject({ action: "terminal", reason: "occupant_generation_unresolved" });
      expect(jobs.getByIdOrThrow(job.jobId).state).toBe("terminal");
      const rows = history.listForJob(job.jobId);
      await engine.evaluate(jobs.getByIdOrThrow(job.jobId));
      expect(history.listForJob(job.jobId)).toEqual(rows);
      expect(deliver).not.toHaveBeenCalled();
    } finally { db.close(); }
  });
});
