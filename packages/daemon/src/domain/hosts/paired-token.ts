// Which token file pairing owns. Pairing writes a host's token file under the secrets folder and, beside it, a marker holding the
// sha256 of the exact bytes it wrote. Forget removes the token file only while the file still holds those bytes: a file a person
// wrote at the same path (by hand, or as a replacement after moving pairing's aside) is theirs and stays. The path alone, or a marker
// alone, proves only that pairing once wrote there.
//
// Pairing's file is host-<id>.token, or, when a file pairing didn't write already sits there, host-<id>+<8 hex>.token beside it (the
// person's file stays as it is). '+' is outside the host id alphabet, so that name is never another machine's own path.
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export const pairedMarkerOf = (tokenFile: string): string => `${tokenFile}.paired`;

const sha256Of = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

/** A fresh name for a grant written beside a file pairing doesn't own: host-<id>+<8 hex>.token in the secrets folder. */
export function besideTokenFileOf(hostId: string, home: string): string {
  return join(home, "secrets", `host-${hostId}+${randomBytes(4).toString("hex")}.token`);
}

/** Whether `file` is a name pairing writes for this id: host-<id>.token or host-<id>+<8 hex>.token, in this home's secrets folder. */
function isPairingName(file: string, hostId: string, home: string): boolean {
  if (resolve(dirname(file)) !== resolve(join(home, "secrets"))) return false;
  const name = basename(file), prefix = `host-${hostId}+`;
  return name === `host-${hostId}.token` || (name.startsWith(prefix) && /^[0-9a-f]{8}\.token$/.test(name.slice(prefix.length)));
}

/** Record the exact bytes pairing wrote (the marker names their sha256). Throws when it can't be written. */
export function recordPairedToken(tokenFile: string, bytes: Buffer = readFileSync(tokenFile)): void {
  const marker = pairedMarkerOf(tokenFile), tmp = `${marker}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, `${sha256Of(bytes)}\n`, { mode: 0o600, flag: "wx" });
  try { renameSync(tmp, marker); } catch (err) { rmSync(tmp, { force: true }); throw err; }
}

/** The token file pairing wrote for this entry, when it has a pairing name and still holds the bytes pairing wrote; else null. */
export function pairedTokenFileOf(entry: { id: string; bearer_file?: string }, home: string): string | null {
  if (typeof entry.bearer_file !== "string" || !isPairingName(entry.bearer_file, entry.id, home)) return null;
  const own = join(home, "secrets", basename(entry.bearer_file));
  try {
    const recorded = readFileSync(pairedMarkerOf(own), "utf8").trim();
    return /^[0-9a-f]{64}$/.test(recorded) && sha256Of(readFileSync(own)) === recorded ? own : null;
  } catch { return null; }
}

/** Forget's cleanup: the token file pairing owns and its marker. */
export function removePairedToken(tokenFile: string): void {
  rmSync(tokenFile, { force: true });
  rmSync(pairedMarkerOf(tokenFile), { force: true });
}
