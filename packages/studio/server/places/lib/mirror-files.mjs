// A mirror of another machine's folder on this machine (cfg.mirrors): where machinefiles' raw read finds a copy, and the copy as an
// answer with Range. Kept out of machinefiles.mjs, which is type-checked without Node's types.
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";

/** Whether `p` is `dir` or inside it (both absolute and resolved). @param {string} dir @param {string} p */
const within = (dir, p) => p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);

/** The copy of `rel` in the mirror folder: { file, size, mtimeMs, dev, ino } for a file inside it by its real path; "outside" for a path
 *  that climbs out of the folder; null when there's no such file there, or its real path (a link) is outside the mirror.
 *  @param {string} mirror @param {string} rel @returns {{ file: string, size: number, mtimeMs: number, dev: number, ino: number } | "outside" | null} */
export function mirrorFile(mirror, rel) {
  const top = path.resolve(mirror), want = path.resolve(top, rel);
  if (!within(top, want)) return "outside";
  try {
    const real = fs.realpathSync(want);
    if (!within(fs.realpathSync(top), real)) return null;
    const st = fs.statSync(real);
    return st.isFile() ? { file: real, size: st.size, mtimeMs: st.mtimeMs, dev: st.dev, ino: st.ino } : null;
  } catch { return null; }
}

/** The copy as an answer, opened first: null when it can't be opened here or isn't the file that was checked any more (the same device,
 *  inode, size and modification time as when it was compared, so a copy changed meanwhile reads through; the read goes
 *  through instead, never a broken answer after its headers). A range is answered as at most one part from its start (an open range, or
 *  one longer than `part`, as the far machine's are), so a player asks for the next itself; 416 past the end; no range is the whole file,
 *  sent only as fast as the reader takes it (pipeBody).
 *  @param {{ file: string, size: number, mtimeMs: number, dev: number, ino: number }} copy @param {unknown} range @param {number} part */
export function localAnswer(copy, range, part) {
  let fd;
  try { fd = fs.openSync(copy.file, "r"); } catch { return null; }
  let st; try { st = fs.fstatSync(fd); } catch { st = null; }
  if (!st || !st.isFile() || st.dev !== copy.dev || st.ino !== copy.ino || st.size !== copy.size || st.mtimeMs !== copy.mtimeMs) { try { fs.closeSync(fd); } catch { /* gone */ } return null; }
  const size = st.size, head = { "accept-ranges": "bytes" };
  const stream = (/** @type {{ start?: number, end?: number }} */ o = {}) => Readable.toWeb(fs.createReadStream("", { fd, autoClose: true, ...o }));
  const m = typeof range === "string" ? /^bytes=(\d*)-(\d*)$/.exec(range) : null;
  if (!range || !m || (m[1] === "" && m[2] === "")) return new Response(stream(), { status: 200, headers: { ...head, "content-length": String(size) } });
  const start = m[1] !== "" ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  let end = m[1] !== "" && m[2] !== "" ? Math.min(Number(m[2]), size - 1) : size - 1;
  if (start >= size || end < start) { try { fs.closeSync(fd); } catch { /* gone */ } return new Response(null, { status: 416, headers: { ...head, "content-range": `bytes */${size}` } }); }
  if (m[1] !== "" && end - start + 1 > part) end = start + part - 1;
  return new Response(stream({ start, end }), { status: 206, headers: { ...head, "content-range": `bytes ${start}-${end}/${size}`, "content-length": String(end - start + 1) } });
}
