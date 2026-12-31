// Decisions you can point to: reading and writing the records in Core's stream.
// A record is a stream item tagged `decision` whose body decision-record.mjs writes and checks. Core keeps the audit; this module derives
// what a person sees from it:
// - status: changed (a newer record REPLACES it), retired (archived with no successor), else active;
// - citations: reader actions that link a queue row (`rig stream act <id> --work <row>`), the writer's own link to the source row aside.
// Core limits designed around:
// - re-emitting an id returns the OLD item, so the writer compares bodies and takes the next free suffix;
// - an unreferenced item is pruned after 30 days or past 20,000, and archiving doesn't keep it, so the writer links the source row with
//   one `act` and the record is then kept at any age;
// - bodies truncate past 16 KiB, so the field limits keep a record far below that and the source row stays the full pointer.
// Only a person's Decide writes a record (a delegated agent decision isn't the person's answer).
import { decisionId, format, parse, tagsOf, toApi, validate, covers } from "./decision-record.mjs";

const PAGE = 200, MAX_PAGES = 50;
const ID = /^decision-\d{8}-\d{4}-[a-z0-9-]{1,60}$/;
const QITEM = /^[A-Za-z0-9][\w.:-]{2,160}$/;

/** Every decision record, archived ones included, oldest first. { ok, items: [{ rec, archivedAt, emittedAt, by }], skipped, why? }.
 *  An item tagged `decision` whose body isn't a valid record is skipped and counted, never guessed at. */
export async function readAll(daemon) {
  const items = []; let after = null, skipped = 0;
  for (let page = 0; page < MAX_PAGES; page++) {
    const q = `hintTag=decision&includeArchived=true&limit=${PAGE}${after ? `&afterSortKey=${encodeURIComponent(after)}` : ""}`;
    const r = await daemon(`/api/stream/list?${q}`);
    if (r.status !== 200 || !Array.isArray(r.body)) return { ok: false, items, skipped, why: "Decisions couldn't be read from OpenRig just now." };
    for (const it of r.body) {
      const p = parse(it?.body);
      if (!p.ok || p.rec.id !== it.streamItemId) { skipped++; continue; }
      items.push({ rec: p.rec, archivedAt: it.archivedAt ?? null, emittedAt: it.tsEmitted ?? null, by: it.sourceSession ?? null });
    }
    if (r.body.length < PAGE) return { ok: true, items, skipped };
    after = r.body[r.body.length - 1]?.streamSortKey;
    if (!after) break;
  }
  return { ok: true, items, skipped, partial: true };
}

// Keep Studio light on the daemon. Decisions live in home's daemon only, so a screen makes one list read plus
// one actions read per decision, never a fan-out across machines; neither grows with agent count. Those reads are kept for a short while
// per daemon and shared by every screen (Work's count, the list, the agent column). The cache is filled only from a complete read and
// dropped on every write this host makes (Decide, Change, Retire). A citation recorded from an agent's terminal shows within CACHE_MS.
export const CACHE_MS = 15_000;
const cache = new Map();   // daemon key → { at, all: readAll + map, cites: Map id → Promise<citationsOf> }
export function invalidateDecisions(key = null) { if (key) cache.delete(key); else cache.clear(); }
/** The records (with status), from the cache when fresh. `key` names the daemon (the host's cfg.daemon). */
export async function cachedAll(daemon, key, now = Date.now()) {
  const c = cache.get(key);
  if (c && now - c.at < CACHE_MS) return c;
  const all = await readAll(daemon);
  const fresh = { at: now, all: { ...all, map: derive(all.items) }, cites: new Map() };
  if (all.ok && !all.partial && key) cache.set(key, fresh); else cache.delete(key);
  return fresh;
}
/** One decision's citations, read once per cache entry. */
export function cachedCites(daemon, entry, d) {
  if (!entry.cites.has(d.id)) entry.cites.set(d.id, citationsOf(daemon, d).then((r) => { if (!r.ok) entry.cites.delete(d.id); return r; }));
  return entry.cites.get(d.id);
}

/** Who wrote each derived decision (the stream item's sender), kept beside the api object rather than on it, so it never reaches a page. */
const writers = new WeakMap();

/** Each record with its status and its place in its chain. Returns a Map id → api object (status, replacedBy, history ids). */
export function derive(items) {
  const byId = new Map(items.map((x) => [x.rec.id, x]));
  const replacedBy = new Map();
  // The first replacement written stands (the Change route archives a later rival written at the same moment), so a rival never
  // becomes its successor, whatever order the rest are in.
  for (const x of items) if (x.rec.replaces && byId.has(x.rec.replaces) && !replacedBy.has(x.rec.replaces)) replacedBy.set(x.rec.replaces, x.rec.id);
  const out = new Map();
  for (const x of items) {
    const next = replacedBy.get(x.rec.id) ?? null;
    const status = next ? "changed" : x.archivedAt ? "retired" : "active";
    const api = { ...toApi(x.rec), status, ...(next ? { replacedBy: next } : {}), ...(status === "retired" ? { retiredAt: x.archivedAt } : {}) };
    if (x.by) writers.set(api, x.by);
    out.set(x.rec.id, api);
  }
  return out;
}

/** A record's chain, newest first: itself, then what it replaced, back to the first. */
export function historyOf(map, id) {
  const chain = []; let cur = map.get(id), guard = 0;
  while (cur && guard++ < 50) { chain.push(cur); cur = cur.replaces ? map.get(cur.replaces) : null; }
  return chain;
}

/** Citations: every `act` linking a queue row, oldest first, except the writer's own link to the source row. Also who retired it: Core's
 *  archive records no actor, so Retire first records a `decline` whose reason starts RETIRED_BY, kept in Core with its reader and time. */
export const RETIRED_BY = "Retired by ";
export async function citationsOf(daemon, d) {
  const r = await daemon(`/api/stream/${encodeURIComponent(d.id)}/actions`);
  if (r.status !== 200 || !Array.isArray(r.body?.history)) return { ok: false, list: [], retired: null };
  // The writer links the source row as the person who decided (`reader: actor`): on a local Studio that's the configured person's seat
  // or human@host, elsewhere an @external address. That link isn't an agent citing it.
  const writer = writers.get(d) ?? null;
  const own = (a) => !!d.source?.qitemId && a.workQitemId === d.source.qitemId && (a.readerSession === writer || /@external$/.test(a.readerSession ?? ""));
  const list = r.body.history.filter((a) => a?.action === "act" && a.workQitemId && !own(a))
    .map((a) => ({ agent: a.readerSession, at: a.actedAt, qitemId: a.workQitemId }));
  const ret = r.body.history.filter((a) => a?.action === "decline" && typeof a.reason === "string" && a.reason.startsWith(RETIRED_BY)).at(-1);
  return { ok: true, list, retired: ret ? { name: ret.reason.slice(RETIRED_BY.length).trim(), at: ret.actedAt } : null };
}

/** Record who retired a decision (see citationsOf). */
export async function markRetired(daemon, id, name, actor) {
  const r = await daemon.post(`/api/stream/${encodeURIComponent(id)}/act`, { action: "decline", reason: `${RETIRED_BY}${name}`, reader: actor });
  return { ok: r.status === 201 || r.status === 200 };
}

/** A long sentence, shortened at a word and marked "…": cut at a fixed length, the page read "prints cleanly on A4 for the noticeboar". */
const SENTENCE_MAX = 400;
export function clip(s) {
  if (s.length <= SENTENCE_MAX) return s;
  // The cut never splits a surrogate pair: half an emoji before the "…" shows as a replacement mark. Still at most 400 UTF-16 units.
  const end = SENTENCE_MAX - 1, split = /[\uD800-\uDBFF]/.test(s[end - 1] ?? "") && /[\uDC00-\uDFFF]/.test(s[end] ?? "");
  const cut = s.slice(0, split ? end - 1 : end), at = cut.lastIndexOf(" ");
  return `${(at > SENTENCE_MAX / 2 ? cut.slice(0, at) : cut).replace(/[\s,;:—–-]+$/, "")}…`;
}

/** The citing sentence for one citation: words the citing agent itself wrote on the row that name the decision (its title or id), one
 *  sentence, else null (the page then says it was cited on this work). Only words whose author is known to be that agent: its own notes
 *  (`rig queue update --note`), newest first, then the row's resolution when that agent closed it. Never the row's body, summary or
 *  answers: a lead's body can name the decision, and it would read as the agent's words under the agent's name. */
export async function sentenceFor(daemon, cite, d) {
  const r = await daemon(`/api/queue/${encodeURIComponent(cite.qitemId)}`);
  if (r.status !== 200) return null;
  const tr = await daemon(`/api/queue/${encodeURIComponent(cite.qitemId)}/transitions`);
  const list = Array.isArray(tr.body) ? tr.body : [];
  const notes = list.filter((x) => x?.actorSession === cite.agent && typeof x.transitionNote === "string").map((x) => x.transitionNote).reverse();
  // The resolution is the closer's: the newest transition into the row's present state, when that state is a closed one.
  const closer = ["done", "failed", "canceled", "refused"].includes(r.body?.state) ? [...list].reverse().find((x) => x?.state === r.body.state)?.actorSession : undefined;
  const texts = [...notes, ...(closer === cite.agent && typeof r.body?.resolution === "string" ? [r.body.resolution] : [])];
  for (const t of texts) for (const s of t.split(/(?<=[.!?])\s+|\n+/)) if (s.includes(d.title) || s.includes(d.id)) return clip(s.trim());
  return null;
}

/** What was weighed: the source row's ask, each question with its options and which the person chose, and
 *  the row's workstream. One read, on the detail only. {} when there's no source row, it can't be read, or it carries no ask: the page then
 *  shows no "What was weighed", never a guess. */
export async function askOf(daemon, d) {
  const id = d?.source?.qitemId; if (typeof id !== "string" || !QITEM.test(id)) return {};
  const r = await daemon(`/api/queue/${encodeURIComponent(id)}`);
  const row = r.status === 200 && r.body && typeof r.body === "object" ? r.body : null; if (!row) return {};
  const picked = row.humanAnswers && typeof row.humanAnswers === "object" ? row.humanAnswers : {};
  const ok = (q) => q && typeof q.id === "string" && typeof q.question === "string" && Array.isArray(q.options) && q.options.length >= 2
    && q.options.every((o) => o && typeof o.id === "string" && typeof o.label === "string");
  const weighed = (Array.isArray(row.humanQuestions) ? row.humanQuestions : []).filter(ok).slice(0, 10).map((q) => ({ question: q.question.slice(0, 500),
    options: q.options.slice(0, 12).map((o) => ({ label: o.label.slice(0, 200), chosen: picked[q.id] === o.id })) }));
  const tag = (Array.isArray(row.tags) ? row.tags : []).find((t) => typeof t === "string" && /^workstream:[A-Za-z0-9][\w.-]{0,39}$/.test(t));
  return { ...(weighed.length ? { weighed } : {}), ...(tag ? { workstream: tag.slice("workstream:".length) } : {}) };
}

/** Writes one record: emit (under a free id) and link the source row so Core keeps it. `actor` is the person's session (body claim, as
 *  Needs you's answers). Returns { ok, id, kept } or { ok: false, why }. */
export async function writeRecord(daemon, input, actor) {
  if (typeof daemon.post !== "function") return { ok: false, why: "Decisions can't be saved on this machine." };
  const base = input.id ?? decisionId(input.title, input.at);
  for (let n = 1; n <= 9; n++) {
    const id = n === 1 ? base : `${base}-${n}`;
    if (id === input.replaces) continue;   // a change in the same minute as what it replaces gets the next suffix
    const v = validate({ ...input, id });
    if (!v.ok) return { ok: false, why: `This decision couldn't be saved: ${v.why}.` };
    const body = format(v.rec);
    const r = await daemon.post("/api/stream/emit", { streamItemId: id, sourceSession: actor, body, format: "json", hintType: "decision", hintTags: tagsOf(v.rec) });
    if (r.status !== 201 && r.status !== 200) return { ok: false, unknown: r.status === 0 || r.status >= 500, why: "OpenRig didn't save this decision." };
    // Core answers an existing id with the OLD item: the same body is our earlier write (a retry); anything else is another decision.
    if (r.body?.body !== body) continue;
    let kept = false;
    if (v.rec.source) {
      const a = await daemon.post(`/api/stream/${encodeURIComponent(id)}/act`, { action: "act", workQitemId: v.rec.source, reader: actor });
      kept = a.status === 201 || a.status === 200;
    }
    return { ok: true, id, kept, decision: toApi(v.rec) };
  }
  return { ok: false, why: "Too many decisions with this title this minute; try again in a minute." };
}

/** Archive one record (retire it, or the old one after a change). Core keeps the audit; an already-archived one is fine. */
export async function archive(daemon, id) {
  if (!ID.test(id)) return { ok: false };
  const r = await daemon.post(`/api/stream/${encodeURIComponent(id)}/archive`, {});
  return { ok: r.status === 200 || r.status === 404 };
}

/** Tell each open row that cited a decision that it changed or was retired. Best effort; returns how many were told and how many
 *  couldn't be.
 *  - The row keeps the note in Core's audit (a mission-control annotate). Core 0.7.x records an annotate and notifies nobody, so that
 *    alone never reached the agent (the agent sat idle on its open row, its next step still the old version).
 *  - So the row's owner also gets a queue row from the person (`subject` as its summary), which Core delivers to its terminal. "Told" is
 *    that delivery. A row the actor owns themself gets the audit note only. */
export const NOTICE_TAG = "decision-notice";
/** `forRow(row)`, when given, may return { text, subject } for one open row (a change of where a decision applies tells a row it no
 *  longer covers so, instead of "follow it"); otherwise every row gets `text` and `subject`. */
export async function noticeCiters(daemon, cites, text, actor, opBase, subject = "A decision you cited changed", forRow = null, max = 25) {
  // An agent can cite any row, so the rows told are bounded: the first `max` distinct rows in the order cited; the rest are
  // counted as not told (`skipped`), never read one by one inside the request.
  const all = [...new Set(cites.map((c) => c.qitemId))].filter((q) => QITEM.test(q)), rows = all.slice(0, max);
  let told = 0, missed = 0;
  const seen = new Set(), unread = new Set();
  for (const cited of rows) {
    // A cited row handed on since is followed to the open row that carries its work now (8 hops at most), so the seat holding the
    // work, not the one that handed it on, is told; work done under the old version came with it.
    let q = cited, one = await daemon(`/api/queue/${encodeURIComponent(q)}`);
    // Core lays the successors over a handed-on row (GET /api/queue/:id `successors`; its handedOffTo and closureTarget name a seat).
    // A row superseded by another (canceled, or closed, with closure reason superseded) is followed the same way to its replacement.
    const onward = (b) => b?.state === "handed-off" || (b?.state === "done" && b?.closureReason === "handed_off_to") || b?.closureReason === "superseded";
    for (let hop = 0; hop < 8 && one.status === 200 && onward(one.body); hop++) {
      const succ = (Array.isArray(one.body.successors) ? one.body.successors : []).filter((x) => typeof x?.qitemId === "string" && QITEM.test(x.qitemId));
      const next = (succ.find((x) => ["pending", "in-progress", "blocked"].includes(x.state)) ?? succ.find((x) => ["handed-off", "done", "canceled"].includes(x.state)))?.qitemId;
      if (!next) break;
      q = next; one = await daemon(`/api/queue/${encodeURIComponent(q)}`);
    }
    // A row is set aside as seen only once it's read: one that couldn't be read is counted as not told (once), and another citation
    // that reaches it is still tried.
    if (one.status !== 200) { if (!unread.has(q)) { unread.add(q); missed++; } continue; }
    if (seen.has(q)) continue;
    seen.add(q);
    if (unread.delete(q)) missed--;
    if (!["pending", "in-progress", "blocked"].includes(one.body?.state)) continue;
    const own = (typeof forRow === "function" && forRow(one.body)) || null, rowText = own?.text ?? text, rowSubject = own?.subject ?? subject;
    const a = await daemon.post("/api/mission-control/action", { verb: "annotate", qitemId: q, actorSession: actor, annotation: rowText, auditNotes: { operationId: `${opBase}-${q}`.slice(0, 80) } });
    const owner = typeof one.body.destinationSession === "string" ? one.body.destinationSession : "";
    if (!owner || owner === actor) { if (a.status >= 200 && a.status < 300) told++; else missed++; continue; }
    const scope = (Array.isArray(one.body.tags) ? one.body.tags : []).filter((t) => /^(project|mission|slice|visibility):/.test(t));
    const what = typeof one.body.summary === "string" && one.body.summary ? ` ("${one.body.summary.slice(0, 120)}")` : "";
    const r = await daemon.post("/api/queue/create", {
      sourceSession: actor, destinationSession: owner, priority: "routine", tags: [...scope, NOTICE_TAG], summary: rowSubject.slice(0, 160),
      body: `${rowText}\n\nYour open row ${q}${what} ${q === cited ? "cited it" : `carries work handed on from ${cited}, which cited it`}. Check what you've done on that row against this, and say there what you changed.`,
    });
    if (r.status >= 200 && r.status < 300) told++; else missed++;
  }
  return { told, missed, ...(all.length > rows.length ? { skipped: all.length - rows.length } : {}) };
}

/** The decisions an agent uses: active ones it has cited, plus active Standing ones covering its work (from its open rows' tags) or its
 *  rig. `work` is a list of { project?, mission?, slice?, rig? }; `cited` a Map id → when it last cited it. */
export function usedBy(map, { work, cited }) {
  const out = [];
  for (const d of map.values()) {
    if (d.status !== "active") continue;
    // Why it's in the list 'scope' when a Standing one covers its work, 'cited' when it has cited it (and when last).
    const uses = [...(d.kind === "standing" && work.some((w) => covers(d.scope, w)) ? ["scope"] : []), ...(cited.has(d.id) ? ["cited"] : [])];
    if (uses.length) out.push({ ...d, uses, ...(cited.has(d.id) ? { lastCitedAt: cited.get(d.id) } : {}) });
  }
  return out.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

export { ID as DECISION_ID };
