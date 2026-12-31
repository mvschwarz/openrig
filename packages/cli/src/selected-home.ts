import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import * as path from "node:path";
import { formatDaemonHostForUrl, recordedDaemonUrl } from "./client.js";
import { ConfigStore } from "./config-store.js";
import { REQUIRE_HOME_DAEMON_ENV } from "./cross-host-executor.js";
import { getOpenRigHome } from "./openrig-compat.js";
import { setSelectedEndpoint } from "./selected-endpoint.js";

/** #5755: an ssh entry that selects a home (remote_home) and no daemon address sets REQUIRE_HOME_DAEMON_ENV on its remote
 *  `rig` command (cross-host-executor.ts). That command must then use the daemon the selected home records, never the
 *  default address the CLI falls back to without one, which on such a machine is another installation's.
 *
 *  Why the selected home can't name its own daemon, or undefined when it can or no home was selected this way. The home
 *  is OPENRIG_HOME as the ssh entry set it. Its daemon is the one daemon.json records, else, only when it has no
 *  daemon.json, a daemon.port in its own config.json. Reads only that home's files; nothing is contacted. `rig --version` and help need no daemon. When the home
 *  names its daemon, that endpoint becomes the only one the rest of the command may use (selected-endpoint.ts). */
export function selectedHomeProblem(args: readonly string[], env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env[REQUIRE_HOME_DAEMON_ENV] !== "1") return undefined;
  if (args.length === 0 || ["--version", "-V", "--help", "-h", "help"].includes(args[0]!)) return undefined;
  const home = getOpenRigHome(env);
  const problem = (reason: string) =>
    `the selected OpenRig home ${home} ${reason}, so this command stopped before reaching any daemon (no other installation's is used). `
    + "Start that home's daemon, or set the entry's home with rig host edit <id> --remote-home <path>.";
  try {
    if (!statSync(home).isDirectory()) return problem("is not a directory");
  } catch (err) {
    return problem((err as NodeJS.ErrnoException).code === "ENOENT" ? "does not exist" : "can't be read");
  }
  try {
    accessSync(home, constants.R_OK | constants.X_OK);
  } catch {
    return problem("can't be read");
  }
  // Each file is read once, and the endpoint comes from the very bytes that were checked: a file that changes or goes away
  // afterwards can't make the command use another endpoint, or the default.
  const record = path.join(home, "daemon.json");
  let recorded: string | undefined;
  if (existsSync(record)) {
    let text: string;
    try {
      text = readFileSync(record, "utf-8");
    } catch {
      return problem("has a daemon.json that can't be read");
    }
    // A record that is there but broken is the home's own fault: the command stops on it, even when the config names a
    // port, so it never guesses which daemon was meant.
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return problem("has a daemon.json that can't be parsed");
    }
    recorded = recordedDaemonUrl(parsed);
    if (recorded === undefined) return problem("has a daemon.json that names no usable daemon endpoint");
  }
  if (recorded !== undefined) {
    setSelectedEndpoint(recorded);
    return undefined;
  }
  try {
    const { filePort, host, port } = new ConfigStore().resolveDaemonFromOneRead();
    if (filePort !== undefined) {
      setSelectedEndpoint(`http://${formatDaemonHostForUrl(host)}:${port}`);
      return undefined;
    }
  } catch {
    return problem("has a config.json that can't be read");
  }
  return problem("records no daemon (no daemon.json, and its config.json names no daemon.port)");
}
