// Briefing editions (Home). One file per revision, <YYYY-MM-DD>-r<n>.json; a published revision is never rewritten; a correction is the
// next revision. The lead writes them; Studio only reads. An edition that breaks any rule is shown as unreadable with every reason,
// never half-shown.
// Team digests and workstream editions are the same files in subfolders of the same folder (teams/<team>/, workstreams/<id>/), two more
// kinds of edition checked by this one validator: a team's lead writes the day's digest of what its agents did, line by line with links to
// the real work; a workstream's coordinator writes an edition from its teams' digests.
import fs from "node:fs";
import path from "node:path";
import { evidenceTarget } from "./planproof.mjs";
import { readRegular } from "./read-regular.mjs";

export const SCHEMA = "openrig.studio-briefing.v1";
export const FILE = /^(\d{4}-\d{2}-\d{2})-r([1-9]\d{0,2})\.json$/;
const SECTION_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const STREAM = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SEAT = /^[A-Za-z0-9][\w.-]*@[A-Za-z0-9][\w.-]*$/;
const KINDS = ["item", "slice", "mission", "file", "url", "decision", "change"];
export const EDITION_KINDS = ["daily", "welcome", "team", "workstream"];
const TEAM = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const DECISION = /^decision-\d{8}-\d{4}-[a-z0-9]+(?:-[a-z0-9]+)*$/;
// A change: <repo>@<revision> or <repo>@<base>..<revision>, the repo and commits of a code-result manifest (openrig.code-result/v1).
// The repo may start with its host (github.com/owner/name), so a reader can open the change itself.
const CHANGE = /^(?:([a-z0-9-]+(?:\.[a-z0-9-]+)+)\/(?=[^/@]+\/))?([A-Za-z0-9][\w.-]{0,80}(?:\/[A-Za-z0-9][\w.-]{0,80})?)@(?:([0-9a-f]{7,64})\.\.)?([0-9a-f]{7,64})$/;   // SHA-1 or SHA-256 commit ids, as code results may carry
// Where a change opens on the forges whose links we know; any other host (or none) shows the change without a link.
const FORGES = { "github.com": { commit: "/commit/", compare: "/compare/" }, "gitlab.com": { commit: "/-/commit/", compare: "/-/compare/" } };
const MAX_LINES = 120, MAX_LINE_LINKS = 12, MAX_FROM = 60;
const MAX_BYTES = 256 * 1024, MAX_SECTIONS = 24, MAX_MENTIONS = 60, SCAN = 120;   // the newest 120 files are read for the list
const ISO_Z = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?Z$/;

export const FEATURE_MAX_DAYS = 30;
export const realDate = (d) => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;
export const isoZ = (v) => { const m = typeof v === "string" && ISO_Z.exec(v); if (!m) return false; const t = Date.parse(v);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 16) === `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}`; };
const text = (v, max) => typeof v === "string" && v.trim().length > 0 && v.length <= max;
const optText = (v, max) => v === undefined || v === null || v === "" || text(v, max);

/** Mention markers [text](mention:N), N from 1. Returns the Ns used. */
export const markers = (s) => [...String(s ?? "").matchAll(/\[([^\]\n]{1,200})\]\(mention:(\d{1,3})\)/g)].map((m) => Number(m[2]));

/** A change mention's target split into { host, repo, base, revision, href }, or null. href opens the change on a known forge, else null. */
export function changeOf(t) {
  const m = CHANGE.exec(String(t ?? "")); if (!m) return null;
  const host = m[1] ?? null, repo = m[2], base = m[3] ?? null, revision = m[4], f = host && repo.includes("/") ? FORGES[host] : null;
  const href = f ? `https://${host}/${repo}${base ? `${f.compare}${base}...${revision}` : `${f.commit}${revision}`}` : null;
  return { host, repo, base, revision, href };
}

function targetOk(kind, t) {
  if (typeof t !== "string" || !t || t.length > 400) return false;
  // A link to the real work outside: https only, classified the way Work classifies evidence links (one classifier).
  if (kind === "url") return t.startsWith("https://") && evidenceTarget(t).kind === "url" && URL.canParse(t);
  if (kind === "decision") return t.length <= 120 && DECISION.test(t);
  if (kind === "change") return !!changeOf(t);
  if (kind === "item") return /^[A-Za-z0-9][\w.:-]{2,160}$/.test(t);
  if (kind === "slice" || kind === "mission") return /^[A-Za-z0-9][\w.-]{0,120}$/.test(t);
  const i = t.indexOf(":"); if (i < 1) return false;
  const root = t.slice(0, i), p = t.slice(i + 1);
  return /^[\w.-]{1,60}$/.test(root) && p.split("/").every((s) => /^[\w. -]+$/.test(s) && s !== "." && s !== "..");
}

/** One edition file's text → { edition } or { invalid: [reasons] }. name: the file name (its date and revision must match). */
export function parseEdition(raw, name) {
  const why = [];
  const fm = FILE.exec(name || "");
  if (!fm) return { invalid: ["the file name must be <YYYY-MM-DD>-r<n>.json"] };
  if (Buffer.byteLength(raw ?? "") > MAX_BYTES) return { invalid: [`it's larger than ${MAX_BYTES / 1024} KB`] };
  let j; try { j = JSON.parse(raw); } catch (e) { return { invalid: [`it isn't JSON (${String(e.message).slice(0, 80)})`] }; }
  if (!j || typeof j !== "object" || Array.isArray(j)) return { invalid: ["it isn't a JSON object"] };
  const id = name.slice(0, -5);
  if (j.schema !== SCHEMA) why.push(`schema must be ${SCHEMA}`);
  if (j.id !== id) why.push(`id must be the file's name without .json (${id})`);
  if (!realDate(j.date) || j.date !== fm[1]) why.push(`date must be a real date and match the file name (${fm[1]})`);
  if (j.revision !== Number(fm[2])) why.push(`revision must be ${fm[2]} (from the file name)`);
  if (!EDITION_KINDS.includes(j.kind)) why.push(`kind must be one of ${EDITION_KINDS.map((k) => `"${k}"`).join(", ")}`);
  // A team digest's title is optional (the page names it after the team and the day); every other kind has one.
  if (j.kind === "team" ? !optText(j.title, 160) : !text(j.title, 160)) why.push("title must be short text");
  if (!(typeof j.author === "string" && SEAT.test(j.author))) why.push("author must be a seat address (member@rig)");
  if (!isoZ(j.writtenAt)) why.push("writtenAt must be an ISO UTC time ending in Z");
  if (j.fixture !== undefined && typeof j.fixture !== "boolean") why.push("fixture, when given, must be true or false");
  // The featured edition (featuredUntil): Home opens on this edition until that day (inclusive), e.g. a welcome.
  // Only a "welcome" edition may be featured, and for at most FEATURE_MAX_DAYS after its own date, so no edition can
  // hold Home over the dailies for good.
  if (j.featuredUntil !== undefined) {
    if (!realDate(j.featuredUntil)) why.push("featuredUntil, when given, must be a real date (YYYY-MM-DD)");
    else if (j.kind !== "welcome") why.push('featuredUntil is only for a "welcome" edition');
    else if (realDate(j.date) && (j.featuredUntil < j.date || (Date.parse(j.featuredUntil) - Date.parse(j.date)) / 864e5 > FEATURE_MAX_DAYS)) why.push(`featuredUntil must be on or within ${FEATURE_MAX_DAYS} days after the edition's date`);
  }
  // A welcome edition from the OpenRig team reads "From OpenRig", like the built-in one (author stays the real seat).
  if (j.from !== undefined && !(j.kind === "welcome" && text(j.from, 40))) why.push('from, when given, must be short text on a "welcome" edition');
  // Two small conventions the lead may write for the front page: a top-level standfirst (one
  // plain line under the headline) and lead: true on the one section that leads it. Both optional; without them the front page derives.
  if (j.standfirst !== undefined && !text(j.standfirst, 300)) why.push("standfirst, when given, must be short text (at most 300 characters)");
  // The fields that belong to one kind only.
  if (j.kind !== "team" && (j.team !== undefined || j.lines !== undefined)) why.push('team and lines are only for a "team" digest');
  if (j.kind !== "workstream" && (j.workstream !== undefined || j.digests !== undefined)) why.push('workstream and digests are only for a "workstream" edition');
  // A team digest: the day's lines, one per thing an agent did, each one sentence with links to the real work. No sections.
  const lines = j.kind === "team" ? (Array.isArray(j.lines) ? j.lines : null) : [];
  if (j.kind === "team") {
    if (!(typeof j.team === "string" && TEAM.test(j.team) && j.team.length <= 40)) why.push("team must be the team's id (lowercase letters, digits and -)");
    if (j.sections !== undefined) why.push('a "team" digest has lines, not sections');
    // The team's name as people know it (Core's pod label, written by the digests skill when it drafts), so the page needs no Core read.
    if (!optText(j.label, 80)) why.push("label must be short text (the team's name)");
    if (!lines || lines.length < 1 || lines.length > MAX_LINES) why.push(`lines must list 1 to ${MAX_LINES} lines`);
    (lines ?? []).forEach((l, i) => {
      const p = (m) => why.push(`lines[${i}]: ${m}`);
      if (!l || typeof l !== "object") return p("must be an object");
      if (!(typeof l.who === "string" && SEAT.test(l.who))) p("who must be a seat address (member@rig)");
      if (!isoZ(l.at)) p("at must be an ISO UTC time ending in Z");
      if (!(text(l.what, 300) && !/\n/.test(l.what))) p("what must be one line of text (at most 300 characters)");
      if (!(l.workstream === null || l.workstream === undefined || (typeof l.workstream === "string" && STREAM.test(l.workstream) && l.workstream.length <= 40))) p("workstream must be a workstream id or null");
      const ls = l.links === undefined ? [] : l.links;
      if (!Array.isArray(ls) || ls.length > MAX_LINE_LINKS) return p(`links must be a list of at most ${MAX_LINE_LINKS}`);
      ls.forEach((m, k) => { if (!(m && KINDS.includes(m.kind) && targetOk(m.kind, m.target) && text(m.text, 120))) p(`links[${k}] must be { kind: ${KINDS.join("|")}, target, text }`); });
      for (const n of markers(l.what)) if (n < 1 || n > ls.length) p(`what points at mention:${n}, which doesn't exist`);
    });
  }
  // A workstream edition: its own id, the team digests it was written from, and stories that name the digest they come from.
  const digests = j.kind === "workstream" ? (Array.isArray(j.digests) ? j.digests : null) : [];
  if (j.kind === "workstream") {
    if (!(typeof j.workstream === "string" && STREAM.test(j.workstream) && j.workstream.length <= 40)) why.push("workstream must be the workstream's id");
    if (!digests || digests.length < 1 || digests.length > MAX_FROM) why.push(`digests must list the 1 to ${MAX_FROM} team digests it was written from`);
    (digests ?? []).forEach((d, i) => {
      if (!(d && typeof d.team === "string" && TEAM.test(d.team) && realDate(d.date) && Number.isInteger(d.revision) && d.revision >= 1 && d.revision <= 999))
        why.push(`digests[${i}] must be { team, date, revision }`);
    });
  }
  const sections = j.kind === "team" ? [] : Array.isArray(j.sections) ? j.sections : null;
  if ((sections ?? []).filter((s) => s?.lead === true).length > 1) why.push("only one section can lead (lead: true)");
  if (j.kind !== "team" && (!sections || sections.length < 1 || sections.length > MAX_SECTIONS)) why.push(`sections must list 1 to ${MAX_SECTIONS} sections`);
  const ids = new Set();
  (sections ?? []).forEach((s, i) => {
    const p = (m) => why.push(`sections[${i}]${s?.id ? ` (${s.id})` : ""}: ${m}`);
    if (!s || typeof s !== "object") return p("must be an object");
    if (!(typeof s.id === "string" && SECTION_ID.test(s.id) && s.id.length <= 60)) p("id must be lowercase letters, digits and -");
    else if (ids.has(s.id)) p("id is used twice"); else ids.add(s.id);
    if (!(s.workstream === null || s.workstream === undefined || (typeof s.workstream === "string" && STREAM.test(s.workstream) && s.workstream.length <= 40))) p("workstream must be a workstream id or null");
    if (!(typeof s.author === "string" && SEAT.test(s.author))) p("author must be a seat address");
    if (!text(s.headline, 200)) p("headline must be short text");
    for (const k of ["done", "next", "atRisk"]) if (!optText(s[k], 2000)) p(`${k}, when given, must be text`);
    // A pinned welcome: a section may carry plain body text (paragraphs, '- ' bullets,
    // **bold**) instead of Done/Next/At risk, so a welcome reads as a welcome.
    if (!optText(s.body, 4000)) p("body, when given, must be text (at most 4000 characters)");
    if (s.lead !== undefined && typeof s.lead !== "boolean") p("lead, when given, must be true or false");
    const ms = s.mentions === undefined ? [] : s.mentions;
    if (!Array.isArray(ms) || ms.length > MAX_MENTIONS) return p(`mentions must be a list of at most ${MAX_MENTIONS}`);
    ms.forEach((m, k) => { if (!(m && KINDS.includes(m.kind) && targetOk(m.kind, m.target) && text(m.text, 120))) p(`mentions[${k}] must be { kind: ${KINDS.join("|")}, target, text }`); });
    if (j.kind === "workstream") {
      if (s.workstream !== undefined && s.workstream !== null && s.workstream !== j.workstream) p("workstream must be this edition's workstream");
      if (s.digest !== undefined && !(s.digest && Array.isArray(digests) && digests.some((d) => d?.team === s.digest.team && (s.digest.date === undefined || d.date === s.digest.date))))
        p("digest must name one of the edition's digests ({ team, date? })");
    } else if (s.digest !== undefined) p('digest is only for a "workstream" edition');
    for (const k of ["headline", "done", "next", "atRisk", "body"]) for (const n of markers(s[k])) if (n < 1 || n > ms.length) p(`${k} points at mention:${n}, which doesn't exist`);
  });
  if (why.length) return { invalid: why };
  const mention = (m) => ({ kind: m.kind, target: m.target, text: m.text });
  return { edition: {
    id, date: j.date, revision: j.revision, kind: j.kind, title: j.title ? j.title.trim() : null, author: j.author, writtenAt: j.writtenAt, fixture: j.fixture === true, featuredUntil: j.featuredUntil ?? null, from: j.from ?? null, standfirst: j.standfirst ? j.standfirst.trim() : null,
    ...(j.kind === "team" ? { team: j.team, label: j.label ? j.label.trim() : null, lines: lines.map((l) => ({ who: l.who, at: l.at, what: l.what.trim(), workstream: l.workstream ?? null, links: (l.links ?? []).map(mention) })) } : {}),
    ...(j.kind === "workstream" ? { workstream: j.workstream, digests: digests.map((d) => ({ team: d.team, date: d.date, revision: d.revision })) } : {}),
    sections: sections.map((s) => ({ id: s.id, key: `${id}/${s.id}`, workstream: s.workstream ?? null, author: s.author, headline: s.headline.trim(),
      done: s.done || null, next: s.next || null, atRisk: s.atRisk || null, body: s.body || null, lead: s.lead === true, mentions: (s.mentions ?? []).map(mention),
      ...(s.digest ? { digest: { team: s.digest.team, date: s.digest.date ?? null } } : {}) })),
  } };
}

/** The edition files in a folder, oldest first: [{ name, id, date, n }] (bad names are ignored). */
export function editionFiles(names) {
  return (names ?? []).filter((n) => FILE.test(n) && realDate(FILE.exec(n)[1]))
    .map((n) => { const m = FILE.exec(n); return { name: n, id: n.slice(0, -5), date: m[1], n: Number(m[2]) }; })
    .sort((a, b) => (a.date !== b.date ? (a.date < b.date ? -1 : 1) : a.n - b.n));
}

/**
 * The editions folder from config: cfg.home.editions {root, path} inside cfg.roots (default the first root's project/briefings/).
 * Returns { dir } or { why } (no folder: Home says so).
 */
export function editionsDir(cfg) {
  const e = cfg?.home?.editions ?? null;
  const roots = cfg?.roots ?? {};
  const root = e?.root || Object.keys(roots)[0];
  const rel = e?.path ?? "project/briefings";
  if (!root || !roots[root]) return { why: "This machine has no folder for briefings set up." };
  if (!String(rel).split("/").filter(Boolean).every((s) => /^[\w. -]+$/.test(s) && s !== "." && s !== "..")) return { why: "The briefings folder setting isn't a plain path." };
  return { dir: path.join(roots[root], ...String(rel).split("/").filter(Boolean)), root, path: rel };
}

/**
 * Every day's newest revision, newest day first, plus unreadable ones with their reasons.
 * Returns { editions: [{ id, date, revision, kind, ... } | { id, date, invalid: [...] }], why? }.
 */
export function readEditions(dir, { readdir = (d) => fs.readdirSync(d), readFile = readSized, onReadError = null } = {}) {
  let names;
  try { names = readdir(dir); } catch (e) { if (e.code !== "ENOENT") onReadError?.({ file: dir, error: e }); return e.code === "ENOENT" ? { editions: [] } : { editions: [], why: `The briefings folder can't be read (${e.code ?? e.message}).` }; }
  const files = editionFiles(names);
  const bounded = files.length > SCAN;
  // The newest revision per day AND kind (a welcome and a daily on one day are both kept); an unreadable file is its own entry.
  const newest = new Map();
  for (const f of files.slice(-SCAN)) {
    let r; try { r = parseEdition(readFile(path.join(dir, f.name)), f.name); } catch (e) { onReadError?.({ file: path.join(dir, f.name), error: e }); r = { invalid: [`it can't be read (${e.code ?? e.message})`] }; }
    const e = r.edition ?? { id: f.id, date: f.date, n: f.n, invalid: r.invalid };
    const key = r.edition ? `${f.date}/${r.edition.kind}` : `${f.date}/?`;
    const had = newest.get(key);
    if (!had || (had.revision ?? had.n ?? 0) < (e.revision ?? e.n ?? 0)) newest.set(key, e);
  }
  // A day's unreadable file only stands if no readable revision of that day is newer.
  const out = [...newest.values()].filter((e) => !e.invalid || ![...newest.values()].some((x) => !x.invalid && x.date === e.date && x.revision > e.n))
    .sort((a, b) => (a.date !== b.date ? (a.date < b.date ? 1 : -1) : (b.revision ?? b.n) - (a.revision ?? a.n)));
  return { editions: out, bounded };
}

/** One revision by its id (<date>-r<n>), or null when there's no such file. */
export function readEdition(dir, id, { readFile = readSized } = {}) {
  const name = `${id}.json`;
  if (!FILE.test(name)) return null;
  let raw; try { raw = readFile(path.join(dir, name)); } catch (e) { return e.code === "ENOENT" ? null : { id, date: id.slice(0, 10), invalid: [`it can't be read (${e.code ?? e.message})`] }; }
  const r = parseEdition(raw, name);
  return r.edition ?? { id, date: id.slice(0, 10), invalid: r.invalid };
}

// Read a file only if it's a regular file within the size limit, from one descriptor that never follows a link or waits on a FIFO
// (the descriptor rule).
// Its reasons keep this reader's words: "it can't be read (too large)", "(not a regular file)".
const SIZED_CODES = { ETOOBIG: "too large", ENOTFILE: "not a regular file" };
function readSized(f) {
  try { return readRegular(f, MAX_BYTES, `it's larger than ${MAX_BYTES / 1024} KB`); }
  catch (e) { if (SIZED_CODES[e.code]) e.code = SIZED_CODES[e.code]; throw e; }
}
