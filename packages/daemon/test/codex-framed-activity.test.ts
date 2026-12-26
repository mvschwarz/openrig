// #5213: Codex 0.179 draws its input box between two rules, with its footer right under the closing rule. #5283 taught
// the box readers that layout. These are the readers it didn't reach: the pane-activity classifier, whose last rows read
// were the closing rule, the status line and the hint; the idle evidence's notice check, which met the opening rule
// above the box; and the box's own reading of a draft whose second row starts with `›`.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { annotateInputBox, classifyPaneActivity, codexFrameRulesAsBlank, readInputBox } from "../src/domain/session-transport.js";
import { codexIdleEvidence } from "../src/domain/seat-structural-activity-service.js";
import { CODEX_FRAME_RULE, CODEX_FRAME_STATUS, codexFramedComposer } from "./fixtures/codex-framed-composer.js";

const AFTER_TWO_TURNS = readFileSync(new URL("./fixtures/input-box/codex-0.179.0/after-two-turns.txt", import.meta.url), "utf8");
// Edit: the frame's last completion row, the row above the box, replaced by a Codex usage notice.
const LAST_COMPLETION = "  Worked for 2s • 09:55";
const NOTICE_ABOVE_BOX = `${AFTER_TWO_TURNS.slice(0, AFTER_TWO_TURNS.lastIndexOf(LAST_COMPLETION))}⚠ Heads up, you have less than 5% of your weekly limit left.${
  AFTER_TWO_TURNS.slice(AFTER_TWO_TURNS.lastIndexOf(LAST_COMPLETION) + LAST_COMPLETION.length)}`;
const RUNTIMES = [["no runtime", {}], ["the Codex runtime", { runtime: "codex" as const }]] as const;

describe("Codex 0.179's framed box, read by the activity readers (#5213)", () => {
  it.each(RUNTIMES)("the issue's idle screen reads idle with %s", (_label, options) => {
    expect(classifyPaneActivity(codexFramedComposer(), options)).toMatchObject({ state: "agent_idle", reason: "idle_prompt" });
    expect(classifyPaneActivity(codexFramedComposer(undefined, [CODEX_FRAME_STATUS]), options).state).toBe("agent_idle");
  });

  it.each(RUNTIMES)("a real 0.179.0 seat after two turns reads idle with %s, and holds idle evidence", (_label, options) => {
    expect(classifyPaneActivity(AFTER_TWO_TURNS, options)).toMatchObject({ state: "agent_idle", reason: "idle_prompt" });
    expect(codexIdleEvidence(AFTER_TWO_TURNS)).toBe(true);
  });

  it.each(RUNTIMES)("a usage notice right above the box is idle evidence, with %s (edit)", (_label, options) => {
    expect(classifyPaneActivity(NOTICE_ABOVE_BOX, options).state).toBe("agent_idle");
    expect(codexIdleEvidence(NOTICE_ABOVE_BOX)).toBe(true);
  });

  it.each(RUNTIMES)("control: a running turn above the framed box still reads working, with %s", (_label, options) => {
    const running = codexFramedComposer().replace("  Worked for 5m 15s • 7:12 PM", "• Working (12s • esc to interrupt)");
    expect(classifyPaneActivity(running, options).state).toBe("agent_active");
  });

  it("reads only a complete frame's two rules as blank rows", () => {
    const lines = codexFramedComposer().split("\n");
    const open = lines.indexOf(CODEX_FRAME_RULE), close = lines.lastIndexOf(CODEX_FRAME_RULE);
    expect(codexFrameRulesAsBlank(lines)).toEqual(lines.map((row, i) => (i === open || i === close ? "" : row)));
  });

  it.each([
    ["missing opening rule", codexFramedComposer().replace(`${CODEX_FRAME_RULE}\n›`, "›")],
    ["missing closing rule", codexFramedComposer().replace(`\n${CODEX_FRAME_RULE}\n${CODEX_FRAME_STATUS}`, `\n${CODEX_FRAME_STATUS}`)],
    ["typed rule within a longer draft", codexFramedComposer(`draft\n${CODEX_FRAME_RULE}\nmore draft`)],
    ["quoted frame in a draft", codexFramedComposer(`draft\n${CODEX_FRAME_RULE}\n› quoted prompt\n${CODEX_FRAME_RULE}`)],
    ["closing rule reused as an opening rule", codexFramedComposer().replace(`${CODEX_FRAME_RULE}\n›`, `${CODEX_FRAME_RULE}\n› older draft\n${CODEX_FRAME_RULE}\n›`)],
    ["framed transcript followed by output", `${codexFramedComposer()}• Still working\n`],
    ["Claude's framed box", `${"─".repeat(40)}\n❯ \n${"─".repeat(40)}\n  ? for shortcuts`],
  ])("control: leaves the rules of a screen that isn't a complete framed Codex box as they are (%s)", (_label, pane) => {
    const lines = pane.split("\n");
    expect(codexFrameRulesAsBlank(lines)).toEqual(lines);
  });
});

describe("a framed Codex draft whose second row starts with `›` (#5213)", () => {
  const pane = codexFramedComposer("a draft not sent\n› nested prompt");
  const lines = pane.split("\n");
  const y = lines.indexOf("  › nested prompt");
  const cursor = { x: 2 + "› nested prompt".length, y, width: 80, height: lines.length - 1 };

  it("reads as the person's draft, so a send refuses over it", () => {
    expect(annotateInputBox(pane, cursor, "codex").status).toBe("typed");
    // The box holds that text. Its row break could be a newline or a space, so the reading is ambiguous, as for any
    // draft whose first row ends short (boxHoldsText); before, the box wasn't recognized at all.
    expect(readInputBox(pane, "codex", "a draft not sent\n› nested prompt")).toBe("ambiguous");
    expect(readInputBox(pane, "codex", "anything")).toBe("other");
  });

  it.each(RUNTIMES)("a draft whose last row is a bare prompt glyph doesn't read idle, with %s", (_label, options) => {
    for (const glyph of ["›", "❯"]) {
      const draft = codexFramedComposer(`unsent draft\n${glyph}`);
      expect(codexFrameRulesAsBlank(draft.split("\n"))).toEqual(draft.split("\n"));
      expect(classifyPaneActivity(draft, options).state).not.toBe("agent_idle");
    }
  });

  it("control: a numbered second row still reads unrecognized, as before", () => {
    expect(readInputBox(codexFramedComposer("pick one\n› 1. Yes"), "codex", "pick one")).toBe("unrecognized");
  });
});
