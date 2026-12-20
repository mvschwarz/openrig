// #5140 — a dotted logical seat named as logical.id@rig: seat status finds it, so the delivery guard (held messages,
// typing guard, wake window) resolves it to the same seat. The identity and history checks still apply.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SeatStatusService } from "../src/domain/seat-status-service.js";
import { resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";

const RIG = "kernel";
const DOTTED = `operator.agent@${RIG}`;
const SESSION = `operator-agent@${RIG}`;

describe("#5140 guard target by logical.id@rig", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessions: SessionRegistry;

  function seat(rigName: string, logicalId: string, name: string) {
    const rig = rigRepo.createRig(rigName);
    const node = rigRepo.addNode(rig.id, logicalId, { role: "agent", runtime: "claude-code" });
    const session = sessions.registerSession(node.id, name);
    sessions.updateStatus(session.id, "running");
    sessions.updateBinding(node.id, { tmuxSession: name });
    return { rigId: rig.id, nodeId: node.id };
  }

  beforeEach(() => {
    db = createFullTestDb();
    rigRepo = new RigRepository(db);
    sessions = new SessionRegistry(db);
  });
  afterEach(() => db.close());

  it("resolves the seat that seat status finds for logical.id@rig", () => {
    const live = seat(RIG, "operator.agent", SESSION);

    const status = new SeatStatusService({ rigRepo }).getStatus(DOTTED);
    expect(status.ok && status.status.rig_id).toBe(live.rigId);
    expect(resolveGuardTarget(db, DOTTED)).toMatchObject({ nodeId: live.nodeId, session: SESSION });
    expect(resolveGuardTarget(db, SESSION)).toMatchObject({ nodeId: live.nodeId, session: SESSION });
  });

  it("control: the rig must match", () => {
    seat(RIG, "operator.agent", SESSION);
    expect(resolveGuardTarget(db, "operator.agent@other")).toBeNull();
  });

  it("control: the same logical ID in two unarchived rigs of that name stays unresolved", () => {
    seat(RIG, "operator.agent", SESSION);
    const twin = rigRepo.createRig(RIG);
    rigRepo.addNode(twin.id, "operator.agent", { role: "agent", runtime: "claude-code" });
    expect(resolveGuardTarget(db, DOTTED)).toBeNull();
  });

  it("control: a seat whose tmux session holds the exact dotted spelling keeps it, as delivery and status do", () => {
    seat(RIG, "operator.agent", SESSION);
    const holder = seat("elsewhere", "other.seat", DOTTED);
    expect(resolveGuardTarget(db, DOTTED)).toMatchObject({ nodeId: holder.nodeId, session: DOTTED });
  });
});
