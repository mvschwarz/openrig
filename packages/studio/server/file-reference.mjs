// A Markdown reference is only a name within the existing Files roots. Never return an absolute path or an escape reason.
import fs from "node:fs";
import path from "node:path";
import { referenceName, withoutLine } from "./reference-name.mjs";
/** Local file operations use Core's selected folders; discovery keeps the ordinary roots. An explicit empty selection means none. */
export function localFilesRoots(cfg) {
  return Object.hasOwn(cfg ?? {}, "filesRoots") ? cfg.filesRoots ?? {} : cfg?.roots ?? {};
}
const inside = (base, file) => file === base || file.startsWith(base + path.sep);
export function resolveFileReference(roots, target, { root = "", path: from = "", entry = false } = {}) {
  // Read as every resolver reads it (reference-name.mjs); an exact existing filename is preferred to one without its :line.
  const name = referenceName(target); if (name === null) return null;
  if (!name && !from) return null;
  const entries = Object.entries(roots ?? {}).map(([id, base]) => [id, path.resolve(base)]);
  const options = name.startsWith("/") ? entries.sort((a, b) => b[1].length - a[1].length) : entries.filter(([id]) => id === (root || entries[0]?.[0]));
  for (const [id, base] of options) {
    const requested = name.startsWith("/") ? path.resolve(name) : path.resolve(base, path.dirname(from || "."), name || path.basename(from));
    if (!inside(base, requested)) continue;
    for (const candidate of [...new Set([requested, withoutLine(requested)])]) {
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
