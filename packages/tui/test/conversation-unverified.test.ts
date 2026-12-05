// #4443: the agent page shows a ready runtime's unproven conversation as its own fact, beside activity.
import { describe, expect, it } from "vitest";
import { demoSnapshot } from "../src/demo-data.js";
import { renderScreen } from "../src/render.js";
import { createViewState } from "../src/state.js";
import type { FleetSnapshot } from "../src/types.js";

const UNPROVEN = "Codex resume could not be proven within the resume window: no_log_row. The session was preserved; nothing was restarted.";

function agentPage(snap: FleetSnapshot): string {
  const view = createViewState({ instanceId: "conversation-unverified", getSnapshot: () => snap });
  view.dispatch({ type: "drill", resource: "agent", name: "dev50.guard", target: { host: "vm-host", rig: "openrig-build", pod: "dev50" } });
  const screen = renderScreen(view.get(), snap, { cols: 160, rows: 160 });
  return screen.lines.map((line) => line.slice(screen.explorerWidth + 1)).join("\n").replace(/\s+/g, " ");
}

describe("agent page: conversation beside a ready runtime (#4443)", () => {
  it("shows an unproven conversation with its receipt, and nothing for a seat without one", () => {
    const snap = demoSnapshot();
    const guard = snap.hosts[0]!.rigs[0]!.pods[0]!.agents.find((agent) => agent.name === "dev50.guard")!;
    expect(agentPage(snap)).not.toContain("conversation unverified since");
    guard.conversationUnverified = { since: "2026-12-04T15:00:20Z", detail: UNPROVEN };
    const page = agentPage(snap);
    expect(page).toContain("CURRENT ACTIVITY");
    expect(page).toMatch(/conversation:? unverified since /);
    expect(page).toContain("the runtime is ready, but the conversation it was asked to resume isn't proven");
    expect(page).toContain("no_log_row");
  });
});
