// A team's web page opened in Studio (Files' page view, its "Open the page") runs in a sandbox: an opaque origin. Its own requests for
// style.css, app.js and images go without Studio's sign-in cookie (SameSite), so behind a sign-in they were refused and the page drew bare.
// The page's own document request does carry the cookie (Studio's page opens it), so the page's own files
// are put into that document: its stylesheets as <style>, its scripts inline, its images (and CSS url()s) as data: URIs.
//
// Only what the page names relatively, inside its own folder (and below), by the types a page loads, within the bounds below. Anything else
// (an outside address, a path out of the folder, a dot file, an unknown type, a file past a bound) is left as the page wrote it. What may go in,
// said plainly: a page whose own scripts run can read what's inlined, so only the page's own sibling files of those types, never one the page
// asked the browser to check (crossorigin, integrity), are put in.
//
// The page is read by a small single-pass scanner, not a regular expression over the whole text: comments and the bodies of raw-text
// elements (script, style, textarea, title, noscript, …) are never rewritten, attributes are walked with their quotes, and the scan never
// goes back over what it has passed.

/** Bounds: one file inlined, everything read for one page, what may be added to the page in all (each copy counted, as written), how many
 *  references are looked at, and the page itself. */
export const INLINE_FILE_MAX = 256 * 1024, INLINE_TOTAL_MAX = 2 * 1024 * 1024, INLINE_OUTPUT_MAX = 4 * 1024 * 1024, INLINE_REFS_MAX = 64, INLINE_PAGE_MAX = 1024 * 1024;

const TYPES = /** @type {Record<string, string>} */ (Object.freeze({
  css: "text/css", js: "text/javascript", mjs: "text/javascript",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif", svg: "image/svg+xml", ico: "image/x-icon",
  woff: "font/woff", woff2: "font/woff2", ttf: "font/ttf", otf: "font/otf",
}));
/** A file's type by its name, or null for a type a page doesn't load. @param {string} p */
export const inlineType = (p) => TYPES[String(p).split(".").pop()?.toLowerCase() ?? ""] ?? null;

/** A page's reference as a path inside its folder, or null: relative only (no scheme, no leading "/" or "//"), its query and fragment
 *  dropped, each segment decoded once, never empty, ".", "..", a dot file or folder, a backslash, NUL or a character reference left undecoded. `base` is the referring file's
 *  folder, relative to the page's folder ("" for the page itself, "css" for css/site.css). @param {string} ref @param {string} [base] */
export function inlineRef(ref, base = "") {
  const r = String(ref ?? "").trim();
  if (!r || /^[a-z][a-z0-9+.-]*:/i.test(r) || r.startsWith("/") || r.startsWith("#")) return null;
  const bare = r.split(/[?#]/, 1)[0];
  let segs; try { segs = bare.split("/").map((x) => decodeURIComponent(x)); } catch { return null; }
  const out = base ? base.split("/") : [];
  for (const s of segs) {
    if (!s || s === "." || s === ".." || s.startsWith(".") || /[\\\0/]/.test(s) || /&[a-z][a-z0-9]*;/i.test(s)) return null;
    out.push(s);
  }
  return out.length ? out.join("/") : null;
}

/** Break a closing tag an inlined body could contain, so it can't end its <script> or <style> early. @param {string} text @param {"script" | "style"} tag */
export const breakClose = (text, tag) => String(text).replace(new RegExp(`</(${tag})`, "gi"), "<\\/$1");
const escAttr = (/** @type {string} */ s) => String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
/** An attribute's value as the page means it: its character references decoded once (&amp; &quot; &apos; &lt; &gt; &#NN; &#xHH;).
 *  @param {string} v */
export function decodeAttr(v) {
  return String(v).replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|amp|quot|apos|lt|gt);/gi, (all, e) => {
    const k = e.toLowerCase();
    if (k === "amp") return "&"; if (k === "quot") return '"'; if (k === "apos") return "'"; if (k === "lt") return "<"; if (k === "gt") return ">";
    const n = k.startsWith("#x") ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
    return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : all;
  });
}

/** A srcset's candidates, read as the HTML spec reads them (a URL runs to whitespace, so a data: URL's comma stays in it, and "a.png 1x,b.png
 *  2x" is two), or null when one has no URL. @param {string} v @returns {{ url: string, desc: string }[] | null} */
export function srcsetCandidates(v) {
  const s = String(v), out = []; let i = 0;
  while (i < s.length) {
    while (i < s.length && /[\s,]/.test(s[i])) i++;
    if (i >= s.length) break;
    let j = i; while (j < s.length && !/\s/.test(s[j])) j++;
    let url = s.slice(i, j), desc = "";
    let e = url.length; while (e > 0 && url[e - 1] === ",") e--;
    if (e < url.length) url = url.slice(0, e);
    else { let k = j; while (k < s.length && s[k] !== ",") k++; desc = s.slice(j, k).trim(); j = k; }
    if (!url) return null;
    out.push({ url, desc }); i = j;
  }
  return out;
}

const RAW_TEXT = new Set(["script", "style", "textarea", "title", "noscript", "xmp", "iframe", "noembed", "noframes"]);
const WS = (/** @type {string | undefined} */ c) => c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f";
/** One attribute, walked in order with its quotes: its name (lower case), where its name starts, its value (decoded, null when it has none) and
 *  the value's place (quotes included), all as offsets in the page. `opaque` when its value has a character reference this file doesn't decode (&copy;): such a value is never rewritten, since writing it back would
 *  change it. @typedef {{ name: string, nameAt: number, value: string | null, from: number, to: number, opaque?: boolean }} Attr */
const KNOWN_REF = /&(?:amp|quot|apos|lt|gt|#x[0-9a-f]{1,6}|#[0-9]{1,7});/gi;
const opaqueRaw = (/** @type {string} */ raw) => /&[a-z#]/i.test(raw.replace(KNOWN_REF, ""));
/** A tag's attributes, from just after its name to its closing ">", walked with their quotes (a ">" inside a quoted value doesn't end it).
 *  `end` is just past the tag, or -1 when the page ends first. @param {string} s @param {number} j @returns {{ attrs: Attr[], end: number }} */
function walkAttrs(s, j) {
  const attrs = [];
  while (j < s.length) {
    while (j < s.length && (WS(s[j]) || (s[j] === "/" && s[j + 1] !== ">"))) j++;
    if (s[j] === ">") return { attrs, end: j + 1 };
    if (s[j] === "/" && s[j + 1] === ">") return { attrs, end: j + 2 };
    const nameAt = j; let k = j; while (k < s.length && !WS(s[k]) && s[k] !== "/" && s[k] !== ">" && (s[k] !== "=" || k === j)) k++;
    const an = s.slice(j, k).toLowerCase(); j = k;
    let w = j; while (w < s.length && WS(s[w])) w++;
    if (s[w] !== "=") { if (an) attrs.push({ name: an, nameAt, value: null, from: j, to: j }); continue; }
    j = w + 1; while (j < s.length && WS(s[j])) j++;
    const q = s[j];
    if (q === '"' || q === "'") { const c = s.indexOf(q, j + 1); if (c < 0) return { attrs, end: -1 }; attrs.push({ name: an, nameAt, value: decodeAttr(s.slice(j + 1, c)), from: j, to: c + 1, opaque: opaqueRaw(s.slice(j + 1, c)) }); j = c + 1; }
    else { let c = j; while (c < s.length && !WS(s[c]) && s[c] !== ">") c++; attrs.push({ name: an, nameAt, value: decodeAttr(s.slice(j, c)), from: j, to: c, opaque: opaqueRaw(s.slice(j, c)) }); j = c; }
  }
  return { attrs, end: -1 };
}
/** Where a script's body ends, read through the tokenizer's escape states as a browser reads it: after "<!--", a "<script" makes the next
 *  "</script" not the end, until "-->". -1 when it never ends. @param {string} s @param {number} from */
function scriptClose(s, from) {
  const re = /<!--|-->|<\/?script(?=[\s/>])/gi; re.lastIndex = from;
  let state = 0;   // 0: script data, 1: escaped, 2: double escaped
  for (let m; (m = re.exec(s)); ) {
    const t = m[0].toLowerCase();
    if (t === "<!--") { if (state === 0) { let k = re.lastIndex; while (s[k] === "-") k++; if (s[k] === ">") re.lastIndex = k + 1; else state = 1; } }
    else if (t === "-->") state = 0;
    else if (t === "<script") { if (state === 1) state = 2; }
    else if (state === 2) state = 1;
    else return m.index;
  }
  return -1;
}
const COMMENT_END = /--!?>/g;
/**
 * The page's start tags, each with its attributes and, for a raw-text element, its body: one pass that never goes back over what it has
 * passed. Comments, declarations and end tags (their attributes walked with their quotes too) pass through untouched. A tag left unclosed
 * at the end stops the scan.
 * @param {string} html @returns {{ at: number, end: number, name: string, attrs: Attr[], body?: { from: number, to: number }, close?: number }[]}
 */
export function scanTags(html) {
  const s = String(html), tags = []; let i = 0;
  while (i < s.length) {
    const lt = s.indexOf("<", i); if (lt < 0) break;
    if (s.startsWith("<!--", lt)) {
      const k = lt + 4;
      if (s[k] === ">") { i = k + 1; continue; }
      if (s[k] === "-" && s[k + 1] === ">") { i = k + 2; continue; }
      COMMENT_END.lastIndex = k; const m = COMMENT_END.exec(s); i = m ? m.index + m[0].length : s.length; continue;
    }
    if (s[lt + 1] === "/" && /[a-z]/i.test(s[lt + 2] ?? "")) {
      let j = lt + 2; while (j < s.length && !WS(s[j]) && s[j] !== "/" && s[j] !== ">") j++;
      const { end } = walkAttrs(s, j); if (end < 0) break; i = end; continue;
    }
    if (s[lt + 1] === "!" || s[lt + 1] === "?" || s[lt + 1] === "/") { const e = s.indexOf(">", lt + 1); i = e < 0 ? s.length : e + 1; continue; }
    if (!/[a-z]/i.test(s[lt + 1] ?? "")) { i = lt + 1; continue; }
    let j = lt + 1; while (j < s.length && !WS(s[j]) && s[j] !== "/" && s[j] !== ">") j++;
    const name = s.slice(lt + 1, j).toLowerCase();
    const { attrs, end } = walkAttrs(s, j);
    if (end < 0) break;
    const tag = { at: lt, end, name, attrs };
    if (RAW_TEXT.has(name)) {
      // Its body runs to its own end tag, however that tag is spaced (</script >) or whatever it carries: never scanned for tags itself.
      let close = -1;
      if (name === "script") close = scriptClose(s, end);
      else { const re = new RegExp(`</${name}(?=[\\s/>])`, "gi"); re.lastIndex = end; const m = re.exec(s); close = m ? m.index : -1; }
      const closeEnd = close < 0 ? -1 : walkAttrs(s, close + 2 + name.length).end;
      tags.push({ ...tag, body: { from: end, to: close < 0 ? s.length : close }, close: closeEnd < 0 ? s.length : closeEnd }); i = closeEnd < 0 ? s.length : closeEnd; continue;
    }
    tags.push(tag); i = end;
  }
  return tags;
}

/** The url(...)s in CSS, by a hand scan that passes over comments and strings and looks at each character a bounded number of times: each
 *  one's span (the whole url(...)) and its reference. @param {string} css @returns {{ from: number, to: number, ref: string }[]} */
export function cssUrlSpans(css) {
  const s = String(css), out = []; let i = 0;
  /** Just past a CSS string that opens at i (at its line's end when it's left open). @param {number} i */
  const skipString = (i) => { const q = s[i]; let j = i + 1; while (j < s.length && s[j] !== q && s[j] !== "\n") j += s[j] === "\\" ? 2 : 1; return Math.min(j + 1, s.length); };
  while (i < s.length) {
    const c = s[i];
    if (c === "/" && s[i + 1] === "*") { const e = s.indexOf("*/", i + 2); i = e < 0 ? s.length : e + 2; continue; }
    if (c === '"' || c === "'") { i = skipString(i); continue; }
    if ((c === "u" || c === "U") && s.slice(i, i + 4).toLowerCase() === "url(" && !/[\w-]/.test(s[i - 1] ?? "")) {
      let j = i + 4; while (j < s.length && WS(s[j])) j++;
      let ref = null, k = j;
      if (s[j] === '"' || s[j] === "'") { k = skipString(j); if (k - 1 > j && s[k - 1] === s[j]) ref = s.slice(j + 1, k - 1); }
      else { while (k < s.length && !WS(s[k]) && !")\"'(".includes(s[k])) k++; ref = s.slice(j, k); }
      if (ref !== null) { let e = k; while (e < s.length && WS(s[e])) e++; if (s[e] === ")") { out.push({ from: i, to: e + 1, ref }); i = e + 1; continue; } }
      i = Math.max(i + 4, k); continue;
    }
    i++;
  }
  return out;
}

const UTF8 = /^utf-?8$/i;
/** A stylesheet's or script's text as the browser would read it from a UTF-8 page, or null when that can't be preserved inline: a UTF-16
 *  byte-order mark, bytes that aren't UTF-8, or (`declared`) another encoding the file or its tag names (a CSS @charset, a script's
 *  charset). A UTF-8 byte-order mark is taken off, as the browser does: inline, it would be a character of the CSS or script.
 *  @param {Uint8Array} b @param {string} [declared] */
function assetText(b, declared = "") {
  if (b.length >= 2 && ((b[0] === 0xff && b[1] === 0xfe) || (b[0] === 0xfe && b[1] === 0xff))) return null;
  if (declared.trim() && !UTF8.test(declared.trim())) return null;
  let text; try { text = new TextDecoder("utf-8", { fatal: true }).decode(b); } catch { return null; }
  const charset = /^@charset "([^"]*)";/.exec(text)?.[1];
  return charset !== undefined && !UTF8.test(charset) ? null : text;
}

/**
 * The page with its own files inlined. `read(path, max)` gives a file's bytes by its path inside the page's folder (already checked by the
 * caller: inside the folder's real path), or null; it's asked at most INLINE_REFS_MAX times, and never once INLINE_TOTAL_MAX is spent. `max`
 * is what may still be read (the smaller of INLINE_FILE_MAX and what's left of INLINE_TOTAL_MAX), so a reader can refuse a file past it
 * before reading its body. Returns the page unchanged when nothing applies.
 * @param {string} html @param {(path: string, max: number) => Promise<Uint8Array | null>} read
 * @returns {Promise<{ html: string, inlined: number }>}
 */
export async function inlinePage(html, read) {
  const page = String(html ?? "");
  if (page.length > INLINE_PAGE_MAX) return { html: page, inlined: 0 };
  let total = 0, added = 0, asked = 0, inlined = 0;
  const cache = new Map();
  /** A file inside the page's folder, within the read bounds, or null. @param {string} p */
  const get = async (p) => {
    if (cache.has(p)) return cache.get(p);
    if (asked >= INLINE_REFS_MAX || !inlineType(p) || total >= INLINE_TOTAL_MAX) return null;
    asked++;
    let bytes = null; try { bytes = await read(p, Math.min(INLINE_FILE_MAX, INLINE_TOTAL_MAX - total)); } catch { bytes = null; }
    const ok = bytes && bytes.byteLength <= INLINE_FILE_MAX && total + bytes.byteLength <= INLINE_TOTAL_MAX ? bytes : null;
    if (ok) total += ok.byteLength;
    cache.set(p, ok);
    return ok;
  };
  /** Room for `n` more characters in the page, taken only when a replacement is kept: each replacement is charged once, by what it adds as
   *  written, so a file named a thousand times can't multiply the page. @param {number} n */
  const spend = (n) => { if (added + n > INLINE_OUTPUT_MAX) return false; added += Math.max(0, n); return true; };
  /** An image or font reference as a data: URI (made once per file), or null to leave it as written. An SVG reference with a fragment
   *  (icons.svg#mask, or icons%2Esvg#mask: its decoded type) names one part of the file, so it stays as written. Null too when it's longer than `room`, so nothing is built that
   *  can't be kept; charging is the caller's. @param {string} ref @param {string} base @param {number} room */
  const uris = new Map();
  const dataUri = async (ref, base, room) => {
    const r = String(ref);
    const p = inlineRef(r, base); const t = p && inlineType(p); if (!t || t === "text/css" || t === "text/javascript") return null;
    // An SVG named with a fragment keeps it: by the DECODED path's type, so icons%2Esvg#mask is an SVG too (CodeRabbit on #5536).
    if (r.includes("#") && t === "image/svg+xml") return null;
    let uri = uris.get(p);
    if (uri === undefined) {
      const b = await get(p); if (!b) return null;
      if (`data:${t};base64,`.length + Math.ceil(b.byteLength / 3) * 4 > room) return null;   // no room: never encoded
      uri = `data:${t};base64,${Buffer.from(b).toString("base64")}`; uris.set(p, uri);
    }
    return uri.length <= room ? uri : null;
  };
  /** CSS with its url(...)s inlined, resolved against the stylesheet's own folder; a relative one left as written is rebased onto that folder
   *  (its segments encoded again, so themes%23dark stays a folder), so it still names the same file once the CSS sits in the page. Built
   *  only while what it adds fits `room`: null past that. @param {string} css @param {string} base @param {number} room
   *  @returns {Promise<{ text: string, n: number } | null>} */
  const cssUrls = async (css, base, room) => {
    // Moved out of its folder, a stylesheet keeps its targets only where each one is a url(...) this file can rebase. An @import or an
    // image-set names files by plain strings too, and a CSS escape in a name (\75rl(, @\69mport) or a reference (im\67.png) hides what it
    // names: such a stylesheet stays a link, so nothing it names moves (CodeRabbit on #5536).
    if (base) {
      const plain = css.replace(/\\(?:([0-9a-f]{1,6})\s?|([^\n]))/gi, (_, h, c) => (h ? String.fromCodePoint(Math.min(parseInt(h, 16), 0x10ffff) || 0xfffd) : c));
      const urls = (/** @type {string} */ x) => (x.match(/url\(/gi) ?? []).length;
      if (/@import|image-set\(/i.test(plain) || urls(plain) !== urls(css) || cssUrlSpans(css).some((u) => u.ref.includes("\\"))) return null;
    }
    const parts = []; let at = 0, grew = 0, n = 0;
    const encBase = base.split("/").map((x) => encodeURIComponent(x)).join("/");
    for (const u of cssUrlSpans(css)) {
      parts.push(css.slice(at, u.from)); at = u.to;
      const ref = u.ref, was = u.to - u.from;
      const d = await dataUri(ref, base, room - grew);
      // A CSS escape (\68ttps:) could hide a scheme: a reference with a backslash is never rebased (it stays as written).
      const relative = !!ref && !ref.includes("\\") && !/^[a-z][a-z0-9+.-]*:/i.test(ref) && !ref.startsWith("/") && !ref.startsWith("#");
      const next = d ? `url("${d}")` : relative && base ? `url("${encBase}/${ref.replace(/"/g, "%22")}")` : css.slice(u.from, u.to);
      grew += next.length - was; if (grew > room) return null;
      if (d) n++;
      parts.push(next);
    }
    parts.push(css.slice(at)); return { text: parts.join(""), n };
  };
  const folderOf = (/** @type {string} */ p) => p.split("/").slice(0, -1).join("/");
  const attrOf = (/** @type {Attr[]} */ attrs, /** @type {string} */ name) => attrs.find((a) => a.name === name) ?? null;
  /** A start tag with some attributes' values replaced, each at its own place, and some attributes removed whole.
   *  @param {string} tag @param {number} at @param {Attr[]} attrs @param {Map<string, string>} set @param {Set<string>} [drop] */
  const rewrite = (tag, at, attrs, set, drop = new Set()) => {
    let out = "", pos = 0; const seen = new Set();
    for (const a of attrs) {
      // A dropped attribute goes with every copy (a script's second src would load instead of its inline body); a rewrite is only of the
      // first copy, the browser's, and a duplicate stays as written.
      if (drop.has(a.name)) { let start = a.nameAt - at; while (start > 0 && /\s/.test(tag[start - 1])) start--; out += tag.slice(pos, start); pos = Math.max(a.to, a.nameAt + a.name.length) - at; continue; }
      if (seen.has(a.name)) continue; seen.add(a.name);
      if (set.has(a.name) && a.value !== null) { out += tag.slice(pos, a.from - at) + `"${escAttr(set.get(a.name) ?? "")}"`; pos = a.to - at; }
    }
    return out + tag.slice(pos);
  };

  const tags = scanTags(page);
  // A page with a <base href> resolves its references against that address, not its folder: it's left as it is.
  if (tags.some((t) => t.name === "base" && attrOf(t.attrs, "href"))) return { html: page, inlined: 0 };
  // So is a page with its own Content Security Policy: inlining would hand the policy code and styles to judge as inline that it judged as
  // files (a script it would block by its address could run as inline code it allows), and data: images it may not allow (CodeRabbit on #5536).
  // A meta whose http-equiv has a reference this file doesn't decode (&#99 with no semicolon) may be a policy too, so it counts as one.
  const policyMeta = (/** @type {Attr | null} */ h) => !!h && (h.opaque || (h.value ?? "").trim().toLowerCase() === "content-security-policy");
  if (tags.some((t) => t.name === "meta" && policyMeta(attrOf(t.attrs, "http-equiv")))) return { html: page, inlined: 0 };
  const linked = new Map();   // a stylesheet's path: its expanded CSS and how many files it inlined, or null (unreadable, or no room)
  const parts = []; let at = 0, size = 0;
  for (const t of tags) {
    const end = t.close ?? t.end, tagText = page.slice(t.at, t.end);
    let out = null, n = 0;
    if (t.name === "link") {
      const rel = (attrOf(t.attrs, "rel")?.value ?? "").toLowerCase().split(/\s+/);
      // A stylesheet stays a link when inlining would change what it does: alternate, disabled or titled (a theme that isn't selected, or a
      // named set), integrity-pinned or crossorigin (the check the page asks the browser to make), not text/css, or with an id or an event
      // handler (a script that finds it, or waits for its load).
      const type = (attrOf(t.attrs, "type")?.value ?? "").trim().toLowerCase();
      // A nonce with a character reference this file doesn't decode (&plus;) can't be copied with its meaning, so that link stays too.
      const keep = t.attrs.some((a) => a.name.startsWith("on") || ["id", "title", "disabled", "integrity", "crossorigin"].includes(a.name) || (a.name === "nonce" && a.opaque)) || (type !== "" && type !== "text/css");
      if (rel.includes("stylesheet") && !rel.includes("alternate") && !keep) {
        const p = inlineRef(attrOf(t.attrs, "href")?.value ?? "");
        if (p && inlineType(p) === "text/css") {
          // Each stylesheet is expanded once; every link to it is still charged for what it adds.
          if (!linked.has(p)) {
            // Read as the browser reads it, or left a link when its own encoding can't be kept (assetText; CodeRabbit on #5536).
            const b = await get(p); const raw = b ? assetText(b) : null;
            const x = raw !== null && raw.length <= INLINE_OUTPUT_MAX - added ? await cssUrls(raw, folderOf(p), INLINE_OUTPUT_MAX - added - raw.length) : null;
            linked.set(p, x ? { css: breakClose(x.text, "style"), n: x.n + 1 } : null);
          }
          const x = linked.get(p), media = attrOf(t.attrs, "media")?.value;
          // The link's nonce goes with it: a page whose CSP allows styles by nonce allows this one as it allowed the link.
          const nonce = attrOf(t.attrs, "nonce")?.value;
          if (x) { out = `<style${media ? ` media="${escAttr(media)}"` : ""}${nonce ? ` nonce="${escAttr(nonce)}"` : ""}>${x.css}</style>`; n = x.n; }
        }
      }
    } else if (t.name === "script" && attrOf(t.attrs, "src") && t.body && !page.slice(t.body.from, t.body.to).trim()) {
      // Only a classic script that runs where it stands: a deferred, async or module script runs at another time once inlined, an
      // integrity-pinned or crossorigin one would skip its check, and an event handler (onload) would never fire, so each stays external.
      // So does one whose text has "<!--", "<script" or "</script": inline, that text changes where the browser ends the script, and escaping
      // it would change a raw template's value (String.raw`</script>`). An import map or speculation rules given by src stay external too:
      // the browser ignores them there, and inline they would take effect.
      const type = (attrOf(t.attrs, "type")?.value ?? "").trim().toLowerCase();
      if (!t.attrs.some((a) => a.name.startsWith("on") || ["defer", "async", "integrity", "crossorigin"].includes(a.name)) && !["module", "importmap", "speculationrules"].includes(type)) {
        const p = inlineRef(attrOf(t.attrs, "src")?.value ?? ""); const b = p && inlineType(p) === "text/javascript" ? await get(p) : null;
        const js = b ? assetText(b, attrOf(t.attrs, "charset")?.value ?? "") : null;
        if (b && js !== null && !/<!--|<\/?script/i.test(js) && js.length <= INLINE_OUTPUT_MAX - added) { out = `${rewrite(tagText, t.at, t.attrs, new Map(), new Set(["src"]))}${js}</script>`; n = 1; }
      }
    } else if (t.name === "style" && t.body) {
      const css = page.slice(t.body.from, t.body.to);
      if (/url\(/i.test(css)) { const x = await cssUrls(css, "", INLINE_OUTPUT_MAX - added); if (x && x.text !== css) { out = `${tagText}${breakClose(x.text, "style")}${page.slice(t.body.to, end)}`; n = x.n; } }
    }
    // Any other element's start tag: an img's src and srcset, and its style attribute (img and raw-text elements included; a raw-text
    // element's body stays as it is). Not a script or style element whose own body was just inlined or rewritten: neither is ever drawn, so
    // a url() in its own style attribute draws nothing, and inlining it would only make the page bigger. An attribute with a character
    // reference this file doesn't decode is never rewritten.
    if (out === null) {
      const set = new Map(), room = () => INLINE_OUTPUT_MAX - added;
      // An img with crossorigin asked the browser to check it, as a link or script does: its src and srcset stay as written.
      if (t.name === "img" && !attrOf(t.attrs, "crossorigin")) {
        const src = attrOf(t.attrs, "src"), srcset = attrOf(t.attrs, "srcset");
        if (src?.value) { const d = await dataUri(src.value, "", room()); if (d) { set.set("src", d); n++; } }
        if (srcset?.value && !srcset.opaque) {
          const cands = srcsetCandidates(srcset.value);
          if (cands) {
            let k = 0, grew = 0; const next = [];
            for (const c of cands) { const d = await dataUri(c.url, "", room() - grew - (set.get("src")?.length ?? 0)); if (d) { k++; grew += d.length; } next.push([d ?? c.url, c.desc].filter(Boolean).join(" ")); }
            if (k) { set.set("srcset", next.join(", ")); n += k; }
          }
        }
      }
      const style = attrOf(t.attrs, "style");
      if (style?.value && !style.opaque && /url\(/i.test(style.value)) { const x = await cssUrls(style.value, "", room()); if (x && x.text !== style.value) { set.set("style", x.text); n += x.n; } }
      if (set.size) out = rewrite(tagText, t.at, t.attrs, set) + page.slice(t.end, end);
    }
    // Kept only when what it adds fits: charged once, as written.
    if (out !== null && n > 0 && spend(out.length - (end - t.at))) { parts.push(page.slice(at, t.at), out); size += t.at - at + out.length; at = end; inlined += n; }
  }
  parts.push(page.slice(at)); size += page.length - at;
  // What's added was charged as it was kept; the page as built is checked once more before it's joined.
  if (size > page.length + INLINE_OUTPUT_MAX) return { html: page, inlined: 0 };
  const built = inlined ? parts.join("") : page;
  // The data files the page's own scripts fetch (its fetch("stops.json")), answered from the page itself (fetchShim), within what's left.
  const shim = await fetchShim(built, read, { left: INLINE_TOTAL_MAX - total, room: INLINE_OUTPUT_MAX - added });
  return shim ? { html: shim.html, inlined: inlined + shim.n } : { html: built, inlined };
}

// A sandboxed page's fetch of its own data file (fetch("stops.json")) goes from an opaque origin: without Studio's sign-in, and refused as
// cross-origin, so a page that reads its own data said it couldn't. Opening the sandbox (Access-Control-Allow-Origin: null) would let any
// sandboxed page anywhere read this machine's files. Instead the data files the page's own script code names in quotes (relative, in its
// folder or below, of the types below, within the bounds) are put into the page itself, and a small script at its top answers the page's
// fetch of exactly those files from them. Anything else it fetches goes as it would have. Only fetch(), not XMLHttpRequest.
// What that gives the page, said plainly: its own scripts can read those data files, and, since it can reach the network, send them on,
// as they already can with its inlined stylesheets, scripts and images. A name in a link or in the page's text isn't read.
const DATA_TYPES = /** @type {Record<string, string>} */ (Object.freeze({
  json: "application/json", geojson: "application/geo+json", txt: "text/plain", csv: "text/csv", tsv: "text/tab-separated-values", md: "text/markdown", xml: "application/xml",
}));
/** At most this many data files are answered for one page (only files actually read count), from at most INLINE_REFS_MAX names. */
export const SHIM_FILES_MAX = 16;
const DATA_REF = /["'`]((?:\.\/)?[A-Za-z0-9_][A-Za-z0-9_\-./%]{0,150}\.(?:json|geojson|txt|csv|tsv|md|xml))(?:\?[^"'`]{0,80})?["'`]/g;
/**
 * The page with a fetch answer for the data files its script code names, or null when it names none that can be read within the bounds.
 * @param {string} html @param {(path: string, max: number) => Promise<Uint8Array | null>} read @param {{ left: number, room: number }} bounds
 * @returns {Promise<{ html: string, n: number } | null>}
 */
export async function fetchShim(html, read, bounds) {
  const page = String(html), tags = scanTags(page);
  // Only script code that runs: the bodies of the page's classic and module <script> elements (an inlined script's code is one of them by
  // now), never a data block (type="application/json", "application/ld+json") or a template.
  // Its type read from the scanner's own attributes (as the inlining above reads it), never a second parser: no type, "module", or a
  // text/ or application/ JavaScript or ECMAScript type.
  const attr = (/** @type {any} */ t, /** @type {string} */ name) => String(t.attrs?.find((/** @type {any} */ x) => x.name === name)?.value ?? "");
  const runs = (/** @type {any} */ t) => /^(?:|module|(?:text|application)\/(?:javascript|ecmascript))$/.test(attr(t, "type").trim().toLowerCase());
  const code = tags.filter((t) => t.name === "script" && t.body && runs(t)).map((t) => page.slice(t.body.from, t.body.to)).join("\n");
  // Each file by its path (read once), with the names the page wrote for it: the answer is keyed by those, as the page will ask for them.
  const want = /** @type {Map<string, Set<string>>} */ (new Map());
  for (const m of code.matchAll(DATA_REF)) {
    const p = inlineRef(m[1].replace(/^\.\//, "")); if (!p) continue;
    if (!want.has(p)) { if (want.size >= INLINE_REFS_MAX) break; want.set(p, new Set()); }
    want.get(p)?.add(m[1]);
  }
  if (!want.size) return null;
  const files = /** @type {Record<string, [string, string]>} */ ({}); let left = bounds.left, n = 0;
  for (const [p, names] of want) {
    if (left <= 0 || n >= SHIM_FILES_MAX) break;
    let b = null; try { b = await read(p, Math.min(INLINE_FILE_MAX, left)); } catch { b = null; }
    if (!b || b.byteLength > INLINE_FILE_MAX || b.byteLength > left) continue;
    left -= b.byteLength; const answer = /** @type {[string, string]} */ ([DATA_TYPES[p.split(".").pop()?.toLowerCase() ?? ""] ?? "application/octet-stream", Buffer.from(b).toString("base64")]);
    for (const name of names) files[name] = answer;
    n++;
  }
  if (!n) return null;
  // The script reads only its own map; a name is matched against the page's own address, so "stops.json", "./stops.json?x=1" and
  // new URL("stops.json", location) all answer. A request for anything else goes as it would, before its options are read; one that isn't
  // a GET (by its init, else by the Request's own method), or a GET given a body, goes there too (fetch itself refuses a GET with a body);
  // one whose signal is already aborted rejects, as fetch does. The answer carries the request's URL, and an integrity value is checked
  // against the embedded bytes (the strongest of sha256/384/512 named), rejecting on a mismatch as fetch does.
  const script = `<script>(()=>{const F=${JSON.stringify(files).replace(/</g, "\\u003c")};const at={};for(const k in F){try{at[new URL(k,document.baseURI).href]=F[k]}catch{}}`
    + `const R=typeof Request==="function"?Request:null;const full=(i)=>{try{return new URL(R&&i instanceof R?i.url:String(i),document.baseURI).href}catch{return ""}};`
    + `const of=(i)=>{try{const u=new URL(full(i));u.search="";u.hash="";return at[u.href]}catch{return undefined}};`
    + `const go=window.fetch&&window.fetch.bind(window);window.fetch=(i,o)=>{const f=of(i);if(!f)return go(i,o);const q=R&&i instanceof R,m=String((o&&o.method)||(q?i.method:"GET")).toUpperCase();if(m!=="GET"||(o&&o.body!=null))return go(i,o);`
    + `const g=(o&&o.signal)||(q?i.signal:null);if(g&&g.aborted)return Promise.reject(g.reason!==undefined?g.reason:new DOMException("The operation was aborted.","AbortError"));`
    + `const s=atob(f[1]),b=new Uint8Array(s.length);for(let j=0;j<s.length;j++)b[j]=s.charCodeAt(j);`
    + `const done=()=>{const r=new Response(b,{status:200,headers:{"content-type":f[0]}});try{Object.defineProperty(r,"url",{value:full(i)})}catch{}return r};`
    + `const it=String((o&&o.integrity)||(q?i.integrity:"")||"").trim(),A=["sha256","sha384","sha512"];`
    + `const w=it.split(/\\s+/).map((x)=>/^(sha256|sha384|sha512)-([A-Za-z0-9+/]+={0,2})/.exec(x)).filter(Boolean);if(!w.length)return Promise.resolve(done());`
    + `const top=Math.max(...w.map((x)=>A.indexOf(x[1]))),use=w.filter((x)=>A.indexOf(x[1])===top),alg="SHA-"+A[top].slice(3);`
    + `return crypto.subtle.digest(alg,b).then((d)=>{let t="";for(const c of new Uint8Array(d))t+=String.fromCharCode(c);const h=btoa(t);`
    + `if(use.some((x)=>x[2]===h))return done();throw new TypeError("Failed to fetch: the integrity value doesn't match")})}})();</script>`;
  // At the top of <head> (else right after <html>, else at the start), found by the same scanner, so a <head> in a comment isn't it; after
  // the page's own charset declaration when it has one (<meta charset>, or the http-equiv form), so the charset stays where the browser
  // looks for it (its first 1024 bytes).
  const head = tags.find((t) => t.name === "head"), root = tags.find((t) => t.name === "html");
  const charset = tags.find((t) => t.name === "meta" && (t.attrs?.some((/** @type {any} */ x) => x.name === "charset")
    || (/^content-type$/i.test(attr(t, "http-equiv").trim()) && /charset\s*=/i.test(attr(t, "content")))));
  const at = charset ? charset.end : head ? head.end : root ? root.end : (/^\s*<!doctype[^>]*>/i.exec(page)?.[0].length ?? 0);
  // Never after the page's first script, which may fetch as it runs. Moved ahead of a charset declaration that comes after that script, a
  // copy of the declaration goes first (the answer's script is ASCII), so the browser still finds it within its first 1024 bytes.
  const first = tags.find((t) => t.name === "script"), early = !!first && first.at < at, pos = early ? /** @type {any} */ (first).at : at;
  const copy = early && charset && charset.at >= /** @type {any} */ (first).at ? page.slice(charset.at, charset.end) : "";
  if (script.length + copy.length > bounds.room) return null;
  return { html: page.slice(0, pos) + copy + script + page.slice(pos), n };
}
