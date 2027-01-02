// Codex's /theme picker, from a real capture of an OpenRig seat on Codex 0.171.0 (the transcript above it removed). A wake typed into it
// went into the picker's filter and its Enter selected a theme, while the wake read as delivered. The send guard now refuses it as
// the open dialog it is, so the wake is held, as it is at Codex's /model picker, and goes once the picker is closed.
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { classifyPaneActivity, SessionTransport } from "../src/domain/session-transport.js";
import { currentCodexThemePicker } from "../src/domain/codex-theme-menu.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { EventBus } from "../src/domain/event-bus.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { createFullTestDb } from "./helpers/test-app.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";

const theme = readFileSync(new URL("./fixtures/codex-theme-0.171.0.txt", import.meta.url), "utf8");
const codexComposer = "› Ask Codex to do anything\n\n  gpt-6.1-sol default · ~/work";
// What a wake typed into it leaves: the filter holds the text, and no theme matches.
const filtered = theme.replace("Type to filter themes...", "Ordinary synthetic peer message").replace(/^(\s*)(›\s+)?(base16|catppuccin)\S*.*$/gm, "");

// Its narrow form (theme_picker.rs at 0.171.0): when the themes sentence doesn't fit the pane (with the default path, 71 columns or fewer, and
// 94-140 where the preview narrows the list) or the themes path doesn't start with ~, the line under the header is this instead.
const narrow = theme.replace("Custom .tmTheme files can be added to the ~/.codex/themes directory.", "Move up/down to live preview themes");

// Its side-by-side layout (theme_picker.rs at 0.171.0, about 94 columns or wider): once a filter leaves a handful of themes, the preview
// beside the list can share the title and subtitle rows, drawn after them on the same line.
const preview = ["  12  fn greet(name: &str) -> String {", "  13 -    format!(\"Hello, {}!\", name)"];
const wide = theme
  .replace("  Select Syntax Theme", "  Select Syntax Theme" + " ".repeat(40) + preview[0])
  .replace("  Custom .tmTheme files can be added to the ~/.codex/themes directory.", "  Custom .tmTheme files can be added to the ~/.codex/themes directory." + "   " + preview[1]);
const wideNarrow = narrow
  .replace("  Select Syntax Theme", "  Select Syntax Theme" + " ".repeat(40) + preview[0])
  .replace("  Move up/down to live preview themes", "  Move up/down to live preview themes" + " ".repeat(30) + preview[1]);
// A filter holding exactly the title: the real header is the one with a subtitle under it.
const titleInFilter = theme.replace("Type to filter themes...", "Select Syntax Theme");

describe("Codex's theme picker", () => {
  it.each([
    ["the wide layout, the preview on the title and subtitle rows", wide],
    ["the wide layout in its narrow form", wideNarrow],
    ["a filter holding exactly the title", titleInFilter],
  ])("recognizes %s", (_name, pane) => {
    expect(currentCodexThemePicker(pane)).toBe("Select Syntax Theme");
    expect(classifyPaneActivity(pane, { runtime: "codex" }).reason).toBe("selection_prompt");
  });
  it("a title with other words after it, with no gap, isn't the header", () => {
    expect(currentCodexThemePicker(theme.replace("  Select Syntax Theme", "  Select Syntax Themes"))).toBeNull();
  });
  it("recognizes its narrow form too, with the other line under the header", () => {
    expect(currentCodexThemePicker(narrow)).toBe("Select Syntax Theme");
    expect(classifyPaneActivity(narrow, { runtime: "codex" }).reason).toBe("selection_prompt");
    expect(currentCodexThemePicker(narrow + "\n" + codexComposer)).toBeNull();
    expect(currentCodexThemePicker(narrow.split("\n").map(line => "> " + line).join("\n"))).toBeNull();
  });
  it("recognizes the real picker on a Codex seat", () => {
    expect(currentCodexThemePicker(theme)).toBe("Select Syntax Theme");
    expect(classifyPaneActivity(theme, { runtime: "codex" })).toMatchObject({ state: "attention", reason: "selection_prompt" });
  });
  it("is read by the check just before Enter, where that check runs (a seat that wasn't idle, or after OpenRig's own earlier text)", () => {
    expect(classifyPaneActivity(theme, { runtime: "codex", currentClaudeDialogueOnly: true }).reason).toBe("selection_prompt");
  });
  it("still recognizes it once text was typed into its filter", () => {
    expect(currentCodexThemePicker(filtered)).toBe("Select Syntax Theme");
    expect(classifyPaneActivity(filtered, { runtime: "codex" }).reason).toBe("selection_prompt");
  });
  it.each([
    ["a later composer", theme + "\n" + codexComposer],
    ["quoted", theme.split("\n").map(line => "> " + line).join("\n")],
    ["fenced output", "```text\n" + theme + "\n```"],
    ["no instruction line", theme.replace("Custom .tmTheme files can be added to the ~/.codex/themes directory.", "")],
    ["another line under the header", theme.replace("Custom .tmTheme files can be added to the ~/.codex/themes directory.", "Move up/down to choose a tool")],
    ["an unknown footer", theme.replace("enter select · esc back", "enter approve · esc back")],
    ["no header", theme.replace("Select Syntax Theme", "Select Tools")],
    ["footer only", "Select Syntax Theme\nenter select · esc back"],
  ])("doesn't read %s as the open picker", (_name, pane) => {
    expect(currentCodexThemePicker(pane)).toBeNull();
  });
  it.each(["claude-code", "pi"] as const)("isn't read on a %s seat, where the same words are output", runtime => {
    expect(classifyPaneActivity(theme, { runtime }).reason).not.toBe("selection_prompt");
  });
});

type Hook = "Stop" | "UserPromptSubmit" | "SessionStart";
async function send(pane: string, hook: Hook | null, opts: Record<string, unknown> = {}) {
  const db = createFullTestDb();
  try {
    const repo = new RigRepository(db), registry = new SessionRegistry(db), rig = repo.createRig("picker");
    const node = repo.addNode(rig.id, "worker.a", { runtime: "codex", role: "worker" });
    const name = "worker-a@picker";
    const session = registry.registerSession(node.id, name);
    registry.updateStatus(session.id, "running");
    registry.updateBinding(node.id, { tmuxSession: name });
    const generation = registry.currentOccupantTenure(node.id)!.generationUuid;
    const now = new Date("2026-11-12T17:00:00Z");
    const store = new AgentActivityStore({ db, eventBus: new EventBus(db), now: () => now,
      resolveOccupantGeneration: (id) => registry.currentOccupantTenure(id)?.generationUuid ?? null,
      isRegisteredOccupantGeneration: (id, g) => Boolean(db.prepare(
        "SELECT 1 FROM occupant_tenures WHERE node_id=? AND generation_uuid=?").get(id, g)),
    });
    if (hook) expect(store.recordHookEvent({ runtime: "codex", sessionName: name, hookEvent: hook, generation,
      occurredAt: new Date(now.getTime() - 1_000).toISOString() }).ok).toBe(true);
    const paste = vi.fn(async () => ({ ok: true as const })), keys = vi.fn(async () => ({ ok: true as const }));
    const adapter = { hasSession: async () => true, probeSession: async () => ({ state: "present" as const }),
      getPaneCommand: async () => "codex", getPanePid: async () => null, listPanes: async () => [],
      hasSessionEnv: async () => false, capturePaneContent: async () => pane, sendText: paste, sendKeys: keys,
    } as unknown as TmuxAdapter;
    const transport = new SessionTransport({ db, rigRepo: repo, sessionRegistry: registry, tmuxAdapter: adapter,
      agentActivityStore: store, now: () => now, sleep: async () => undefined, activityEndpointFile: () => null });
    const result = await transport.send(name, "Ordinary synthetic peer message", opts);
    return { result, written: paste.mock.calls.length + keys.mock.calls.length };
  } finally { db.close(); }
}

describe("a wake never types into Codex's open theme picker", () => {
  it.each([
    ["no hooks", null, {}],
    ["a fresh Stop hook", "Stop", {}],
    ["a fresh UserPromptSubmit hook (a running turn)", "UserPromptSubmit", {}],
    ["a fresh SessionStart hook", "SessionStart", {}],
    // The watchdog's own send: a reminder, never verified, that used to read delivered once its paste and Enter went in.
    ["a watchdog reminder", "Stop", { actorSession: "watchdog@system", openrigNotice: true, noHookBridge: true }],
    ["a queue wake", "Stop", { verify: true, queueWake: true }],
  ] as const)("%s: refused before any input, so the wake is held", async (_name, hook, opts) => {
    const sent = await send(theme, hook, opts);
    expect({ ok: sent.result.ok, reason: (sent.result as { reason?: string }).reason, written: sent.written })
      .toEqual({ ok: false, reason: "target_needs_input", written: 0 });
    expect(sent.result).toMatchObject({ sent: false });
  });
  it("an ordinary composer still takes the send", async () => {
    const sent = await send("Worked for 2s\n\n" + codexComposer, "Stop");
    expect(sent.written).toBeGreaterThan(0);
  });
});
