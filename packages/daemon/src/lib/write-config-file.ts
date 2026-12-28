import { lstatSync, readlinkSync, statSync, closeSync, openSync, writeFileSync, chownSync, chmodSync, renameSync, unlinkSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

/** Publish a complete configuration, following a file link and preserving its owner and permissions.
 * Retain native settings behavior when only the existing file is writable, including single-file mounts. */
export function writeConfigFile(filePath: string, content: string): void {
  let target = filePath;
  // Follow config-file links just as writeFileSync did; rename the target,
  // never the link. A dangling final target is still created normally.
  for (let depth = 0; ; depth++) {
    const entry = lstatSync(target, { throwIfNoEntry: false });
    if (!entry?.isSymbolicLink()) break;
    if (depth >= 40) throw Object.assign(new Error("Too many config symlinks"), { code: "ELOOP" });
    target = path.resolve(path.dirname(target), readlinkSync(target));
  }
  const existing = statSync(target, { throwIfNoEntry: false });
  // Match direct writes: a writable directory must not bypass a read-only
  // target. Opening without truncation also checks native ACL permissions.
  if (existing) closeSync(openSync(target, "r+"));
  const temporary = `${target}.tmp-${randomUUID()}`;
  let owned = false;
  let canFallBack = true;
  try {
    // Atomic replacement requires directory create/rename permission. Keep
    // staged bytes private until the original ownership and mode are restored.
    const fd = openSync(temporary, "wx", 0o600);
    owned = true;
    // A failed data write must never retry against the original file.
    canFallBack = false;
    try { writeFileSync(fd, content, "utf-8"); } finally { closeSync(fd); }
    canFallBack = true;
    if (existing && process.platform !== "win32") {
      const staged = statSync(temporary);
      if (staged.uid !== existing.uid || staged.gid !== existing.gid) {
        try { chownSync(temporary, existing.uid, existing.gid); }
        catch (error) {
          throw Object.assign(new Error(`Cannot preserve config ownership at ${target}: ${(error as Error).message}`),
            { code: (error as NodeJS.ErrnoException).code });
        }
      }
    }
    // chown may clear permission bits, so apply the final mode afterward.
    chmodSync(temporary, existing ? existing.mode & 0o777 : 0o666 & ~process.umask());
    renameSync(temporary, target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (canFallBack && (code === "EACCES" || code === "EPERM" || code === "EBUSY" || code === "EROFS")) {
      // Preserve setups that permit writing the file but not replacing it,
      // such as an unwritable parent or a single-file bind mount.
      writeFileSync(target, content, "utf-8");
      return;
    }
    throw error;
  } finally {
    if (owned) try { unlinkSync(temporary); } catch { /* Renamed or already removed. */ }
  }
}
