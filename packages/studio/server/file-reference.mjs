// A Markdown reference is only a name within the existing Files roots. Never return an absolute path or an escape reason.
import fs from "node:fs";
import path from "node:path";
const inside = (base, file) => file === base || file.startsWith(base + path.sep);
export function resolveFileReference(roots, target, { root = "", path: from = "", entry = false } = {}) {
  if (typeof target !== "string" || !target || target.length > 4096 || /[\\\0]/.test(target) || target.startsWith("//")) return null;
  let name; try { name = decodeURIComponent(target.split(/[?#]/, 1)[0]); } catch { return null; }
  if (/[\\\0]/.test(name) || name.startsWith("//")) return null;
  // A source link may end in :line[:column]; that is not a URI scheme. Prefer an exact existing filename first.
  if (/^[a-z][a-z0-9+.-]*:/i.test(name) && !/\.[a-z0-9]+:\d+(?::\d+)?$/i.test(name)) return null;
  if (!name && !from) return null;
  const entries = Object.entries(roots ?? {}).map(([id, base]) => [id, path.resolve(base)]);
  const options = name.startsWith("/") ? entries.sort((a, b) => b[1].length - a[1].length) : entries.filter(([id]) => id === (root || entries[0]?.[0]));
  for (const [id, base] of options) {
    const requested = name.startsWith("/") ? path.resolve(name) : path.resolve(base, path.dirname(from || "."), name || path.basename(from));
    if (!inside(base, requested)) continue;
    for (const candidate of [...new Set([requested, requested.replace(/:\d+(?::\d+)?$/, "")])]) {
      try {
        if (!inside(base, candidate)) continue;
        const realBase = fs.realpathSync(base), real = fs.realpathSync(candidate);
        if (!inside(realBase, real)) continue;
        fs.accessSync(candidate, fs.constants.R_OK);
        const stat = fs.statSync(candidate);
        if (!(stat.isFile() || entry && stat.isDirectory()) || fs.realpathSync(candidate) !== real) continue;
        return { root: id, path: path.relative(base, candidate).split(path.sep).join("/") };
      } catch { /* missing, unreadable or outside: the same unavailable result */ }
    }
  }
  return null;
}

/** What a resolved reference is on disk, "folder" or "file" (null when it can't be read now), so a page links a folder to Files and a file,
 *  an extensionless Dockerfile too, to its preview. @param {Record<string, string>} roots @param {{ root: string, path: string }} file */
export function referenceKind(roots, file) {
  const base = roots?.[file?.root];
  if (typeof base !== "string") return null;
  try { return fs.statSync(path.join(base, file.path)).isDirectory() ? "folder" : "file"; } catch { return null; }
}
