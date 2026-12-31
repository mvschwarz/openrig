// Two generations of one seat are the same occupant when only no-launch adoptions were registered between them: the rule
// isOccupantContinuedByAdoption applies against the newest tenure, asked of two generations. A launch between them is a
// replacement; a generation the seat never registered is nobody's.
import { describe, expect, it } from "vitest";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";

describe("SessionRegistry.isSameOccupantByAdoption", () => {
  const setup = () => {
    const db = createAllMigrationsTestDb();
    const rigs = new RigRepository(db);
    const node = rigs.addNode(rigs.createRig("team").id, "dev.impl", { runtime: "claude-code" });
    const sessions = new SessionRegistry(db);
    sessions.updateStatus(sessions.registerSession(node.id, "dev-impl@team").id, "running");
    const current = () => sessions.currentOccupantTenure(node.id)!.generationUuid;
    return { db, sessions, nodeId: node.id, current };
  };

  it("adopts between two generations keep them the same occupant, in either order", () => {
    const { db, sessions, nodeId, current } = setup();
    const launched = current();
    sessions.mintOccupantTenure(nodeId, "adopt");
    sessions.mintOccupantTenure(nodeId, "adopt");
    const adopted = current();
    expect(sessions.isSameOccupantByAdoption(nodeId, launched, adopted)).toBe(true);
    expect(sessions.isSameOccupantByAdoption(nodeId, adopted, launched)).toBe(true);
    expect(sessions.isSameOccupantForSession("dev-impl@team", launched, adopted)).toBe(true);
    db.close();
  });

  it("a launch between them is a replacement, and an unregistered generation is nobody's", () => {
    const { db, sessions, nodeId, current } = setup();
    const launched = current();
    sessions.mintOccupantTenure(nodeId, "adopt");
    const adopted = current();
    sessions.mintOccupantTenure(nodeId, "handover");
    const replaced = current();
    expect(sessions.isSameOccupantByAdoption(nodeId, launched, adopted)).toBe(true);
    expect(sessions.isSameOccupantByAdoption(nodeId, launched, replaced)).toBe(false);
    expect(sessions.isSameOccupantByAdoption(nodeId, adopted, replaced)).toBe(false);
    expect(sessions.isSameOccupantByAdoption(nodeId, launched, "never-registered")).toBe(false);
    expect(sessions.isSameOccupantByAdoption(nodeId, "never-registered", "never-registered")).toBe(false);
    expect(sessions.isSameOccupantForSession("nobody@team", launched, adopted)).toBeNull();
    db.close();
  });
});
