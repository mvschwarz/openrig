import fs from "node:fs";
import path from "node:path";

// Which OpenRig home a tmux session belongs to, and whether two paths name the same home. These are path and file checks
// only: the launcher and the reconcile compare homes without loading the tmux adapters that server selection uses.

/** A path's real spelling, the way the tmux server selection names a home and its isolated socket. */
export function canonical(file: string): string {
  try { return process.platform === "win32" ? fs.realpathSync.native(file) : fs.realpathSync(file); }
  catch (error) {
    const absolute = path.resolve(file), parent = path.dirname(absolute);
    // New homes still inherit the physical spelling of their existing parent;
    // otherwise their socket identity changes after the first mkdir.
    if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "ENOENT" && parent !== absolute) {
      return path.join(canonical(parent), path.basename(absolute));
    }
    return absolute;
  }
}

/** The same home: the same canonical path, or two paths to the same folder. A case-insensitive volume (macOS's default)
 *  and a firmlink or bind mount keep the spelling they were given through realpath, so the folder's own identity decides.
 *  canonical() itself stays as it is, since it also names a home's isolated socket. */
function sameHome(a: string, b: string): boolean {
  if (process.platform === "win32" ? canonical(a).toLowerCase() === canonical(b).toLowerCase() : canonical(a) === canonical(b)) return true;
  try {
    const x = fs.statSync(a, { bigint: true }), y = fs.statSync(b, { bigint: true });
    return x.ino !== 0n && x.dev === y.dev && x.ino === y.ino;
  } catch { return false; }
}

export type TmuxSessionHome =
  | { owner: "this" | "other"; home: string }
  | { owner: "unknown"; home?: string };

/**
 * Which OpenRig home started a tmux session, from the OPENRIG_HOME in the session's own environment: every seat session
 * OpenRig starts carries it (`new-session -e`), and every home names a seat's session the same way, so on a server two homes
 * share this is what tells their sessions apart. `other` is a different home that exists here; a home path that isn't there
 * (a home since moved) is no other home, since nothing can run from it. A session without the variable (one a person or
 * another program made, or an older OpenRig's), one with a relative or missing home, and one whose environment can't be
 * read are `unknown`. `readEnv` must read the session's own environment only (`show-environment -t`), never the server's
 * global one, which a session without its own value would otherwise seem to carry. Never throws.
 */
export async function tmuxSessionHome(readEnv: (key: "OPENRIG_HOME") => Promise<string | undefined>, home: string): Promise<TmuxSessionHome> {
  let value: string | undefined;
  try { value = (await readEnv("OPENRIG_HOME"))?.trim() || undefined; }
  catch { return { owner: "unknown" }; }
  if (!value || !path.isAbsolute(value)) return value ? { owner: "unknown", home: value } : { owner: "unknown" };
  if (sameHome(value, home)) return { owner: "this", home: value };
  return fs.existsSync(value) ? { owner: "other", home: value } : { owner: "unknown", home: value };
}
