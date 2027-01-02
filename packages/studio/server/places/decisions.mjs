// Decisions: the place server (/api/places/decisions/*).
// Records live in Core's stream (lib/decisions.mjs). Any admitted person may change or retire one, always attributed (the shared-workspace
// principle): there is no extra permission here, only the host's own guards and a person to record.
//   GET  /                    every decision, newest first, with status and how often it's been cited
//   GET  /<id>                one decision, its history (newest first) and where it's been cited
//   GET  /agent/<agentId>     the decisions an agent uses (the "Decisions it uses" list)
//   GET  /names?project=&mission=&slice=  the real names a reach is shown by (from the records' files; never the daemon);
//        /names?asker=<seat> for an ask with no work tags: the asker's open work names its area (one bounded read, kept a minute)
//   POST /<id>/change         { decision, reason?, title?, kind?, viewKey }  → a new record that replaces it; the citing rows are told
//                             { reach: slice|mission|project, viewKey }      → the same decision, applying more or less widely
//   POST /<id>/retire         { viewKey }                                     → archived; the citing rows are told
import { DOOR_SOMEONE } from "./lib/door-someone.mjs";
import { normalize, personOf } from "./lib/context.mjs";
import { historyOf, citationsOf, sentenceFor, askOf, writeRecord, archive, markRetired, noticeCiters, usedBy, DECISION_ID, cachedAll, cachedCites, invalidateDecisions } from "./lib/decisions.mjs";
import { oneLine, REACH, reachScope, reachOf, reachesIn, areaKey, covers } from "./lib/decision-record.mjs";
import { nodeNames } from "./work.mjs";
import { askReach } from "./lib/decision-area.mjs";
import { withinName } from "./lib/decision-from-answer.mjs";
import { actingAs, actedByOf, writerFor } from "./needs.mjs";

const PART = /^[A-Za-z0-9][\w.-]{0,120}$/;
/** What the detail shows for where a Standing decision applies: its level, the levels it can be set to, and their real names. */
async function reachFor(roots, d) {
  const area = d.askedIn ?? d.scope, can = d.kind === "standing" ? reachesIn(area) : [];
  // A Standing decision with no work node reaches every agent in its rig; the person sees that, never a hidden reach. A network's
  // decision reaches the work that network sends, which is where it was decided, so it offers no other level.
  if (!can.length && d.kind === "standing" && d.scope?.network && !d.scope.project) return { reach: "network", reaches: [], names: { network: d.scope.network } };
  if (!can.length) return d.kind === "standing" && d.scope?.rig && !d.scope.project ? { reach: "rig", reaches: [], names: { rig: d.scope.rig } } : {};
  return { reach: reachOf(d.scope), reaches: can, names: await nodeNames(roots, area) };
}
// At most this many citing rows are told of a change (in order cited), and at most this many citations are read for a
// detail page (the newest); the rest are counted and said, never read one by one.
export const NOTICE_MAX = 25, CITES_MAX = 50;
const AGENT = /^[A-Za-z0-9][\w.-]{0,80}@[A-Za-z0-9][\w.-]{0,80}$/;
const decodeSegment = (/** @type {string} */ s) => { try { return decodeURIComponent(s); } catch { return ""; } };
const fmtTime = (iso) => new Date(iso).toISOString();
// The words agents and people read in a change notice (the shapes: "Changed by <name> · <time> · was: <old>", "Retired by …").
export const NOTICE = {
  changed: (old, now, name) => `${old.title} changed: ${now.decision} (decided by ${name}). Follow ${now.title} (${now.id}) from now on; ${old.id} no longer applies.`,
  retired: (old, name) => `${old.title} was retired by ${name}. Agents no longer follow it (${old.id}).`,
  // The new version no longer reaches this row's work, so "follow it from now on" would be wrong here.
  uncovered: (old, now, name, where) => `${old.title} now applies only to ${where} (changed by ${name}), which doesn't include this row's work. Neither ${now.id} nor ${old.id} settles anything on this row now: if it needs this choice, ask before you rely on it.`,
};

/** Runs fn over items with at most n at a time. */
async function pool(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]); } }));
  return out;
}

/** Citations for many decisions at once: one actions read each (a few at a time), shared through the cache entry. */
async function withCites(daemon, entry, list) {
  const cites = await pool(list, 8, (d) => cachedCites(daemon, entry, d));
  return list.map((d, k) => ({ ...d, cited: cites[k].ok ? cites[k].list.length : null, _cites: cites[k].list }));
}

const strip = ({ _cites, ...d }) => d;
/** The viewer's own decisions read "you", as Done and Needs you say it: a record's decider id matching this viewer's person (or the
 *  verified actor) is marked you, never shown by a name that may be the computer's user account. */
const markYou = (/** @type {any[]} */ list, /** @type {any} */ viewer) => {
  const ids = new Set([viewer?.actorEntityId, personOf(viewer)?.entityId].filter(Boolean));
  return list.map((d) => (d?.decidedBy?.entityId && ids.has(d.decidedBy.entityId) ? { ...d, decidedBy: { ...d.decidedBy, you: true } } : d));
};
// Citations are read only for the loaded rows (chosen on the measured cost of the daemon reads), the newest PAGE at a
// time ('Show more decisions' loads the next). Bounded reads whatever the number of decisions; Core has no read for many at once.
export const PAGE = 50;
const newestFirst = (map) => [...map.values()].map((d, k) => [d, k]).sort(([a, i], [b, j]) => (Date.parse(b.at) - Date.parse(a.at)) || (j - i)).map(([d]) => d);

export async function handle(req, res, args) {
  const { path, viewer, daemon, json, readBody, cfg } = normalize(args);
  // The host passes the path without its query (server/host.mjs uses url.pathname); the query is on req.url, as every place reads it.
  const pathOnly = path.split("?")[0], query = new URL(req.url ?? "/", "http://x").search;
  const parts = pathOnly.split("/").filter(Boolean);
  const key = typeof cfg?.daemon === "string" ? cfg.daemon : "local";
  const entry = await cachedAll(daemon, key);
  const all = entry.all;

  if (req.method === "GET" && parts.length === 0) {
    if (!all.ok && !all.items.length) return json(res, 503, { ok: false, why: all.why });
    // Work's sidebar count (?light=1): the records alone, no per-decision actions read.
    if (new URLSearchParams(query).get("light") === "1") return json(res, 200, { ok: true, active: [...all.map.values()].filter((d) => d.status === "active").length, ...(all.ok ? {} : { partial: true }) });
    // Newest first; the map is in stream order, so a tie (a change in the same millisecond) puts the later write first.
    const ordered = newestFirst(all.map);
    const qp = new URLSearchParams(query), from = Math.max(0, Math.min(Number.parseInt(qp.get("from") ?? "0", 10) || 0, ordered.length));
    const list = markYou((await withCites(daemon, entry, ordered.slice(from, from + PAGE))).map(strip), viewer);
    return json(res, 200, { ok: true, decisions: list, from, total: ordered.length, more: from + PAGE < ordered.length, activeTotal: ordered.filter((d) => d.status === "active").length,
      viewKey: personOf(viewer)?.entityId ?? null, ...(all.ok ? {} : { partial: true, why: all.why }), ...(all.partial ? { partial: true } : {}) });
  }

  if (req.method === "GET" && parts[0] === "names" && parts.length === 1) {
    const qp = new URLSearchParams(query);
    const node = Object.fromEntries(["project", "mission", "slice"].map((k) => [k, qp.get(k) ?? ""]));
    if (Object.values(node).some((v) => v && !PART.test(v))) return json(res, 400, { ok: false, why: "Which work?" });
    // The same askReach the Decide saves with (decision-area.mjs): the ask's own project or mission, else its asker's open work
    // (?asker=<seat>), else none: a Standing answer then reaches the asker's whole rig, and the card shows that and sends reach 'rig'.
    // `reach` is the level the card starts on.
    if (!node.project && !node.mission && !qp.get("asker")) return json(res, 400, { ok: false, why: "Which work?" });
    const rf = await askReach(daemon, { ...node, asker: qp.get("asker") ?? "" });
    if (rf.unread) return json(res, 200, { ok: true, names: {}, reaches: [], area: null, unread: true });
    if (!rf.area) return json(res, 200, { ok: true, names: rf.rig ? { rig: rf.rig } : {}, reaches: [], area: null, ...(rf.rig ? { reach: "rig" } : {}) });
    return json(res, 200, { ok: true, names: await nodeNames(cfg?.roots, rf.area), reaches: rf.reaches, reach: rf.reach, ...(rf.fromAsker ? { area: rf.area } : {}) });
  }

  if (req.method === "GET" && parts[0] === "agent" && parts.length === 2) {
    const agent = decodeSegment(parts[1]);
    if (!AGENT.test(agent)) return json(res, 400, { ok: false, why: "Which agent?" });
    if (!all.ok && !all.items.length) return json(res, 503, { ok: false, agent, decisions: [], why: all.why });
    // Its work: the scope tags of its open rows, and its rig (the part after '@').
    const work = [{ rig: agent.split("@")[1] }];
    for (const state of ["in-progress", "pending", "blocked"]) {
      const r = await daemon(`/api/queue/list?destinationSession=${encodeURIComponent(agent)}&state=${state}&limit=50`);
      for (const row of Array.isArray(r.body?.items) ? r.body.items : Array.isArray(r.body) ? r.body : []) {
        const tags = Array.isArray(row?.tags) ? row.tags : [];
        const val = (p) => tags.find((t) => typeof t === "string" && t.startsWith(p + ":"))?.slice(p.length + 1);
        work.push({ project: val("project"), mission: val("mission"), slice: val("slice"), rig: agent.split("@")[1], network: val("network") });
      }
    }
    // Citations among the loaded rows only: the newest PAGE decisions, the same rows Work › Decisions loads first.
    const active = newestFirst(all.map).slice(0, PAGE).filter((d) => d.status === "active");
    const withC = await withCites(daemon, entry, active);
    const cited = new Map(withC.map((d) => [d.id, d._cites.filter((c) => c.agent === agent).at(-1)?.at]).filter(([, at]) => at));
    const counts = new Map(withC.map((d) => [d.id, d.cited]));
    const list = markYou(usedBy(all.map, { work, cited }).map((d) => ({ ...d, cited: counts.get(d.id) ?? null })), viewer);
    return json(res, 200, { ok: true, agent, decisions: list, ...(all.ok ? {} : { partial: true, why: all.why }) });
  }

  if (req.method === "GET" && parts.length === 1) {
    const id = decodeSegment(parts[0]);
    if (!DECISION_ID.test(id)) return json(res, 400, { ok: false, why: "Which decision?" });
    const d = all.map.get(id);
    if (!d) return json(res, all.ok ? 404 : 503, { ok: false, why: all.ok ? "That decision isn't here." : all.why });
    const c = await citationsOf(daemon, d);
    // One entry per agent and row, at its latest citation: an agent that cites again on the same row (the skill says to cite what you act
    // on, and re-reading lists it) would otherwise fill the page with the same line.
    const latest = new Map(c.list.map((x) => [`${x.agent}\n${x.qitemId}`, x]));
    const once = c.list.filter((x) => latest.get(`${x.agent}\n${x.qitemId}`) === x);
    const shown = once.slice(-CITES_MAX);
    // Each citation's sentence is read once per cache entry (CACHE_MS, dropped on any write here), so reopening the detail or its drawer
    // doesn't read every row again.
    entry.sentences ??= new Map();
    const sentenceOf = (x) => {
      const k = `${d.id}\n${x.agent}\n${x.qitemId}`;
      if (!entry.sentences.has(k)) entry.sentences.set(k, sentenceFor(daemon, x, d).catch(() => { entry.sentences.delete(k); return null; }));
      return entry.sentences.get(k);
    };
    const [citedIn, ask] = await Promise.all([pool(shown, 6, async (x) => ({ ...x, sentence: await sentenceOf(x) })), askOf(daemon, d)]);
    return json(res, 200, { ok: true, decision: { ...d, ...ask, ...(await reachFor(cfg?.roots, d)), cited: c.ok ? c.list.length : null, history: historyOf(all.map, id), citedIn,
      ...(once.length > shown.length ? { citedMore: once.length - shown.length } : {}), ...(c.ok ? {} : { citedUnknown: true }),
      ...(d.status === "retired" && c.retired ? { retiredBy: c.retired.name, retiredAt: c.retired.at } : {}) } });
  }

  if (req.method !== "POST" || parts.length !== 2 || !["change", "retire"].includes(parts[1])) return false;
  const id = decodeSegment(parts[0]);
  if (!DECISION_ID.test(id)) return json(res, 400, { ok: false, why: "Which decision?" });
  let body; try { body = JSON.parse(await readBody(req) || "{}"); } catch { return json(res, 400, { ok: false, why: "That request isn't JSON." }); }
  // Anyone admitted changes or retires a decision, the pick or none: recorded as the verified person, else as the viewed person (or Core's
  // person at the terminal) with who acted named (the email they signed in with).
  const person = personOf(viewer);
  // As Needs you's answer: the page names the view it showed, and a write naming another (an old page after a switch) is redrawn, never
  // assumed to be the current view.
  if ((body?.viewKey ?? null) !== (person?.entityId ?? null)) return json(res, 409, { ok: false, outcome: "changed", why: "Who you're viewing as changed since this page loaded, so nothing was done." });
  const c = { person, actor: actingAs(viewer, { person }), actedBy: actedByOf(viewer), door: viewer?.actorLocal === false };
  const actor = writerFor(c);
  const name = nameOf(viewer, person, c.actedBy), actorId = actorIdOf(viewer, person, actor);

  // A write reads fresh, and whatever happens next, the cache is dropped (before the read AND after each write: a read
  // landing mid-write re-cached the old list and the new decision's page said it wasn't there).
  invalidateDecisions(key);
  const fresh = (await cachedAll(daemon, key)).all;
  invalidateDecisions(key);
  const old = fresh.map.get(id);
  if (!old) return json(res, fresh.ok ? 404 : 503, { ok: false, why: fresh.ok ? "That decision isn't here." : fresh.why });
  if (old.status !== "active") return json(res, 409, { ok: false, outcome: "changed", why: old.status === "changed" ? "This decision was already changed. Open the newer one." : "This decision was already retired.", decision: old });
  const cites = await citationsOf(daemon, old);
  const op = `dec-${id.slice(9, 22)}-${Date.now().toString(36)}`;

  if (parts[1] === "retire") {
    // Who retired it is kept in Core first (the archive itself records nobody); without that record, nothing is archived.
    if (!(await markRetired(daemon, id, name, actor)).ok) return json(res, 503, { ok: false, outcome: "unknown", why: "OpenRig didn't confirm the retirement. Check the decision before trying again." });
    const a = await archive(daemon, id); invalidateDecisions(key);
    if (!a.ok) return json(res, 503, { ok: false, outcome: "unknown", why: "OpenRig didn't confirm the retirement. Check the decision before trying again." });
    // Retiring writes no new record, so who retired it is said to the citing rows and kept in the response.
    const told = await noticeCiters(daemon, cites.list, NOTICE.retired(old, name), actor, op, `Decision retired: ${old.title}`);
    return json(res, 200, { ok: true, outcome: "retired", decision: { ...old, status: "retired", retiredBy: name }, told });
  }

  // Change: a new record that replaces this one, then this one is archived. The source answer stays the old record's.
  // A change of where it applies alone keeps the decision, its title, kind and reason, and moves only the scope within the ask's area.
  const area = old.askedIn ?? old.scope;
  const reach = REACH.includes(body?.reach) ? body.reach : null;
  if (reach && (old.kind !== "standing" || !reachesIn(area).includes(reach))) return json(res, 400, { ok: false, outcome: "refused", why: "It can't apply there." });
  const only = reach && !oneLine(body?.decision);
  if (only && reachOf(old.scope) === reach) return json(res, 400, { ok: false, outcome: "refused", why: "It already applies there." });
  // A network's decision keeps its network at any reach: it stays that network's work's.
  const scope = reach ? { ...reachScope(area, reach), rig: old.scope.rig, ...(old.scope.network ? { network: old.scope.network } : {}) } : old.scope;
  const decision = only ? old.decision : oneLine(body?.decision);
  if (!decision) return json(res, 400, { ok: false, outcome: "refused", why: "Say what the decision is now." });
  // With no work area (no project and no mission), a Standing decision reaches the whole rig, so it's saved Standing only when
  // the page showed that and sent reach 'rig' (the Change form does); never a reach the person wasn't shown. A mission with no
  // project (a kernel's asks) is an area, as askReach has it, so its decision changes within that mission like any other.
  const nextKind = !only && ["standing", "one-time"].includes(body?.kind) ? body.kind : old.kind;
  // A network's decision keeps its network: it applies to that network's work, never the whole rig.
  if (nextKind === "standing" && !area.project && !area.mission && !old.scope?.network && body?.reach !== "rig") {
    return json(res, 400, { ok: false, outcome: "refused", why: "With no project, this would apply to all of the rig's work. Open the decision again to see that, then save." });
  }
  const title = only ? old.title : oneLine(body?.title) || `${old.title.split(":")[0]}: ${decision}`.slice(0, 120);
  const at = fmtTime(Date.now());
  const w = await writeRecord(daemon, {
    title, decision, reason: only ? old.reason : oneLine(body?.reason ?? ""), kind: nextKind,
    "decided-by": withinName(name), "decided-by-id": actorId, at, "asked-by": old.askedBy ?? undefined, path: old.path,
    source: old.source?.qitemId, ...scope, "asked-in": areaKey(old.askedIn), until: old.until, replaces: old.id, words: only ? old.words : typeof body?.words === "string" ? body.words : "",
  }, actor);
  invalidateDecisions(key);
  if (!w.ok) return json(res, w.unknown ? 503 : 400, { ok: false, outcome: w.unknown ? "unknown" : "refused", why: w.why });
  // Two Changes at once each passed the 'still active' check and both wrote a replacement. Core has no compare-and-set on
  // the stream, so after writing, the replacements of this decision are read back: the first written stands, a later one is archived
  // again (with its source link kept for the audit) and this request says it was changed meanwhile.
  const back = (await cachedAll(daemon, key)).all; invalidateDecisions(key);
  const rivals = back.ok ? [...back.map.values()].filter((d) => d.replaces === old.id) : [];
  if (rivals.length > 1 && rivals[0].id !== w.decision.id) {
    await archive(daemon, w.decision.id); invalidateDecisions(key);
    return json(res, 409, { ok: false, outcome: "changed", why: "Someone else changed this decision at the same moment. Open the newer one.", decision: rivals[0] });
  }
  // The new record already marks the old one changed (it REPLACES it); archiving hides the old one from plain stream reads too.
  await archive(daemon, id); invalidateDecisions(key);
  // Each open citing row is told what the new version means for ITS work: a change of where it applies may leave a row outside it.
  const names = reach ? await nodeNames(cfg?.roots, { project: area.project ?? "", mission: area.mission ?? "", slice: area.slice ?? "" }) : {};
  const where = reach ? names[reach] ?? scope[reach] : null;
  const forRow = (row) => {
    const tags = Array.isArray(row?.tags) ? row.tags : [];
    const val = (k) => tags.find((t) => typeof t === "string" && t.startsWith(k + ":"))?.slice(k.length + 1);
    const work = { project: val("project"), mission: val("mission"), slice: val("slice"), rig: String(row?.destinationSession ?? "").split("@")[1], network: val("network") };
    // The summary stays "Decision changed: …" (the host lets a place send only its two notice summaries); the text says it no longer covers.
    // A row with no project tag has no known work, so it's never told it's outside: it gets the plain notice.
    return where && work.project && !covers(scope, work) ? { text: NOTICE.uncovered(old, w.decision, name, where) } : null;
  };
  const told = await noticeCiters(daemon, cites.list, NOTICE.changed(old, w.decision, name), actor, op, `Decision changed: ${w.decision.title}`, forRow);
  return json(res, 200, { ok: true, outcome: "changed", decision: { ...w.decision, status: "active", cited: 0 }, was: old, told });
}

/** Who decided, as an id: the verified actor's when the host sent the split, else the viewed person's (a Change once recorded the
 *  VIEWED person's id beside the actor's name), else the address it was written as. Behind a door, a visitor with no person of their own
 *  has no id: the address it was written as is this computer's person (human@host), never theirs, as the Decide path keeps it null. */
function actorIdOf(viewer, person, actor) { return viewer?.actorEntityId || (viewer?.actorLocal === false ? null : person?.entityId || actor); }   // behind a door the view never acts
export { DOOR_SOMEONE };
/** Who decided: the verified actor's name when the host sent the split; someone with no person of their own here, by the email they
 *  signed in with; else the viewed person's. */
function nameOf(viewer, person, actedBy) {
  if (!viewer?.actorEntityId && typeof actedBy === "string" && actedBy.includes("@") && !actedBy.endsWith("@host")) return actedBy;
  // Behind a door the view never names who acted: someone admitted with no person and no email here is said as that, never the viewed person.
  if (viewer?.actorLocal === false && !viewer?.actorEntityId) return DOOR_SOMEONE;
  const id = viewer?.actorEntityId || person?.entityId;
  return (id && viewer?.people?.find((h) => h.id === id)?.name) || (id && id === person?.entityId ? person.name : null) || id || "Someone at this computer";
}

export default handle;
