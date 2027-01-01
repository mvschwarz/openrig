import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { getActivityLabel, getActivityStateWithSource } from "../src/lib/activity-visuals.js";
import { SeatOverviewTable } from "../src/components/SeatOverviewTable.js";
import { ReactFlowProvider } from "@xyflow/react";
import { RigGroupNode } from "../src/components/topology/RigGroupNode.js";

// The rig card's drill-in link needs a router; a plain anchor stands in for it here.
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  Link: ({ children }: { children?: unknown }) => <a>{children as never}</a>,
}));

const limit = {
  state: "unknown", reason: "usage_limit", rawEvent: "at_limit",
  evidenceSource: "runtime_hook", sampledAt: "2026-10-07T00:00:00.000Z",
  stale: false, fallback: false,
} as const;

afterEach(cleanup);

describe("current usage-limit display", () => {
  it.each([true, false, null])("keeps the limit visible with terminalActive=%s", (terminalActive) => {
    expect(getActivityStateWithSource(limit, terminalActive)).toEqual({ state: "unknown", source: "hook" });
    expect(getActivityLabel("unknown", limit)).toBe("usage limit");
  });

  it.each(["usage_limit", "stale_runtime_hook", "generation_mismatch"])("does not revive stale %s evidence", (reason) => {
    const activity = { ...limit, reason, stale: true };
    expect(getActivityStateWithSource(activity, true)).toEqual({ state: "running", source: "terminal_activity" });
    expect(getActivityLabel("unknown", activity)).toBe("unknown");
  });

  // #99: Claude's typed rate-limit stop, as the daemon serves a limit its activity oracle holds, reads as the limit too,
  // over terminal output; a stale one still doesn't.
  it.each([true, false, null])("shows a Claude seat held at its usage limit as the limit with terminalActive=%s", (terminalActive) => {
    const claude = { ...limit, rawEvent: "StopFailure", rawSubtype: "rate_limit", resetsAt: "2026-10-07T02:00:00.000Z" };
    expect(getActivityStateWithSource(claude, terminalActive)).toEqual({ state: "unknown", source: "hook" });
    expect(getActivityLabel("unknown", claude)).toBe("usage limit");
    expect(getActivityStateWithSource({ ...claude, stale: true }, true)).toEqual({ state: "running", source: "terminal_activity" });
  });

  it("does not promote an untyped reason to a limit", () => {
    const activity = { ...limit, rawEvent: "other" };
    expect(getActivityStateWithSource(activity, true).state).toBe("running");
    expect(getActivityLabel("unknown", activity)).toBe("unknown");
  });

  it.each(["needs_input", "blocked"] as const)("preserves a newer %s visual over a cached limit", (state) => {
    render(<SeatOverviewTable data={{ agentActivity: limit, terminalActive: true } as never}
      activityVisual={{ state, recent: true } as never} />);
    const cell = screen.getByTestId("seat-overview-activity-state");
    expect(cell.getAttribute("data-activity-state")).toBe(state);
    expect(cell.textContent).not.toContain("usage limit");
  });

  it("shows the limit in seat details even with a recent activity visual", () => {
    render(<SeatOverviewTable data={{ agentActivity: limit, terminalActive: true } as never}
      activityVisual={{ state: "active", recent: true } as never} />);
    const cell = screen.getByTestId("seat-overview-activity-state");
    expect(cell.textContent).toContain("usage limit");
    expect(cell.getAttribute("data-activity-state")).toBe("unknown");
    expect(cell.className).not.toContain("active-shimmer");
  });

  // #99: the rig card's active count is terminal output; it says how many of those seats are held at their usage limit.
  it("says how many of a rig's active seats are held at their usage limit", () => {
    const data = { rigId: "r1", rigName: "r1", collapsed: true, status: "running", nodeCount: 3, runningCount: 3, activeCount: 2,
      activeAtUsageLimitCount: 1, onToggle: () => {} };
    const { container } = render(<ReactFlowProvider><RigGroupNode {...({ id: "r1", data } as never)} /></ReactFlowProvider>);
    expect(container.textContent).toContain("2 active (1 at limit)");
  });

  // Studio shows the held limit's reset beside the label, from the daemon's authoritative reading: ahead, or passed with
  // recovery unconfirmed. Without that reading it says only "usage limit", as before.
  it.each([
    ["pending", "2099-01-01T09:00:00.000Z", "usage limit · resets 2099-01-01 09:00Z"],
    ["passed", "2020-01-01T09:00:00.000Z", "usage limit · reset 2020-01-01 09:00Z passed; not seen working since"],
    ["unknown", null, "usage limit · reset not stated"],
  ] as const)("shows a Claude limit's reset (%s) in the seat overview", (reset, resetsAt, label) => {
    const claude = { ...limit, rawEvent: "StopFailure", rawSubtype: "rate_limit" };
    render(<SeatOverviewTable data={{ agentActivity: claude, terminalActive: false,
      activityState: { usageLimit: { observedAt: "2020-01-01T00:00:00.000Z", resetsAt, reset } } } as never} />);
    expect(screen.getByTestId("seat-overview-activity-state").textContent).toContain(label);
  });

  // The daemon keeps a counted question or a sign-in/billing failure over the limit; its held limit is still served beside it
  // (activityState.usageLimit), and Studio shows that reset next to the label that won, a recent visual included. A cached
  // legacy limit alone, with no served hold, adds nothing.
  it.each([
    ["a counted question", { state: "needs_input", reason: "permission_prompt", evidenceSource: "runtime_hook", sampledAt: "2026-10-07T00:00:00.000Z", stale: false }],
    ["a sign-in failure", { state: "unknown", reason: "provider_auth_error", rawEvent: "StopFailure", rawSubtype: "authentication_failed", evidenceSource: "runtime_hook", sampledAt: "2026-10-07T00:00:00.000Z", stale: false, fallback: false }],
    ["a billing failure", { state: "unknown", reason: "provider_billing_error", rawEvent: "StopFailure", rawSubtype: "billing_error", evidenceSource: "runtime_hook", sampledAt: "2026-10-07T00:00:00.000Z", stale: false, fallback: false }],
  ] as const)("shows the held reset beside %s", (_name, activity) => {
    render(<SeatOverviewTable data={{ agentActivity: activity, terminalActive: false,
      activityState: { usageLimit: { observedAt: "2020-01-01T00:00:00.000Z", resetsAt: null, reset: "unknown" } } } as never} />);
    expect(screen.getByTestId("seat-overview-activity-state").textContent).toContain("usage limit, reset not stated");
  });
  it("shows a served hold's reset beside a recent visual, and nothing for a recent visual with no served hold", () => {
    render(<SeatOverviewTable data={{ agentActivity: { ...limit, rawEvent: "StopFailure", rawSubtype: "rate_limit" }, terminalActive: true,
      activityState: { usageLimit: { observedAt: "2020-01-01T00:00:00.000Z", resetsAt: "2099-01-01T09:00:00.000Z", reset: "pending" } } } as never}
      activityVisual={{ state: "needs_input", recent: true } as never} />);
    expect(screen.getByTestId("seat-overview-activity-state").textContent).toContain("resets 2099-01-01 09:00Z");
    cleanup();
    render(<SeatOverviewTable data={{ agentActivity: { state: "running", reason: "x", evidenceSource: "runtime_hook", sampledAt: "2026-10-07T00:00:00.000Z" }, terminalActive: true } as never}
      activityVisual={{ state: "needs_input", recent: true } as never} />);
    expect(screen.getByTestId("seat-overview-activity-state").textContent).not.toContain("usage limit");
  });

  // A served hold beside a current sign-in or billing failure: the failure is what the seat shows, with the held reset, never
  // active or idle from terminal output or a recent active visual, and no active shimmer. A question or a block still wins.
  it.each([
    ["sign-in failed", { state: "unknown", reason: "provider_auth_error", rawEvent: "StopFailure", rawSubtype: "authentication_failed", evidenceSource: "runtime_hook", sampledAt: "2026-10-07T00:00:00.000Z", stale: false, fallback: false }],
    ["billing failed", { state: "unknown", reason: "provider_billing_error", rawEvent: "StopFailure", rawSubtype: "billing_error", evidenceSource: "runtime_hook", sampledAt: "2026-10-07T00:00:00.000Z", stale: false, fallback: false }],
  ] as const)("a served hold beside a current failure shows the failure (%s) with the reset, not active", (words, activity) => {
    const held = { usageLimit: { observedAt: "2020-01-01T00:00:00.000Z", resetsAt: "2099-01-01T09:00:00.000Z", reset: "pending" } };
    for (const visual of [undefined, { state: "active", recent: true }]) {
      render(<SeatOverviewTable data={{ agentActivity: activity, terminalActive: true, activityState: held } as never} activityVisual={visual as never} />);
      const cell = screen.getByTestId("seat-overview-activity-state");
      expect(cell.textContent?.startsWith(`${words} · usage limit, resets 2099-01-01 09:00Z`)).toBe(true);
      expect(cell.textContent).not.toMatch(/^(active|idle)/);
      expect(cell.className).not.toContain("topology-table-active-shimmer");
      cleanup();
    }
    render(<SeatOverviewTable data={{ agentActivity: activity, terminalActive: true, activityState: held } as never} activityVisual={{ state: "needs_input", recent: true } as never} />);
    expect(screen.getByTestId("seat-overview-activity-state").textContent).toContain("needs input");
  });
});
