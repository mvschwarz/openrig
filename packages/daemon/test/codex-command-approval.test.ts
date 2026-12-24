import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { currentCodexCommandApproval, isCodexCommandApprovalEvidence } from "../src/domain/codex-command-approval.js";
import { classifyPaneActivity } from "../src/domain/session-transport.js";
import { SeatStructuralActivityService, type StructuralObservation } from "../src/domain/seat-structural-activity-service.js";
import { hookOrPaneActivity } from "../src/domain/node-inventory.js";
import type { AgentActivity } from "../src/domain/types.js";

// Codex 0.171.0's command approval as a Codex starter seat drew it in the 0.7.26 re-walk, from the person's own captures.
const APPROVAL = readFileSync(new URL("./fixtures/codex-command-approval-0.171.0.txt", import.meta.url), "utf8");
const CLAIM = "$ rig queue claim qitem-20261128145954-d25855fe";
// The usage-limit menu the same Codex draws (a lane capture, 2026-11-28): a choice, not a permission question.
const USAGE_LIMIT = [
  "■ You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to",
  "purchase more credits or try again at Dec 3rd, 2026 3:04 PM.",
  "  Approaching rate limits",
  "  Switch to gpt-6-luna for lower credit usage?",
  "› 1. Switch to gpt-6-luna                   Fast and affordable model for easier",
  "                                            tasks.",
  "  2. Keep current model",
  "  3. Keep current model (never show again)  Hide future rate limit reminders",
  "                                            about switching models",
  "  enter select · esc back",
].join("\n");
// What the pane shows once the approval is answered: the dialog is gone and the turn runs on.
const ANSWERED = [
  "✔ You approved codex to run rig queue claim qitem-20261128145954-d25855fe this",
  "  time",
  "",
  "• Ran rig queue claim qitem-20261128145954-d25855fe",
  "",
  "◦ Working (25s • esc to interrupt)",
  "",
  "› Ask Codex to do anything",
].join("\n");

describe("Codex's command approval (the 0.7.26 re-walk's silent sandbox prompt)", () => {
  it("reads the open dialog, naming its command", () => {
    expect(currentCodexCommandApproval(APPROVAL)).toBe(`Would you like to run the following command? ${CLAIM}`);
    expect(isCodexCommandApprovalEvidence(currentCodexCommandApproval(APPROVAL))).toBe(true);
  });

  it.each([
    ["the answered dialog", ANSWERED],
    ["a later composer under the dialog", `${APPROVAL}\n• Ran it\n\n› Ask Codex to do anything`],
    ["the dialog without its footer", APPROVAL.replace("Press enter to confirm or esc to cancel", "")],
    ["the dialog without its command", APPROVAL.replace(`  ${CLAIM}\n`, "")],
    ["the dialog with no highlighted answer", APPROVAL.replace("› 1.", "  1.")],
    ["quoted in a reply", APPROVAL.split("\n").map(line => `> ${line}`).join("\n")],
    ["the usage-limit menu", USAGE_LIMIT],
  ])("doesn't read %s", (_name, pane) => {
    expect(currentCodexCommandApproval(pane)).toBeNull();
  });

  it("names only its own evidence, not a question line matched elsewhere", () => {
    for (const other of ["Would you like to run the following command?", "Do you want to proceed?", "", null, undefined]) {
      expect(isCodexCommandApprovalEvidence(other)).toBe(false);
    }
  });

  it("a Codex pane reads it as a permission prompt; a runtime-free read and the usage-limit menu stay a choice", () => {
    expect(classifyPaneActivity(APPROVAL, { runtime: "codex" })).toEqual({ state: "attention", reason: "permission_prompt",
      evidence: `Would you like to run the following command? ${CLAIM}` });
    expect(classifyPaneActivity(APPROVAL, {})).toMatchObject({ state: "attention", reason: "selection_prompt" });
    expect(classifyPaneActivity(USAGE_LIMIT, { runtime: "codex" })).toMatchObject({ state: "attention", reason: "selection_prompt" });
    expect(classifyPaneActivity(ANSWERED, { runtime: "codex" }).reason).not.toBe("permission_prompt");
  });

  it("the structural sweep reads a Codex seat's approval as a permission prompt, with the command as its evidence", async () => {
    const at = new Date("2026-11-28T15:07:39.000Z");
    const structural = new SeatStructuralActivityService({ capturePaneContent: async () => APPROVAL } as never, () => at);
    const frame = await structural.pollSeat("dev-build@starter",
      new Map([["dev-build@starter", { text: APPROVAL, capturedAt: at, pane: { id: "%5", pid: 4100 } }]]), "codex", null, at);
    expect(frame).toMatchObject({ state: "attention", reason: "permission_prompt", evidence: `Would you like to run the following command? ${CLAIM}` });
    // Another runtime's seat keeps the runtime-free reading.
    const claude = await structural.pollSeat("other@starter",
      new Map([["other@starter", { text: APPROVAL, capturedAt: at, pane: { id: "%6", pid: 4200 } }]]), "claude-code", null, at);
    expect(claude?.reason).not.toBe("permission_prompt");
  });
});

describe("a Codex seat with hooks: the served activity names the command (a card showed no command)", () => {
  // Codex's PermissionRequest hook reads unknown; once a pane read confirms the prompt, the daemon records this hook,
  // which outranks the pane reading and names only its own event.
  const confirmed = (eventAt: string): AgentActivity => ({ state: "needs_input", reason: "permission_prompt",
    evidenceSource: "runtime_hook", sampledAt: eventAt, eventAt, evidence: "PermissionPromptConfirmed",
    rawEvent: "PermissionPromptConfirmed", rawSubtype: null, runtime: "codex", fallback: false, stale: false, generation: "g1" });
  const pane = (observedAt: string, text = APPROVAL): StructuralObservation => ({
    ...classifyPaneActivity(text, { runtime: "codex" }), observedAt, captureStartedAt: observedAt } as StructuralObservation);
  const CONFIRMED_AT = "2026-12-08T12:10:03.000Z";

  it("a pane reading taken after the confirmation lends the hook its command", () => {
    expect(hookOrPaneActivity(confirmed(CONFIRMED_AT), pane("2026-12-08T12:10:05.000Z"), false, "codex")).toEqual({
      source: "hook",
      activity: { ...confirmed(CONFIRMED_AT), evidence: `Would you like to run the following command? ${CLAIM}` },
    });
  });

  it.each([
    ["an earlier pane reading (it may be an earlier prompt)", pane("2026-12-08T12:10:01.000Z"), "codex"],
    ["a later reading that isn't the approval", pane("2026-12-08T12:10:05.000Z", ANSWERED), "codex"],
    ["another runtime's seat", pane("2026-12-08T12:10:05.000Z"), "claude-code"],
    ["no pane reading", null, "codex"],
  ])("keeps the hook as it is with %s", (_name, structural, runtime) => {
    expect(hookOrPaneActivity(confirmed(CONFIRMED_AT), structural, false, runtime)).toEqual({ source: "hook", activity: confirmed(CONFIRMED_AT) });
  });
});
