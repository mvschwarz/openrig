import { describe, expect, it } from "vitest";
import { formatModelObservation, unknownModelObservation } from "../src/lib/model-observation.js";

describe("an unknown model observation reads in plain words", () => {
  it("a record from before the current occupant says there's no observation for it yet, not a fault", () => {
    expect(formatModelObservation(unknownModelObservation("record-predates-current-occupant")))
      .toBe("UNKNOWN (no observation yet for this occupant: the last record is from before it started)");
  });
  it("other reasons keep their code", () => {
    expect(formatModelObservation(unknownModelObservation("observation-unreadable"))).toBe("UNKNOWN (observation-unreadable)");
    // A reason named like an object's own property is still just a code.
    expect(formatModelObservation({ ...unknownModelObservation("x"), reason: "constructor" })).toBe("UNKNOWN (constructor)");
  });
});
