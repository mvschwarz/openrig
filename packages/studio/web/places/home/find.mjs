// @ts-check
// Finding things in the Press.
// - Search and the Kind / Workstream / Author filters: in the sidebar above the day spine (a search box and three menus), and as chip rows
//   over the results in the main area (on a phone the search box sits over the results too). They combine (all must match); every chip
//   has a live count; a count Studio couldn't read whole reads "n+",
//   or "?" for a 0, never a sure 0. With any of them on, the spine shows only what matches, still by day, and with nothing chosen the
//   main area lists the results grouped by day. Every filter and the search are in the address (q, kind, ws, author), so Back restores
//   them and a link can be shared; links from a filtered page keep them.
// - "Read these days": a stepper of day chips, oldest first, from the day chosen with "Read from here" through today,
//   each opening that day's front page (else its opening piece), with Stop and "Next day →", ending on "Now · Needs you, <N> waiting",
//   where N is Needs you's own served count (the badge's read; unknown says no number). Nothing remembers what was read.
// The server side is server/places/lib/press-find.mjs (the index per day folder and the search).
import { html, nothing, trusted, live } from "../../shell/tpl.mjs";
import { namesOf } from "../../live-log.mjs";   // the one naming rule (Live's)
import { qs } from "../../shell/html.mjs";
import { icon } from "../../kit/icons.mjs";
import { markTpl } from "../work/list.mjs";
import { parseFind, findParams } from "./find-query.mjs";
/** A journal's name in the tree: its workstream alone (the icon says it's a journal; "… journal" on every row cut the names off). */
export const treeName = (/** @type {string} */ name) => String(name ?? "").replace(/ journal$/, "");
export { parseFind, findParams };

/** The words for search, the filters and Read these days. */
export const FWORDS = Object.freeze({
  search: "Search the Press",   // the longer words were cut off in the sidebar
  clear: "Clear",
  kind: "Kind", workstream: "Workstream", author: "Author",
  all: "All", anyone: "Anyone", anyoneHint: "a rig, a pod or an agent",
  kinds: Object.freeze({ "front-page": "Front page", journal: "Journals", post: "Posts" }),
  matches: (/** @type {string | number} */ n) => `${n} ${n === 1 ? "match" : "matches"}, under their days`,
  only: (/** @type {string} */ what, /** @type {string} */ counts) => `${what} only${counts ? ` · ${counts}` : ""}`,
  results: (/** @type {string | number} */ n, /** @type {number} */ d) => `${n} ${n === 1 ? "result" : "results"} across ${d} ${d === 1 ? "day" : "days"}`,
  newest: "Newest first",
  more: (/** @type {number} */ n) => `${n} more ${n === 1 ? "result" : "results"}`, show: "Show →",
  moreStreams: (/** @type {number} */ n) => `${n} more`,
  noMatch: "Nothing in the Press matches.", noMatchRead: "Nothing in the part of the Press that could be read matches.",
  today: "today",
  rig: (/** @type {string} */ r) => `${r} rig`, pod: (/** @type {string} */ p) => `${p} pod`,
  readThese: "Read these days", readFrom: "Read from here", now: "Now", stop: "Stop", nextDay: "Next day →",
  needsYou: (/** @type {string | number | null} */ n) => (n === null ? "Needs you" : `Needs you, ${n} waiting`),
  otherPosts: "Other posts",
  bounded: (/** @type {number} */ n) => `Search covers the newest ${n} days.`,
  broken: (/** @type {number} */ n) => `${n} ${n === 1 ? "file can't be read, so it isn't" : "files can't be read, so they aren't"} searched.`,
  unread: (/** @type {string} */ why) => `Some of the Press couldn't be read (${why}), so counts may be higher.`,
  podUnknown: (/** @type {string} */ p) => `Who's in the ${p} pod can't be read right now.`,
});

// ---- the address: q, kind, ws, author, read ----
const KINDS = ["front-page", "journal", "post"];
/** @typedef {import("./find-query.mjs").FindRoute} FindRoute */
/** Is a search or a filter on? @param {FindRoute} r */
export const finding = (r = {}) => !!(r.q || r.fkind || r.ws || r.author);
/** Only the find part (and read) of a route. @param {FindRoute} r @returns {FindRoute} */
export const findOnly = (r = {}) => Object.fromEntries(Object.entries({ q: r.q, fkind: r.fkind, ws: r.ws, author: r.author, read: r.read }).filter(([, v]) => v));
/**
 * A Home link with this route's search, filters and reading kept (links from a filtered page or a reading keep them). Another place's
 * link, or one that already says them, is left alone. @param {string} href @param {FindRoute} r
 */
export function carry(href, r = {}) {
  if (!/^\/home(?:[/?#]|$)/.test(href)) return href;
  const u = new URL(href, "http://x"), keep = findParams(r);
  for (const [k, v] of Object.entries(keep)) if (v && !u.searchParams.has(k)) u.searchParams.set(k, v);
  return u.pathname + u.search + u.hash;
}

// ---- authors: an agent (member@rig), a rig (@rig) or a pod (pod:<pod>@<rig>, its seats from the roster) ----
/** @param {string} a */
export const authorKind = (a) => (a.startsWith("pod:") ? "pod" : a.startsWith("@") ? "rig" : "agent");
/** The chip's words for an author filter. @param {string} a */
export function authorLabel(a) {
  if (a.startsWith("pod:")) { const [pod, rig] = a.slice(4).split("@"); return `${FWORDS.pod(pod)} · ${rig}`; }
  if (a.startsWith("@")) return FWORDS.rig(a.slice(1));
  return a.split("@")[0];
}
/** The roster's seats by pod: [{ id: member@rig, pod, rig }] from /api/studio/agents (null when it couldn't be read). @param {any} roster */
export const seatsOf = (roster) => (Array.isArray(roster?.agents) ? roster.agents.filter((/** @type {any} */ a) => a && typeof a.id === "string").map((/** @type {any} */ a) => ({ id: a.id, pod: String(a.pod ?? ""), rig: String(a.rig ?? a.id.split("@")[1] ?? "") })) : null);
/** What the server is asked for: an agent or a rig as is; a pod as its seats (null when the roster can't say who's in it). @param {string} a @param {{ id: string, pod: string, rig: string }[] | null} seats */
export function authorQuery(a, seats) {
  if (!a.startsWith("pod:")) return a;
  const [pod, rig] = a.slice(4).split("@");
  if (!seats) return null;
  const ids = seats.filter((s) => s.pod === pod && s.rig === rig).map((s) => s.id);
  return ids.length ? ids.join(",") : null;
}
/** The find route's address on the server. @param {FindRoute} r @param {{ author?: string | null, limit?: number, day?: string, open?: string[] }} o */
export function findUrl(r, { author = r.author ?? "", limit = 0, day = "", open = [] } = {}) {
  const base = qs({ q: r.q ?? "", kind: r.fkind ?? "", ws: r.ws ?? "", author: author ?? "", day, limit: limit || "" });
  return `/api/places/home/press/find${base}${open.map((k) => `${base ? "&" : "?"}open=${encodeURIComponent(k)}`).join("")}`.replace(/\?&/, "?");
}

// ---- words and marks ----
/** A count as Studio knows it: n, or "n+" when part couldn't be read (and "?" for a 0), never a sure 0 it doesn't know. @param {number} n @param {boolean} partial */
export const cnt = (n, partial) => (partial ? (n > 0 ? `${n}+` : "?") : n);
const lname = (/** @type {any} */ a) => String(a ?? "").split("@")[0];
/** Every author a search's answer names (its posts, wherever they sit in it), for the page's one set of names. @param {any} x */
const authorsIn = (x, out = /** @type {string[]} */ ([]), depth = 0) => { if (!x || typeof x !== "object" || depth > 6) return out;
  if (typeof x.author === "string" && x.author) out.push(x.author);
  for (const v of Array.isArray(x) ? x : Object.values(x)) if (v && typeof v === "object") authorsIn(v, out, depth + 1);
  return out; };
const ic = (/** @type {string} */ name) => trusted(`<span class="or-tree-icon" aria-hidden="true">${icon(name, { size: 14 })}</span>`);
const escRe = (/** @type {string} */ s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Text with the searched words marked. @param {string | null | undefined} text @param {string[]} words */
export function hits(text, words) {
  const t = String(text ?? "");
  if (!words.length || !t) return t;
  const re = new RegExp(`(${words.map(escRe).join("|")})`, "gi");
  return t.split(re).map((part, i) => (i % 2 ? html`<mark class="press-hit">${part}</mark>` : part));
}
/** "21 journals, 71 posts" (only kinds there are; a count read in part as n+). @param {any} kind @param {boolean} partial */
export function kindWords(kind, partial) {
  const one = { "front-page": ["front page", "front pages"], journal: ["journal", "journals"], post: ["post", "posts"] };
  return KINDS.filter((k) => kind?.[k]).map((k) => `${cnt(kind[k], partial)} ${kind[k] === 1 && !partial ? one[/** @type {"post"} */ (k)][0] : one[/** @type {"post"} */ (k)][1]}`).join(", ");
}
/** The spine's line over a filtered tree: "14 matches, under their days", or "Booking app only · 21 journals, 71 posts". @param {any} found @param {FindRoute} r */
export function summaryWords(found, r) {
  const partial = !!found?.counts?.partial;
  if (r.q) return FWORDS.matches(cnt(found?.total ?? 0, partial));
  const names = [r.fkind ? FWORDS.kinds[/** @type {"post"} */ (r.fkind)] : "", r.ws ? found?.counts?.ws?.find((/** @type {any} */ s) => s.id === r.ws)?.name ?? r.ws : "", r.author ? authorLabel(r.author) : ""].filter(Boolean);
  const kind = { "front-page": 0, journal: 0, post: 0 };
  for (const g of found?.groups ?? []) for (const d of g.days) for (const p of d.pieces ?? []) kind[/** @type {"post"} */ (p.kind)]++;
  // The spine's kinds across every matching day (not only the days whose pieces came back): from the Kind chips with this route's kind.
  const k = found?.counts?.kind ?? kind, only = r.fkind ? { [r.fkind]: k[r.fkind] } : k;
  return FWORDS.only(names.join(" · "), kindWords(only, partial));
}

// ---- the sidebar's search and menus (also over the drill list on a phone) ----
/**
 * @param {FindRoute & Record<string, any>} r @param {any} counts the find read's counts (null until a menu is first opened, with nothing on)
 * @param {{ hrefFor: (r: any) => string, seats: { id: string, pod: string, rig: string }[] | null, onToggle?: (e: any) => void }} o
 */
export function findBarTpl(r, counts, { hrefFor, seats, onToggle }) {
  const partial = !!counts?.partial;
  // A filter chosen or cleared keeps the piece that's open (the journal stays, the spine follows the filter).
  const base = { ...findOnly(r), ...(r.date ? { date: r.date } : {}), ...(r.kind ? { kind: r.kind, slug: r.slug } : {}) };
  const to = (/** @type {Record<string, string | undefined>} */ patch) => hrefFor({ ...base, ...patch, read: undefined });
  const item = (/** @type {string} */ href, /** @type {any} */ label, /** @type {any} */ n, /** @type {boolean} */ on) =>
    html`<a href=${href} aria-current=${on ? "true" : nothing} ?data-zero=${n === 0}>${label}${n === null || n === undefined ? nothing : html` <span class="or-chip-count">${n}</span>`}</a>`;
  const menu = (/** @type {string} */ id, /** @type {string} */ label, /** @type {any} */ chosen, /** @type {string} */ clearHref, /** @type {any} */ items) => html`<span class="press-fpick">
    <or-menu kind="nav" label=${label}><details class="or-menu left press-fmenu" data-pmenu=${id} @toggle=${onToggle ?? nothing}><summary class=${`or-chip${chosen ? " on" : ""}`}>${chosen ?? label}${chosen ? nothing : html`<span class="press-caret" aria-hidden="true"></span>`}</summary>
    <nav class="or-menu-panel press-fpanel" aria-label=${label}>${counts || chosen ? items : html`<span class="v2-none">…</span>`}</nav></details></or-menu>${
    chosen ? html`<a class="press-fclear" href=${clearHref} aria-label=${`${FWORDS.clear} ${label}`}>×</a>` : nothing}</span>`;
  const kindItems = [item(to({ fkind: undefined }), FWORDS.all, counts ? cnt(counts.kind.all, partial) : null, !r.fkind),
    ...KINDS.map((k) => item(to({ fkind: k }), FWORDS.kinds[/** @type {"post"} */ (k)], counts ? cnt(counts.kind[k], partial) : null, r.fkind === k))];
  const wsItems = [item(to({ ws: undefined }), FWORDS.all, counts ? cnt(counts.wsAll, partial) : null, !r.ws),
    ...(counts?.ws ?? []).map((/** @type {any} */ s) => item(to({ ws: s.id }), s.name, cnt(s.count, partial), r.ws === s.id))];
  const wsName = r.ws ? counts?.ws?.find((/** @type {any} */ s) => s.id === r.ws)?.name ?? r.ws : null;
  return html`<label class="or-search press-q">${trusted(icon("search", { size: 14 }))}<input type="search" data-pq placeholder=${FWORDS.search} aria-label=${FWORDS.search} autocomplete="off" spellcheck="false" .value=${live(r.q ?? "")}><button class="or-search-clear" type="button" data-pclear aria-label=${FWORDS.clear}>×</button></label><div class="press-filters" role="group" aria-label="Filters">${
    menu("kind", FWORDS.kind, r.fkind ? FWORDS.kinds[/** @type {"post"} */ (r.fkind)] : null, to({ fkind: undefined }), kindItems)}${
    menu("ws", FWORDS.workstream, wsName, to({ ws: undefined }), wsItems)}${
    menu("author", FWORDS.author, r.author ? authorLabel(r.author) : null, to({ author: undefined }), authorItems(r, counts, seats, to, item, partial))}</div>`;
}
/** The Author menu's items: Anyone, then each rig, pod and agent with a count (pods from the roster). */
function authorItems(/** @type {any} */ r, /** @type {any} */ counts, /** @type {any} */ seats, /** @type {any} */ to, /** @type {any} */ item, /** @type {boolean} */ partial) {
  if (!counts) return [item(to({ author: undefined }), html`${FWORDS.anyone} <small>${FWORDS.anyoneHint}</small>`, null, !r.author)];
  const per = new Map((counts.authors ?? []).map((/** @type {any} */ a) => [a.seat, a.count]));
  const pods = new Map();
  for (const s of seats ?? []) if (s.pod && per.has(s.id)) { const k = `pod:${s.pod}@${s.rig}`; pods.set(k, (pods.get(k) ?? 0) + per.get(s.id)); }
  return [item(to({ author: undefined }), html`${FWORDS.anyone} <small>${FWORDS.anyoneHint}</small>`, cnt(counts.authorAll, partial), !r.author),
    ...(counts.rigs ?? []).map((/** @type {any} */ x) => item(to({ author: `@${x.rig}` }), FWORDS.rig(x.rig), cnt(x.count, partial), r.author === `@${x.rig}`)),
    ...[...pods].sort((a, b) => b[1] - a[1]).map(([k, n]) => item(to({ author: k }), authorLabel(k), cnt(n, partial), r.author === k)),
    ...(counts.authors ?? []).slice(0, 30).map((/** @type {any} */ a) => item(to({ author: a.seat }), html`${lname(a.seat)} <small>${a.seat.split("@")[1]}</small>`, cnt(a.count, partial), r.author === a.seat))];
}

// ---- the spine, filtered: the matching days, folded; inside a day, its matching pieces where step 1 puts them ----
/**
 * @param {any} found @param {FindRoute & Record<string, any>} r
 * @param {{ hrefFor: (r: any) => string, agents: Map<string, any>, open: (key: string, dflt: boolean) => boolean, today: string, current: (p: any) => boolean }} o
 */
export function findSpineTpl(found, r, { hrefFor, agents, open, today, current }) {
  const pname = namesOf(authorsIn(found));   // two authors with one short name read apart (Live's one rule)
  const partial = !!found?.counts?.partial;
  const keep = (/** @type {string} */ href) => carry(href, r);
  const mark = (/** @type {any} */ who) => { const a = agents.get(who); return a ? html`<span class="or-tree-icon">${markTpl(a.app)}</span>` : ic("chat"); };
  /** @param {{ level: number, key: string, toggle?: boolean, isOpen?: boolean, href?: string, button?: boolean, icon?: any, label: any, count?: any, cur?: boolean, cls?: string }} o */
  const row = (o) => html`<div class=${`or-tree-row${o.cls ? ` ${o.cls}` : ""}`} data-level=${o.level} data-key=${o.key}>${
    o.toggle ? html`<button class="or-tree-toggle" type="button" aria-expanded=${String(!!o.isOpen)} aria-label=${o.isOpen ? "Close" : "Open"} data-ptoggle=${o.key}></button>` : html`<span class="or-tree-spacer"></span>`}${
    o.button ? html`<button class="or-tree-item" type="button" data-ptoggle=${o.key} aria-expanded=${String(!!o.isOpen)}>${o.icon ?? nothing}<span class="or-tree-label">${o.label}</span>${o.count ?? nothing}</button>`
      : html`<a class="or-tree-item" href=${o.href ?? "/home"} aria-current=${o.cur ? "page" : nothing}>${o.icon ?? nothing}<span class="or-tree-label">${o.label}</span>${o.count ?? nothing}</a>`}</div>`;
  const count = (/** @type {any} */ n) => (n || n === 0 ? html`<span class="or-tree-count">${n}</span>` : nothing);
  const postRow = (/** @type {any} */ p, /** @type {number} */ lv, /** @type {string} */ under) => row({ level: lv, key: `fp:${p.date}/${under}/${p.slug}`, href: keep(p.link), cur: current(p), icon: mark(p.author), label: html`${p.title}<span class="or-tree-sub"> · ${pname(p.author)}</span>` });
  /** A day's matching pieces: its front page, each journal (matching, or holding matching posts) with those posts, then Other posts. */
  const dayRows = (/** @type {any} */ d, /** @type {number} */ lv) => {
    const ps = d.pieces ?? [], out = [];
    for (const p of ps.filter((/** @type {any} */ x) => x.kind === "front-page")) out.push(row({ level: lv, key: `ff:${d.date}`, href: keep(p.link), cur: current(p), icon: ic("document"), label: FWORDS.kinds["front-page"] }));
    const journals = new Map();
    for (const p of ps) if (p.kind === "journal") journals.set(p.slug, { piece: p, name: p.place?.[1] ?? p.title, link: p.link, posts: [] });
    for (const p of ps) if (p.kind === "post") for (const j of p.under ?? []) { if (!journals.has(j.slug)) journals.set(j.slug, { piece: null, name: j.name, link: j.link, posts: [] }); journals.get(j.slug).posts.push(p); }
    for (const [slug, j] of journals) {
      const key = `fj:${d.date}/${slug}`, has = j.posts.length > 0, o = open(key, !!r.q || (!!j.piece && current(j.piece)) || j.posts.some(current));
      out.push(row({ level: lv, key, toggle: has, isOpen: o, href: keep(j.link), cur: !!j.piece && current(j.piece), icon: ic("app-library"), label: treeName(j.name), count: has ? count(j.posts.length) : nothing, cls: j.piece ? "" : "press-container" }));
      if (has && o) for (const p of j.posts) out.push(postRow(p, lv + 1, slug));
    }
    const other = ps.filter((/** @type {any} */ p) => p.kind === "post" && !(p.under ?? []).length);
    if (other.length && other[0].structured) {
      const key = `fo:${d.date}`, o = open(key, !!r.q || other.some(current));
      out.push(row({ level: lv, key, toggle: true, isOpen: o, button: true, label: FWORDS.otherPosts, count: count(other.length) }));
      if (o) for (const p of other) out.push(postRow(p, lv + 1, ""));
    } else for (const p of other) out.push(postRow(p, lv, ""));
    // The spine carries a bounded number of pieces (press-find.mjs): a day cut short says how many more, and opens that day's results.
    if (d.more) out.push(row({ level: lv, key: `fm:${d.date}`, href: hrefFor({ ...findOnly(r), date: d.date, read: undefined }), label: html`<span class="or-tree-sub">${FWORDS.more(d.more)} →</span>` }));
    return out;
  };
  const dayTpl = (/** @type {any} */ d, /** @type {number} */ lv) => {
    const key = `fd:${d.date}`, loaded = Array.isArray(d.pieces), isToday = d.date === today;
    const o = loaded && d.count > 0 && open(key, isToday || !!r.q || d.date === r.date);
    const label = isToday ? html`<b>${d.label}</b><span class="or-tree-sub"> · ${FWORDS.today}</span>` : d.label;
    return [row({ level: lv, key, toggle: loaded && d.count > 0, isOpen: o && d.count > 0, href: hrefFor({ ...findOnly(r), date: d.date, read: undefined }), label, count: o ? nothing : count(d.partial ? cnt(d.count, true) : cnt(d.count, false)) }), ...(o ? dayRows(d, lv + 1) : [])];
  };
  const rows = (found?.groups ?? []).flatMap((/** @type {any} */ g) => {
    if (g.key === "today" || g.key === "week") return g.days.flatMap((/** @type {any} */ d) => dayTpl(d, 0));
    const key = `fg:${g.key}`, o = open(key, g.folded === false);
    return [row({ level: 0, key, toggle: true, isOpen: o, button: true, label: g.label, count: o ? nothing : count(cnt(g.count, partial)) }), ...(o ? g.days.flatMap((/** @type {any} */ d) => dayTpl(d, 1)) : [])];
  });
  return html`<p class="press-fsum" role="status">${summaryWords(found, r)}</p><nav class="or-tree press-tree" aria-label="The Press, what matches">${rows.length ? rows : html`<p class="v2-none">${partial ? FWORDS.noMatchRead : FWORDS.noMatch}</p>`}</nav>`;
}

// ---- the main area: the results, grouped by day ----
/**
 * @param {any} found @param {FindRoute & Record<string, any>} r
 * @param {{ hrefFor: (r: any) => string, agents: Map<string, any>, seats: any, when: (iso: any, date: string) => string, allStreams: boolean, podWhy?: string }} o
 */
export function resultsTpl(found, r, { hrefFor, agents, seats, when, allStreams, podWhy = "" }) {
  const pname = namesOf(authorsIn(found));   // two authors with one short name read apart (Live's one rule)
  const c = found?.counts ?? null, partial = !!c?.partial, words = found?.words ?? [];
  const base = findOnly(r);
  const to = (/** @type {Record<string, string | undefined>} */ patch) => hrefFor({ ...base, ...patch, read: undefined, ...(r.date && !("date" in patch) ? { date: r.date } : {}) });
  const chip = (/** @type {string} */ href, /** @type {any} */ label, /** @type {any} */ n, /** @type {boolean} */ on) =>
    html`<a class=${`or-chip${on ? " on" : ""}`} href=${href} aria-current=${on ? "true" : nothing} ?data-zero=${n === 0}>${label} <span class="or-chip-count">${n}</span></a>`;
  const SHOW = 5;
  const streams = c?.ws ?? [], shownStreams = allStreams || streams.length <= SHOW + 1 ? streams : streams.filter((/** @type {any} */ s, /** @type {number} */ i) => i < SHOW || s.id === r.ws);
  const rows = c ? html`<div class="or-chip-rows press-rows">
    <div class="or-chip-row" role="group" aria-label=${FWORDS.kind}><span class="or-chip-row-label">${FWORDS.kind}</span>${chip(to({ fkind: undefined }), FWORDS.all, cnt(c.kind.all, partial), !r.fkind)}${
      KINDS.map((k) => chip(to({ fkind: k }), FWORDS.kinds[/** @type {"post"} */ (k)], cnt(c.kind[k], partial), r.fkind === k))}</div>
    <div class="or-chip-row" role="group" aria-label=${FWORDS.workstream}><span class="or-chip-row-label">${FWORDS.workstream}</span>${chip(to({ ws: undefined }), FWORDS.all, cnt(c.wsAll, partial), !r.ws)}${
      shownStreams.map((/** @type {any} */ s) => chip(to({ ws: s.id }), s.name, cnt(s.count, partial), r.ws === s.id))}${
      shownStreams.length < streams.length ? html`<button class="or-act press-wsmore" type="button" data-pwsmore>${FWORDS.moreStreams(streams.length - shownStreams.length)}</button>` : nothing}</div>
    <div class="or-chip-row" role="group" aria-label=${FWORDS.author}><span class="or-chip-row-label">${FWORDS.author}</span>${authorMenu(r, c, seats, to, partial)}</div></div>` : nothing;
  const notes = [podWhy, found?.unknown?.whys?.length ? FWORDS.unread(found.unknown.whys.join("; ")) : "", found?.unknown?.bounded ? FWORDS.bounded(found.unknown.bounded.days) : "", found?.unknown?.broken ? FWORDS.broken(found.unknown.broken) : ""].filter(Boolean);
  // On a computer the search box is the sidebar's alone: the heading line reads "1 result across 1 day · Clear · Newest
  // first". On a phone the box sits over the results, with its own Clear.
  const dot = (/** @type {string} */ cls = "") => html`<span class=${`press-rsep${cls}`} aria-hidden="true">·</span>`;
  const head = html`<header class="press-rhead"><label class="or-search lg press-q v2-phone-only">${trusted(icon("search", { size: 16 }))}<input type="search" data-pq placeholder=${FWORDS.search} aria-label=${FWORDS.search} autocomplete="off" spellcheck="false" .value=${live(r.q ?? "")}>${
    r.q ? html`<button class="or-act press-qclear" type="button" data-pclear>${FWORDS.clear}</button>` : nothing}</label>${
    found?.total ? html`<span class="press-rcount">${FWORDS.results(cnt(found.total, partial), found.days)}</span>${
      r.q ? html`${dot(" v2-desk-only")}<button class="or-act press-rclear v2-desk-only" type="button" data-pclear>${FWORDS.clear}</button>` : nothing}${dot()}<span class="press-order">${FWORDS.newest}</span>` : nothing}</header>`;
  const result = (/** @type {any} */ x) => {
    const a = agents.get(x.author), t = when(x.at, x.date);
    const glyph = x.kind === "front-page" ? ic("document") : x.kind === "journal" ? ic("app-library") : a ? html`<span class="or-tree-icon">${markTpl(a.app)}</span>` : ic("chat");
    return html`<li><a class="press-result" href=${carry(x.link, r)}><span class="press-rglyph">${glyph}</span><span class="press-rbody"><span class="press-rplace">${(x.place ?? []).join(" › ")}</span><span class="press-rtitle">${hits(x.title, words)}</span>${
      x.snippet ? html`<span class="press-rsum">${hits(x.snippet, words)}</span>` : x.summary ? html`<span class="press-rsum">${hits(x.summary, words)}</span>` : nothing}</span><span class="press-rby">${a ? markTpl(a.app) : nothing}${pname(x.author)}${t ? ` · ${t}` : ""}</span></a></li>`;
  };
  const groups = (found?.results ?? []).map((/** @type {any} */ g) => html`<section class="press-rday"><h3 class="press-rdayh">${g.label}${g.date === found.today ? ` · ${FWORDS.today}` : ""} <span class="press-rdayn">${g.count}</span></h3><ul class="press-rlist">${g.results.map(result)}</ul></section>`);
  const more = found?.more ? html`<div class="press-more"><span>${FWORDS.more(found.more)}</span><button class="or-act main" type="button" data-pmore>${FWORDS.show}</button></div>` : nothing;
  const empty = found && !found.total ? html`<p class="v2-none press-nomatch">${partial ? FWORDS.noMatchRead : FWORDS.noMatch} <a class="or-act main" href=${hrefFor({ read: undefined })}>${FWORDS.clear}</a></p>` : nothing;
  return html`<div class="press-page press-results">${head}${rows}${notes.map((n) => html`<p class="v2-sub press-rnote" role="note">${n}</p>`)}${groups}${more}${empty}</div>`;
}
/** The Author row's menu in the main area ("Anyone · a rig, a pod or an agent ▾"). */
function authorMenu(/** @type {any} */ r, /** @type {any} */ c, /** @type {any} */ seats, /** @type {any} */ to, /** @type {boolean} */ partial) {
  const item = (/** @type {string} */ href, /** @type {any} */ label, /** @type {any} */ n, /** @type {boolean} */ on) =>
    html`<a href=${href} aria-current=${on ? "true" : nothing} ?data-zero=${n === 0}>${label}${n === null || n === undefined ? nothing : html` <span class="or-chip-count">${n}</span>`}</a>`;
  return html`<or-menu kind="nav" label=${FWORDS.author}><details class="or-menu left press-fmenu"><summary class=${`or-chip${r.author ? " on" : ""}`}>${r.author ? authorLabel(r.author) : html`${FWORDS.anyone} <span class="press-hint">${FWORDS.anyoneHint}</span>`}<span class="press-caret" aria-hidden="true"></span></summary><nav class="or-menu-panel press-fpanel" aria-label=${FWORDS.author}>${authorItems(r, c, seats, to, item, partial)}</nav></details></or-menu>${
    r.author ? html`<a class="press-fclear" href=${to({ author: undefined })} aria-label=${`${FWORDS.clear} ${FWORDS.author}`}>×</a>` : nothing}`;
}

// ---- "Read these days" ----
/**
 * The stepper over a piece while reading: the days from `read` through today, oldest first, each opening that day; the one being read;
 * Stop; "Next day →"; and the last step, "Now · Needs you, <N> waiting" (N as Needs you serves it; unknown says no number).
 * @param {{ dates: { date: string, label: string }[], cur: string, read: string, needs: string | number | null, hrefFor: (r: any) => string, stopHref: string }} o
 */
export function stepperTpl({ dates, cur, read, needs, hrefFor, stopHref }) {
  const days = dates.filter((d) => d.date >= read).sort((a, b) => (a.date < b.date ? -1 : 1));
  const at = days.findIndex((d) => d.date === cur), next = at >= 0 ? days[at + 1] : days.find((d) => d.date > cur);
  const last = at === days.length - 1;
  const chip = (/** @type {{ date: string, label: string }} */ d, /** @type {number} */ i) => html`<li class=${`press-step${i < at ? " done" : ""}`}><a href=${hrefFor({ date: d.date, read })} aria-current=${d.date === cur ? "step" : nothing}>${
    i < at ? trusted(`<span class="press-stepck" aria-hidden="true">${icon("check", { size: 12 })}</span>`) : nothing}${d.label}</a></li>`;
  const now = html`<li class=${`press-step press-now${last ? " here" : ""}`}><a href="/needs">${FWORDS.now} · ${FWORDS.needsYou(needs)}</a></li>`;
  // On a phone the day chips scroll sideways, so the destination ("Now · Needs you") also sits by Stop and Next, never off screen (at 390 px wide).
  // One of the two shows at a time (home.css).
  const nowAct = html`<a class=${`or-act press-now-act${last ? " here" : ""}`} href="/needs">${FWORDS.now} · ${FWORDS.needsYou(needs)}</a>`;
  return html`<nav class="press-steps" aria-label=${FWORDS.readThese}><span class="press-stepsk">${FWORDS.readThese}</span><ol>${days.map(chip)}${now}</ol><span class="press-stepacts"><a class="or-act" href=${stopHref}>${FWORDS.stop}</a>${
    next ? html`<a class="or-btn primary small press-next" href=${hrefFor({ date: next.date, read })}>${FWORDS.nextDay}</a>` : nothing}${nowAct}</span></nav>`;
}
/** Needs you's served count for the last step, from the badge's read ({ count, partial }): a number, "n+", or null when unknown. @param {any} b */
export function needsCount(b) {
  if (!b || typeof b.count !== "number") return null;
  if (b.partial) return b.count > 0 ? `${b.count}+` : null;
  return b.count;
}
