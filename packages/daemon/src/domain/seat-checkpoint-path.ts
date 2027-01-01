import { createHash } from "node:crypto";

/** A restored seat's checkpoint file in its working directory, named for the seat, so seats restored into one folder (a
 *  run's `--cwd`, or a saved folder they share) each keep their own: the session name made safe for a file name, then the
 *  first 8 hex of the SHA-256 of the exact name. Names that become the same safe text (`alpha beta`, `alpha-beta`) or
 *  differ only in case (on a case-insensitive filesystem) still get different files; no name is refused. */
export function checkpointFileName(sessionName: string): string {
  const digest = createHash("sha256").update(sessionName).digest("hex").slice(0, 8);
  return `.rigged-checkpoint-${sessionName.replace(/[^A-Za-z0-9._@-]/g, "-")}-${digest}.md`;
}
