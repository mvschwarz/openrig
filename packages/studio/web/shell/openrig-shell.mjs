// <openrig-shell> now ships in the kit release (web/kit/openrig-shell.mjs), so Studio and every other product pin ONE version for
// the kit and the shell. This path stays as a re-export so existing imports and the demo keep working.
import "../kit/openrig-shell.mjs";
export * from "../kit/openrig-shell.mjs";
