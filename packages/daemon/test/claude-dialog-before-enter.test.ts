import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { SessionTransport, writtenFact } from "../src/domain/session-transport.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { EventBus } from "../src/domain/event-bus.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { createFullTestDb } from "./helpers/test-app.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";

// Claude shows a tool's permission dialog once its PreToolUse hooks return, so it can be drawn after an ordinary send's
// readiness check and before that send's Enter. Claude Code 2.1.316 then takes the Enter as the dialog's highlighted
// "Yes". The frames are Claude Code's auto-mode ask dialog (2.1.316 and 2.1.356), captured on a test machine.
const frames = JSON.parse(readFileSync(new URL("./fixtures/claude-permission-auto-mode.json", import.meta.url), "utf8")) as Record<string, string>;
const border = "────────────────────────────────────────────";
const screen = (composer: string) => ["● Bash(echo probe)", "  ⎿  Waiting…", border, composer, border,
  "⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt"].join("\n");
const TEXT = "Ordinary synthetic peer message";

/** A send to a Claude seat whose PreToolUse hook just arrived: the readiness check reads a running tool and an empty input
 *  box, and every read after the paste reads `after`. */
async function sendWhileTyping(after: string, text = TEXT) {
  const db = createFullTestDb();
  try {
    const repo = new RigRepository(db), registry = new SessionRegistry(db), rig = repo.createRig("dialog-enter");
    const node = repo.addNode(rig.id, "worker.a", { runtime: "claude-code", role: "worker" });
    const name = "worker-a@dialog-enter";
    const session = registry.registerSession(node.id, name);
    registry.updateStatus(session.id, "running");
    registry.updateBinding(node.id, { tmuxSession: name });
    const generation = registry.currentOccupantTenure(node.id)!.generationUuid;
    const now = new Date("2026-12-22T17:34:58Z");
    const store = new AgentActivityStore({ db, eventBus: new EventBus(db), now: () => now,
      resolveOccupantGeneration: (id) => registry.currentOccupantTenure(id)?.generationUuid ?? null,
      isRegisteredOccupantGeneration: (id, g) => Boolean(db.prepare(
        "SELECT 1 FROM occupant_tenures WHERE node_id=? AND generation_uuid=?").get(id, g)),
    });
    expect(store.recordHookEvent({ runtime: "claude-code", sessionName: name, hookEvent: "PreToolUse", generation,
      occurredAt: new Date(now.getTime() - 300).toISOString() }).ok).toBe(true);
    let pasted = false;
    const paste = vi.fn(async () => { pasted = true; return { ok: true as const }; });
    const keys = vi.fn(async () => ({ ok: true as const }));
    const capture = vi.fn(async () => pasted ? after : screen("❯ "));
    const adapter = { hasSession: async () => true, probeSession: async () => ({ state: "present" as const }),
      getPaneCommand: async () => "claude", getPanePid: async () => null, listPanes: async () => [],
      hasSessionEnv: async () => false, capturePaneContent: capture, sendText: paste, sendKeys: keys,
    } as unknown as TmuxAdapter;
    const transport = new SessionTransport({ db, rigRepo: repo, sessionRegistry: registry, tmuxAdapter: adapter,
      agentActivityStore: store, now: () => now, sleep: async () => undefined, activityEndpointFile: () => null });
    const result = await transport.send(name, text);
    return { result, pastes: paste.mock.calls.length, enters: keys.mock.calls.filter((c) => JSON.stringify(c).includes("Enter")).length };
  } finally { db.close(); }
}

describe("a dialog drawn while a message is being typed doesn't take its Enter", () => {
  it.each(["2.1.316", "2.1.356"])("Claude %s's ask dialog after the paste: Enter is withheld, and the result says the text was typed", async (version) => {
    const sent = await sendWhileTyping(frames[version]!);
    expect(sent.pastes).toBe(1);
    expect(sent.enters).toBe(0);
    expect(sent.result).toMatchObject({ ok: false, reason: "target_needs_input", inputPhase: "written", sent: true,
      activity: { state: "needs_input", reason: "permission_prompt" } });
    expect(sent.result.error).toMatch(/Enter was not sent: a prompt opened there while the message was being typed/);
    expect(writtenFact(sent.result)).toBe("text_only");
  });

  it("no dialog after the paste: the message, now in the input box, is submitted as before", async () => {
    const sent = await sendWhileTyping(screen(`❯ ${TEXT}`));
    expect(sent.pastes).toBe(1);
    expect(sent.enters).toBe(1);
    expect(sent.result.ok).toBe(true);
  });

  // The input box shows a message whose first line starts "1. " as a numbered row, which reads as a choice: that row is this
  // message, so it's submitted. A long first line shows only its start: wrapped on to the next row, or cut with "…" (or "..."
  // where the evidence of a row past 240 characters is shortened).
  const long = `1. ${"Review the change and the notes beside it ".repeat(8).trim()}`;
  it.each([
    ["a numbered first line", "1. Review the change\n2. Then merge it", "❯ 1. Review the change"],
    ["a long numbered first line, shown cut", `1. ${"Review the change and the notes beside it ".repeat(4)}`, `❯ 1. ${"Review the change and the notes beside it ".repeat(4).slice(0, 60)}…`],
    ["a numbered first line wrapped on to the next row", "1. Review the change and the notes beside it, then merge it\n2. Close the task",
      "❯ 1. Review the change and the notes\n  beside it, then merge it\n  2. Close the task"],
    ["a numbered first line past 240 characters on one wide row", long, `❯ ${long}`],
  ])("%s in the input box is this message, not a picker: it's submitted", async (_name, text, row) => {
    const sent = await sendWhileTyping(screen(row), text);
    expect(sent.pastes).toBe(1);
    expect(sent.enters).toBe(1);
    expect(sent.result.ok).toBe(true);
  });

  it("a numbered choice that isn't this message's text still withholds the Enter", async () => {
    const sent = await sendWhileTyping(screen("❯ 1. Yes, and use auto mode"));
    expect(sent.enters).toBe(0);
    expect(sent.result).toMatchObject({ ok: false, reason: "target_needs_input", inputPhase: "written", activity: { reason: "selection_prompt" } });
  });

  // A short choice whose text only starts this message's first line is still a choice: the Enter would answer it.
  it.each([
    ["1. Yesterday's run failed", "❯ 1. Yes"],
    ["1. Yes, but check the logs first", "❯ 1. Yes"],
  ])("a message starting %j, with the choice %j drawn, still withholds the Enter", async (text, row) => {
    const sent = await sendWhileTyping(screen(`${row}\n  2. No`), text);
    expect(sent.pastes).toBe(1);
    expect(sent.enters).toBe(0);
    expect(sent.result).toMatchObject({ ok: false, reason: "target_needs_input", inputPhase: "written", activity: { reason: "selection_prompt" } });
  });
});
