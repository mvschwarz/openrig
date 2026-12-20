// What shipped, per day: Home's "Work shipped" (the Welcome view's chart and the front page's sidebar).
//
// Shipped means a finished work item a queue row closed done with
// a terminal close (no-follow-on), owned by one of this daemon's agent seats (a node whose runtime isn't a terminal), outside the self-test
// project, counted once on the day it closed. A handoff close (handed_off_to) is a step in a chain, so it isn't counted; neither are
// escalation, canceled, denied or superseded, nor a person's or an operator's row, nor OpenRig's own (Core's recovery, stuck-sweep and
// wake-escalation rows, or any other row daemon@<rig> raised). A network request an agent answered does count (answering it is that agent's work). A code result is counted like any other finished item:
// it isn't required. (Requiring a code-result manifest would count 0 for
// teams that never write one, even when their agents finished real work.)
// The close day is the row's tsUpdated in the compact list (it carries no close time): a note made after closing moves the item to the
// note's day. That's the price of the one read below; a Core close time in the compact list would remove it.
//
// Light on the daemon (keep Studio light: the one compact done-list read):
//   - GET /api/queue/list?state=done&updatedSince=<since>&sort=updated&compact=1, at most once per SHIPPED_TTL per daemon, shared by
//     everyone. Core answers newest first with no offset, so the read is widened (LIST_LIMIT, then 4x, up to LIST_MAX) until a page comes
//     back short; `since` then moves to the newest row read (less a small overlap), so later reads ask only for what changed. If LIST_MAX
//     rows still aren't all of them, the days before the oldest row read are partial, never a whole count.
//   - Reopened rows: after the first read, one short read per refresh for rows that went back to open since <since>, so a counted row that's
//     reopened stops counting until it closes again.
//   - Who the agent seats are comes from the same cached node read Studio already makes (context.mjs agentSeatsOf), not a new one.
//   - Kept on disk: after a refresh that changed something, what was read and the read point are saved to Studio's own records folder
//     (c.store.dir, the writer's only) as shipped-<daemonId>.json (0600, written whole then renamed). A restarted Studio's first refresh is
//     incremental. The file keeps only the last FILE_DAYS days (at most ROWS_KEPT rows); one that's unreadable, of another daemon or of an
//     older version (version 1 kept code-result verdicts) is ignored and replaced.
//
// One daemon only: this counts the rows of the daemon Studio is connected to (c.daemonId).
// opts.project (a project id) counts only rows tagged project:<id>. Without it, rows of the self-test project never count.
import fs from "node:fs";
import { isOpenRigHousekeeping } from "./housekeeping.mjs";
import { connectorRow } from "./items.mjs";
import path from "node:path";

export const SHIPPED_TTL = 300_000, LIST_LIMIT = 500, LIST_MAX = 16_000, OVERLAP_MS = 60_000, ROWS_KEPT = 20_000;
// The most days read back (keep Studio light): the last SHIPPED_DAYS days only.
export const SHIPPED_DAYS = 7;
// 3: which rows count changed (an answered network request counts; Core's own rows by its markers), so counts saved
// by an older Studio are read again rather than kept for up to FILE_DAYS.
export const FILE_VERSION = 3, FILE_DAYS = 14;
/** The closes that finish a work item terminal only, never a step in a chain or a close without the work. */
export const FINISHED_CLOSES = new Set(["no-follow-on"]);
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const daemons = new Map();   // daemonId -> { at, since, coveredFrom, partialBefore }
const rows = new Map();      // daemonId \n qitemId -> { day, finished, owner, project }
const inflight = new Map();  // daemonId -> the refresh running now (resolves to null, or why it failed)
const loaded = new Set();    // daemonIds whose saved file this process has tried
/** Tests only: forget everything in memory, as a restarted Studio would (the saved file stays). */
export function _resetShipped() { daemons.clear(); rows.clear(); inflight.clear(); loaded.clear(); }

// The saved count: one file per daemon in Studio's records folder. Only a daemon id Studio validated names a file.
const SAFE_ID = /^[A-Za-z0-9_-]{8,80}$/;
const fileOf = (dir, key) => (dir && SAFE_ID.test(key) ? path.join(dir, `shipped-${key}.json`) : null);
function load(dir, key) {
  const f = fileOf(dir, key);
  if (!f) return;
  let doc;
  try { doc = JSON.parse(fs.readFileSync(f, "utf8")); } catch { return; }   // none yet, or unreadable: a cold read, then replaced
  if (doc?.version !== FILE_VERSION || doc.daemonId !== key || typeof doc.since !== "string" || typeof doc.coveredFrom !== "string" || !doc.rows || typeof doc.rows !== "object") return;
  // at: 0, so the first request refreshes, incrementally from `since`.
  daemons.set(key, { at: 0, since: doc.since, coveredFrom: doc.coveredFrom, partialBefore: typeof doc.partialBefore === "string" ? doc.partialBefore : null });
  for (const [id, v] of Object.entries(doc.rows).slice(0, ROWS_KEPT)) if (v && typeof v === "object") rows.set(`${key}\n${id}`, v);
}
function save(dir, key, now) {
  const f = fileOf(dir, key), d = daemons.get(key);
  if (!f || !d) return;
  const keepFrom = new Date(now - FILE_DAYS * 86_400_000).toISOString().slice(0, 10);
  const out = {};
  let n = 0;
  for (const [k, v] of rows) {
    if (!k.startsWith(`${key}\n`) || n >= ROWS_KEPT || (v.day ?? "") < keepFrom) continue;
    out[k.slice(key.length + 1)] = v; n += 1;
  }
  const doc = { version: FILE_VERSION, daemonId: key, since: d.since, coveredFrom: d.coveredFrom, partialBefore: d.partialBefore ?? null, rows: out };
  const tmp = `${f}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(doc), { mode: 0o600 });
    fs.renameSync(tmp, f);
  } catch { try { fs.rmSync(tmp, { force: true }); } catch { /* a guard only */ } }   // not saved: the next refresh tries again
}

const tagValue = (row, prefix) => (Array.isArray(row?.tags) ? row.tags : []).find((t) => typeof t === "string" && t.startsWith(prefix))?.slice(prefix.length) ?? null;

// Every row of a state updated since a time, widening the read until a page comes back short (Core answers newest first and has no
// offset). { list, complete } (complete is false when even `max` rows weren't all of them), or null when the read failed.
async function readAll(daemon, { state, updatedSince }, max = LIST_MAX) {
  for (let limit = Math.min(LIST_LIMIT, max); ; limit = Math.min(limit * 4, max)) {
    const q = new URLSearchParams({ state, updatedSince, sort: "updated", limit: String(limit), compact: "1" });
    const r = await daemon(`/api/queue/list?${q}`).catch(() => null);
    const list = r?.status === 200 && Array.isArray(r.body) ? r.body : null;
    if (!list) return null;
    if (list.length < limit) return { list, complete: true };
    if (limit >= max) return { list, complete: false };
  }
}

// One refresh of a daemon's rows: the done rows since the last read (or the window's start). Returns null, or why it couldn't read.
async function refresh(key, daemon, fromIso, now, dir = null) {
  let d = daemons.get(key);
  // A wider window than seen so far reads from its start; otherwise only what changed since the last read.
  const first = !d || fromIso < d.coveredFrom;
  // Never further back than the window: a Studio that was off for weeks restarts from the window's start, not from its old read point.
  const since = first ? fromIso : new Date(Math.max(Date.parse(d.since) - OVERLAP_MS, Date.parse(fromIso))).toISOString();
  const listed = await readAll(daemon, { state: "done", updatedSince: since });
  if (!listed) return "What shipped couldn't be read just now.";
  const { list, complete } = listed;
  // Rows that went back to open since the last read stop counting until they close again.
  if (!first) {
    const open = await readAll(daemon, { state: "pending,in-progress,blocked", updatedSince: since }, LIST_LIMIT);
    for (const row of open?.list ?? []) if (typeof row?.qitemId === "string") rows.delete(`${key}\n${row.qitemId}`);
  }
  let changed = 0;
  for (const row of list) {
    if (row?.state !== "done" || typeof row.qitemId !== "string" || typeof row.tsUpdated !== "string" || !DAY.test(row.tsUpdated.slice(0, 10))) continue;
    const k = `${key}\n${row.qitemId}`;
    // OpenRig's own rows (about 16% of one daemon's no-follow-on closes; the stuck sweep and wake escalations
    // too) aren't work anyone shipped, even when an agent closes them no-follow-on (lib/housekeeping.mjs).
    // An answered network request IS work shipped (answering is that agent's whole job), so of daemon@kernel's rows only
    // Core's connector rows count; its other daemon@ rows (stream intake, gateway deliveries, notices) stay out, as before.
    const openrig = isOpenRigHousekeeping(row) || (/^daemon@/.test(String(row.sourceSession ?? "")) && !connectorRow(row));
    const v = { day: row.tsUpdated.slice(0, 10), finished: !openrig && FINISHED_CLOSES.has(String(row.closureReason ?? "")),
      owner: typeof row.destinationSession === "string" ? row.destinationSession : null, project: tagValue(row, "project:") };
    const had = rows.get(k);
    if (had && had.day === v.day && had.finished === v.finished && had.owner === v.owner && had.project === v.project) continue;
    if (!had && rows.size >= ROWS_KEPT) rows.delete(rows.keys().next().value);
    rows.set(k, v); changed += 1;
  }
  // Move on only past what was really read: the newest row seen (the list is newest first). With nothing new, keep the last point.
  const newest = list.reduce((m, r) => (typeof r?.tsUpdated === "string" && r.tsUpdated > m ? r.tsUpdated : m), "");
  const oldest = list.reduce((m, r) => (typeof r?.tsUpdated === "string" && (!m || r.tsUpdated < m) ? r.tsUpdated : m), "");
  // Not all of it (LIST_MAX rows weren't every row since <since>): the days before the oldest row read stay partial.
  const partialBefore = !complete ? oldest : first ? null : (d?.partialBefore ?? null);
  d = { at: now(), since: newest || (first ? fromIso : d.since), coveredFrom: d && d.coveredFrom < fromIso ? d.coveredFrom : fromIso, partialBefore };
  if (daemons.size >= 50 && !daemons.has(key)) daemons.delete(daemons.keys().next().value);
  daemons.set(key, d);
  // Saved only when something changed, so a quiet refresh writes nothing.
  if (dir && changed) save(dir, key, now());
  return null;
}

// The refresh running now for this daemon, or a new one: concurrent callers share one read.
function shared(key, run) {
  let p = inflight.get(key);
  if (!p) { p = run().finally(() => inflight.delete(key)); inflight.set(key, p); }
  return p;
}

/**
 * shippedPerDay(c, daemon, { from, to, seats, project? }) -> { known: true, perDay: { <YYYY-MM-DD>: n }, partial, countedFrom } | { known: false, why }.
 * seats: the daemon's agent seats (context.mjs agentSeatsOf); without them nothing is counted (known: false), never a guess.
 * Only the last SHIPPED_DAYS days are counted (countedFrom); a window reaching further answers partial, with 0 for the earlier days.
 * Every day from `from` to `to` (inclusive, YYYY-MM-DD) is present; a day with nothing shipped is 0.
 */
export async function shippedPerDay(c, daemon, { from, to, seats = null, project = null, now = Date.now } = {}) {
  if (!DAY.test(String(from)) || !DAY.test(String(to)) || from > to) return { known: false, why: "The days to count weren't given." };
  if (!(seats instanceof Set)) return { known: false, why: "What shipped couldn't be counted just now." };
  const key = String(c?.daemonId ?? "");
  // Studio's own records folder, written only by the host holding its writer lease (lib/store.mjs); read by any.
  const dir = typeof c?.store?.dir === "string" ? c.store.dir : null, writeDir = dir && c.store.writable ? dir : null;
  if (!loaded.has(key) && !daemons.has(key)) { loaded.add(key); load(dir, key); }
  let d = daemons.get(key);
  // Read back no further than SHIPPED_DAYS (today included); the days before stay in the answer, as 0 and partial.
  const floor = new Date(now() - (SHIPPED_DAYS - 1) * 86_400_000).toISOString().slice(0, 10);
  const counted = from < floor ? floor : from;
  const fromIso = `${counted}T00:00:00.000Z`, askIso = `${from}T00:00:00.000Z`;
  const stale = (x) => !x || now() - x.at >= SHIPPED_TTL || fromIso < x.coveredFrom;
  if (stale(d)) {
    let why = await shared(key, () => refresh(key, daemon, fromIso, now, writeDir));
    d = daemons.get(key);
    // The read joined was for a narrower window: one more, for ours.
    if (!why && d && fromIso < d.coveredFrom) { why = await shared(key, () => refresh(key, daemon, fromIso, now, writeDir)); d = daemons.get(key); }
    if (why || !d) return { known: false, why: why ?? "What shipped couldn't be read just now." };
  }
  const perDay = {};
  for (let t = new Date(askIso); t.toISOString().slice(0, 10) <= to; t = new Date(t.getTime() + 86_400_000)) perDay[t.toISOString().slice(0, 10)] = 0;
  for (const [k, v] of rows) {
    if (!k.startsWith(`${key}\n`) || !v.finished || !seats.has(v.owner) || !(v.day in perDay)) continue;
    if (project ? v.project !== project : v.project === "selftest") continue;
    perDay[v.day] += 1;
  }
  return { known: true, perDay, partial: counted !== from || (!!d.partialBefore && fromIso < d.partialBefore), countedFrom: counted };
}
