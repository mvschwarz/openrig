import { describe, expect, it } from "vitest";
import { exitedRecoveryText } from "../src/lib/exited-recovery.js";

// The steps an exited agent's line names: stop, the launch plan, the snapshot launch, a snapshot first when there's none.
// A seat read from another machine names that machine (rig seat stop and rig snapshot act on the daemon they run on).
describe("exited agent recovery words", () => {
  it("names the machine a remote seat is on, and that the steps run there", () => {
    expect(exitedRecoveryText({ seat: "dev-impl@lab", rig: "lab", logicalId: "dev.impl", host: "build-vm" })).toBe(
      "This seat is on build-vm: run these steps there (rig seat stop and rig snapshot act on the daemon they run on). "
      + "To bring it back: rig seat stop dev-impl@lab --reason \"<why>\", then rig launch lab dev.impl --plan shows the snapshot it would use, "
      + "and rig launch lab dev.impl --snapshot-id <snapshot> brings back the conversation that snapshot records. "
      + "If --plan shows no usable snapshot, run rig snapshot lab first.");
  });
  it("keeps a local seat's words as they are", () => {
    expect(exitedRecoveryText({ seat: "dev-impl@lab", rig: "lab", logicalId: "dev.impl" })).not.toContain("This seat is on");
  });
});
