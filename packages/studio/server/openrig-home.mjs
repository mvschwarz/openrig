// Where OpenRig keeps its home, by Core's one rule (openrig-core's hooks/scripts/openrig-home.cjs; Studio carries the same
// block because it runs without Core's files, and a Core test compares the two): OPENRIG_HOME, else .openrig in the
// user's home, where a set HOME wins, USERPROFILE stands in on Windows only for a missing or empty HOME, and then the OS
// account's home answers. Never /tmp. Core starts Studio with OPENRIG_HOME set to its own home, so a Studio that Core runs
// always uses Core's home.
import os from "node:os";
import path from "node:path";

// openrig-home rule (the one copy every file holds unchanged: openrig-core hooks/scripts/openrig-home.cjs; a test compares them)
function userHomeOf(env = process.env, platform = process.platform) {
  const home = typeof env.HOME === "string" && env.HOME.trim() !== "" ? env.HOME
    : platform === "win32" && typeof env.USERPROFILE === "string" && env.USERPROFILE.trim() !== "" ? env.USERPROFILE : "";
  if (home) return home;
  try { return os.userInfo().homedir || ""; } catch { return ""; }
}
function openrigHomeOf(env = process.env, platform = process.platform) {
  for (const key of ["OPENRIG_HOME", "RIGGED_HOME"]) {
    const value = env[key];
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  return path.join(userHomeOf(env, platform), ".openrig");
}
// end openrig-home rule

/** The user's home folder, by the rule above. */
export const userHome = userHomeOf;
/** OPENRIG_HOME (legacy RIGGED_HOME) when it holds a path, else .openrig in the user's home. */
export const openrigHome = openrigHomeOf;
