import { describe, expect, it } from "vitest";
import { hostExplorerLabel } from "../src/topology/host-label.js";
import { columns } from "../src/visual-layout.js";

describe("host explorer display-name width", () => {
  it.each([true, false, null])("keeps wide names within the available columns with reachable=%s", (reachable) => {
    const host = { name: "work", displayName: "東京開発機", reachable, rigs: [] };
    const suffix = reachable === true ? "" : reachable === false ? " (unreachable)" : " (unknown)";
    const width = columns(host.name + suffix) + 3 + 6;
    const label = hostExplorerLabel(host, width);
    expect(columns(label)).toBeLessThanOrEqual(width);
    expect(label).toBe(`work · 東京…${suffix}`);
  });

  it("keeps a whole joined emoji when clipping a display name", () => {
    const label = hostExplorerLabel({ name: "work", displayName: "👩‍💻station", reachable: true, rigs: [] }, 11);
    expect(label).toBe("work · 👩‍💻s…");
    expect(columns(label)).toBe(11);
  });

  it("preserves a fitting name and the command identity when no display room remains", () => {
    const host = { name: "work", displayName: "東京", reachable: false, rigs: [] };
    expect(hostExplorerLabel(host, 40)).toBe("work · 東京 (unreachable)");
    expect(hostExplorerLabel(host, 4)).toBe("work (unreachable)");
  });
});
