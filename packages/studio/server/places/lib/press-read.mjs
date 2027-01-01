// The Press's reader (Home). press.mjs says what a file must be; this reads the folder, keeps each file's result by its
// modified time and size (a refresh reads only what changed), and builds the day spine Home's sidebar draws:
//   day › front page › journals › the posts each journal drew on (a post two journals drew on shows under both, each naming the other)
//   › "Other posts" (posts no journal drew on) › the files that can't be read, each with every reason.
// Days run newest first: today, the rest of this week (from Monday), then "Last week", then months. Today and this week are read at once;
// older days only when asked for, by month or by week.
// The old JSON editions (project/briefings) stay readable on their days as older pieces: no migration: a daily edition is
// the day's front page, a workstream edition a journal (drawing on its team files), a team file a post (team-<team>), a welcome a post
// (welcome). A Press file always wins its slot; the older one it displaced stays readable by its own link (?older=1).
import fs from "node:fs";
import path from "node:path";
import { parseFind, findParams } from "../../../web/places/home/find-query.mjs";
import { parsePiece, parsePath, pieceLink, realDate, pressDir, MAX_BYTES, dayBefore, dayBeforeId } from "./press.mjs";
import { editionsDir, readEditions, editionFiles } from "./briefing.mjs";
import { readDigests } from "./digests.mjs";
import { readRegular } from "./read-regular.mjs";
import { PRESS_FILE } from "./press-streams.mjs";
import { zoneOf } from "./owner-zone.mjs";

export const CACHE_MAX = 6000;
export const CACHE_BYTES = 64 * 1024 * 1024;   // a post keeps its text in the cache, so the cache is capped by the bytes it holds too
const cache = new Map();   // absolute path -> { mtimeMs, size, r }
let cacheBytes = 0;
export function _resetPressCache() { cache.clear(); cacheBytes = 0; }
function keep(abs, entry) {
  const had = cache.get(abs);
  if (had) { cache.delete(abs); cacheBytes -= had.size; }
  while (cache.size && (cache.size >= CACHE_MAX || cacheBytes + entry.size > CACHE_BYTES)) {
    const [k, v] = cache.entries().next().value; cache.delete(k); cacheBytes -= v.size;
  }
  cache.set(abs, entry); cacheBytes += entry.size;
}

// The owner's time zone (owner-zone.mjs): studio-ui.json's owner.timeZone, else the zone a person's browser reported once, else null.
export { zoneOf };
/** A day as YYYY-MM-DD in a time zone (tz), else this machine's local time. */
export function localDay(t = new Date(), tz = null) {
  if (tz) {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(t).map((x) => [x.type, x.value]));
    return `${p.year}-${p.month}-${p.day}`;
  }
  return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`;
}
/** The owner's day now (or at t): their time zone (zoneOf) when one is known, else this machine's. */
export const ownerDay = (cfg, t = new Date()) => localDay(t, zoneOf(cfg));
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTHS_LONG = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const utc = (d) => new Date(`${d}T12:00:00Z`);
const addDays = (d, n) => { const t = utc(d); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
/** "Thu 3 Dec", with the year when it isn't this year's ("Thu 3 Dec 2025"). */
export function dayLabel(d, today) {
  const t = utc(d); if (!realDate(d)) return String(d);
  return `${DAYS[t.getUTCDay()]} ${t.getUTCDate()} ${MONTHS[t.getUTCMonth()]}${today && d.slice(0, 4) !== today.slice(0, 4) ? ` ${d.slice(0, 4)}` : ""}`;
}
/** The Monday that starts d's week. */
export const weekStart = (d) => addDays(d, -((utc(d).getUTCDay() + 6) % 7));

/**
 * The days folded for the sidebar: today, the rest of this week, Last week, then each month (newest first). A day after today (a clock
 * ahead somewhere) sits with this week. @returns {{ key: string, label: string, dates: string[] }[]}
 */
export function foldDays(dates, today) {
  const mon = weekStart(today), lastMon = addDays(mon, -7);
  const out = [], put = (key, label, d) => { let g = out.find((x) => x.key === key); if (!g) out.push((g = { key, label, dates: [] })); g.dates.push(d); };
  for (const d of [...new Set(dates)].filter(realDate).sort().reverse()) {
    if (d === today) put("today", "Today", d);
    else if (d > today || d >= mon) put("week", "This week", d);
    else if (d >= lastMon) put("lastweek", "Last week", d);
    else put(d.slice(0, 7), `${MONTHS_LONG[Number(d.slice(5, 7)) - 1]}${d.slice(0, 4) !== today.slice(0, 4) ? ` ${d.slice(0, 4)}` : ""}`, d);
  }
  const order = (k) => (k === "today" ? 0 : k === "week" ? 1 : k === "lastweek" ? 2 : 3);
  return out.sort((a, b) => order(a.key) - order(b.key) || (a.key < b.key ? 1 : -1));
}

/**
 * The days nothing was published, between the first and the newest day that has anything (for a returning owner): a gap is a fact, so it shows (like a chip at 0), never before the first day or after the newest. Consecutive days fold into one
 * run, split where the day list's groups split (foldDays), so each run sits in one group. @returns {{ from: string, to: string, key: string }[]}
 */
export function emptyRuns(dates, today) {
  const have = [...new Set(dates)].filter(realDate).sort();
  if (have.length < 2) return [];
  const set = new Set(have), keyOf = (d) => foldDays([d], today)[0]?.key ?? d.slice(0, 7), out = [];
  for (let d = addDays(have[0], 1), last = have.at(-1); d < last; d = addDays(d, 1)) {
    if (set.has(d)) continue;
    const k = keyOf(d), run = out.at(-1);
    if (run && run.key === k && addDays(run.to, 1) === d) run.to = d;
    else out.push({ from: d, to: d, key: k });
  }
  return out;
}
/** A run's words: "5 Dec", "5–7 Dec", "30 Nov–2 Dec" (day first and short; the year when it isn't this year's). */
export function runLabel(from, to, today) {
  const f = utc(from), t = utc(to), yr = (d) => (today && d.slice(0, 4) !== today.slice(0, 4) ? ` ${d.slice(0, 4)}` : "");
  if (from === to) return `${f.getUTCDate()} ${MONTHS[f.getUTCMonth()]}${yr(from)}`;
  const sameMonth = from.slice(0, 7) === to.slice(0, 7);
  return sameMonth ? `${f.getUTCDate()}–${t.getUTCDate()} ${MONTHS[t.getUTCMonth()]}${yr(to)}`
    : `${f.getUTCDate()} ${MONTHS[f.getUTCMonth()]}${from.slice(0, 4) !== to.slice(0, 4) ? ` ${from.slice(0, 4)}` : ""}–${t.getUTCDate()} ${MONTHS[t.getUTCMonth()]}${yr(to)}`;
}

// ---- reading files ----
// lstat, not stat: a symbolic link in the Press folder is never followed (it could point anywhere on this machine); it's listed as
// unreadable with its reason, like any file that breaks the convention.
// A file is read from one descriptor opened without following a link or waiting (a FIFO would hang the host): read-regular.mjs.
const io0 = { readdir: (d) => fs.readdirSync(d, { withFileTypes: true }), stat: (f) => fs.lstatSync(f), readFile: (f) => readRegular(f, MAX_BYTES, TOO_BIG) };
export const PRESS_IO = io0;
const TOO_BIG = `it's larger than ${MAX_BYTES / 1024 / 1024} MB`;
const LINKED = "it's a link to another file, which the Press doesn't follow";
/** A read's failure in the page's words. */
const whyNot = (e) => (e.code === "ENOTFILE" || e.code === "ETOOBIG" ? e.message : e.code === "ELOOP" ? LINKED : `it can't be read (${e.code ?? e.message})`);
export const readFailure = (e) => ({ ok: false, reasons: [whyNot(e)] });
/** Check the Press root and every path component, including folders: lstat on only the final file still follows linked parents. */
export function pressStat(dir, rel = "", io = io0) {
  let abs = dir, st;
  for (const part of ["", ...rel.split("/").filter(Boolean)]) {
    if (part) abs = path.join(abs, part);
    st = io.stat(abs);
    if (st.isSymbolicLink?.()) {
      const e = new Error("it's a link to another file, which the Press doesn't follow");
      e.code = "ELOOP";
      throw e;
    }
  }
  return st;
}
function pressEntries(dir, rel, io) {
  try { pressStat(dir, rel, io); }
  catch (e) {
    if (e.code === "ENOENT") return { list: [], missing: true };
    return { list: [], why: e.code === "ELOOP" ? e.message : `${rel || "press"}/ can't be read (${e.code ?? e.message})` };
  }
  return entries(path.join(dir, rel), io);
}
function entries(dir, io) {
  try { return { list: io.readdir(dir).map((e) => (typeof e === "string" ? { name: e, dir: null } : { name: e.name, dir: e.isDirectory(), ...(e.isFile?.() ? { file: true } : {}) })) }; }
  catch (e) { return e.code === "ENOENT" ? { list: [], missing: true } : { list: [], why: `${path.basename(dir)}/ can't be read (${e.code ?? e.message})` }; }
}
/** A broken file's author, if its header names a seat ("author": "x@y" in the JSON block, or author: x@y in front matter); else "". */
const SEAT_RE = /^[a-z0-9][a-z0-9._-]{0,79}@[a-z0-9][a-z0-9-]{0,79}$/;
function authorIn(text) {
  const m = /["']?author["']?\s*[:=]\s*["']?([a-z0-9][a-z0-9._-]{0,79}@[a-z0-9][a-z0-9-]{0,79})["']?/i.exec(String(text).slice(0, 8192));
  return m && SEAT_RE.test(m[1]) ? m[1] : "";
}
/** One file's result, read only when its modified time or size changed since the last read. */
function readOne(abs, rel, io) {
  let st; try { st = io.stat(abs); } catch (e) { return { ok: false, reasons: [`it can't be read (${e.code ?? e.message})`] }; }
  const had = cache.get(abs);
  if (had && had.mtimeMs === st.mtimeMs && had.size === st.size && had.mode === st.mode) return had.r;
  let r; try { r = readUncached(abs, rel, io, st); } catch (e) { return readFailure(e); }
  keep(abs, { mtimeMs: st.mtimeMs, size: st.size, mode: st.mode, r });
  return r;
}
/**
 * One file's result from its lstat, with no cache: the same rules as readOne (a link is never followed). Search's index (press-find.mjs)
 * keeps its own results per day folder, so a whole-archive scan never pushes this week's files out of readOne's cache. Read failures
 * throw: callers say why, but only parse results from bytes actually read may enter a cache.
 */
export function readUncached(abs, rel, io, st) {
  if (typeof st.isSymbolicLink === "function" && st.isSymbolicLink()) throw Object.assign(new Error(LINKED), { code: "ELOOP" });
  // A FIFO, socket or device is never opened (and the read checks again on its descriptor).
  if (typeof st.isFile === "function" && !st.isFile()) throw Object.assign(new Error("it isn't a regular file"), { code: "ENOTFILE" });
  if (st.size > MAX_BYTES) throw Object.assign(new Error(TOO_BIG), { code: "ETOOBIG" });
  const text = io.readFile(abs);
  let r = parsePiece(rel, text, { size: st.size, mtimeMs: st.mtimeMs });
  // A file that breaks a rule may still name its author: kept (a seat address only) so the page can say who can correct it.
  if (!r.ok && text) { const a = authorIn(text); if (a) r = { ...r, author: a }; }
  return r;
}

/** The day folders under the Press folder (newest first), and anything else there, which can't be read. */
export function listDays(dir, io = io0) {
  const e = pressEntries(dir, "", io);
  if (e.why) return { days: [], strays: [], why: e.why };
  const days = [], strays = [];
  for (const x of e.list) {
    if (x.name.startsWith(".")) continue;   // a writer's temporary file
    // The Studio's own copy of its workstreams (press-streams.mjs) lives here on purpose, for a paired Studio to read: never a stray, and
    // never an error line on Home. Only a regular file is that copy: a folder, a link (never followed) or a FIFO by that name is
    // still listed.
    if (x.name === PRESS_FILE && x.file) continue;
    if (realDate(x.name) && x.dir !== false) days.push(x.name);
    else strays.push({ rel: x.name, reasons: ["only day folders (<YYYY-MM-DD>) belong in the Press folder"] });
  }
  return { days: days.sort().reverse(), strays };
}

/**
 * One day's files: every readable version ({ piece } per file, without a post's text) and every file that can't be read.
 * `read` reads one file (readOne, cached here; search's index passes its own, with the same rules).
 * @returns {{ date: string, pieces: any[], broken: { rel: string, reasons: string[] }[], why?: string }}
 */
export function readDay(dir, date, io = io0, read = readOne) {
  const dayDir = path.join(dir, date), pieces = [], broken = [], whys = [];
  const take = (abs, rel) => { const r = read(abs, rel, io); if (r.ok) { const { body, ...p } = r.piece; pieces.push(p); } else broken.push({ rel, reasons: r.reasons, ...(r.author ? { author: r.author } : {}) }); };
  const top = pressEntries(dir, date, io);
  if (top.why) whys.push(top.why);
  for (const x of top.list) {
    if (x.name.startsWith(".")) continue;
    if (x.name === "journals" || x.name === "posts") {
      if (x.dir === false) { broken.push({ rel: `${date}/${x.name}`, reasons: [`${x.name} must be a folder`] }); continue; }
      const sub = pressEntries(dir, `${date}/${x.name}`, io);
      if (sub.why) whys.push(sub.why);
      for (const f of sub.list) {
        if (f.name.startsWith(".")) continue;
        const rel = `${date}/${x.name}/${f.name}`;
        if (f.dir) broken.push({ rel, reasons: ["folders don't belong here"] }); else take(path.join(dayDir, x.name, f.name), rel);
      }
      continue;
    }
    const rel = `${date}/${x.name}`;
    if (x.dir) broken.push({ rel, reasons: ["the only folders in a day are journals/ and posts/"] }); else take(path.join(dayDir, x.name), rel);
  }
  return { date, pieces, broken, ...(whys.length ? { why: whys.join("; ") } : {}) };
}

/**
 * A Press file's whole result (with a post's text), for one piece's page; null when there's no such file. cache: false reads it with the
 * same rules without entering readOne's cache (search's snippets: a page of results never pushes this week's files out).
 */
export function readFile(dir, rel, io = io0, { cache = true } = {}) {
  const where = parsePath(rel);
  if (!where.ok) return null;
  const abs = path.join(dir, ...where.rel.split("/"));
  let st;
  try { st = pressStat(dir, where.rel, io); }
  catch (e) { return e.code === "ENOENT" ? null : { ok: false, reasons: [e.code === "ELOOP" ? e.message : `it can't be read (${e.code ?? e.message})`] }; }
  if (cache) return readOne(abs, where.rel, io);
  try { return readUncached(abs, where.rel, io, st); } catch (e) { return readFailure(e); }
}

// ---- the old JSON editions, as older pieces ----
const olderLink = (p) => `${pieceLink(p)}?older=1`;
/** The days the old editions folder has anything for: daily and welcome editions, team files and workstream editions (names only). */
export function olderDates(dir, io = io0) {
  const out = new Set();
  const files = (d) => entries(d, io).list.filter((x) => !x.dir).map((x) => x.name);
  for (const f of editionFiles(files(dir))) out.add(f.date);
  for (const kind of ["teams", "workstreams"]) for (const sub of entries(path.join(dir, kind), io).list.filter((x) => x.dir !== false)) {
    for (const f of editionFiles(files(path.join(dir, kind, sub.name)))) out.add(f.date);
  }
  return [...out];
}
/** One day's older pieces: { front, journals: Map, posts: Map, broken } each with its edition (for the page) and a Press-shaped summary. */
export function olderDay(dir, date, editions, io = io0, onReadError = null) {
  const out = { front: null, journals: new Map(), posts: new Map(), broken: [] };
  const base = (kind, slug, e, extra) => ({ kind, date, slug, rev: 1, revs: [], author: e.author ?? e.by ?? null, at: e.writtenAt ?? e.at ?? null, atFrom: "header", source: "older", summary: e.standfirst ?? null, needs: [], ...extra });
  for (const e of editions.filter((x) => x.date === date)) {
    if (e.invalid) { out.broken.push({ rel: `briefings/${e.id}.json`, reasons: e.invalid, older: true }); continue; }
    if (e.kind === "daily") out.front = { ...base("front-page", null, e, { title: e.title, drewOn: [] }), edition: e };
    else if (e.kind === "welcome") out.posts.set("welcome", { ...base("post", "welcome", e, { title: e.title, drewOn: [], workstream: null }), edition: e });
  }
  const dg = readDigests(dir, date, { readdir: (d, o) => fs.readdirSync(d, o), ...(onReadError ? { onReadError } : {}) });
  for (const t of dg.teamDigests) {
    const slug = `team-${t.team}`.slice(0, 64);
    if (t.invalid) { out.broken.push({ rel: `briefings/${t.id}.json`, reasons: t.invalid, older: true }); continue; }
    out.posts.set(slug, { ...base("post", slug, t, { title: t.title || t.label || t.team.replace(/-/g, " "), drewOn: [], workstream: t.workstreams?.length === 1 ? t.workstreams[0] : null }), digest: t });
  }
  for (const [ws, e] of Object.entries(dg.workstreamEditions)) {
    if (e.invalid) { out.broken.push({ rel: `briefings/${e.id}.json`, reasons: e.invalid, older: true }); continue; }
    const drewOn = (e.digests ?? []).filter((d) => d.date === date).map((d) => `team-${d.team}`.slice(0, 64));
    out.journals.set(ws, { ...base("journal", ws, e, { title: e.title, drewOn, workstream: ws }), edition: e });
  }
  for (const w of [].concat(dg.why ?? [])) out.broken.push({ rel: "briefings", reasons: [String(w)], older: true });
  return out;
}

// ---- the spine ----
const stamp = (p) => Date.parse(p?.at ?? "") || 0;
const strip = ({ edition, digest, ...p }) => p;
/** A workstream's name for "<name> journal": the registry's, else its id in words ("gift-cards" → "Gift cards"). */
export const streamWords = (id, names) => names?.get?.(id) ?? (String(id).charAt(0).toUpperCase() + String(id).slice(1).replace(/-/g, " "));

/**
 * One day's slots from its Press files and older pieces: { front, journals: [{ piece, posts: [{ piece, alsoIn }] }], other, broken, count }.
 * Each piece carries its link, its readable versions (revs) and, when it displaced an older piece, olderLink.
 */
export function buildDay(date, read, older, names, before = null) {
  const slots = new Map();   // kind/slug -> [pieces by rev]
  for (const p of read.pieces) { const k = `${p.kind}/${p.slug ?? ""}`; if (!slots.has(k)) slots.set(k, []); slots.get(k).push(p); }
  const win = (k) => { const vs = (slots.get(k) ?? []).sort((a, b) => b.rev - a.rev); if (!vs.length) return null;
    return { ...vs[0], source: "press", revs: vs.map((v) => v.rev).sort((a, b) => a - b), link: pieceLink(vs[0]) }; };
  const withOlder = (p, o) => (p && o ? { ...p, olderLink: olderLink(o) } : p ?? (o ? { ...strip(o), link: pieceLink(o) } : null));
  const front = withOlder(win("front-page/"), older?.front ?? null);
  const posts = new Map();
  for (const k of slots.keys()) if (k.startsWith("post/")) posts.set(k.slice(5), win(k));
  for (const [slug, o] of older?.posts ?? []) posts.set(slug, withOlder(posts.get(slug) ?? null, o));
  const jmap = new Map();
  for (const k of slots.keys()) if (k.startsWith("journal/")) jmap.set(k.slice(8), win(k));
  for (const [slug, o] of older?.journals ?? []) jmap.set(slug, withOlder(jmap.get(slug) ?? null, o));
  const jlist = [...jmap.values()].map((p) => ({ ...p, name: `${streamWords(p.slug, names)} journal` })).sort((a, b) => stamp(b) - stamp(a) || a.slug.localeCompare(b.slug));
  // A journal's drewOn names this day's posts by id, and the evening's posts (filed the day before) as <that day>/<id>: `before` is that
  // day's read, so last night's posts nest under the morning's journal too.
  const prev = new Map();
  if (before) for (const p of before.pieces ?? []) if (p.kind === "post") { const k = p.slug; const cur = prev.get(k); if (!cur || cur.rev < p.rev) prev.set(k, p); }
  const postOf = (/** @type {string} */ id) => { if (posts.has(id)) return posts.get(id); const b = dayBeforeId(id, date); const p = b ? prev.get(b.slug) : null;
    return p ? { ...p, source: "press", link: pieceLink(p) } : null; };
  const drawnBy = new Map();   // drewOn id -> journals that drew on it, in the day's order
  for (const j of jlist) for (const id of j.drewOn ?? []) if (postOf(id)) { if (!drawnBy.has(id)) drawnBy.set(id, []); if (!drawnBy.get(id).includes(j)) drawnBy.get(id).push(j); }
  const journals = jlist.map((j) => ({ piece: j, posts: [...new Set(j.drewOn ?? [])].filter((id) => postOf(id)).map((id) => ({
    piece: postOf(id), alsoIn: drawnBy.get(id).filter((x) => x !== j).map((x) => ({ slug: x.slug, name: x.name, link: x.link })) })) }));
  const other = [...posts.values()].filter((p) => !drawnBy.has(p.slug)).sort((a, b) => stamp(b) - stamp(a) || a.slug.localeCompare(b.slug));
  // Every file that can't be read is listed, including an older version next to a readable one.
  const broken = [...read.broken, ...(older?.broken ?? [])];
  return { date, front, journals, other, broken, count: (front ? 1 : 0) + journals.length + posts.size + broken.length, ...(read.why ? { why: read.why } : {}) };
}

/** Where a post sits in a day: the first journal that drew on it (its breadcrumb), and the others ("Also in"). `date`: the post's own day,
 *  when the day read is the next one (a morning's journal drawing on the evening's post). */
export function placeOf(day, slug, date = null) {
  const js = day.journals.filter((j) => j.posts.some((x) => x.piece.slug === slug && (!date || (x.piece.date ?? day.date) === date))).map((j) => j.piece);
  return { journal: js[0] ?? null, alsoIn: js.slice(1) };
}

/**
 * Home's opening piece: the newest day that has any piece, and within that day its front page, else its newest journal, else its newest post.
 * An older day's front page (or an old JSON daily edition) never beats a newer day's post. A day with only
 * files that can't be read has nothing to open. `today` is unused by the rule; it stays for the callers.
 */
export function openingOf(days, today) {
  const has = (d) => !!(d.front || d.journals.length || d.other.length);
  const day = days.filter(Boolean).filter(has).sort((a, b) => (a.date < b.date ? 1 : -1))[0];
  if (!day) return null;
  const newest = (ps) => ps.filter(Boolean).sort((a, b) => stamp(b) - stamp(a))[0] ?? null;
  return (day.front ?? newest(day.journals.map((j) => j.piece)) ?? newest([...day.journals.flatMap((j) => j.posts.map((x) => x.piece)), ...day.other]))?.link ?? null;
}

/**
 * The Press for Home: the folded days, today and this week read at once, plus the days asked for (want: { days: [...] }).
 * cfg: Home's config ({ roots, home }); names: workstream id -> name.
 */
export function readPress(cfg, { today = ownerDay(cfg), want = [], names = new Map(), io = io0, press = null } = {}) {
  const where = press ?? pressDir(cfg);
  const ed = editionsDir(cfg);
  const listed = where.dir ? listDays(where.dir, io) : { days: [], strays: [] };
  const editions = ed.dir ? readEditions(ed.dir).editions : [];
  const olderDays = ed.dir ? olderDates(ed.dir, io) : [];
  const all = [...new Set([...listed.days, ...olderDays])].filter(realDate);
  const groups = foldDays(all, today);
  // want: days (YYYY-MM-DD), a month (YYYY-MM) or "lastweek": all of that group's days are read.
  const wanted = want.flatMap((w) => (realDate(w) ? [w] : groups.find((g) => g.key === w && g.key !== "today" && g.key !== "week")?.dates ?? []));
  const asked = new Set([...(groups.find((g) => g.key === "today")?.dates ?? []), ...(groups.find((g) => g.key === "week")?.dates ?? []), ...wanted]);
  const readOf = (d) => (where.dir && listed.days.includes(d) ? readDay(where.dir, d, io) : null);
  const load = (d) => buildDay(d, readOf(d) ?? { date: d, pieces: [], broken: [] }, ed.dir ? olderDay(ed.dir, d, editions, io) : null, names, readOf(dayBefore(d)));
  const spines = new Map([...asked].filter((d) => all.includes(d)).map((d) => [d, load(d)]));
  let opening = openingOf([...spines.values()], today);
  // Nothing this week: the newest older day opens Home (read now, so its pieces show).
  // (Newest first; a day with only unreadable files has nothing to open, so the next is tried, at most a month of days.)
  for (const d of [...all].sort().reverse().slice(0, 31)) {
    if (opening) break;
    if (!spines.has(d)) spines.set(d, load(d));
    opening = openingOf([spines.get(d)], today);
  }
  // A run of days with nothing published sits among its group's days: { date: its first day, to, empty } (newest first, as the days are).
  const runs = emptyRuns(all, today);
  // A run whose group has no published day still gets its group (e.g. a week with no published day
  // still gets its "Last week" row, and a month with none its month's row).
  const order = (k) => (k === "today" ? 0 : k === "week" ? 1 : k === "lastweek" ? 2 : 3);
  const allGroups = [...groups, ...runs.filter((x) => !groups.some((g) => g.key === x.key)).map((x) => ({ ...foldDays([x.from], today)[0], dates: [] }))]
    .filter((g, i, a) => a.findIndex((y) => y.key === g.key) === i)
    .sort((a, b) => order(a.key) - order(b.key) || (a.key < b.key ? 1 : -1));
  return {
    folder: where.dir ? { root: where.root, path: where.path } : null, why: where.why ?? listed.why ?? null, today,
    groups: allGroups.map((g) => ({ key: g.key, label: g.label, days: [
      ...g.dates.map((d) => ({ date: d, label: dayLabel(d, today), day: spines.get(d) ?? null })),
      ...runs.filter((x) => x.key === g.key).map((x) => ({ date: x.from, to: x.to, label: runLabel(x.from, x.to, today), empty: true, day: null })),
    ].sort((a, b) => (a.date < b.date ? 1 : -1)) })),
    strays: listed.strays, opening,
    has: { front: [...spines.values()].some((d) => d.front), journals: [...spines.values()].some((d) => d.journals.length) },
    empty: all.length === 0,
  };
}

/** One day, built (for a piece's page): null when the day has nothing. */
export function dayOf(cfg, date, { names = new Map(), io = io0 } = {}) {
  if (!realDate(date)) return null;
  const where = pressDir(cfg), ed = editionsDir(cfg);
  const editions = ed.dir ? readEditions(ed.dir).editions : [];
  const read = where.dir ? readDay(where.dir, date, io) : { date, pieces: [], broken: [] };
  const older = ed.dir ? olderDay(ed.dir, date, editions, io) : null;
  const day = buildDay(date, read, older, names, where.dir ? readDay(where.dir, dayBefore(date), io) : null);
  return { day, older, press: where };
}

// ---- the frame ----
// Links come from an allowlist. Every <a>, <area>, <base> and <meta> is read the way a browser's tokenizer reads a start
// tag: any order, quoted or not, "/" between attributes, character references decoded, the first of a repeated attribute winning. Each <a>
// and <area> is then written back in one plain form. Only a link that resolves to one of this Studio's own places gets target="_top" (a
// click moves the Studio page, and its href becomes that path). Every other http(s) or mailto link opens a new tab (rel="noopener
// noreferrer"), and any other link loses its href. A page's own target, rel and ping are dropped. Any <base>, and any
// <meta http-equiv="refresh"> (it would move the frame with no click), are removed. A tag that holds another such tag (in an attribute
// value, or a comment a browser reads differently) becomes text, so however the page is read, no link is left that this didn't write.
const STUDIO_PATH = /^\/(?:home|agents|needs|work|people|files|apps|accounts|settings)(?:[/?#]|$)/;   // the places (web/shell/registry.mjs)
const WS = "\t\n\f\r ";
const lowerAscii = (s) => s.replace(/[A-Z]+/g, (c) => c.toLowerCase());
const NAMED = { amp: "&", AMP: "&", lt: "<", LT: "<", gt: ">", GT: ">", quot: '"', QUOT: '"', apos: "'", colon: ":", sol: "/", Tab: "\t",
  NewLine: "\n", period: ".", num: "#", quest: "?", equals: "=", percnt: "%", commat: "@", lpar: "(", rpar: ")", semi: ";", comma: ",",
  excl: "!", plus: "+", lowbar: "_", nbsp: " " };
/** An attribute value as a browser decodes it (numeric references and the common named ones; any other stays as written). */
export function decodeRefs(v) {
  return String(v).replace(/\0/g, "�").replace(/&(?:#[xX]([0-9a-fA-F]{1,8});?|#([0-9]{1,10});?|([A-Za-z][A-Za-z0-9]{0,31});)/g, (m, hex, dec, name) => {
    if (name !== undefined) return Object.hasOwn(NAMED, name) ? NAMED[name] : m;
    const n = parseInt(hex ?? dec, hex ? 16 : 10);
    return String.fromCodePoint(n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? n : 0xfffd);
  });
}
/** The start tag at s[i] ("<name"): its attributes as a browser's tokenizer reads them and where it ends (just after ">"); -1 at the end of input. */
export function readTag(s, i) {
  const isWs = (c) => WS.includes(c);
  let j = i + 1;
  while (j < s.length && !isWs(s[j]) && s[j] !== "/" && s[j] !== ">") j++;
  const name = lowerAscii(s.slice(i + 1, j)), attrs = [];
  for (;;) {
    while (j < s.length && (isWs(s[j]) || s[j] === "/")) j++;
    if (j >= s.length) return { name, attrs, end: -1 };
    if (s[j] === ">") return { name, attrs, end: j + 1 };
    let k = j + 1;   // the first character starts the name, even "="
    while (k < s.length && !isWs(s[k]) && s[k] !== "/" && s[k] !== ">" && s[k] !== "=") k++;
    const an = lowerAscii(s.slice(j, k));
    j = k;
    while (j < s.length && isWs(s[j])) j++;
    let raw = "";
    if (s[j] === "=") {
      j++;
      while (j < s.length && isWs(s[j])) j++;
      if (s[j] === '"' || s[j] === "'") { const e = s.indexOf(s[j], j + 1); if (e < 0) return { name, attrs, end: -1 }; raw = s.slice(j + 1, e); j = e + 1; }
      else if (s[j] !== ">") { k = j; while (k < s.length && !isWs(s[k]) && s[k] !== ">") k++; raw = s.slice(j, k); j = k; }
    }
    attrs.push({ name: an, raw });
  }
}
const first = (t, name) => t.attrs.find((a) => a.name === name);

// Elements whose text is never read for tags (including xmp, iframe, noembed, noframes, plaintext and template), and void ones.
const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
const RAW = new Set(["script", "style", "textarea", "title", "xmp", "iframe", "noembed", "noframes", "plaintext", "template"]);
/** Where a comment that starts at s[i] ("<!--") ends, as a browser ends it: "<!-->" and "<!--->" at once, else at "-->" or "--!>". -1 when
 *  the input ends inside it. */
function commentEnd(s, i) {
  if (s.startsWith(">", i + 4)) return i + 5;
  if (s.startsWith("->", i + 4)) return i + 6;
  const a = s.indexOf("-->", i + 4), b = s.indexOf("--!>", i + 4);
  return a < 0 && b < 0 ? -1 : a < 0 || (b >= 0 && b < a) ? b + 4 : a + 3;
}
/** A raw-text element: never one that's written self-closing as SVG writes <title/>. */
const isRaw = (t, s) => RAW.has(t.name) && !(t.name === "title" && /\/\s*>$/.test(s.slice(t.at ?? 0, t.end)));
/** Where a raw-text element's text ends: just after its end tag, read as a browser reads one (quotes in it respected); the input's end for
 *  <plaintext> or one never closed. */
function rawEnd(s, t) {
  if (t.name === "plaintext") return { end: s.length, closed: false };
  const close = new RegExp(`</${t.name}(?=[\\t\\n\\f\\r />])`, "gi"); close.lastIndex = t.end;
  const c = close.exec(s); if (!c) return { end: s.length, closed: false };
  const e = readTag(s, c.index).end;
  return e < 0 ? { end: s.length, closed: false } : { end: e, closed: true };
}
/** Real tags only: comments and raw text can contain examples of marks, but those are not elements. */
function* pageTags(s) {
  const re = /<!--|<(\/?)([A-Za-z][^\t\n\f\r />]*)/g;
  for (let m; (m = re.exec(s));) {
    if (m[0] === "<!--") { const e = commentEnd(s, m.index); if (e < 0) break; re.lastIndex = e; continue; }
    const name = lowerAscii(m[2]);
    if (m[1]) { const e = readTag(s, m.index).end; if (e < 0) break; re.lastIndex = e; yield { name, at: m.index, end: e, close: true, attrs: [] }; continue; }
    const t = readTag(s, m.index); if (t.end < 0) break;
    re.lastIndex = t.end;
    let rawTo = t.end, rawClosed = true, raw = false;
    if (isRaw({ ...t, at: m.index }, s)) { const r = rawEnd(s, t); rawTo = r.end; rawClosed = r.closed; re.lastIndex = rawTo; raw = true; }
    yield { ...t, at: m.index, close: false, rawEnd: rawTo, rawClosed, raw };
  }
}

// ---- story marks (press.mjs, "STORY MARKS"): what a front page's Cards view can lift ----
export const STORY_LIMITS = Object.freeze({ stories: 12, briefs: 30, title: 200, summary: 400 });
export const WHY_MAX = 20;
const WS_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
/**
 * A page's story marks, read tag by tag as the frame reads them: { stories: [{ title, summary, workstream, lead }], briefs, band, atRisk,
 * quiet, why: [reasons for every mark left out] }. Pure; it never throws on a page.
 * @param {string} html
 */
export function storyMarks(html) { return marksOf(html).marks; }
/**
 * storyMarks() with where each mark it kept starts (the index of its start tag), for the Cards document: one reading for both, so Cards
 * lifts exactly the marks storyMarks() accepts. at.band, at.atRisk and at.quiet are the first of each (-1 for none).
 * @param {string} html
 */
function marksOf(html) {
  const s = String(html ?? ""), out = { stories: /** @type {any[]} */ ([]), briefs: 0, band: false, atRisk: false, quiet: false, why: /** @type {string[]} */ ([]) };
  const at = { stories: /** @type {number[]} */ ([]), briefs: /** @type {number[]} */ ([]), styles: /** @type {string[]} */ ([]), band: -1, atRisk: -1, quiet: -1 };
  let n = 0, lead = false;
  for (const t of pageTags(s)) {
    if (t.close) continue;
    if (t.name === "style") at.styles.push(s.slice(t.at, t.rawEnd) + (t.rawClosed ? "" : "</style>"));
    if (t.raw) continue;
    if (!t.attrs.some((a) => a.name.startsWith("data-"))) continue;
    const has = (name) => !!first(t, name), val = (name) => decodeRefs(first(t, name)?.raw ?? "").trim();
    if (has("data-band")) { out.band = true; if (at.band < 0) at.band = t.at; }
    if (has("data-at-risk")) { out.atRisk = true; if (at.atRisk < 0) at.atRisk = t.at; }
    if (has("data-quiet")) { out.quiet = true; if (at.quiet < 0) at.quiet = t.at; }
    if (has("data-brief")) {
      const ws = val("data-workstream");
      if (ws && !WS_ID.test(ws)) out.why.push(`a brief's data-workstream "${ws.slice(0, 64)}" isn't a workstream id`);
      else if (out.briefs >= STORY_LIMITS.briefs) out.why.push(`more than ${STORY_LIMITS.briefs} briefs: the rest are left out`);
      else { out.briefs++; at.briefs.push(t.at); }
    }
    if (!has("data-story")) continue;
    n++;
    const title = val("data-title"), summary = val("data-summary"), ws = val("data-workstream"), why = [];
    if (t.name !== "article") why.push(`data-story goes on an <article>, not a <${t.name}>`);
    if (!title) why.push("it has no data-title"); else if (title.length > STORY_LIMITS.title || /[\r\n]/.test(title)) why.push(`its data-title is longer than one line of ${STORY_LIMITS.title} characters`);
    if (!summary) why.push("it has no data-summary"); else if (summary.length > STORY_LIMITS.summary) why.push(`its data-summary is longer than ${STORY_LIMITS.summary} characters`);
    if (ws && !WS_ID.test(ws)) why.push(`its data-workstream "${ws.slice(0, 64)}" isn't a workstream id`);
    if (!why.length && out.stories.length >= STORY_LIMITS.stories) why.push(`more than ${STORY_LIMITS.stories} stories: the rest are left out`);
    if (why.length) { out.why.push(`story ${n}${title ? ` ("${title.slice(0, 60)}")` : ""}: ${why.join("; ")}`); continue; }
    const isLead = has("data-lead") && !lead;
    if (has("data-lead") && lead) out.why.push(`story ${n} ("${title.slice(0, 60)}"): a second data-lead; the first lead stands`);
    lead = lead || isLead;
    out.stories.push({ title, summary, workstream: ws || null, lead: isLead });
    at.stories.push(t.at);
  }
  // At most WHY_MAX reasons, then how many more (20,000 bad marks were 20,000 reasons on every open).
  if (out.why.length > WHY_MAX) out.why = [...out.why.slice(0, WHY_MAX), `and ${out.why.length - WHY_MAX} more`];
  return { marks: out, at };
}

// ---- Cards: a front page laid out as cards, from its story marks (step 3) ----
// Studio builds a new document from the page's own pieces, each cut from the bytes that passed the header rules: the page's <style>
// blocks (its look and charts survive), the band, the At risk line, the lead story full width, the other stories in a grid (each card is
// that <article data-story>'s own HTML), "In brief" (the data-brief items) and the quiet line. Studio adds a header line, a footer per
// card ("<Workstream> journal · <time>", "Read the story →" to that day's journal; none when the story names no workstream or the day has
// no such journal), and one <style> of its own. The document is served like a page: through frameHtml, with FRAME_HEADERS.
// Start tags that close an open <p> (a browser's rule), and the deepest an element's inner stack is followed (deeper opens are counted only).
const P_CLOSERS = new Set(["address", "article", "aside", "blockquote", "details", "dialog", "div", "dl", "fieldset", "figcaption", "figure",
  "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hgroup", "hr", "main", "menu", "nav", "ol", "p", "pre", "section", "table", "ul"]);
const DEPTH_MAX = 256;
/**
 * Where the element whose start tag is at s[i] ends, as a browser ends it: after its matching close tag (nested opens of the same name
 * counted); before a close tag that closes an element around it (its parent ended it); a <p> before a start tag that closes a p; an <li>
 * before the next <li> of its own list. Comments and raw text are skipped; the input's end when it never ends. Linear: the elements opened
 * inside are followed to DEPTH_MAX. A mis-cut stays inside the sandbox.
 * @param {string} s @param {number} i
 */
export function outerEnd(s, i) {
  const t = readTag(s, i);
  if (t.end < 0) return s.length;
  if (VOID.has(t.name)) return t.end;
  if (isRaw({ ...t, at: i }, s)) return rawEnd(s, t).end;
  const re = /<!--|<(\/?)([A-Za-z][^\t\n\f\r />]*)/g;
  re.lastIndex = t.end;
  const inner = [];   // names opened inside the element, innermost last
  let deep = 0;       // opens past DEPTH_MAX, followed by count only
  for (let m; (m = re.exec(s));) {
    if (m[0] === "<!--") { const e = commentEnd(s, m.index); if (e < 0) return s.length; re.lastIndex = e; continue; }
    const name = lowerAscii(m[2]);
    const st = readTag(s, m.index);
    if (st.end < 0) return s.length;
    re.lastIndex = st.end;
    if (m[1]) {
      if (deep) { deep--; continue; }
      const k = inner.lastIndexOf(name);
      if (k >= 0) { inner.length = k; continue; }   // closes something opened inside (and anything it implied closed)
      if (name === t.name) return st.end;          // its own close
      return m.index;                               // closes an element around it: its parent ended it
    }
    if (t.name === "p" && P_CLOSERS.has(name)) return m.index;
    if (t.name === "li" && name === "li" && !inner.some((x) => x === "ul" || x === "ol")) return m.index;
    if (isRaw({ ...st, at: m.index }, s)) { re.lastIndex = rawEnd(s, st).end; continue; }
    if (VOID.has(name)) continue;
    // Every other open is followed, an SVG <path/> too: a close tag found deeper in the stack ends everything above it, so a self-closed one
    // costs nothing, while an HTML <div/> (which a browser opens) must be there for its </div>.
    if (inner.length < DEPTH_MAX) inner.push(name); else deep++;
  }
  return s.length;
}

/** The source ancestry shared by every lifted mark. Keep its colour/font context; Cards supplies the layout. */
// Containers whose opening tag Cards keeps around its layout (their colour and font reach the cards); anything else in the chain (an <a href>,
// an <iframe srcdoc>, a form) is left out. The stack followed is CHAIN_MAX deep; deeper opens are counted only, so a page of unmatched
// closes stays linear (20,000 took 1.6 s, quadratic).
const KEEP = new Set(["div", "main", "section", "article", "aside", "header", "footer", "nav", "figure", "blockquote", "span", "center", "font"]);
const CHAIN_MAX = 32;
function cardsContext(s, points) {
  const wanted = new Set(points), paths = [], stack = [];
  let body = null, deep = 0;
  for (const t of pageTags(s)) {
    if (t.close) {
      if (deep) { deep--; continue; }
      const i = stack.findLastIndex((x) => x.name === t.name); if (i >= 0) stack.length = i; continue;
    }
    if (t.name === "body") body ??= t;
    if (wanted.has(t.at)) paths.push(deep ? null : [...stack]);
    if (VOID.has(t.name) || t.raw || t.name === "body" || t.name === "html" || t.name === "head") { if (paths.length === wanted.size) break; continue; }
    if (stack.length < CHAIN_MAX) stack.push(t); else deep++;
    if (paths.length === wanted.size) break;
  }
  const known = paths.filter(Boolean);
  const common = known.length === paths.length ? known[0]?.filter((t, i) => known.every((p) => p[i]?.at === t.at)) ?? [] : [];
  const chain = common.filter((t) => KEEP.has(t.name));
  const opening = t => { const raw = s.slice(t.at, t.end), i = t.name.length + 1; return raw.slice(0, i) + " data-orp-keep" + raw.slice(i); };
  return { body: body ? opening(body) : "<body data-orp-keep>", before: chain.map(opening).join(""), after: [...chain].reverse().map(t => `</${t.name}>`).join("") };
}

/** Studio's words in the Cards document. */
export const CWORDS = Object.freeze({
  head: (/** @type {number} */ stories, /** @type {number} */ briefs, /** @type {string} */ who) =>
    `${stories} ${stories === 1 ? "story" : "stories"}${briefs ? ` and ${briefs} ${briefs === 1 ? "brief" : "briefs"}` : ""}, pulled from ${who}'s front page`,
  inBrief: "In brief",
  readStory: "Read the story →",
});
const DAYS_LONG = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const esc = (v) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
/** "Thursday 3 December" (with the year when it isn't this year's). */
const longDay = (d, today) => { const t = utc(d); return `${DAYS_LONG[t.getUTCDay()]} ${t.getUTCDate()} ${MONTHS_LONG[t.getUTCMonth()]}${today && d.slice(0, 4) !== today.slice(0, 4) ? ` ${d.slice(0, 4)}` : ""}`; };
/** A time in Studio's clock, as the piece bar's Made by reads it ("6:10 AM"; "2 Dec, 11:40 PM" when it isn't the page's own day, with the
 *  year when that differs), in a zone (else this machine's). */
export function clockAt(iso, date, tz = null) {
  const t = Date.parse(iso ?? "");
  if (!Number.isFinite(t)) return "";
  const time = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", hour12: true, ...(tz ? { timeZone: tz } : {}) }).format(t).replace(/\u202f/g, " ");
  const day = localDay(new Date(t), tz);
  if (day === date) return time;
  const u = utc(day);
  return `${u.getUTCDate()} ${MONTHS[u.getUTCMonth()]}${day.slice(0, 4) !== String(date).slice(0, 4) ? ` ${day.slice(0, 4)}` : ""}, ${time}`;
}
/** Studio's own card styles: drawn from the page's own colour (currentColor), never a sheet of their own. A lifted band, At risk or quiet
 *  line drops its own outer margins (Studio spaces them; "!important" outranks a style="" margin written for the page's layout). */
const CARDS_CSS = `[data-orp-keep]{display:block!important;grid-template:none!important;grid-auto-flow:row!important;flex:none!important;columns:auto!important;gap:0!important;width:auto!important;max-width:none!important;min-width:0!important;height:auto!important;max-height:none!important;min-height:0!important;position:static!important;inset:auto!important;float:none!important;margin:0!important;padding:0!important}
.orp-cards{box-sizing:border-box;max-width:1120px;min-height:100vh;overflow-wrap:anywhere;margin:0 auto;padding:28px 32px 48px}
.orp-cards *,.orp-cards *::before,.orp-cards *::after{box-sizing:border-box}
.orp-head{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 14px;margin:0 0 18px}
.orp-head h1{margin:0;font-size:28px;line-height:1.2;letter-spacing:-.01em}
.orp-head p{margin:0;opacity:.72;font-size:14px}
.orp-top{margin:0 0 16px}
.orp-top>*,.orp-quiet>*{margin-top:0!important;margin-bottom:0!important}
.orp-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}
.orp-card{display:flex;flex-direction:column;min-width:0;padding:20px 22px;border:1px solid color-mix(in srgb,currentColor 18%,transparent);border-radius:8px;background:color-mix(in srgb,currentColor 3%,transparent)}
.orp-card>article{flex:1 1 auto;min-width:0;max-width:none;margin:0}
.orp-card img,.orp-card svg{max-width:100%}
.orp-lead{grid-column:1/-1}
.orp-foot{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:6px 16px;margin-top:auto;padding-top:12px;border-top:1px solid color-mix(in srgb,currentColor 14%,transparent);font-size:13px}
.orp-card>article+.orp-foot{margin-top:16px}
.orp-foot span{opacity:.72}
.orp-briefs h2{margin:0 0 6px;font-size:20px;line-height:1.3}
.orp-brief{padding:10px 0;border-top:1px solid color-mix(in srgb,currentColor 12%,transparent)}
.orp-brief>*{margin:0}
.orp-brief>li{list-style:none}
.orp-quiet{margin-top:16px;padding:12px 18px}
.orp-quiet-first{margin-top:0;margin-bottom:16px}
@media (max-width:640px){.orp-cards{padding:20px 16px 36px}.orp-grid{grid-template-columns:minmax(0,1fr)}.orp-card{padding:16px}}`;

/**
 * A front page's Cards document, from its story marks; null when it marks no story (the page opens as Page only). Pure.
 * @param {string} html the page's checked bytes
 * @param {{ date: string, author: string, journals?: Map<string, { name: string, at: string | null, link: string }>, tz?: string | null, today?: string }} o
 *   journals: that day's journals by workstream (the spine's), for each card's footer; tz: the zone its times are shown in
 */
export function cardsHtml(html, { date, author, journals = new Map(), tz = null, today = "" }) {
  const s = String(html ?? ""), { marks, at } = marksOf(s);
  if (!marks.stories.length) return null;
  const range = (i) => [i, outerEnd(s, i)];
  // A story inside a story already lifted is shown in that card, not again; so is a brief inside one.
  const taken = [], inTaken = (i) => taken.some(([a, b]) => i >= a && i < b);
  const stories = [], points = [];
  marks.stories.forEach((st, k) => { const i = at.stories[k]; if (inTaken(i)) return; const r = range(i); taken.push(r); points.push(i); stories.push({ ...st, html: s.slice(...r) }); });
  // Every lifted range is taken, so nothing marked inside one is lifted again (1 MB became 18 MB).
  const lift = (i) => { const r = range(i); taken.push(r); points.push(i); return s.slice(...r); };
  const briefs = at.briefs.filter((i) => !inTaken(i)).map(lift);
  const one = (i) => (i >= 0 && !inTaken(i) ? lift(i) : "");
  const card = (st) => {
    const j = st.workstream ? journals.get(st.workstream) : null, when = j ? clockAt(j.at, date, tz) : "";
    const foot = j ? `<footer class="orp-foot"><span>${esc(j.name)}${when ? ` · ${esc(when)}` : ""}</span><a href="${esc(j.link)}">${esc(CWORDS.readStory)}</a></footer>` : "";
    return `<div class="orp-card${st.lead ? " orp-lead" : ""}">${st.html}${foot}</div>`;
  };
  const lead = stories.find((x) => x.lead);
  const styles = at.styles;
  // The page's own colour scheme: the page's own meta when it has one, else the one frameHtml would give the page.
  const metas = [...s.matchAll(/<meta(?=[\t\n\f\r />])/gi)].map((m) => readTag(s, m.index)).filter((t) => t.end > 0 && lowerAscii(decodeRefs(first(t, "name")?.raw ?? "").trim()) === "color-scheme");
  const scheme = metas.length ? decodeRefs(first(metas[0], "content")?.raw ?? "") : schemeOf(s);
  const quietFirst = at.quiet >= 0 && at.stories.length > 0 && at.quiet < Math.min(...at.stories);
  const band = one(at.band), risk = one(at.atRisk), quiet = one(at.quiet);
  const context = cardsContext(s, points);
  const doc = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="color-scheme" content="${esc(scheme)}">${styles.join("")}<style>${CARDS_CSS}</style></head>${context.body}${context.before}<div class="orp-cards">`
    + `<header class="orp-head"><h1>${esc(longDay(date, today))}</h1><p>${esc(CWORDS.head(stories.length, briefs.length, String(author ?? "").split("@")[0]))}</p></header>`
    + (band ? `<div class="orp-top">${band}</div>` : "") + (risk ? `<div class="orp-top">${risk}</div>` : "")
    // A quiet line that OPENS the page (before its first story, e.g. 'A quiet night: …') is
    // the page's first thing, so in Cards it comes first too, under the band; one after the stories stays last.
    + (quiet && quietFirst ? `<div class="orp-card orp-quiet orp-quiet-first">${quiet}</div>` : "")
    + `<div class="orp-grid">${lead ? card(lead) : ""}${stories.filter((x) => x !== lead).map(card).join("")}${
      briefs.length ? `<section class="orp-card orp-briefs"><h2>${esc(CWORDS.inBrief)}</h2>${briefs.map((b) => `<div class="orp-brief">${b}</div>`).join("")}</section>` : ""}</div>`
    + (quiet && !quietFirst ? `<div class="orp-card orp-quiet">${quiet}</div>` : "")
    + `</div>${context.after}</body></html>`;
  // Never much bigger than the page itself: past CARDS_GROWTH times its size (plus room for Studio's own), it opens as Page only.
  return doc.length > s.length * CARDS_GROWTH + 64 * 1024 ? null : doc;
}
export const CARDS_GROWTH = 2;
const attrText = (v) => String(v).replace(/&/g, "&amp;").replace(/"/g, "&quot;");
/** Where a link goes: { studio, href } for a place in this Studio or an http(s)/mailto link; null for anything else. */
function linkTo(v, base, back = "") {
  let u; try { u = new URL(v, base); } catch { return null; }
  const web = u.protocol === "http:" || u.protocol === "https:";
  if (web && u.host === base.host && STUDIO_PATH.test(u.pathname)) {
    if (/^\/home(?:\/|$)/.test(u.pathname)) {
      const keep = findParams(parseFind(Object.fromEntries(base.searchParams)));
      for (const [k, value] of Object.entries(keep)) if (value && !u.searchParams.has(k)) u.searchParams.set(k, value);
    } else if (back && !u.searchParams.has("back")) u.searchParams.set("back", back);   // "← Back to <piece>" on the page it opens (web/shell/back.mjs)
    return { studio: true, href: u.pathname + u.search + u.hash };
  }
  return web || u.protocol === "mailto:" ? { studio: false, href: v } : null;
}
function linkTag(t, base, back = "") {
  const seen = new Set(), out = [];
  let hrefs = 0, studio = 0;
  for (const a of t.attrs) {
    if (seen.has(a.name)) continue;   // a browser keeps the first of a repeated attribute
    seen.add(a.name);
    if (a.name === "target" || a.name === "rel" || a.name === "ping") continue;
    if (a.name === "href" || a.name === "xlink:href") {
      const to = linkTo(decodeRefs(a.raw), base, back);
      if (!to) continue;
      hrefs++; if (to.studio) studio++;
      out.push(` ${a.name}="${attrText(to.href)}"`);
      continue;
    }
    out.push(` ${a.name}="${a.raw.replace(/"/g, "&quot;")}"`);   // as written: its references decode as they did
  }
  return `<${t.name}${out.join("")}${hrefs && studio === hrefs ? ' target="_top"' : ' target="_blank" rel="noopener noreferrer"'}>`;
}
/** A background (or background-color) declaration, after a selector's "{", a ";" or the start of a declaration list. */
const BG_DECL = /(?:^|[\s;{])background(?:-color)?\s*:/i;
/** Whether a page sets a background anywhere: in a <style> block or a style="" attribute (CSS comments and character references read through). */
export function setsBackground(html) {
  const s = String(html ?? ""), css = (v) => BG_DECL.test(v.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, " "));
  for (const m of s.matchAll(/<style\b[^>]*>([\s\S]*?)(?:<\/style\s*>|$)/gi)) if (css(m[1])) return true;
  for (const m of s.matchAll(/[\s"'/]style\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) if (css(decodeRefs(m[1] ?? m[2] ?? m[3] ?? ""))) return true;
  return false;
}
const COLOR_DECL = /(?:^|[\s;{])color\s*:/i;
/** Whether a page sets any colour of its own: a `color:` declaration in a <style> or a style attribute, or an old colour attribute
 *  (bgcolor, <font color>, <body text|link>). @param {string} html */
export function setsColor(html) {
  const s = String(html ?? ""), css = (v) => COLOR_DECL.test(v.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, " "));
  for (const m of s.matchAll(/<style\b[^>]*>([\s\S]*?)(?:<\/style\s*>|$)/gi)) if (css(m[1])) return true;
  for (const m of s.matchAll(/[\s"'/]style\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) if (css(decodeRefs(m[1] ?? m[2] ?? m[3] ?? ""))) return true;
  return /<(?:[a-z][\w-]*)\b[^>]*\s(?:bgcolor|color|text|link|vlink|alink)\s*=/i.test(s);
}
/**
 * The scheme a page is given when it names none (the front page read white in dark mode). A page that sets a background
 * anywhere gets "light dark": the frame's canvas follows Studio's scheme around it. A page that sets no colour at all gets "light dark" too:
 * the browser's own text and canvas then follow Studio's scheme, light on dark in a dark Studio, dark on light in a light one (the frame
 * element takes Studio's scheme, home.css .press-frame). Only a page that sets text colours but no background gets "light", so its dark ink
 * keeps the white canvas it was written for. @param {string} html @returns {"light dark" | "light"}
 */
export const schemeOf = (html) => (setsBackground(html) || !setsColor(html) ? "light dark" : "light");
/**
 * A page's bytes for the frame (the rules above), with <base target="_blank"> and a colour scheme put first (schemeOf): a page that sets a
 * background, or no colour at all, follows Studio's scheme; one that sets only its ink gets "light". A page that declares its own
 * color-scheme meta keeps it.
 * Nothing is added that runs.
 * @param {string} html @param {string} host this Studio's own host @param {string} [at] the frame's own path (relative links resolve from it)
 */
export function frameHtml(html, host = "", at = "/", back = "") {
  const s = String(html ?? "");
  let base; try { base = new URL(at, `http://${host || "studio.invalid"}`); } catch { base = new URL("http://studio.invalid/"); }
  const tags = [], re = /<(?:a|area|base|meta)(?=[\t\n\f\r />])/gi;
  for (let m; (m = re.exec(s));) { const t = readTag(s, m.index); tags.push({ at: m.index, ...t }); if (t.end < 0) break; }
  let out = "", from = 0, scheme = false;
  for (let n = 0; n < tags.length; n++) {
    const t = tags[n], next = tags[n + 1];
    out += s.slice(from, t.at);
    if (t.end < 0) { from = s.length; break; }   // a tag the input ends inside: a browser drops it and the rest
    if (next && next.at < t.end) { out += "&lt;"; from = t.at + 1; continue; }   // it holds another such tag: text
    from = t.end;
    if (t.name === "base") continue;
    if (t.name === "meta") {
      const eq = first(t, "http-equiv");
      if (eq && lowerAscii(decodeRefs(eq.raw).replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, "")) === "refresh") continue;
      if (lowerAscii(decodeRefs(first(t, "name")?.raw ?? "").trim()) === "color-scheme") scheme = true;
      out += s.slice(t.at, t.end);
      continue;
    }
    out += linkTag(t, base, back);
  }
  out += s.slice(from);
  const head = `<base target="_blank">${scheme ? "" : `<meta name="color-scheme" content="${schemeOf(s)}">`}`;
  // First in the document, after any doctype (and the comments and spaces before it): never inside a comment that looks like a head.
  const lead = /^(?:\s|<!--[\s\S]*?-->|<!doctype\b[^>]*>)*/i.exec(out)?.[0] ?? "";
  return lead + head + out.slice(lead.length);
}
/** Whether a page brings any styling of its own (a <style> element or a style attribute). */
export const styled = (/** @type {string} */ s) => {
  // Read tag by tag as the frame reads the page (pageTags): a comment, a script's JSON header or a title that mentions "<style>" or
  // " style=" is text, not an element, so it isn't styling.
  for (const t of pageTags(String(s ?? ""))) if (!t.close && (t.name === "style" || t.attrs.some((a) => a.name === "style"))) return true;
  return false;
};
/**
 * A page that brings no styling at all (an agent's journal written as plain HTML) gets a quiet reading style, the starter front page's
 * type at a reading measure, instead of the browser's default serif at full width with default blue links. Colours stay the reader's
 * own (Canvas / CanvasText) apart from links; a page with any CSS of its own is shown exactly as written.
 */
export const READER_CSS = 'body{margin:0 auto;max-width:44rem;padding:32px 28px 56px;font:17px/1.6 "Iowan Old Style","Palatino Linotype",Palatino,Georgia,ui-serif,serif}'
  + "h1{font-size:32px;line-height:1.15;letter-spacing:-.01em;margin:0 0 20px}h2{font-size:22px;line-height:1.25;margin:28px 0 8px}h3{font-size:18px;margin:24px 0 8px}"
  + "p,ul,ol{margin:0 0 14px}li{margin:4px 0}a{color:#9a4516;text-underline-offset:2px;text-decoration-thickness:1px}"
  + "@media (prefers-color-scheme:dark){a{color:#f2b07e}}@media (max-width:600px){body{padding:20px 16px 40px;font-size:16px}h1{font-size:26px}}";
/** The frame's page with READER_CSS first when the page brings no styling (after frameHtml, so its safety rules are untouched). */
export const withReader = (/** @type {string} */ framed, /** @type {string} */ original) => {
  if (styled(original)) return framed;
  const lead = /^(?:\s|<!--[\s\S]*?-->|<!doctype\b[^>]*>)*/i.exec(framed)?.[0] ?? "";
  return `${lead}<style>${READER_CSS}</style>${framed.slice(lead.length)}`;
};
/** The frame route's headers: the page is sandboxed even when opened directly (no scripts, no Studio origin, nothing loaded from outside). */
export const FRAME_CSP = "sandbox allow-top-navigation-by-user-activation allow-popups allow-popups-to-escape-sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:";
export const FRAME_HEADERS = Object.freeze({ "content-type": "text/html; charset=utf-8", "content-security-policy": FRAME_CSP, "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "cache-control": "private, no-cache" });
/** The frame element's own sandbox: the same allowances, never scripts or the same origin. */
export const FRAME_SANDBOX = "allow-top-navigation-by-user-activation allow-popups allow-popups-to-escape-sandbox";
