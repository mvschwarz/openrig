import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const probe = fileURLToPath(new URL("./process-descendants-probe.mjs", import.meta.url));
const early = "2026-12-22T08:08:00Z";
const late = "2026-12-22T08:08:01Z";

describe.each(["model", "resume", "adapter"])("%s process descendants", (walk) => {
  // A synchronous cycle blocks in-process timers. Bound the entire lookup from outside, with room for a cold start.
  function lookup(edges: [number, number, string?, (string | null)?][]) {
    const child = spawnSync(process.execPath, ["--import", "tsx", probe, walk, JSON.stringify(edges)], {
      encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL",
    });
    if (child.error) throw child.error;
    expect(child.status, child.stderr.slice(0, 500)).toBe(0);
    return JSON.parse(child.stdout);
  }

  it("visits the pane only once in a two-PID cycle", () => {
    expect(lookup([[1, 2], [2, 1]])).toEqual(walk === "model" ? [1, 2] : [2]);
  });

  it("stops at a repeated PID below the pane", () => {
    // A second observation of PID 2 makes a cycle reachable below the root.
    expect(lookup([[2, 1], [3, 2], [2, 3]])).toEqual(walk === "model" ? [2, 3] : [3, 2]);
  });

  it("ignores a self-parent edge", () => {
    expect(lookup([[1, 1], [2, 1]])).toEqual(walk === "model" ? [1, 2] : [2]);
  });

  it("skips older Windows children at the pane and deeper", () => {
    expect(lookup([[1, 0, late], [2, 1, early], [3, 2], [4, 1, late], [5, 4, early], [6, 1, early, "linux"]]))
      .toEqual([4, 6]);
  });

  it("skips an older child without a platform only on a Windows host", () => {
    // The shared census passes no platform, so the host's decides.
    expect(lookup([[1, 0, late, null], [2, 1, early, null], [3, 1, late, null]]))
      .toEqual(process.platform === "win32" ? [3] : [2, 3]);
  });

  it("keeps links with missing or unreadable times", () => {
    expect(lookup([[1, 0, late], [2, 1], [3, 2, early], [4, 1, "unknown"]]))
      .toEqual(walk === "model" ? [2, 4, 3] : [3, 2, 4]);
  });

  it("preserves sibling and generation order", () => {
    expect(lookup([[1, 0], [2, 1], [3, 1], [4, 2], [5, 2], [6, 3]]))
      .toEqual(walk === "model" ? [2, 3, 4, 5, 6] : [4, 5, 2, 6, 3]);
  });
});
