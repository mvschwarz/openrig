import { afterEach, describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { AgentActivityStore, latestClaudePermissionMode } from "../src/domain/agent-activity-store.js";

// Status shows the mode a Claude seat actually runs in, read from the seat, not the flags OpenRig
// generated. Claude Code puts its own permission_mode on its hooks ("default" is the mode it labels Manual).
const require = createRequire(import.meta.url);
const relay = require("../assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs") as {
  buildOpenRigPayload: (providerPayload: Record<string, unknown>, env: Record<string, string | undefined>, now?: () => Date, argv?: string[]) => Record<string, unknown> | null;
};
const at = () => new Date("2026-12-08T14:00:00.000Z");
const claudeSeat = { OPENRIG_SESSION_NAME: "dev-build@starter", OPENRIG_NODE_ID: "node-1", OPENRIG_RUNTIME: "claude-code" };

describe("the relay reports Claude's own permission mode", () => {
  it("sends a known mode from a Claude hook, and nothing from another runtime or an unknown value", () => {
    expect(relay.buildOpenRigPayload({ hook_event_name: "UserPromptSubmit", permission_mode: "auto" }, claudeSeat, at))
      .toMatchObject({ hookEvent: "UserPromptSubmit", permissionMode: "auto" });
    expect(relay.buildOpenRigPayload({ hook_event_name: "Stop", permission_mode: "default" }, claudeSeat, at))
      .toMatchObject({ permissionMode: "default" });
    expect(relay.buildOpenRigPayload({ hook_event_name: "Stop", permission_mode: "auto" }, { ...claudeSeat, OPENRIG_RUNTIME: "codex" }, at))
      .not.toHaveProperty("permissionMode");
    expect(relay.buildOpenRigPayload({ hook_event_name: "Stop", permission_mode: "something-else" }, claudeSeat, at))
      .not.toHaveProperty("permissionMode");
  });
});

describe("the daemon keeps the mode a Claude seat's current occupant reported", () => {
  const dbs: ReturnType<typeof createFullTestDb>[] = [];
  afterEach(() => { for (const db of dbs.splice(0)) db.close(); });

  function seat(runtime: "claude-code" | "codex" = "claude-code") {
    const db = createFullTestDb(); dbs.push(db);
    const rigRepo = new RigRepository(db), registry = new SessionRegistry(db);
    const rig = rigRepo.createRig("starter");
    const node = rigRepo.addNode(rig.id, "dev.build", { runtime });
    const sessionName = "dev-build@starter";
    registry.registerSession(node.id, sessionName);
    const store = new AgentActivityStore({ db, eventBus: new EventBus(db) });
    const generation = registry.currentOccupantTenure(node.id)!.generationUuid;
    return { db, node, registry, store, sessionName, generation };
  }

  it("records it on the hook and reads the newest one back", () => {
    const { db, node, store, sessionName, generation } = seat();
    expect(latestClaudePermissionMode(db, node.id)).toBeNull();
    const first = store.recordHookEvent({ sessionName, runtime: "claude-code", hookEvent: "UserPromptSubmit", generation,
      occurredAt: "2026-12-08T14:00:00.000Z", permissionMode: "auto" });
    expect(first).toMatchObject({ ok: true, activity: { claudePermissionMode: "auto" } });
    expect(latestClaudePermissionMode(db, node.id)).toEqual({ mode: "auto", observedAt: "2026-12-08T14:00:00.000Z" });
    store.recordHookEvent({ sessionName, runtime: "claude-code", hookEvent: "Stop", generation,
      occurredAt: "2026-12-08T14:01:00.000Z", permissionMode: "default" });
    expect(latestClaudePermissionMode(db, node.id)).toEqual({ mode: "default", observedAt: "2026-12-08T14:01:00.000Z" });
  });

  it("ignores another occupant's report, an unknown value and a Codex seat", () => {
    const claude = seat();
    claude.store.recordHookEvent({ sessionName: claude.sessionName, runtime: "claude-code", hookEvent: "Stop", generation: "a-previous-occupant",
      permissionMode: "auto" });
    claude.store.recordHookEvent({ sessionName: claude.sessionName, runtime: "claude-code", hookEvent: "Stop", generation: claude.generation,
      permissionMode: "something-else" });
    expect(latestClaudePermissionMode(claude.db, claude.node.id)).toBeNull();

    const codex = seat("codex");
    const recorded = codex.store.recordHookEvent({ sessionName: codex.sessionName, runtime: "codex", hookEvent: "Stop", generation: codex.generation,
      permissionMode: "auto" });
    expect(recorded.ok && recorded.activity.claudePermissionMode).toBeFalsy();
    expect(latestClaudePermissionMode(codex.db, codex.node.id)).toBeNull();
  });
});
