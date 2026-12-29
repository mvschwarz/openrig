// Reading an agent-written file without trusting what sits at its path.
// The file is opened without following a link and without waiting (a FIFO would otherwise block the whole Studio host on a synchronous
// read), checked on the open descriptor to be a regular file within the cap, and read from that descriptor, never more than cap + 1 bytes.
// Checking and reading the same descriptor also closes the gap where a checked file is swapped for a link before it's read.
import fs from "node:fs";

const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;
const fail = (code, message) => Object.assign(new Error(message), { code });

/**
 * A regular file's text, read from one descriptor. Throws with code ENOTFILE ("it isn't a regular file"), ETOOBIG (tooBig) or the open's
 * own code (ELOOP for a link, ENOENT, EACCES).
 * @param {string} file @param {number} cap the largest size read, in bytes @param {string} [tooBig] the reason when it's larger
 */
export function readRegular(file, cap, tooBig = `it's larger than ${cap} bytes`) {
  const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw fail("ENOTFILE", "it isn't a regular file");
    if (st.size > cap) throw fail("ETOOBIG", tooBig);
    const buf = Buffer.alloc(Math.min(st.size, cap) + 1);
    let n = 0, got;
    while (n < buf.length && (got = fs.readSync(fd, buf, n, buf.length - n, null)) > 0) n += got;
    if (n > cap) throw fail("ETOOBIG", tooBig);   // it grew after the check
    return buf.toString("utf8", 0, n);
  } finally { fs.closeSync(fd); }
}
