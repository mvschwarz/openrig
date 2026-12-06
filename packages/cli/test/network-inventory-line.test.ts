import { expect, it } from "vitest";
import { inventoryLine, sharingLine } from "../src/commands/network.js";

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

it("says whether each network gets the fleet inventory, and why not", () => {
  const sent = { origins: 5, complete: 4, expected: 5, seats: 48, bytes: 9216 };
  expect(inventoryLine({ ...base, state: "accepted", lastAcceptedAt: "2026-12-03T19:00:00.000Z", sent, sharing: { choice: null, ownAccount: true, mode: "own" } }))
    .toBe("\n  fleet inventory: accepted 2026-12-03T19:00:00.000Z (sent as your own network), 5 of 5 machines (4 read whole), 48 seats; next 2026-12-03T19:05:00.000Z");
  expect(inventoryLine({ ...base, state: "accepted", lastAcceptedAt: "2026-12-03T19:00:00.000Z", sent, sharing: { choice: "on", ownAccount: null, mode: "chosen" } }))
    .toContain("accepted 2026-12-03T19:00:00.000Z (sent because you chose to share it), 5 of 5");
  expect(inventoryLine({ ...base, state: "not_sent", reason: "not_said" }))
    .toBe("\n  fleet inventory: not shared (not chosen, and whether this is a network you own isn't known: not_said); next 2026-12-03T19:05:00.000Z");
  expect(inventoryLine({ ...base, state: "not_shared", reason: "not_own_network" }))
    .toBe("\n  fleet inventory: not shared, and the account holds none of it (not chosen, and this isn't a network you own); next 2026-12-03T19:05:00.000Z");
  expect(inventoryLine({ ...base, state: "not_shared", reason: "chosen_off" })).toContain("(you turned sharing off)");
  const id = "neti-0123456789abcdef0123";
  expect(sharingLine({ id, network: { id: "n1", handle: "lab", label: "Lab" }, inventorySharing: null })).toBe(
    "Fleet inventory: not shared unless you choose to, except on a network you own while your account has this machine registered as your own computer. To share it with this network: rig network sharing neti-0123456789abcdef0123 on.");
  // The id, never a handle: two enrollments can share one (CodeRabbit on #4394).
  expect(sharingLine({ id, network: { id: "n1", handle: "lab", label: "Lab" }, inventorySharing: "on" })).not.toContain("sharing lab");
  expect(sharingLine({ id, network: null, inventorySharing: "on" })).toContain(`To stop: rig network sharing ${id} off.`);
  expect(sharingLine({ id, network: null, inventorySharing: "off" })).toContain("not shared with this network, as you chose");
});
