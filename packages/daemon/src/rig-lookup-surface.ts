// The openrig plugin's `rig` lookup (#4064): OPENRIG_RIG_BIN when it's executable, else the first `rig` on PATH, and the PATH a
// login shell gets, where an app started outside a terminal finds `rig`, and last the `rig` OpenRig's home records. `rig doctor`
// checks an app's view with these, so there's one lookup, in the hook bridge script the plugin runs.
export { findRig, loginShellPath, recordedRig } from "../assets/claude-hook-bridge.cjs";
