// #4713 — a seat removed from a rig that stays up (rig remove, pod shrink) takes its skill storage
// (<openrig home>/state/seats/<rig>/<seat>/) with it, under the rule `rig down --delete` uses: only once its consumer is
// confirmed stopped, and an edited file is kept and named. Fake tmux only.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { PodRepository } from "../src/domain/pod-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { DiscoveryRepository } from "../src/domain/discovery-repository.js";
import { RigLifecycleService } from "../src/domain/rig-lifecycle-service.js";
import { ensureSeatSkillPlugin, recordSeatSkillWrite, seatSkillPaths } from "../src/domain/seat-skill-storage.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";

describe("#4713 a removed seat's skill storage", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let killSession: ReturnType<typeof vi.fn>;
  let lifecycle: RigLifecycleService;
  let src: string;

  beforeEach(() => {
    db = createFullTestDb();
    rigRepo = new RigRepository(db);
    sessionRegistry = new SessionRegistry(db);
    const eventBus = new EventBus(db);
    killSession = vi.fn(async () => ({ ok: true as const }));
    lifecycle = new RigLifecycleService({
      db, rigRepo, sessionRegistry, discoveryRepo: new DiscoveryRepository(db), eventBus,
      queueRepo: new QueueRepository(db, eventBus, { validateRig: () => true }),
      tmuxAdapter: { killSession } as unknown as TmuxAdapter,
    });
    src = fs.mkdtempSync(path.join(os.tmpdir(), "removed-seat-skills-"));
  });
  afterEach(() => {
    db.close();
    fs.rmSync(src, { recursive: true, force: true });
  });

  /** A running Claude seat whose storage holds one skill OpenRig recorded writing. */
  function seat(rigId: string, logicalId: string, opts: { podId?: string } = {}) {
    const node = rigRepo.addNode(rigId, logicalId, { runtime: "claude-code", ...(opts.podId ? { podId: opts.podId } : {}) });
    const name = `${logicalId.replace(".", "-")}@${rigId}`;
    sessionRegistry.updateStatus(sessionRegistry.registerSession(node.id, name).id, "running");
    sessionRegistry.updateBinding(node.id, { tmuxSession: name });
    const paths = seatSkillPaths({ rigId, logicalId, runtime: "claude-code" });
    ensureSeatSkillPlugin(paths);
    const source = path.join(src, logicalId, "queue-handoff", "SKILL.md");
    const dest = path.join(paths.skillsRoot, "queue-handoff", "SKILL.md");
    for (const file of [source, dest]) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, "skill"); }
    recordSeatSkillWrite(paths.skillsRoot, dest, source, "skill");
    return { paths, dest, seatDir: path.dirname(paths.root) };
  }

  it("rig remove takes the removed seat's folder and leaves the rig's other seats alone", async () => {
    const rig = rigRepo.createRig("busy-rig");
    const removed = seat(rig.id, "dev.task1");
    const stays = seat(rig.id, "dev.lead");

    const result = await lifecycle.removeNode(rig.id, "dev.task1");

    expect(result).toMatchObject({ ok: true, sessionsKilled: 1 });
    expect(result.ok && "keptSkills" in result).toBe(false);
    expect(fs.existsSync(removed.seatDir)).toBe(false);
    expect(fs.existsSync(stays.dest)).toBe(true);
    expect(fs.existsSync(stays.paths.manifestPath) || fs.existsSync(stays.paths.projectionsPath)).toBe(true);
  });

  it("keeps and names a file someone edited", async () => {
    const rig = rigRepo.createRig("edited-rig");
    const removed = seat(rig.id, "dev.task1");
    fs.writeFileSync(removed.dest, "someone's edit");

    const result = await lifecycle.removeNode(rig.id, "dev.task1");

    expect(result).toMatchObject({ ok: true, keptSkills: [removed.dest] });
    expect(fs.readFileSync(removed.dest, "utf8")).toBe("someone's edit");
  });

  it("keeps the storage when the seat's session isn't confirmed stopped", async () => {
    const rig = rigRepo.createRig("kept-rig");
    const removed = seat(rig.id, "dev.task1");
    sessionRegistry.updateBinding(rigRepo.getRig(rig.id)!.nodes[0]!.id, { attachmentType: "external_cli", externalSessionName: "ext" });

    const result = await lifecycle.removeNode(rig.id, "dev.task1");

    expect(result).toMatchObject({ ok: true, sessionsKilled: 0 });
    // keptSkills holds paths only, as rig down's does; why the storage was kept whole is its own field.
    expect(result.ok && "keptSkills" in result).toBe(false);
    expect(result.ok && result.skillWarnings).toEqual([expect.stringContaining("Seat skills for dev.task1 kept")]);
    expect(fs.existsSync(removed.dest)).toBe(true);
  });

  it("pod shrink keeps paths in each member's keptSkills and reasons in its skillWarnings", async () => {
    const rig = rigRepo.createRig("shrink-kept-rig");
    const pod = new PodRepository(db).createPod(rig.id, "crew", "Crew");
    const edited = seat(rig.id, "crew.a", { podId: pod.id });
    const held = seat(rig.id, "crew.b", { podId: pod.id });
    fs.writeFileSync(edited.dest, "someone's edit");
    const heldNode = rigRepo.getRig(rig.id)!.nodes.find((node) => node.logicalId === "crew.b")!;
    sessionRegistry.updateBinding(heldNode.id, { attachmentType: "external_cli", externalSessionName: "ext" });

    const result = await lifecycle.shrinkPod(rig.id, pod.id);

    expect(result).toMatchObject({ ok: true, status: "ok", removedLogicalIds: ["crew.a", "crew.b"] });
    const nodes = result.ok ? result.nodes : [];
    const a = nodes.find((node) => node.logicalId === "crew.a")!;
    const b = nodes.find((node) => node.logicalId === "crew.b")!;
    expect(a.keptSkills).toEqual([edited.dest]);
    expect("skillWarnings" in a).toBe(false);
    expect("keptSkills" in b).toBe(false);
    expect(b.skillWarnings).toEqual([expect.stringContaining("Seat skills for crew.b kept")]);
    for (const file of nodes.flatMap((node) => node.keptSkills ?? [])) expect(path.isAbsolute(file)).toBe(true);
    expect(fs.existsSync(held.dest)).toBe(true);
  });

  it("pod shrink takes each removed member's folder", async () => {
    const rig = rigRepo.createRig("shrink-rig");
    const pod = new PodRepository(db).createPod(rig.id, "crew", "Crew");
    const members = [seat(rig.id, "crew.a", { podId: pod.id }), seat(rig.id, "crew.b", { podId: pod.id })];

    const result = await lifecycle.shrinkPod(rig.id, pod.id);

    expect(result).toMatchObject({ ok: true, status: "ok", removedLogicalIds: ["crew.a", "crew.b"] });
    for (const member of members) expect(fs.existsSync(member.seatDir)).toBe(false);
  });
});
