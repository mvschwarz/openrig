import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const CRAFT = join(
  resolve(import.meta.dirname, "../specs"),
  "rigs/launch/factory/topology/seats/orch-lead/CRAFT.md",
);

describe("factory orch-lead shipped CRAFT parking guidance", () => {
  const text = readFileSync(CRAFT, "utf-8").replace(/\s+/g, " ");

  it("does not reserve all waiting to the lead", () => {
    expect(text).not.toContain("Only this seat may park");
  });

  it("lets a row owner block on a real dependency with the native wake", () => {
    expect(text).toContain("rig queue block");
    expect(text).toContain("native blocker wake");
  });

  it("names the row being blocked and the limits of the native wake", () => {
    expect(text).toContain(
      "rig queue block <row> --on <blocker-qitem> --continuation <what-resumes>",
    );
    expect(text).toContain("on this daemon");
    expect(text).toContain("Any seat that owns a row may block it");
    expect(text).toContain("including when it's handed back to the row's owner");
    expect(text).toContain("the wait moves to that seat's new row");
    expect(text).toContain("so no separate watchdog is needed");
    expect(text).not.toContain("when that row closes");
    expect(text).toContain("`external:`");
  });
});

// The goal is tagged when its mission and slice are recorded, not only when work is delegated; a goal with neither passes on
// only the tags it has. Both leads say it.
describe.each(["factory", "starter"])("the %s lead's first move tags its goal", (kind) => {
  const text = readFileSync(join(resolve(import.meta.dirname, "../specs"), `rigs/launch/${kind}/guidance/lead-first-move.md`), "utf-8").replace(/\s+/g, " ");
  it("right after recording the mission and slice", () => {
    expect(text).toContain("- Then tag the goal with them right away, by the folder names `rig scope` prints, unless it already has them: `rig queue tag <goal id> --add mission:<mission> --add slice:<slice>`.");
  });
  it("and a goal with no mission or slice passes on only the tags it has", () => {
    expect(text).toContain("A goal with no mission or slice (a question, say) passes on only the tags it has, such as `project:`.");
  });
});
