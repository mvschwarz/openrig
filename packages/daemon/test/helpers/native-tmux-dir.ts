// Where a native test's private tmux server puts its socket (#4258).
//
// tmux puts a -L socket at `<realpath of TMUX_TMPDIR>/tmux-<uid>/<name>`, and a socket path is limited to 104 bytes on
// macOS (108 on Linux), counting the closing NUL. The macOS CI job runs the suite in a sandbox that takes socket
// connections only under its own temporary root, and it sets TMUX_TMPDIR to that root. So an inherited TMUX_TMPDIR is
// used when the socket path under it fits; otherwise, as when none is set, a short directory under /tmp is.
import fs from "node:fs";
import nodePath from "node:path";

/** The longest socket path both platforms take: macOS's 104-byte sun_path less its NUL. */
export const MAX_SOCKET_PATH = 103;
const PREFIX = "openrig-tmux-";

/** The directory the private one is made in: the inherited TMUX_TMPDIR (resolved) when the socket path fits under it,
 *  else /tmp. */
export function nativeTmuxBase(socketName: string, env: NodeJS.ProcessEnv = process.env,
  uid: number = process.getuid?.() ?? 0): string {
  const inherited = env.TMUX_TMPDIR;
  if (!inherited) return "/tmp";
  let base: string;
  try { base = fs.realpathSync(inherited); } catch { return "/tmp"; }
  // <base>/openrig-tmux-XXXXXX/tmux-<uid>/<name>
  const length = nodePath.join(base, `${PREFIX}XXXXXX`, `tmux-${uid}`, socketName).length;
  if (length <= MAX_SOCKET_PATH) return base;
  // In a sandbox like the macOS job's, /tmp takes no socket connections, so say why the test's tmux will be there.
  process.stderr.write(`native-tmux-dir: TMUX_TMPDIR ${base} passed over: the socket path would be ${length} bytes `
    + `(over ${MAX_SOCKET_PATH}); using /tmp\n`);
  return "/tmp";
}

/** A fresh 0700 directory for the test's TMUX_TMPDIR. The caller removes it. */
export function makeNativeTmuxDir(socketName: string, env: NodeJS.ProcessEnv = process.env): string {
  return fs.mkdtempSync(nodePath.join(nativeTmuxBase(socketName, env), PREFIX));
}
