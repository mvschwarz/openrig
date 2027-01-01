// Marked supplies the grammar; every URL and HTML token is handled here. Only resolved local image references load inline; raw HTML stays text.
import { withBack } from "./back.mjs";
import "./vendor/marked/marked.min.js";
import { esc, qs } from "./html.mjs";
const M = globalThis.marked;
/** A path to one of Studio's own pages (the Press's link shapes: server/places/lib/press.mjs). */
// The same places as a Press page's frame (server/places/lib/press-read.mjs, the registry's places), so a post and a page link the same.
export const STUDIO_PATH = /^\/(?:home|needs|work|agents|people|files|apps|accounts|settings)(?=[/?#]|$)[^\s\\]*$/;
// studioFallback (an agent's text: Needs you's card body, Work's How it ended) links only addresses a place really opens: a Work item or
// decision, a code result's change (/work/change/<repo>@<base>..<revision>), a Needs you ref, an app, an agent, a Press piece. Any other path that isn't a file reads "(not available)", never a dead Studio
// page (e.g. /home/ubuntu/app/report.md used to link Home's "nothing at this address").
export const FALLBACK_PATH = /^\/(?:work\/(?:item|decision)\/[A-Za-z0-9][\w.:-]{0,160}|work\/change\/[A-Za-z0-9][\w.\/-]{0,200}@(?:[0-9a-f]{7,64}\.\.)?[0-9a-f]{7,64}|needs(?:\/[A-Za-z0-9][\w-]{0,160})?(?:\?ref=[\w#-]{1,40})?|apps\/[A-Za-z0-9][\w-]{0,80}|agents\/[^\s/?#]{1,200}|home\/\d{4}-\d{2}-\d{2}(?:\/(?:front-page|journals\/[\w-]{1,80}|posts\/[\w.-]{1,120}))?)(?:[?#][^\s\\]*)?$/;
/** One app in Apps (/apps/<id>): a Studio link wherever a lead's Markdown is drawn (Conversation, Needs you, Work), since the hand-over
 *  skill tells leads to link what they made this way. No file path starts with /apps/, so it never shadows a file. */
export const APP_PATH = /^\/apps\/[a-z0-9][a-z0-9-]{0,63}(?:[/?#][^\s\\]*)?$/;
/** No path segment is "." or ".." (as typed or percent-encoded): a link into Studio lands on the route it names, never one a browser would
 *  resolve to elsewhere (/apps/x/../../api/files/raw would reach an API). The query and fragment are left as they are. */
export const noDotSegments = (href) => String(href).split(/[?#]/, 1)[0].split("/").every((seg) => {
  let d = seg; try { d = decodeURIComponent(seg); } catch { return false; }
  return d !== "." && d !== "..";
});
/** A link into Studio: the route shape and no dot segments. */
const studioRoute = (href, re) => re.test(href) && noDotSegments(href);
const unavailable = (label) => `${label} <span class="gone">(not available)</span>`;
// An explicit trailing slash names a folder. It opens the full Files tree, never a file quick view or an automatic image request.
const folderRef = (href) => { try { return decodeURIComponent(String(href).split(/[?#]/, 1)[0]).endsWith("/"); } catch { return false; } };
const fragmentOf = (href) => { try { return decodeURIComponent(href.includes("#") ? href.slice(href.indexOf("#") + 1) : ""); } catch { return ""; } };
function external(href) {
  if (!/^https?:/i.test(href)) return null;
  try { const u = new URL(href); return ["http:", "https:"].includes(u.protocol) && u.hostname ? u.href : null; } catch { return null; }
}
/** A file's leading YAML front matter ('---' ... '---' or '...'): { meta, body }. Only a file has it; a message never does. */
export function frontMatter(src) {
  const s = String(src ?? "");
  const m = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(s);
  return m ? { meta: m[1], body: s.slice(m[0].length) } : { meta: null, body: s };
}
/** How long one link's availability check may take before its link is left as plain text. */
export const RESOLVE_MS = 4000;
const SLOW = Symbol("slow");
/** A request's signal that the page's own signal or a time limit aborts, plus a promise that settles with SLOW at the limit (for a ctx.api
 *  that doesn't honour its signal) and whether the limit fired. @param {AbortSignal | undefined} signal @param {number} ms */
export function limited(signal, ms) {
  const ac = new AbortController(); let fired = false;
  const late = new Promise((ok) => { const t = setTimeout(() => { fired = true; ac.abort(); ok(SLOW); }, ms); ac.signal.addEventListener("abort", () => clearTimeout(t), { once: true }); });
  if (signal?.aborted) ac.abort(); else signal?.addEventListener("abort", () => ac.abort(), { once: true });
  return { signal: ac.signal, late, done: () => fired, SLOW };
}
/** A folder's name in words: "pottery-site" reads "Pottery site". @param {string} name */
const inWords = (name) => { const w = String(name).replace(/^\.+/, "").replace(/[-_]+/g, " ").trim(); return w ? w[0].toUpperCase() + w.slice(1) : String(name); };
/** What a person reads for a server path (never the path itself): a folder by its name in words ("/home/hosted/work/pottery-site"
 *  reads "Pottery site"), a file by its name and its folder's ("index.html in Pottery site"). The link still goes where the path does.
 *  @param {string} p */
export function pathLabel(p) {
  const parts = String(p).replace(/\/+$/, "").split("/").filter(Boolean);
  const last = parts.at(-1) ?? "", folder = parts.at(-2) ?? "";
  const file = /\.[A-Za-z0-9]{1,8}$/.test(last) && !String(p).endsWith("/");
  if (!file) return inWords(last);
  // A file right in a home folder (/home/ana/notes.md) is just its name: "Ana" names the account, not a project.
  const homeOwn = parts.length === 3 && /^(?:home|Users)$/.test(parts[0]);
  return folder && !homeOwn && !/^(?:home|Users|tmp|srv|opt|var|root|workspace)$/.test(folder) ? `${last} in ${inWords(folder)}` : last;
}
/** A bare absolute path in an agent's text (e.g. /home/ubuntu/media/page-2.png) as a Markdown link, resolved like any other (one that names a
 *  file in Files then reads by its name, pathLabel, never the server path). Paths inside code or an existing link are left alone, and so is
 *  any path `keep` says to keep (a Press post's Studio routes). `found` collects the paths it made links of (the caller's pathLinks:
 *  unresolved, they stay as written: /usr/bin/node isn't the person's file, and its name alone would mislead).
 *  @param {unknown} text @param {Set<string>} [found] @param {(p: string) => boolean} [keep] */
// The links withPaths makes carry this title (a private-use character, never shown: the renderer doesn't print titles), so the renderer tells
// them from a link someone wrote, even one whose words and target are the same path.
export const BARE_TITLE = "\uE000";
// What's code is Marked's to say (the same lexer the render uses): a path inside a fenced or indented block, a code span (one that runs over
// lines too) or raw HTML, in a blockquote or a list item as anywhere, stays exactly as written. Only that occurrence: the same path in the
// prose around it still links.
const BARE_PATH = /(^|[\s(,;])(\/(?:[\w.@~+-]+\/)+[\w.@~+-]*[\w@~+-]\/?)(?=$|[\s),;:.](?:\s|$)|[\s),;:])/gm;
/**
 * Which bare paths in `src` the lexer reads as prose. Each candidate occurrence gets a numbered marker (private-use characters, which Marked
 * reads as plain text) and the marked text is lexed: an occurrence whose marker lands in a plain text token is prose; one in a code, codespan
 * or html token is code; one in a link's words, in nothing the lexer keeps (a reference definition), or anywhere else is left as written.
 * Nothing is placed by searching for words, so the same text elsewhere can never stand in for it. -> the prose occurrences' numbers, or
 * null when it can't be lexed. @param {string} src
 */
const MARK = (/** @type {number} */ n) => `\uE001${n}\uE002`;
const MARKED = /\uE001(\d+)\uE002/g;
const proseOccurrences = (src) => {
  let n = 0;
  const marked = src.replace(BARE_PATH, (all, pre, p) => (pre === "(" ? all : `${pre}${p}${MARK(n++)}`));
  if (!n) return new Set();
  const prose = new Set(), code = new Set();
  const ids = (/** @type {string} */ raw, /** @type {Set<number>} */ into) => { for (const m of String(raw ?? "").matchAll(MARKED)) into.add(Number(m[1])); };
  /** Each token's children: its inline or block tokens, a list's items, a table's cells. */
  const kids = (/** @type {any} */ t) => [...(Array.isArray(t?.tokens) ? t.tokens : []), ...(Array.isArray(t?.items) ? t.items : []),
    ...(Array.isArray(t?.header) ? t.header.flatMap((/** @type {any} */ c) => c?.tokens ?? []) : []),
    ...(Array.isArray(t?.rows) ? t.rows.flatMap((/** @type {any} */ r) => (r ?? []).flatMap((/** @type {any} */ c) => c?.tokens ?? [])) : [])];
  const walk = (/** @type {any[]} */ tokens) => {
    for (const t of tokens) {
      if (t?.type === "code" || t?.type === "codespan" || t?.type === "html") { ids(t.raw, code); continue; }
      if (t?.type === "link" || t?.type === "image") continue;   // a link's words: never a link inside a link
      const k = kids(t);
      if (k.length) walk(k);
      else if (t?.type === "text") ids(t.raw, prose);
    }
  };
  try { walk(new M.Marked({ gfm: true }).lexer(marked)); } catch { return null; }
  for (const c of code) prose.delete(c);
  return prose;
};
export const withPaths = (text, found, keep = () => false) => {
  const src = String(text ?? ""), prose = proseOccurrences(src);
  if (!prose) return src;   // not lexed: nothing is made a link, never one inside code
  let n = 0;
  return src.replace(BARE_PATH, (all, pre, p) => {
    if (pre === "(") return all;
    const i = n++;
    if (!prose.has(i) || keep(p)) return all;
    found?.add(p);
    return `${pre}[${p}](<${p}> "${BARE_TITLE}")`;
  });
};
// breaks: a single line break shows as a break. Messages use it: people and agents write short lines on purpose (lists, steps, addresses),
// and a person's own lines stay as typed. Files and item bodies keep Markdown's own paragraphs.
/**
 * @param {string} src
 * @param {{ ctx?: { href(target: Record<string, any>): string }, file?: { root: string, path: string } | null, toFile?: (f: { root: string, path: string }) => string, signal?: AbortSignal, cache?: Map<string, any>, breaks?: boolean, studioLinks?: boolean, studioFallback?: boolean, appLinks?: boolean, back?: string | null, quiet?: boolean, seat?: string, pathLinks?: boolean | null, localFiles?: boolean, relativeLinks?: boolean }} [opts]
 * @returns {Promise<string>} escape-first HTML
 */
export async function markdown(src, { ctx, file = null, toFile = (f) => ctx.href({ file: f }), signal, cache = new Map(), breaks = false, studioLinks = false, studioFallback = false, appLinks = true, back = null, quiet = false, seat = null, pathLinks = false, localFiles = true, relativeLinks = true, resolveMs = RESOLVE_MS } = {}) {
  const parser = new M.Marked({ gfm: true, breaks });
  // Only ~~text~~ strikes through. GFM in marked also takes a single ~ pair, and agents write home paths (~/proj) all the time: an
  // answer naming two of them came out crossed out between them. A lone run of ~ that doesn't open ~~text~~ is just text.
  parser.use({ tokenizer: { del(src) {
    const m = /^~~(?=[^\s~])([\s\S]*?[^\s~])~~(?=[^~]|$)/.exec(src);
    if (m) return { type: "del", raw: m[0], text: m[1], tokens: this.lexer.inlineTokens(m[1]) };
    const run = /^~+/.exec(src);
    return run ? { type: "text", raw: run[0], text: run[0] } : false;
  } } });
  // A SPEC's front matter rendered as a giant heading (its closing '---' made the YAML a
  // setext heading). In a file, it's a quiet metadata block above the document instead.
  const fm = file ? frontMatter(src) : { meta: null, body: String(src ?? "") };
  // pathLinks (an agent's own messages: the operator handed over /home/<you>/my-site/index.html as text): a bare
  // absolute path that names a file in Files becomes its Files link; one that doesn't stays as written, never "(not available)".
  const bare = new Set();
  // In a post (studioLinks), a Studio route stays as written; a person's folder under /home isn't one (only Home's own /home/<date>/… is),
  // so a post's "/home/<you>/work/pottery-site" reads by its name too.
  // Home's own routes: /home, /home/<YYYY-MM-DD>/…, /home/workstreams (the same rule as studio-ui's, so both Studios read a post alike).
  const personHome = (/** @type {string} */ p) => /^\/home\/(?!\d{4}-\d{2}-\d{2}(?:\/|$)|workstreams(?:[/?#]|$))/.test(p);
  if (pathLinks && !file) fm.body = withPaths(fm.body, bare, studioLinks ? (p) => !!studioRoute(p, STUDIO_PATH) && !personHome(p) : undefined);
  // A bare path with no file extension names a folder, as an agent writes a project ("/home/<you>/work/pottery-site", no trailing slash):
  // asked and linked as a folder, or Files can't find it and it stays the server path.
  const isFolder = (/** @type {string} */ href) => folderRef(href) || (bare.has(String(href)) && !/\.[A-Za-z0-9]{1,8}$/.test(String(href).replace(/\/+$/, "")));
  // Asked as an entry: a folder by its shape, and every bare path, since a folder's name can have a dot (site.v2) and the server says which.
  const asEntry = (/** @type {string} */ href) => folderRef(href) || bare.has(String(href));
  const meta = fm.meta !== null && fm.meta.trim() ? `<pre class="md-meta" aria-label="File details">${esc(fm.meta)}</pre>` : "";
  const tokens = parser.lexer(fm.body);
  const hrefs = new Set(); parser.walkTokens(tokens, (t) => { if (t.type === "link" || t.type === "image") hrefs.add(String(t.href ?? "")); });
  const links = new Map(), pending = [...hrefs];
  // Four same-origin, read-only availability checks at once. The cache is per render, never a later file state or another viewer.
  await Promise.all(Array.from({ length: Math.min(4, pending.length) }, async () => {
    for (;;) {
      const href = pending.shift(); if (href === undefined || signal?.aborted) return;
      // An app (/apps/<id>) is a link into this Studio's Apps (appLinks false: another machine's text, whose apps aren't this Studio's).
      if (appLinks && studioRoute(href, APP_PATH)) { links.set(href, { studio: href }); continue; }
      // studioLinks (a Press post, which Studio writes itself): a Studio path (/needs?ref=ND-0141, /home/<date>/journals/<ws>) is a link into
      // Studio, never a file lookup.
      // A bare /home/<you>/… path in a post is a person's folder, looked up in Files, never a Studio route.
      if (studioLinks && studioRoute(href, STUDIO_PATH) && !(bare.has(href) && personHome(href))) { links.set(href, { studio: withBack(href, back) }); continue; }
      // studioFallback (an agent's text, as Work's How it ended): a real file wins, since /home/... is also how a box's files are named. The
      // file is looked up first, and the Studio route is used only when there's none.
      const studioPath = studioFallback && studioRoute(href, FALLBACK_PATH);
      const ext = external(href);
      if (ext) { links.set(href, { external: ext }); continue; }
      // An email address (GFM autolinks it as mailto:) or another non-web scheme is text, not a missing file: no "(not available)" after it
      // (a commit author's address read "sam.rivera@example.test (not available)").
      if (/^mailto:/i.test(href)) { links.set(href, { text: true }); continue; }
      if (!href || href.startsWith("//") || /[\\\0]/.test(href) || /^[a-z][a-z0-9+.-]*:/i.test(href) && !/\.[a-z0-9]+:\d+(?::\d+)?(?:#.*)?$/i.test(href)) { links.set(href, null); continue; }
      // localFiles false (another machine's text): its paths name that machine's files, never this Studio's, so a link or image path is its
      // words, unchecked and never loaded (a path that also existed here opened this machine's file).
      if (!localFiles) { links.set(href, { text: true, target: href }); continue; }
      // relativeLinks false (text with no source file to resolve from): a relative target is its words; an absolute one still goes through Files.
      if (!relativeLinks && !href.startsWith("/")) { links.set(href, { text: true, target: href }); continue; }
      // The entry mode (a folder, by its shape or as a bare path in this message) changes the check, so it's part of the key: a cache shared by
      // several messages never answers a folder check with a file check.
      const key = JSON.stringify([file?.root, file?.path, href, file ? null : seat, asEntry(href)]);
      if (!cache.has(key) && cache.size >= 128) { links.set(href, { unchecked: true }); continue; }
      if (!cache.has(key)) cache.set(key, (async () => {
        // A check that doesn't answer within resolveMs leaves the link as plain text (SLOW). One hung check used to hold the whole render,
        // and with it an agent's Conversation, at "Loading the conversation…".
        // The limit also cancels the request: a hung server must not keep a connection per check (a browser has ~6 per host).
        const { signal: within, late, done } = limited(signal, resolveMs);
        try {
          // seat: a conversation's own agent, whose working folder a bare name like "index.html" is read from (host.mjs seatFolder).
          const ask = (/** @type {boolean} */ bySeat) => Promise.race([ctx.api(`/api/studio/files/resolve${qs({ target: href, root: file?.root ?? "", path: file?.path ?? "", entry: asEntry(href) ? "1" : "", ...(!file && seat && bySeat ? { seat } : {}) })}`, { signal: within }), late]);
          const fileOf = (/** @type {any} */ r) => (r && r.ok !== false && r.file && typeof r.file.root === "string" && typeof r.file.path === "string" ? r.file : null);
          const r = await ask(true);
          if (r === SLOW || done()) return SLOW;
          // Not in the agent's own folder: as Files names it, from the Files roots (an agent links "pottery-site/muddy-paws/index.html" as
          // Files shows it, while its own folder is elsewhere: it read "(not available)"). Inside the same time limit.
          if (!fileOf(r) && !file && seat && (r?.code !== "outside_files" || href.split(/[?#]/, 1)[0].includes("/"))) { const again = await ask(false); if (again === SLOW || done()) return SLOW; return fileOf(again); }
          return fileOf(r);
        } catch { return done() ? SLOW : null; }
      })());
      const found = await cache.get(key);
      if (found === SLOW) cache.delete(key);   // not kept: a later render checks again
      // The file as Files names it (root and path), and what the server found it to be (a folder or a file), kept beside it.
      links.set(href, found === SLOW ? { text: true } : !found && studioPath ? { studio: href } : { file: found ? { root: found.root, path: found.path } : found, kind: found?.kind });
    }
  }));
  if (signal?.aborted) return "";
  const renderer = new M.Renderer(), headingIds = new Map();
  renderer.html = (html) => esc(html);
  const link = (href, title, label) => {
    const resolved = links.get(String(href));
    if (resolved?.studio) return `<a class="lnkin" href="${esc(resolved.studio)}">${label}</a>`;
    if (resolved?.external) return `<a class="lnkin" href="${esc(resolved.external)}" target="_blank" rel="noopener noreferrer">${label}<span class="vh"> (opens in a new tab)</span></a>`;
    // Another machine's path: its words, then where it points when that isn't already the words.
    if (resolved?.text) return resolved.target && resolved.target !== label ? `${label} <span class="muted">(${esc(resolved.target)})</span>` : label;
    if (resolved?.unchecked) return `${label} <span class="gone">(not linked)</span>`;
    // quiet (Needs you's cards): a reference to nothing here reads as written, with no "(not available)" after it.
    // A link made from a bare path (its title says so) is the agent's words; a link someone wrote says when it points nowhere.
    const made = title === BARE_TITLE && bare.has(String(href));
    if (!resolved?.file) return quiet || made ? label : unavailable(label);
    // A bare path that names the person's file reads by its name, never the server path ("Pottery site").
    // Only the link made from the bare path, whose words are the path itself: a link written with its own words to the same place keeps them.
    // A folder opens in Files; a file opens its preview. What the server found decides; a guess from the name only when it didn't say.
    const folder = resolved.kind === "folder" || resolved.kind === "file" ? resolved.kind === "folder" : isFolder(href);
    // Named as what it is: a folder with a dot (site.v2) by its folder name, never "site.v2 in work".
    if (made && (label === String(href) || label === esc(String(href)))) label = esc(pathLabel(folder && !String(href).endsWith("/") ? `${href}/` : String(href)));
    let dest = folder ? ctx.href({ file: resolved.file }) : toFile(resolved.file);
    const anchor = fragmentOf(String(href));
    if (anchor) { const u = new URL(dest, "https://studio.invalid"); u.searchParams.set("anchor", anchor); dest = u.pathname + u.search; }
    return `<a class="lnkin" href="${esc(dest)}">${label}</a>`;
  };
  renderer.link = link;
  // A diff reads as the lines it changes: added in green, removed in red, each line its own (a repair's before and after).
  const code = renderer.code.bind(renderer);
  renderer.code = (text, lang, escaped) => String(lang ?? "").trim() !== "diff" ? code(text, lang, escaped)
    : `<pre class="md-diff"><code>${String(text).split("\n").map((l) => `<span class="${/^\+(?!\+\+ )/.test(l) ? "add" : /^-(?!-- )/.test(l) ? "del" : ""}">${esc(l)}</span>`).join("\n")}</code></pre>`;
  // Only a checked file in an existing Files root may load inline. External, missing, SVG and HTML references stay explicit links/text.
  renderer.image = (href, title, text) => {
    const f = links.get(String(href))?.file;
    // Marked12 already escapes image-token text for its alt attribute (including quotes); escaping it twice changes what people hear.
    const label = text || "Image";
    // What the server found decides, as for a link: a folder (even one named like a picture) opens in Files, never a broken picture.
    if (!f || links.get(String(href))?.kind === "folder" || isFolder(href) || !/\.(?:png|jpe?g|gif|webp|avif)$/i.test(f.path)) return link(href, title, label);
    return `<a class="lnkin" href="${esc(toFile(f))}"><img src="/api/studio/files/raw${esc(qs({ root: f.root, path: f.path }))}" alt="${label}" loading="lazy" decoding="async" style="display:block;max-width:100%;height:auto;max-height:480px;object-fit:contain"></a>`;
  };
  const table = renderer.table.bind(renderer);
  renderer.table = (header, body) => `<div class="md-table" role="region" aria-label="Table" tabindex="0">${table(header, body)}</div>`;
  renderer.heading = (text, level, raw) => {
    const base = String(raw).toLowerCase().replace(/<[^>]*>/g, "").replace(/[^\p{L}\p{N}\s_-]/gu, "").trim().replace(/\s+/g, "-") || "heading";
    const n = headingIds.get(base) ?? 0; headingIds.set(base, n + 1);
    return `<h${level} id="${esc(base + (n ? "-" + n : ""))}">${text}</h${level}>\n`;
  };
  return `<div class="markdown">${meta}${parser.parser(tokens, { renderer, gfm: true, breaks })}</div>`;
}
export function scrollMarkdownAnchor(el) {
  const anchor = new URLSearchParams(globalThis.location?.search ?? "").get("anchor");
  if (anchor) [...el.querySelectorAll("[id]")].find((e) => e.id === anchor)?.scrollIntoView({ block: "start" });
}
