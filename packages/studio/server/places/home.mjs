// Home: the place server (/api/places/home/*), the Press.
// Agents write the Press's pages and posts as files (server/places/lib/press.mjs says what a file must be); Studio only reads, checks and
// shows them, and never writes one. Routes:
//   GET press[?day=YYYY-MM-DD|month=YYYY-MM|week=last]   the day spine: today and this week read at once, older days when asked for; while
//     the Press is empty, firstDue: { post: { lead, at } | null, front: { at } | null, tz } when the registered duties say when
//     schedule: { post, front, tz } (the next of each, whenever the duties were read); off: { posts: [{ pod, lead }], front, canTurnOn }
//     when a person stopped any of them
//   GET press/piece/<date>/<front-page|journals/<ws>|posts/<id>>[?r=N|older=1]   one piece: its header, breadcrumb, "Also in", a post's text
//   GET press/frame/<date>/<front-page|journals/<ws>>[?r=N]   a page's bytes for the sandboxed frame (press-read.mjs FRAME_HEADERS)
//   GET press/frame/<date>/front-page?view=cards[&r=N&tz=<zone>]   the same front page laid out as cards from its story marks (cardsHtml),
//     in the same sandbox; 404 when the page marks no story (Home shows no Page | Cards switch then). tz: the browser's zone for the times.
//   GET press/find?q=&kind=&ws=&author=&day=&limit=&open=   search and the filters (press-find.mjs): results by day, counts, the spine
// The old JSON editions (project/briefings) are read as older pieces on their days; their mentions are resolved live here, as before.
import { requestContext, normalize, storeFor } from "./lib/context.mjs";
import { changeOf } from "./lib/briefing.mjs";
import { servedWaiting, homeOf } from "./needs.mjs";
import { resolveFileReference, localFilesRoots } from "../file-reference.mjs";
import { readRegular } from "./lib/read-regular.mjs";
import nodePath from "node:path";
import { pieceLink, realDate, parsePiece, MAX_BYTES, pressDir } from "./lib/press.mjs";
import { refreshPressFrom, machineNameOf } from "./lib/press-from.mjs";
import { readStreams } from "./lib/press-streams.mjs";
import { readPress, dayOf, readFile, dayLabel, ownerDay, placeOf, frameHtml, withReader, FRAME_HEADERS, pressStat, storyMarks, cardsHtml, zoneOf } from "./lib/press-read.mjs";
import { findPress, filtersOf } from "./lib/press-find.mjs";

const ID = /^[A-Za-z0-9][\w.:-]{2,160}$/;

// What each mention points at, resolved now: items have one home; files must exist inside a configured Files root.
// Missions and slices pass through to Work, which says honestly if they are gone. A decision is read from Core's stream (its title, and
// whether it's been replaced); a url is the https link itself; a change names its repo and commits.
// Bounds: the shown edition's own mentions get the first budget (60 items, 60 decisions, 60 files), and the day's digests
// and workstream editions share a second one, so a busy day's digest lines never push the edition's own links to "(not available)".
// Decisions and items read here are kept briefly per daemon (DECISION_TTL, ITEM_TTL), so opening Home again doesn't read them again.
export const MENTION_BUDGET = 60, DECISION_TTL = 60_000, ITEM_TTL = 30_000;
const looked = new Map();   // daemonId \n kind \n id -> { at, value }
export function _resetMentionCache() { looked.clear(); }
async function cached(c, kind, id, ttl, read) {
  const k = `${c?.daemonId ?? ""}\n${kind}\n${id}`, had = looked.get(k), now = Date.now();
  if (had && now - had.at < ttl) return had.value;
  const value = await read();
  if (looked.size >= 4000) looked.delete(looked.keys().next().value);
  looked.set(k, { at: now, value });
  return value;
}
// The first `n` distinct targets of `kind` in the edition's lists, then the first `n` more in the rest.
function budgeted(own, rest, pick) {
  const a = [...new Set(own.flat().filter(pick).map((m) => m.target))].slice(0, MENTION_BUDGET);
  const b = [...new Set(rest.flat().filter(pick).map((m) => m.target))].filter((t) => !a.includes(t)).slice(0, MENTION_BUDGET);
  return [...a, ...b];
}
async function inEights(list, fn) { for (let i = 0; i < list.length; i += 8) await Promise.all(list.slice(i, i + 8).map(fn)); }
async function resolveMentions(edition, c, daemon, w, cfg, more = []) {
  const own = edition ? edition.sections.map((s) => s.mentions) : [];
  const all = [...own, ...more];
  const DEC = /^decision-\d{8}-\d{4}-[a-z0-9-]+$/;
  const decisions = budgeted(own, more, (m) => m.kind === "decision" && DEC.test(m.target));
  const foundDecisions = new Map();
  await inEights(decisions, async (id) => foundDecisions.set(id, await cached(c, "decision", id, DECISION_TTL, async () => {
    const r = await daemon(`/api/stream/${encodeURIComponent(id)}`).catch(() => null);
    let title = null;
    if (r?.status === 200) { try { const b = typeof r.body?.body === "string" ? JSON.parse(r.body.body) : r.body?.body; title = typeof b?.title === "string" ? b.title : null; } catch { /* no title */ } }
    return r?.status === 200 ? { id, title: title ?? r.body?.title ?? null, replaced: !!(r.body?.archived || r.body?.archivedAt) } : { id, unavailable: true };
  })));
  for (const m of all.flat()) {
    if (m.kind === "decision") m.resolved = foundDecisions.get(m.target) ?? { id: m.target, unavailable: true };
    else if (m.kind === "url") m.resolved = { href: m.target, host: new URL(m.target).host };
    else if (m.kind === "change") m.resolved = changeOf(m.target);
  }
  const ids = budgeted(own, more, (m) => m.kind === "item" && ID.test(m.target));
  const found = new Map();
  // Up to 8 reads at a time; each mention's home is the same rule as everywhere (homeOf).
  // Only Core's own answer is kept; what this viewer sees (c.item, homeOf) is worked out per request, so nothing passes between people.
  await inEights(ids, async (id) => {
    const body = await cached(c, "item", id, ITEM_TTL, async () => {
      const one = await daemon(`/api/queue/${encodeURIComponent(id)}`);
      return one.status === 200 && one.body?.qitemId === id ? one.body : null;
    });
    const it = body ? c.item(body) : null;
    found.set(id, it ? { id, title: it.title, reference: it.reference, ...homeOf(w, id), state: it.stateWords } : { id, unavailable: true });
  });
  for (const m of all.flat()) if (m.kind === "item") m.resolved = found.get(m.target) ?? { id: m.target, unavailable: true };
  // Files: the same two budgets, checked on disk (no daemon read). Unchecked is distinct from missing.
  const fileTargets = budgeted(own, more, (m) => m.kind === "file");
  const checkedFiles = new Map();
  for (const target of fileTargets) {
    const i = target.indexOf(":");
    const file = resolveFileReference(localFilesRoots(cfg), target.slice(i + 1), { root: target.slice(0, i) });
    checkedFiles.set(target, file ? { file } : { unavailable: true });
  }
  for (const m of all.flat()) if (m.kind === "file") m.resolved = checkedFiles.get(m.target) ?? { unchecked: true };
  return edition;
}

/** The workstreams' names, for "<name> journal": Studio's registry, or the copy that came with a paired machine's Press; no Core read. */
function streamNames(cfg) {
  const ws = readStreams(cfg, storeFor(cfg));
  const list = ws.ok && Array.isArray(ws.data?.streams) ? ws.data.streams.filter((s) => s && typeof s.id === "string") : [];
  return { names: new Map(list.map((s) => [s.id, typeof s.name === "string" && s.name ? s.name : s.id])), streams: list.map((s) => ({ id: s.id, name: s.name ?? s.id, code: s.code ?? null })) };
}
const PIECE = /^(\d{4}-\d{2}-\d{2})\/(front-page|journals\/([a-z0-9][a-z0-9-]{0,63})|posts\/([a-z0-9][a-z0-9-]{0,63}))$/;
const relOf = (date, kind, slug, rev) => `${date}/${kind === "front-page" ? "front-page" : `${kind === "journal" ? "journals" : "posts"}/${slug}`}${rev > 1 ? `.r${rev}` : ""}.${kind === "post" ? "md" : "html"}`;
const query = (req) => new URL(req.url ?? "/", "http://x").searchParams;
const NOT_HERE = "That piece isn't in the Press.";

/** One piece's page: the slot's piece (or an asked-for version, or the older piece it displaced), its breadcrumb and where else it shows. */
async function piece(req, res, { json, cfg, daemon, viewer, args }, date, kind, slug) {
  const q = query(req), r = /^[1-9]\d{0,3}$/.test(q.get("r") ?? "") ? Number(q.get("r")) : 0, wantOlder = q.get("older") === "1";
  const { names, streams } = streamNames(cfg);
  const got = dayOf(cfg, date, { names });
  if (!got) return json(res, 404, { ok: false, why: NOT_HERE });
  const { day, older, press } = got, today = ownerDay(cfg);
  const slotOf = () => kind === "front-page" ? day.front : kind === "journal" ? day.journals.find((j) => j.piece.slug === slug)?.piece ?? null
    // A journal may nest the day before's post with the same id (a team's post keeps its id every day), so a post is found by its own day.
    : day.journals.flatMap((j) => j.posts.map((x) => x.piece)).find((p) => p.slug === slug && (p.date ?? date) === date) ?? day.other.find((p) => p.slug === slug) ?? null;
  const slot = slotOf();
  const prefix = relOf(date, kind, slug, 1).replace(/\.(html|md)$/, "");
  const brokenHere = day.broken.filter((b) => !b.older && (b.rel === `${prefix}.${kind === "post" ? "md" : "html"}` || b.rel.startsWith(`${prefix}.r`)));
  // The breadcrumb, top down: the day, its front page (when the day has one, so a journal or a post leads back up to it), a post's first
  // journal (or Other posts), then the piece.
  // An evening's post that no journal of its own day drew on, but the next morning's did (drewOn <its day>/<id>), leads up to that morning:
  // its edition is the next day's.
  let up = { date, day }, where = kind === "post" ? placeOf(day, slug, date) : { journal: null, alsoIn: [] };
  if (kind === "post" && !where.journal) {
    const nd = new Date(Date.parse(`${date}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10), next = dayOf(cfg, nd, { names });
    const there = next ? placeOf(next.day, slug, date) : null;
    if (there?.journal) { up = { date: nd, day: next.day }; where = there; }
  }
  const crumbs = [{ label: dayLabel(up.date, today), link: `/home/${up.date}` }];
  if (kind !== "front-page" && up.day.front) crumbs.push({ label: "Front page", link: pieceLink({ date: up.date, kind: "front-page", slug: null }) });
  // A day with only posts (one team, a self-hosted Core) has no "Other posts" to sit in ("Thu 3 Dec / <title>").
  if (kind === "post" && where.journal) crumbs.push({ label: where.journal.name, link: where.journal.link });
  else if (kind === "post" && (day.front || day.journals.length)) crumbs.push({ label: "Other posts", link: null });
  const base = { ok: true, date, kind, slug, crumbs, streams, alsoIn: where.alsoIn.map((j) => ({ name: j.name, link: j.link })), brokenHere };
  // The older piece (an old JSON edition) on this slot: drawn by Studio, its mentions resolved now.
  const olderOne = kind === "front-page" ? older?.front : kind === "journal" ? older?.journals.get(slug) : older?.posts.get(slug);
  if (wantOlder || (slot && slot.source === "older")) {
    if (!olderOne) return json(res, 404, { ok: false, why: NOT_HERE });
    const c = await requestContext({ viewer, daemon, cfg, netName: args?.netName, netAddress: args?.netAddress });
    const w = await servedWaiting(c, daemon, cfg);
    const e = olderOne.edition ?? null, dg = olderOne.digest ?? null;
    await resolveMentions(e?.sections ? e : null, c, daemon, w, cfg, dg ? dg.lines.map((l) => l.links) : []);
    const label = kind === "journal" ? `${day.journals.find((j) => j.piece.slug === slug)?.piece.name ?? slug}` : kind === "front-page" ? "Front page" : olderOne.title;
    crumbs.push({ label, link: null });
    // A journal's team files are that day's posts (team-<team>): each story links to the post it came from.
    const teams = Object.fromEntries([...(older?.posts ?? [])].filter(([, p]) => p.digest).map(([s, p]) => [p.digest.team, { label: p.digest.label ?? p.digest.team, link: pieceLink(p) }]));
    const { edition, digest, ...head } = olderOne;
    return json(res, 200, { ...base, piece: { ...head, link: pieceLink(olderOne) }, older: { edition: e, digest: dg, teams }, pressLink: slot && slot.source === "press" ? slot.link : null });
  }
  if (!slot && !brokenHere.length) return json(res, 404, { ok: false, why: NOT_HERE });
  const rev = r || slot?.rev || 0;
  const read = rev && press.dir ? readFile(press.dir, relOf(date, kind, slug, rev)) : null;
  crumbs.push({ label: kind === "front-page" ? "Front page" : kind === "journal" ? (day.journals.find((j) => j.piece.slug === slug)?.piece.name ?? slot?.title ?? slug) : (read?.ok ? read.piece.title : slot?.title ?? slug), link: null });
  if (!read || !read.ok) {
    // A version that can't be read is said with every reason, never shown; with no readable version at all the slot is only this.
    const rel = relOf(date, kind, slug, rev || 1);
    const reasons = read && !read.ok ? read.reasons : brokenHere.find((b) => b.rel === rel)?.reasons ?? null;
    if (!reasons && r) return json(res, 404, { ok: false, why: NOT_HERE });
    const which = reasons ? rel : brokenHere[0].rel, author = (read && !read.ok ? read.author : null) ?? brokenHere.find((x) => x.rel === which)?.author ?? null;
    return json(res, 200, { ...base, piece: slot ? { ...slot } : null, broken: { rel: which, reasons: reasons ?? brokenHere[0].reasons, ...(author ? { author } : {}) }, revs: slot?.revs ?? [] });
  }
  const { body, ...p } = read.piece;
  // A front page's story marks, for Home's Page | Cards switch: how many stories Cards would lift, and every mark left out with its reason
  // (agent text: Home shows it through its escaping templates only).
  let marks = null;
  if (kind === "front-page" && press.dir) {
    const rel = relOf(date, kind, slug, p.rev);
    try { pressStat(press.dir, rel); const m = storyMarks(readRegular(nodePath.join(press.dir, ...rel.split("/")), MAX_BYTES)); marks = { stories: m.stories.length, why: m.why }; } catch { marks = null; }
  }
  return json(res, 200, { ...base, piece: { ...p, source: "press", link: pieceLink(p), revs: slot?.revs ?? [p.rev], newest: slot?.rev ?? p.rev, olderLink: slot?.olderLink ?? null },
    ...(marks ? { marks } : {}),
    ...(kind === "post" ? { text: body } : { frame: `/api/places/home/press/frame/${date}/${kind === "front-page" ? "front-page" : `journals/${slug}`}?r=${p.rev}` }) });
}

/** A page's bytes, prepared for the sandboxed frame, with headers that sandbox it even when it's opened on its own. */
function frame(req, res, { cfg }, date, kind, slug) {
  const send = (code, body) => { res.writeHead(code, FRAME_HEADERS); res.end(body); return true; };
  if (kind === "post") return send(404, "A post isn't a page.");
  const cards = query(req).get("view") === "cards";
  if (cards && kind !== "front-page") return send(404, NOT_HERE);
  const { names } = streamNames(cfg);
  const got = dayOf(cfg, date, { names });
  const slot = !got ? null : kind === "front-page" ? got.day.front : got.day.journals.find((j) => j.piece.slug === slug)?.piece ?? null;
  const q = query(req), rev = /^[1-9]\d{0,3}$/.test(q.get("r") ?? "") ? Number(q.get("r")) : slot?.source === "press" ? slot.rev : 0;
  if (!got?.press.dir || !rev) return send(404, NOT_HERE);
  // Only a file that follows every rule is ever shown: the bytes served are the bytes checked (read once, then validated).
  const rel = relOf(date, kind, slug, rev), abs = nodePath.join(got.press.dir, ...rel.split("/"));
  // Check the folders too: lstat on only the file follows a linked Press, day or journals folder.
  // The file itself is read from one descriptor that never follows a link or waits on a FIFO (read-regular.mjs).
  let text; try { pressStat(got.press.dir, rel); text = readRegular(abs, MAX_BYTES); } catch { return send(404, NOT_HERE); }
  const parsed = parsePiece(rel, text);
  if (!parsed.ok) return send(404, NOT_HERE);
  let doc = text;
  if (cards) {
    // The day's journals (the spine's) give each card its footer; times in the browser's zone when it sent one, else the owner's.
    const journals = new Map(got.day.journals.map((j) => [j.piece.slug, { name: j.piece.name, at: j.piece.at ?? null, link: j.piece.link }]));
    const tz = zoneOf({ owner: { timeZone: q.get("tz") } }) ?? zoneOf(cfg);
    doc = cardsHtml(text, { date, author: parsed.piece.author, journals, tz, today: ownerDay(cfg) });
    if (!doc) return send(404, "This page marks no stories, so it has no Cards.");
  }
  // The page's own path: its Studio links carry it, so the page they open offers "← Back to <piece>" (web/shell/back.mjs).
  // A page with no styling of its own (a journal written as plain HTML) gets the reading style (withReader).
  return send(200, withReader(frameHtml(doc, String(req.headers?.host ?? ""), String(req.url ?? "/"), `/home/${date}/${kind === "front-page" ? "front-page" : `journals/${slug}`}`), doc));
}

/** Home's one line about a Press read from a paired machine, when its latest read didn't come back whole. Its time in the owner's zone.
 *  @param {{ okAt: number | null, why: string | null }} from @param {string} name @param {string | null} tz */
export function fromLine(from, name, tz) {
  if (from.why === "cut") return PRESS_FROM_WORDS.cut(name);
  if (!from.okAt) return PRESS_FROM_WORDS.never(name);
  let at = ""; try { at = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", month: "short", day: "numeric", ...(tz ? { timeZone: tz } : {}) }).format(new Date(from.okAt)); } catch { at = ""; }
  return PRESS_FROM_WORDS.since(name, at);
}
export const PRESS_FROM_WORDS = Object.freeze({
  never: (/** @type {string} */ name) => `This Press is on ${name}, which couldn't be reached just now. Reload to try again.`,
  since: (/** @type {string} */ name, /** @type {string} */ at) => `${name} couldn't be reached just now, so this is its Press as read${at ? ` at ${at}` : " earlier"}.`,
  cut: (/** @type {string} */ name) => `${name}'s Press has more than Studio brings over at once, so some of its pieces may be missing here.`,
});

export async function handle(req, res, args) {
  const { path, viewer, daemon, json, cfg } = normalize(args);
  if (req.method !== "GET") return false;
  const sub = path.replace(/^\/+/, "");
  // The Press on a paired machine: brought up to date here before it's read (press-from.mjs), and how that went, said once.
  const where = sub.startsWith("press") ? pressDir(cfg) : null;
  const from = where?.from ? await refreshPressFrom(where, daemon) : null;
  if (sub === "press") {
    const q = query(req), want = [q.get("day"), q.get("month"), q.get("week") === "last" ? "lastweek" : null].filter((x) => typeof x === "string" && (realDate(x) || /^\d{4}-\d{2}$/.test(x) || x === "lastweek"));
    const { names } = streamNames(cfg);
    const read = readPress(cfg, { want, names });
    if (from?.why && where?.from) read.why = fromLine(from, await machineNameOf(daemon, where.from.machine), zoneOf(cfg));
    // Before the first piece: when the team's first post and the first front page come, from the registered duties alone (the host's
    // pressDue, press-duties.mjs firstDue), in the owner's zone. Nothing known: nothing added, and Home keeps its line.
    // The Press by default (on by default): the same read says, once there are pieces, when the next front page comes (Home's footer
    // names its time, or no front page when there's none), and what a person turned off ("The Press is off for this team").
    const due = typeof args.pressDue === "function" ? await Promise.resolve().then(() => args.pressDue()).catch(() => null) : null;
    const tz = zoneOf(cfg) ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? null;
    const firstDue = read.empty && due && (due.post || due.front) ? { ...due, tz } : null;
    const schedule = due ? { front: due.front ?? null, post: due.post ?? null, tz } : null;
    // A Press piece that didn't reach its writer (press-duties.mjs missed, from Core's watchdog record): Home says it in one line, so a
    // missed front page is never silent. Nothing read: nothing added.
    const missedNow = typeof args.pressMissed === "function" ? await Promise.resolve().then(() => args.pressMissed()).catch(() => null) : null;
    const missed = Array.isArray(missedNow) && missedNow.length ? missedNow.map((m) => ({ ...m, tz })) : null;
    let off = null; try { off = typeof args.pressOff === "function" ? args.pressOff() : null; } catch { off = null; }
    const offNow = off && (off.posts?.length || off.front) ? { posts: off.posts ?? [], front: off.front === true, canTurnOn: args.canTurnOn === true } : null;
    return json(res, 200, { ok: true, ...read, ...(firstDue ? { firstDue } : {}), ...(schedule ? { schedule } : {}), ...(offNow ? { off: offNow } : {}), ...(missed ? { missed } : {}) });
  }
  // Search and the filters (step 2, press-find.mjs): matches grouped by day, every chip's count, the matching days for the spine.
  if (sub === "press/find") {
    const { names, streams } = streamNames(cfg);
    return json(res, 200, { ok: true, ...findPress(cfg, filtersOf(query(req)), { names, streams }) });
  }
  let m;
  if (sub.startsWith("press/piece/") && (m = PIECE.exec(sub.slice("press/piece/".length)))) {
    const kind = m[3] ? "journal" : m[4] ? "post" : "front-page";
    return piece(req, res, { json, cfg, daemon, viewer, args }, m[1], kind, m[3] ?? m[4] ?? null);
  }
  if (sub.startsWith("press/frame/") && (m = PIECE.exec(sub.slice("press/frame/".length)))) {
    return frame(req, res, { cfg }, m[1], m[3] ? "journal" : m[4] ? "post" : "front-page", m[3] ?? m[4] ?? null);
  }
  if (sub.startsWith("press/")) return json(res, 404, { ok: false, why: NOT_HERE });
  return false;
}

export default handle;
