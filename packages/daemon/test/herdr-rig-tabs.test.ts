import { describe, expect, it } from "vitest";
import { packRigTabs, TAB_PANES, type RigSeat } from "../src/domain/terminal/herdr-rig-tabs.js";

const rig = (...sizes: number[]): RigSeat[] => sizes.flatMap((n, p) => Array.from({ length: n }, (_, i) => ({ seat: `s${i + 1}@p${p + 1}`, pod: `p${p + 1}` })));
const shape = (tabs: RigSeat[][]) => tabs.map((t) => t.map((s) => s.pod).join(","));
const podsOf = (tabs: RigSeat[][]) => tabs.map((t) => [...new Set(t.map((s) => s.pod))].join("+"));

describe("a rig's tabs in Herdr: 3x3 per tab, the fewest tabs, pods kept whole where that costs no tab", () => {
  it("nine panes a tab, and always ceil(n / 9) tabs", () => {
    expect(TAB_PANES).toBe(9);
    for (const sizes of [[1], [9], [10], [3, 3, 3], [4, 4, 4], [5, 5, 5, 5], [2, 7, 9, 1], [12], [20, 1], [8, 8, 8, 8, 8]]) {
      const tabs = packRigTabs(rig(...sizes));
      const n = sizes.reduce((a, b) => a + b, 0);
      expect(tabs.length, `${sizes}`).toBe(Math.ceil(n / 9));
      expect(tabs.every((t) => t.length >= 1 && t.length <= 9), `${sizes}`).toBe(true);
      expect(tabs.flat().map((s) => s.seat), "every agent once, in order").toEqual(rig(...sizes).map((s) => s.seat));
    }
  });
  it("small pods share a tab; a pod that doesn't fit starts the next tab when that keeps the fewest", () => {
    expect(podsOf(packRigTabs(rig(3, 3, 3)))).toEqual(["p1+p2+p3"]);
    // 5 + 4 + 5 + 4 = 18: p2 fits beside p1, and p3 starts tab 2 whole.
    expect(shape(packRigTabs(rig(5, 4, 5, 4)))).toEqual(["p1,p1,p1,p1,p1,p2,p2,p2,p2", "p3,p3,p3,p3,p3,p4,p4,p4,p4"]);
    expect(podsOf(packRigTabs(rig(6, 6)))).toEqual(["p1", "p2"], "12 agents need two tabs; each pod gets its own");
  });
  it("a pod is split only when keeping it whole would add a tab", () => {
    // 5 + 5 + 5 + 3 = 18 = exactly two tabs: no room to leave a gap, so pods split to fill.
    const tabs = packRigTabs(rig(5, 5, 5, 3));
    expect(tabs.length).toBe(2);
    expect(tabs.map((t) => t.length)).toEqual([9, 9]);
    // 4 + 4 + 4 = 12 needs two tabs: p1 + p2 in tab 1, p3 whole in tab 2 (a gap of 1 costs nothing).
    expect(podsOf(packRigTabs(rig(4, 4, 4)))).toEqual(["p1+p2", "p3"]);
  });
  it("a pod over nine fills tabs in turn", () => {
    expect(packRigTabs(rig(12)).map((t) => t.length)).toEqual([9, 3]);
    expect(podsOf(packRigTabs(rig(2, 12)))).toEqual(["p1+p2", "p2"]);
  });
  it("no agents, no tabs", () => {
    expect(packRigTabs([])).toEqual([]);
  });
});
