// `rig daemon start` with an empty HOME made a second installation in the working directory: getOpenRigHome joined
// ".openrig" to os.homedir(), which echoes the empty HOME. An empty HOME now counts as unset.
import { describe, expect, it } from "vitest";
import { userInfo } from "node:os";
import { isAbsolute, join } from "node:path";
import { getOpenRigHome } from "../src/openrig-compat.js";

describe("getOpenRigHome with an empty HOME", () => {
  it("answers the account's home, never a folder in the working directory", () => {
    const saved = process.env.HOME;
    process.env.HOME = "";
    try {
      const home = getOpenRigHome({ HOME: "" });
      expect(isAbsolute(home)).toBe(true);
      expect(home).toBe(join(userInfo().homedir, ".openrig"));
    } finally {
      if (saved === undefined) delete process.env.HOME; else process.env.HOME = saved;
    }
  });

  it("keeps OPENRIG_HOME when it is set, and ignores an empty one", () => {
    expect(getOpenRigHome({ HOME: "", OPENRIG_HOME: "/srv/openrig-home" })).toBe("/srv/openrig-home");
    expect(getOpenRigHome({ HOME: "/home/pat", OPENRIG_HOME: "" })).toBe(join("/home/pat", ".openrig"));
  });
});
