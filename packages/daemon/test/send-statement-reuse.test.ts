import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

describe("send statement reuse", () => {
  let db: Database.Database;
  let registry: SessionRegistry;
  let transport: SessionTransport;
  let nodeId: string;
  let sendText: ReturnType<typeof vi.fn>;
  let sendKeys: ReturnType<typeof vi.fn>;
  const sessionName = "dev-impl@send-reuse";

  beforeEach(() => {
    db = cloneAllMigrationsTestDb();
    const repo = new RigRepository(db);
    registry = new SessionRegistry(db);
    const rig = repo.createRig("send-reuse");
    nodeId = repo.addNode(rig.id, "dev.impl", { runtime: "claude-code" }).id;
    const session = registry.registerSession(nodeId, sessionName);
    registry.updateStatus(session.id, "running");
    registry.updateBinding(nodeId, { tmuxSession: sessionName, tmuxPane: "%1" });
    sendText = vi.fn(async () => ({ ok: true }));
    sendKeys = vi.fn(async () => ({ ok: true }));
    const tmux = {
      deliveryGuard: new SeatDeliveryGuard(db, name => resolveGuardTarget(db, name)),
      hasSession: async () => true,
      probeSession: async () => ({ state: "present" }),
      sendText, sendKeys,
      capturePaneContent: async () => "idle prompt\n❯ ",
      listPanes: async () => [],
      getPanePid: async () => null,
      getPaneCommand: async () => null,
      isPaneInMode: async () => false,
    } as unknown as TmuxAdapter;
    transport = new SessionTransport({ db, rigRepo: repo, sessionRegistry: registry, tmuxAdapter: tmux, sleep: async () => {} });
  });

  afterEach(() => { vi.restoreAllMocks(); db.close(); });

  it("compiles the repeated guard and metadata reads once while still executing each send", async () => {
    const prepare = vi.spyOn(db, "prepare");
    for (let i = 0; i < 3; i++) {
      const result = await transport.send(sessionName, `message ${i}`);
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
    }
    expect(sendText).toHaveBeenCalledTimes(3);
    expect(sendKeys).toHaveBeenCalledTimes(3);
    const sql = prepare.mock.calls.map(([text]) => String(text));
    expect(sql.filter(text => text.includes("AS physicalName"))).toHaveLength(1);
    expect(sql.filter(text => text.includes("AS binding_session"))).toHaveLength(1);
  });

  it("reads a changed binding after paste and withholds Enter even after warming the statements", async () => {
    const first = await transport.send(sessionName, "first message");
    expect(first, JSON.stringify(first)).toMatchObject({ ok: true });
    sendKeys.mockClear();
    sendText.mockImplementationOnce(async () => {
      registry.updateBinding(nodeId, { tmuxSession: sessionName, tmuxPane: "%2" });
      return { ok: true };
    });
    const result = await transport.send(sessionName, "second message");
    expect(result).toMatchObject({ ok: false, sent: true, reason: "target_runtime_conflict" });
    expect(sendKeys).not.toHaveBeenCalled();
    expect(resolveGuardTarget(db, sessionName)).toMatchObject({ nodeId, pane: "%2" });
  });
});
