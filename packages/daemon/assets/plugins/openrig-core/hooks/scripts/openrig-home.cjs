"use strict";

// The one rule for where OpenRig keeps its home, shared by the daemon, the CLI and these hooks. A file that can't
// require this one (another plugin's hook, a skill's script, Studio's server, bin-wrapper) carries the marked block below
// unchanged, and a test compares every copy with it.
//
// A set, non-empty HOME is the user's home; on Windows, USERPROFILE stands in only when HOME is missing or empty. An empty
// HOME counts as unset. os.homedir() hands an empty HOME back, and joining ".openrig" to it names a folder in
// the working directory: a second installation, and a status that calls the real daemon stopped. The OS account
// database answers instead. Nothing falls back to /tmp, which every user of the machine can write.

const os = require("node:os");
const path = require("node:path");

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

module.exports = { userHome: userHomeOf, openrigHome: openrigHomeOf };
