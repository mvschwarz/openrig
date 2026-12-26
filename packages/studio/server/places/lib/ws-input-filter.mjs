// The browser-to-Core half of a terminal socket, read frame by frame, so an agent this Studio doesn't type into still streams its screen
// but never gets the viewer's keys or text. Studio's terminal proxy otherwise pipes raw bytes; for a paired agent it pipes the viewer's
// side through this instead.
// Client WebSocket frames (RFC 6455 5.2): FIN, opcode, MASK (always set by a browser), a 7/16/64-bit length, the 4-byte mask key, then the
// payload. Control frames (close 0x8, ping 0x9, pong 0xA) pass at once; a data message (text 0x1 / binary 0x2, possibly continued in 0x0
// fragments) is held until its last fragment, then `allow(payload)` decides whether its original bytes go on or are dropped whole. Messages
// are decided in order, one at a time, so the screen's own frames and the viewer's are never reordered.
// Anything this can't read as a client frame (unmasked, a reserved opcode, a control frame that's too long or fragmented, a message over
// the cap) ends the socket: a terminal socket never needs it, and passing unread bytes would pass input.
import { Transform } from "node:stream";

export const MAX_MESSAGE = 1 << 20;   // 1 MiB: a paste is the largest thing a viewer sends; Core's own limits are smaller

/** Unmask a payload. @param {Buffer} data @param {Buffer} mask */
const unmask = (data, mask) => { const out = Buffer.allocUnsafe(data.length); for (let i = 0; i < data.length; i++) out[i] = data[i] ^ mask[i & 3]; return out; };

/**
 * @param {{ allow: (payload: Buffer, opcode: number) => boolean | Promise<boolean>, onDrop?: (payload: Buffer) => void, onBad?: (why: string) => void, max?: number }} o
 * @returns {Transform}
 */
export function wsInputFilter({ allow, onDrop = () => {}, onBad = () => {}, max = MAX_MESSAGE }) {
  let buf = Buffer.alloc(0);
  /** The message being assembled: its raw frames (to forward as they came) and its unmasked payload parts. */
  let msg = null;
  let chain = Promise.resolve();
  let dead = false;
  const t = new Transform({
    transform(chunk, _enc, done) {
      if (dead) return done();
      buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);
      // Each frame is handled in order behind the ones before it; the stream takes more bytes only once these are through.
      chain = chain.then(() => drain()).then(() => done(), (e) => { dead = true; onBad(String(e?.message ?? e)); t.destroy(); done(); });
    },
  });
  const bad = (why) => { throw new Error(why); };
  async function drain() {
    for (;;) {
      if (dead || buf.length < 2) return;
      const b0 = buf[0], b1 = buf[1], fin = (b0 & 0x80) !== 0, opcode = b0 & 0x0f, masked = (b1 & 0x80) !== 0;
      if ((b0 & 0x70) !== 0) bad("reserved bits");
      if (!masked) bad("an unmasked client frame");
      let len = b1 & 0x7f, at = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); at = 4; }
      else if (len === 127) { if (buf.length < 10) return; const big = buf.readBigUInt64BE(2); if (big > BigInt(max)) bad("too long"); len = Number(big); at = 10; }
      if (len > max) bad("too long");
      if (buf.length < at + 4 + len) return;
      const raw = buf.subarray(0, at + 4 + len), payload = unmask(buf.subarray(at + 4, at + 4 + len), buf.subarray(at, at + 4));
      buf = buf.subarray(at + 4 + len);
      if (opcode >= 0x8) {   // control: close, ping, pong, never fragmented, at most 125 bytes
        if (opcode > 0xa || !fin || len > 125) bad("a bad control frame");
        t.push(Buffer.from(raw));
        continue;
      }
      if (opcode !== 0x0 && opcode !== 0x1 && opcode !== 0x2) bad("a reserved opcode");
      if (opcode === 0x0 ? !msg : !!msg) bad("a fragment out of order");
      if (!msg) msg = { opcode, raws: [], parts: [], size: 0 };
      msg.raws.push(Buffer.from(raw)); msg.parts.push(payload); msg.size += len;
      if (msg.size > max) bad("too long");
      if (!fin) continue;
      const whole = Buffer.concat(msg.parts), { raws, opcode: op } = msg;
      msg = null;
      const ok = await allow(whole, op);
      // Revoked while it was being decided (the sign-in ended): nothing that hadn't crossed yet goes on.
      if (dead) return;
      if (ok) for (const r of raws) t.push(r);
      else onDrop(whole);
    }
  }
  /** The session ended: from now on nothing goes on, a message still being decided included, whatever the browser is still told. */
  t.revoke = () => {
    dead = true; buf = Buffer.alloc(0); msg = null;
    // Frames already decided and waiting in the readable side (the upstream was slow to take them) don't go on either: the filter is let
    // go of its upstream, and what it holds is read and dropped (not destroyed, so the socket's own close stays the host's).
    t.unpipe();
    t.removeAllListeners("data");
    t.on("data", () => {});
    t.resume();
  };
  return t;
}
