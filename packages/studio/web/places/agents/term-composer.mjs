// @ts-check
// The composer under a typing terminal: on a phone, typing straight into a terminal is hard, so a
// person writes (or dictates, with the keyboard's microphone) in an ordinary box and sends it to the agent's prompt, and can paste or pick a
// picture, which reaches the agent as a file path it can open (Core's image route). Send writes the words through the terminal's own input
// (Type mode's socket: a bracketed paste, then Enter); nothing is sent while the socket is down.

export const COMPOSER_WORDS = Object.freeze({
  placeholder: "Write to the agent's prompt, or paste a picture",
  send: "Send", picture: "Picture", label: "Write to the terminal",
  sendingPicture: "Sending the picture…",
  pictureIn: "The picture's path is at the prompt. Add words if you like, then Send.",
  pictureFailed: (/** @type {string} */ why) => why || "The picture didn't reach the agent. Try again.",
  down: "The terminal isn't connected, so nothing was sent.",
  waiting: (/** @type {string} */ n) => `${n} is waiting on a choice. Answer it first (Esc clears it), then send the picture.`,
  waitingWords: (/** @type {string} */ n) => `${n} is waiting on a choice, so your words weren't sent: Enter would pick an option. Answer it first (Esc clears it), then Send.`,
});

/** Whether the agent is waiting on a choice in its terminal: the roster's own "waiting" state, or Core's activity reading a prompt
 *  ("needs-input", which is how a Claude Code permission question arrives; its state stays "running"). */
export const waitingOnChoice = (/** @type {any} */ a) => a?.state === "waiting" || (a?.about?.activity ?? a?.activity) === "needs-input";

/** The picture types Core takes as they are; anything else (HEIC, a huge PNG) is redrawn as a JPEG first. */
export const SENDABLE = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
export const PICTURE_MAX = 9.5 * 1024 * 1024;   // under Core's 10 MB, with room for a redraw's rounding
export const needsRedraw = (/** @type {{ type: string, size: number }} */ f) => !SENDABLE.has(f.type) || f.size > PICTURE_MAX;

/** The frames that put words at the prompt and press Enter (Core's text and keys frames). Empty words: nothing. */
export function sendFrames(words) {
  const t = String(words ?? "").replace(/\r\n?/g, "\n").trimEnd();
  return t ? [{ type: "text", text: t }, { type: "keys", keys: ["Enter"] }] : [];
}

/** A Blob as base64 (no data: header). */
export async function base64Of(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let s = ""; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** A picture Core can take: as it is, or redrawn as a JPEG no wider or taller than 2400 px (a browser decodes HEIC for us). */
export async function sendablePicture(file) {
  if (!needsRedraw(file)) return file;
  const img = await createImageBitmap(file);
  const k = Math.min(1, 2400 / Math.max(img.width, img.height));
  const c = new OffscreenCanvas(Math.round(img.width * k), Math.round(img.height * k));
  c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
  return await c.convertToBlob({ type: "image/jpeg", quality: 0.85 });
}
