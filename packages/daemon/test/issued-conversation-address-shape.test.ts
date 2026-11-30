import { describe, expect, it } from "vitest";
import { hasIssuedAddressShape } from "../src/issued-conversation-address-surface.js";
import { issuedReturnAddress, splitRoute } from "../src/domain/return-route.js";

// `rig send` skips the database for a sender without an issued address's shape, so the shape must be exactly what
// issuedReturnAddress makes, alone or carried from another host (splitRoute's `<address>@<host>`).
describe("the shape of an issued conversation address", () => {
  it("is the shape of every address issuedReturnAddress makes, alone or carried from another host", () => {
    for (let i = 0; i < 500; i++) {
      const address = issuedReturnAddress(`qitem-${i}-${Math.random()}`);
      const carried = `${address}@host-${i}.example`;
      expect(splitRoute(carried)).toEqual({ address, host: `host-${i}.example` });
      expect(hasIssuedAddressShape(address), address).toBe(true);
      expect(hasIssuedAddressShape(carried), carried).toBe(true);
    }
  });

  it("isn't a seat's name, another rig's address, or a near miss", () => {
    for (const address of ["dev-impl@my-rig", "dev-impl@my-rig@host-b", "human@host", "conversation-3f2a9c1b7e44@other-rig",
      "conversation-3F2A9C1B7E44@kernel", "conversation-3f2a9c1b7e4@kernel", "conversation-3f2a9c1b7e44f@kernel",
      "xconversation-3f2a9c1b7e44@kernel", "conversation-3f2a9c1b7e44@kernel@", "conversation-3f2a9c1b7e44@kernel@host-b@host-c",
      "conversation-3f2a9c1b7e44@kernel@host b", "conversation-3f2a9c1b7e44@kernel@host-b\n", ""]) {
      expect(hasIssuedAddressShape(address), JSON.stringify(address)).toBe(false);
    }
  });
});
