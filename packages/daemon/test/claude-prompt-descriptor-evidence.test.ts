// A Claude seat waiting at a permission prompt names what it asks about with the constant descriptor its PermissionRequest
// already left (#2562: "Bash: npm [arguments hidden]", "Bash: details withheld", "Tool: Write"), never the command itself, so
// Studio's prompt card can say "<agent> asks to run npm". Only an open
// request from this occupant counts; anything else keeps the plain "permission_prompt".
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";

const NOW = new Date("2026-12-08T06:00:00.000Z");

describe("a Claude seat's permission prompt names its request's descriptor", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessions: SessionRegistry;
  let store: AgentActivityStore;
  let rigId: string;

  beforeEach(() => {
    db = createFullTestDb();
    rigRepo = new RigRepository(db);
    sessions = new SessionRegistry(db);
    rigId = rigRepo.createRig("test-rig").id;
    store = new AgentActivityStore({ db, eventBus: new EventBus(db), now: () => NOW,
      resolveOccupantGeneration: () => "g1", isRegisteredOccupantGeneration: () => true } as never);
  });
  afterEach(() => db.close());

  function seat(runtime: "claude-code" | "codex", logical: string, sessionName: string) {
    const node = rigRepo.addNode(rigId, logical, { runtime });
    const session = sessions.registerSession(node.id, sessionName);
    sessions.updateStatus(session.id, "running");
    sessions.updateBinding(node.id, { tmuxSession: sessionName, attachmentType: "tmux" });
    return { nodeId: node.id, sessionName };
  }
  const request = (s: { nodeId: string; sessionName: string }, command: string, completed = false, at = "2026-12-08T05:59:00.000Z") =>
    store.observePermissionStop({ ...s, generation: "g1", actor: null, at, command, completed });
  const prompt = (s: { sessionName: string }, hookEvent: string, subtype: string | null, runtime = "claude-code") =>
    store.recordHookEvent({ runtime, sessionName: s.sessionName, hookEvent, subtype, occurredAt: "2026-12-08T05:59:30.000Z", generation: "g1" });
  const latest = (s: { nodeId: string; sessionName: string }) => store.getLatestForNode({ nodeId: s.nodeId, sessionName: s.sessionName, now: NOW });

  it("the notification and the on-screen confirmation carry the open request's descriptor, as a permission prompt", () => {
    const s = seat("claude-code", "dev.build", "dev-build@test-rig");
    request(s, "Bash: npm [arguments hidden]");
    prompt(s, "Notification", "permission_prompt");
    expect(latest(s)).toMatchObject({ state: "needs_input", reason: "permission_prompt", evidence: "Bash: npm [arguments hidden]" });
    prompt(s, "PermissionPromptConfirmed", null);
    expect(latest(s)).toMatchObject({ state: "needs_input", reason: "permission_prompt", evidence: "Bash: npm [arguments hidden]" });
  });

  it("a withheld command stays withheld, and a request already completed or never seen names nothing", () => {
    const withheld = seat("claude-code", "dev.build", "dev-build@test-rig");
    request(withheld, "Bash: details withheld");
    prompt(withheld, "Notification", "permission_prompt");
    expect(latest(withheld)).toMatchObject({ evidence: "Bash: details withheld" });
    const done = seat("claude-code", "dev.review", "dev-review@test-rig");
    request(done, "Bash: git [arguments hidden]");
    request(done, "Bash: git [arguments hidden]", true, "2026-12-08T05:59:10.000Z");
    prompt(done, "Notification", "permission_prompt");
    expect(latest(done)).toMatchObject({ state: "needs_input", evidence: "permission_prompt" });
    const unseen = seat("claude-code", "dev.lead", "dev-lead@test-rig");
    prompt(unseen, "Notification", "permission_prompt");
    expect(latest(unseen)).toMatchObject({ state: "needs_input", evidence: "permission_prompt" });
  });

  it("other readings and a Codex seat are unchanged", () => {
    const s = seat("claude-code", "dev.build", "dev-build@test-rig");
    request(s, "Bash: npm [arguments hidden]");
    prompt(s, "Notification", "idle_prompt");
    expect(latest(s)).toMatchObject({ state: "idle", evidence: "idle_prompt" });
    const codex = seat("codex", "dev.qa", "dev-qa@test-rig");
    prompt(codex, "Notification", "permission_prompt", "codex");
    expect(latest(codex)).toMatchObject({ state: "needs_input", evidence: "permission_prompt" });
  });
});
