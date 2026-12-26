import { describe, expect, it } from "vitest";
import { exitedRecoveryText } from "../src/lib/exited-recovery.js";

// The steps an exited agent's line names: the launch plan, a snapshot before the stop when there's none usable (one taken
// after the stop records the seat absent), the stop, then the snapshot launch.
// A seat read from another machine names that machine (rig seat stop and rig snapshot act on the daemon they run on).
describe("exited agent recovery words", () => {
  it("names the machine a remote seat is on, and that the steps run there", () => {
    expect(exitedRecoveryText({ seat: "dev-impl@lab", rig: "lab", logicalId: "dev.impl", host: "build-vm" })).toBe(
      "This seat is on build-vm: run these steps there (rig seat stop and rig snapshot act on the daemon they run on). "
      + "To bring it back: rig launch lab dev.impl --plan shows the snapshot a launch would use. If it shows none usable, run rig snapshot lab now, "
      + "before the stop, and use the id it prints (a snapshot taken after the stop records this seat absent, and its launch asks instead of resuming). "
      + "Then rig seat stop dev-impl@lab --reason \"<why>\", and rig launch lab dev.impl --snapshot-id <snapshot> brings back the conversation that snapshot records.");
  });
  it("keeps a local seat's words as they are", () => {
    expect(exitedRecoveryText({ seat: "dev-impl@lab", rig: "lab", logicalId: "dev.impl" })).not.toContain("This seat is on");
  });
});
