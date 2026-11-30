import { describe, expect, it } from "vitest";
import { hasIssuedAddressShape } from "../src/issued-conversation-address-surface.js";
import { issuedReturnAddress } from "../src/domain/return-route.js";

// `rig send` skips the database for a sender without an issued address's shape, so the shape must be exactly what
// issuedReturnAddress makes.
describe("the shape of an issued conversation address", () => {
  it("is the shape of every address issuedReturnAddress makes", () => {
    for (let i = 0; i < 500; i++) expect(hasIssuedAddressShape(issuedReturnAddress(`qitem-${i}-${Math.random()}`))).toBe(true);
  });

  it("isn't a seat's name, another rig's address, a route carried from another host, or a near miss", () => {
    for (const address of ["dev-impl@my-rig", "human@host", "conversation-3f2a9c1b7e44@other-rig", "conversation-3f2a9c1b7e44@kernel@host-b",
      "conversation-3F2A9C1B7E44@kernel", "conversation-3f2a9c1b7e4@kernel", "conversation-3f2a9c1b7e44f@kernel", "xconversation-3f2a9c1b7e44@kernel", ""]) {
      expect(hasIssuedAddressShape(address), address).toBe(false);
    }
  });
});
