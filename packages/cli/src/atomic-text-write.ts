import { constants, writeFileSync, unlinkSync, rmdirSync, lstatSync, readlinkSync, statSync, chmodSync, chownSync, openSync, closeSync, renameSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { createWindowsPrivateDirectory } from "./lib/private-text-file.js";
import { replaceWindowsFilePreservingMetadata } from "./lib/windows-owned-text.js";

/** Publish complete text while retaining the previous file on a failed staged write. */
export function writeTextAtomically(path: string, content: string, label = "file"): void {
  // Keep stream/device semantics, including symlinks to pipes such as /dev/stdout.
  // Probing a FIFO for write access would deliver an empty EOF to its reader.
  const direct = statSync(path, { throwIfNoEntry: false });
  if (direct && !direct.isFile()) {
    writeFileSync(path, content, "utf-8");
    return;
  }
  let target = path;
  // Follow file links just as writeFileSync did; rename the target,
  // never the link. A dangling final target is still created normally.
  for (let depth = 0; ; depth++) {
    const entry = lstatSync(target, { throwIfNoEntry: false });
    if (!entry?.isSymbolicLink()) break;
    if (depth >= 40) throw Object.assign(new Error(`Too many ${label} symlinks`), { code: "ELOOP" });
    target = resolve(dirname(target), readlinkSync(target));
  }
  const existing = statSync(target, { throwIfNoEntry: false });
  // Match direct writes: a writable directory must not bypass a read-only
  // target. Opening without truncation also checks native ACL permissions.
  if (existing) closeSync(openSync(target, constants.O_WRONLY));
  let stagingDirectory: string | undefined;
  let temporary = join(dirname(target), `.openrig.tmp-${randomUUID()}`);
  let owned = false;
  let canFallBack = true;
  try {
    if (existing && process.platform === "win32") {
      stagingDirectory = createWindowsPrivateDirectory(dirname(target));
      temporary = join(stagingDirectory, `.openrig.tmp-${randomUUID()}`);
    }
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
          throw Object.assign(new Error(`Cannot preserve ${label} ownership at ${target}: ${(error as Error).message}`),
            { code: (error as NodeJS.ErrnoException).code });
        }
      }
    }
    // chown may clear permission bits, so apply the final mode afterward.
    // New files default to owner-only, still under the process umask so a caller
    // that deliberately masked out owner write stays read-only; replacing an
    // existing file preserves its mode exactly.
    chmodSync(temporary, existing ? existing.mode & 0o777 : 0o600 & ~process.umask());
    if (existing && process.platform === "win32") {
      // A native replacement preserves the target DACL and other metadata.
      // Its failure may have changed names: never retry by truncating target.
      canFallBack = false;
      try { replaceWindowsFilePreservingMetadata(target, temporary); }
      catch (replaceError) {
        // ReplaceFile without a backup (error 1176) can leave the target name absent with the new bytes still staged.
        // Put those bytes back at the target rather than deleting the only copy; the original DACL is not restored then.
        if (lstatSync(target, { throwIfNoEntry: false })) throw replaceError;
        owned = false;
        try { renameSync(temporary, target); }
        catch (restoreError) {
          throw Object.assign(new Error(`${(replaceError as Error).message}; the new ${label} content is retained at ${temporary} (${(restoreError as Error).message})`),
            { code: (replaceError as NodeJS.ErrnoException).code });
        }
        throw replaceError;
      }
    } else renameSync(temporary, target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (canFallBack && (code === "EACCES" || code === "EPERM" || code === "EBUSY")) {
      // Preserve setups that permit writing the file but not replacing it,
      // such as an unwritable parent or a single-file bind mount. The mode only
      // takes effect when this fallback creates the target; an existing file
      // keeps its mode, matching the staged path above.
      writeFileSync(target, content, { encoding: "utf-8", mode: 0o600 });
      return;
    }
    throw error;
  } finally {
    if (owned) try { unlinkSync(temporary); } catch { /* Renamed or already removed. */ }
    if (stagingDirectory) try { rmdirSync(stagingDirectory); } catch { /* Retain owned staging if cleanup is unavailable. */ }
  }
}

/** Create a file, failing with EEXIST rather than replacing anything already at the path, even a dangling link. */
export function writeNewText(path: string, content: string): void {
  const fd = openSync(path, "wx", 0o600);
  try {
    writeFileSync(fd, content, "utf-8");
  } catch (error) {
    try { unlinkSync(path); } catch { /* Report the write failure. */ }
    throw error;
  } finally {
    closeSync(fd);
  }
}
