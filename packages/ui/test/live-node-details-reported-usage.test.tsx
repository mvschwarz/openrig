import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { ContextUsageSection } from "../src/components/LiveNodeDetails.js";

function dataWith(overrides: Record<string, unknown>) {
  return { contextUsage: { availability: "unknown", reason: "window_capacity_unknown", source: "runner_reported",
    reporter: "harness", usedPercentage: null, remainingPercentage: null, contextWindowSize: null,
    totalInputTokens: null, totalOutputTokens: null, sampledAt: "2026-12-17T10:00:00Z", fresh: true, ...overrides } } as never;
}

describe("ContextUsageSection reported usage", () => {
  it("shows the reported usage count for a count-only report whose percentage and window are unknown", () => {
    render(<ContextUsageSection data={dataWith({ currentUsage: "12000" })} />);
    expect(screen.getByText("unknown (window_capacity_unknown)")).toBeTruthy();
    expect(screen.getByText("Reported usage")).toBeTruthy();
    expect(screen.getByText("12000")).toBeTruthy();
  });

  it("omits the row when no usage count is reported", () => {
    render(<ContextUsageSection data={dataWith({ currentUsage: null })} />);
    expect(screen.queryByText("Reported usage")).toBeNull();
  });

  it("shows the row for a known reading that carries the count", () => {
    render(<ContextUsageSection data={dataWith({ availability: "known", reason: null, usedPercentage: 12,
      remainingPercentage: 88, contextWindowSize: 100000, currentUsage: "12000" })} />);
    expect(screen.getByText("Reported usage")).toBeTruthy();
    expect(screen.getByText("12000")).toBeTruthy();
  });

  it("does not display structured Codex usage as a reported token count", () => {
    const currentUsage = JSON.stringify({ last_token_usage: { total_tokens: 12000 }, model_context_window: 100000 });
    render(<ContextUsageSection data={dataWith({ availability: "known", reason: null, source: "codex_token_count_jsonl",
      reporter: undefined, usedPercentage: 12, remainingPercentage: 88, contextWindowSize: 100000, currentUsage })} />);
    expect(screen.getByText("12%")).toBeTruthy();
    expect(screen.queryByText("Reported usage")).toBeNull();
    expect(screen.queryByText(currentUsage)).toBeNull();
  });
});
