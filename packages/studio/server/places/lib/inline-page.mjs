// A team's web page opened in Studio (Files' page view, its "Open the page") runs in a sandbox: an opaque origin. Its own requests for
// style.css, app.js and images go without Studio's sign-in cookie (SameSite), so behind a sign-in they were refused and the page drew bare
// (a Hosted first run's preview). The page's own document request does carry the cookie (Studio's page opens it), so the page's own files
// are put into that document: its stylesheets as <style>, its scripts inline, its images (and CSS url()s) as data: URIs.
//
// Only what the page names relatively, inside its own folder (and below), by the types a page loads, within the bounds below. Anything else
// (an outside address, a path out of the folder, a dot file, an unknown type, a file past a bound) is left as the page wrote it. Nothing is
// granted that the page didn't already have: its scripts could read these same files. Fonts a stylesheet names are inlined like images;
// fetch(), dynamic import() and module imports are not (said in Files' words as a limit, not here).

/** Bounds: one file inlined, everything inlined into one page, and how many references are looked at. */
export const INLINE_FILE_MAX = 256 * 1024, INLINE_TOTAL_MAX = 2 * 1024 * 1024, INLINE_REFS_MAX = 64, INLINE_PAGE_MAX = 1024 * 1024;

const TYPES = /** @type {Record<string, string>} */ (Object.freeze({
  css: "text/css", js: "text/javascript", mjs: "text/javascript",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif", svg: "image/svg+xml", ico: "image/x-icon",
  woff: "font/woff", woff2: "font/woff2", ttf: "font/ttf", otf: "font/otf",
}));
/** A file's type by its name, or null for a type a page doesn't load. @param {string} p */
export const inlineType = (p) => TYPES[String(p).split(".").pop()?.toLowerCase() ?? ""] ?? null;

/** A page's reference as a path inside its folder, or null: relative only (no scheme, no leading "/" or "//"), its query and fragment
 *  dropped, each segment decoded once, never empty, ".", "..", a dot file or folder, a backslash or NUL. `base` is the referring file's
 *  folder, relative to the page's folder ("" for the page itself, "css" for css/site.css). @param {string} ref @param {string} [base] */
export function inlineRef(ref, base = "") {
  const r = String(ref ?? "").trim();
  if (!r || /^[a-z][a-z0-9+.-]*:/i.test(r) || r.startsWith("/") || r.startsWith("#")) return null;
  const bare = r.split(/[?#]/, 1)[0];
  let segs; try { segs = bare.split("/").map((x) => decodeURIComponent(x)); } catch { return null; }
  const out = base ? base.split("/") : [];
  for (const s of segs) {
    if (!s || s === "." || s === ".." || s.startsWith(".") || /[\\\0/]/.test(s)) return null;
    out.push(s);
  }
  return out.length ? out.join("/") : null;
}

/** Break a closing tag an inlined body could contain, so it can't end its <script> or <style> early. @param {string} text @param {"script" | "style"} tag */
export const breakClose = (text, tag) => String(text).replace(new RegExp(`</(${tag})`, "gi"), "<\\/$1");
const attr = (tag, name) => { const m = new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag); return m ? (m[2] ?? m[3] ?? m[4] ?? "") : null; };
const dropAttr = (tag, name) => tag.replace(new RegExp(`\\s${name}\\s*=\\s*("[^"]*"|'[^']*'|[^\\s>]+)`, "i"), "");
/** The first attribute named `name` in a tag, walked in order (a quoted value can hold "style=" text): its value's place in the tag, quotes
 *  included, or null. @param {string} tag @param {string} name */
export function attrSpan(tag, name) {
  const re = /\s([^\s=>/"']+)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s>]+))?/g; re.lastIndex = tag.search(/[\s>]/);
  for (let m; (m = re.exec(tag));) { if (m[1].toLowerCase() === name && m[2] !== undefined) { const from = m.index + m[0].length - m[2].length; return { from, to: from + m[2].length, value: m[2] }; } }
  return null;
}
const escAttr = (s) => String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;");

/**
 * The page with its own files inlined. `read(path)` gives a file's bytes by its path inside the page's folder (already checked by the caller:
 * inside the folder's real path), or null; it's asked at most INLINE_REFS_MAX times. Returns the page unchanged when nothing applies.
 * @param {string} html @param {(path: string) => Promise<Uint8Array | null>} read
 * @returns {Promise<{ html: string, inlined: number }>}
 */
export async function inlinePage(html, read) {
  const page = String(html ?? "");
  if (page.length > INLINE_PAGE_MAX) return { html: page, inlined: 0 };
  let total = 0, asked = 0, inlined = 0;
  const cache = new Map();
  /** A file inside the page's folder, within the bounds, or null. @param {string} p */
  const get = async (p) => {
    if (cache.has(p)) return cache.get(p);
    if (asked >= INLINE_REFS_MAX || !inlineType(p)) return null;
    asked++;
    let bytes = null; try { bytes = await read(p); } catch { bytes = null; }
    const ok = bytes && bytes.byteLength <= INLINE_FILE_MAX && total + bytes.byteLength <= INLINE_TOTAL_MAX ? bytes : null;
    if (ok) total += ok.byteLength;
    cache.set(p, ok);
    return ok;
  };
  const dataUri = async (ref, base) => { const p = inlineRef(ref, base); const t = p && inlineType(p); if (!t || t === "text/css" || t === "text/javascript") return null;
    const b = await get(p); if (!b) return null; inlined++; return `data:${t};base64,${Buffer.from(b).toString("base64")}`; };
  /** CSS with its url(...)s inlined, resolved against the stylesheet's own folder. @param {string} css @param {string} base */
  const cssUrls = async (css, base) => {
    const parts = []; let at = 0;
    for (const m of css.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"\s]*))\s*\)/gi)) {
      parts.push(css.slice(at, m.index)); at = m.index + m[0].length;
      const d = await dataUri(m[1] ?? m[2] ?? m[3] ?? "", base);
      parts.push(d ? `url("${d}")` : m[0]);
    }
    parts.push(css.slice(at)); return parts.join("");
  };
  const folderOf = (p) => p.split("/").slice(0, -1).join("/");
  // Each tag the page names a file with, in document order. Inside <script> and <style> bodies nothing is rewritten but CSS url()s in <style>.
  const parts = []; let at = 0;
  const TAGS = /<link\b[^>]*>|<script\b[^>]*>\s*<\/script\s*>|<img\b[^>]*>|<style\b[^>]*>[\s\S]*?<\/style\s*>|<[a-z][^>]*\sstyle\s*=\s*("[^"]*"|'[^']*')[^>]*>/gi;
  for (const m of page.matchAll(TAGS)) {
    parts.push(page.slice(at, m.index)); at = m.index + m[0].length;
    const tag = m[0]; let out = tag;
    if (/^<link\b/i.test(tag) && /(^|\s)stylesheet(\s|$)/i.test(attr(tag, "rel") ?? "")) {
      const p = inlineRef(attr(tag, "href") ?? ""); const b = p && inlineType(p) === "text/css" ? await get(p) : null;
      if (b) { inlined++; const media = attr(tag, "media"); out = `<style${media ? ` media="${escAttr(media)}"` : ""}>${breakClose(await cssUrls(Buffer.from(b).toString("utf8"), folderOf(p)), "style")}</style>`; }
    } else if (/^<script\b/i.test(tag) && attr(tag, "src") !== null) {
      const p = inlineRef(attr(tag, "src") ?? ""); const b = p && inlineType(p) === "text/javascript" ? await get(p) : null;
      if (b) { inlined++; const open = dropAttr(tag.slice(0, tag.indexOf(">") + 1), "src"); out = `${open}${breakClose(Buffer.from(b).toString("utf8"), "script")}</script>`; }
    } else if (/^<img\b/i.test(tag)) {
      const src = attr(tag, "src"), srcset = attr(tag, "srcset");
      if (src !== null) { const d = await dataUri(src, ""); if (d) out = out.replace(/\ssrc\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/i, ` src="${d}"`); }
      if (srcset !== null) {
        const items = await Promise.all(srcset.split(",").map(async (x) => { const [u, ...w] = x.trim().split(/\s+/); const d = u ? await dataUri(u, "") : null; return [d ?? u, ...w].join(" "); }));
        out = out.replace(/\ssrcset\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/i, ` srcset="${escAttr(items.join(", "))}"`);
      }
    } else if (/^<style\b/i.test(tag)) {
      const open = tag.slice(0, tag.indexOf(">") + 1), body = tag.slice(open.length, tag.search(/<\/style\s*>$/i));
      out = `${open}${await cssUrls(body, "")}</style>`;
    } else {
      // The tag's own style attribute, found by walking its attributes in order: never "style=" text inside another attribute's value
      // (title="tip style='x'"), before or after the real one.
      const sp = attrSpan(tag, "style"), inner = sp && /^["']/.test(sp.value) ? sp.value.slice(1, -1) : null;
      if (sp && inner !== null && /url\(/i.test(inner)) {
        const css = escAttr(await cssUrls(inner.replace(/&quot;/g, '"'), ""));
        out = `${tag.slice(0, sp.from)}"${css}"${tag.slice(sp.to)}`;
      }
    }
    parts.push(out);
  }
  parts.push(page.slice(at));
  return { html: inlined ? parts.join("") : page, inlined };
}
