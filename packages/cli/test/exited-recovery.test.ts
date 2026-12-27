import { describe, expect, it } from "vitest";
import { adoptedExitedText, exitedRecoveryText } from "../src/lib/exited-recovery.js";

// The steps an exited agent's line names: a snapshot now, while the seat is recorded running (it records the seat's current
// conversation), a check just before the stop that the agent is still exited, the stop, then that snapshot's launch.
// A seat read from another machine names that machine (rig seat stop and rig snapshot act on the daemon they run on).
describe("exited agent recovery words", () => {
  it("names the machine a remote seat is on, and that the steps run there", () => {
    expect(exitedRecoveryText({ seat: "dev-impl@lab", rig: "lab", logicalId: "dev.impl", host: "build-vm" })).toBe(
      "This seat is on build-vm: run these steps there (rig seat stop and rig snapshot act on the daemon they run on). "
      + "To bring it back on its conversation: run rig snapshot lab now, while this seat is still recorded running, and use the id it prints: that snapshot records the seat's current conversation (one taken after the stop records the seat absent, and an earlier one can hold an older conversation). Just before the stop, check that rig seat status dev-impl@lab still says its agent exited; if an agent is running there again, don't stop it. Then rig seat stop dev-impl@lab --reason \"<why>\", and rig launch lab dev.impl --snapshot-id <that id> resumes the conversation it records where the seat's restore policy allows, or says what it would do instead (a seat set to relaunch_fresh starts a new one).");
  });
  it("keeps a local seat's words as they are", () => {
    expect(exitedRecoveryText({ seat: "dev-impl@lab", rig: "lab", logicalId: "dev.impl" })).not.toContain("This seat is on");
  });
  it("names the machine an adopted remote seat is on, and keeps a local one's words", () => {
    expect(adoptedExitedText("dev-impl@lab", "build-vm")).toBe("This seat is on build-vm: run these steps there (rig unclaim acts on the daemon it runs on, and the process and tmux session are that machine's). "
      + "It was adopted (origin=claimed), so rig seat stop refuses it: run rig unclaim dev-impl@lab (it releases the session from OpenRig and leaves its process running), then end that process and its tmux session.");
    expect(adoptedExitedText("dev-impl@lab")).not.toContain("This seat is on");
  });
  // A restore keeps a seat's earlier name, so a launched seat can have a name the shell would split or run: every name in
  // the steps is one shell word, and a safe name prints as it was (the cases above).
  it("quotes a rig, seat or logical id the shell would split or run", () => {
    const text = exitedRecoveryText({ seat: "dev impl;x@my rig", rig: "my rig", logicalId: "dev impl" });
    expect(text).toContain("run rig snapshot 'my rig' now,");
    expect(text).toContain("check that rig seat status 'dev impl;x@my rig' still says");
    expect(text).toContain(`Then rig seat stop 'dev impl;x@my rig' --reason "<why>", and rig launch 'my rig' 'dev impl' --snapshot-id <that id> `);
    expect(adoptedExitedText("it's;x@lab")).toContain(`run rig unclaim 'it'\\''s;x@lab' (it releases`);
  });
});
