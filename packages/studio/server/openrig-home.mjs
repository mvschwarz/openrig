// Where OpenRig keeps its home, by Core's one rule (openrig-core's hooks/scripts/openrig-home.cjs; Studio carries its own
// copy because it runs without Core's files): OPENRIG_HOME, else .openrig in the user's home, where an empty HOME counts
// as unset and the OS account's home answers. Never /tmp. Core starts Studio with OPENRIG_HOME set to its own home, so a
// Studio that Core runs always uses Core's home.
import { userInfo } from "node:os";
import path from "node:path";

/** The user's home folder: HOME (USERPROFILE on Windows) when it holds a path, else the OS account's home; "" only when
 *  the OS reports no home at all. */
export function userHome(env = process.env) {
  const named = process.platform === "win32" ? (env.USERPROFILE || env.HOME) : env.HOME;
  if (typeof named === "string" && named.trim() !== "") return named;
  try { return userInfo().homedir || ""; } catch { return ""; }
}

/** OPENRIG_HOME (legacy RIGGED_HOME) when it holds a path, else .openrig in the user's home. */
export function openrigHome(env = process.env) {
  for (const key of ["OPENRIG_HOME", "RIGGED_HOME"]) if (typeof env[key] === "string" && env[key].trim() !== "") return env[key];
  return path.join(userHome(env), ".openrig");
}
