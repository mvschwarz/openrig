// A decision record's one shape: what a person decided, kept as a Core stream item tagged `decision`. This module is the ONE
// place a record is checked: only Studio's host writes records (people decide; agents read and cite), and it writes nothing this module
// refuses. Pure: no I/O, no clock unless one is passed in.
//
// The body is JSON (`schema: openrig.decision/v1`), so an agent reads it with JSON.parse alone (no shared
// parser to drift). Text values are single lines except the person's own words. The item's hint tags carry what Core can filter on:
// `decision`, its kind, and its scope.

export const SCHEMA = "openrig.decision/v1";
export const KINDS = ["standing", "one-time"];
const LIMITS = { title: 120, decision: 600, reason: 600, name: 120, words: 4000 };
/** The most of a person's words a record keeps (a writer fits longer words to it; every reader checks it). */
export const WORDS_LIMIT = LIMITS.words;
// Header keys, in the order they're written. Required ones are checked by validate().
const KEYS = ["id", "title", "decision", "reason", "kind", "decided-by", "decided-by-id", "at", "asked-by", "path", "source", "project", "mission",
  "slice", "rig", "network", "asked-in", "until", "replaces"];
const REQUIRED = ["id", "title", "decision", "kind", "decided-by", "at"];
export const ID_RE = /^decision-\d{8}-\d{4}-[a-z0-9]+(?:-[a-z0-9]+)*$/;
const QITEM = /^[A-Za-z0-9][\w.:-]{2,160}$/;
const SESSION = /^[A-Za-z0-9][\w.-]{0,80}@[A-Za-z0-9][\w.-]{0,80}(?:@[A-Za-z0-9][\w.-]{0,63})?$/;
const SCOPE_PART = /^[A-Za-z0-9][\w.-]{0,120}$/;
// A network's id as its binding takes one (network-bindings.ts): one word of up to 200 characters, kept exactly.
const NETWORK_ID = /^\S{1,200}$/;
// The work node the ask was tagged with, project[/mission[/slice]], so a Standing decision's reach can be changed within it later.
// project[/mission[/slice]], or /mission[/slice] for work with a mission and no project (a kernel's asks).
const AREA = /^(?:[A-Za-z0-9][\w.-]{0,120}(?:\/[A-Za-z0-9][\w.-]{0,120}){0,2}|(?:\/[A-Za-z0-9][\w.-]{0,120}){1,2})$/;
const ISO = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}T/.test(s) && Number.isFinite(Date.parse(s));

/** One line, trimmed, inner whitespace (newlines included) folded to single spaces. */
export const oneLine = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

/** A readable id: decision-<yyyymmdd>-<hhmm>-<slug from the title's subject>, in UTC. The slug keeps ASCII letters and digits only. */
export function decisionId(title, at) {
  const d = new Date(at);
  const p = (n) => String(n).padStart(2, "0");
  const stamp = `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}`;
  const subject = oneLine(title).split(":")[0];
  const slug = subject.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").split("-").slice(0, 6).join("-") || "decision";
  return `decision-${stamp}-${slug.slice(0, 48).replace(/-+$/, "")}`;
}

/** The hint tags Core filters on. Scope tags name the deepest work node the decision covers, and the rig as the fallback area. */
export function tagsOf(rec) {
  const t = ["decision", rec.kind];
  const node = [rec.project, rec.mission, rec.slice].filter(Boolean);
  if (node.length) t.push(`scope:${node.join("/")}`);
  if (rec.rig) t.push(`rig:${rec.rig}`);
  if (rec.network) t.push(`network:${rec.network}`);
  if (rec.replaces) t.push(`replaces:${rec.replaces}`);
  return t;
}

/** Checks a record. Returns { ok: true, rec } with values normalized, or { ok: false, why } naming the first problem. */
export function validate(input) {
  if (!input || typeof input !== "object") return { ok: false, why: "not a record" };
  const rec = {};
  for (const k of KEYS) {
    const v = input[k] ?? input[camel(k)];
    if (v === undefined || v === null || v === "") continue;
    rec[k] = k === "path" ? (Array.isArray(v) ? v : String(v).split(">")).map(oneLine).filter(Boolean) : oneLine(v);
  }
  for (const k of REQUIRED) if (!rec[k]) return { ok: false, why: `${k} is missing` };
  if (!ID_RE.test(rec.id)) return { ok: false, why: "id isn't decision-<yyyymmdd>-<hhmm>-<slug>" };
  if (rec.title.length > LIMITS.title) return { ok: false, why: `title is longer than ${LIMITS.title} characters` };
  if (rec.decision.length > LIMITS.decision) return { ok: false, why: `decision is longer than ${LIMITS.decision} characters` };
  if ((rec.reason ?? "").length > LIMITS.reason) return { ok: false, why: `reason is longer than ${LIMITS.reason} characters` };
  if (rec["decided-by"].length > LIMITS.name) return { ok: false, why: "decided-by is too long" };
  if (!KINDS.includes(rec.kind)) return { ok: false, why: `kind is ${KINDS.join(" or ")}` };
  if (!ISO(rec.at)) return { ok: false, why: "at isn't an ISO time" };
  if (rec.until && !ISO(rec.until)) return { ok: false, why: "until isn't an ISO time" };
  if (rec.source && !QITEM.test(rec.source)) return { ok: false, why: "source isn't a queue row id" };
  if (rec["asked-by"] && !SESSION.test(rec["asked-by"])) return { ok: false, why: "asked-by isn't a seat address" };
  if (rec.path && rec.path.some((s) => !SESSION.test(s))) return { ok: false, why: "path holds something that isn't a seat address" };
  for (const k of ["project", "mission", "slice", "rig"]) if (rec[k] && !SCOPE_PART.test(rec[k])) return { ok: false, why: `${k} isn't a plain name` };
  if (rec.network && !NETWORK_ID.test(rec.network)) return { ok: false, why: "network isn't a network's id" };
  if (rec.slice && !rec.mission) return { ok: false, why: "a slice scope needs its mission" };
  if (rec["asked-in"] && !AREA.test(rec["asked-in"])) return { ok: false, why: "asked-in isn't project[/mission[/slice]]" };
  if (rec.replaces && (!ID_RE.test(rec.replaces) || rec.replaces === rec.id)) return { ok: false, why: "replaces isn't another decision's id" };
  const words = typeof input.words === "string" ? input.words.trim() : "";
  if (words.length > LIMITS.words) return { ok: false, why: `the person's words are longer than ${LIMITS.words} characters` };
  rec.words = words;
  return { ok: true, rec };
}

/** The stream item body (JSON) for a valid record. Throws on an invalid one (writers validate first). */
export function format(input) {
  const v = validate(input);
  if (!v.ok) throw new Error(`not a valid decision: ${v.why}`);
  return JSON.stringify({ schema: SCHEMA, ...toApi(v.rec) }, null, 2);
}

/** Reads a stream item body. Returns { ok: true, rec } (validated) or { ok: false, why }: a body that isn't a v1 decision is never guessed
 *  at. Unknown keys from a later version are ignored. */
export function parse(body) {
  if (typeof body !== "string") return { ok: false, why: "no body" };
  let j; try { j = JSON.parse(body); } catch { return { ok: false, why: "not JSON" }; }
  if (!j || typeof j !== "object" || j.schema !== SCHEMA) return { ok: false, why: `not an ${SCHEMA} body` };
  const scope = j.scope && typeof j.scope === "object" ? j.scope : {};
  return validate({
    id: j.id, title: j.title, decision: j.decision, reason: j.reason, kind: j.kind,
    "decided-by": j.decidedBy?.name, "decided-by-id": j.decidedBy?.entityId, at: j.at, "asked-by": j.askedBy,
    path: Array.isArray(j.path) ? j.path : undefined, source: j.source?.qitemId,
    project: scope.project, mission: scope.mission, slice: scope.slice, rig: scope.rig, network: scope.network, "asked-in": areaKey(j.askedIn),
    until: j.until, replaces: j.replaces, words: typeof j.words === "string" ? j.words : "",
  });
}

/** The record as the API serves it (camelCase), from a validated rec. Status and citation fields are added by the reader. */
export function toApi(rec) {
  return {
    id: rec.id, title: rec.title, decision: rec.decision, reason: rec.reason ?? "", kind: rec.kind,
    decidedBy: { name: rec["decided-by"], entityId: rec["decided-by-id"] ?? null }, at: rec.at,
    askedBy: rec["asked-by"] ?? null, path: rec.path ?? [], source: rec.source ? { qitemId: rec.source } : null,
    scope: Object.fromEntries(["project", "mission", "slice", "rig", "network"].filter((k) => rec[k]).map((k) => [k, rec[k]])),
    ...(rec["asked-in"] ? { askedIn: areaOf(rec["asked-in"]) } : {}),
    ...(rec.until ? { until: rec.until } : {}), ...(rec.replaces ? { replaces: rec.replaces } : {}), words: rec.words ?? "",
  };
}

// How far a Standing decision reaches, named by the real slice, mission and project on screen.
export const REACH = ["slice", "mission", "project"];
const NODE = ["project", "mission", "slice"];
/** { project?, mission?, slice? } as "p[/m[/s]]", or "/m[/s]" for a mission with no project; undefined with neither (the rig). */
export function areaKey(a) {
  if (!a || typeof a !== "object" || (!a.project && !a.mission)) return undefined;
  return (a.project ?? "") + (a.mission ? `/${a.mission}${a.slice ? `/${a.slice}` : ""}` : "");
}
export const areaOf = (key) => Object.fromEntries(String(key).split("/").map((v, i) => [NODE[i], v]).filter(([, v]) => v));
/** The levels a decision asked in `area` can be set to, narrowest first: the slice, the mission and the project, those it has. A mission
 *  with no project is an area too (a kernel's asks), so "from now on" can reach its next slice. */
export const reachesIn = (area = {}) => REACH.filter((r) => r === "project" ? !!area.project : r === "mission" ? !!area.mission : !!(area.mission && area.slice));
/** The reach a Standing decision gets unless the person picks another: the mission, else the project; "rig" for an area with neither. */
export const defaultReach = (area = {}) => area.mission ? "mission" : area.project ? "project" : "rig";
/** The scope a reach gives within the area it was asked in; a level the area lacks gives the nearest one it has (wider first). */
export function reachScope(area = {}, reach) {
  const p = area.project ? { project: area.project } : {};
  if (!area.mission) return p;
  if (reach === "project" && area.project) return p;
  if (reach === "slice" && area.slice) return { ...p, mission: area.mission, slice: area.slice };
  return { ...p, mission: area.mission };
}
/** The level a scope reaches (null for a rig-only one). */
export const reachOf = (scope = {}) => scope.slice ? "slice" : scope.mission ? "mission" : scope.project ? "project" : null;

/** Does a decision's scope cover a piece of work? A decision covers its node and everything under it (slice ⊂ mission ⊂ project), and a
 *  rig-scoped one (no work node) covers that rig's work. A network's decision (scope.network, copied from the network its people decided
 *  it on) covers only the work that network sent: never work from another network or from none. `work` is { project?, mission?, slice?,
 *  rig?, network? } from the row's tags and address. */
export function covers(scope, work) {
  if (!scope || !work) return false;
  if (scope.network) {
    if (scope.network !== work.network) return false;
    const { network, ...rest } = scope;
    // A rig named beside it holds too, even with a work node (which, without a network, decides alone).
    if (rest.rig && rest.rig !== work.rig) return false;
    return ["project", "mission", "slice", "rig"].some((k) => rest[k]) ? covers(rest, work) : true;
  }
  const node = ["project", "mission", "slice"];
  if (node.some((k) => scope[k])) {
    for (const k of node) if (scope[k] && scope[k] !== work[k]) return false;
    // A mission with no project (a kernel's) covers that mission's work in any rig (the kernel asks from its own rig, and the team it
    // starts runs in another), but never a project's work: another project can hold a mission with the same id.
    if (!scope.project && work.project) return false;
    return true;
  }
  return !!scope.rig && scope.rig === work.rig;
}

function camel(k) { return k.replace(/-([a-z])/g, (_, c) => c.toUpperCase()); }

/** What the asking agent proposed for the record, from lines in its ask (detail first, then body): `Decision title: <title>` and
 *  `Standing: yes|no`. The person can change both while deciding. { title: string|null, kind: "standing"|"one-time"|null }. */
export function proposalOf(...texts) {
  let title = null, kind = null, topicOnly = false;
  for (const t of texts) {
    if (typeof t !== "string") continue;
    // On its own line, or inline: an agent's one-line `--body "…"` puts it mid-sentence (a real ask's
    // "… Decision title: X. Standing: yes" once proposed nothing, and its Standing came up unticked).
    const m = t.match(/(?:^|[\s.;])Decision title:[ \t]*(.+?)(?=[ \t]+Standing:|[ \t]*$)/im);
    if (!title && m) {
      let v = oneLine(m[1]).replace(/\.$/, "");
      // An agent that can't know the answer yet proposes a topic, or copies the template ("Retry policy: <attempts> tries"): the topic
      // is kept and the person's answer completes it.
      if (v.includes("<")) { v = v.slice(0, v.indexOf("<")).replace(/[\s:]+$/, ""); topicOnly = true; }
      else if (!v.includes(":")) topicOnly = true;
      if (v && v.length <= 120) title = v; else topicOnly = false;
    }
    const k = t.match(/(?:^|[\s.;])Standing:[ \t]*(yes|no)\b/im);
    if (!kind && k) kind = k[1].toLowerCase() === "yes" ? "standing" : "one-time";
  }
  return { title, kind, ...(topicOnly ? { topicOnly: true } : {}) };
}
