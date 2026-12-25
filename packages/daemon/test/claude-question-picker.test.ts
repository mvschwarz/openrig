import { readFileSync } from "node:fs";
import { describe, it, expect, vi } from "vitest";
import { SessionTransport, classifyPaneActivity } from "../src/domain/session-transport.js";
import { SeatStructuralActivityService } from "../src/domain/seat-structural-activity-service.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { EventBus } from "../src/domain/event-bus.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { createFullTestDb } from "./helpers/test-app.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";

// Native Claude 2.1.289 at 160x40 and 100x40; only setup/history before the
// question or dismissed result is omitted. All combinations below are constructed.
const native = JSON.parse(readFileSync(new URL("./fixtures/claude-question-picker-2.1.289.json", import.meta.url), "utf8")) as Record<string, string>;
// Reporter capture and explicitly constructed variant from issue #728. Only the
// excerpt was posted; fixture metadata records its position in the 160x50 pane.
const reporter = JSON.parse(readFileSync(new URL("./fixtures/claude-question-picker-issue728.json", import.meta.url), "utf8")) as {
  rows: number;
  excerptStartLine: number;
  capturedExcerpt: string;
  constructedWrappedDescriptionExcerpt: string;
};
// Native Claude Code 2.1.330 and 2.1.339 dialogues (provenance in the fixture): 2.1.339 draws AskUserQuestion two columns in
// with its navigation hint first, and both draw the plan approval's choices above "ctrl+g to edit in <editor> · …".
const dialogues = JSON.parse(readFileSync(new URL("./fixtures/claude-dialogs-2.1.330-2.1.339.json", import.meta.url), "utf8")) as Record<string, string>;
const footer = "Enter to select · ↑/↓ to navigate · Esc to cancel";
const border = "────────────────────────────────────────────";
const framed = (prompt: string) => ["● The earlier question is answered.", border, prompt, border,
  "⏵⏵ accept edits on (shift+tab to cycle) · ← for agents"].join("\n");
const picker12 = ["Which region?", "❯ 1. us-east", "     First region description", "  2. us-west",
  "     Second region description", "  3. eu-west", "     Third region description", "  4. ap-south",
  "     Fourth region description", "     Description continuation A", "     Description continuation B",
  "     Description continuation C", footer].join("\n");
const picker13 = picker12.replace(footer, "     One extra description continuation\n" + footer);
// The native question with the footers Claude Code 2.1.282's bundle draws for several questions (its own string) and with
// an external editor's chord (constructed: that chord's wording isn't natively captured). Only the footer differs.
const severalQuestions = native.picker100!.replace(footer, "Enter to select · Tab/Arrow keys to navigate · Esc to cancel");
const editorChord = native.picker100!.replace(footer, "Enter to select · ↑/↓ to navigate · ctrl+g to edit in vim · Esc to cancel");
// The preview layout, built from Claude Code 2.1.282's bundle source, not a native capture: options in a 30-column column
// with a 4-column gap before the preview, rows under the options that carry only the preview column, a rule, the
// unnumbered "Chat about this" row (which can hold the pointer), then the footer with "n to add notes".
const beside = (option: string, preview: string) => option.padEnd(34) + preview;
const previewDialog = (pointer: "option" | "chat") => ["Which layout?",
  beside((pointer === "option" ? "❯" : " ") + " 1. Sidebar", "┌──────────────┐"),
  beside("  2. Top bar", "│ ▢ ▢ ▢        │"),
  beside("  3. Floating", "│              │"),
  beside("", "└──────────────┘"),
  beside("", "Notes: press n to add notes"),
  border,
  (pointer === "chat" ? "❯ " : "  ") + "Chat about this",
  "Enter to select · ↑/↓ to navigate · n to add notes · Esc to cancel"].join("\n");
const shapes: Record<string, { content: string; state: string }> = {
  picker160: { content: native.picker160!, state: "attention" },
  picker100: { content: native.picker100!, state: "attention" },
  dismissed100: { content: native.dismissed100!, state: "agent_idle" },
  picker12: { content: picker12, state: "attention" },
  picker13: { content: picker13, state: "attention" },
  several_questions: { content: severalQuestions, state: "attention" },
  editor_chord: { content: editorChord, state: "attention" },
  several_questions_history: { content: severalQuestions + "\n" + framed("❯ "), state: "agent_idle" },
  ask330: { content: dialogues.ask330!, state: "attention" },
  ask339: { content: dialogues.ask339!, state: "attention" },
  plan_approval330: { content: dialogues.planApproval330!, state: "attention" },
  plan_approval339: { content: dialogues.planApproval339!, state: "attention" },
  preview_option: { content: previewDialog("option"), state: "attention" },
  preview_chat: { content: previewDialog("chat"), state: "attention" },
  preview_history: { content: previewDialog("option") + "\n" + framed("❯ "), state: "agent_idle" },
  history_idle: { content: picker13 + "\n" + framed("❯ "), state: "agent_idle" },
  // Existing ordinary-send behavior for this draft is not changed by picker recognition.
  history_draft: { content: picker13 + "\n" + framed("❯ unfinished message"), state: "agent_idle" },
  history_working: { content: picker13 + "\n" + ["✻ Thinking… (23s)", border, "❯ ", border,
    "⏵⏵ accept edits on (shift+tab to cycle) · ← for agents"].join("\n"), state: "agent_active" },
  historical_short_picker: { content: ["Which region?", "❯ 1. us-east", "  2. us-west", footer, framed("❯ ")].join("\n"), state: "agent_idle" },
  unvalidated_history_frame: { content: ["Which region?", "❯ 1. us-east", "  2. us-west", footer,
    framed("❯ ").replace("⏵⏵ accept edits on (shift+tab to cycle) · ← for agents", "Not an input mode bar")].join("\n"), state: "attention" },
  footer_only: { content: footer, state: "unknown" },
  later_output: { content: picker13 + "\nLater unrelated output", state: "unknown" },
  // Preserve the existing short-window behavior; this change does not broaden draft parsing.
  footer_in_multiline_draft: { content: framed("❯ draft containing old question\n  Which region?\n  ❯ 1. us-east\n  " + footer), state: "attention" },
};
const hooks = [
  { name: "absent", event: null, age: 0 },
  { name: "fresh_permission", event: "PermissionRequest", age: 1_000 },
  { name: "fresh_running", event: "UserPromptSubmit", age: 1_000 },
  { name: "fresh_idle", event: "Stop", age: 1_000 },
  { name: "fresh_unknown", event: "SessionStart", age: 1_000 },
  { name: "send_stale_permission", event: "PermissionRequest", age: 90_000 },
  { name: "send_stale_idle", event: "Stop", age: 90_000 },
  { name: "display_stale_permission", event: "PermissionRequest", age: 330_000 },
] as const;

describe("current Claude question picker", () => {
  it.each([
    ["reporter's real macOS capture", reporter.capturedExcerpt, 12],
    ["reporter's constructed wrapped-description variant", reporter.constructedWrappedDescriptionExcerpt, 13],
  ] as const)("recognizes %s at its original pane position", (_name, excerpt, distance) => {
    // Unprovided banner/history above line 17 is blank padding, not invented
    // capture text. The reporter says the rows below the excerpt were blank.
    const before = reporter.excerptStartLine - 1;
    const lines = excerpt.split("\n");
    const pane = [...Array<string>(before).fill(""), ...lines,
      ...Array<string>(reporter.rows - before - lines.length).fill("")].join("\n");
    const nonblank = lines.filter(line => line.trim());
    expect(nonblank.length - nonblank.findIndex(line => line.startsWith("❯ 1."))).toBe(distance);
    expect(classifyPaneActivity(pane)).toEqual({
      state: "attention", reason: "selection_prompt", evidence: "❯ 1. us-east",
    });
  });

  it.each(Object.entries(shapes))("classifies %s", (_name, { content, state }) => {
    expect(classifyPaneActivity(content).state).toBe(state);
  });

  it("keeps the selector guard across the former twelve-line boundary", () => {
    for (const [content, distance] of [[picker12, 12], [picker13, 13]] as const) {
      const lines = content.split("\n").filter(line => line.trim());
      expect(lines.length - lines.findIndex(line => line.startsWith("❯ 1."))).toBe(distance);
      expect(classifyPaneActivity(content)).toMatchObject({ state: "attention", reason: "selection_prompt" });
    }
  });

  it.each([
    "⏵⏵ accept edits on (shift+tab to cycle) · ← for agents",
    "⏵⏵ bypass permissions on (shift+tab to cycle)",
    "⏵⏵ auto mode on (shift+tab to cycle) · ← for agents",
    "⏸ plan mode on (shift+tab to cycle)",
    "? for shortcuts",
  ])("allows the history exemption under the recognized Claude bar: %s", bar => {
    const content = shapes.unvalidated_history_frame!.content.replace("Not an input mode bar", bar);
    expect(classifyPaneActivity(content).state).toBe("agent_idle");
  });

  it.each([100, 160])("handles selection changes and rejects quoted or interrupted blocks at %i columns", width => {
    const content = native[`picker${width}`]!;
    for (const option of [2, 5, 6]) {
      const selected = content.replace("❯ 1.", "  1.").replace(`  ${option}.`, `❯ ${option}.`);
      expect(classifyPaneActivity(selected).reason).toBe("selection_prompt");
    }
    expect(classifyPaneActivity(content + "\n\n").reason).toBe("selection_prompt");
    expect(classifyPaneActivity(content + "\n" + framed("❯ ")).state).toBe("agent_idle");
    expect(classifyPaneActivity("❯ draft\n" + content.split("\n").map(line => "  " + line).join("\n")).state).toBe("unknown");
  });

  it("does not join a footer to an unrelated distant selector", () => {
    expect(classifyPaneActivity(picker13.replace("     First region description", "unrelated output")).state).toBe("unknown");
    expect(classifyPaneActivity(picker13.replace("❯ 1.", "  1.")).state).toBe("unknown");
    expect(classifyPaneActivity("❯ 1. Yes\n  2. No\n" + framed("❯ ")).reason).toBe("selection_prompt");
  });

  it.each([
    ["ask330", "❯ 1. Red"], ["ask339", "❯ 1. Red"],
    ["planApproval330", "❯ 1. Yes, and use auto mode"], ["planApproval339", "❯ 1. Yes, and use auto mode"],
  ] as const)("reads the native %s as the current dialogue, on the dialogue-only read too", (name, evidence) => {
    for (const options of [{ runtime: "claude-code" }, { runtime: "claude-code", currentClaudeDialogueOnly: true }]) {
      expect(classifyPaneActivity(dialogues[name]!, options), JSON.stringify(options))
        .toEqual({ state: "attention", reason: "selection_prompt", evidence });
    }
  });

  it("keeps the new footers' block to the column Claude draws it at", () => {
    // Edited from the native screens: every row moved two more columns in, as quoted or drafted text would be.
    const deeper = (screen: string) => screen.split("\n").map(line => "  " + line).join("\n");
    for (const name of ["ask339", "planApproval339"]) {
      expect(classifyPaneActivity(deeper(dialogues[name]!), { runtime: "claude-code", currentClaudeDialogueOnly: true }).reason, name)
        .not.toBe("selection_prompt");
    }
    // Edited: the plan approval's footer under prose, with no numbered choices adjoining it.
    const lone = ["● Opened the plan.", " ctrl+g to edit in Vim · ~/.claude/plans/plan-one-step.md"].join("\n");
    expect(classifyPaneActivity(lone, { runtime: "claude-code", currentClaudeDialogueOnly: true }).reason).not.toBe("selection_prompt");
  });

  it("shares native picker recognition with the structural consumer", async () => {
    const service = new SeatStructuralActivityService({ capturePaneContent: async () => native.picker100! });
    expect(await service.pollSeat("seat@rig")).toMatchObject({ state: "attention", reason: "selection_prompt" });
  });
});

describe("ordinary transport under current and historical questions", () => {
  for (const [shape, { content, state }] of Object.entries(shapes)) {
    for (const hook of hooks) it(`${shape} / ${hook.name}`, async () => {
      const db = createFullTestDb();
      try {
        const repo = new RigRepository(db), registry = new SessionRegistry(db), rig = repo.createRig("picker-test");
        const node = repo.addNode(rig.id, "worker.a", { runtime: "claude-code", role: "worker" });
        const name = "worker-a@picker-test";
        const session = registry.registerSession(node.id, name);
        registry.updateStatus(session.id, "running");
        registry.updateBinding(node.id, { tmuxSession: name });
        const generation = registry.currentOccupantTenure(node.id)!.generationUuid;
        const now = new Date("2026-10-04T22:40:00Z");
        const store = new AgentActivityStore({ db, eventBus: new EventBus(db), now: () => now,
          resolveOccupantGeneration: id => registry.currentOccupantTenure(id)?.generationUuid ?? null,
          isRegisteredOccupantGeneration: (id, g) => Boolean(db.prepare(
            "SELECT 1 FROM occupant_tenures WHERE node_id=? AND generation_uuid=?"
          ).get(id, g)),
        });
        if (hook.event) expect(store.recordHookEvent({ runtime: "claude-code", sessionName: name,
          hookEvent: hook.event, generation, occurredAt: new Date(now.getTime() - hook.age).toISOString(),
        }).ok).toBe(true);
        const capture = vi.fn(async () => content);
        let readsBeforePaste: number | null = null;
        const paste = vi.fn(async () => { readsBeforePaste = capture.mock.calls.length; return { ok: true as const }; });
        const enter = vi.fn(async () => ({ ok: true as const }));
        const adapter = { hasSession: async () => true, probeSession: async () => ({ state: "present" as const }),
          getPaneCommand: async () => "claude", getPanePid: async () => null, listPanes: async () => [],
          hasSessionEnv: async () => false, capturePaneContent: capture, sendText: paste, sendKeys: enter,
        } as unknown as TmuxAdapter;
        const transport = new SessionTransport({ db, rigRepo: repo, sessionRegistry: registry, tmuxAdapter: adapter,
          agentActivityStore: store, now: () => now, sleep: async () => undefined, activityEndpointFile: () => null });
        const result = await transport.send(name, "Ordinary synthetic peer message");

        // A latest person-waiting hook keeps an UNREADABLE pane held past the send window (a watchdog
        // wake answered an unrecognized question menu, 2026-10-08); recognized idle or work still sends.
        const staleWaiting = hook.name === "send_stale_permission" || hook.name === "display_stale_permission";
        const currentQuestion = ["picker160", "picker100", "picker12", "picker13", "several_questions", "editor_chord", "preview_option", "preview_chat",
          "ask330", "ask339", "plan_approval330", "plan_approval339"].includes(shape)
          || shape === "footer_in_multiline_draft";
        // A fresh running, idle or unknown (SessionStart) hook reads the pane once for a current dialog: a picker
        // opened after Stop or SessionStart fires no hook.
        const freshDialogCheck = hook.name === "fresh_running" || hook.name === "fresh_idle" || hook.name === "fresh_unknown";
        const freshCurrentQuestion = freshDialogCheck && currentQuestion;
        const sent = hook.name === "fresh_permission" || freshCurrentQuestion ? false
          : hook.name.startsWith("fresh_") ? true : state !== "attention" && !(staleWaiting && state === "unknown");
        expect(result.ok).toBe(sent);
        expect(paste).toHaveBeenCalledTimes(sent ? 1 : 0);
        expect(enter).toHaveBeenCalledTimes(sent ? 1 : 0);
        if (!sent) expect(result.reason).toBe("target_needs_input");
        const reads = capture.mock.calls.length, before = readsBeforePaste ?? reads;
        expect(before).toBe(freshDialogCheck ? 1 : hook.name.startsWith("fresh_") ? 0 : 1);
        // A sent message to a seat its readiness check didn't read idle reads the screen once more just before its Enter,
        // for a dialog drawn meanwhile (claude-dialog-before-enter.test.ts); none of these screens has a current one.
        expect(reads - before).toBeLessThanOrEqual(sent ? 1 : 0);
      } finally { db.close(); }
    });
  }
});
