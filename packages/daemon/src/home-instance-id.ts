import { createHash } from "node:crypto";
import path from "node:path";

/** This OpenRig home's id: sha256 of the resolved OPENRIG_HOME, 12 hex characters. The daemon's own instance (startup.ts,
 *  `daemonInstance`) and the names `rig daemon startup` gives this home's launchd agent and systemd user unit both use it,
 *  so they agree by construction, not by copy. */
export function homeInstanceId(home: string): string {
  return createHash("sha256").update(path.resolve(home)).digest("hex").slice(0, 12);
}
