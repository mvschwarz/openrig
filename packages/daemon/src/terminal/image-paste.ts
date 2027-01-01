import * as fs from "node:fs";
import * as path from "node:path";

// Image paste into an agent's terminal. A person on a phone picks or pastes a
// screenshot; Studio sends it here; the daemon writes it to a file the agent's machine can open and types that file's path at the agent's
// prompt (bracketed paste, no Enter, through the same typing guard as a person typing). It reports delivered only once the path has reached
// the prompt, never when the upload alone finishes.
//
// Why a route of its own: the Files write route edits text files under an allowlisted root, with an mtime contract; an image isn't text,
// isn't an edit, and has to land where the agent can open it even with no Files root configured.
//
// Its scope, stated as scope: images only (PNG, JPEG, GIF, WebP, checked by their first bytes, not the name), at most 10 MB decoded, written
// in the seat's working folder (<cwd>/.openrig/uploads, with its own "*" .gitignore) when writable, otherwise under the daemon's state
// folder (<OPENRIG_HOME>/uploads/<session>/), one new file per paste.

export const IMAGE_MAX_BYTES = 10 * 1024 * 1024;
const KINDS: Array<{ ext: string; type: string; magic: (b: Buffer) => boolean }> = [
  { ext: "png", type: "image/png", magic: (b) => b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { ext: "jpg", type: "image/jpeg", magic: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { ext: "gif", type: "image/gif", magic: (b) => b.length > 6 && (b.subarray(0, 6).toString("latin1") === "GIF87a" || b.subarray(0, 6).toString("latin1") === "GIF89a") },
  { ext: "webp", type: "image/webp", magic: (b) => b.length > 12 && b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP" },
];

export type ImagePasteError = "image_required" | "image_too_large" | "image_not_supported";

/** The image's bytes and kind from a base64 string, or why it's refused. */
export function decodeImage(data: unknown): { bytes: Buffer; ext: string; type: string } | { error: ImagePasteError } {
  if (typeof data !== "string" || !data) return { error: "image_required" };
  // A data: URL's header is allowed and ignored: the bytes decide the kind.
  const b64 = data.replace(/^data:[^,]{0,100},/, "");
  if (b64.length > Math.ceil(IMAGE_MAX_BYTES / 3) * 4 + 4) return { error: "image_too_large" };
  if (!/^[A-Za-z0-9+/=\s_-]+$/.test(b64)) return { error: "image_required" };
  const bytes = Buffer.from(b64, "base64");
  if (bytes.length === 0) return { error: "image_required" };
  if (bytes.length > IMAGE_MAX_BYTES) return { error: "image_too_large" };
  const kind = KINDS.find((k) => k.magic(bytes));
  return kind ? { bytes, ext: kind.ext, type: kind.type } : { error: "image_not_supported" };
}

/** The folder a session's pasted images go in, under the daemon's state folder. */
export function uploadsDir(openrigHome: string, sessionName: string): string {
  const name = sessionName.replace(/[^A-Za-z0-9@._-]/g, "_").slice(0, 120);
  // One plain folder name, never "." or ".." (which would leave uploads/).
  return path.join(openrigHome, "uploads", /^\.+$/.test(name) || !name ? "session" : name);
}

/**
 * The folder a seat's pasted images go in when its working folder can take them: <cwd>/.openrig/uploads, beside .openrig/compaction, so
 * every runtime that reads its own workspace can open them. Its own .gitignore ("*") keeps them out of git status and commits. null when
 * the folder can't be used (no absolute working folder, not writable, a link out of it, or an ignore file that isn't ours): the caller
 * then keeps the state folder's uploads/<seat>.
 */
export function seatUploadsDir(cwd: string | null | undefined, { create = true }: { create?: boolean } = {}): string | null {
  if (!cwd || !path.isAbsolute(cwd)) return null;
  try {
    const root = fs.realpathSync(cwd), state = path.join(root, ".openrig"), dir = path.join(state, "uploads");
    // Each step a real folder, never a link (checked before anything is made, so nothing is created through one).
    const real = (p: string) => { try { return fs.lstatSync(p).isDirectory() ? true : null; } catch (e) { return (e as NodeJS.ErrnoException).code === "ENOENT" ? false : null; } };
    const s1 = real(state); if (s1 === null) return null;
    const s2 = s1 ? real(dir) : false; if (s2 === null) return null;
    if (!create) return s2 && fs.realpathSync(dir) === dir ? dir : null;
    if (!s1) fs.mkdirSync(state, { mode: 0o700 });
    if (!s2) fs.mkdirSync(dir, { mode: 0o700 });
    if (fs.realpathSync(dir) !== dir || !fs.lstatSync(dir).isDirectory()) return null;
    const ignore = path.join(dir, ".gitignore");
    try { fs.writeFileSync(ignore, "*\n", { flag: "wx", mode: 0o600 }); }   // exclusive: never truncates or follows an existing entry
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") return null;
      const st = fs.lstatSync(ignore);
      if (!st.isFile() || st.size !== 2 || fs.readFileSync(ignore, "utf8") !== "*\n") return null;   // only our own, unchanged
    }
    fs.accessSync(dir, fs.constants.W_OK | fs.constants.X_OK);
    return dir;
  } catch { return null; }
}

/** A file name this route writes (pasted-<UTC stamp>-<random>.<ext>): the only names it reads back. */
export const PASTED_NAME = /^pasted-\d{8}T\d{6}-[a-z0-9]{1,12}\.(png|jpg|gif|webp)$/;

/** How many pasted images a session's folder keeps: the oldest go first when a new one would pass this. */
export const IMAGE_KEEP = 50;

/** Write the image as a new file (owner-only), named by time and a random part, keeping only the newest IMAGE_KEEP. -> its path. */
export function writeImage(dir: string, bytes: Buffer, ext: string, now = new Date(), rand = Math.random().toString(36).slice(2, 8)): string {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\..*$/, "");
  const file = path.join(dir, `pasted-${stamp}-${rand}.${ext}`);
  const fd = fs.openSync(file, "wx", 0o600);
  try { fs.writeFileSync(fd, bytes); fs.closeSync(fd); }
  catch (error) {
    try { fs.closeSync(fd); } catch { /* already closed */ }
    try { fs.rmSync(file, { force: true }); } catch { /* keep the write error */ }
    throw error;
  }
  // Prune only after a successful new write: a failed paste must leave accepted pictures intact.
  const ours = fs.readdirSync(dir).filter((f) => PASTED_NAME.test(f) && path.join(dir, f) !== file)
    .flatMap((name) => {
      try { return [{ name, at: fs.statSync(path.join(dir, name), { bigint: true }).mtimeNs }]; }
      catch { return []; }   // an older entry may disappear: keep the successful new save, and do not guess what to evict
    })
    .sort((a, b) => a.at < b.at ? -1 : a.at > b.at ? 1 : a.name.localeCompare(b.name));
  for (const old of ours.slice(0, Math.max(0, ours.length + 1 - IMAGE_KEEP))) fs.rmSync(path.join(dir, old.name), { force: true });
  return file;
}
