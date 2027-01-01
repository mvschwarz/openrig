// @ts-check
// Pictures sent with a message in an agent's Conversation: pasted, dropped or picked, shown small above the box before sending, then saved
// on the agent's machine by Core's image route (without typing anything) and sent as their paths in the person's own message, which the
// agent's runtime opens. In the thread, a message's own picture paths are drawn as the pictures. Pure parts are unit-tested.
import { html, nothing, repeat } from "../../shell/tpl.mjs";

/** At most this many pictures go with one message. */
export const PICTURES_MAX = 4;

export const PIC_WORDS = Object.freeze({
  picture: "Picture",
  pickTitle: "Add a picture (or paste or drop one in the box)",
  remove: (/** @type {string} */ name) => `Remove ${name}`,
  tooMany: `Up to ${PICTURES_MAX} pictures go with one message.`,
  notPicture: "Only pictures can be sent with a message.",
  saving: (/** @type {number} */ n) => (n === 1 ? "Sending the picture…" : `Sending ${n} pictures…`),
  shown: "Picture",
  aPicture: "a picture",
  tooLong: (/** @type {number} */ n) => `With its pictures this message would pass ${n.toLocaleString("en-US")} characters. Shorten it and try again.`,
  notWithRequest: "Pictures can't go with a queue request. Untick it to send them, or remove them.",
  notNow: "The pictures are saved, but the message can't be sent right now. Press Send again.",
  gone: "The picture isn't here any more. Add it again, then press Retry on this message.",
});
/** Room a saved picture's path takes in a message (its working folder and name), counted before anything is saved. */
export const PATH_ROOM = 200;

/** A picture path Core's image route made, on a line of its own (as withPictures sends it; a folder may hold spaces): the seat's
 *  <working folder>/.openrig/uploads/pasted-<UTC stamp>-<random>.<ext>, or the state folder's …/uploads/<seat>/pasted-…, its name last. */
const PATH_RE = /^[ \t]*((?:[A-Za-z]:)?[\\/][^\n]*?[\\/]uploads[\\/](?:[^\\/\n]+[\\/])?(pasted-\d{8}T\d{6}-[a-z0-9]{1,12}\.(?:png|jpg|gif|webp)))[ \t]*$/gm;

/** Full saved paths, used only when confirming which picture a record contains. @param {string} text */
export const picturePaths = (text) => [...String(text ?? "").replace(CODEX_ANY_RE, (tag) => `\n${tag.match(/path="([^"]*)"/)?.[1] ?? ""}\n`).matchAll(PATH_RE)].map((m) => m[1]);

/**
 * A message's own words and the pictures it carries (the paths Core's image route made, by name), so the thread draws each as the picture.
 * @param {string} text @returns {{ words: string, names: string[] }}
 */
export function picturesOf(text) {
  let t = String(text ?? "");
  const names = [];
  // Codex's copy of a message that was only a picture's path: <image name=[Image #1] path="…/uploads/…/pasted-….png"> (the picture) </image>,
  // then its own [Image #1]. The picture is the path's; the tag, its closing tag and its tokens are Codex's, never the person's words. Any
  // other such tag (a picture Core didn't save, so it isn't drawn) is said as a picture, never its tag and local path. Both kinds of tag go
  // first (a saved one's name kept), then the closing tags and tokens once, so one kind never hides the other.
  const codex = CODEX_ANY_RE.test(t);
  if (codex) {
    CODEX_ANY_RE.lastIndex = 0;
    for (const m of t.matchAll(CODEX_TAG_RE)) names.push(m[1]);
    t = t.replace(CODEX_TAG_RE, " ").replace(CODEX_ANY_RE, PIC_WORDS.aPicture).replace(/<\/image>/g, " ").replace(/\[Image #\d+\]/g, " ");
  }
  for (const m of t.matchAll(PATH_RE)) names.push(m[2]);
  if (!names.length) return { words: codex ? t.replace(/[ \t]+/g, " ").trim() : t, names };
  return { words: t.replace(PATH_RE, "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim(), names };
}
/** Codex's tag for any picture it took from a path. */
const CODEX_ANY_RE = /<image name=\[Image #\d+\] path="[^"]*">/g;
/** Codex's tag for a picture it took from a path: its name (pasted-…) from the path inside. */
const CODEX_TAG_RE = /<image name=\[Image #\d+\] path="[^"]*?[\\/]uploads[\\/](?:[^"\\/]+[\\/])?(pasted-\d{8}T\d{6}-[a-z0-9]{1,12}\.(?:png|jpg|gif|webp))">/g;

/** Claude Code records a message whose picture came as a path with its own token in the path's place ("[Image #2] the words"). */
const TOKEN_RE = /\[Image #\d+\]/g;
/** How many "[Image #N]" tokens a recorded message carries (Claude Code's pictures). @param {string} text */
export const imageTokens = (text) => (String(text ?? "").match(TOKEN_RE) ?? []).length;
/**
 * A message's words as any runtime records them: without the picture paths the composer sent, without Claude Code's "[Image #N]" tokens, and
 * with its spaces collapsed. A sent message and its recorded copy compare equal this way, whichever the runtime kept.
 * @param {string} text
 */
export const recordedWords = (text) => picturesOf(String(text ?? "")).words.replace(TOKEN_RE, " ").replace(/\s+/g, " ").trim();   // pictures first: Codex's tag holds a token

/** Remember a native occurrence only when its record contains the saved file identity carried by this send. Caption, token count,
 * a new id and proximity cannot distinguish this tab's send from a terminal/other-tab send. Token-only rows stay Picture unless that
 * same native id in this record already carried the exact file. Old inferred bindings are deliberately not trusted.
 * @param {any[]} messages @param {any[]} sends @param {string} scope @param {any[]} bindings
 * @returns {any[]} */
export function bindPictureRecords(messages, sends, scope, bindings) {
  let known = bindings.filter((b) => b.recordPath === true);
  const ownPaths = picturePaths;
  const offeredPaths = new Set(sends.filter((s) => s.scope === scope && (s.phase === "sent" || s.phase === "unconfirmed"))
    .map((s) => JSON.stringify(ownPaths(s.text))));
  for (const m of messages) {
    if (m.from !== "me" || typeof m.id !== "string" || !m.id) continue;
    const paths = ownPaths(m.text), names = picturesOf(m.text).names;
    if (!paths.length || paths.length !== names.length || !offeredPaths.has(JSON.stringify(paths))) continue;
    known = known.filter((b) => b.scope !== scope || b.id !== m.id);
    known.push({ scope, id: m.id, names, recordPath: true });
  }
  return known.slice(-30);
}

/** The message that goes: the person's words, then each picture's path on its own line. @param {string} words @param {string[]} paths */
export const withPictures = (words, paths) => [String(words ?? "").trim(), paths.join("\n")].filter(Boolean).join("\n\n");

/** A mixed image paste prevents the browser's default paste, so insert its plain words at the same selection and notify the draft.
 * @param {HTMLTextAreaElement} box @param {string} text */
export function insertPastedText(box, text) {
  if (!text) return;
  // The browser's editing command joins Undo/Redo and emits the input that saves the draft. A direct value edit does neither history step.
  box.focus();
  try { if (box.ownerDocument.execCommand?.("insertText", false, text)) return; } catch { /* older browser without this editing command */ }
  box.setRangeText(text, box.selectionStart, box.selectionEnd, "end");
  box.dispatchEvent(new Event("input", { bubbles: true }));
}

/** The pictures waiting above the box, each removable. @param {{ id: string, url: string, name: string }[]} pics @param {(id: string) => void} remove */
export const pendingTpl = (pics, remove) => (pics.length ? html`<div class="v2a-pics" data-pics>${repeat(pics, (p) => p.id, (p) => html`<span class="v2a-pic"><img src=${p.url} alt=${p.name}><button type="button" class="v2a-pic-x" aria-label=${PIC_WORDS.remove(p.name)} @click=${() => remove(p.id)}>×</button></span>`)}</div>` : nothing);

/** A message's pictures in the thread. @param {string[]} names @param {(name: string) => string} url */
export const shownTpl = (names, url) => (names.length ? html`<span class="v2a-shown" data-msg-pics>${names.map((n) => html`<a href=${url(n)} target="_blank" rel="noopener"><img src=${url(n)} alt=${PIC_WORDS.shown} loading="lazy"></a>`)}</span>` : nothing);

/** A picture for a network agent goes as one hub attachment, at most this big (the hub's FILE_MAX). */
export const NET_PICTURE_MAX = 2 * 1024 * 1024;
/** The message's words when a picture goes to a network agent with none of the person's own. */
export const PICTURE_ALONE = "A picture.";
/**
 * A picture that fits a network attachment: as it is when it's a kind the hub takes and small enough, else drawn again as a JPEG, smaller
 * each try, until it fits. null when it can't be made to fit (or read).
 * @param {Blob} file @returns {Promise<Blob | null>}
 */
export async function fitForNetwork(file) {
  if (/^image\/(png|jpeg|gif|webp)$/.test(file.type) && file.size <= NET_PICTURE_MAX) return file;
  let bmp; try { bmp = await createImageBitmap(file); } catch { return null; }
  for (const [side, q] of [[2400, 0.85], [1800, 0.8], [1400, 0.75], [1000, 0.7], [800, 0.6]]) {
    const k = Math.min(1, side / Math.max(bmp.width, bmp.height)), w = Math.max(1, Math.round(bmp.width * k)), h = Math.max(1, Math.round(bmp.height * k));
    const c = document.createElement("canvas"); c.width = w; c.height = h; c.getContext("2d")?.drawImage(bmp, 0, 0, w, h);
    const out = await new Promise((r) => c.toBlob(r, "image/jpeg", q));
    if (out && /** @type {Blob} */ (out).size <= NET_PICTURE_MAX) return /** @type {Blob} */ (out);
  }
  return null;
}

/** The picture types Core takes as they are; anything else (HEIC, a huge PNG) is redrawn as a JPEG first. */
export const SENDABLE = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
export const PICTURE_MAX = 9.5 * 1024 * 1024;   // under Core's 10 MB, with room for a redraw's rounding
export const needsRedraw = (/** @type {{ type: string, size: number }} */ f) => !SENDABLE.has(f.type) || f.size > PICTURE_MAX;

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
