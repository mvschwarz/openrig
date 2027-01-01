import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { ProviderHoldsStore, providerHoldReader } from "../src/domain/wake-records.js";
import { createFullTestDb } from "./helpers/test-app.js";

// What the network is told about a seat's provider hold, through the adapter the daemon wires (startup.ts): the hold store read for the
// seat's current occupant as the session registry names it. A clear (null) goes only when Core can say so; when it can't (the occupant
// can't be named, or an in-date hold names no occupant), the seat reads "unknown" and is left out of the map. Local wakes are unchanged.
describe("the provider hold a seat's network is told", () => {
  let db: Database.Database;
  let registry: SessionRegistry;
  let holds: ProviderHoldsStore;
  let warn: ReturnType<typeof vi.spyOn>;
  const now = new Date("2027-01-01T10:00:00Z");
  const read = () => providerHoldReader(holds, (nodeId) => registry.currentOccupantTenure(nodeId)?.generationUuid ?? null)("node-1", now);
  const hold = (generation: string | null, holdUntil = "2027-01-01T15:00:00Z") => holds.hold({
    seat: { nodeId: "node-1", generation, sessionName: "r01-dev1-impl" }, kind: "usage_limit", source: "claude-hook",
    observedAt: new Date("2027-01-01T09:59:00Z"), holdUntil: new Date(holdUntil), resetStated: true }, new Date("2027-01-01T09:59:01Z"));
  beforeEach(() => {
    db = createFullTestDb();
    registry = new SessionRegistry(db);
    holds = new ProviderHoldsStore(db);
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-1', 'test-rig')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, role, runtime) VALUES ('node-1', 'rig-1', 'dev1-impl', 'worker', 'claude-code')").run();
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => { warn.mockRestore(); db.close(); });

  it("a known occupant with no hold: an explicit clear", () => {
    registry.registerSession("node-1", "r01-dev1-impl");
    expect(read()).toBeNull();
  });

  it("a known occupant's hold in force: that hold", () => {
    registry.registerSession("node-1", "r01-dev1-impl");
    hold(registry.currentOccupantTenure("node-1")!.generationUuid);
    expect(read()).toMatchObject({ kind: "usage_limit", until: "2027-01-01T15:00:00.000Z", resetStated: true });
  });

  it("a confirmed new occupant doesn't take its predecessor's hold: a clear", () => {
    registry.registerSession("node-1", "r01-dev1-impl");
    hold(registry.currentOccupantTenure("node-1")!.generationUuid);
    registry.registerSession("node-1", "r01-dev1-impl", "fresh");
    expect(registry.currentOccupantTenure("node-1")).not.toBeNull();
    expect(read()).toBeNull();
  });

  it("an occupant the registry can't name (its tenure mint failed): unknown, never a clear", () => {
    registry.registerSession("node-1", "r01-dev1-impl");
    db.exec("CREATE TRIGGER fail_mint BEFORE INSERT ON occupant_tenures BEGIN SELECT RAISE(ABORT, 'mint refused'); END;");
    registry.registerSession("node-1", "r01-dev1-impl", "fresh");
    expect(registry.currentOccupantTenure("node-1")).toBeNull();
    // Red before: null, which the network reads as an explicit clear.
    expect(read()).toBe("unknown");
    // With a hold on record too: still unknown.
    hold(null);
    expect(read()).toBe("unknown");
  });

  it("an in-date hold whose occupant couldn't be told: unknown, never a clear; once past its date, a clear", () => {
    registry.registerSession("node-1", "r01-dev1-impl");
    hold(null, "2027-01-01T11:00:00Z");
    // Red before: null. The local wake decision still doesn't hold the seat for it (unknown never suppresses a wake).
    expect(read()).toBe("unknown");
    expect(holds.active({ nodeId: "node-1", generation: registry.currentOccupantTenure("node-1")!.generationUuid, sessionName: "r01-dev1-impl" }, now)).toBeNull();
    expect(providerHoldReader(holds, () => registry.currentOccupantTenure("node-1")!.generationUuid)("node-1", new Date("2027-01-01T11:00:01Z"))).toBeNull();
  });
});
