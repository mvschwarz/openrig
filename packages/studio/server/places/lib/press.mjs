// The Press: the file convention and its validator (Home).
// Agents write pages and posts as files in a folder by convention; Studio only reads, checks and shows them, and
// never writes one. The Press skill imports this module to check a file before it writes it, as the digests skill imports briefing.mjs:
// it has no host imports and does nothing when imported (node:path only, for the folder rule).
//
// WHERE: Home's configured folder, cfg.home.editions {folder, path} for a literal content folder, or {root, path} for a named root.
// A legacy root may also name an independent absolute folder
// (default <first Files root>/project/briefings). The Press lives in
// press/ beside it: <that folder's parent>/press when its path ends in "briefings" (so the default is <first Files root>/project/press),
// else <that folder>/press. pressDir(cfg) below is the one rule.
//
// THE FILES, one folder per day (the owner's day: studio-ui.json's owner.timeZone, an IANA name, else the zone a browser recorded
// (owner-zone.mjs zoneOf); with neither, this machine's local time):
//   press/<YYYY-MM-DD>/front-page.html            at most one a day
//   press/<YYYY-MM-DD>/journals/<workstream>.html
//   press/<YYYY-MM-DD>/posts/<id>.md
// <id> and <workstream>: ^[a-z0-9][a-z0-9-]{0,63}$, unique within the day. A published file is never rewritten: a correction is a new file
// with .r2, .r3 … before the extension (front-page.r2.html, journals/booking.r2.html, posts/checkout.r2.md). The highest readable one
// wins its slot; every version stays readable. Files whose names start with "." are a writer's temporary files and are not read.
//
// THE HEADER. An HTML page (front page, journal) carries exactly one inert block, never executed (Studio parses its text):
//   <script type="application/openrig-press+json">{"kind":"journal","date":"2026-12-03","author":"booking-lead@shop", …}</script>
// A post carries YAML front matter between two "---" lines, in this subset only: key: value (quoted with "…" or '…', or plain), and lists
// as [a, b] or as "- item" lines under "key:". Anything else is refused with a reason. Fields:
//   kind        front-page | journal | post; must match where the file is
//   date        YYYY-MM-DD; must match the day folder
//   author      the seat that wrote it (member@rig, e.g. booking-lead@shop); required
//   title       required, at most 200 characters, one line
//   summary     optional, at most 400 characters
//   workstream  a journal's is required and equals its file name; on a post, optional: one id, or a list of up to 12 when the post's
//               stories span several (the first is its main one; a journal's draft takes the post's section for its workstream); not on a front page
//   drewOn      journal and front page: the ids of that day's posts it used; a front page may also list journal:<workstream>. A post from
//               the day before (the evening's posts a morning journal or front page draws on) is named <YYYY-MM-DD>/<id>, that day only.
//   needs       the Needs you refs the writing links (e.g. ND-0141)
//   at          optional ISO time it was written (with Z or an offset); without it Studio uses the file's modified time
//   status      a journal's, optional: ok (on track), warn (needs watching) or bad (at risk); not on a post or a front page
// Any other field is refused (the skill imports this validator, so a new field is added here and in the skill together).
// Cap: 1 MB per file. A file that breaks any rule is listed as "can't be read, because <reasons>" with every reason; it is never dropped
// and never shown as content.
//
// LINKS a writer puts in a page or a post (the frame lets a click move the Studio page; nothing runs):
//   a Needs you item   /needs?ref=ND-0141                       (opens that card wherever it is now, Answered included)
//   a front page       /home/2026-12-03/front-page
//   a journal          /home/2026-12-03/journals/booking
//   a post             /home/2026-12-03/posts/checkout
//   a correction       the same link always opens the newest; ?r=1 (the first file), ?r=2 … opens an earlier one
//   a Work item        /work/item/<qitem id>; a mission /work/mission/<id>?project=<p>; a slice /work/slice/<id>?project=<p>&mission=<m>
//   a decision         /work/decision/<id>
//   an app             /apps/<app id>                            (its key in Studio's app registry)
//   a change           /work/change/<repo>@<base>..<revision>     (a code result's commits, read from a checkout here; #tests for its tests)
//   a file or folder   /files/<root>/<path>                      (<root>: a Files root's name in studio-ui.json; each segment URL-encoded)
//   an agent           /agents/<session>                          (its Conversation; ?tab=work | term | knows | about for another tab)
//   anything outside   an absolute https:// link; it opens in a new tab
// Pages carry their own CSS and inline SVG. No scripts, external fonts or external images in v1 (the frame's policy blocks them).
//
// STORY MARKS, for a front page's Cards view (optional: a page with none opens as Page only). Attribute names are exact; storyMarks() in
// press-read.mjs reads them the way the frame does and says what it left out, so the skill can check a page before it writes it.
//   <article data-story data-title="…" data-summary="…" data-workstream="<workstream>" data-lead> …the story as written… </article>
//     data-story       on an <article>; marks one story. Its own HTML (headline, text, chart, figures, Needs you links) is the card.
//     data-title       required, one line, at most 200 characters: the card's name in a list and for a screen reader
//     data-summary     required, plain text, at most 400 characters: one sentence on what happened
//     data-workstream  optional, the story's workstream id: the card's kicker, and its "Read the story →" opens that day's journal
//     data-lead        optional, on the lead story (at most one; the first wins). It leads Cards, full width.
//   data-band          on the element that holds the band ("Since yesterday morning · 24 hours · …"; older pages: "The night before · 12 hours · …"); Cards repeats it at the top
//   data-at-risk       on the At risk line; Cards repeats it under the band
//   data-brief         on each In brief item (an <li> or a <p>), with an optional data-workstream; Cards lists them as rows
//   data-quiet         on the quiet line ("Quiet today · …"); Cards shows it first when it opens the page (before the first story), else last
// At most 12 stories and 30 briefs. A mark that breaks a rule is left out of Cards with its reason; the page itself always shows.
import path from "node:path";

export const MEDIA_TYPE = "application/openrig-press+json";
export const MAX_BYTES = 1024 * 1024;
export const LIMITS = Object.freeze({ title: 200, summary: 400, author: 120, drewOn: 200, needs: 60, workstreams: 12 });
export const KINDS = Object.freeze(["front-page", "journal", "post"]);
export const FIELDS = Object.freeze(["kind", "date", "author", "title", "summary", "workstream", "drewOn", "needs", "at", "status"]);
/** A journal's status, the same word on its pill and the front page's dot: on track, needs watching, at risk. */
export const STATUSES = Object.freeze(["ok", "warn", "bad"]);
export const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const DATE = /^\d{4}-\d{2}-\d{2}$/;
export const SEAT = /^[A-Za-z0-9][\w.-]*@[A-Za-z0-9][\w.-]*$/;
export const NEED_REF = /^[A-Z]{2,4}-\d{1,6}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;
// A file name inside a day: the base name, an optional .r<N> (N from 2), the extension.
const REV = /^(.+?)(?:\.r([1-9]\d{0,3}))?\.(html|md)$/;

/** The day before a YYYY-MM-DD. */
export const dayBefore = (/** @type {string} */ d) => new Date(Date.parse(`${d}T12:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
/** A drewOn entry naming the day before's post (<YYYY-MM-DD>/<id>), as { date, slug }, else null. @param {string} x @param {string} date */
export function dayBeforeId(x, date) {
  const m = /^(\d{4}-\d{2}-\d{2})\/([a-z0-9][a-z0-9-]{0,63})$/.exec(String(x));
  return m && realDate(date) && m[1] === dayBefore(date) ? { date: m[1], slug: m[2] } : null;
}
export const realDate = (d) => { if (typeof d !== "string" || !DATE.test(d)) return false; const t = Date.parse(`${d}T00:00:00Z`); return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === d; };

/**
 * Where the Press is, from Home's configured folder (the rule above). Returns { dir, root, path } or { why }.
 * Links are checked from the Press folder down (press-read.mjs pressStat): the Press folder itself, its day folders and their files are never
 * followed when linked. A linked folder above it (the Files root, project/) is the owner's own setup and is followed like any configured path.
 * @param {{ roots?: Record<string, string>, home?: { editions?: { root?: string, folder?: string, path?: string } } }} cfg
 */
export function pressDir(cfg) {
  const e = cfg?.home?.editions ?? null;
  const { root, folder } = homeRoot(cfg);
  const rel = String(e?.path ?? "project/briefings");
  const from = machineRootOf(root);
  if (!folder && !from) return { why: "This machine has no folder for the Press set up." };
  const parts = rel.split("/").filter(Boolean);
  if (!parts.every((s) => /^[\w. -]+$/.test(s) && s !== "." && s !== "..")) return { why: "Home's folder setting isn't a plain path." };
  const press = parts.at(-1) === "briefings" ? [...parts.slice(0, -1), "press"] : [...parts, "press"];
  // The Press on a paired machine (Home's root names that machine's shared folder, m:<machine>:<folder>): read through home's Core into
  // this Studio's data folder, which Home then reads as it reads any Press (press-from.mjs keeps it up to date, read only).
  if (from && !folder) {
    if (!cfg?.dataDir) return { why: "This Studio has no data folder, so it can't show another machine's Press." };
    const copy = path.join(String(cfg.dataDir), "press-from", from.machine, encodeURIComponent(from.root));
    return { dir: path.join(copy, ...press), root, path: press.join("/"), from: { ...from, rel: press.join("/"), copy } };
  }
  return { dir: path.join(folder, ...press), root, path: press.join("/") };
}

/** Home may name a root or its own literal absolute content folder; neither adds a Files root.
 * @param {{ roots?: Record<string, string>, home?: { editions?: { root?: string, folder?: string } } }} cfg */
export function homeRoot(cfg) {
  const roots = cfg?.roots ?? {};
  const content = cfg?.home?.editions?.folder;
  if (typeof content === "string" && path.isAbsolute(content)) return { root: content, folder: content };
  const root = cfg?.home?.editions?.root || Object.keys(roots)[0];
  return { root, folder: roots[root] ?? (typeof root === "string" && path.isAbsolute(root) ? root : null) };
}

/** A paired machine's shared folder as Home's root names it (m:<machine id>:<folder>, the Files and Work roots' key), else null.
 *  @param {unknown} root @returns {{ machine: string, root: string } | null} */
export function machineRootOf(root) {
  const m = /^m:([A-Za-z0-9][A-Za-z0-9._-]{0,63}):([^/\\\0]{1,128})$/.exec(String(root ?? ""));
  return m && m[2] !== "." && m[2] !== ".." ? { machine: m[1], root: m[2] } : null;
}

/**
 * Where a file sits, from its path (absolute or relative; only the last segments count): <date>/front-page[.rN].html,
 * <date>/journals/<workstream>[.rN].html or <date>/posts/<id>[.rN].md.
 * @returns {{ ok: true, date: string, kind: string, slug: string | null, rev: number, ext: string, rel: string, file: string } | { ok: false, reasons: string[] }}
 */
export function parsePath(p) {
  const segs = String(p ?? "").split(/[\\/]+/).filter(Boolean);
  const file = segs.at(-1) ?? "";
  const inSub = segs.at(-2) === "journals" || segs.at(-2) === "posts";
  const date = inSub ? segs.at(-3) : segs.at(-2);
  const reasons = [];
  if (!realDate(date)) reasons.push("it isn't in a day folder named <YYYY-MM-DD>");
  const m = REV.exec(file);
  if (!m) return { ok: false, reasons: [...reasons, "its name must be front-page.html, journals/<workstream>.html or posts/<id>.md"] };
  const [, base, revText, ext] = m;
  const rev = revText ? Number(revText) : 1;
  if (revText && rev < 2) reasons.push("a correction starts at .r2 (the first version has no .rN)");
  let kind = null, slug = null;
  if (!inSub) {
    if (base === "front-page" && ext === "html") kind = "front-page";
    else reasons.push("the only file directly in a day folder is front-page.html (journals and posts go in journals/ and posts/)");
  } else if (segs.at(-2) === "journals") {
    if (ext !== "html") reasons.push("a journal is an .html file");
    if (!SLUG.test(base)) reasons.push("a journal's name must be its workstream: lowercase letters, digits and -, at most 64");
    kind = "journal"; slug = base;
  } else {
    if (ext !== "md") reasons.push("a post is an .md file");
    if (!SLUG.test(base)) reasons.push("a post's name must be its id: lowercase letters, digits and -, at most 64");
    kind = "post"; slug = base;
  }
  if (reasons.length) return { ok: false, reasons };
  const rel = kind === "front-page" ? `${date}/${file}` : `${date}/${kind === "journal" ? "journals" : "posts"}/${file}`;
  return { ok: true, date, kind, slug, rev, ext, rel, file };
}

/** The one header block of an HTML page: { ok, header } or { ok: false, reasons }. */
export function htmlHeader(text) {
  const re = /<script\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/script\s*>/gi;
  const blocks = [];
  for (const m of String(text ?? "").matchAll(re)) {
    const t = /\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(m[1]);
    if (t && (t[1] ?? t[2] ?? t[3]).trim().toLowerCase() === MEDIA_TYPE) blocks.push(m[2]);
  }
  if (!blocks.length) return { ok: false, reasons: [`it has no header: one <script type="${MEDIA_TYPE}"> block with the fields`] };
  if (blocks.length > 1) return { ok: false, reasons: [`it has ${blocks.length} header blocks; a page has exactly one`] };
  let j; try { j = JSON.parse(blocks[0]); } catch (e) { return { ok: false, reasons: [`its header isn't JSON (${String(e.message).slice(0, 80)})`] }; }
  if (!j || typeof j !== "object" || Array.isArray(j)) return { ok: false, reasons: ["its header must be a JSON object"] };
  return { ok: true, header: j };
}

// One YAML scalar in the subset: "double" (JSON escapes), 'single' ('' for a quote), or plain. { ok, value } or { ok: false, why }.
function scalar(raw) {
  const s = raw.trim();
  if (s.startsWith('"')) { try { const v = JSON.parse(s); if (typeof v === "string") return { ok: true, value: v }; } catch { /* below */ } return { ok: false, why: "a double-quoted value must close its quote" }; }
  if (s.startsWith("'")) {
    const m = /^'((?:[^']|'')*)'$/.exec(s);
    return m ? { ok: true, value: m[1].replace(/''/g, "'") } : { ok: false, why: "a single-quoted value must close its quote" };
  }
  if (/^[{&*!|>%@`]/.test(s)) return { ok: false, why: `a value can't start with "${s[0]}"; quote it` };
  if (/\s#/.test(s)) return { ok: false, why: 'quote a value that has " #" in it' };
  if (/^-\s|^\[|^\]/.test(s)) return { ok: false, why: "a value can't start with - or brackets here; quote it" };
  return { ok: true, value: s };
}
// [a, "b, c", 'd'] → items, split at commas outside quotes.
function flowList(raw) {
  const inner = raw.trim().slice(1, -1), out = []; let cur = "", q = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (q) { cur += ch; if (ch === q && !(q === '"' && inner[i - 1] === "\\")) q = null; continue; }
    if (ch === '"' || ch === "'") { q = ch; cur += ch; continue; }
    if (ch === "[" || ch === "]" || ch === "{" || ch === "}") return { ok: false, why: "a list can't hold another list or a map" };
    if (ch === ",") { out.push(cur); cur = ""; continue; }
    cur += ch;
  }
  if (q) return { ok: false, why: "a list item must close its quote" };
  if (cur.trim() || out.length) out.push(cur);
  const items = [];
  for (const x of out) { if (!x.trim()) return { ok: false, why: "a list has an empty item" }; const v = scalar(x); if (!v.ok) return v; items.push(v.value); }
  return { ok: true, value: items };
}

/**
 * A post's front matter, in the subset agents write. Returns { ok, header, body } or { ok: false, reasons }.
 * @param {string} text
 */
export function frontMatter(text) {
  const s = String(text ?? "").replace(/^﻿/, "");
  const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(s);
  if (!m) return { ok: false, reasons: ['it has no header: front matter between two "---" lines at the top'] };
  const lines = m[1].split(/\r?\n/), header = {}, reasons = [];
  let listKey = null;
  lines.forEach((line, i) => {
    const n = i + 2;   // the file's own line number (the first "---" is line 1)
    if (!line.trim()) { listKey = null; return; }
    const item = /^\s*-\s+(.*)$/.exec(line) ?? (/^\s*-\s*$/.test(line) ? [line, ""] : null);
    if (item) {
      if (!listKey) { reasons.push(`line ${n}: a "- item" line belongs under a "key:" line`); return; }
      if (!item[1].trim()) { reasons.push(`line ${n}: a list item is empty`); return; }
      const v = scalar(item[1]); if (!v.ok) { reasons.push(`line ${n}: ${v.why}`); return; }
      header[listKey].push(v.value); return;
    }
    listKey = null;
    const kv = /^([A-Za-z][A-Za-z0-9_]*):(?:[ \t]+(.*?))?[ \t]*$/.exec(line);
    if (!kv) { reasons.push(`line ${n}: only "key: value" lines and "- item" lists are understood`); return; }
    const [, key, raw = ""] = kv;
    if (Object.hasOwn(header, key)) { reasons.push(`line ${n}: ${key} is given twice`); return; }
    if (!raw) { header[key] = []; listKey = key; return; }
    const v = raw.trim().startsWith("[") ? (raw.trim().endsWith("]") ? flowList(raw) : { ok: false, why: "a [list] must close on the same line" }) : scalar(raw);
    if (!v.ok) { reasons.push(`line ${n}: ${v.why}`); return; }
    header[key] = v.value;
  });
  if (reasons.length) return { ok: false, reasons };
  return { ok: true, header, body: s.slice(m[0].length) };
}

const oneLine = (v, max) => typeof v === "string" && v.trim().length > 0 && v.length <= max && !/[\r\n]/.test(v);

/**
 * The header's fields against where the file is. Returns the reasons (empty when it follows every rule).
 * @param {Record<string, any>} h
 * @param {{ kind: string, date: string, slug: string | null }} where
 */
export function checkHeader(h, where) {
  const why = [];
  for (const k of Object.keys(h)) if (!FIELDS.includes(k)) why.push(`${k} isn't a Press field (the fields are ${FIELDS.join(", ")})`);
  if (!KINDS.includes(h.kind)) why.push(`kind must be one of ${KINDS.join(", ")}`);
  else if (h.kind !== where.kind) why.push(`kind is ${h.kind}, but the file is where a ${where.kind} goes`);
  if (!realDate(h.date)) why.push("date must be a real date, YYYY-MM-DD");
  else if (h.date !== where.date) why.push(`date is ${h.date}, but the file is in the ${where.date} folder`);
  if (!(typeof h.author === "string" && h.author.length <= LIMITS.author && SEAT.test(h.author))) why.push("author must be the seat that wrote it (member@rig)");
  if (!oneLine(h.title, LIMITS.title)) why.push(`title must be one line of text, at most ${LIMITS.title} characters`);
  if (h.summary !== undefined && !(typeof h.summary === "string" && h.summary.length <= LIMITS.summary)) why.push(`summary must be text, at most ${LIMITS.summary} characters`);
  if (where.kind === "journal") {
    if (h.workstream === undefined) why.push("a journal names its workstream");
    else if (h.workstream !== where.slug) why.push(`workstream must be the journal's file name (${where.slug})`);
  } else if (where.kind === "post") {
    const ws = h.workstream;
    if (ws !== undefined && !(typeof ws === "string" && SLUG.test(ws)) && !(Array.isArray(ws) && ws.length >= 1 && ws.length <= LIMITS.workstreams && ws.every((x) => typeof x === "string" && SLUG.test(x)) && new Set(ws).size === ws.length))
      why.push(`workstream must be a workstream id (lowercase letters, digits and -), or a list of up to ${LIMITS.workstreams} different ones`);
  } else if (h.workstream !== undefined) why.push("a front page has no workstream (journals and posts do)");
  const list = (k, max, ok, words) => {
    const v = h[k]; if (v === undefined) return;
    if (!Array.isArray(v)) { why.push(`${k} must be a list`); return; }
    if (v.length > max) why.push(`${k} lists at most ${max}`);
    const seen = new Set();
    v.forEach((x, i) => { if (!(typeof x === "string" && ok(x))) why.push(`${k}[${i}] ${words}`); else if (seen.has(x)) why.push(`${k}[${i}] (${x}) is listed twice`); else seen.add(x); });
  };
  if (where.kind === "post" && h.drewOn !== undefined) why.push("drewOn is for a journal or a front page (the posts it used)");
  else list("drewOn", LIMITS.drewOn, (x) => SLUG.test(x) || (where.kind === "front-page" && /^journal:[a-z0-9][a-z0-9-]{0,63}$/.test(x)) || dayBeforeId(x, where.date),
    where.kind === "front-page" ? "must be a post id, <the day before>/<post id>, or journal:<workstream>" : "must be a post id, or <the day before>/<post id>");
  list("needs", LIMITS.needs, (x) => NEED_REF.test(x), "must be a Needs you ref like ND-0141");
  if (h.at !== undefined && !(typeof h.at === "string" && ISO.test(h.at) && Number.isFinite(Date.parse(h.at)))) why.push("at must be an ISO time with Z or an offset (2026-12-03T06:30:00Z)");
  if (h.status !== undefined) {
    if (where.kind !== "journal") why.push("status is a journal's (on track, needs watching or at risk)");
    else if (!STATUSES.includes(h.status)) why.push(`status must be one of ${STATUSES.join(", ")} (on track, needs watching, at risk)`);
  }
  return why;
}

/**
 * One Press file: its path, its text and (optionally) its stat ({ size, mtimeMs }). Pure: reads nothing.
 * Returns { ok: true, piece } or { ok: false, reasons } with every reason found.
 * piece: { kind, date, slug, rev, rel, file, author, title, summary, workstream (the main one), workstreams (all, in order), drewOn, needs, at,
 * status (a journal's ok | warn | bad, else null),
 * atFrom: "header" | "file" | null, size,
 * body (a post's Markdown without its front matter; null for a page) }.
 * @param {string} p
 * @param {string} text
 * @param {{ size?: number, mtimeMs?: number } | null} [stat]
 */
export function parsePiece(p, text, stat = null) {
  const where = parsePath(p);
  const size = Number.isFinite(stat?.size) ? Number(stat.size) : Buffer.byteLength(String(text ?? ""));
  const reasons = where.ok ? [] : [...where.reasons];
  if (size > MAX_BYTES || Buffer.byteLength(String(text ?? "")) > MAX_BYTES) reasons.push(`it's larger than ${MAX_BYTES / 1024 / 1024} MB`);
  if (!where.ok || reasons.length) return { ok: false, reasons };
  const hd = where.kind === "post" ? frontMatter(text) : htmlHeader(text);
  if (!hd.ok) return { ok: false, reasons: hd.reasons };
  const why = checkHeader(hd.header, where);
  if (why.length) return { ok: false, reasons: why };
  const h = hd.header;
  // When the header has no time, the file's modified time stands in for when it was written (atFrom says which).
  const at = h.at ? new Date(Date.parse(h.at)).toISOString() : Number.isFinite(stat?.mtimeMs) ? new Date(Number(stat.mtimeMs)).toISOString() : null;
  return { ok: true, piece: {
    kind: where.kind, date: where.date, slug: where.slug, rev: where.rev, rel: where.rel, file: where.file,
    author: h.author, title: h.title.trim(), summary: typeof h.summary === "string" && h.summary.trim() ? h.summary.trim() : null,
    workstream: (Array.isArray(h.workstream) ? h.workstream[0] : h.workstream) ?? null, workstreams: Array.isArray(h.workstream) ? [...h.workstream] : h.workstream ? [h.workstream] : [],
    drewOn: h.drewOn ?? [], needs: h.needs ?? [], at, atFrom: h.at ? "header" : at ? "file" : null, size, status: h.status ?? null,
    body: where.kind === "post" ? hd.body : null,
  } };
}

/** A piece's one stable link in Studio (the newest version; rev > 1 only when an earlier one is asked for by r). */
export function pieceLink({ date, kind, slug }, r = 0) {
  const base = kind === "front-page" ? `/home/${date}/front-page` : `/home/${date}/${kind === "journal" ? "journals" : "posts"}/${slug}`;
  return r ? `${base}?r=${r}` : base;
}
