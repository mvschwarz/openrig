import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ReactFlowProvider } from "@xyflow/react";
import type React from "react";
import { readFileSync } from "node:fs";
import path from "node:path";
import { ActivityRing } from "../src/components/topology/ActivityRing.js";
import { HotPotatoEdge } from "../src/components/topology/HotPotatoEdge.js";
import { HybridAgentNode } from "../src/components/topology/HybridTopologyNodes.js";
import { computeTerminalPopoverPosition } from "../src/components/topology/TerminalPreviewPopover.js";
import { fallbackActivityCardState, getActivityCardClasses } from "../src/components/topology/activity-card-visuals.js";
import {
  HOT_POTATO_WITHIN_RIG_DURATION_MS,
  type HotPotatoPacket,
} from "../src/lib/topology-activity.js";

function packet(): HotPotatoPacket {
  return {
    id: "packet-1",
    eventType: "queue.created",
    qitemId: "q1",
    sourceSession: "orch.lead@rig",
    targetSession: "dev.driver@rig",
    sourceNodeId: "orch.lead",
    targetNodeId: "dev.driver",
    sourceRigId: "rig-1",
    targetRigId: "rig-1",
    crossRig: false,
    createdAt: Date.now(),
    durationMs: HOT_POTATO_WITHIN_RIG_DURATION_MS,
  };
}

function edgeProps(reducedMotion: boolean) {
  return {
    id: "edge-1",
    source: "orch.lead",
    target: "dev.driver",
    sourceX: 0,
    sourceY: 0,
    targetX: 120,
    targetY: 40,
    sourcePosition: "right",
    targetPosition: "left",
    markerEnd: undefined,
    markerStart: undefined,
    interactionWidth: 10,
    data: {
      hotPotatoPacket: packet(),
      hotPotatoReducedMotion: reducedMotion,
      hotPotatoCrossRig: false,
    },
    style: {},
    selected: false,
    animated: false,
  } as any;
}

function renderHybridNode(children: React.ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ReactFlowProvider>{children}</ReactFlowProvider>
    </QueryClientProvider>,
  );
}

describe("P5.3 ActivityRing and HotPotatoEdge", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("renders no ring for idle state", () => {
    render(
      <ActivityRing state="idle" testId="idle-ring">
        <span>agent</span>
      </ActivityRing>,
    );
    expect(screen.queryByTestId("idle-ring")).toBeNull();
  });

  it("renders active ring with reduced-motion data and without pulse class", () => {
    render(
      <ActivityRing state="active" reducedMotion testId="active-ring">
        <span>agent</span>
      </ActivityRing>,
    );
    const ring = screen.getByTestId("active-ring");
    expect(ring.getAttribute("data-activity-ring-state")).toBe("active");
    expect(ring.getAttribute("data-reduced-motion")).toBe("true");
    expect(ring.className).not.toContain("activity-ring-active");
  });

  it("HotPotatoEdge uses animateMotion when motion is allowed", () => {
    const { container } = render(
      <svg>
        <HotPotatoEdge {...edgeProps(false)} />
      </svg>,
    );
    expect(container.querySelector("animateMotion")).not.toBeNull();
    expect(screen.getByTestId("hot-potato-packet-packet-1").getAttribute("data-reduced-motion")).toBe("false");
  });

  it("HotPotatoEdge substitutes a static packet under reduced motion", () => {
    const { container } = render(
      <svg>
        <HotPotatoEdge {...edgeProps(true)} />
      </svg>,
    );
    expect(container.querySelector("animateMotion")).toBeNull();
    expect(screen.getByTestId("hot-potato-packet-packet-1").getAttribute("data-reduced-motion")).toBe("true");
  });

  it("HotPotatoEdge renders a directional flow path when motion is allowed (OPR.0.4.1.26)", () => {
    const { container } = render(
      <svg>
        <HotPotatoEdge {...edgeProps(false)} />
      </svg>,
    );
    const flow = screen.getByTestId("hot-potato-flow-packet-1");
    expect(flow.tagName.toLowerCase()).toBe("path");
    expect(flow.getAttribute("class") ?? "").toContain("hot-potato-flow");
    // the flow rides the edge geometry and marches via a dash pattern (direction read).
    expect(flow.getAttribute("stroke-dasharray")).not.toBeNull();
    expect(container.querySelector("path[data-testid='hot-potato-flow-packet-1']")).not.toBeNull();
  });

  it("HotPotatoEdge omits the directional flow under reduced motion (OPR.0.4.1.26)", () => {
    render(
      <svg>
        <HotPotatoEdge {...edgeProps(true)} />
      </svg>,
    );
    expect(screen.queryByTestId("hot-potato-flow-packet-1")).toBeNull();
  });

  it("whole-card activity classes make active and handoff states visible", () => {
    expect(fallbackActivityCardState("running")).toBe("active");
    expect(fallbackActivityCardState("idle")).toBe("idle");
    expect(getActivityCardClasses({ state: "active" })).toContain("activity-card-active");
    expect(getActivityCardClasses({ state: "needs_input" })).toContain("activity-card-needs-input");
    expect(getActivityCardClasses({ state: "blocked" })).toContain("activity-card-blocked");
    expect(getActivityCardClasses({ state: "active", flash: "target" })).toContain("activity-card-target-flash");
    expect(getActivityCardClasses({ state: "active", flash: "source", reducedMotion: true })).toContain("activity-card-reduced-motion");
  });

  it("hybrid agent card renders compact context and token totals", () => {
    renderHybridNode(
      <HybridAgentNode
        data={{
          logicalId: "driver",
          role: "driver",
          runtime: "claude-code",
          model: null,
          status: "running",
          contextAvailability: "known",
          contextUsedPercentage: 14,
          contextFresh: true,
          contextTotalInputTokens: 200_000,
          contextTotalOutputTokens: 19_000,
          canonicalSessionName: "velocity-driver@openrig-velocity",
        }}
      />,
    );

    expect(screen.getByTestId("hybrid-context-badge").textContent).toBe("14%");
    expect(screen.getByTestId("hybrid-token-total").textContent).toBe("219k");
  });

  it("hybrid agent card colours context from Claude's compaction figure", () => {
    renderHybridNode(
      <HybridAgentNode
        data={{
          logicalId: "driver", role: "driver", runtime: "claude-code", model: null, status: "running",
          contextAvailability: "known", contextUsedPercentage: 18, contextFresh: true,
          contextCompactionUsedPercentage: 85,
          canonicalSessionName: "velocity-driver@openrig-velocity",
        }}
      />,
    );

    const badge = screen.getByTestId("hybrid-context-badge");
    expect(badge.textContent).toBe("18%");
    expect(badge.className).toContain("text-red-600");
  });

  it("hybrid agent card tooltip names Claude's compaction figure beside the full window", () => {
    renderHybridNode(
      <HybridAgentNode
        data={{
          logicalId: "driver", role: "driver", runtime: "claude-code", model: null, status: "running",
          contextAvailability: "known", contextUsedPercentage: 18, contextFresh: false,
          contextCompactionUsedPercentage: 85,
          canonicalSessionName: "velocity-driver@openrig-velocity",
        }}
      />,
    );

    const badge = screen.getByTestId("hybrid-context-badge");
    expect(badge.textContent).toBe("18%");
    expect(badge.getAttribute("title")).toBe("Context usage (stale sample): 18% / 85% compaction (Claude)");
  });

  it("hybrid terminal hover action opens a canvas-local progressive terminal popover (coexisting under the cap)", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/config") {
        return new Response(JSON.stringify({ settings: {} }));
      }
      if (url.includes("/api/sessions/")) {
        return new Response(JSON.stringify({
          sessionName: "velocity-driver@openrig-velocity",
          content: "latest terminal line",
          lines: 1,
          capturedAt: "2026-05-07T08:00:00Z",
        }));
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });

    renderHybridNode(
      <>
        <HybridAgentNode
          data={{
            logicalId: "driver",
            role: "driver",
            runtime: "claude-code",
            model: null,
            status: "running",
            rigId: "rig-1",
            canonicalSessionName: "velocity-driver@openrig-velocity",
          }}
        />
        <HybridAgentNode
          data={{
            logicalId: "guard",
            role: "guard",
            runtime: "codex",
            model: null,
            status: "running",
            rigId: "rig-1",
            canonicalSessionName: "velocity-guard@openrig-velocity",
          }}
        />
      </>,
    );

    fireEvent.click(screen.getByTestId("hybrid-driver-terminal-open"));

    expect(screen.getByTestId("hybrid-driver-terminal-popover")).toBeDefined();
    // OPR.0.4.0.1: progressive default-static -> click-to-go-live. The popover
    // opens on the STATIC preview; a click upgrades THAT terminal to live.
    fireEvent.click(await screen.findByTestId("hybrid-driver-static"));
    await waitFor(() => {
      expect(screen.getByTestId("focused-terminal-velocity-driver@openrig-velocity")).toBeTruthy();
    });
    const driverPopover = screen.getByTestId("hybrid-driver-terminal-popover");
    expect(driverPopover.parentElement).toBe(document.body);
    expect(driverPopover.className).toContain("fixed");
    expect(driverPopover.className).toContain("z-[1000]");
    // OPR.0.4.0.1 + OPR.0.4.0.39 (no-reshape): the popover shell is w-max for BOTH
    // static and live now (it no longer widens from a compact static to a hardcoded
    // live plate), so overflow-hidden no longer clips the live terminal here.
    expect(driverPopover.className).toContain("w-max");
    expect(driverPopover.className).not.toContain("w-[calc(80ch+24px)]");
    expect(driverPopover.className).toContain("max-w-[calc(100vw-1rem)]");
    expect(driverPopover.className).toContain("max-h-[calc(100vh-1rem)]");
    expect(driverPopover.className).toContain("overflow-hidden");
    // OPR.0.4.0.1 (FR-4): the popover dropped its redundant bg-stone-950/65; the
    // live terminal wrapper supplies the smoked plate while xterm's renderer stays
    // opaque enough for reliable erase/redraw.
    expect(driverPopover.className).not.toContain("bg-stone-950/65");
    expect(driverPopover.className).toContain("font-mono");
    expect(driverPopover.className).toContain("text-[8px]");
    expect(driverPopover.className).toContain("text-stone-50");
    expect(driverPopover.className).toContain("backdrop-blur-sm");
    expect(driverPopover.className).not.toContain("border");
    expect(driverPopover.className).not.toContain("hard-shadow");
    expect(driverPopover.style.left).not.toBe("");
    expect(driverPopover.style.top).not.toBe("");

    fireEvent.pointerDown(document.body);
    expect(screen.queryByTestId("hybrid-driver-terminal-popover")).toBeNull();

    fireEvent.click(screen.getByTestId("hybrid-driver-terminal-open"));
    expect(screen.getByTestId("hybrid-driver-terminal-popover")).toBeDefined();

    // OPR.0.4.0.1 (rev1-r2): progressive popovers COEXIST under the global cap --
    // opening the guard popover does NOT force-close the driver popover (the old
    // single-open TERMINAL_PREVIEW_EVENT did). Both stay open so multi-live is
    // reachable on the graph/table surfaces.
    fireEvent.click(screen.getByTestId("hybrid-guard-terminal-open"));
    expect(screen.getByTestId("hybrid-guard-terminal-popover")).toBeDefined();
    expect(screen.getByTestId("hybrid-driver-terminal-popover")).toBeDefined();
  });

  it("terminal popover flips above the anchor when bottom viewport space would clip it", () => {
    const position = computeTerminalPopoverPosition(
      { left: 1040, right: 1080, top: 582, bottom: 610 },
      400,
      300,
      { width: 1280, height: 720 },
    );

    expect(position.top).toBe(274);
    expect(position.top + 300).toBeLessThanOrEqual(712);
    expect(position.left + 400).toBeLessThanOrEqual(1272);
  });

  it("terminal popover clamps vertically when neither side has full room", () => {
    const position = computeTerminalPopoverPosition(
      { left: 24, right: 64, top: 120, bottom: 148 },
      400,
      700,
      { width: 640, height: 720 },
    );

    expect(position.top).toBe(12);
    expect(position.top + 700).toBeLessThanOrEqual(712);
    expect(position.left).toBe(72);
  });

  it("source scan keeps activity and packet layers production-reachable", () => {
    const srcRoot = path.resolve(__dirname, "../src");
    const host = readFileSync(path.join(srcRoot, "components/topology/HostMultiRigGraph.tsx"), "utf8");
    const rigGraph = readFileSync(path.join(srcRoot, "components/RigGraph.tsx"), "utf8");
    const rigNode = readFileSync(path.join(srcRoot, "components/RigNode.tsx"), "utf8");
    const hybridNodes = readFileSync(path.join(srcRoot, "components/topology/HybridTopologyNodes.tsx"), "utf8");
    const rigGroupNode = readFileSync(path.join(srcRoot, "components/topology/RigGroupNode.tsx"), "utf8");
    const terminalPopover = readFileSync(path.join(srcRoot, "components/topology/TerminalPreviewPopover.tsx"), "utf8");
    const activityCards = readFileSync(path.join(srcRoot, "components/topology/activity-card-visuals.ts"), "utf8");
    const table = readFileSync(path.join(srcRoot, "components/topology/TopologyTableView.tsx"), "utf8");
    const ring = readFileSync(path.join(srcRoot, "components/topology/ActivityRing.tsx"), "utf8");
    const edge = readFileSync(path.join(srcRoot, "components/topology/HotPotatoEdge.tsx"), "utf8");
    const activity = readFileSync(path.join(srcRoot, "lib/topology-activity.ts"), "utf8");
    const hybridLayout = readFileSync(path.join(srcRoot, "lib/hybrid-layout.ts"), "utf8");
    const css = readFileSync(path.join(srcRoot, "globals.css"), "utf8");

    expect(host).toMatch(/useTopologyActivity/);
    expect(host).toMatch(/applyHotPotatoEdges/);
    expect(host).toMatch(/terminalActive: data\?\.terminalActive/);
    expect(host).toMatch(/edgeTypes=\{edgeTypes\}/);
    expect(rigGraph).toMatch(/useTopologyActivity/);
    expect(rigGraph).toMatch(/applyHotPotatoEdges/);
    expect(rigGraph).toMatch(/terminalActive: data\?\.terminalActive/);
    expect(rigGraph).toMatch(/edgeTypes=\{edgeTypes\}/);
    expect(hybridNodes).toMatch(/ActivityRing/);
    expect(hybridNodes).toMatch(/getActivityCardClasses/);
    expect(hybridNodes).toMatch(/TerminalPreviewPopover/);
    expect(rigNode).toMatch(/getActivityCardClasses/);
    expect(rigNode).toMatch(/TerminalPreviewPopover/);
    expect(terminalPopover).toMatch(/FocusedTerminal/);
    expect(terminalPopover).toMatch(/createPortal/);
    expect(terminalPopover).toMatch(/document\.body/);
    expect(terminalPopover).toMatch(/text-stone-50/);
    expect(terminalPopover).toMatch(/backdrop-blur-sm/);
    expect(terminalPopover).not.toMatch(/border-outline-variant/);
    expect(terminalPopover).not.toMatch(/hard-shadow/);
    expect(terminalPopover).toMatch(/z-\[1000\]/);
    expect(terminalPopover).not.toMatch(/absolute left-full/);
    expect(terminalPopover).not.toMatch(/terminal preview/);
    expect(terminalPopover).not.toMatch(/terminal-close/);
    expect(rigGroupNode).toMatch(/bg-surface-lowest\/40/);
    expect(rigGroupNode).toMatch(/hover:bg-surface-lowest\/50/);
    expect(rigGroupNode).toMatch(/backdrop-blur-\[8px\]/);
    expect(rigGroupNode).not.toMatch(/bg-white\/\[0\.14\]/);
    expect(rigGroupNode).not.toMatch(/hover:bg-white\/60/);
    expect(hybridNodes).toMatch(/bg-surface-lowest\/40/);
    expect(hybridNodes).toMatch(/backdrop-blur-\[8px\]/);
    expect(hybridNodes).toMatch(/bg-background\/25/);
    expect(activityCards).toMatch(/activity-card-active/);
    expect(css).toMatch(/background-color: rgba\(255, 255, 255, 0\.72\)/);
    expect(css).not.toMatch(/background-color: rgba\(255, 255, 255, 0\.96\)/);
    expect(rigGraph).toMatch(/activityRing/);
    expect(table).toMatch(/ActivityRing/);
    expect(table).toMatch(/terminalActive: n\.terminalActive/);
    expect(table).toMatch(/terminalActive: row\.terminalActive/);
    // 0.3.1 slice 14 walk-item 16 deliberately removed the hover-
    // gated `opacity-0` + `group-hover:opacity-100` pattern from
    // action-column buttons — operators kept missing the cmux
    // launcher when it was hidden off-mouse. The test now asserts
    // the action button is wired in (data-testid present) instead
    // of asserting the rejected hover-reveal chain.
    expect(table).toMatch(/data-testid=\{`topology-table-cmux-/);
    expect(ring).not.toMatch(/StatusPip/);
    expect(edge).toMatch(/animateMotion/);
    expect(activity).toMatch(/TOPOLOGY_NODE_ACTIVITY_TTL_MS/);
    expect(activity).toMatch(/HYBRID_CROSS_RIG_STROKE_DASH/);
    expect(activity).not.toMatch(/HOT_POTATO_CROSS_RIG_STROKE_DASH/);
    expect(hybridLayout).toContain('export const HYBRID_CROSS_RIG_STROKE_DASH = "6 7"');
    const sourceFiles = [activity, hybridLayout];
    expect(sourceFiles.join("\n").match(/"6 7"/g) ?? []).toHaveLength(1);
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)/);
    expect(css).toMatch(/activity-ring-active/);
    expect(css).toMatch(/activity-card-active/);
    expect(css).toMatch(/activity-card-target-flash/);
    expect(edge).toMatch(/non-scaling-stroke/);
    expect(css).toMatch(/rig-activity-frame-pulse/);
  });
});
