import { describe, expect, it } from "vitest";
import { sameValue } from "../src/domain/yaml-spec-edit.js";

describe("sameValue", () => {
  // A spec can reach one node by two paths at every step (a list that holds the next one twice). Each pair of nodes is
  // compared once, not once per path, so the work grows with the nodes and not with the paths (2^n here).
  it("compares a node reached by two paths once", () => {
    let reads = 0;
    const cycle = (size: number) => {
      const nodes = Array.from({ length: size }, () => ({}));
      nodes.forEach((node, index) => {
        const next = nodes[(index + 1) % size];
        for (const key of ["first", "second"]) {
          Object.defineProperty(node, key, { enumerable: true, get: () => { reads += 1; return next; } });
        }
      });
      return nodes[0];
    };
    expect(sameValue(cycle(16), cycle(16))).toBe(true);
    expect(reads).toBeLessThanOrEqual(4 * 16);
  });

  // Sets that hold each other in a ring: each set's members are tried in turn, and a pair found unequal in a failed try
  // isn't compared again in the next one. That keeps the reads to a few for each of the 5 x 5 pairs of sets; a
  // comparison that repeats its failed tries reads them over a million times.
  it("compares a ring of sets that hold each other without repeating failed tries", () => {
    let reads = 0;
    const ring = (size: number) => {
      const sets = Array.from({ length: size }, () => new Set<unknown>());
      sets.forEach((set, index) => {
        set.add(sets[(index + 1) % size]).add(sets[(index + 2) % size]);
        Object.defineProperty(set, Symbol.iterator, { value: function* () { reads += 1; yield* Set.prototype.values.call(set); } });
      });
      sets[0].add("mark");
      return sets[0];
    };
    expect(sameValue(ring(5), ring(5))).toBe(true);
    expect(reads).toBeLessThanOrEqual(4 * 5 * 5);
  });
});
