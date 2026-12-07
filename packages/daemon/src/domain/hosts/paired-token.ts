// Which token file pairing owns. Pairing writes a host's token file (host-<id>.token under the secrets folder) and, beside it, a
// marker holding the sha256 of the exact bytes it wrote. Forget removes the token file only while the file still holds those bytes:
// a file a person wrote at the same path (by hand, or as a replacement after moving pairing's aside) is theirs and stays. The path
// alone, or a marker alone, proves only that pairing once wrote there.
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const pairedMarkerOf = (tokenFile: string): string => `${tokenFile}.paired`;

const sha256Of = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

/** Record that pairing wrote this file as it is now (the marker names its bytes' sha256). Throws when it can't be written. */
export function recordPairedToken(tokenFile: string): void {
  const marker = pairedMarkerOf(tokenFile), tmp = `${marker}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, `${sha256Of(readFileSync(tokenFile))}\n`, { mode: 0o600, flag: "wx" });
  try { renameSync(tmp, marker); } catch (err) { rmSync(tmp, { force: true }); throw err; }
}

/** The token file pairing wrote for this entry, when it's at pairing's path and still holds the bytes pairing wrote; else null. */
export function pairedTokenFileOf(entry: { id: string; bearer_file?: string }, home: string): string | null {
  if (typeof entry.bearer_file !== "string") return null;
  const own = join(home, "secrets", `host-${entry.id}.token`);
  if (resolve(entry.bearer_file) !== resolve(own)) return null;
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
