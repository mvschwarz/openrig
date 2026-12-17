import { closeSync, openSync, readSync, statSync } from "node:fs";
import { createHash } from "node:crypto";

/** Config files at or below this size also get a content check; larger files keep stat-based detection. */
export const CONTENT_CHECK_BYTES = 64 * 1024;

/**
 * A config file's identity for change detection: its size and modification time, plus a SHA-256 of its content up to 64 KiB, so
 * an equal-size edit within one timestamp tick is still a change. Larger files keep the size and timestamp alone, and with them the
 * same-size, same-timestamp limit. "missing" when there's no file. Any other failure (a folder that can't be searched, a file that
 * can't be read) throws: the file couldn't be checked, which is unknown, never absent. Shared by the live poll settings and Studio's
 * owner time zone (#4878).
 */
export function configFileStamp(configPath: string): string {
  try {
    const st = statSync(configPath);
    const stamp = `${st.size}:${st.mtimeMs}`;
    if (st.size > CONTENT_CHECK_BYTES) return stamp;
    const fd = openSync(configPath, "r");
    try {
      // One extra byte detects growth past the budget between stat and read, without reading the whole large file.
      const content = Buffer.alloc(CONTENT_CHECK_BYTES + 1);
      let size = 0;
      while (size < content.length) {
        const read = readSync(fd, content, size, content.length - size, null);
        if (read === 0) break;
        size += read;
      }
      if (size > CONTENT_CHECK_BYTES) return stamp;
      return `${stamp}:${createHash("sha256").update(content.subarray(0, size)).digest("hex")}`;
    } finally { closeSync(fd); }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw err;
  }
}
