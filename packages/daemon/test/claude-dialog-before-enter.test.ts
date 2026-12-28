import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { SessionTransport, writtenFact, type SendOpts } from "../src/domain/session-transport.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { EventBus } from "../src/domain/event-bus.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { createFullTestDb } from "./helpers/test-app.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";

// Claude shows a tool's permission dialog once its PreToolUse hooks return, so it can be drawn after an ordinary send's
// readiness check and before that send's Enter. Claude Code 2.1.316 draws it in place of the input box and takes the Enter
// as the dialog's highlighted "Yes". 2.1.356 keeps the box, with the typed text, under the dialog, and queues the message.
// The frames are Claude Code's own screens, captured on a test machine: its auto-mode ask dialog with no input box drawn
// (2.1.316 and 2.1.356), and 2.1.356 just after a paste (claude-2.1.356-typed-under-dialog.json).
const frames = JSON.parse(readFileSync(new URL("./fixtures/claude-permission-auto-mode.json", import.meta.url), "utf8")) as Record<string, string>;
const border = "────────────────────────────────────────────";
const screen = (composer: string) => ["● Bash(echo probe)", "  ⎿  Waiting…", border, composer, border,
  "⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt"].join("\n");
const TEXT = "Ordinary synthetic peer message";
const typed = JSON.parse(readFileSync(new URL("./fixtures/claude-2.1.356-typed-under-dialog.json", import.meta.url), "utf8")) as
  Record<string, { text: string; screen: string }>;

/** A send to a Claude seat whose PreToolUse hook just arrived (or another hook): the readiness check reads a running tool
 *  and an empty input box, and every read after the paste reads `after`. `rebindOnRead` binds the seat to another pane
 *  while a read after the paste is under way. */
async function sendWhileTyping(after: string, text = TEXT, hookEvent = "PreToolUse",
  { opts, rebindOnRead = false }: { opts?: SendOpts; rebindOnRead?: boolean } = {}) {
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
    expect(store.recordHookEvent({ runtime: "claude-code", sessionName: name, hookEvent, generation,
      occurredAt: new Date(now.getTime() - 300).toISOString() }).ok).toBe(true);
    let pasted = false;
    const paste = vi.fn(async () => { pasted = true; return { ok: true as const }; });
    const keys = vi.fn(async () => ({ ok: true as const }));
    let readsAfterPaste = 0;
    const capture = vi.fn(async () => {
      if (pasted) {
        readsAfterPaste++;
        if (rebindOnRead) registry.updateBinding(node.id, { tmuxSession: name, tmuxPane: "%2" });
      }
      return pasted ? after : screen("❯ ");
    });
    const adapter = { hasSession: async () => true, probeSession: async () => ({ state: "present" as const }),
      getPaneCommand: async () => "claude", getPanePid: async () => null, listPanes: async () => [],
      hasSessionEnv: async () => false, capturePaneContent: capture, sendText: paste, sendKeys: keys,
    } as unknown as TmuxAdapter;
    const transport = new SessionTransport({ db, rigRepo: repo, sessionRegistry: registry, tmuxAdapter: adapter,
      agentActivityStore: store, now: () => now, sleep: async () => undefined, activityEndpointFile: () => null });
    const result = await transport.send(name, text, opts);
    return { result, pastes: paste.mock.calls.length, enters: keys.mock.calls.filter((c) => JSON.stringify(c).includes("Enter")).length,
      readsAfterPaste };
  } finally { db.close(); }
}

describe("a dialog drawn while a message is being typed doesn't take its Enter", () => {
  it.each(["2.1.316", "2.1.356"])("Claude %s's ask dialog with no input box under it after the paste: Enter is withheld, and the result says the text was typed", async (version) => {
    const sent = await sendWhileTyping(frames[version]!);
    expect(sent.pastes).toBe(1);
    expect(sent.enters).toBe(0);
    expect(sent.result).toMatchObject({ ok: false, reason: "target_needs_input", inputPhase: "written", sent: true,
      activity: { state: "needs_input", reason: "permission_prompt" } });
    expect(sent.result.error).toMatch(/Enter was not sent: a prompt opened there while the message was being typed/);
    expect(writtenFact(sent.result)).toBe("text_only");
  });

  // Claude Code 2.1.356's own screens just after the paste: the input box at the bottom holds the message, so the Enter goes
  // there (under a dialog, Claude queues the message and the dialog stays open). Prompt-like words above the box, or in the
  // message itself, are not a dialog.
  it.each([
    ["a permission dialog drawn over the typed message", "dialogOverText"],
    ["a permission dialog drawn before the paste", "dialogThenPasted"],
    ["a busy seat and a one-line message asking \"do you want to run…\"", "phrase"],
    ["a busy seat and a message quoting another seat's \"❯ 1. Yes\" choice", "quoted"],
    ["a busy seat whose last prompt quoted \"Do you want to continue?\", and a message shown as Claude's collapsed paste label", "collapsed"],
  ])("Claude 2.1.356, %s: the Enter goes to its input box, so it's sent", async (_name, key) => {
    const { text, screen: after } = typed[key]!;
    const sent = await sendWhileTyping(after, text);
    expect(sent.pastes).toBe(1);
    expect(sent.enters).toBe(1);
    expect(sent.result.ok).toBe(true);
  });

  it("control: the same dialog over a box that doesn't hold this message withholds the Enter", async () => {
    const sent = await sendWhileTyping(typed.dialogOverText!.screen, "A different message");
    expect(sent.enters).toBe(0);
    expect(sent.result).toMatchObject({ ok: false, reason: "target_needs_input", inputPhase: "written", activity: { reason: "permission_prompt" } });
  });

  // A send that waited for the seat first (here an owed restore's wait, which ends on an unknown reading) keeps its wait's
  // time and attempts, and reports the dialog found before the Enter as the seat's activity, not what the wait ended on.
  it("after a wait that ended on an unknown reading, the withheld Enter reports the dialog as the activity", async () => {
    const sent = await sendWhileTyping(frames["2.1.316"]!, TEXT, "SessionStart", { opts: { waitForIdleMs: 1_000, allowUnknownWhileIdle: true } });
    expect(sent.pastes).toBe(1);
    expect(sent.enters).toBe(0);
    expect(sent.result).toMatchObject({ ok: false, reason: "target_needs_input", inputPhase: "written", sent: true,
      activity: { state: "needs_input", reason: "permission_prompt" }, waitedMs: expect.any(Number), attempts: expect.any(Number) });
  });

  // The Enter goes to the pane the seat is bound to when it's pressed. A binding that changed while the screen was read
  // before it means that read wasn't of that pane, whatever it showed.
  it("the seat bound to another pane during the read before the Enter, with no dialog seen: Enter is withheld", async () => {
    const sent = await sendWhileTyping(screen(`❯ ${TEXT}`), TEXT, "PreToolUse", { rebindOnRead: true });
    expect(sent.pastes).toBe(1);
    expect(sent.readsAfterPaste).toBe(1);
    expect(sent.enters).toBe(0);
    expect(sent.result).toMatchObject({ ok: false, sent: true, reason: "target_runtime_conflict" });
  });

  // The read before the Enter is skipped only for a seat the readiness check read idle.
  it.each([["Stop", 0], ["PreToolUse", 1]] as const)("after a fresh %s hook, the screen is read %i time(s) after the paste", async (hookEvent, reads) => {
    const sent = await sendWhileTyping(screen(`❯ ${TEXT}`), TEXT, hookEvent);
    expect(sent.enters).toBe(1);
    expect(sent.readsAfterPaste).toBe(reads);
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
