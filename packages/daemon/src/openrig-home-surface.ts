// Where OpenRig keeps its home: OPENRIG_HOME, else .openrig in the user's home, where an empty HOME counts as unset.
// The CLI and the daemon share this rule; see assets/plugins/openrig-core/hooks/scripts/openrig-home.cjs.
export { userHome, openrigHome } from "../assets/plugins/openrig-core/hooks/scripts/openrig-home.cjs";
