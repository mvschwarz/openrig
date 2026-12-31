import { REQUIRE_HOME_DAEMON_ENV } from "./cross-host-executor.js";
import { getOpenRigHome } from "./openrig-compat.js";

/** #5755: the daemon endpoint that a command an ssh entry ran for its selected home (REQUIRE_HOME_DAEMON_ENV) resolved once,
 *  when it started (checkSelectedHome in selected-home.ts). Every client and probe of that command uses it and no other
 *  address. The home's record can be cleaned up by the command's own status check, or go away while the command runs, and
 *  a later lookup would then fall back to the config or the default address, which on such a machine is another
 *  installation's. Without the variable nothing here applies. */
let selected: string | undefined;
let recordUnusable = false;

/** A request the selected home's command stopped before it was made, because its address isn't the selected endpoint. */
export class SelectedEndpointError extends Error {}

/** `recordUnusable`: the home's daemon.json is there but can't be used, so the endpoint is its config's, and the record is
 *  never read again (selectedRecordUnusable). */
export function setSelectedEndpoint(url: string | undefined, opts: { recordUnusable?: boolean } = {}): void {
  selected = url;
  recordUnusable = opts.recordUnusable === true;
}

/** For a command of a selected home whose daemon.json is there but can't be used: true, so no later step reads it. */
export function selectedRecordUnusable(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[REQUIRE_HOME_DAEMON_ENV] === "1" && recordUnusable;
}

/** The endpoint this command resolved for its selected home, or undefined for any other command. */
export function selectedEndpoint(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env[REQUIRE_HOME_DAEMON_ENV] === "1" ? selected : undefined;
}

/** For a command of a selected home, throws before a request to any origin but the selected endpoint's. */
export function assertSelectedEndpoint(url: string, env: NodeJS.ProcessEnv = process.env): void {
  if (env[REQUIRE_HOME_DAEMON_ENV] !== "1") return;
  const origin = (value: string) => { try { return new URL(value).origin; } catch { return undefined; } };
  if (selected !== undefined && origin(url) !== undefined && origin(url) === origin(selected)) return;
  throw new SelectedEndpointError(
    `the selected OpenRig home ${getOpenRigHome(env)} names its daemon at ${selected ?? "no address"}, so this command stopped `
    + `before reaching ${origin(url) ?? url} (no other installation's is used). Start that home's daemon, or set the entry's `
    + "home with rig host edit <id> --remote-home <path>.");
}
