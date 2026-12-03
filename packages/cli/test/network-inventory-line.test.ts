import { expect, it } from "vitest";
import { inventoryLine } from "../src/commands/network.js";

const base = { installation: "neti-0123456789abcdef0123", reason: null, lastAcceptedAt: null, nextAt: "2026-12-03T19:05:00.000Z", sent: null };

it("rig network status says what the account did with the fleet inventory", () => {
  expect(inventoryLine(undefined)).toBe("");
  expect(inventoryLine({ ...base, state: "pending", nextAt: null })).toBe("\n  fleet inventory: not sent yet");
  expect(inventoryLine({ ...base, state: "accepted", lastAcceptedAt: "2026-12-03T19:00:00.000Z",
    sent: { origins: 5, complete: 4, expected: 5, seats: 48, bytes: 9216 } }))
    .toBe("\n  fleet inventory: accepted 2026-12-03T19:00:00.000Z, 5 of 5 machines (4 read whole), 48 seats; next 2026-12-03T19:05:00.000Z");
  expect(inventoryLine({ ...base, state: "unsupported", reason: "not_found" })).toContain("this account doesn't take it yet; asking again hourly");
  expect(inventoryLine({ ...base, state: "stopped", reason: "not_enrolled", nextAt: null })).toContain("enroll again to resume");
  expect(inventoryLine({ ...base, state: "refused", reason: "bad_schema" })).toBe("\n  fleet inventory: refused (bad_schema); next 2026-12-03T19:05:00.000Z");
});
