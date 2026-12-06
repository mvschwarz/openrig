import { describe, it, expect } from "vitest";
import { newQitemId } from "../src/domain/queue-repository.js";

/**
 * A queue item id is a row's identity, and a workflow gate packet's id is preallocated before its row
 * exists. It must stay unguessable, so the suffix comes from a CSPRNG, and keep its shape.
 */
describe("newQitemId", () => {
  it("keeps the qitem-<14-digit UTC stamp>-<8 hex> shape", () => {
    expect(newQitemId()).toMatch(/^qitem-\d{14}-[0-9a-f]{8}$/);
  });

  it("does not repeat across many ids minted in the same second", () => {
    const ids = new Set(Array.from({ length: 2000 }, () => newQitemId()));
    expect(ids.size).toBe(2000);
  });
});
