"use strict";

// The one rule for where OpenRig keeps its home, shared by the daemon, the CLI and these hooks. A copy that can't
// require this file (another plugin's hook, a skill's script, Studio's server) carries the same rule inline, and a test
// holds the copies to it.
//
// An empty HOME counts as unset. os.homedir() hands an empty HOME back, and joining ".openrig" to it names a folder in
// the working directory: a second installation, and a status that calls the real daemon stopped. The OS account
// database answers instead. Nothing falls back to /tmp, which every user of the machine can write.

const os = require("node:os");
const path = require("node:path");

/** The user's home folder: HOME (USERPROFILE on Windows) when it holds a path, else the OS account's home. "" only when
 *  the OS reports no home at all. */
function userHome(env = process.env) {
  const named = process.platform === "win32" ? (env.USERPROFILE || env.HOME) : env.HOME;
  if (typeof named === "string" && named.trim() !== "") return named;
  try { return os.userInfo().homedir || ""; } catch { return ""; }
}

/** OPENRIG_HOME (legacy RIGGED_HOME) when it holds a path, else .openrig in the user's home. */
function openrigHome(env = process.env) {
  for (const key of ["OPENRIG_HOME", "RIGGED_HOME"]) {
    const value = env[key];
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  return path.join(userHome(env), ".openrig");
}

module.exports = { userHome, openrigHome };
