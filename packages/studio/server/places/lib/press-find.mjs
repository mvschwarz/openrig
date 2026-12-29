// Finding things in the Press: search, the Kind / Workstream / Author filters and their live counts.
// One search box and three filters.
//
// THE INDEX. Studio keeps a small index per day folder: one entry per piece (the winning version of each slot, as the spine shows it),
// holding its header (kind, date, title, summary, author, workstream, when), a lowercased haystack of the header's words and the
// workstream's name, and, for a post, its Markdown text, lowercased and kept once (the entry and the day's file record share it). A front page or a journal is searched by its header only (its HTML is never
// held). The old JSON editions on a day are entries too, by their header.
// What rebuilds it: every look at the folder lists each day and lstats each file (step 1's rule: modified time and size). A day whose
// files all match what was seen before keeps its entries untouched; a day with a new, changed or removed file re-reads only the changed
// files and rebuilds only that day's entries. Within FRESH_MS of the last look, a search reuses it, so typing never stats the folder per
// key. The newest DAYS_MAX day folders are searched; when there are more, the answer says so.
//
// A SEARCH is every word of the query found somewhere in a piece (titles, text, an author or a workstream). The filters combine with it
// (all must match). Each count is what that chip would show with the other filters kept: a count Studio couldn't read whole (a folder
// that couldn't be listed, or more days than are searched) is marked partial, and Home shows it as "n+", or "?" for a 0, never a sure 0.
// Results are grouped by day, newest day first; within a day in the order they were written. At most `limit` (PAGE by
// default) come back, with how many more there are, never silently cut. The spine's pieces are bounded the same way: at most `limit`
// across its days, and a day that holds more says how many more. A post found by its text gets a snippet; at most
// SNIPPETS_MAX per answer, read without entering the reader's file cache. Words and haystacks are compared in Unicode NFC, lowercased.
import path from "node:path";
import { realDate, pressDir, dayBefore } from "./press.mjs";
import { listDays, readDay, readUncached, readFailure, readFile, buildDay, olderDay, dayLabel, foldDays, localDay, ownerDay, PRESS_IO } from "./press-read.mjs";
import { editionsDir, readEditions, FILE as EDITION_FILE } from "./briefing.mjs";

export const DAYS_MAX = 400;
export const FRESH_MS = 2000;
export const PAGE = 50;
export const PAGE_MAX = 1000;
/** Post text the index keeps, newest days first. Older days are searched by their headers only, and a search says so. */
export const TEXT_BYTES_MAX = 32 * 1024 * 1024;
export const WORDS_MAX = 8;
export const SNIPPETS_MAX = 100;
export const SPINE_DAYS = 8;
const KIND_ORDER = { "front-page": 0, journal: 1, post: 2 };

// ---- the index ----
// days: date -> { sig, files: Map<rel, { mtimeMs, size, r, text }>, read }   (a day folder's files as last seen)
// older: date -> { sig, older }                                              (that day's old JSON editions as last seen)
// built: date -> { key, entries, why }                                       (the day's entries, rebuilt only when key changes)
const state = { where: "", at: 0, last: null, days: new Map(), older: new Map(), built: new Map() };
export function _resetFindIndex() { state.where = ""; state.at = 0; state.last = null; state.days.clear(); state.older.clear(); state.built.clear(); }
/** How many times a day's entries were built and files were read, since the last reset (tests: what a change rebuilds). */
export const findStats = { built: [], read: [] };
export const STATS_MAX = 2000;   // kept bounded: a file that stays unreadable is noted on every search
const note = (arr, x) => { arr.push(x); if (arr.length > STATS_MAX) arr.splice(0, arr.length - STATS_MAX); };

// One comparison form for the query's words and every haystack: NFC, then lowercase ("é" typed as e + ◌́ finds "é").
const lower = (s) => String(s ?? "").normalize("NFC").toLowerCase();
const plain = (md) => String(md ?? "").replace(/\s+/g, " ").trim();

/** A day's post text kept, and dropped for the byte cap (characters). */
const textSizes = (rec) => { let text = 0, dropped = 0; for (const f of rec.files.values()) { text += f.text?.length ?? 0; dropped += f.droppedSize ?? 0; } return { text, dropped }; };
/** One day folder's files, re-reading only what changed; returns its signature and the read (readDay's shape). */
function scanDay(dir, date, io) {
  const prev = state.days.get(date), files = new Map(), sig = [], unread = [];
  const failed = (rel, e) => {
    const r = readFailure(e);
    sig.push(`${rel}\t!${e.code ?? "read"}`);
    unread.push(`${rel}: ${r.reasons.join("; ")}`);
    return r;
  };
  const read = (abs, rel, io2) => {
    let st; try { st = io2.stat(abs); } catch (e) { return failed(rel, e); }
    sig.push(`${rel}\t${st.mtimeMs}\t${st.size}\t${st.mode ?? ""}`);
    const had = prev?.files.get(rel);
    if (had && had.mtimeMs === st.mtimeMs && had.size === st.size && had.mode === st.mode) { files.set(rel, had); return had.r; }
    note(findStats.read, rel);
    let r; try { r = readUncached(abs, rel, io2, st); } catch (e) { return failed(rel, e); }
    // A post's text is kept once, lowercased, for search; the result itself is kept without it.
    const text = r.ok && r.piece.kind === "post" ? lower(plain(r.piece.body)) : null;
    const kept = r.ok ? { ...r, piece: { ...r.piece, body: null } } : r;
    files.set(rel, { mtimeMs: st.mtimeMs, size: st.size, mode: st.mode, r: kept, text });
    return kept;
  };
  const got = readDay(dir, date, io, read);
  if (unread.length) got.why = [got.why, ...unread].filter(Boolean).join("; ");
  const rec = { sig: sig.sort().join("\n") + (got.why ? `\n?${got.why}` : ""), files, read: got };
  state.days.set(date, rec);
  return rec;
}

/** Per day, a signature of its old JSON edition files (daily and welcome, teams/<t>/, workstreams/<w>/), from names and lstat only. */
function olderSigs(dir, io) {
  const out = new Map(), whys = [];
  const add = (d, s) => out.set(d, (out.get(d) ? `${out.get(d)}\n` : "") + s);
  const list = (d) => { try { return io.readdir(d).map((e) => (typeof e === "string" ? { name: e, dir: null } : { name: e.name, dir: e.isDirectory() })); }
    catch (e) { if (e.code !== "ENOENT") whys.push(`${path.basename(d)}/ can't be read (${e.code ?? e.message})`); return []; } };
  const files = (d, prefix) => { for (const f of list(d)) { const m = EDITION_FILE.exec(f.name); if (!m || f.dir || !realDate(m[1])) continue;
    let s; try { const st = io.stat(path.join(d, f.name)); s = `${st.mtimeMs}\t${st.size}\t${st.mode ?? ""}`; } catch (e) { s = `!${e.code ?? ""}`; }
    add(m[1], `${prefix}${f.name}\t${s}`); } };
  files(dir, "");
  for (const kind of ["teams", "workstreams"]) for (const sub of list(path.join(dir, kind)).filter((x) => x.dir !== false)) files(path.join(dir, kind, sub.name), `${kind}/${sub.name}/`);
  return { sigs: out, whys };
}

/** One entry per piece of a built day, each with its haystack. names: workstream id -> name. texts: rel -> a post's lowercased text. */
export function entriesOf(day, names, texts = new Map()) {
  const out = [], structured = !!(day.front || day.journals.length);
  const wsName = (id) => names?.get?.(id) ?? null;
  const entry = (p, extra) => {
    const ws = extra.ws ?? [];
    const hay = [p.title, p.summary, p.author, ...ws, ...ws.map(wsName), extra.name].filter(Boolean).map(lower).join("\n");
    const text = p.rel ? texts.get(p.rel) ?? null : null;
    return { date: day.date, kind: p.kind, slug: p.slug ?? null, link: p.link, title: p.title ?? "", summary: p.summary ?? null, author: p.author ?? null, at: p.at ?? null,
      source: p.source ?? "press", rel: p.rel ?? null, ws, name: extra.name ?? null, journals: extra.journals ?? [], structured, hay, text };
  };
  if (day.front) out.push(entry(day.front, { ws: [] }));
  for (const j of day.journals) out.push(entry(j.piece, { ws: [j.piece.slug], name: j.piece.name }));
  // This day's own posts only: a morning journal also nests the evening's posts (the day before's), and those are that day's entries
  // (indexPress ties them to this journal, ties below).
  const own = (/** @type {any} */ p) => (p.date ?? day.date) === day.date;
  const posts = new Map();
  for (const j of day.journals) for (const x of j.posts) if (own(x.piece) && !posts.has(x.piece.slug)) posts.set(x.piece.slug, x.piece);
  for (const p of day.other) if (!posts.has(p.slug)) posts.set(p.slug, p);
  for (const p of posts.values()) {
    // A post belongs to its own workstreams and to each workstream whose journal drew on it (it's part of that journal's story).
    const journals = day.journals.filter((j) => j.posts.some((x) => x.piece.slug === p.slug && own(x.piece))).map((j) => ({ slug: j.piece.slug, name: j.piece.name, link: j.piece.link }));
    const ws = [...new Set([...(p.workstreams ?? [p.workstream]), ...journals.map((j) => j.slug)].filter(Boolean))];
    out.push(entry(p, { ws, journals }));
  }
  return out;
}
/** The day before's posts a day's journals drew on: [{ date, slug, journal: { slug, name, link } }] (indexPress adds them to those posts). */
export function tiesOf(day) {
  return day.journals.flatMap((j) => j.posts.filter((x) => (x.piece.date ?? day.date) !== day.date).map((x) => ({ date: x.piece.date, slug: x.piece.slug, journal: { slug: j.piece.slug, name: j.piece.name, link: j.piece.link } })));
}

/**
 * The whole index: every searched day's entries, newest day first. Reuses the last look within FRESH_MS (fresh: 0 always looks again).
 * @returns {{ entries: any[], dates: string[], whys: { date: string | null, why: string }[], broken: number, bounded: { days: number, of: number } | null, why: string | null }}
 */
export function indexPress(cfg, { names = new Map(), io = PRESS_IO, now = Date.now(), fresh = FRESH_MS, daysMax = DAYS_MAX, textMax = TEXT_BYTES_MAX } = {}) {
  const where = pressDir(cfg), ed = editionsDir(cfg);
  const key = `${where.dir ?? ""}\n${ed.dir ?? ""}`;
  if (state.where !== key) { _resetFindIndex(); state.where = key; }
  const namesKey = JSON.stringify([...names]);
  if (state.last && now >= state.at && now - state.at < fresh && state.last.namesKey === namesKey) return state.last.index;
  const listed = where.dir ? listDays(where.dir, io) : { days: [], strays: [] };
  const os = ed.dir ? olderSigs(ed.dir, io) : { sigs: new Map(), whys: [] };
  const all = [...new Set([...listed.days, ...os.sigs.keys()])].filter(realDate).sort().reverse();
  const dates = all.slice(0, daysMax);
  const whys = [...(listed.why ? [{ date: null, why: listed.why }] : []), ...os.whys.map((w) => ({ date: null, why: w }))];
  const entries = [], textless = [], ties = []; let broken = 0, textBytes = 0;
  for (const d of dates) {
    // Post text is kept newest day first, up to TEXT_BYTES_MAX; past it, a day keeps its headers only (searched by title, summary, author
    // and workstream) and its text is let go. Each file keeps the size it dropped, so a day is read again only once there's room for it.
    const was = state.days.get(d);
    if (was) { const z = textSizes(was); if (z.dropped && textBytes + z.text + z.dropped <= textMax) state.days.delete(d); }
    const rec = where.dir && listed.days.includes(d) ? scanDay(where.dir, d, io) : { sig: "", files: new Map(), read: { date: d, pieces: [], broken: [] } };
    // The day before's read: this day's journals may nest its evening posts (drewOn <that day>/<id>).
    const prevDay = dayBefore(d), prev = where.dir && listed.days.includes(prevDay) ? scanDay(where.dir, prevDay, io) : null;
    const z = textSizes(rec), dayText = z.text + z.dropped;
    const keepText = !z.dropped && textBytes + dayText <= textMax;
    if (keepText) textBytes += dayText;
    else { for (const f of rec.files.values()) if (f.text) { f.droppedSize = f.text.length; f.text = null; } if (dayText) textless.push(d); }
    if (!listed.days.includes(d)) state.days.delete(d);
    const osig = os.sigs.get(d) ?? "";
    let older = state.older.get(d);
    if (ed.dir && osig && (!older || older.sig !== osig)) {
      const unread = [];
      // The editions folder itself is named by its own name (path.relative gives "" for it).
      const onReadError = ({ file, error }) => unread.push(`${path.relative(ed.dir, file) || `${path.basename(ed.dir)}/`}: ${readFailure(error).reasons.join("; ")}`);
      // A legacy day's failure must be retried too. Only that day's root editions are read, not every other day's history.
      const daily = readEditions(ed.dir, { readdir: folder => io.readdir(folder).map(x => typeof x === "string" ? x : x.name).filter(n => n.startsWith(`${d}-r`)), onReadError });
      if (daily.why) unread.push(daily.why);
      older = { sig: osig, older: olderDay(ed.dir, d, daily.editions, io, onReadError), why: unread.join("; ") || null };
      if (older.why) state.older.delete(d); else state.older.set(d, older);
    } else if (!osig) { state.older.delete(d); older = undefined; }
    const bkey = `${rec.sig}\0${prev?.sig ?? ""}\0${osig}\0${older?.why ?? ""}\0${namesKey}\0${keepText ? "text" : "headers"}`;
    let b = state.built.get(d);
    if (!b || b.key !== bkey) {
      note(findStats.built, d);
      const day = buildDay(d, rec.read, older?.older ?? null, names, prev?.read ?? null);
      const texts = new Map([...rec.files].filter(([, f]) => f.text).map(([rel, f]) => [rel, f.text]));
      b = { key: bkey, entries: entriesOf(day, names, texts), ties: tiesOf(day), broken: day.broken.length, why: [day.why, older?.why].filter(Boolean).join("; ") || null };
      state.built.set(d, b);
    }
    entries.push(...b.entries); ties.push(...(b.ties ?? [])); broken += b.broken;
    if (b.why) whys.push({ date: d, why: b.why });
  }
  // Days no longer there (or beyond the bound) are forgotten.
  for (const m of [state.days, state.older, state.built]) for (const d of [...m.keys()]) if (!dates.includes(d)) m.delete(d);
  // An evening post a next morning's journal drew on is in that journal's workstream too (a copy: the kept entries stay as built).
  const tied = new Map();
  for (const t of ties) { const k = `${t.date}\n${t.slug}`; if (!tied.has(k)) tied.set(k, []); tied.get(k).push(t.journal); }
  const wsName = (/** @type {string} */ id) => names?.get?.(id) ?? null;
  const all2 = tied.size ? entries.map((e) => { const js = e.kind === "post" ? tied.get(`${e.date}\n${e.slug}`) : null; if (!js) return e;
    const add = js.filter((j) => !e.journals.some((x) => x.slug === j.slug)), ws = [...new Set([...e.ws, ...add.map((j) => j.slug)])];
    return { ...e, ws, journals: [...e.journals, ...add], hay: [e.hay, ...add.flatMap((j) => [j.slug, wsName(j.slug)]).filter(Boolean).map(lower)].join("\n") }; }) : entries;
  const index = { entries: all2, dates, whys, broken, textless, bounded: all.length > dates.length ? { days: dates.length, of: all.length } : null, why: where.why ?? null };
  state.last = { index, namesKey }; state.at = now;
  return index;
}

// ---- a search ----
const KINDS = new Set(["front-page", "journal", "post"]);
const SEAT_OR_RIG = /^(?:[A-Za-z0-9][\w.-]*)?@[A-Za-z0-9][\w.-]*$/;
/**
 * The filters from a request's query: q (words), kind, ws (a workstream id), author (seats member@rig and rigs @rig, comma-separated:
 * Home sends a pod as its seats), day (one day only), limit, open (the spine's folded groups to fill: lastweek, YYYY-MM, YYYY-MM-DD).
 * @param {URLSearchParams} sp
 */
export function filtersOf(sp) {
  const q = String(sp.get("q") ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
  const kind = KINDS.has(sp.get("kind") ?? "") ? sp.get("kind") : null;
  const ws = /^[a-z0-9][a-z0-9-]{0,63}$/.test(sp.get("ws") ?? "") ? sp.get("ws") : null;
  const author = String(sp.get("author") ?? "").split(",").map((s) => s.trim()).filter((s) => s && s.length <= 160 && SEAT_OR_RIG.test(s)).slice(0, 200);
  const day = realDate(sp.get("day") ?? "") ? sp.get("day") : null;
  const n = Number(sp.get("limit"));
  const limit = Number.isInteger(n) && n > 0 ? Math.min(n, PAGE_MAX) : PAGE;
  const open = sp.getAll("open").filter((x) => x === "lastweek" || /^\d{4}-\d{2}(-\d{2})?$/.test(x)).slice(0, 24);
  return { q, kind, ws, author, day, limit, open };
}
/** The query's words, lowercased; "words in quotes" stay together as one. */
export const wordsOf = (q) => [...new Set([...lower(q).matchAll(/"([^"]+)"|(\S+)/g)].map((m) => (m[1] ?? m[2]).replace(/\s+/g, " ").trim().replace(/^"|"$/g, "")).filter(Boolean))].slice(0, WORDS_MAX);
const byAuthor = (tokens) => (e) => !tokens.length || tokens.some((t) => (t.startsWith("@") ? lower(e.author).endsWith(lower(t)) : lower(e.author) === lower(t)));
const stamp = (e) => Date.parse(e.at ?? "") || 0;

/** Where a result sits ("Thu 3 Dec › Payments journal"): the day, then a journal's own name, a post's journal or Other posts, or Front page. */
function placeOf(e, under, today) {
  const day = dayLabel(e.date, today);
  if (e.kind === "front-page") return [day, "Front page"];
  if (e.kind === "journal") return [day, e.name ?? `${e.slug} journal`];
  const j = under[0] ?? e.journals[0];
  return j ? [day, j.name] : e.structured ? [day, "Other posts"] : [day];
}
// What the page gets for a result (no haystack).
const shown = (e, f, today) => {
  // Under a workstream filter, a post sits under that workstream's journal(s) only.
  const under = f.ws ? e.journals.filter((j) => j.slug === f.ws) : e.journals;
  const { hay, text, rel, journals, ...rest } = e;
  return { ...rest, under, place: placeOf(e, under, today) };
};

/**
 * A short piece of a post's text around the first word its title and summary don't have (plain text, cut at words), or null. The match is
 * found in a lowercased copy that keeps every character's place (a character whose lowercase is longer, like "İ", stays as it is), so the
 * cut is at the same place in the text shown.
 */
export function snippetOf(text, words, around = 80) {
  const t = plain(String(text ?? "").normalize("NFC").replace(/[#*_>`~]|!?\[([^\]]*)\]\([^)]*\)/g, (m, label) => label ?? " "));
  const lt = t.replace(/[^]/gu, (c) => { const l = c.toLowerCase(); return l.length === c.length ? l : c; });
  for (const w of words) {
    const i = lt.indexOf(w); if (i < 0) continue;
    let a = Math.max(0, i - around), b = Math.min(t.length, i + w.length + around);
    if (a > 0) { const s = t.indexOf(" ", a); a = s >= 0 && s < i ? s + 1 : a; }
    if (b < t.length) { const s = t.lastIndexOf(" ", b); b = s > i + w.length ? s : b; }
    return `${a > 0 ? "…" : ""}${t.slice(a, b)}${b < t.length ? "…" : ""}`;
  }
  return null;
}

/**
 * One search over the index: the matches (grouped by day, newest day first, at most f.limit), every chip's count with the other filters
 * kept, the days that match folded for the spine (with their pieces for today, this week and the groups asked for), and what's unknown.
 * @param {ReturnType<typeof indexPress>} index
 * @param {ReturnType<typeof filtersOf>} f
 */
export function findIn(index, f, { today = localDay(), names = new Map(), streams = [], textOf = null } = {}) {
  const words = wordsOf(f.q);
  const inDay = (e) => !f.day || e.date === f.day;
  const okQ = (e) => words.every((w) => e.hay.includes(w) || (e.text !== null && e.text.includes(w)));
  const okKind = (e) => !f.kind || e.kind === f.kind;
  const okWs = (e) => !f.ws || e.ws.includes(f.ws);
  const okAuthor = byAuthor(f.author);
  const base = index.entries.filter((e) => inDay(e) && okQ(e));
  // Each chip's count: the other filters kept, its own dropped.
  const forKind = base.filter((e) => okWs(e) && okAuthor(e));
  const forWs = base.filter((e) => okKind(e) && okAuthor(e));
  const forAuthor = base.filter((e) => okKind(e) && okWs(e));
  const hits = forKind.filter(okKind);
  const kind = { all: forKind.length, "front-page": 0, journal: 0, post: 0 };
  for (const e of forKind) kind[e.kind]++;
  const wsCount = new Map();
  for (const e of index.entries) for (const w of e.ws) if (!wsCount.has(w)) wsCount.set(w, 0);
  for (const s of streams) if (!wsCount.has(s.id)) wsCount.set(s.id, 0);
  for (const e of forWs) for (const w of e.ws) wsCount.set(w, (wsCount.get(w) ?? 0) + 1);
  const wsName = (id) => names.get(id) ?? (String(id).charAt(0).toUpperCase() + String(id).slice(1).replace(/-/g, " "));
  const ws = [...wsCount].map(([id, count]) => ({ id, name: wsName(id), count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  const seats = new Map(), rigs = new Map();
  for (const e of forAuthor) if (e.author) { seats.set(e.author, (seats.get(e.author) ?? 0) + 1); const rig = e.author.split("@")[1]; rigs.set(rig, (rigs.get(rig) ?? 0) + 1); }
  const desc = (m, k) => [...m].map(([id, count]) => ({ [k]: id, count })).sort((a, b) => b.count - a.count || String(a[k]).localeCompare(String(b[k])));
  // Newest day first; within a day, in the order written (an unknown time last, then front page, journals, posts).
  const sorted = [...hits].sort((a, b) => (a.date !== b.date ? (a.date < b.date ? 1 : -1) : (stamp(a) || Infinity) - (stamp(b) || Infinity) || KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.title.localeCompare(b.title)));
  const perDay = new Map();
  for (const e of sorted) perDay.set(e.date, (perDay.get(e.date) ?? 0) + 1);
  const unknownDays = new Set(index.whys.filter((w) => w.date).map((w) => w.date));
  // Days whose post text the index doesn't keep: a search with words may miss a post there, so their counts are unknown and it's said.
  const textless = words.length ? (index.textless ?? []).filter((d) => !f.day || d === f.day) : [];
  for (const d of textless) unknownDays.add(d);
  const textWhy = textless.length ? [`${textless.length === 1 ? dayLabel(textless[0], today) : `${textless.length} older days, from ${dayLabel(textless[0], today)} back`}: searched by title, summary, author and workstream only (their posts' text isn't kept)`] : [];
  const page = sorted.slice(0, f.limit);
  const results = [];
  let snippets = 0;
  for (const e of page) {
    let g = results.at(-1);
    if (!g || g.date !== e.date) results.push((g = { date: e.date, label: dayLabel(e.date, today), count: perDay.get(e.date), results: [] }));
    const r = shown(e, f, today);
    // A post found by its text: a few words of it around the match (read only for this page, never for the whole archive).
    if (words.length && e.kind === "post" && e.rel && textOf && snippets < SNIPPETS_MAX && !words.every((w) => lower(`${e.title}\n${e.summary ?? ""}`).includes(w))) {
      snippets++;
      const sn = snippetOf(textOf(e.rel), words.filter((w) => !lower(`${e.title}\n${e.summary ?? ""}`).includes(w)));
      if (sn) r.snippet = sn;
    }
    g.results.push(r);
  }
  // The spine: the matching days folded as Home folds them. Today and this week always show their days; Last week and each month too, in
  // order, while the tree stays within SPINE_DAYS day rows (a few matches show as days); the rest fold. A shown group, or one
  // asked for (open), carries its days' pieces.
  let rowsLeft = SPINE_DAYS;
  // The pieces the spine carries, bounded like the results: at most f.limit across its days, in its order; a day cut short says how many more.
  let piecesLeft = f.limit;
  const piecesOf = (d) => { const all = sorted.filter((e) => e.date === d), kept = all.slice(0, Math.max(0, piecesLeft)); piecesLeft -= kept.length;
    return { pieces: kept.map((e) => shown(e, f, today)), ...(all.length > kept.length ? { more: all.length - kept.length } : {}) }; };
  // A day that couldn't be read whole is listed even with no match there, its count unknown ("?"), so a match it may hold isn't hidden.
  const matchDays = perDay.size;
  for (const d of unknownDays) if (!perDay.has(d) && (!f.day || d === f.day)) perDay.set(d, 0);
  const groups = foldDays([...perDay.keys()], today).map((g) => {
    const always = g.key === "today" || g.key === "week";
    const folded = !always && g.dates.length > rowsLeft;
    rowsLeft = folded ? 0 : rowsLeft - g.dates.length;
    const fill = !folded || f.open.includes(g.key);
    return { key: g.key, label: g.label, folded, count: g.dates.reduce((n, d) => n + perDay.get(d), 0), days: g.dates.map((d) => ({ date: d, label: dayLabel(d, today), count: perDay.get(d),
      ...(unknownDays.has(d) ? { partial: true } : {}),
      ...(fill || f.open.includes(d) ? piecesOf(d) : {}) })) };
  });
  const partial = index.whys.length > 0 || !!index.bounded || textless.length > 0;
  return {
    q: f.q, words, kind: f.kind, ws: f.ws, author: f.author, day: f.day, today,
    total: hits.length, days: matchDays, shown: page.length, more: hits.length - page.length, limit: f.limit,
    counts: { kind, ws, wsAll: forWs.length, authors: desc(seats, "seat"), rigs: desc(rigs, "rig"), authorAll: forAuthor.length, partial },
    results, groups,
    unknown: { partial, whys: [...textWhy, ...index.whys.map((w) => (w.date ? `${dayLabel(w.date, today)}: ${w.why}` : w.why))].slice(0, 5), bounded: index.bounded, broken: index.broken },
    why: index.why,
  };
}

/** Search the Press for Home's route: the index (kept per day folder), then the search. */
export function findPress(cfg, f, { names = new Map(), streams = [], today = ownerDay(cfg), io = PRESS_IO, now = Date.now(), fresh = FRESH_MS, textMax = TEXT_BYTES_MAX } = {}) {
  const index = indexPress(cfg, { names, io, now, fresh, textMax });
  const where = pressDir(cfg);
  // A snippet's text is read for this answer only, never into the reader's cache.
  const textOf = (rel) => { if (!where.dir) return null; const r = readFile(where.dir, rel, io, { cache: false }); return r?.ok ? r.piece.body : null; };
  return findIn(index, f, { today, names, streams, textOf });
}
