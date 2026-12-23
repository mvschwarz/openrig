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
