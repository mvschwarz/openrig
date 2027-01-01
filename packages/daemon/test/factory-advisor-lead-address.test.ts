import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ADVISOR_ROLE = join(
  resolve(import.meta.dirname, "../specs"),
  "rigs/launch/factory/guidance/advisor-role.md",
);

describe("factory advisor shipped role guidance", () => {
  const text = readFileSync(ADVISOR_ROLE, "utf-8").replace(/\s+/g, " ");

  it("names the lead of the advisor's own team, whatever the rig is called", () => {
    expect(text).not.toContain("orch-lead@factory");
    expect(text).toContain("`orch-lead@<rig>`");
    expect(text).toContain("`rig whoami --json` (`identity.rigName`)");
  });
});
