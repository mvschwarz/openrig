// The browser side of a held live connection ending with a WebSocket close frame, not a bare hang-up, so the page can say why it ended
// (a sign-in that expired, a sign-out). The host passes a socket's bytes through as they come, so the close frame has to go in between
// two of the server's frames, never inside one: this watches what is written to the browser (the upstream's 101 head, then its frames)
// and, once asked to close, lets the frame under way finish, writes the close frame, and ends. Nothing more from upstream goes out after
// it. From the moment the close is asked for, nothing more from the browser goes upstream: its bytes are read (so its own close frame
// and hang-up are taken) and dropped. No 101 seen (still waiting, or another answer): no WebSocket to frame, so the socket is simply
// closed. A frame under way with more than TAIL_MAX bytes still to come is not waited for: the socket is destroyed. One deadline, the
// grace from the close request: whatever hasn't finished by then (the frame under way, the browser's hang-up), the socket is destroyed.
// The codes are the Studio SDK's (contract/signed-pass.md, "Streams"): 4001 at exp; a session's own code (4000-4999) and reason.
// Copyright 2026 OpenRig contributors. Licensed under the Apache License, Version 2.0.

export const EXPIRED = Object.freeze({ code: 4001, reason: "sign-in expired" });
export const CLOSE_GRACE_MS = 2000;
export const TAIL_MAX = 64 * 1024;
const HEAD_MAX = 16 * 1024;
const ENDED = Object.freeze({ code: 4000, reason: "session ended" });

/** What a session's onClose gave, made safe for a close frame: a code in 4000-4999 (else 4000) and a short printable reason. One that
 *  can't be read (a getter or toString that throws) is 4000, "session ended": the connection still closes. */
export const sessionEnd = (why) => {
  try {
    const code = why?.code;
    return {
      code: Number.isInteger(code) && code >= 4000 && code <= 4999 ? code : ENDED.code,
      reason: String(why?.reason ?? "").replace(/[^\x20-\x7e]/g, "").slice(0, 120) || ENDED.reason,
    };
  } catch { return { ...ENDED }; }
};

/** A server-to-client close frame: FIN + opcode 8, unmasked; the payload is the code (2 bytes) then the reason (at most 123 bytes). */
export const closeFrame = ({ code, reason }) => {
  const r = Buffer.from(reason);
  return Buffer.concat([Buffer.from([0x88, 2 + r.length, code >> 8, code & 0xff]), r]);
};

/** Where frames begin and end in a WebSocket byte stream (RFC 6455 5.2). Reads frame headers and counts payload bytes; never decodes or
 *  holds a payload. consume(buf, stop): with stop, the offset of the first frame boundary in buf (0..length), else -1. */
export function frameTracker() {
  let hdr = Buffer.alloc(0), left = 0;
  const atBoundary = () => left === 0 && hdr.length === 0;
  const remaining = () => left;   // payload bytes still to come in the frame under way (0 at a boundary or mid-header)
  const need = (h) => (h.length < 2 ? 2 : 2 + ({ 126: 2, 127: 8 }[h[1] & 0x7f] ?? 0) + (h[1] & 0x80 ? 4 : 0));
  const length = (h) => { const l = h[1] & 0x7f; return l === 126 ? h.readUInt16BE(2) : l === 127 ? Number(h.readBigUInt64BE(2)) : l; };
  function consume(buf, stop = false) {
    let i = 0;
    for (;;) {
      if (stop && atBoundary()) return i;
      if (i >= buf.length) return -1;
      if (left > 0) { const n = Math.min(left, buf.length - i); left -= n; i += n; continue; }
      hdr = Buffer.concat([hdr, buf.subarray(i, i + 1)]); i++;
      if (hdr.length < need(hdr)) continue;
      left = length(hdr); hdr = Buffer.alloc(0);
    }
  }
  return { consume, atBoundary, remaining };
}

/**
 * Watches what is written to `socket` from now on, and gives back close(why): the close frame with why's code and reason at the next
 * frame boundary, then the end. The first call decides; later ones do nothing. From that call, what the browser sends is read and
 * dropped (unpiped from wherever it went), and the socket is destroyed `graceMs` after it at the latest.
 * The override is on socket.write only: nothing may call socket.end(data) on this socket after its 101, or those bytes skip it.
 * @param {import("node:net").Socket} socket @param {{ graceMs?: number }} [o]
 * @returns {(why: { code: number, reason: string }) => void}
 */
export function closeWithFrame(socket, { graceMs = CLOSE_GRACE_MS } = {}) {
  const write = socket.write;
  const frames = frameTracker();
  let head = Buffer.alloc(0), ws = null, end = null, sent = false, grace = null;
  const destroy = () => { clearTimeout(grace); sent = true; socket.destroy(); };
  socket.once("close", () => clearTimeout(grace));
  const send = () => {
    sent = true;   // the browser answers with its own close and hangs up; if it doesn't by the deadline, the socket goes anyway
    try { write.call(socket, closeFrame(end)); socket.end(); } catch { destroy(); }
  };
  const done = (enc, cb) => { if (typeof enc === "function") enc(); else if (typeof cb === "function") cb(); };
  socket.write = function (chunk, enc, cb) {
    if (sent) { done(enc, cb); return true; }
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof enc === "string" ? enc : "utf8");
    let rest = buf;
    if (ws === null) {
      // The upstream's answer head, which may arrive split, or with the first frames in the same chunk.
      const before = head.length;
      head = Buffer.concat([head, buf.subarray(0, HEAD_MAX - before + 4)]);
      const at = head.indexOf("\r\n\r\n");
      if (at >= 0) { ws = /^HTTP\/1\.1 101[ \r]/.test(head.toString("latin1", 0, 13)); rest = buf.subarray(at + 4 - before); head = Buffer.alloc(0); }
      else if (head.length >= HEAD_MAX) { ws = false; head = Buffer.alloc(0); }
      else rest = Buffer.alloc(0);
    }
    if (ws && end) {
      const i = frames.consume(rest, true);
      if (i >= 0) {
        const ok = write.call(socket, buf.subarray(0, buf.length - rest.length + i));
        send();
        done(enc, cb);
        return ok;
      }
      // A frame header that completed in this chunk may promise more than is worth waiting for: dropped, not sent.
      if (frames.remaining() > TAIL_MAX) { destroy(); done(enc, cb); return false; }
    } else if (ws) frames.consume(rest);
    return write.call(socket, chunk, enc, cb);
  };
  return (why) => {
    if (end || socket.destroyed) return;
    end = why;
    // The browser's side stops here: nothing more of it reaches the upstream. Its bytes are still read, and dropped, so its close frame
    // and its hang-up are taken. (unpipe pauses the socket; resume keeps it reading.)
    socket.unpipe();
    // Whatever stands between the browser and the upstream (a terminal's input filter) stops delivering now too, a message it's still
    // deciding included, independently of the grace allowed for telling the browser.
    socket.emit("openrig-revoked");
    socket.on("data", () => {});
    socket.resume();
    if (!ws) return destroy();   // no WebSocket on it (yet): nothing to frame
    if (frames.remaining() > TAIL_MAX) return destroy();   // a long frame under way: not worth waiting for
    grace = setTimeout(destroy, graceMs); grace.unref?.();   // the one deadline, from the close request
    if (frames.atBoundary()) send();
  };
}
