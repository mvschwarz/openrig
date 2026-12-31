// @ts-check
// An item's files (a network's requests carry them): each with its name, kind, size, which side brought it and
// who, and a download through Studio's own server, never a public link. Nothing when the item has none: a server must give the item `files` and serve their download route (a machine's own items have none yet).
import { html, nothing } from "../../shell/tpl.mjs";
import { namedWords } from "./view.mjs";

const KINDS = Object.freeze({ "image/png": "PNG picture", "image/jpeg": "JPEG picture", "image/gif": "GIF picture", "image/webp": "WebP picture",
  "audio/wav": "WAV sound", "audio/x-wav": "WAV sound", "audio/mpeg": "MP3 sound", "audio/mp4": "M4A sound", "audio/x-m4a": "M4A sound",
  "application/pdf": "PDF", "text/csv": "CSV", "text/tab-separated-values": "TSV", "text/plain": "Text", "text/markdown": "Markdown", "application/json": "JSON" });
/** A file's kind in words. */
export const fileKindWords = (/** @type {string} */ t) => KINDS[t] ?? "File";
/** A size in words: bytes, KB or MB (1,024 each), one decimal under 10. An unknown or bad size is "", never "0 bytes". */
export function sizeWords(/** @type {unknown} */ n) {
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return "";
  const b = Math.round(n);
  if (b < 1024) return `${b} byte${b === 1 ? "" : "s"}`;
  const [v, u] = b < 1024 * 1024 ? [b / 1024, "KB"] : [b / (1024 * 1024), "MB"];
  return `${v < 10 ? v.toFixed(1).replace(/\.0$/, "") : Math.round(v)} ${u}`;
}
/** Only this server's own download route: a file's link is never taken from elsewhere. */
const OWN_HREF = /^\/api\/places\/work\/item\/[A-Za-z0-9][A-Za-z0-9._%:-]{0,199}\/files\/att-[0-9a-f]{16}$/;
/**
 * The Files part of an item's page, or nothing.
 * @param {Array<{ id: string, name: string, mimeType: string, size: number, side: string, from?: any, href: string }> | undefined} files
 * @param {any} [named] the page's one set of names (namesFor)
 */
export function filesTpl(files, named = null) {
  const list = (Array.isArray(files) ? files : []).filter((f) => f && typeof f.href === "string" && OWN_HREF.test(f.href));
  if (!list.length) return nothing;
  const who = (f) => (f.from ? namedWords(f.from, named) : "");
  return html`<section class="wk-isec files" data-item-files><h2>Files</h2><ul class="wk-files">${list.map((f) => html`<li>
    <a class="lnk" href=${f.href} download=${String(f.name ?? "file")}>${String(f.name ?? "file")}</a>
    <span class="sub">${[fileKindWords(f.mimeType), sizeWords(f.size), `came with the ${f.side === "request" ? "request" : "answer"}${who(f) ? `, from ${who(f)}` : ""}`].filter(Boolean).join(" · ")}</span></li>`)}</ul></section>`;
}
