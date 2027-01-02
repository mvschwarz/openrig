import { describe, it, expect, vi, afterEach } from "vitest";
import { render, cleanup } from "@testing-library/react";
import { safeDecodeURIComponent } from "../src/lib/utils.js";
import { parseActiveRigId } from "../src/components/topology/topology-overlay-context.js";
import { parseActiveTopologyContext } from "../src/components/topology/TopologyTreeView.js";

const useParamsMock = vi.fn();
vi.mock("@tanstack/react-router", async (importActual) => {
  const actual = await importActual<typeof import("@tanstack/react-router")>();
  return {
    ...actual,
    useParams: (...args: unknown[]) => useParamsMock(...args),
  };
});

vi.mock("../src/components/LiveNodeDetails.js", () => ({
  LiveNodeDetails: ({ rigId, logicalId }: { rigId: string; logicalId: string }) => (
    <div data-testid="live-node-details" data-rig={rigId} data-logical-id={logicalId} />
  ),
}));

import { SeatScopePage } from "../src/components/topology/ScopePages.js";

afterEach(() => {
  cleanup();
  useParamsMock.mockReset();
});

describe("safeDecodeURIComponent", () => {
  it("decodes valid percent-encoded strings identically to decodeURIComponent", () => {
    expect(safeDecodeURIComponent("rig%2D1")).toBe("rig-1");
    expect(safeDecodeURIComponent("dev%2Fworker")).toBe("dev/worker");
    expect(safeDecodeURIComponent("100%25")).toBe("100%");
    expect(safeDecodeURIComponent("plain")).toBe("plain");
  });

  it("returns the raw input on malformed percent sequences instead of throwing URIError", () => {
    expect(safeDecodeURIComponent("100%")).toBe("100%");
    expect(safeDecodeURIComponent("rig%ZZ")).toBe("rig%ZZ");
    expect(safeDecodeURIComponent("%E0%A4%A")).toBe("%E0%A4%A");
    expect(safeDecodeURIComponent("%")).toBe("%");
  });
});

describe("topology URL parsers with malformed percent sequences", () => {
  it("parseActiveRigId decodes valid segments and falls back cleanly on malformed %", () => {
    expect(parseActiveRigId("/topology/seat/rig%2D1/dev.a")).toBe("rig-1");
    expect(parseActiveRigId("/topology/seat/rig%ZZ/dev.a")).toBe("rig%ZZ");
    expect(parseActiveRigId("/topology/pod/rig%E0%A4%A/dev")).toBe("rig%E0%A4%A");
    expect(parseActiveRigId("/topology/rig/100%")).toBe("100%");
  });

  it("parseActiveTopologyContext decodes valid segments and never throws on malformed %", () => {
    expect(parseActiveTopologyContext("/topology/seat/rig%2D1/dev.builder%2D1")).toEqual({
      rigId: "rig-1",
      podName: "dev",
      logicalId: "dev.builder-1",
    });
    expect(parseActiveTopologyContext("/topology/seat/rig%ZZ/dev.100%")).toEqual({
      rigId: "rig%ZZ",
      podName: "dev",
      logicalId: "dev.100%",
    });
    expect(parseActiveTopologyContext("/topology/pod/rig%ZZ/pod%E0%A4%A")).toEqual({
      rigId: "rig%ZZ",
      podName: "pod%E0%A4%A",
      logicalId: null,
    });
    expect(parseActiveTopologyContext("/topology/rig/rig%")).toEqual({
      rigId: "rig%",
      podName: null,
      logicalId: null,
    });
  });

  it("SeatScopePage renders without crashing when logicalId contains a malformed % sequence", () => {
    useParamsMock.mockReturnValue({ rigId: "rig-1", logicalId: "dev.100%" });
    const { getByTestId } = render(<SeatScopePage />);
    const details = getByTestId("live-node-details");
    expect(details.getAttribute("data-rig")).toBe("rig-1");
    expect(details.getAttribute("data-logical-id")).toBe("dev.100%");

    cleanup();
    useParamsMock.mockReturnValue({ rigId: "rig-1", logicalId: "dev%2Eworker" });
    const second = render(<SeatScopePage />);
    expect(second.getByTestId("live-node-details").getAttribute("data-logical-id")).toBe("dev.worker");
  });
});
