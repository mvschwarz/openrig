// The starter team's builder and checker: every claimed behavior names the check that showed it, and the checker exercises each claim
// (through its code when it can't open the running result). Seen on a walk: a builder tested one case of a rule and reported the
// whole rule as working; the checker, unable to open the app, read only the code and passed it.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SPECS = join(__dirname, "..", "specs");
const flat = (rel: string) => readFileSync(join(SPECS, rel), "utf8").replace(/\s+/g, " ");

describe("the starter's claims and checks", () => {
  it("the builder names the check behind each behavior, reports an unexercised one as not checked, and says how it ran the result", () => {
    const role = flat("agents/development/implementer/guidance/role.md");
    expect(role).toContain("Name the check behind each behavior you report: the test, or the command, the inputs it tried and what it showed.");
    // A rule tried with one case of several (a trailing space, not spaces inside) was reported as wholly working.
    expect(role).toContain("A rule with several cases is checked only for the cases you tried: name those, and report the rest as not checked.");
    expect(role).toContain("A behavior no check exercised is reported as not checked, never as working.");
    expect(role).toContain("Say how you ran the result (the command, and the address or file you opened) so a checker can run it the same way.");
  });

  it("the checker exercises each claim, through its code when it can't open the result, and treats an unexercised claim as a finding", () => {
    const role = flat("agents/development/qa/guidance/role.md");
    expect(role).toContain("Exercise each behavior the candidate claims, starting from the way its author ran it.");
    expect(role).toContain("When you can't open the running result, exercise the claim through its code instead (the project's tests, or one direct call) and say which.");
    expect(role).toContain("A claim you couldn't exercise either way is a finding, not a pass.");
  });

  it("the starter's culture carries both: the handoff lists each claim with its check and how to run it; the checker runs it the same way", () => {
    const culture = flat("rigs/launch/starter/CULTURE.md");
    expect(culture).toContain("each behavior it claims with the check that showed it and the inputs it tried, how to run the result, and any limits.");
    expect(culture).toContain("A behavior, or a case of one, that no check exercised is listed as not checked, never as working.");
    expect(culture).toContain("The checker runs the candidate the way the owner did, exercises each claimed behavior (through its code when the running result can't be opened)");
    expect(culture).toContain("A claim it couldn't exercise is a finding.");
  });
});
