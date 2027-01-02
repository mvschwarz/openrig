import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { SeatActivityService } from "../src/domain/seat-activity-service.js";
import { SeatStructuralActivityService } from "../src/domain/seat-structural-activity-service.js";
import { CODEX_ACTIVITY_RUNG_INVENTORY } from "../src/domain/activity-taxonomy.js";
import { attachAgentActivity } from "../src/domain/node-inventory.js";

// Sanitized Codex 0.169.0 idle captures (completed prompt without warnings,
// rate-limit warning above the composer, and the Warnings modal after a compact error).
const COMPLETED_NO_WARNINGS = [
  "  Finished the task. Queue is empty.",
  "",
  "  Worked for 6m 0s • 03:09",
  "",
  "",
  "› Ask Codex to do anything",
  "",
  "  GPT-6.1-Sol medium · ~/example/work…",
  "  ← for agents · ? for shortcuts",
].join("\n");

const WARNING_ABOVE_IDLE_PROMPT = [
  "⚠ Heads up, you have less than 5% of your",
  "  weekly limit left. Run /status for a",
  "  breakdown.",
  "",
  "",
  "› Ask Codex to do anything",
  "",
  "  GPT-6.1-Sol medium · ~/example/work…",
  "  ← for agents · ? for shortcuts",
].join("\n");

// Edit: the same frame with its box between two rules, as Codex 0.177.3 draws it.
const WARNING_ABOVE_RULED_BOX = WARNING_ABOVE_IDLE_PROMPT.replace("\n› Ask Codex to do anything\n\n",
  `\n${"─".repeat(80)}\n› Ask Codex to do anything\n${"─".repeat(80)}\n`);

const WARNINGS_MODAL_IDLE = [
  "■ Error running remote compact task: You’ve hit your usage limit. Visit",
  "https://chatgpt.com/settings/usage to purchase more credits or try again",
  "at Dec 10th, 2026 9:14 AM.",
  "",
  "",
  "  Warnings",
  "",
  "  No warnings",
  "",
  "  k keep & next · esc dismiss & close · ^o copy · ←/→ warning",
].join("\n");

const WORKING_SCREEN = readFileSync(
  new URL("./fixtures/input-box/codex-0.167.0/working.txt", import.meta.url),
  "utf8",
);

const STREAMING_NO_SPINNER = [
  "• Streaming an unfinished answer line 1",
  "",
  "",
  "› Ask Codex to do anything",
  "",
  "  GPT-6.1-Sol medium · ~/example/work…",
  "  ← for agents · ? for shortcuts",
].join("\n");

// The captured 0.167 working frame with its status row (spinner) hidden: output above an empty composer, no completion row.
const WORKING_SPINNER_HIDDEN = WORKING_SCREEN.split("\n")
  .filter((row) => !/Working \(|Tip:/.test(row)).join("\n");

// #5213: the same screen as Codex 0.179 draws it, the box's padding rows above and below its prompt row drawn as rules.
function framedComposer(screen: string): string {
  const lines = screen.split("\n");
  const prompt = lines.findIndex((row) => row.startsWith("› "));
  if (lines[prompt - 1] !== "" || lines[prompt + 1] !== "") throw new Error("the box's padding rows aren't blank");
  lines[prompt - 1] = "─".repeat(40);
  lines[prompt + 1] = "─".repeat(40);
  return lines.join("\n");
}

// A completed frame drawn by a Codex version OpenRig has not recorded.
const UNKNOWN_VERSION_IDLE = [
  "╭──────────────────────────╮",
  "│ >_ OpenAI Codex (v99.0.0) │",
  "╰──────────────────────────╯",
  "",
  ...COMPLETED_NO_WARNINGS.split("\n"),
].join("\n");

function makeCodexHarness(initialScreen: string) {
  let time = Date.parse("2026-12-04T07:50:00.200Z");
  let screen = initialScreen;
  let pane = { id: "%10", pid: 9040 };
  let windowActivitySec = Math.floor(time / 1000) - 60;
  const session = "worker@fixture";
  const node = "node-codex-1";
  const structural = new SeatStructuralActivityService(
    { capturePaneContent: async () => screen } as never,
    () => new Date(time),
  );
  const oracle = new SeatActivityService({
    tmux: { readPaneLastActivity: async () => windowActivitySec },
    defaultWindowSeconds: 3,
    now: () => new Date(time),
    structuralActivity: structural,
  } as never);
  oracle.declareRungInventory({ seatNodeId: node, sessionName: session }, CODEX_ACTIVITY_RUNG_INVENTORY);
  oracle.recordCodexOccupant(node, { paneId: pane.id, pid: pane.pid });

  const capture = async () => structural.pollSeat(
    session,
    new Map([[session, { text: screen, capturedAt: new Date(time + 50), pane }]]),
    "codex",
    null,
    new Date(time),
  );

  // Mirror startup.ts order: SeatActivityService runs first, then SeatStructuralActivityService.
  const tickActivityFirst = async (stepMs = 1000) => {
    time += stepMs;
    await oracle.pollSeat(session);
    await capture();
  };

  return {
    session,
    node,
    structural,
    oracle,
    capture,
    tickActivityFirst,
    now: () => new Date(time),
    setScreen: (next: string) => { screen = next; },
    setPane: (next: { id: string; pid: number }) => { pane = next; },
    bumpWindowActivity: () => { windowActivitySec = Math.floor(time / 1000); },
    setWindowActivitySec: (sec: number) => { windowActivitySec = sec; },
    advance: (ms: number) => { time += ms; },
    state: () => oracle.getSeatState(node)!,
  };
}

describe("Codex idle no-op PTY redraws never flip the activity oracle to working", () => {
  it.each([
    ["warning banner above a ruled box", WARNING_ABOVE_RULED_BOX],
    ["completed idle prompt without warnings", COMPLETED_NO_WARNINGS],
    ["warning banner above idle prompt", WARNING_ABOVE_IDLE_PROMPT],
    ["completed idle prompt without warnings, its box between two rules", framedComposer(COMPLETED_NO_WARNINGS)],
    ["warning banner above idle prompt, its box between two rules", framedComposer(WARNING_ABOVE_IDLE_PROMPT)],
  ])("keeps %s idle across periodic window_activity bumps with identical pane text", async (_label, idleScreen) => {
    const h = makeCodexHarness(idleScreen);
    // Establish settled idle state (two captures of identical screen).
    await h.capture();
    await h.tickActivityFirst();
    expect(h.state().activity).toBe("idle-at-prompt");
    const seqBefore = h.state().seq;

    // Simulate a periodic background rate-limit refresh writing a byte-identical redraw to the PTY.
    h.advance(1000);
    h.bumpWindowActivity();
    await h.oracle.pollSeat(h.session);
    expect(h.state().activity).toBe("idle-at-prompt");
    await h.capture();

    for (let i = 0; i < 4; i++) {
      await h.tickActivityFirst();
      expect(h.state().activity).toBe("idle-at-prompt");
    }
    expect(h.state().seq).toBe(seqBefore);
  });

  // Unchanged text alone is not idle evidence: each of these screens, captured identically while the pane is written to,
  // keeps reporting working through window motion.
  async function expectWritesReadWorking(h: ReturnType<typeof makeCodexHarness>) {
    for (let i = 0; i < 3; i++) {
      h.advance(1000);
      h.bumpWindowActivity();
      await h.oracle.pollSeat(h.session);
      await h.capture();
      expect(h.structural.getStructuralActivity(h.session)?.codexUnchangedFrame).toBeUndefined();
      await h.tickActivityFirst();
      expect(h.state().activity).toBe("working");
    }
  }

  it("keeps repeated captures of an unrecognized Codex version reporting working while it writes", async () => {
    const h = makeCodexHarness(UNKNOWN_VERSION_IDLE);
    await h.capture();
    await h.tickActivityFirst();
    expect(h.structural.getStructuralActivity(h.session)?.reason).toBe("unrecognized_client_version");
    await expectWritesReadWorking(h);
  });

  it("keeps unfinished output with the spinner hidden reporting working while it writes, after an idle period", async () => {
    const h = makeCodexHarness(COMPLETED_NO_WARNINGS);
    await h.capture();
    await h.tickActivityFirst();
    expect(h.state().activity).toBe("idle-at-prompt");
    // The idle evidence goes away: the frame now shows output above the composer with no completion row.
    h.setScreen(WORKING_SPINNER_HIDDEN);
    await h.capture();
    await expectWritesReadWorking(h);
  });

  it("lets an unrecognized Warnings modal fall back to window motion", async () => {
    // OpenRig does not recognize the Warnings modal as idle, so unchanged captures of it prove nothing.
    const h = makeCodexHarness(WARNINGS_MODAL_IDLE);
    await h.capture();
    await h.tickActivityFirst();
    expect(h.structural.getStructuralActivity(h.session)?.state).toBe("unknown");
    await expectWritesReadWorking(h);
  });

  it("still flips to working promptly when real Codex work starts after an idle period", async () => {
    const h = makeCodexHarness(COMPLETED_NO_WARNINGS);
    await h.capture();
    await h.tickActivityFirst();
    expect(h.state().activity).toBe("idle-at-prompt");

    // A real turn starts: window_activity bumps and the pane shows active work.
    h.advance(1000);
    h.bumpWindowActivity();
    h.setScreen(WORKING_SCREEN);
    await h.oracle.pollSeat(h.session);
    await h.capture();
    await h.tickActivityFirst();
    expect(h.state().activity).toBe("working");
  });

  it("still flips to working when visible streaming text changes without a working spinner", async () => {
    const h = makeCodexHarness(COMPLETED_NO_WARNINGS);
    await h.capture();
    await h.tickActivityFirst();
    expect(h.state().activity).toBe("idle-at-prompt");

    // Spinner-hidden streaming changes the visible pane text.
    h.advance(1000);
    h.bumpWindowActivity();
    h.setScreen(STREAMING_NO_SPINNER);
    await h.oracle.pollSeat(h.session);
    await h.capture();
    await h.tickActivityFirst();
    expect(h.state().activity).toBe("working");
  });

  it("falls back to working if structural capture stops refreshing after a window_activity bump", async () => {
    const h = makeCodexHarness(COMPLETED_NO_WARNINGS);
    await h.capture();
    await h.tickActivityFirst();
    expect(h.state().activity).toBe("idle-at-prompt");

    h.advance(1000);
    h.bumpWindowActivity();
    // Structural stops running; after the brief confirmation window (<2s), window_activity takes over.
    await h.oracle.pollSeat(h.session);
    expect(h.state().activity).toBe("idle-at-prompt");
    h.advance(2100);
    await h.oracle.pollSeat(h.session);
    expect(h.state().activity).toBe("working");
  });

  it("preserves motion fallback at a 2000ms sampling cadence when structural capture stops", async () => {
    let time = Date.parse("2026-12-04T07:50:00.200Z");
    const pane = { id: "%10", pid: 9040 };
    let windowActivitySec = Math.floor(time / 1000) - 60;
    const session = "worker@fixture";
    const node = "node-codex-2s";
    const structural = new SeatStructuralActivityService(
      { capturePaneContent: async () => COMPLETED_NO_WARNINGS } as never,
      () => new Date(time),
    );
    const oracle = new SeatActivityService({
      tmux: { readPaneLastActivity: async () => windowActivitySec },
      defaultWindowSeconds: 3,
      pollIntervalMs: 2000,
      now: () => new Date(time),
      structuralActivity: structural,
    } as never);
    oracle.declareRungInventory({ seatNodeId: node, sessionName: session }, CODEX_ACTIVITY_RUNG_INVENTORY);
    oracle.recordCodexOccupant(node, { paneId: pane.id, pid: pane.pid });
    const capture = () => structural.pollSeat(
      session,
      new Map([[session, { text: COMPLETED_NO_WARNINGS, capturedAt: new Date(time + 50), pane }]]),
      "codex",
      null,
      new Date(time),
    );
    await capture();
    time += 1000;
    await oracle.pollSeat(session);
    await capture();
    expect(oracle.getSeatState(node)!.activity).toBe("idle-at-prompt");

    // Structural capture stops; real output arrives at +2.1s, sampled at +2.2s and +4.2s.
    time += 2000;
    windowActivitySec = Math.floor((time - 100) / 1000);
    await oracle.pollSeat(session);
    expect(oracle.getSeatState(node)!.activity).toBe("idle-at-prompt");
    time += 2000;
    await oracle.pollSeat(session);
    expect(oracle.getSeatState(node)!.activity).toBe("working");
  });

  it("does not carry unchanged-pane proof across a pane process restart", async () => {
    const h = makeCodexHarness(WARNING_ABOVE_IDLE_PROMPT);
    await h.capture();
    await h.tickActivityFirst();
    expect(h.state().activity).toBe("idle-at-prompt");

    // In-place restart changes the pane PID.
    h.advance(1000);
    h.setPane({ id: "%10", pid: 9999 });
    h.oracle.recordCodexOccupant(h.node, { paneId: "%10", pid: 9999 });
    h.bumpWindowActivity();
    await h.capture();
    await h.oracle.pollSeat(h.session);
    expect(h.state().activity).toBe("working");
  });

  it("keeps legacy attachAgentActivity idle on a confirmed post-write no-op redraw above a warning", async () => {
    const h = makeCodexHarness(WARNING_ABOVE_IDLE_PROMPT);
    await h.capture();
    h.advance(1000);
    h.bumpWindowActivity();
    const writeSec = Math.floor(h.now().getTime() / 1000);
    h.advance(1100);
    await h.capture();
    await h.oracle.pollSeat(h.session);
    const out = await attachAgentActivity(
      [{ canonicalSessionName: h.session, nodeId: h.node, runtime: "codex", attachmentType: "tmux", logicalId: "dev.worker" }] as never,
      {
        now: h.now(),
        tmuxAdapter: { hasSession: async () => true } as never,
        activityStore: { getLatestForNode: () => null } as never,
        structuralActivity: h.structural,
        seatActivity: {
          getSeatActivity: () => ({
            paneId: h.session,
            isActiveWithinWindow: true,
            silenceWindowSeconds: 3,
            lastActivityAt: new Date(writeSec * 1000).toISOString(),
            lastObservedAt: h.now().toISOString(),
          }),
        },
      },
    );
    expect(out[0]!.agentActivity?.state).toBe("idle");
  });
});
