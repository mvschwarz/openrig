import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { recordedSeatAddress } from "../src/domain/seat-address-identity.js";
import { pinSlackSeat, slackSeatAddress } from "../src/domain/gateway/slack/seat-identity.js";
import { pendingSeatRenameError, seatRenameRetryCommand } from "../src/domain/seat-rename-paths.js";

describe("recorded name and owner interpretation", () => {
  let db: Database.Database, rigs: RigRepository, sessions: SessionRegistry, nodeId: string;
  const oldName = "dev-maker@names", newName = "build-maker@names";
  beforeEach(() => {
    db = cloneAllMigrationsTestDb(); rigs = new RigRepository(db); sessions = new SessionRegistry(db);
    const rig = rigs.createRig("names"); nodeId = rigs.addNode(rig.id, "build.maker", { runtime: "codex" }).id;
    sessions.markIntentionallyStopped(sessions.registerSession(nodeId, newName).id);
  });
  afterEach(() => db.close());

  it.each([
    { label: "renamed node", renamed: true, gone: false, owner: "known", expected: newName },
    { label: "renamed node gone", renamed: true, gone: true, owner: "known", expected: null },
    { label: "never-renamed node gone", renamed: false, gone: true, owner: "known", expected: oldName },
    { label: "explicit unbound intent at a released name", renamed: true, gone: true, owner: "null", expected: oldName },
    { label: "unattributed released name", renamed: true, gone: true, owner: "absent", expected: null },
    { label: "unattributed ordinary name", renamed: false, gone: true, owner: "absent", expected: oldName },
  ])("$label", ({ renamed, gone, owner, expected }) => {
    if (renamed) db.prepare("INSERT INTO seat_address_releases(node_id,address,rename_id) VALUES (?,?,'fixture')").run(nodeId, oldName);
    if (gone) rigs.deleteNode(nodeId);
    expect(recordedSeatAddress(db, oldName, owner === "known" ? { nodeId } : owner === "null" ? { nodeId: null } : undefined)).toBe(expected);
  });

  it("retains names on a schema without rename records", () => {
    db.exec("DROP TABLE seat_address_releases");
    expect(recordedSeatAddress(db, oldName, { nodeId: "removed" })).toBe(oldName);
  });

  it.each([false, true])("a rename does not reserve its new name forever, node gone=%s", gone => {
    db.prepare("INSERT INTO seat_address_releases(node_id,address,rename_id) VALUES (?,?,'fixture')").run(nodeId, oldName);
    if (gone) rigs.deleteNode(nodeId);
    expect(recordedSeatAddress(db, newName, { nodeId })).toBe(newName);
  });

  it("preserves Slack's unpinned legacy messages while its pinned reader follows the shared rule", () => {
    db.prepare("INSERT INTO seat_address_releases(node_id,address,rename_id) VALUES (?,?,'fixture')").run(nodeId, oldName);
    expect(slackSeatAddress(db, "source", "legacy", oldName)).toBe(oldName);
    pinSlackSeat(db, "source", "pinned", oldName, nodeId);
    expect(slackSeatAddress(db, "source", "pinned", oldName)).toBe(newName);
    rigs.deleteNode(nodeId);
    expect(slackSeatAddress(db, "source", "pinned", oldName)).toBeNull();
    expect(slackSeatAddress(db, "source", "legacy", oldName)).toBe(oldName);
  });

  it("gives admission and removal the complete recorded retry command", () => {
    const input = { source: oldName, to: "build.maker", renameId: "pending-retry", reason: "new role", actor: "owner@names" };
    db.prepare(`INSERT INTO seat_renames(rename_id,node_id,from_logical_id,to_logical_id,from_session,to_session,request_json,result_json,path_moves_pending)
      VALUES (?,?,'dev.maker','build.maker',?,?,?,'{}',1)`).run(input.renameId, nodeId, oldName, newName, JSON.stringify(input));
    const command = "rig seat rename 'dev-maker@names' --to 'build.maker' --rename-id 'pending-retry' --reason 'new role' --operator 'owner@names'";
    expect(seatRenameRetryCommand(input)).toBe(command);
    expect(pendingSeatRenameError(db, nodeId)?.retryCommand).toBe(command);
    expect(() => rigs.deleteNode(nodeId)).toThrow(command);
  });
});
