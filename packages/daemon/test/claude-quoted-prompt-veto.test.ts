import { readFileSync } from "node:fs";
import { describe, it, expect, vi } from "vitest";
import { SessionTransport, classifyPaneActivity } from "../src/domain/session-transport.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { EventBus } from "../src/domain/event-bus.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { createFullTestDb } from "./helpers/test-app.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { CLAUDE_MCP_SERVER_PROMPT } from "./fixtures/claude-mcp-server-prompt.js";

// A Claude seat quotes approval-prompt text in its own output, working or finished: a send or queue wake to it must not
// read that text as the dialogue it waits on. Claude draws a dialogue in place of its input box, so text above a
// complete, empty input box with its mode bar is history, with or without Claude's timer row (#4648; #1955 first did this
// only beside the timer row). Where a real dialogue sits: native checks on Claude Code 2.1.309 (the MCP menu, a Read
// permission, AskUserQuestion, two Reads in parallel) and on 2.1.330 and 2.1.339 (the Bash, Write and Edit permissions,
// AskUserQuestion and the plan approval, claude-dialogs-2.1.330-2.1.339.json) each saw it replace the input box. Of the
// older fixtures, the 2.1.289 picker is a native screen showing the same; the 2.1.300 permission menus are transcribed
// excerpts, not full screens, so they test the menu text only. Quoted lines are constructed.
const permission = JSON.parse(readFileSync(new URL("./fixtures/claude-permission-2.1.300.json", import.meta.url), "utf8")) as Record<string, string>;
const question = JSON.parse(readFileSync(new URL("./fixtures/claude-question-picker-2.1.289.json", import.meta.url), "utf8")) as Record<string, string>;
const { provenance: _provenance, ...nativeDialogs } = JSON.parse(readFileSync(new URL("./fixtures/claude-dialogs-2.1.330-2.1.339.json", import.meta.url), "utf8")) as Record<string, string>;
const border = "────────────────────────────────────────────";
const bar = "⏵⏵ accept edits on (shift+tab to cycle) · ← for agents";
const quoted = ["● I answered review-r2's prompt. It read:", "  Would you like to run the following command?",
  "  › 1. Yes, proceed (y)", "  2. No, and tell Codex what to do differently (esc)", "● Claude's own prompt read: Do you want to proceed?"];
const input = (status: string | null, prompt = "❯ ", footer = bar) => [...(status ? [status] : []), border, prompt, border, footer];
const working = [...quoted, ...input("✶ Churning… (12s · ↓ 300 tokens)")].join("\n");
const workingInHook = [...quoted, ...input("✶ Churning… (running PostToolUse hook · 3m 12s · ↓ 9 tokens)")].join("\n");
const idle = [...quoted, ...input(null)].join("\n");
// send-prompt-guard's FORWARD-FIX layout, a prompt drawn above an empty input box. It is constructed (from other projects'
// research), and no native check has seen Claude draw it, so for a Claude read it is a quote. Here with a listed phrase.
const promptAboveInput = ["Do you want to make this edit to session-transport.ts?", "", "❯ 1. Yes",
  "  2. Yes, allow all edits in domain/ this session", "  3. No, and tell Claude what to do differently", "",
  "  Use ↑↓ to choose, enter to confirm", "", ...input(null, "❯ ", "  ⏵⏵ accept edits on (shift+tab to cycle)")].join("\n");
const mcpMenu = ["2 new MCP servers found in this project", "Select any you wish to enable.",
  "MCP servers may execute code or access system resources. All tool calls", "require approval. Learn more in the MCP documentation.",
  "❯ [✔] dummy1", "  [✔] dummy2", "     Enable selected", "Space to select · Esc to reject all"].join("\n");
// Real dialogues, with the same quoted history above them.
const dialogs: Record<string, string> = {
  permissionBash: `${quoted.join("\n")}\n${permission.bash}`,
  permissionEdit: `${quoted.join("\n")}\n${permission.edit}`,
  permissionWebFetch: `${quoted.join("\n")}\n${permission.webFetch}`,
  askUserQuestion: `${quoted.join("\n")}\n${question.picker100}`,
  mcpMenu: `${quoted.join("\n")}\n${mcpMenu}`,
  mcpServerPrompt: `${quoted.join("\n")}\n${CLAUDE_MCP_SERVER_PROMPT}`,
};

describe("quoted approval text above Claude's current input box", () => {
  it("is history to a Claude read while Claude's timer row shows the turn running", () => {
    for (const pane of [working, workingInHook]) {
      for (const options of [{ runtime: "claude-code" }, { runtime: "claude-code", currentClaudeDialogueOnly: true }]) {
        expect(classifyPaneActivity(pane, options), JSON.stringify(options)).toMatchObject({ state: "agent_active", reason: "mid_work_pattern" });
      }
    }
  });

  it("is history to a Claude read of a finished turn too, with no timer row (#4648)", () => {
    for (const options of [{ runtime: "claude-code" }, { runtime: "claude-code", currentClaudeDialogueOnly: true }]) {
      expect(classifyPaneActivity(idle, options), JSON.stringify(options)).toMatchObject({ state: "agent_idle" });
    }
  });

  it.each(Object.entries(dialogs))("a real dialogue still reads as attention: %s", (_name, pane) => {
    for (const options of [{ runtime: "claude-code" }, { runtime: "claude-code", currentClaudeDialogueOnly: true }, {}]) {
      expect(classifyPaneActivity(pane, options).state, JSON.stringify(options)).toBe("attention");
    }
  });

  it.each(Object.entries(nativeDialogs))("a native %s screen, drawn in place of the input box, reads as attention", (_name, pane) => {
    for (const options of [{ runtime: "claude-code" }, {}]) {
      expect(classifyPaneActivity(pane, options).state, JSON.stringify(options)).toBe("attention");
    }
  });

  // A permission dialog draws numbered answers too, so it read as a choice and the wake ladder routed it as one. Its footer
  // names it a permission prompt. AskUserQuestion and the plan approval stay choices; nothing is typed into either kind.
  it.each(Object.entries(nativeDialogs))("a native %s screen reads as the kind of prompt it is", (name, pane) => {
    const reason = /^(?:bash|write|edit)/.test(name) ? "permission_prompt" : "selection_prompt";
    for (const options of [{ runtime: "claude-code" }, {}]) {
      expect(classifyPaneActivity(pane, options), JSON.stringify(options)).toMatchObject({ state: "attention", reason });
    }
  });
  it("2.1.300's permission menus and 2.1.330's read outside the working directories read as permission prompts", () => {
    for (const pane of [permission.bash!, permission.edit!, readOutside, tall(readOutside)]) {
      expect(classifyPaneActivity(pane, { runtime: "claude-code" })).toMatchObject({ state: "attention", reason: "permission_prompt" });
    }
  });
  // Only the current dialog's own footer row counts. Text that mentions the footer doesn't, wherever it sits.
  // Plain reply text, so only the footer's mention is under test.
  const reply = "● I read the dialog's text.";
  const choice = ["● Pick one:", "❯ 1. Keep the branch", "  2. Rebase it"];
  const choiceWithProse = [...choice, "  Tab to amend and Esc to cancel come from the dialog's footer."].join("\n");
  it.each([
    ["a reply that mentions both phrases, captured while it's still drawing", [reply, "● The footer text is: Tab to amend; Esc to cancel."].join("\n")],
    ["a reply that quotes the footer row, with no dialog", [reply, "● The footer row reads:", "  Esc to cancel · Tab to amend"].join("\n")],
    ["a numbered choice followed by prose that mentions the footer", choiceWithProse],
    ["a draft in the input box that mentions both phrases", [reply, ...input(null, "❯ Please explain Tab to amend and Esc to cancel")].join("\n")],
  ])("%s isn't read as a permission prompt", (_name, pane) => {
    for (const options of [{ runtime: "claude-code" }, { runtime: "claude-code", currentClaudeDialogueOnly: true }, {}]) {
      expect(classifyPaneActivity(pane, options), JSON.stringify(options)).not.toMatchObject({ reason: "permission_prompt" });
    }
  });
  it("a numbered choice followed by prose that mentions the footer stays a choice", () => {
    expect(classifyPaneActivity(choiceWithProse, { runtime: "claude-code" })).toMatchObject({ state: "attention", reason: "selection_prompt" });
  });

  it("reads the constructed prompt above an empty input box as no dialogue for Claude, and as attention without a runtime", () => {
    // Its selector row sits at column 0 right above the box, where Claude's status row goes, and the status reader takes a
    // selector-shaped row there as work (mid_work_pattern). Either way the send goes through.
    expect(classifyPaneActivity(promptAboveInput, { runtime: "claude-code" }).state).not.toBe("attention");
    expect(classifyPaneActivity(promptAboveInput).state).toBe("attention");
  });

  it("changes nothing without the Claude runtime, a recognized mode bar, or an empty input box", () => {
    for (const pane of [working, workingInHook, idle]) {
      expect(classifyPaneActivity(pane).state).toBe("attention");
      expect(classifyPaneActivity(pane, { runtime: "codex" }).state).toBe("attention");
    }
    const unrecognizedBar = [...quoted, ...input("✶ Churning… (12s · ↓ 300 tokens)", "❯ ", "⏸ manual mode on · ← for agents")].join("\n");
    const notAModeBar = [...quoted, ...input("✶ Churning… (12s · ↓ 300 tokens)", "❯ ", "Esc to cancel · Tab to amend")].join("\n");
    const draft = [...quoted, ...input("✶ Churning… (12s · ↓ 300 tokens)", "❯ unfinished message")].join("\n");
    for (const pane of [unrecognizedBar, notAModeBar, draft]) {
      expect(classifyPaneActivity(pane, { runtime: "claude-code" })).toEqual(classifyPaneActivity(pane));
    }
  });
});

// Claude Code draws inline: the input box follows the content, and the rows under its footer stay blank (dev50-qa's
// native 2.1.309 frames show it in a 24-row pane). In a tall pane a short screen leaves the box far above the bottom,
// and the capture keeps those blank rows. The same boundary must hold there: quoted text is history beside a running
// turn, and a real dialogue is attention.
const tall = (pane: string) => `${pane}\n${Array<string>(25).fill("").join("\n")}`;
// Claude Code 2.1.330 in auto mode: its first read outside the working directories, a numbered menu with the permission footer
// (a native screen, paths and seat renamed).
const readOutside = [
  "● Reading 2 files… (ctrl+o to expand)",
  "  ⎿  ~/workspace/missions/core-m1/SPEC.md",
  "─".repeat(80),
  " Read outside the working directories",
  "╌".repeat(80),
  " Read(/home/user/workspace/demo-ops/missions/digest-since/SPEC.md",
  " · lines 1-1)",
  "╌".repeat(80),
  " Auto mode and the sandbox read outside the working directories without asking.",
  " Yes or No answers for this read; the rest is for later reads. Block: the file",
  " tools refuse reads outside the working directories in every project. The",
  " sandbox doesn't enforce it on this machine (off, filesystem rules relaxed,",
  " managed read-path lock on, or working directory name has glob characters).",
  " Auto mode asks before each shell command it can't check. To undo, remove",
  " permissions.blockReadsOutsideWorkingDirectories from your user settings; file",
  " tools follow next session, sandboxed commands at once.",
  " Allow this read outside the working directories?",
  " ❯ 1. Yes, and keep allowing any reads outside the working directories",
  "   2. No, and block reads outside the working directories from now on",
  "   3. No, and ask again next time",
  "   4. Yes, but ask again next time",
  " Esc to cancel · Tab to amend",
  `${"─".repeat(65)} dev-impl@demo ─`,
].join("\n");

describe("in a tall pane, with Claude's input box drawn high above blank rows", () => {
  it("quoted approval text is still history while Claude's timer row shows the turn running", () => {
    for (const pane of [working, workingInHook].map(tall)) {
      for (const options of [{ runtime: "claude-code" }, { runtime: "claude-code", currentClaudeDialogueOnly: true }]) {
        expect(classifyPaneActivity(pane, options), JSON.stringify(options)).toMatchObject({ state: "agent_active", reason: "mid_work_pattern" });
      }
    }
  });

  it.each(Object.entries(dialogs))("a real dialogue drawn the same way still reads as attention: %s", (_name, pane) => {
    for (const options of [{ runtime: "claude-code" }, { runtime: "claude-code", currentClaudeDialogueOnly: true }, {}]) {
      expect(classifyPaneActivity(tall(pane), options).state, JSON.stringify(options)).toBe("attention");
    }
  });

  it("an idle seat quoting prompt text, with no timer row, reads idle (#4648)", () => {
    expect(classifyPaneActivity(tall(idle), { runtime: "claude-code" })).toMatchObject({ state: "agent_idle" });
  });
});

// A finished Claude seat whose last reply quotes a permission question above its complete empty input box and mode bar.
// A bare question there is history (#2520), and since #4648 so is one with its choices: the 2.1.300 menu excerpts
// placed above the same input box are a constructed layout, as promptAboveInput is, and a Claude read takes them as a
// quote. Without the Claude runtime they still read as attention.
const finishedQuoting = ["● Done. The prompt it showed read: Do you want to proceed?", ...input(null)].join("\n");
const finishedPlain = ["● Done.", ...input(null)].join("\n");
const menusAboveInput: Record<string, string> = Object.fromEntries((["bash", "edit", "webFetch"] as const)
  .map(name => [name, [permission[name]!, ...input(null)].join("\n")]));
const verdict = (pane: string, options: Parameters<typeof classifyPaneActivity>[1]) => {
  const { state, reason } = classifyPaneActivity(pane, options);
  return { state, reason };
};

describe("a permission question a finished Claude reply quotes, above its empty input box", () => {
  it("is history: the read is the same as the screen without that line", () => {
    for (const options of [{ runtime: "claude-code" }, { runtime: "claude-code", currentClaudeDialogueOnly: true }]) {
      for (const [quoting, plain] of [[finishedQuoting, finishedPlain], [tall(finishedQuoting), tall(finishedPlain)]] as const) {
        expect(verdict(quoting, options).state, JSON.stringify(options)).not.toBe("attention");
        expect(verdict(quoting, options), JSON.stringify(options)).toEqual(verdict(plain, options));
      }
    }
  });

  it.each(Object.entries(menusAboveInput))("the %s menu's text with its choices, above the input box, is a quote to a Claude read (#4648)", (_name, pane) => {
    for (const options of [{ runtime: "claude-code" }, { runtime: "claude-code", currentClaudeDialogueOnly: true }]) {
      expect(classifyPaneActivity(pane, options).state, JSON.stringify(options)).toBe("agent_idle");
      expect(classifyPaneActivity(tall(pane), options).state, JSON.stringify(options)).toBe("agent_idle");
    }
    expect(classifyPaneActivity(pane).state).toBe("attention");
    expect(classifyPaneActivity(tall(pane)).state).toBe("attention");
  });

  it("changes nothing without the Claude runtime: a bare listed question still reads as attention", () => {
    expect(classifyPaneActivity(finishedQuoting)).toMatchObject({ state: "attention", reason: "permission_prompt" });
    expect(classifyPaneActivity(finishedQuoting, { runtime: "codex" })).toMatchObject({ state: "attention", reason: "permission_prompt" });
  });
});

// #4648's layout, constructed from the report: a finished lead that quoted a peer's permission prompt (once in `rig
// capture` output, once in its reply) above its empty input box, with a custom statusLine row, carrying Claude's
// right-aligned "✔ Update installed" notice, between the box and the bypass-permissions bar.
const reported = ["● Bash(rig capture builder@myrig --lines 12)", "  ⎿  Do you want to proceed?", "     ❯ 1. Yes", "       2. No", "",
  "● The builder is waiting at its permission prompt:", "", "  Do you want to proceed?", "  ❯ 1. Yes", "    2. No", "",
  "✻ Crunched for 11s · done 7:28 PM", "", border, "❯ ", border,
  `  ~/code/myrig (main) · Opus 5.5${" ".repeat(24)}✔ Update installed`, "  ⏵⏵ bypass permissions on (shift+tab to cycle)"].join("\n");
const reportedStock = reported.split("\n").filter(line => !line.includes("Update installed")).join("\n");

describe("#4648: an idle Claude lead that quoted a peer's numbered choices", () => {
  it("reads idle with the report's statusLine row, without it, and in a tall pane", () => {
    for (const pane of [reported, reportedStock, tall(reported)]) {
      for (const options of [{ runtime: "claude-code" }, { runtime: "claude-code", currentClaudeDialogueOnly: true }]) {
        expect(classifyPaneActivity(pane, options), JSON.stringify(options)).toMatchObject({ state: "agent_idle" });
      }
    }
  });

  it("still reads a draft in the box, or a read without the Claude runtime, as before", () => {
    const draft = reported.replace("\n❯ \n", "\n❯ please read your queue\n");
    expect(classifyPaneActivity(draft, { runtime: "claude-code" }).state).toBe("attention");
    expect(classifyPaneActivity(reported).state).toBe("attention");
  });
});

describe("a send to a working Claude seat with quoted approval text", () => {
  async function send(pane: string, hookEvent: "UserPromptSubmit" | "Stop" | null, hookAgeMs = 1_000) {
    const db = createFullTestDb();
    try {
      const repo = new RigRepository(db), registry = new SessionRegistry(db), rig = repo.createRig("quoted-test");
      const node = repo.addNode(rig.id, "worker.a", { runtime: "claude-code", role: "worker" });
      const name = "worker-a@quoted-test";
      const session = registry.registerSession(node.id, name);
      registry.updateStatus(session.id, "running");
      registry.updateBinding(node.id, { tmuxSession: name });
      const generation = registry.currentOccupantTenure(node.id)!.generationUuid;
      const now = new Date("2026-10-25T01:00:00Z");
      const store = new AgentActivityStore({ db, eventBus: new EventBus(db), now: () => now,
        resolveOccupantGeneration: id => registry.currentOccupantTenure(id)?.generationUuid ?? null,
        isRegisteredOccupantGeneration: (id, g) => Boolean(db.prepare("SELECT 1 FROM occupant_tenures WHERE node_id=? AND generation_uuid=?").get(id, g)),
      });
      // A fresh running hook (1 s old) takes the #1864 path; a send-stale idle hook takes the stale-idle veto; none takes
      // the ordinary pane probe.
      if (hookEvent) expect(store.recordHookEvent({ runtime: "claude-code", sessionName: name, hookEvent, generation,
        occurredAt: new Date(now.getTime() - hookAgeMs).toISOString() }).ok).toBe(true);
      const paste = vi.fn(async () => ({ ok: true as const })), enter = vi.fn(async () => ({ ok: true as const }));
      const adapter = { hasSession: async () => true, probeSession: async () => ({ state: "present" as const }),
        getPaneCommand: async () => "claude", getPanePid: async () => null, listPanes: async () => [],
        hasSessionEnv: async () => false, capturePaneContent: vi.fn(async () => pane), sendText: paste, sendKeys: enter,
      } as unknown as TmuxAdapter;
      const transport = new SessionTransport({ db, rigRepo: repo, sessionRegistry: registry, tmuxAdapter: adapter,
        agentActivityStore: store, now: () => now, sleep: async () => undefined, activityEndpointFile: () => null });
      const result = await transport.send(name, "Ordinary synthetic peer message");
      return { result, pasted: paste.mock.calls.length };
    } finally { db.close(); }
  }

  it.each([["the ordinary pane probe", null], ["the fresh running-hook path (#1864)", "UserPromptSubmit"]] as const)(
    "is delivered through %s", async (_path, hook) => {
      const { result, pasted } = await send(working, hook);
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(pasted).toBe(1);
    });

  it.each([["the ordinary pane probe", null], ["the fresh running-hook path (#1864)", "UserPromptSubmit"]] as const)(
    "is delivered in a tall pane, with its input box drawn high, through %s", async (_path, hook) => {
      const { result, pasted } = await send(tall(working), hook);
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(pasted).toBe(1);
    });

  it.each([["the ordinary pane probe", null], ["the fresh running-hook path (#1864)", "UserPromptSubmit"]] as const)(
    "is still refused at a real permission dialogue through %s", async (_path, hook) => {
      for (const pane of [dialogs.permissionBash!, dialogs.mcpMenu!, tall(dialogs.permissionBash!), tall(dialogs.mcpMenu!)]) {
        const { result, pasted } = await send(pane, hook);
        expect(result).toMatchObject({ ok: false, reason: "target_needs_input" });
        expect(pasted).toBe(0);
      }
    });

  it.each([["a send-stale idle hook", "Stop", 90_000], ["the ordinary pane probe", null, 1_000]] as const)(
    "delivers to #4648's idle lead through %s", async (_path, hook, age) => {
      for (const pane of [reported, reportedStock]) {
        const { result, pasted } = await send(pane, hook, age);
        expect(result.ok, JSON.stringify(result)).toBe(true);
        expect(pasted).toBe(1);
      }
    });

  it("delivers to a finished seat quoting a question, with or without its choices, through a send-stale idle hook; a native dialogue is refused", async () => {
    for (const pane of [finishedQuoting, idle, menusAboveInput.bash!, tall(menusAboveInput.edit!)]) {
      const delivered = await send(pane, "Stop", 90_000);
      expect(delivered.result.ok, JSON.stringify(delivered.result)).toBe(true);
      expect(delivered.pasted).toBe(1);
    }
    for (const pane of [nativeDialogs.bash339!, nativeDialogs.ask339!, nativeDialogs.planApproval339!, tall(nativeDialogs.edit330!), readOutside]) {
      const refused = await send(pane, "Stop", 90_000);
      expect(refused.result).toMatchObject({ ok: false, reason: "target_needs_input" });
      expect(refused.pasted).toBe(0);
    }
  });
});

// The prompt for one new MCP server that a finished reply quotes, above Claude's complete empty input box, is history: the
// prompt is current only while nothing but its footer follows its choices.
describe("the prompt for one MCP server, quoted in a finished reply above Claude's empty input box", () => {
  const quotedPrompt = ["● Claude Code asked me this at startup:", ...CLAUDE_MCP_SERVER_PROMPT.split("\n").map(row => `  ${row}`),
    ...input(null)].join("\n");
  it("isn't read as that prompt", () => {
    for (const options of [{ runtime: "claude-code" }, { runtime: "claude-code", currentClaudeDialogueOnly: true }, {}]) {
      expect(classifyPaneActivity(quotedPrompt, options), JSON.stringify(options)).not.toMatchObject({ reason: "selection_prompt" });
    }
    expect(classifyPaneActivity(quotedPrompt, { runtime: "claude-code" })).toMatchObject({ state: "agent_idle" });
  });
});
