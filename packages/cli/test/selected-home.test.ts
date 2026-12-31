// #5755: the selected-home check runs only for a command an ssh entry ran for its selected home (the executor sets
// OPENRIG_REQUIRE_HOME_DAEMON=1), and only for a command that may reach a daemon. Ordinary local commands never see it.
// The end-to-end cases (missing, unreadable and daemon-less homes through the ssh line) are in
// ssh-remote-installation-selected-home.test.ts.

import { describe, it, expect } from "vitest";
import * as path from "node:path";
import * as os from "node:os";
import { selectedHomeProblem } from "../src/selected-home.js";

describe("selectedHomeProblem", () => {
  const missing = path.join(os.tmpdir(), "selected-home-test-no-such-home");

  it("is silent without the marker, even for a home that does not exist (ordinary local commands)", () => {
    expect(selectedHomeProblem(["ps", "--json"], { OPENRIG_HOME: missing })).toBeUndefined();
    expect(selectedHomeProblem(["ps", "--json"], { OPENRIG_HOME: missing, OPENRIG_REQUIRE_HOME_DAEMON: "0" })).toBeUndefined();
  });

  it.each([["--version"], ["-V"], ["--help"], ["-h"], ["help", "ps"], []])("lets %j through with the marker: it needs no daemon", (...args) => {
    expect(selectedHomeProblem(args, { OPENRIG_HOME: missing, OPENRIG_REQUIRE_HOME_DAEMON: "1" })).toBeUndefined();
  });

  it("names the home and what is wrong with it for a command that may reach a daemon", () => {
    expect(selectedHomeProblem(["ps", "--json"], { OPENRIG_HOME: missing, OPENRIG_REQUIRE_HOME_DAEMON: "1" }))
      .toBe(`the selected OpenRig home ${missing} does not exist, so this command stopped before reaching any daemon (no other installation's is used). Start that home's daemon, or set the entry's home with rig host edit <id> --remote-home <path>.`);
  });
});
