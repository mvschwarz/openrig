// A freshly launched Claude seat's SessionStart waiter arms before OpenRig has typed the seat's startup input. Until that
// startup turn has ended, the bridge doesn't count the seat as idle: a queued wake (a carried network request's handoff, say)
// isn't handed to Claude beside or inside the startup prompt, where it arrived as one message with "identity-only startup …
// not assignments" and was declined. It goes at the startup turn's Stop instead. A seat whose startup is done reads idle at
// SessionStart, as before. The identity-only ask also says OpenRig's own queue notices are real work.
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventBus } from "../src/domain/event-bus.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { HookBridge } from "../src/domain/hook-bridge.js";
import { IDENTITY_ONLY_STARTUP_ASK } from "../src/domain/startup-first-input.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

describe("a seat's startup turn and the hook bridge", () => {
  let db: Database.Database;
  let bridge: HookBridge;
  let nodeId: string;
  let rigId: string;
  const session = "desk-lead@adv";
  const occupant = "gen-1";

  beforeEach(() => {
    db = cloneAllMigrationsTestDb();
    const repo = new RigRepository(db);
    rigId = repo.createRig("adv").id;
    nodeId = repo.addNode(rigId, "desk.lead", { runtime: "claude-code" }).id;
    bridge = new HookBridge(db, { now: () => Date.parse("2026-12-28T06:36:00Z"), version: () => "2.1.322", holds: () => false });
    bridge.setPreference(nodeId, true, "human@adv", "wake at turn boundaries");
  });
  afterEach(() => db.close());

  const startup = (type: "node.startup_pending" | "node.startup_ready" | "node.startup_failed", extra: Record<string, unknown> = {}) =>
    new EventBus(db).emit({ type, rigId, nodeId, ...extra } as never);
  const queue = (text: string, id: string) =>
    bridge.deposit({ nodeId, session, occupant, pane: "%1" }, session, text, { actorSession: "daemon@kernel" }, [id]);

  it("a wake queued while the seat's startup is pending isn't handed over at SessionStart; it goes at the startup turn's Stop", () => {
    startup("node.startup_pending");
    const first = bridge.arm({ nodeId, sessionName: session, generation: occupant, hookEvent: "SessionStart" });
    queue("Queue handoff: the carried request - check your queue.", "w1");
    expect(bridge.poll(nodeId, first.armId)).toEqual({ action: "wait" });
    // OpenRig types the identity-only startup input; Claude reports it as a prompt, and the startup completes.
    bridge.turnStarted(nodeId, occupant);
    startup("node.startup_ready", { inputSent: true });
    expect(bridge.poll(nodeId, first.armId)).toEqual({ action: "wait" });
    // The startup turn ends: its Stop re-arms the waiter at a real boundary, and the wake goes now, as its own turn.
    const after = bridge.arm({ nodeId, sessionName: session, generation: occupant, hookEvent: "Stop" });
    expect(bridge.poll(nodeId, after.armId)).toMatchObject({ action: "deliver", messages: [{ outboxId: "w1" }] });
  });

  it("an exact resume types no startup input: once its startup is ready and says so, a queued wake goes at once", () => {
    startup("node.startup_pending");
    const { armId } = bridge.arm({ nodeId, sessionName: session, generation: occupant, hookEvent: "SessionStart" });
    queue("Queue handoff: check your queue.", "w1");
    expect(bridge.poll(nodeId, armId)).toEqual({ action: "wait" });
    // The resume completes having typed nothing: no turnStarted, no Stop. The seat is idle at its SessionStart after all.
    startup("node.startup_ready", { inputSent: false });
    expect(bridge.poll(nodeId, armId)).toMatchObject({ action: "deliver", messages: [{ outboxId: "w1" }] });
  });

  it("a fresh startup that typed its input keeps the wait even when its prompt report never arrived; its turn's Stop delivers", () => {
    startup("node.startup_pending");
    const first = bridge.arm({ nodeId, sessionName: session, generation: occupant, hookEvent: "SessionStart" });
    queue("Queue handoff: check your queue.", "w1");
    // The identity-only input is typed, but the UserPromptSubmit report is lost: no turnStarted. Startup still says it typed.
    startup("node.startup_ready", { inputSent: true });
    expect(bridge.poll(nodeId, first.armId)).toEqual({ action: "wait" });
    const after = bridge.arm({ nodeId, sessionName: session, generation: occupant, hookEvent: "Stop" });
    expect(bridge.poll(nodeId, after.armId)).toMatchObject({ action: "deliver", messages: [{ outboxId: "w1" }] });
  });

  it("a startup that failed, or whose ready doesn't say whether it typed, keeps the wait (the turn bound is the backstop)", () => {
    startup("node.startup_pending");
    const { armId } = bridge.arm({ nodeId, sessionName: session, generation: occupant, hookEvent: "SessionStart" });
    queue("Queue handoff: check your queue.", "w1");
    startup("node.startup_failed");
    expect(bridge.poll(nodeId, armId)).toEqual({ action: "wait" });
    startup("node.startup_ready");
    expect(bridge.poll(nodeId, armId)).toEqual({ action: "wait" });
  });

  it("a seat whose startup is done is idle at SessionStart, as before", () => {
    startup("node.startup_pending");
    startup("node.startup_ready");
    const { armId } = bridge.arm({ nodeId, sessionName: session, generation: occupant, hookEvent: "SessionStart" });
    queue("Queue handoff: check your queue.", "w1");
    expect(bridge.poll(nodeId, armId)).toMatchObject({ action: "deliver", messages: [{ outboxId: "w1" }] });
  });

  it("a seat with no startup recorded (never started by OpenRig) is idle at SessionStart, as before", () => {
    const { armId } = bridge.arm({ nodeId, sessionName: session, generation: occupant, hookEvent: "SessionStart" });
    queue("Queue handoff: check your queue.", "w1");
    expect(bridge.poll(nodeId, armId)).toMatchObject({ action: "deliver" });
  });

  it("the identity-only startup ask says OpenRig's queue notices are real work, not just what isn't an assignment", () => {
    expect(IDENTITY_ONLY_STARTUP_ASK).toContain("run rig whoami --json and reply with your identity and readiness for an assignment");
    expect(IDENTITY_ONLY_STARTUP_ASK).toMatch(/queue notice/i);
    expect(IDENTITY_ONLY_STARTUP_ASK).toMatch(/real work/i);
  });
});
