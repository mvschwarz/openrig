// Work: the place server (/api/places/work/*).
// Views over Core's items, read only: nothing here writes to Core or to Studio's store. Every read is headerless (no sender), so a
// Studio read never counts as an agent checking in.
import { missionScopes, sliceScopeKept, forgetScopes, runOf, notInSlice } from "./lib/scope-read.mjs";
import { readExecutionResult } from "./lib/exec-view.mjs";
import { requestContext, normalize, classify, personAddress } from "./lib/context.mjs";
import { recordedViaSlack, slackReplyStep, slackPosted } from "./lib/items.mjs";   // also Work's list rows (closersFor)
import { waiting, homeOf } from "./needs.mjs";
import { isOpenRigHousekeeping, workBookkeeping } from "./lib/housekeeping.mjs";
/** Home's Latest reads this many of each kind and shows the newest five that aren't OpenRig's own housekeeping. */
/** The next item's state and who has it, as the missions read sends it with a slice's run: what Live's holder falls back to when no owner is
 *  recorded (an agent this computer doesn't know as a seat). Only those two fields; nothing else of the item. @param {any} run */
export const runNext = (run) => (run?.next ? { next: { state: run.next.state ?? null, who: run.next.who ? { kind: run.next.who.kind ?? null, name: run.next.who.name ?? null, address: run.next.who.address ?? null } : null } } : {});

export const LATEST_READ = 12;
/** What a link to one of OpenRig's own checks says. */
export const OWN_CHECK_WHY = "This is one of OpenRig's own checks on the team's work, so it isn't shown as an item.";
import { blockerOf, isOwnerHold } from "../../web/places/work/blocker.mjs";
import { previewToken } from "../../web/places/apps/preview-id.mjs";
import { proofChanged } from "../../web/places/work/proof-changed.mjs";
import { HOST_ID } from "./machinefiles.mjs";
import fs, { machineBase, machinePathOf, setMachineReads, machinesUnread, noteMachineRead, machineDown, KEEP_MS, forgetReads, throttle, listingSig } from "./lib/hostfs.mjs";   // this machine's disk, or a paired machine's shared folder through home's Core (read only)
import nodePath from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { dutiesOf, handledOf } from "./lib/duties.mjs";   // a service's schedule: its duties' reminders, and what it handled in the last day
import { parseSpec, parseProof, readMissionYaml, missionShape, workshapeOf, deliveredRef, parseDelivered, releasePhases, missionEnded, projectTitle, parseSliceYaml, derive, layout, requirementRows, markMissingEvidence, evidenceTarget, frontmatter, unquote, noteLinks, flowMap, sourcesStatus } from "./lib/planproof.mjs";
import { tagValues, STATE_WORDS, systemRow, namePeople, scrubHubBody, idForRef, displaySummary } from "./lib/items.mjs";
import { aliasMap, foldingAliases } from "./lib/project-alias.mjs";
import { windowOf, windowed } from "./lib/window.mjs";
import { coversAny } from "./lib/workstreams.mjs";
import { resolveFileReference } from "../file-reference.mjs";
import { stepsFor } from "./lib/wfstep.mjs";
import machinesDefault from "./machines.mjs";

const ID = /^[A-Za-z0-9][\w.:-]{2,160}$/;
const NAME = /^[A-Za-z0-9][\w.@:-]{0,160}$/;
export const PAGE = 2000;
const CLOSED_STATES = "done,handed-off,canceled,failed,denied";   // every closed state Studio names (items.mjs STATE_WORDS)
const VIEWS = ["in-flight", "needs-you", "done", "not-in-a-slice"];

const MISSION_READS = 4;   // a project's missions read at once (each service makes its own Core reads)
/** The Core list query for a Work route. Returns URLSearchParams or null (not a route this place serves). */
export function queryFor(route, c) {
  const q = new URLSearchParams({ sort: "updated", compact: "1", limit: String(PAGE) });
  if (route.view) {
    if (!VIEWS.includes(route.view)) return null;
    if (route.view === "done") q.set("state", "done");
    else q.set("activeOnly", "1");
    if (route.view === "needs-you") { if (!c.person) return "unknown-person"; q.set("destinationSession", personAddress(c.person)); }
    return q;
  }
  // A registered workstream that covers slices, missions, services, teams, rigs or tags is read whole and filed by the one rule
  // (lib/workstreams.mjs: the list keeps the rows in it); one that covers nothing is its own tag, workstream:<id>, read by that tag.
  let covered = false;
  for (const k of ["stream", "project", "mission", "slice"]) if (route[k] !== undefined) {
    if (!NAME.test(route[k])) return null;
    if (k === "stream" && coversAny(c?.streams?.find?.((/** @type {any} */ s) => s.id === route[k]))) { covered = true; continue; }
    q.append("tag", `${k === "stream" ? "workstream" : k}:${route[k]}`);
  }
  if (q.has("tag") || covered) return q;
  if (route.agent !== undefined) { if (!NAME.test(route.agent)) return null; q.set("destinationSession", route.agent); return q; }
  return null;
}

// The sidebar's tree comes from what the open items say (tags), never from a guess: workstreams (registry + tags seen), projects →
// missions → slices (from their tags), agents (assignees the daemon lists).
// Core's bookkeeping (folded: lib/housekeeping.mjs workBookkeeping) counts nowhere but Needs you, where an open permission ask is the person's.
function tree(items, c, folded = []) {
  const count = (m, k) => { if (k) m.set(k, (m.get(k) ?? 0) + 1); };
  const ws = new Map(), proj = new Map(), agents = new Map(), stuck = new Map();
  for (const i of items) {
    count(ws, i.workstream); for (const a of i.alsoIn ?? []) count(ws, a);
    if (i.assignee.kind === "agent") { count(agents, i.assignee.address); if (i.stuck) count(stuck, i.assignee.address); }
    if (i.project || i.mission || i.slice) {
      const p = i.project ?? "", m = i.mission ?? "";
      if (!proj.has(p)) proj.set(p, { count: 0, missions: new Map() });
      const P = proj.get(p); P.count++;
      if (!P.missions.has(m)) P.missions.set(m, { count: 0, slices: new Map() });
      const M = P.missions.get(m); M.count++;
      if (i.slice) count(M.slices, i.slice);
    }
  }
  return {
    workstreams: [...c.streams.map((s) => ({ id: s.id, name: s.name, code: s.code, count: ws.get(s.id) ?? 0 })),
      ...[...ws.keys()].filter((k) => !c.streams.some((s) => s.id === k)).map((k) => ({ id: k, name: k, code: null, count: ws.get(k) }))],
    projects: [...proj.entries()].sort().map(([p, P]) => ({ id: p || null, count: P.count,
      missions: [...P.missions.entries()].sort().map(([m, M]) => ({ id: m || null, count: M.count, slices: [...M.slices.entries()].sort().map(([s, n]) => ({ id: s, count: n })) })) })),
    agents: [...agents.entries()].sort((a, b) => b[1] - a[1]).map(([a, n]) => ({ id: a, name: a.split("@")[0], count: n, ...(stuck.has(a) ? { stuck: stuck.get(a) } : {}) })),
    views: {
      "in-flight": items.length,
      "needs-you": [...items, ...folded].filter((i) => i.assignee.kind === "you" && !i.fyi).length,
      "not-in-a-slice": items.filter((i) => !i.mission && !i.slice).length,
    },
  };
}

// ---- Plan → work → proof ----
// The mission's and slices' own files, read from the configured Files roots only (never outside one), plus the mission's items from
// Core. Read at request time; nothing is stored.
const DIR = /^[A-Za-z0-9][\w.-]{0,120}$/;
const FILE_MAX = 512 * 1024;
/** The recorded ids a mission that can't be shown still has (best-effort, never throws): its manifest's metadata.id or older top-level
 *  id, and its SPEC's id, by the same rules the plan reads them. Work places such a mission's open requests on its row by these and its
 *  folder name, so a request labelled with the recorded id isn't left unplaced beside it. [] when neither file can be read.
 *  @param {any} roots @param {{ real: string }} dir @param {string} folder */
async function recordedIdsOf(roots, dir, folder) {
  const out = new Set();
  try {
    const my = await readText(roots, nodePath.join(dir.real, "mission.yaml"));
    if (my.text !== null) {
      const a = metadataId(my.text, "openrig.mission/v0alpha1"); if (a) out.add(a);
      try { const o = readMissionYaml(my.text).olderId; if (o) out.add(o); } catch { /* an unreadable list still may name its id above */ }
    }
    const sp = await readText(roots, nodePath.join(dir.real, "SPEC.md"));
    if (sp.text !== null) { const id = parseSpec(sp.text, { folder })?.id; if (id && DIR.test(id)) out.add(id); }
  } catch { /* best-effort: the folder name still places it */ }
  out.delete(folder);
  return [...out].filter((x) => typeof x === "string" && DIR.test(x)).slice(0, 4);
}
function metadataId(text, schema) {
  if (!String(text ?? "").split(/\r?\n/).some((l) => l.replace(/\s+#.*$/, "").trim().replace(/["']/g, "") === `schema: ${schema}`)) return null;
  // A project may declare `id` at the top level: Core reads that first, then metadata.id, so Work does too.
  if (schema === "openrig.project/v0alpha1") {
    // The key may be quoted: `"id": garden` is the same field.
    const own = text.split(/\r?\n/).flatMap((l) => { const m = /^(?:id|"id"|'id')[ \t]*:(?=\s|$)/.exec(l); return m ? [l.slice(m[0].length)] : []; });
    if (own.length > 1) return null;
    const scalar = own[0]?.replace(/(^|\s)#.*$/, "").trim() ?? "";
    // YAML tags and anchors before the value are not part of it; `!!str` alone makes the word null a name.
    const [, props = "", value = ""] = /^((?:(?:!!str|!!null|&[^\s]+)(?:\s+|$))*)(.*)$/.exec(scalar) ?? [];
    // An empty or null value is no id to Core (`id ?? metadata.id`), so metadata's is read below.
    if (value && !props.includes("!!null") && (props.includes("!!str") || !/^(null|Null|NULL|~)$/.test(value))) {
      // The numbered escapes of a double-quoted value; any other backslash leaves text that is no id.
      const id = /^".*"$/.test(value) ? value.slice(1, -1).replace(/\\(?:x([0-9a-fA-F]{2})|u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8}))/g,
        (all, x, u, U) => { const code = parseInt(x ?? u ?? U, 16); return code <= 0x10ffff ? String.fromCodePoint(code) : all; }) : value.replace(/^'(.*)'$/, "$1");
      return DIR.test(id) ? id : null;
    }
  }
  // Only metadata's OWN id field (its direct child), never an id nested under another metadata field. A second
  // metadata block or a second direct id is an anomaly: no identity (Not known), never a choice.
  let inside = false, seen = false, childIndent = null; const ids = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    if (/^metadata:\s*(?:#.*)?$/.test(line)) { if (seen) return null; seen = inside = true; childIndent = null; continue; }
    // The block in flow style on one line (`metadata: { id: preview-ops, title: Preview }`): its own pairs, under the same rules (a second
    // metadata, block or flow, or two ids, is no identity; an unreadable mapping is none).
    const flow = /^metadata:\s*(\{.*)$/.exec(line);
    if (flow) {
      if (seen) return null; seen = true; inside = false;
      const pairs = flowMap(flow[1]); if (!pairs) return null;
      for (const [k, v] of pairs) if (k === "id") { if (!DIR.test(v)) return null; ids.push(v); }
      continue;
    }
    if (/^\S/.test(line)) { inside = false; continue; }
    if (!inside) continue;
    const indent = /^\s*/.exec(line)[0].length;
    childIndent ??= indent;
    if (indent !== childIndent) continue;
    const m = /^\s+id:\s*([A-Za-z0-9][\w.-]*|"[^"\n]+"|'[^'\n]+')?\s*(?:#.*)?$/.exec(line);
    if (!m) continue;
    const id = (m[1] ?? "").replace(/^(["'])(.*)\1$/, "$2");
    if (!DIR.test(id)) return null;
    ids.push(id);
  }
  return ids.length === 1 ? ids[0] : null;
}
async function realInside(roots, p) {
  let real; try { real = await fs.realpath(p); } catch { return null; }
  for (const [id, base] of Object.entries(roots ?? {})) {
    let b; try { b = await fs.realpath(base); } catch { continue; }
    if (real === b || real.startsWith(b + nodePath.sep)) return { id, base: b, real, rel: nodePath.relative(b, real).split(nodePath.sep).join("/") };
  }
  return null;
}
/** Paired machines' missions whose slice list their Core didn't relay, until when (machine + mission folder -> ms). */
export const SCOPES_UNRELAYED_MS = 10 * 60_000;
const scopesUnrelayed = new Map();
/** Tests: forget which machines didn't relay the slice list. */
export const forgetScopesUnrelayed = () => scopesUnrelayed.clear();
const isDir = async (p) => { try { return (await fs.stat(p)).isDirectory(); } catch { return false; } };
// A notes slice shows its folder's files and when they last changed. Top-level entries only, bounded,
// files and folders only (a link isn't listed); Files decides on open, inside its root, as for every other link.
const NOTES_FILES_MAX = 50;
async function folderEntries(folder) {
  let ents; try { ents = await fs.readdir(folder.real, { withFileTypes: true }); } catch { return null; }
  const shown = ents.filter((e) => !e.name.startsWith(".") && (e.isFile() || e.isDirectory())).sort((a, b) => a.name.localeCompare(b.name));
  const out = []; let newest = 0;
  for (const e of shown.slice(0, NOTES_FILES_MAX)) {
    if (e.isFile()) { try { const t = (await fs.stat(nodePath.join(folder.real, e.name))).mtimeMs; if (t > newest) newest = t; } catch { /* not read: no time from it */ } }
    out.push({ name: e.isDirectory() ? `${e.name}/` : e.name, file: { root: folder.id, path: folder.rel ? `${folder.rel}/${e.name}` : e.name } });
  }
  return { entries: out, updated: newest ? new Date(newest).toISOString() : null, bounded: shown.length > NOTES_FILES_MAX };
}
async function subdirs(p, max = 300) { try { return (await fs.readdir(p, { withFileTypes: true })).filter((e) => e.isDirectory() && !e.name.startsWith(".")).slice(0, max).map((e) => e.name); } catch { return []; } }
/** The folders under one Files root that may hold a project (its project.yaml, its missions/): the root itself, each folder one level
 *  down, and each folder in the root's projects/ folder, where Core keeps projects by default (workspace.projects_root, <workspace>/projects
 *  /<id>). Never deeper by scanning; a project Core's catalog registers inside this root (catalogRoots, any depth) is added too, so a
 *  library at <root>/project/projects/<id> is found. Every scan for a project or its missions goes through this one list, so they find
 *  the same folders. @param {string} base a Files root -> [base, ...the others] */
export async function projectFolders(base) {
  // projects/ by its own lstat, never by its place in the capped list below (a root with more than 300 folders still has it), and only
  // when it's a real folder of the root, not a link, as every other candidate is (subdirs skips a symlink): one rule for all.
  const [ds, real] = await Promise.all([subdirs(base), fs.lstat(nodePath.join(base, "projects")).then((st) => st.isDirectory(), () => false)]);
  const near = ds.map((d) => nodePath.join(base, d));
  const kept = real ? (await subdirs(nodePath.join(base, "projects"))).map((d) => nodePath.join(base, "projects", d)) : [];
  const seen = new Set([base, ...near, ...kept].map((d) => nodePath.resolve(d)));
  // Core's catalog roots inside this Files root only (the read boundary stays the Files roots): a real folder, not a link itself, whose
  // REAL path is inside the root's real path, so a link anywhere along the way that leads outside is refused here too.
  // A root set through a link matches Core's real paths too (a catalog reports where the project really is).
  const b = nodePath.resolve(base) + nodePath.sep, realBase = catalog.roots.length ? await fs.realpath(base).catch(() => null) : null;
  const deep = await Promise.all(catalog.roots.filter((r) => (r.startsWith(b) || (!!realBase && r.startsWith(realBase + nodePath.sep))) && !seen.has(r)).map(async (r) => {
    if (!realBase || !(await fs.lstat(r).then((st) => st.isDirectory(), () => false))) return null;
    const real = await fs.realpath(r).catch(() => null);
    return real && real.startsWith(realBase + nodePath.sep) ? r : null;
  }));
  return [base, ...near, ...kept, ...deep.filter((r) => r !== null)];
}

// Core's project catalog (/api/scopes/projects): each registered project's root, read at most every CATALOG_MS, its last good list kept
// when a read fails. A Studio with Files roots of its own reads its own Core's; a fleet primary reads paired machines' folders instead.
export const CATALOG_MS = 30_000, CATALOG_MAX = 200;
const catalog = { at: 0, roots: /** @type {string[]} */ ([]),
  /** Each project's id, aliases and the rigs Core associates with it; rigsUnread when Core listed the project but couldn't read that
   *  association (its rigs null, with rigsError). */
  entries: /** @type {{ id: string, aliases: string[], rigs: string[], rigsUnread?: true }[]} */ ([]),
  /** Core has answered a read with a project list, so entries is what Core listed rather than nothing yet. */
  read: false,
  /** Core listed more projects than entries keeps (CATALOG_MAX), so a project missing from entries may still be Core's. */
  cut: false,
  // Each registered project's root beside the names it's known by (id, then aliases), for a project no Files folder holds
  // (catalogPlace). Kept here: a root is an absolute path, never sent to the page.
  places: /** @type {{ names: string[], root: string }[]} */ ([]),
  // When the catalog was last read well (0: never), and whether the latest read failed (the last good list stands meanwhile).
  okAt: 0, failed: false,
  flight: /** @type {Promise<void> | null} */ (null) };
/** @param {any} daemon @param {number} [now] */
export async function readCatalog(daemon, now = Date.now()) {
  if (now - catalog.at < CATALOG_MS) return;
  return (catalog.flight ??= (async () => {
    const r = await Promise.resolve(daemon("/api/scopes/projects")).catch(() => null);
    // Core answered with its project list: what it listed (or that it listed nothing) is known. A read that failed, or an answer
    // with no list Studio can read, leaves the Operator unchecked (operatorNodeOf) until a good read.
    if (r?.status === 200 && Array.isArray(r.body?.projects)) {
      const rootOf = (/** @type {any} */ x) => (typeof x?.root === "string" && nodePath.isAbsolute(x.root) && !x.root.includes("\0") ? nodePath.resolve(x.root) : null);
      catalog.roots = [...new Set(r.body.projects.map(rootOf).filter(Boolean))].slice(0, CATALOG_MAX);
      const strs = (/** @type {unknown} */ a) => (Array.isArray(a) ? a.filter((v) => typeof v === "string" && v) : []);
      const listed = r.body.projects.filter((x) => typeof x?.id === "string" && x.id);
      catalog.entries = listed.slice(0, CATALOG_MAX)
        .map((x) => ({ id: x.id, aliases: strs(x.aliases), rigs: strs(x.rigs), ...(x.rigs === null || typeof x.rigsError === "string" ? { rigsUnread: /** @type {true} */ (true) } : {}) }));
      catalog.cut = listed.length > CATALOG_MAX;
      catalog.read = true;
      // Every entry's place, past the cap too: the cap bounds the folders scanned per root (projectFolders), and catalogPlace reads no
      // folder per place, so a project listed 201st is still placed.
      catalog.places = listed.map((x) => ({ names: [x.id, ...strs(x.aliases)], root: rootOf(x) })).filter((p) => p.root !== null);
      catalog.okAt = now; catalog.failed = false;
    } else if (r?.status === 404) {
      // A Core with no project catalog: nothing is registered anywhere else, and that is known.
      catalog.roots = []; catalog.entries = []; catalog.cut = false; catalog.places = []; catalog.okAt = now; catalog.failed = false;
    } else catalog.failed = true;
    catalog.at = now;   // a failed read waits CATALOG_MS too (its last good list stands), never one retry per Work read
  })().finally(() => { catalog.flight = null; }));
}
/** Core's catalog entries as last read (id, aliases, the rigs Core associates with each), for the library's Operator. One read for both. */
export const catalogEntries = () => catalog.entries;
/** Tests: forget the catalog. */
export const forgetCatalog = () => { catalog.at = 0; catalog.roots = []; catalog.entries = []; catalog.read = false; catalog.cut = false; catalog.places = []; catalog.okAt = 0; catalog.failed = false; catalog.flight = null; };
/** Where Core's catalog puts a project that no Files folder holds:
 *  - { outside: <its folder's name> } when the catalog registers it (by id, else by alias) with a root outside every Files root, and
 *    with asOf when that comes from the last good list after a failed read;
 *  - { unread: true } when the catalog hasn't been read well yet, or its latest read failed and the last good list doesn't place the
 *    project outside (not listed, listed more than once, or inside a Files root where the scan didn't find it), so it isn't known;
 *  - null after a good read when it isn't registered, more than one entry claims the name, or its root is inside a Files root where the
 *    scan didn't find it (today's answer).
 *  Only paths are compared, and only the Files roots themselves are resolved: the project's own folder is never read.
 *  @param {Record<string, string>} roots @param {string} project */
async function catalogPlace(roots, project) {
  // One read's list, its time and whether a read has failed since, taken together before the Files roots are resolved: a read that lands
  // meanwhile never pairs this list's folder with the next list's freshness.
  const { places, failed, okAt } = catalog;
  if (!okAt) return { unread: true };
  const hits = placesNamed(places, project);
  if (hits.length !== 1) return failed ? { unread: true } : null;
  const root = hits[0].root, under = (/** @type {string} */ base) => root === base || root.startsWith(base.endsWith(nodePath.sep) ? base : base + nodePath.sep);
  // Inside a Files root, where the scan didn't find it: after a failed read the project may have moved since the last good list.
  const inside = failed ? { unread: true } : null;
  for (const base of Object.values(roots ?? {})) {
    const b = nodePath.resolve(base);
    if (under(b)) return inside;
    const real = await fs.realpath(b).catch(() => null);   // a root set through a link: Core reports real paths
    if (real && under(real)) return inside;
  }
  return { outside: nodePath.basename(root) || root, ...(failed ? { asOf: new Date(okAt).toISOString() } : {}) };
}
/** The catalog's places a name picks out, as Core resolves a project's name: those whose id it is, else those that list it as an alias.
 *  @param {{ names: string[], root: string }[]} places @param {string} project */
function placesNamed(places, project) {
  const byId = places.filter((p) => p.names[0] === project);
  return byId.length ? byId : places.filter((p) => p.names.includes(project));
}

/** The library's filer: the kernel's Operator (its pod operator, member agent). The person's library lists the kernel under rigs. */
export const OPERATOR = "operator.agent";
const OPERATOR_SEAT = /^[^\s@]{1,120}@[^\s@]{1,120}$/;
/** The library's Operator, as Core's node list gives it: the one `operator.agent` seat of the rig Core's workspace catalog associates
 *  with the library's project (the kernel). null when Core names no rig for it, or not exactly one such seat; `{ unread: true }` when
 *  Core's catalog (with no earlier good copy), the project's rig association, its rig list or one of those rigs' node lists couldn't be
 *  read, or the project has more rigs than one read checks, or isn't among the first CATALOG_MAX of a longer catalog, so whether
 *  there is one isn't known.
 *  `skipUnread` is a correction's lookup, as corrections found the Operator before Work's status did: a rig whose node list can't
 *  be read is passed over, and the one Operator among the rigs that were read is the answer; it's unchecked only when none could
 *  be read, and a project past a cut catalog is null. Work's own status never skips one, so it doesn't say down or reading from a partial read.
 *  @param {(p: string) => Promise<any>} get @param {string} project @param {{ skipUnread?: boolean }} [opts] */
export async function operatorNodeOf(get, project, { skipUnread = false } = {}) {
  // Core's catalog through Work's own read of it (readCatalog: at most every CATALOG_MS, its last good list kept), never a second one.
  await readCatalog(get);
  if (!catalog.read) return { unread: true };
  const list = catalogEntries();
  const entry = list.find((x) => x.id === project) ?? list.find((x) => x.aliases.includes(project));
  // Work's status: a project missing from a list cut at CATALOG_MAX may be one Core listed further on, so unchecked, never "no Operator".
  // A correction keeps its earlier answer there (none found), since trying again wouldn't find it either.
  if (!entry && catalog.cut && !skipUnread) return { unread: true };
  if (entry?.rigsUnread) return { unread: true };
  const rigs = Array.isArray(entry?.rigs) ? entry.rigs.filter((r) => typeof r === "string" && r) : [];
  if (!rigs.length) return null;
  const ps = await Promise.resolve(get("/api/ps")).catch(() => null);
  if (ps?.status !== 200 || !Array.isArray(ps.body)) return { unread: true };
  // The project's own rigs from Core's whole list (it isn't capped, and a rig can sit anywhere in it), at most 50 node lists a read.
  const own = ps.body.filter((r) => r && !r.isArchived && typeof r.rigId === "string" && rigs.includes(r.rigName ?? r.name));
  if (own.length > 50 && !skipUnread) return { unread: true };
  const seats = new Map();
  let read = 0;
  for (const r of own.slice(0, 50)) {
    const n = await Promise.resolve(get(`/api/rigs/${encodeURIComponent(r.rigId)}/nodes`)).catch(() => null);
    const nodes = n?.status === 200 && Array.isArray(n.body) ? n.body : n?.status === 200 && Array.isArray(n.body?.nodes) ? n.body.nodes : null;
    if (!nodes) { if (skipUnread) continue; return { unread: true }; }
    read += 1;
    for (const x of nodes) {
      const lid = typeof x?.logicalId === "string" ? x.logicalId : "", seat = x?.canonicalSessionName;
      if (lid === OPERATOR && (!x.nodeKind || x.nodeKind === "agent") && typeof seat === "string" && OPERATOR_SEAT.test(seat) && !seats.has(seat)) seats.set(seat, x);
    }
  }
  if (own.length > 0 && read === 0) return { unread: true };
  return seats.size === 1 ? [...seats.values()][0] : null;
}

/** Why the Operator is down, from its node: the failed start's stage and error as Core recorded them for this start (startupError, never
 *  latestError, which can be an earlier start's), on one line, or null when none was recorded. @param {any} node */
function downWhy(node) {
  const line = (/** @type {unknown} */ s) => (typeof s === "string" ? s.replace(/\s+/g, " ").trim() : "");
  const error = line(node?.startupError), stage = line(node?.latestErrorStage).replace(/_/g, " ");
  if (!error) return null;
  const why = stage ? `${stage}: ${error}` : error;
  return why.length > 240 ? `${why.slice(0, 239)}…` : why;
}

/** A start that failed or ended needing attention leaves the Operator down. */
const DOWN_STARTS = new Set(["attention_required", "failed"]);
/** A library whose Operator's newest start failed or ended needing attention (Core's recorded startup status) says its Operator is down,
 *  with the recorded reason (status.down), so Work never says it's reading while nothing is. When Core couldn't be read, it says Studio
 *  couldn't check (status.operatorUnread), never down or reading. A library whose Operator Core doesn't name changes nothing.
 *  @param {any} daemon @param {any} library libraryOf's, or null @param {string} project */
export async function withOperatorDown(daemon, library, project) {
  if (!library) return library;
  const node = await operatorNodeOf(daemon, project).catch(() => ({ unread: true }));
  if (node?.unread === true) return { ...library, status: { ...library.status, operatorUnread: true } };
  if (!DOWN_STARTS.has(node?.storedStartupStatus ?? node?.startupStatus)) return library;
  return { ...library, status: { ...library.status, down: { why: downWhy(node) } } };
}

/** Where a mission's folder is: <root>/missions/<m>, <root>/<m> (a root that is a missions folder), or <project>/missions/<m> in a
 *  project folder (projectFolders: <root>/<project> or <root>/projects/<project>). */
// A mission found in exactly one folder is kept a few minutes (keyed by the roots, the mission and the project): finding it scans every
// root's projects, and on a fleet primary each of those reads crosses to the machine, so every Work page paid that scan again once the
// reads' own 30 s had passed (a cold mission page took 37 s). A folder that has since gone reads as missing on the page.
export const FOUND_MS = 5 * 60_000;
const foundMissions = new Map();   // key -> { at, value }
/** Tests: forget the kept mission folders. */
export const forgetFoundMissions = () => foundMissions.clear();
export async function findMission(roots, mission, project = "") {
  const key = JSON.stringify([roots ?? {}, mission, project]), kept = foundMissions.get(key);
  if (kept && Date.now() - kept.at < FOUND_MS) return kept.value;
  const value = await findMissionNow(roots, mission, project);
  // Only a paired machine's folder is kept: there the scan crosses to the machine; on this machine's disk it's cheap, and a renamed or
  // moved folder should read at once.
  if (value?.dir && machinePathOf(value.dir.real)) { if (foundMissions.size > 500) foundMissions.clear(); foundMissions.set(key, { at: Date.now(), value }); }
  return value;
}
async function findMissionNow(roots, mission, project = "") {
  const hits = [];
  // A requested project keeps only hits in that project (below), so the recorded-id scan reads only that project's mission folders: on a
  // fleet primary every read crosses to the machine, and reading every mission of every project (163 reads in one other root
  // for one slice page) kept a fleet's slice pages "Reading the work" for most of a minute. The same rule as below, one project.yaml each.
  const projectOk = new Map();
  const inProject = (/** @type {string} */ folder) => {
    if (!project) return true;
    const parent = nodePath.dirname(folder), pd = nodePath.basename(parent) === "missions" ? nodePath.dirname(parent) : parent;
    if (!projectOk.has(pd)) projectOk.set(pd, readText(roots, nodePath.join(pd, "project.yaml")).then((r) => {
      const id = metadataId(r.text, "openrig.project/v0alpha1");
      return id ? id === project : [project, "project"].includes(nodePath.basename(pd));
    }));
    return projectOk.get(pd);
  };
  // Each root is read at once too; what they find is merged in the roots' own order.
  const perRoot = await Promise.all(Object.values(roots ?? {}).map(async (base) => {
    const cands = [nodePath.join(base, "missions", mission), nodePath.join(base, mission)];
    const missionDirs = [nodePath.join(base, "missions"), base];
    for (const pd of (await projectFolders(base)).slice(1)) { cands.push(nodePath.join(pd, "missions", mission)); missionDirs.push(nodePath.join(pd, "missions")); }
    // The sidebar may name the recorded mission id rather than its folder. Only that explicit id can establish the alias.
    // Every folder is checked at once, not one after another: on a paired machine each read crosses to it, and a project with twenty
    // missions read in turn kept a mission page "Reading the work" for most of a minute. The order of what's found is kept.
    const found = new Set(cands);
    const folders = (await Promise.all(missionDirs.map(async (md) => (await subdirs(md)).map((d) => nodePath.join(md, d))))).flat().filter((c) => !found.has(c) && (found.add(c), true));
    const ids = await Promise.all(folders.map(async (c) => {
      if (!(await inProject(c))) return null;
      const record = await readText(roots, nodePath.join(c, "mission.yaml"));
      const id = metadataId(record.text, "openrig.mission/v0alpha1") ?? readMissionYaml(record.text).olderId;
      if (id) return id;
      const specId = frontmatterId((await readText(roots, nodePath.join(c, "SPEC.md"))).text); return specId && DIR.test(specId) ? specId : null;
    }));
    folders.forEach((c, i) => { if (ids[i] === mission) cands.push(c); });
    const insides = await Promise.all(cands.map(async (c) => {
      if (!(await isDir(c))) return null;
      const looks = (await isDir(nodePath.join(c, "slices"))) || (await fs.stat(nodePath.join(c, "mission.yaml")).then(() => true, () => false));
      return looks ? realInside(roots, c) : null;
    }));
    return insides;
  }));
  for (const inside of perRoot.flat()) if (inside && !hits.some((h) => h.real === inside.real)) hits.push(inside);
  // A requested project narrows even a single candidate; files and work are never paired across projects.
  if (!project) return hits.length === 1 ? { dir: hits[0] } : hits.length ? { ambiguous: hits.length } : { missing: true };
  const matched = [], unverified = [];
  const dirOf = (h) => { const parent = nodePath.dirname(h.real); return nodePath.basename(parent) === "missions" ? nodePath.dirname(parent) : parent; };
  const records = await Promise.all(hits.map((h) => readText(roots, nodePath.join(dirOf(h), "project.yaml"))));
  for (const [k, h] of hits.entries()) {
    const projectDir = dirOf(h);
    const id = metadataId(records[k].text, "openrig.project/v0alpha1");
    if (id) { if (id === project) matched.push(h); continue; } // a conflicting recorded id always wins over a path
    if ([project, "project"].includes(nodePath.basename(projectDir))) unverified.push(h);
  }
  if (matched.length) return matched.length === 1 ? { dir: matched[0] } : { ambiguous: matched.length };
  return unverified.length === 1 ? { dir: unverified[0], projectUnverified: true } : unverified.length ? { ambiguous: unverified.length } : { missing: true };
}
/** The mission a slice folder belongs to, when the route names only the slice. */
async function findSliceMission(roots, slice, project = "") {
  // A slice is named by its folder or by its recorded SPEC id (Home's links carry only the id). Never a prefix guess.
  const hits = new Set();
  // Every mission is checked at once, not one after another (on a paired machine each read crosses to it); hits keep their order.
  const one = async (md, m) => {
    const projectDir = nodePath.basename(md) === "missions" ? nodePath.dirname(md) : md;
    if (project) {
      const id = metadataId((await readText(roots, nodePath.join(projectDir, "project.yaml"))).text, "openrig.project/v0alpha1");
      if (id ? id !== project : ![project, "project"].includes(nodePath.basename(projectDir))) return false;
    }
    const declared = readMissionYaml((await readText(roots, nodePath.join(md, m, "mission.yaml"))).text);
    let hit = false;
    if (declared.olderId) {
      const inside = await realInside(roots, nodePath.join(md, m));
      if (inside) for (const s of await Promise.all((declared.slices ?? []).map(async (ref) => ({ ref, s: await readSlice(roots, inside, ref.ref) })))) {
        if ([s.s.key, s.s.id, s.ref.alias].includes(slice)) hit = true;
      }
    }
    if (await isDir(nodePath.join(md, m, "slices", slice))) return true;
    const specs = await Promise.all((await subdirs(nodePath.join(md, m, "slices"))).map((d) => readText(roots, nodePath.join(md, m, "slices", d, "SPEC.md"))));
    return hit || specs.some((t) => t.text !== null && frontmatterId(t.text) === slice);
  };
  const perRoot = await Promise.all(Object.values(roots ?? {}).map(async (base) => {
    const missionDirs = [nodePath.join(base, "missions"), base, ...(await projectFolders(base)).slice(1).map((pd) => nodePath.join(pd, "missions"))];
    const pairs = (await Promise.all(missionDirs.map(async (md) => (await subdirs(md)).map((m) => [md, m])))).flat();
    const found = await Promise.all(pairs.map(([md, m]) => one(md, m)));
    return pairs.filter((_, i) => found[i]).map(([md, m]) => nodePath.join(md, m));
  }));
  for (const p of perRoot.flat()) hits.add(p);
  if (hits.size === 1) { const p = [...hits][0]; return { mission: nodePath.basename(p), dir: await realInside(roots, p) }; }
  return hits.size ? { candidates: await Promise.all([...hits].map(async (p) => {
    const pd = nodePath.basename(nodePath.dirname(p)) === "missions" ? nodePath.dirname(nodePath.dirname(p)) : nodePath.dirname(p);
    return { mission: nodePath.basename(p), slice, project: metadataId((await readText(roots, nodePath.join(pd, "project.yaml"))).text, "openrig.project/v0alpha1"), path: (await realInside(roots, p))?.rel ?? nodePath.basename(p) };
  })) } : {};
}
// The same reading as parseSpec: an id recorded twice is no id (the anomaly rule), never the first or the last.
const frontmatterId = (md) => { const { fm, dups } = frontmatter(md); return typeof fm.id === "string" && !dups.includes("id") ? unquote(fm.id) : null; };
async function readText(roots, p) {
  const inside = await realInside(roots, p);
  if (!inside) return { text: null, why: "missing" };
  try {
    const st = await fs.stat(inside.real);
    if (!st.isFile()) return { text: null, why: "missing" };
    if (st.size > FILE_MAX) return { text: null, why: "too large to read here" };
    return { text: await fs.readFile(inside.real, "utf8"), file: { root: inside.id, path: inside.rel } };
  } catch { return { text: null, why: "unreadable" }; }
}

/** A person's library: a project folder whose SOURCES.md has a Status (the Operator's intake writes it). Its first-pass progress and its
 *  projects (each mission folder and its SPEC title), for the progress line and "Not right?"'s "Wrong project". null for any other project.
 *  @param {any} roots @param {string} projectDir */
export async function libraryOf(roots, projectDir) {
  const t = await readText(roots, nodePath.join(projectDir, "SOURCES.md"));
  const status = t.text !== null ? sourcesStatus(t.text) : null;
  if (!status) return null;
  const dir = nodePath.join(projectDir, "missions"), projects = [];
  for (const m of (await subdirs(dir, 50)).sort()) {
    const spec = await readText(roots, nodePath.join(dir, m, "SPEC.md"));
    projects.push({ id: m, title: spec.text !== null ? parseSpec(spec.text, { folder: m }).title ?? m : m });
  }
  // The library's own name, as Work names any project (project.yaml metadata.name), for the crumbs on its pages.
  const name = projectTitle((await readText(roots, nodePath.join(projectDir, "project.yaml"))).text ?? "");
  return { status, projects, ...(name ? { name } : {}) };
}

/** A library's offer to add the person's Claude chats stands only while this machine has no network connection: Core's GET
 *  /api/network/bindings read and listing none. Any binding, or a read that fails, and it isn't offered (never a guess).
 *  @param {any} daemon @param {any} library libraryOf's, or null */
export async function withChatsOffer(daemon, library) {
  if (!library) return library;
  const r = await Promise.resolve(daemon("/api/network/bindings")).catch(() => null);
  const list = r?.status === 200 ? (Array.isArray(r.body) ? r.body : Array.isArray(r.body?.bindings) ? r.body.bindings : null) : null;
  return Array.isArray(list) && list.length === 0 ? { ...library, offerChats: true } : library;
}

async function readSlice(roots, missionDir, ref) {
  const yamlPath = ref.endsWith(".yaml") ? nodePath.join(missionDir.real, ref) : null;
  const dir = yamlPath ? nodePath.dirname(yamlPath) : nodePath.join(missionDir.real, "slices", ref);
  const key = nodePath.basename(dir);
  const [spec, proof, sy, progress, result] = await Promise.all([readText(roots, nodePath.join(dir, "SPEC.md")), readText(roots, nodePath.join(dir, "PROOF.md")),
    readText(roots, yamlPath ?? nodePath.join(dir, "slice.yaml")), readText(roots, nodePath.join(dir, "PROGRESS.md")), readText(roots, nodePath.join(dir, "result.md"))]);
  const s = spec.text !== null ? parseSpec(spec.text, { folder: key }) : null;
  const p = proof.text !== null ? parseProof(proof.text) : null;
  // The recorded order: slice.yaml execution.depends_on wins over SPEC frontmatter depends_on. Absent: unknown.
  // Both records stay inspectable; when they disagree the page shows the conflict and draws no edge.
  const yamlDeps = sy.text !== null ? parseSliceYaml(sy.text).dependsOn : null;
  const specDeps = s?.dependsOn ?? null;
  const same = (a, b) => a.length === b.length && a.every((x) => b.includes(x));
  const conflict = yamlDeps && specDeps && !same(yamlDeps, specDeps) ? { yaml: yamlDeps, spec: specDeps } : null;
  const deps = conflict ? null : yamlDeps ?? specDeps ?? null;
  const depsSource = conflict ? null : yamlDeps ? "slice.yaml" : specDeps ? "SPEC" : null;
  const folder = await realInside(roots, dir);
  // A readable SPEC without numbered promises is a notes slice: list its folder for the Notes page and map box.
  const notesFolder = s && !s.requirements.length && !s.anomalies.length && folder ? await folderEntries(folder) : null;
  return { key, id: s?.id ?? null, real: folder?.real ?? null, notesFolder, spec: s, specWhy: spec.text === null ? spec.why : null, specFile: spec.file ?? null, proof: p, proofWhy: proof.text === null ? proof.why : null,
    proofFile: proof.file ?? null, progressFile: progress.file ?? null, resultFile: result.file ?? null, folder: folder ? { root: folder.id, path: folder.rel } : null, deps, depsSource, depsConflict: conflict };
}

/** Evidence paths are relative to the slice folder: they become Files targets when they're inside a root. */
// An evidence or basis path resolves exactly as a Files link does (server/file-reference.mjs: decoded names, inside a root).
const resolveFrom = (roots, folder, ref, entry = false) => (folder ? resolveFileReference(roots, ref, { root: folder.root, path: `${folder.path}/SPEC.md`, entry }) : null);
// Evidence: an evidence path to a folder opens Files at that folder, so a folder that's
// there isn't "missing". `dir` marks it for the label; a missing file or folder still reads missing.
const resolveEvidencePath = (roots, folder, ref) => resolveFrom(roots, folder, ref) ?? ((t) => (t ? { ...t, dir: true } : null))(resolveFrom(roots, folder, ref, true));
// A note's own Markdown links resolve like evidence (a URL as itself; a path only inside a root, else plain text).
const resolvedNoteLinks = (roots, folder, text, resolve = resolveFrom) => noteLinks(text).map((l) => { const e = evidenceTarget(`[${l.label}](${l.ref})`); const file = e.kind === "path" ? resolve(roots, folder, e.ref) : null;
  // An inline item reference opens its existing home, as a standalone one does (plan.mjs evidenceHtml).
  return { label: l.label, ref: l.ref, ...(e.kind === "url" ? { url: e.ref } : e.kind === "item" ? { item: e.ref } : file ? { file } : {}) }; });
// One Core read per cited item per request: evidence items and a change's agreed citation share it.
const readItem = (daemon, id, cache) => { if (!cache.has(id)) cache.set(id, daemon(`/api/queue/${encodeURIComponent(id)}`).catch(() => null)); return cache.get(id); };
// An evidence item counts as reached only when Core finds it (200 with that id); a 404 is a missing file; anything else
// (5xx, no answer) can't be checked right now, which isn't reached either.
async function itemFound(items, id) {
  if (!items) return true;   // no Core to ask (the Result lines): shown as recorded
  const r = await readItem(items.daemon, id, items.cache);
  return r?.status === 200 && r.body?.qitemId === id ? true : r?.status === 404 ? false : null;
}
const markItem = (x, found) => { if (found === false) x.missing = true; else if (found === null) x.unchecked = true; };
async function resolveEvidence(roots, folder, rows, items = null) {
  // The cited items are read together, not one after another (each id once per request, through readItem's cache).
  const checks = [];
  const check = (x, id) => checks.push(itemFound(items, id).then((found) => markItem(x, found)));
  for (const r of rows) {
    for (const e of r.evidence ?? []) {
      if (e.kind === "item") { check(e, e.ref); continue; }
      // A text line (a Result line, or evidence with words before its link) renders its links inside the text.
      // An inline path that doesn't resolve inside a root is a missing file, as a standalone one is.
      if (e.kind === "text") { const links = resolvedNoteLinks(roots, folder, e.label, resolveEvidencePath); for (const l of links) if (!l.url && !l.file && evidenceTarget(`[${l.label}](${l.ref})`).kind === "path") l.missing = true;
        for (const l of links) if (l.item) check(l, l.item);
        if (links.length) e.links = links; continue; }
      if (e.kind !== "path") continue;
      const t = resolveEvidencePath(roots, folder, e.ref);
      if (t) e.file = t; else e.missing = true;
    }
    for (const k of ["how", "against"]) { const links = resolvedNoteLinks(roots, folder, r[k]); if (links.length) r[`${k}Links`] = links; }
    // An "As written" line's Markdown links resolve as evidence links do (a folder too); the lines stay unread as fields.
    if (r.asWritten?.length) { const links = resolvedNoteLinks(roots, folder, r.asWritten.join("\n"), resolveEvidencePath); if (links.length) r.asWrittenLinks = links; }
  }
  await Promise.all(checks);
}

/** Resolve a Plan basis citation and show its recorded facts. Generic answers and scope tags do not encode a structured affirmative
 *  agreement to this plan: even an answered, related decision stays unverified. This is display honesty, never a work gate. */
async function basisCheck(c, daemon, roots, folder, basis, scope) {
  const record = basis.record;
  const text = String(record ?? "");
  const target = /^\[[^\]]*\]\(([^)\s]+)\)/.exec(text)?.[1] ?? text;
  const url = /^\s*(https?:\/\/\S+)\s*$/i.exec(text)?.[1]
    ?? /^\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/i.exec(text)?.[1];
  if (url) return { verified: null, url }; // external citation, never fetched or interpreted as an item/file
  let id = /qitem-[A-Za-z0-9][\w-]{6,160}/.exec(target)?.[0] ?? null;
  const ref = id ? null : /\b([A-Z]{2,4}-\d{4,})\b/.exec(target)?.[1] ?? null;
  if (ref) {
    id = (await idForRef(daemon, c.store, c.daemonId, ref))?.id ?? null;
    // A reference Studio can't resolve to one item is a pointer that can't be read, never "Planned from".
    if (!id) return { verified: null, unreadable: true, ref };
  }
  if (id) {
    const one = await daemon(`/api/queue/${encodeURIComponent(id)}`).catch(() => null);
    const it = one?.status === 200 && one.body?.qitemId === id ? c.item(one.body) : null;
    if (!it) return { verified: null, item: { id, ref } };
    const decision = !!(it.ask?.questions?.length || one.body.humanIntent === "decision");
    const answered = !!(it.ask?.recorded || Object.keys(it.ask?.answers ?? {}).length || it.delegatedDecision);
    const missions = tagValues(one.body.tags, "mission"), slices = tagValues(one.body.tags, "slice"), projects = tagValues(one.body.tags, "project");
    const missionMatches = missions.some((m) => (scope.missions ?? [scope.mission]).includes(m));
    const unrelated = (missions.length && !missionMatches) || (scope.project && projects.length && !projects.includes(scope.project))
      || (slices.length && !slices.some((x) => [scope.slice, scope.id].includes(x)));
    // A readable citation alone cannot establish applicable agreement. Keep its facts, and leave unclear scope unverified.
    const requirements = scope.requirements ?? [], applies = String(basis.appliesTo ?? "");
    const ids = [...applies.matchAll(/\bR\d+\b/g)].map((m) => m[0]);
    const covers = ids.length ? requirements.every((r) => ids.includes(r.id)) : /^(?:all(?: (?:current )?requirements)?|this (?:slice|plan))\.?$/i.test(applies.trim());
    const scoped = missionMatches && !unrelated && covers;
    const verified = unrelated || decision && !answered ? false : null;
    // The actual question and answer when Core recorded them: '<question> → <answer>'.
    const qa = answered ? questionAndAnswer(it) : null;
    // How the owning request ended, exactly as Core closed it (reason + resolution), only once it
    // has ended. Nothing is inferred from its state or its slice.
    // An ambiguous citation stays neutral. The ending is shown only when the citation names exactly ONE item.
    // The WHOLE citation is ambiguous when any reference in it, of either
    // supported form (a qitem id, or a short reference like GEN-0001), names something other than THIS resolved item: its own id or its
    // own recorded reference. '[GEN-0001](qitem-X)' for item X whose reference is GEN-0001 is one request; 'GEN-0001 and GEN-0002' or
    // '[a](qitem-X) and GEN-0002' are not.
    const ownRef = ref ?? it.reference?.ref ?? null;
    const ambiguous = (String(text).match(/qitem-[A-Za-z0-9][\w-]{6,160}/g) ?? []).some((x) => x !== id)
      || (String(text).match(/\b[A-Z]{2,4}-\d{4,}\b/g) ?? []).some((r) => r !== ownRef);
    const ending = ambiguous ? null : await endingOf(c, daemon, one.body);
    return { verified, scopeMatches: scoped, item: { id, ref: ref ?? it.reference?.ref ?? null, title: it.title, state: it.state, stateWords: it.stateWords ?? null, decision, answered, qa, ...(ending ? { ending } : {}) } };
  }
  // A Markdown link's target, or a bare token that names a file (a slash or an extension); a URL is a pointer Studio doesn't read.
  const link = /\[[^\]]*\]\(([^)\s]+)\)/.exec(text)?.[1] ?? null;
  const path = link ?? /(?:^|[\s(])([\w.%-]+(?:\/[\w.%-]+)*\.[A-Za-z][A-Za-z0-9]{0,11})(?=$|[\s),;])/.exec(text)?.[1] ?? null;
  if (path) {
    // Studio never reads web pages, so a URL is shown as cited ('Planned from: <link>'), not as unreadable.
    if (/^https?:\/\//i.test(path)) return { verified: null, url: path };
    const t = resolveFrom(roots, folder, path);
    return t ? { verified: null, file: t } : { verified: null, unreadable: true };   // missing, or not inside a root
  }
  return { verified: null };   // plain prose that points at nothing to read: shown as cited text
}

/** A change's `agreed:` that cites ONE queue request is read once, so the page can say
 *  "Agreed: Sam asked for it on 20 Nov →" and link it, never the raw id. Core's facts only: who sent it (a person, not an agent)
 *  and when it was created. A request Core can't answer for is still linked, marked unread ("the request from <day>").
 *  More than one id: nothing is added and the record is shown as written. */
// A request a person sent names that person; never 'the owner'.
async function agreedCheck(c, daemon, rows, cache = new Map()) {
  await Promise.all(rows.map(async (r) => {
    const ids = [...new Set(String(r.change?.agreed ?? "").match(/qitem-[A-Za-z0-9][\w-]{6,160}/g) ?? [])];
    if (ids.length !== 1) return;
    const one = await readItem(daemon, ids[0], cache);
    const it = one?.status === 200 && one.body?.qitemId === ids[0] ? c.item(one.body) : null;
    if (!it) { r.agreedItem = { id: ids[0], unread: true }; return; }
    // Name only what the record names. A person's name is the name Core's people list records for the request's SENDER
    // (or its answerer below), looked up by that address; never the viewer's person or the 'You:' label. An agent sender names no one.
    const person = ["you", "person"].includes(it.from?.kind);
    const nameOf = (address) => { const p = (c.who?.people ?? []).find((x) => `${x.id}@external` === address); return p?.name && p.name !== p.id ? p.name : null; };
    // An agent's request that carries a recorded HUMAN answer (Core's answers[] with a person's by) says who answered and when.
    const ans = person ? null : [...(Array.isArray(one.body.answers) ? one.body.answers : [])].reverse()
      .find((a) => typeof a?.by === "string" && ["you", "person"].includes(classify(a.by, c.who).kind));
    r.agreedItem = { id: it.id, title: it.title, byPerson: person, ...(person ? { askedBy: nameOf(one.body.sourceSession) } : {}),
      ...(ans ? { answeredBy: nameOf(ans.by), answeredAt: typeof ans.at === "string" ? ans.at : null } : {}), at: it.createdAt ?? null };
  }));
}

/** '<question> → <answer>' from Core's own record (a chosen option's label, or the recorded text); null when it can't be read exactly. */
/** The slice an item started, when it is that slice's Plan basis. A bounded reverse lookup: only the
 *  item's own tagged missions (at most 3) and their slice SPECs (at most 60 each). The citation must name exactly this item, by basisCheck's
 *  identity rule (every qitem id is this one, every short reference is its own). One slice or nothing: two slices citing it stay neutral.
 *  The ending is basisCheck's own, so the item page and the slice page say the same 'Ended here' words. */
// Core ends an item in more than one state (a hand-off is state 'handed-off' with closureReason 'handed_off_to'), so
// any ended state with a recorded closure reason counts; an open item never does.
const ENDED = ["done", "handed-off", "canceled", "denied"];
/** How an item ended, exactly as Core closed it (reason + resolution), or null while it's open. Shared by a plan's citation and the item
 *  page (the answer a network request was closed with used to show only in the requester's assistant). The resolution is
 *  read as any page shows text: hub addresses and person addresses in words. */
export async function endingOf(c, daemon, row, max = 600) {
  if (!ENDED.includes(row?.state) || typeof row.closureReason !== "string" || !row.closureReason) return null;
  const text = typeof row.resolution === "string" ? namePeople(scrubHubBody(row.resolution), c.who).trim() : "";
  // A cut answer says so (the item page shows up to 20,000 characters, behind Show all).
  let ending = { reason: row.closureReason, resolution: text ? (text.length > max ? `${text.slice(0, max).trimEnd()} …` : text) : null };
  // 'Replaced by <successor title> →' / 'Continued by <owner> →' open the successor item; 'Raised to <target>' names it.
  // Core's native hand-off closes naming a SEAT (closureTarget dev-review@starter) and records the item
  // it continued in as handedOffTo, so Work said "Continued by dev-review" with nothing to open. The successor item, when Core names one,
  // is the link; the seat still names who.
  const handedTo = typeof row.handedOffTo === "string" && ID.test(row.handedOffTo) && row.handedOffTo.startsWith("qitem-") ? row.handedOffTo : null;
  const ct = typeof row.closureTarget === "string" && row.closureTarget.startsWith("qitem-") ? row.closureTarget
    : row.closureReason === "handed_off_to" && handedTo ? handedTo : typeof row.closureTarget === "string" ? row.closureTarget : null;
  if (ct) {
    if (ID.test(ct) && ct.startsWith("qitem-")) {
      const nx = await daemon(`/api/queue/${encodeURIComponent(ct)}`).catch(() => null);
      const ni = nx?.status === 200 && nx.body?.qitemId === ct ? c.item(nx.body) : null;
      ending = { ...ending, successor: ni ? { id: ni.id, title: ni.title, owner: ni.assignee } : { id: ct, title: null, owner: null } };
    } else ending = { ...ending, target: classify(ct, c.who) };
  }
  return ending;
}

async function startedSliceOf(c, daemon, roots, row, it) {
  let missions = [...new Set(tagValues(row.tags, "mission"))], projects = [...new Set(tagValues(row.tags, "project"))];
  // An origin request may be untagged (a print request seen on a real team); only its explicitly request-linked children may supply discovery scope.
  // A truncated child list or scope is incomplete, so never select the apparent first match from it.
  if (!missions.length) {
    const r = await daemon(`/api/queue/list?${new URLSearchParams({ tag: `request:${it.id}`, limit: "61", compact: "1" })}`).catch(() => null);
    if (r?.status !== 200 || !Array.isArray(r.body) || r.body.length >= 61) return null;
    const children = r.body.filter((x) => tagValues(x?.tags, "request").includes(it.id));
    missions = [...new Set(children.flatMap((x) => tagValues(x.tags, "mission")))];
    const childProjects = [...new Set(children.flatMap((x) => tagValues(x.tags, "project")))];
    if (projects.length && childProjects.some((x) => !projects.includes(x))) return null;
    if (!projects.length) projects = childProjects;
  }
  if (!missions.length || missions.length > 3 || projects.length > 1) return null;
  const project = projects[0] ?? "", ownRef = it.reference?.ref ?? null, hits = new Map();
  for (const m of missions) {
    // One remaining hit is unique only when the scope was read completely. An unusable mission tag, an ambiguous
    // mission or an unreadable / oversized SPEC could hide a second citation, so the answer stays neutral; a genuinely absent one stays absent.
    if (!DIR.test(m)) return null;
    const found = await findMission(roots, m, project);
    // findMission also answers 'missing' when a mission's manifest or folder can't be read, so a tagged mission that
    // doesn't resolve is never proven absent. Any tagged mission that doesn't resolve to one folder keeps the answer neutral.
    if (!found.dir) return null;
    let entries;
    try { entries = await fs.readdir(nodePath.join(found.dir.real, "slices"), { withFileTypes: true }); }
    catch (e) { if (["ENOENT", "ENOTDIR"].includes(e.code)) continue; return null; }
    const keys = entries.filter((e) => e.isDirectory() && !e.name.startsWith(".")).slice(0, 61).map((e) => e.name);
    if (keys.length > 60) return null;
    for (const key of keys) {
      const specPath = nodePath.join(found.dir.real, "slices", key, "SPEC.md");
      const t = await readText(roots, specPath);
      if (t.text === null) {
        if (t.why !== "missing") return null;
        // realInside also returns missing when a parent can't be traversed. Only actual absence may be skipped.
        try { await fs.lstat(specPath); return null; }
        catch (e) { if (!["ENOENT", "ENOTDIR"].includes(e.code)) return null; }
        continue;
      }
      if (!t.text.includes(it.id) && !(ownRef && t.text.includes(ownRef))) continue;
      const spec = parseSpec(t.text, { folder: key }), rec = String(spec.planBasis?.record ?? "");
      const ids = rec.match(/qitem-[A-Za-z0-9][\w-]{6,160}/g) ?? [], refs = rec.match(/\b[A-Z]{2,4}-\d{4,}\b/g) ?? [];
      if (!ids.length && !refs.length) continue;
      if (ids.some((x) => x !== it.id) || refs.some((x) => x !== ownRef)) continue;
      hits.set(nodePath.join(found.dir.real, "slices", key), { m, key, spec });
    }
  }
  if (hits.size !== 1) return null;
  const { m, key, spec } = [...hits.values()][0];
  const b = await basisCheck(c, daemon, roots, null, spec.planBasis, { mission: m, missions: [m], project, slice: key, id: spec.id, requirements: spec.requirements }).catch(() => null);
  if (b?.item?.id !== it.id) return null;
  return { slice: key, title: spec.title ?? key, mission: m, project: project || null, ...(b.item.ending ? { ending: b.item.ending } : {}) };
}

function questionAndAnswer(it) {
  // A delegated decision's own recorded choices, by their option labels (as view.mjs recordedAnswerHtml shows them).
  const d = it.delegatedDecision;
  if (d && Array.isArray(d.choices) && d.choices.length) {
    const lines = d.choices.map((q) => { const o = Array.isArray(q.options) ? q.options.find((x) => x.id === q.chosen) : null; return o && q.question ? `${q.question} → ${o.label}` : null; });
    return lines.every(Boolean) ? lines.join("; ") : null;
  }
  const qs = Array.isArray(it.ask?.questions) ? it.ask.questions : [];
  if (typeof it.ask?.recorded?.text === "string" && it.ask.recorded.text) return qs.length === 1 ? `${qs[0].question} → ${it.ask.recorded.text}` : it.ask.recorded.text;
  const answers = it.ask?.answers; if (!answers || typeof answers !== "object") return null;
  const lines = [];
  for (const q of qs) {
    const a = answers[q.id];
    const label = typeof a === "string" ? (q.options ?? []).find((o) => o.id === a)?.label : typeof a?.text === "string" ? a.text : null;
    if (a !== undefined && !label) return null;   // an option id Studio can't name is never made into an answer
    if (label) lines.push(`${q.question} → ${label}`);
  }
  return lines.length ? lines.join("; ") : null;
}

// A bare app id or branch has no addressed source. Preserve it as text instead of inventing a path or association.
export const evidenceTargetForResult = (text) => {
  const app = /^App:\s*([a-z0-9][a-z0-9-]{0,63})\s*$/i.exec(text);
  if (app) return { kind: "app", label: text, ref: app[1] };
  // A running preview of the team's work (preview-service.mjs): a result that STARTS "Preview: <project>/<branch>" opens it in Apps; the
  // rest of the result stays its text (agents write the line inline). No registry check: the preview's own page says what's
  // true when it opens (running, stopped, removed or not known here), so the link is never withheld.
  const pv = previewToken(text);
  if (pv) return { kind: "preview", label: `Preview: ${pv.id}`, ref: pv.id, ...(pv.rest.trim() ? { rest: pv.rest.trim() } : {}) };
  if (/^Branch:/i.test(text)) return { kind: "text", label: text, ref: null };
  const e = evidenceTarget(text);
  return e.kind === "path" && !/\.(?:[a-z0-9]{1,12})(?:#.*)?$/i.test(e.ref) && !/^\[/.test(text) ? { kind: "text", label: text, ref: null } : e;
};

// A release's bound lifecycle
// instance, found by asking Core's execution view for this mission's instances (no instance id is stored on the mission), then that
// instance's own steps and frontier. Core's step words are kept as Core says them (active | waiting | closed | failed | pending |
// missing-step). null = Studio couldn't look (an error, an older Core); { none: true } = it looked and found none.
// These are HTTP GETs; like the queue reads, Core may record a seat-activity event while answering.
// Discovery must be complete before it can establish absence or one matching instance.
const incompleteLifecycleRead = (x) => x?.truncated === true || x?.bounded === true || x?.partial === true || x?.hasMore === true || x?.complete === false;
async function lifecycleOf(daemon, { mission, recordedId, recordedName, project }) {
  // Core binds a lifecycle's mission by the mission's recorded NAME and the execution view matches exactly, so ask
  // for every recorded address (id, name, folder) and join the answers before deciding absence or uniqueness. Any failed read: unreadable.
  const ids = [...new Set([recordedId, recordedName, mission].filter(Boolean))], same = (x) => x && x.project === project && ids.includes(x.mission);
  const idOf = (x) => x?.instanceId ?? x?.instance_id ?? x?.id ?? null;
  if (!project) return null;
  const rows = [];
  for (const one of ids) {
    let view; try { view = await daemon(`/api/views/execution?${new URLSearchParams({ mission: one })}`); } catch { return null; }
    if (view?.status !== 200 || !Array.isArray(view.body?.rows) || incompleteLifecycleRead(view.body)) return null;
    rows.push(...view.body.rows);
  }
  if (rows.some((r) => !Array.isArray(r?.lifecycle_instances) || incompleteLifecycleRead(r))) return null;
  const seenIds = new Set();
  const all = rows.flatMap((r) => r.lifecycle_instances).filter((x) => { const k = idOf(x); if (typeof k === "string" && seenIds.has(k)) return false; if (typeof k === "string") seenIds.add(k); return true; });
  if (all.some((x) => !x || typeof idOf(x) !== "string" || incompleteLifecycleRead(x))) return null;
  const mine = all.filter((x) => {
    const who = x.identity ?? x.lifecycleBinding?.identity ?? x.lifecycle_binding?.identity ?? x.scope;
    return same(who) && (!x.scope || same(x.scope));
  });
  // Missing or contradictory scope on a mission candidate is uncertainty, not proof that it has no instance.
  if (all.some((x) => { const who = x.identity ?? x.lifecycleBinding?.identity ?? x.lifecycle_binding?.identity ?? x.scope;
    return ids.includes(who?.mission) && (!who.project || who.project === project) && (!same(who) || (x.scope && !same(x.scope))); })) return null;
  if (!mine.length) return { none: true };
  const live = mine.filter((x) => !["completed", "failed", "aborted"].includes(String(x.status ?? "")));
  const pick = live.length === 1 ? live[0] : !live.length && mine.length === 1 ? mine[0] : null;
  if (!pick) return { conflict: mine.map(idOf) };
  const id = idOf(pick);
  let one; try { one = await daemon(`/api/workflow/${encodeURIComponent(id)}`); } catch { return null; }
  if (one?.status !== 200 || !one.body || incompleteLifecycleRead(one.body)) return null;
  const w = one.body;
  if (w.instanceId !== id || !same(w.scope) || !same(w.lifecycleBinding?.identity)) return null;
  const ob = Array.isArray(w.boundaryObligations) ? w.boundaryObligations : [];
  const fr = Array.isArray(w.frontierPackets) ? w.frontierPackets : [];
  // These are retained graph definitions, never a proposed revision or today's authored inputs.
  const graph = w.lifecycleBinding?.dependencies ?? w.startedSpec?.spec?.steps?.map((x) => ({ stepId: x.id, dependsOn: x.depends_on }))
    ?? w.reconciliation?.composition?.executableSteps?.map((x) => ({ stepId: x.id, dependsOn: x.dependsOn }));
  const graphKnown = Array.isArray(graph) && graph.length > 0 && graph.every((x) => typeof x?.stepId === "string" && Array.isArray(x.dependsOn))
    && new Set(graph.map((x) => x.stepId)).size === graph.length;
  const required = w.lifecycleBinding?.graphSource?.requiredSteps;
  const step = (o, requiredByGraph) => ({ id: o.stepId, state: typeof o.state === "string" ? o.state : null,
    required: requiredByGraph || o.required !== false, receipt: typeof o.receiptState === "string" ? o.receiptState : null });
  const steps = graphKnown ? graph.flatMap((g) => {
    const records = ob.filter((o) => o?.stepId === g.stepId), req = Array.isArray(required) && required.includes(g.stepId);
    return records.length ? records.map((o) => ({ ...step(o, req), ...(records.length > 1 ? { duplicate: true } : {}) }))
      : [{ id: g.stepId, state: "missing-step", required: req, receipt: null }];
  }) : ob.filter((o) => typeof o?.stepId === "string").map((o) => step(o, false));
  // Keep extra obligation records visible rather than silently substituting them for the bound membership.
  if (graphKnown) for (const o of ob) if (typeof o?.stepId === "string" && !graph.some((g) => g.stepId === o.stepId)) steps.push({ ...step(o, false), unbound: true });
  return { id, status: w.status ?? null, profile: w.lifecycleBinding.identity.lifecycleProfile ?? null, graphKnown, steps,
    frontier: fr.filter((f) => typeof f?.stepId === "string").map((f) => ({ step: f.stepId, packet: typeof f.packetId === "string" ? f.packetId : null,
      owner: typeof f.ownerSession === "string" ? f.ownerSession : null, queueState: f.queueState ?? null,
      backstop: f.waiting?.nextBackstop ? { mechanism: f.waiting.nextBackstop.mechanism ?? null, dueAt: f.waiting.nextBackstop.dueAt ?? null,
        owner: typeof f.waiting.nextBackstop.owner === "string" ? f.waiting.nextBackstop.owner : null } : null })),
    sources: (Array.isArray(w.lifecycleBinding.sources) ? w.lifecycleBinding.sources : []).filter((x) => typeof x?.path === "string").map((x) => ({ kind: x.kind ?? null, path: x.path, sha256: typeof x.sha256 === "string" ? x.sha256 : null })) };
}

// A service is read for health, never for completion. "Stuck" is Core's own judgement on
// the list row (its derived pickup): stalled after a claim, or unclaimed past its backstop. A row parked on a named blocker with a wake set is
// waiting, not stuck. Without Core's pickup on the row (an older Core): blocked and unchanged for over a day.
const DAY_MS = 86_400_000;
export function stuckOf(row, now = Date.now()) {
  if (!row || !["pending", "in-progress", "blocked"].includes(row.state)) return null;
  // The person paused it (external:owner-hold): a hold lasts as long as they like, so it's never stuck.
  if (row.state === "blocked" && isOwnerHold(row.blockedOn)) return null;
  const p = row.pickup?.state, ms = (t) => (typeof t === "string" ? Date.parse(t) : NaN);
  if (p === "stalled-after-claim") return { kind: "stalled", since: row.claimedAt ?? null };
  const due = ms(row.waiting?.nextBackstop?.dueAt);
  if (p === "unclaimed" && Number.isFinite(due) && due < now) return { kind: "unclaimed", since: row.tsCreated ?? null };
  if (!p && row.state === "blocked" && !(due >= now) && Number.isFinite(ms(row.tsUpdated)) && now - ms(row.tsUpdated) > DAY_MS) return { kind: "blocked", since: row.tsUpdated };   // a wake ahead is waiting
  return null;
}
/** "Unclaimed past its backstop" needs a waiting row's next backstop, which Core's compact rows leave out. Work takes it from the host's
 *  one shared read of the waiting rows (args.stuckRead: the read behind Live's /api/live/stuck, made every few minutes and shared by every
 *  tab), so Work and Live name the same stuck items and no page pays for a full read of its own. The same contract as Live's
 *  (live-stuck.mjs readStuck): a read that failed, or was cut short at its row limit (more), isn't known, so nothing is called unclaimed
 *  from it and the page says it couldn't check. A judgement holds only for a row still waiting and unmoved since its read began (at): a
 *  row that changed from that second on (claimed and let go again: Core counts a new backstop from its return) isn't judged by it. A
 *  host without the shared read judges each row as it is. -> { of(row), known }
 *  @param {any} args */
export async function sharedStuck(args) {
  if (typeof args?.stuckRead !== "function") return { of: (/** @type {any} */ row) => stuckOf(row), known: true };
  // A Work page waits for the shared read no longer than a page's own read (WORK_STUCK_WAIT_MS). The read itself may take longer on a busy
  // machine and goes on in the background; until it lands this answer is a failed read (the couldn't-check notice, and each row's own
  // stalled claims), and the next page uses the finished read.
  const wait = Number.isFinite(args.stuckWaitMs) ? args.stuckWaitMs : WORK_STUCK_WAIT_MS;
  let timer = /** @type {any} */ (null);
  const r = await Promise.race([Promise.resolve().then(() => args.stuckRead()).catch(() => null),
    new Promise((res) => { timer = setTimeout(() => res(null), wait); timer?.unref?.(); })]).finally(() => clearTimeout(timer));
  const ok = r?.status === 200 && r.body?.stuck && typeof r.body.stuck === "object" && !Array.isArray(r.body.stuck);
  const map = ok && !r.body.more ? r.body.stuck : null;
  // Cut short only in its waiting list: the claimed list was read whole, so a stalled claim is still known (Live keeps the same). Cut short
  // in its claimed list too, or not saying which: neither Work nor Live can say which claims are stalled, so none is named.
  // (A read that failed outright isn't this: Work keeps what its own rows say, as before.)
  const claimsKnown = !ok || !r.body.more || (r.body.cut?.waiting === true && r.body.cut?.claimed === false);
  const ms = (/** @type {unknown} */ x) => (typeof x === "string" ? Date.parse(x) : NaN);
  return { known: !!map, of: (/** @type {any} */ row) => {
    const own = stuckOf(row); if (own?.kind === "stalled" && !claimsKnown) return null;
    if (own || !map || row?.state !== "pending") return own;
    const j = map[row.qitemId]; if (j?.kind !== "unclaimed") return null;
    // Rows are dated to the millisecond and the read's start too; a change in that same second counts as after, so when in doubt it's dropped.
    const at = ms(j.at ?? r.body.at), moved = ms(row.tsUpdated);
    if (!Number.isFinite(at) || (Number.isFinite(moved) && moved >= Math.floor(at / 1000) * 1000)) return null;
    return { kind: "unclaimed", since: j.since ?? row.tsCreated ?? null }; } };
}
/** How long a Work page waits for the shared stuck read: a page's own read limit (the host's 15 s), never the shared read's longer one. */
export const WORK_STUCK_WAIT_MS = 15_000;
/** Said where the shared read couldn't answer: stuck isn't known, never "nothing's stuck" (the services' words). */
export const STUCK_UNKNOWN = "Studio couldn't check whether open items are past their pickup deadline, so some stuck items may not be marked.";
/** A mission whose execution view this machine's Core couldn't give just now (the read failed or was refused). */
export const EXECUTION_UNREAD = "This mission's diagram couldn't be read just now. Reload the page to check again.";
const judgedAsIs = { of: (/** @type {any} */ row) => stuckOf(row), known: true };
/** A service's (or area's) health from its items: open count, the oldest open item's creation, what needs you, what's stuck, and the newest
 *  item (rough edge 2: the newest ROW's time, summary and state, not its newest transition). */
export function healthOf(items) {
  const t = (x) => (typeof x === "string" && Number.isFinite(Date.parse(x)) ? Date.parse(x) : null);
  const open = items.filter((i) => i.open);
  const oldest = open.map((i) => i.createdAt).filter((x) => t(x) !== null).sort((a, b) => t(a) - t(b))[0] ?? null;
  const last = items.filter((i) => t(i.updatedAt) !== null).sort((a, b) => t(b.updatedAt) - t(a.updatedAt))[0] ?? null;
  return { open: open.length, oldest, needsYou: open.filter((i) => i.assignee?.kind === "you" && !i.fyi).length, stuck: open.filter((i) => i.stuck).length,
    stuckFirst: open.find((i) => i.stuck)?.stuck ?? null,
    last: last ? { at: last.updatedAt, title: last.title, state: last.state, stateWords: last.stateWords ?? null, id: last.id } : null };
}
// "How it runs": the documents a service (or area) keeps, linked into Files with when each last changed. Only those present.
const SERVICE_DOCS = ["POLICY.md", "RUNBOOK.md", "REGISTER.md", "NOTES.md", "SPEC.md"], AREA_DOCS = ["RUNBOOK.md", "NOTES.md", "SPEC.md"];
async function docsAt(roots, real, names) {
  if (!real) return [];
  const out = [];
  for (const n of names) {
    const f = await realInside(roots, nodePath.join(real, n)); if (!f) continue;
    try { const st = await fs.stat(f.real); if (st.isFile()) out.push({ name: n, file: { root: f.id, path: f.rel }, updated: new Date(st.mtimeMs).toISOString() }); } catch { /* not listed */ }
  }
  return out;
}

/** A Core read for a paired machine's work: every queue GET asks that machine (?host=), the rest stay this Core's. @param {any} daemon @param {string} machine */
// The queue, and Core's projections of the project (scopes: the slice list, a slice's detail and its PROGRESS; views: the execution view),
// are that machine's: a fleet primary's own Core doesn't hold the project, so asked at home they came back empty and the mission page drew
// without its diagram or the slice table's stage and proof. A read that machine's Core doesn't relay is refused there.
const viaHost = (daemon, machine) => (/** @type {string} */ p, ...rest) => typeof p === "string" && /^\/api\/(queue|scopes|views)(\/|\?|$)/.test(p)
  ? throttle(machine, () => daemon(`${p}${p.includes("?") ? "&" : "?"}host=${encodeURIComponent(machine)}`, ...rest)) : daemon(p, ...rest);
async function planOf(c, daemon, roots, { mission, slice, project, dir = null, canonicalSlice = false, listOnly = false }) {
  const itemReads = new Map();   // one read per cited item (evidence items, agreed citations)
  const found = dir ? { dir } : await findMission(roots, mission, project);
  if (found.ambiguous) return { ok: false, why: `Mission ${mission} is in more than one folder, so its plan can't be shown.` };
  if (!found.dir) return { ok: false, notFound: true, why: "Studio can't read this mission's folder, so its plan can't be shown." };
  const mdir = found.dir;
  // A mission on a paired machine (a fleet primary's folder through home's Core): its work is that machine's queue, so the queue reads
  // below ask that machine through the same read-through. A read Core doesn't relay is refused there and reads as unknown, never as none.
  const onMachine = machinePathOf(mdir.real)?.machine ?? null;
  if (onMachine) daemon = viaHost(daemon, onMachine);
  const my = await readText(roots, nodePath.join(mdir.real, "mission.yaml"));
  // Only an ABSENT manifest falls back to the slice folders; one that exists but can't be read leaves the composition unknown.
  const manifestPresent = my.text === null && await fs.lstat(nodePath.join(mdir.real, "mission.yaml")).then(() => true, () => false);
  if (my.text === null && (my.why !== "missing" || manifestPresent)) return { ok: false, why: `This mission's slice list can't be read (${my.why === "missing" ? "unreadable" : my.why}), so its map can't be shown.` };
  const composition = my.text !== null ? readMissionYaml(my.text) : { slices: null, anomaly: null };
  const shape = my.text !== null ? missionShape(my.text) : null;   // release | space | other, from its own record only
  // A space lists its own folder's files (not its slices/ folder, which the page shows as slices).
  // A mission with no recorded shape gets the same calm page (its slices as the map), so it lists its files too.
  // A release's promised-versus-delivered ledger, from its own pointer only (composition.mission_markdown.delivered).
  const dref = shape?.shape === "release" && my.text !== null ? deliveredRef(my.text) : null;
  let delivered = null;
  if (shape?.shape === "release") {
    if (!dref) delivered = { pointer: null };
    else { const t = await readText(roots, nodePath.join(mdir.real, dref));
      delivered = t.text === null ? { pointer: dref, why: t.why } : { pointer: dref, file: t.file ?? null, ...parseDelivered(t.text) };
      for (const r of delivered.rows ?? []) r.evidence = r.evidence.map((e) => { const x = evidenceTarget(e);
        // A relative link in the ledger is relative to THE LEDGER FILE (as in Files, GitHub, editors).
        const file = x.kind === "path" && t.file ? resolveFileReference(roots, x.ref.replace(/#.*$/, ""), { root: t.file.root, path: t.file.path }) : null;
        return { label: x.label, ...(x.kind === "path" ? { ref: x.ref } : {}), ...(x.kind === "url" ? { url: x.ref } : x.kind === "item" ? { item: x.ref } : file ? { file } : {}) }; }); }
  }
  const spaceFiles = shape?.shape !== "release" ? await folderEntries(mdir).then((f) => (f ? { ...f, entries: f.entries.filter((e) => e.name !== "slices/") } : null)) : null;
  if (composition.anomaly) return { ok: false, anomaly: true, why: `This mission's slice list can't be read (${composition.anomaly}), so its map can't be shown.` };
  const listed = composition.slices;
  const refs = listed ? listed.filter((x) => x.active !== false).map((x) => x.ref) : my.text !== null ? [] : (await subdirs(nodePath.join(mdir.real, "slices"))).sort();
  const mspec = await readText(roots, nodePath.join(mdir.real, "SPEC.md"));
  const ms = mspec.text !== null ? parseSpec(mspec.text, { folder: mission }) : null;
  // A POLICY.md or RUNBOOK.md beside the mission is a service record (two stats; files only, never the daemon).
  const serviceFiles = (await Promise.all(["POLICY.md", "RUNBOOK.md"].map((f) => fs.stat(nodePath.join(mdir.real, f)).then((st) => st.isFile(), () => false)))).some(Boolean);
  const ws = workshapeOf(mspec.text, my.text, { serviceFiles }), isService = ws.workshape === "service";
  const endedRec = missionEnded(mspec.text, my.text);   // History, never live work
  // The recorded id: a versioned manifest's metadata.id, or the explicit top-level id of the supported older layout.
  // Core's `rig scope` scaffold records the id in SPEC.md only (no mission.yaml metadata.id), for both
  // SDLC missions and services. The manifest remains authoritative when it has an id; a different SPEC id refuses below.
  // The SPEC id must be a valid id (as a manifest id must), else there's no recorded id.
  const missionId = metadataId(my.text, "openrig.mission/v0alpha1") ?? composition.olderId ?? (ms?.id && DIR.test(ms.id) ? ms.id : null);
  if (missionId && ms?.id && missionId !== ms.id) return { ok: false, why: "This mission has two different recorded ids, so Studio can't tell which work belongs to it." };
  if (my.text !== null && !listed && !endedRec) return { ok: false, why: "This mission doesn't list its slices, so Studio can't tell whether the work is finished." };
  // Identity first: the mission folder's OWN project record, whether or not the URL names a
  // project. Work is joined only within that project; another project's identically tagged work is never borrowed. Any doubt (no recorded
  // project or mission id, no slice list, work without a project label, a slice without an id) is shown, and the slice reads Not known.
  const parent = nodePath.dirname(mdir.real);
  const projectDir = nodePath.basename(parent) === "missions" ? nodePath.dirname(parent) : parent;
  const projectId = found.projectUnverified ? null : metadataId((await readText(roots, nodePath.join(projectDir, "project.yaml"))).text, "openrig.project/v0alpha1");
  // A library's mission or thread page carries its progress and projects (the project list reads it once for all its missions), and
  // whether its Operator is down (only for this machine's library: a paired machine's Operator isn't in this Core's catalog).
  // The folder records this id now, whatever the shared look at the folders' ids still says: its rows are never read as an alias's.
  if (projectId) c.readIds?.add(projectId);
  const shown = !listOnly && projectId ? await withChatsOffer(daemon, await libraryOf(roots, projectDir)) : null;
  const library = onMachine ? shown : await withOperatorDown(daemon, shown, projectId);
  const aliases = [...new Set([nodePath.basename(mdir.real), ...(missionId ? [missionId] : [])])];
  const queries = aliases.map((m) => queryFor({ mission: m }, c));
  const collections = await Promise.all(queries.map((q) => (onMachine ? listKept(daemon, q, onMachine) : list(daemon, q))));
  // A read that went out and didn't come back is asked once more (the first, cold read of a mission's work, one ~1.9 MB list
  // through home Core's read-through, sometimes ran out of time while a later one read; by now the page's file reads are done).
  // Only on the mission's own page: the overview already says a mission's work couldn't be read and asks again on its next load, and with the
  // machine down a retry there would wait out Core's timeout twice per mission.
  if (!listOnly) for (const [i, q] of queries.entries()) if (collections[i] === null && q && typeof q !== "string") collections[i] = await list(daemon, q);
  // A read that went out and didn't come back (not a query Work itself refuses, e.g. a folder name it can't use as a tag).
  const readFailed = collections.some((xs, i) => xs === null && queries[i] && typeof queries[i] !== "string");
  // Core's compact rows elide `waiting` (fieldsElided), and a service needs an open row's next backstop to
  // tell "unclaimed past its backstop" (stuckOf). Only OPEN rows can be stuck, so a service adds one full read of its open rows (activeOnly)
  // for their `waiting`; the compact read still carries everything else (a service's done history can be long; its bodies aren't needed).
  // If that read fails, nothing is called stuck for want of a backstop (never a guess).
  let waitingOf = null;
  if (isService) {
    const opens = await Promise.all(aliases.map((m) => { const q = queryFor({ mission: m }, c); if (!q || typeof q === "string") return null; q.delete("compact"); q.set("activeOnly", "1"); return list(daemon, q); }));
    if (opens.every(Array.isArray)) { waitingOf = new Map(); for (const r of opens.flat()) if (typeof r?.qitemId === "string") waitingOf.set(r.qitemId, r.waiting ?? null); }
  }
  const workReadComplete = collections.every((xs) => xs !== null && xs.length < PAGE);
  // Merge only explicit aliases. Preserve malformed rows for the completeness check instead of deduplicating them away.
  const seen = new Map(); let aliasConflict = false, unlabelled = 0;
  const rows = collections.some((xs) => xs === null) ? null : collections.flat().filter((r) => {
    if (typeof r?.qitemId !== "string") return true;
    const version = JSON.stringify([r.state, r.summary, r.destinationSession, Array.isArray(r.tags) ? [...r.tags].sort() : r.tags, r.tsUpdated, r.humanIntent]);
    if (seen.has(r.qitemId)) { if (seen.get(r.qitemId) !== version) aliasConflict = true; return false; }
    seen.set(r.qitemId, version);
    const projects = tagValues(r.tags, "project");
    if (projectId && projects.length && !projects.includes(projectId)) return false;   // another project's work: never borrowed
    if (!projects.length) unlabelled++;
    return true;
  });
  // Without a recorded mission id, the project's other work is listed as possibly related, never counted.
  let mayBeRelated = [], relatedWhy = null;
  if (!missionId && projectId) {
    const projectRows = await list(daemon, queryFor({ project: projectId }, c));
    if (projectRows === null || projectRows.length >= PAGE) relatedWhy = projectRows === null ? "The work couldn't be read."
      : `The work list reached its ${PAGE.toLocaleString("en-US")}-item limit, so Studio can't tell whether the work is finished.`;
    mayBeRelated = (projectRows ?? []).filter((r) => typeof r?.qitemId === "string" && !seen.has(r.qitemId) && tagValues(r.tags, "mission").some((m) => !aliases.includes(m)))
      .map((r) => { const i = c.item(r); return i ? { id: i.id, title: i.title, stateWords: i.stateWords ?? i.state, missions: tagValues(r.tags, "mission") } : null; }).filter(Boolean);
  }
  // The words below are fixed.
  const identityWhy = !projectId ? "Studio can't confirm which project these missions belong to, so it can't tell whether the work is finished."
    : !missionId ? `This mission has no recorded id, so Studio can't tell which of the project's work belongs to it.${mayBeRelated.length ? " Work that may be related is listed below; it isn't counted toward finished." : ""}`
    : !listed ? "This mission doesn't list its slices, so Studio can't tell whether the work is finished."
    : null;
  // A row without a project tag casts doubt on the mission's own item list, never on a slice it isn't
  // tagged with. For a slice it IS tagged with, the contract makes it a stated gap, not Not known (below).
  const UNLABELLED = "Some of this mission's work isn't labelled with its project, so Studio can't tell whether the work is finished.";
  // A SERVICE is read for health, not completion, so a row with no project tag doesn't blank it
  // (below: it isn't counted, and the service says how many there are). SDLC missions keep the stricter rule.
  const missionWhy = identityWhy ?? (unlabelled && !isService ? UNLABELLED : null);
  // Every slice binding is kept (an item may name several), and a row Studio can't read, or a state it doesn't know, leaves
  // the collection incomplete: completion is then Not known, never established by its absence.
  let unreadableRows = 0;
  // A service reads its open rows in full (waitingOf); every other mission takes the shared read (sharedStuck), once per request.
  const judge = isService || typeof c.judge !== "function" ? judgedAsIs : await c.judge();
  let items = rows ? rows.map((r) => {
    const i = c.item(r);
    if (!i) { if (!systemRow(r)) unreadableRows++; return null; }
    i.gates = tagValues(r.tags, "gate"); i.slices = tagValues(r.tags, "slice"); i.missions = tagValues(r.tags, "mission");
    const st = waitingOf?.has(r.qitemId) ? stuckOf({ ...r, waiting: waitingOf.get(r.qitemId) }) : judge.of(r); if (st) i.stuck = st;
    // A row with no project tag is marked, so a lead can see which rows need one.
    if (!tagValues(r.tags, "project").length) i.noProject = true;
    if (!Object.hasOwn(STATE_WORDS, i.state)) i.unknownState = true;
    return i;
  }).filter(Boolean) : null;
  // A service's rows are matched WITHIN its own project. A row tagged with another project is never borrowed (above); a row
  // with no project tag can't be attributed (its mission tag may be another project's service id or folder name, as OPR.99.0.N was), so it is
  // never counted toward the service or its areas. The service and each area say how many there are instead ("3 items without a project").
  const unattributed = isService && items ? items.filter((i) => i.noProject) : [];
  if (isService && items) items = items.filter((i) => !i.noProject);
  const itemsKnown = workReadComplete && !unreadableRows && !aliasConflict && !relatedWhy && !identityWhy;
  const itemsWhy = relatedWhy
    ?? (aliasConflict ? "A work item changed while Studio was reading it, so Studio can't tell yet whether the work is finished. Reload the page to check again."
    : collections.some((xs) => xs?.length >= PAGE) ? `The work list reached its ${PAGE.toLocaleString("en-US")}-item limit, so Studio can't tell whether the work is finished.`
    : unreadableRows ? `${unreadableRows === 1 ? "One work item" : `${unreadableRows} work items`} couldn't be read, so Studio can't tell whether the work is finished.`
    // The list itself didn't come back: said, never a page of slices that look untouched (every slice read "Planned", no owner).
    : identityWhy
    ?? (readFailed ? "This mission's work couldn't be read just now, so who's on each slice and what's open aren't shown. Reload to try again." : null));
  const missionItemsKnown = itemsKnown && !missionWhy, missionItemsWhy = itemsWhy ?? missionWhy;   // the mission's own item list
  const all = await Promise.all(refs.map(async (r) => {
    const s = await readSlice(roots, mdir, r), alias = listed?.find((x) => x.ref === r)?.alias;
    return { ...s, ...(alias ? { aliases: [alias] } : {}) };
  }));
  const addresses = (s) => [...new Set([s.key, ...(s.id ? [s.id] : []), ...(s.aliases ?? [])])];
  const addressCount = new Map(); for (const s of all) for (const a of addresses(s)) addressCount.set(a, (addressCount.get(a) ?? 0) + 1);
  // A slice is named by its folder or its stable SPEC id, the same identity everywhere (route, table, derivation).
  // Two listed slices recording one id leave that identity unknown for both; nothing picks one of them.
  const idCount = new Map(); for (const s of all) if (s.id) idCount.set(s.id, (idCount.get(s.id) ?? 0) + 1);
  const sharedId = (s) => !!s.id && idCount.get(s.id) > 1;
  const matches = slice ? all.filter((s) => canonicalSlice ? s.key === slice : addresses(s).includes(slice)) : [];
  if (matches.length > 1) return { ok: false, anomaly: true,
    why: idCount.get(slice) > 1 ? `Two slices in this mission record the id ${slice}, so Studio can't tell which one this is.` : `Two slices in this mission use the address ${slice}, so Studio can't tell which one you meant.`,
    candidates: matches.map((s) => ({ mission, slice: s.key, project: projectId ?? project, path: s.key, folder: true })) };
  const picked = slice ? matches[0] ?? null : null;
  if (slice && !picked) return { ok: false, notFound: true, why: "This slice isn't listed in its mission." };
  const byAny = new Map(); for (const s of all) for (const a of addresses(s)) if (addressCount.get(a) === 1) byAny.set(a, s.key);
  // The anomaly rule: any doubt in a slice's records or identity → Not known, and its work is listed as POSSIBLE
  // ('May be related'), never assigned to it.
  const possible = [];
  const asPossible = (xs) => { for (const i of xs) if (!possible.some((p) => p.id === i.id)) possible.push({ id: i.id, title: i.title, stateWords: i.stateWords ?? i.state, missions: i.missions ?? [], ...(i.noProject ? { noProject: true } : {}) }); };
  // A release's build totals count each ITEM once, even when it's bound to several slices (each slice keeps its own).
  const releaseItems = new Map(), areaItems = new Map();
  const out = await Promise.all(all.map(async (s) => {
    const ids = s.spec?.recordedIds?.length ? s.spec.recordedIds : s.id ? [s.id] : [];
    const bound = items ? items.filter((i) => i.slices.includes(s.key) || (s.aliases ?? []).some((x) => i.slices.includes(x)) || ids.some((x) => i.slices.includes(x))) : [];
    const sharedAlias = addresses(s).find((a) => addressCount.get(a) > 1);
    const anomalyWhy = s.spec?.anomalies?.length ? s.spec.anomalies.map((a) => a.why).join(" ")
      : sharedId(s) ? `Two slices in this mission record the id ${s.id}, so Studio can't tell which work belongs to each.`
      : sharedAlias ? `Two slices in this mission use the address ${sharedAlias}, so Studio can't tell which one you meant.` : null;
    // A row without its project tag still never binds (it may be another project's),
    // but it no longer makes the slice Not known: the labelled rows are the slice's work, the unlabelled ones are listed as possibly related
    // and counted for the gap line ("<n> work items here aren't labelled with this project, …").
    const unlabelledHere = bound.filter((i) => i.noProject), labelled = bound.filter((i) => !i.noProject);
    const sliceWhy = anomalyWhy;
    const resultLinks = (s.proof?.result ?? []).map(evidenceTargetForResult);
    await resolveEvidence(roots, s.folder, [{ evidence: resultLinks }]);
    let d = null;
    const joined = s.spec ? requirementRows(s.spec, s.proof) : null;
    const doubt = !!(identityWhy || sliceWhy || (s.spec && !s.id) || joined?.rows.some((r) => r.anomaly));
    const its = doubt ? [] : labelled;
    const unknownState = its.filter((i) => i.unknownState).length;
    if (picked ? s.key === picked.key : true) { if (doubt) asPossible(bound); else asPossible(unlabelledHere); }
    if (s.spec) {
      await resolveEvidence(roots, s.folder, joined.rows, { daemon, cache: itemReads }); markMissingEvidence(joined.rows);
      if (picked && s.key === picked.key) await agreedCheck(c, daemon, joined.rows, itemReads);   // only the slice page shows a change's agreement
      const planBasis = s.spec.planBasis ? { ...s.spec.planBasis, ...(await basisCheck(c, daemon, roots, s.folder, s.spec.planBasis, { mission, missions: aliases, project: projectId ?? project, slice: s.key, id: s.id, requirements: s.spec.requirements })) } : null;
      d = { ...derive(s.spec, s.proof, its, { proofUnreadable: s.proofWhy && s.proofWhy !== "missing" ? s.proofWhy : null,
        itemsKnown: itemsKnown && !unknownState, itemsWhy: unknownState ? `${unknownState === 1 ? "A work item's state isn't" : `${unknownState} work items' states aren't`} known, so Studio can't tell whether the work is finished.` : itemsWhy,
        orderConflict: s.depsConflict ? "Dependency order conflicts between slice.yaml and SPEC." : null, planBasis, labelGap: unlabelledHere.length,
        identityWhy: identityWhy ?? sliceWhy ?? (s.id ? null : "This slice has no recorded id, so Studio can't tell which work belongs to it.") }, joined), planBasis };
    }
    if (!s.spec?.proposed) for (const i of its) releaseItems.set(i.id, !!i.open);
    if (isService) areaItems.set(s.key, { its: bound, known: itemsKnown && !doubt && !unknownState });
    return { key: s.key, id: s.id, ...(s.aliases?.length ? { aliases: s.aliases } : {}), ...(s.spec?.tour ? { tour: true } : {}), title: s.spec?.title ?? s.key, intent: s.spec?.intent ?? null, specWhy: s.specWhy, proofWhy: s.proofWhy,
      deps: s.deps === null ? null : s.deps.map((x) => ({ ref: x, key: byAny.get(x) ?? null, ...(addressCount.get(x) > 1 ? { ambiguous: true } : {}) })), folder: s.folder, specFile: s.specFile, proofFile: s.proofFile,
      progressFile: s.progressFile, requirementsRaw: s.spec?.requirementsRaw ?? null, reqSection: s.spec?.reqSection ?? false, outOfScope: s.spec?.outOfScope ?? null,
      // A readable SPEC with no supported numbered promises is Notes, a calm
      // view of its purpose, files, result and work, never a failed proof. Malformed numbered records stay in the promise view; a recorded
      // Deferred takes precedence. Unnumbered requirements are kept "as written (not tracked)".
      // Proposed work is shown as a proposal (dashed), never counted; its actual open items stay visible and counted.
      ...(s.spec?.proposed ? { proposed: { by: s.spec.proposedBy, open: its.filter((i) => i.open).length } } : {}),
      ...(s.spec && !s.spec.requirements.length && !s.spec.anomalies?.length && !s.spec.deferred && !s.spec.proposed ? { notes: { result: s.resultFile ? { file: s.resultFile } : s.proof?.result?.length && s.proofFile ? { file: s.proofFile, anchor: "result" } : null,
        files: s.notesFolder?.entries ?? null, filesBounded: !!s.notesFolder?.bounded, updated: s.notesFolder?.updated ?? null, asWritten: s.spec.requirementsRaw ?? null } } : {}),
      problems: s.spec?.problems ?? [], anomalies: s.spec?.anomalies ?? [], depsSource: s.depsSource, depsConflict: s.depsConflict, result: s.proof?.result ?? null, resultLinks, ...(d ?? {}),
      reviewLinked: its.some((i) => i.gates.some((g) => ["qa", "review", "spec-review"].includes(g))),
      // In QA, by its records only: open work waiting at a "qa" gate (the mission page's step board).
      qaLinked: its.some((i) => i.open && i.gates.includes("qa")),
      itemsKnown: itemsKnown && !unknownState, itemsWhy, itemCount: its.length, blockedCount: its.filter((i) => i.state === "blocked").length, ...(picked && s.key === picked.key ? { items: its.map(({ body, ...i }) => i) } : {}),
      // The map shows no item count for it.
      anomalous: !!(anomalyWhy || joined?.rows.some((r) => r.anomaly)), ...(unlabelledHere.length && !doubt ? { unlabelled: unlabelledHere.length } : {}),
      ...(doubt ? { possibleOnly: true, itemsKnown: false, itemsWhy: "Work that may be related is listed below; it isn't counted toward finished." } : {}) };
  }));
  const cols = layout(out.map((s) => ({ key: s.key, deps: (s.deps ?? []).map((x) => x.key).filter(Boolean) })));
  // A release in progress reads its bound lifecycle (only on its own page: never for the project list or a slice page).
  let lifecycle;
  if (shape?.shape === "release" && shape.statusWords !== "Shipped" && !shape.proposed && !dir && !slice) {   // a proposal has no running steps
    lifecycle = await lifecycleOf(daemon, { mission, recordedId: missionId, recordedName: shape.name, project: projectId ?? project }).catch(() => null);
    // Core binds a compiled snapshot by path + sha256, not the YAML bytes, so 'Open the steps file' says when today's file is
    // not the one the steps were set up from (matches: true | false | null when it can't be compared).
    if (lifecycle?.sources) for (const x of lifecycle.sources) { const f = await realInside(roots, x.path); x.file = f ? { root: f.id, path: f.rel } : null;
      x.matches = f && x.sha256 ? await fs.readFile(f.real).then((b) => createHash("sha256").update(b).digest("hex") === x.sha256, () => null) : null; }
    lifecycle = lifecycle === null ? { unreadable: true } : lifecycle;
    if (lifecycle.steps) {
      const build = { known: missionItemsKnown !== false && out.filter((x) => !x.proposed).every((x) => x.itemsKnown !== false), total: releaseItems.size,
        open: [...releaseItems.values()].filter(Boolean).length };
      lifecycle.view = releasePhases(lifecycle, null, build);   // no phase catalog ships: the steps as Core lists them
      // Who holds each current step, in the same words as the items (a person is 'you'; an agent by its name). Publish reads 'you decide'
      // ONLY when its current step is actually with the person (never from the phase's name or a preferred role).
      for (const f of [...(lifecycle.view.now ?? []), ...(lifecycle.frontier ?? [])]) f.who = f.owner ? classify(f.owner, c.who) : null;
      // 'you decide' needs an ACTUAL current publication decision for this person, not merely an item with them. Read the
      // current Publish packet's own row (bounded: only Publish steps that are with the person) for Core's recorded humanIntent.
      for (const f of lifecycle.view.now ?? []) {
        if (f.phase !== "publish" || f.who?.kind !== "you" || !f.packet) continue;
        const one = await daemon(`/api/queue/${encodeURIComponent(f.packet)}`).catch(() => null);
        const row = one?.body?.item ?? one?.body;
        f.decision = one?.status === 200 && (row?.qitemId ?? row?.id) === f.packet && row?.destinationSession === f.owner
          && classify(row.destinationSession, c.who)?.kind === "you" && ["pending", "in-progress", "blocked"].includes(row?.state)
          && (!f.queueState || row.state === f.queueState) && row.humanIntent === "decision";
      }
    }
  }
  // A selected slice that depends on a proposed one says so ('Waits on a proposed slice'); nothing is hidden or corrected.
  const proposedKeys = new Set(out.filter((x) => x.proposed).map((x) => x.key));
  for (const x of out) if (!x.proposed && (x.deps ?? []).some((d) => proposedKeys.has(d.key))) x.waitsOnProposed = true;
  for (const s of out) s.column = cols[s.key] ?? 0;
  // A service's health (its own items, each area's, and the items filed on the service but in no area), its documents,
  // and each area's owner (its SPEC's, else the service's). Known only when the work read was complete and certain.
  let service = null;
  if (isService) {
    const svcFields = ms?.service ?? { owner: null, standby: null, reliedOnBy: null, roster: null, status: null };
    // Without the open rows' backstops, "unclaimed past its backstop" can't be told: stuck isn't known (never 0).
    const stuckKnown = waitingOf !== null;
    const addrs = new Set(all.flatMap(addresses));
    const loose = (items ?? []).filter((i) => !i.slices.some((x) => addrs.has(x)));
    const svcItems = items ?? [];
    for (const x of out) {
      const a = areaItems.get(x.key), src = all.find((y) => y.key === x.key);
      const own = src?.spec?.service?.owner ?? null;
      const ids = src?.spec?.recordedIds?.length ? src.spec.recordedIds : src?.id ? [src.id] : [];
      const noProject = src ? unattributed.filter((i) => [src.key, ...(src.aliases ?? []), ...ids].some((k) => i.slices.includes(k))).length : 0;
      x.area = { owner: own ?? svcFields.owner, ownerFromService: !own, ...(a ? { known: a.known, ...healthOf(a.its), ...(stuckKnown ? {} : { stuckKnown: false }) } : { known: false }), noProject,
        docs: dir ? [] : await docsAt(roots, src?.real ?? null, AREA_DOCS) };
      if (picked && x.key === picked.key && a) x.area.items = a.its.map(({ body, ...i }) => i);
    }
    const sorted = [...svcItems].filter((i) => typeof i.updatedAt === "string").sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    const areaOf = (i) => { const k = i.slices.map((x) => byAny.get(x)).find(Boolean); return k ? out.find((o) => o.key === k)?.title ?? k : null; };
    service = { ...svcFields, known: missionItemsKnown, ...healthOf(svcItems), ...(stuckKnown ? {} : { stuckKnown: false }), noProject: unattributed.length,
      // 'Not in an area: 1 open' sat beside an item Lately showed DONE, so which one was open couldn't be told. The row
      // names its open items (the first three), so the person sees what they are.
      loose: { ...healthOf(loose), count: loose.length, openItems: loose.filter((i) => i.open).slice(0, 3).map((i) => ({ id: i.id, title: i.title ?? null })) },
      lately: sorted.slice(0, 5).map((i) => ({ id: i.id, title: i.title, state: i.state, stateWords: i.stateWords ?? null, at: i.updatedAt, area: areaOf(i), who: i.assignee ?? null })),
      attentionMore: Math.max(0, svcItems.filter((i) => i.open && ((i.assignee?.kind === "you" && !i.fyi) || i.stuck)).length - 20),
      attention: svcItems.filter((i) => i.open && ((i.assignee?.kind === "you" && !i.fyi) || i.stuck)).slice(0, 20)
        .map((i) => ({ id: i.id, title: i.title, kind: i.stuck ? "stuck" : "you", stuck: i.stuck ?? null, from: i.from ?? null, createdAt: i.createdAt, area: areaOf(i) })),
      docs: dir ? [] : await docsAt(roots, mdir.real, SERVICE_DOCS),   // The project list (dir) never shows them
      // Its schedule, on its own page: each standing duty's clock from the reminder whose id SPEC.md names, and what its agents finished
      // in the last day. A paired machine's Core holds its own jobs (this read doesn't relay watchdog reads), so its page names that machine.
      // Handled is counted only from a complete work read; an incomplete one is said as unknown, never "0 handled".
      ...(dir ? {} : { ...(missionItemsKnown ? { handled: handledOf(svcItems) } : { handledUnknown: true }),
        ...(onMachine ? { scheduleOn: machineNames.get(onMachine) ?? onMachine }
          : await dutiesOf(mspec.text, daemon).then((d) => (d.unread ? { scheduleUnread: true } : { duties: d.list, ...(d.more ? { dutiesMore: d.more } : {}) }))) }) };
  }
  // Each slice as OpenRig projects it (Core's scopes view: stage, status, proof-contract pairing), and who's on it from the queue (owner,
  // next step and who it waits on, last movement, "No one on this"). Work's mission table, overview and sidebar read these.
  // A paired machine's Core that doesn't relay the slice list answers a mission's ask with nothing: that mission isn't asked again for
  // SCOPES_UNRELAYED_MS (one relayed call per mission on every overview, 16 on one fleet), and its slices are read on their own below. Kept
  // per mission, so one mission's passing failure never sends the machine's other missions the long way.
  const unrelayedKey = `${onMachine}\0${mdir.real}`;
  const unrelayed = onMachine ? (scopesUnrelayed.get(unrelayedKey) ?? 0) > Date.now() : false;
  let scopes = isService || unrelayed ? null : await missionScopes(daemon, { project: projectId ?? project, mission: nodePath.basename(mdir.real) });
  if (onMachine && !isService && !unrelayed && !scopes) { if (scopesUnrelayed.size > 2000) scopesUnrelayed.clear(); scopesUnrelayed.set(unrelayedKey, Date.now() + SCOPES_UNRELAYED_MS); }
  // On a paired machine whose Core doesn't relay the slice list (only a slice's own detail), each slice is read on its own: the same
  // stage, status and proof pairing, from the same projection.
  if (!scopes && !isService && onMachine && out.length) {
    const each = await Promise.all(out.map(async (x) => { const folder = nodePath.join(mdir.real, "slices", x.key);
      return [x.key, await sliceScopeKept(daemon, { project: projectId ?? project, mission: nodePath.basename(mdir.real), slice: x.key }, { folder, sig: await listingSig(folder) }).catch(() => null)]; }));
    const got = each.filter(([, d]) => d);
    if (got.length) scopes = new Map(got.map(([k, d]) => [k, { stage: d.stage, status: d.status, paired: d.paired, dropped: d.dropped, total: d.total, readiness: null }]));
  }
  for (const x of out) {
    const sc = scopes?.get(x.key) ?? null;
    if (sc) x.scope = sc;
    const keys = new Set([x.key, x.id, ...(x.aliases ?? [])].filter(Boolean));
    // Who's on it comes only from work that was read: with the mission's work unread (a list that didn't come back), a slice has no run,
    // so nothing says "No one on this" or names an owner from an empty list (a cold load painted
    // every slice Paused while its work was unread). The page says the work couldn't be read instead (itemsWhy).
    x.run = items === null ? null : runOf(items.filter((i) => (i.slices ?? []).some((k) => keys.has(k))),
      // Never proven while a changed promise's proof may not apply (Studio's own reading), whatever Core pairs.
      { proven: !proofChanged(x) && (sc ? sc.total > 0 && sc.paired === sc.total : x.total > 0 && x.proven === x.total), started: sc ? (sc.dropped ?? sc.paired) > 0 : (x.proven ?? 0) > 0, anySeat: !!onMachine });
    if (items === null) x.runUnknown = true;
  }
  // How the work runs: Core's execution view for this mission (the TUI's projection), on the mission's own page only.
  const exec = isService || listOnly || slice ? null : await readExecutionResult(daemon, { project: projectId ?? project, mission: nodePath.basename(mdir.real) });
  const execution = exec?.view ?? null;
  // The diagram from a paired machine whose Core doesn't relay the execution view, or one this machine's Core couldn't give: said, never an
  // empty space where it would be, and never read as a mission not started (missionUnstarted). Core answering with nothing recorded is
  // neither: no notice.
  const executionWhy = execution || isService || listOnly || slice ? null
    : onMachine ? `This mission's diagram is on ${machineNames.get(onMachine) ?? onMachine} and can't be shown here yet.`
    : exec?.failed ? EXECUTION_UNREAD : null;
  const wsOut = { ...(execution ? { execution } : {}), ...(executionWhy ? { executionWhy } : {}), ...(ms?.tour ? { tour: true } : {}), workshape: ws.workshape, ...(ws.source ? { workshapeSource: ws.source } : {}), ...(ws.conflict ? { workshapeConflict: true } : {}), ...(service ? { service } : {}) };
  if (slice) {
    const s = out.find((x) => x.key === picked.key);
    for (const d of s.deps ?? []) d.title = out.find((x) => x.key === d.key)?.title ?? null;
    // The slice page: INTENT -> PLAN -> DELIVERED and PROGRESS's current state, from Core's projection.
    if (!isService) { const folder = nodePath.join(mdir.real, "slices", s.key);
      const detail = await sliceScopeKept(daemon, { project: projectId ?? project, mission: nodePath.basename(mdir.real), slice: s.key }, { folder, sig: await listingSig(folder) });
      if (detail) s.scope = { ...(s.scope ?? {}), detail }; }
    return { ok: true, ...(judge.known ? {} : { stuckWhy: STUCK_UNKNOWN }), mission: { id: mission, recordedId: missionId, project: projectId ?? (project || null), ...(mspec.text === null && mspec.why !== "missing" ? { specWhy: mspec.why } : {}), identityWhy, title: ms?.title ?? mission, intent: ms?.intent ?? null, shape, ...wsOut, ...(endedRec ? { ended: endedRec } : {}), ...(library ? { library, folderKey: nodePath.basename(mdir.real) } : {}) }, slice: s, itemsKnown, itemsWhy, mayBeRelated: [...mayBeRelated, ...possible] };
  }
  // With the mission's identity in doubt, its items are possible, not the mission's.
  if (missionWhy) asPossible(items ?? []);
  const missionOpen = isService ? (items ?? []).filter((i) => i.open).length   // a service counts only its own project's rows
    : (rows ?? []).map((r) => c.item(r)).filter((i) => i?.open).length;   // A proposed release's real open work
  const ended = endedRec ? { ...endedRec, open: missionOpen } : null;
  return { ok: true, ...(judge.known ? {} : { stuckWhy: STUCK_UNKNOWN }), mission: { id: mission, recordedId: missionId, project: projectId ?? (project || null), ...(mspec.text === null && mspec.why !== "missing" ? { specWhy: mspec.why } : {}), identityWhy: missionWhy, title: ms?.title ?? mission, intent: ms?.intent ?? null, shape, ...wsOut, ...(delivered ? { delivered } : {}), ...(lifecycle ? { lifecycle } : {}), folder: { root: mdir.id, path: mdir.rel }, open: missionOpen, ...(spaceFiles ? { files: spaceFiles.entries, filesBounded: spaceFiles.bounded } : {}), listed: !!listed, ...(ended ? { ended } : {}), ...(library ? { library, folderKey: nodePath.basename(mdir.real) } : {}) }, slices: out,
    itemsKnown: missionItemsKnown, itemsWhy: missionItemsWhy, mayBeRelated: [...mayBeRelated, ...possible],
    items: missionWhy ? [] : (items ?? []).map(({ body, ...i }) => i),
    // Drift, shown, never hidden: this mission's work in none of its slices, and its health (open, needs you, stuck, last movement).
    ...(isService || missionWhy ? {} : { notInSlice: notInSlice((items ?? []).filter((i) => i.open), out).map(({ body, ...i }) => i), health: healthOf(items ?? []) }) };
}

// The sidebar's read of a project's missions, served at once from its last good answer and refreshed behind (the roster's way). Each
// mission is one or two Core list reads by tag, and Core scans the whole queue for each (about 40-120 ms alone; 93 reads for a project
// of 50 missions, about 6 s of Core's time, and each one crosses to the machine on a fleet), so every reload of Work waited on all of
// them. A first read still waits; an answer younger than MISSIONS_FRESH_MS (one page's burst of reads) is current; one up to
// MISSIONS_KEEP_MS old answers at once WITH its servedAt while one refresh runs, and the page asks again with join=1, which waits for
// that same refresh (never a second) and redraws.
export const MISSIONS_FRESH_MS = 5_000, MISSIONS_KEEP_MS = 10 * 60_000, MISSIONS_KEPT_MAX = 200;
/** How long a bounded missions read (Work's pages) holds its request before answering "still reading": well under the 100 s a web front
 *  in front of a Studio allows one request. */
export let MISSIONS_WAIT_MS = 45_000;
/** Tests: a shorter wait. @param {number} ms */
export const setMissionsWait = (ms) => { MISSIONS_WAIT_MS = ms; };
const STILL_READING = Symbol("still reading");
const missionsServed = new Map();   // key -> { at, good, flight }
/** @param {string} key @param {() => Promise<any>} read @param {number} now @param {{ join?: boolean, readNow?: boolean }} [o] */
export async function servedMissions(key, read, now = Date.now(), { join = false, readNow = false } = {}) {
  let s = missionsServed.get(key);
  if (!s) { if (missionsServed.size >= MISSIONS_KEPT_MAX) missionsServed.delete(missionsServed.keys().next().value); s = { at: 0, good: null, flight: null }; missionsServed.set(key, s); }
  const st = s;
  // An answer is as old as the read it came from: stamped with when that read started (now), not when it finished.
  const refresh = () => (st.flight ??= read().then((v) => { if (v?.ok) { st.good = v; st.at = now; } return v; }).finally(() => { st.flight = null; }));
  const age = now - st.at;
  // readNow (a page's own read): the read already on its way, else a read now; never an answer that has already come back.
  if (readNow) return refresh();
  if (st.good && age < MISSIONS_FRESH_MS) return st.good;
  // The page's second ask (join): the refresh its served answer started (refresh joins a read in flight), or a read now; never served again.
  if (join) return refresh();
  if (st.good && age < MISSIONS_KEEP_MS) { refresh().catch(() => {}); return { ...st.good, servedAt: new Date(st.at).toISOString() }; }
  return refresh();
}
/** Tests: forget the served missions. */
export const _forgetMissions = () => missionsServed.clear();
/** The file whose "roots" lists this Studio's Files folders, as a person would find it: the Studio's studio.json, the home folder
 *  written "~". A Studio's roots are its --config file's, and OpenRig starts a Studio with the config it composes from that Studio's
 *  studio.json (<studioDir>/.runtime/core/studio-ui.json), so studio.json is named only then. Null otherwise: a Studio started by hand
 *  reads the roots of its own config file, even when that config names a Studio folder holding a studio.json. @param {any} cfg */
async function studioConfigFile(cfg) {
  const dir = typeof cfg?.studioDir === "string" && nodePath.isAbsolute(cfg.studioDir) ? cfg.studioDir : null;
  if (!dir || typeof cfg?.configFile !== "string" || nodePath.resolve(cfg.configFile) !== nodePath.join(dir, ".runtime", "core", "studio-ui.json")) return null;
  const file = nodePath.join(dir, "studio.json");
  if (!(await fs.stat(file).then((st) => st.isFile(), () => false))) return null;
  const home = os.homedir();
  return home && file.startsWith(home + nodePath.sep) ? `~${file.slice(home.length)}` : file;
}
/** The ids the project folders under these roots record as their own. */
async function folderIds(roots) {
  const ids = new Set();
  for (const base of Object.values(roots ?? {})) for (const d of await projectFolders(base))
    ids.add(metadataId((await readText(roots, nodePath.join(d, "project.yaml"))).text, "openrig.project/v0alpha1"));
  return ids;
}
// Every queue view needs those ids, so they share one look: answered at once while one refresh runs, and only a first look (or one
// unused for MISSIONS_KEEP_MS) is waited for. The views that show only queue rows wait FOLDER_IDS_WAIT_MS for it at most.
export let FOLDER_IDS_WAIT_MS = 2_000;
/** Tests: a shorter wait. @param {number} ms */
export const setFolderIdsWait = (ms) => { FOLDER_IDS_WAIT_MS = ms; };
const within = (/** @type {Set<any> | Promise<Set<any>>} */ look, /** @type {number} */ ms) => {
  let timer;
  return Promise.race([look, new Promise((r) => { timer = setTimeout(r, ms, null); })]).finally(() => clearTimeout(timer));
};
const folderIdsKept = new Map();   // roots -> { at, ids, flight }
function sharedFolderIds(roots) {
  const key = JSON.stringify(roots ?? {});
  let st = folderIdsKept.get(key);
  if (!st) { if (folderIdsKept.size >= MISSIONS_KEPT_MAX) folderIdsKept.clear(); folderIdsKept.set(key, (st = { at: 0 })); }
  const age = Date.now() - st.at;
  if (st.ids && age < MISSIONS_FRESH_MS) return st.ids;
  st.flight ??= folderIds(roots).then((ids) => { st.at = Date.now(); return (st.ids = ids); }).finally(() => { st.flight = null; });
  if (!st.ids || age >= MISSIONS_KEEP_MS) return st.flight;
  st.flight.catch(() => {});
  return st.ids;
}
/** A project's missions from its OWN folder, so a planned mission with no work
 *  items is reachable. The project is found only by its recorded project.yaml metadata.id; each mission is read as its map would be. */
async function projectMissions(c, daemon, roots, project, { own = false, config = /** @type {string | null} */ (null) } = {}) {
  const dirs = [];
  for (const base of Object.values(roots ?? {})) for (const d of await projectFolders(base)) {
    const t = await readText(roots, nodePath.join(d, "project.yaml")), recorded = metadataId(t.text, "openrig.project/v0alpha1");
    if (recorded === project) { const inside = await realInside(roots, d); if (inside && !dirs.some((x) => x.real === inside.real)) dirs.push({ ...inside, title: projectTitle(t.text) }); }
  }
  // No Files folder holds it, on a Studio with Files folders of its own (this Core's catalog; never a paired machine's project): what the
  // catalog says. A project registered with its folder elsewhere is said as such, with its folder's name and the file that adds folders
  // (config, home as "~"); a catalog not read yet is said, never "no project folder", which isn't known then.
  if (!dirs.length && own) {
    const place = await catalogPlace(roots, project);
    if (place && "unread" in place) return { ok: false, catalogUnread: true, why: "Studio couldn't read OpenRig's list of projects just now, so it can't tell where this project's folder is. Its items are in the views." };
    if (place && "outside" in place) return { ok: false, outside: true, folder: place.outside, config, ...(place.asOf ? { asOf: place.asOf } : {}) };
  }
  // More than one folder: each is named where it is (the machine by its name, then its shared folder and the path inside), so a person or
  // the operator can act (three projects read only "couldn't be read", the folders unsaid). Never an absolute path.
  const places = dirs.map((d) => { const m = machinePathOf(d.real);
    return m ? `${machineNames.get(m.machine) ?? m.machine}: ${[m.root, m.rel].filter(Boolean).join("/")}` : [d.id, d.rel].filter(Boolean).join("/"); });
  if (dirs.length !== 1) return { ok: false, ...(dirs.length ? { places } : { notFound: true }),
    why: dirs.length ? `Project ${project} is in more than one folder (${places.join("; ")}), so its missions can't be listed. Ask your operator to check the project IDs in those folders.` : "Studio can't find this project's folder, so its missions can't be listed." };
  const root = nodePath.join(dirs[0].real, "missions");
  // The missions were read one at a time, and each service makes its own Core reads, so a project of 10 took
  // 6-9 s, and Work's Missions/Services waited on it. Read them in parallel, a few at a time, keeping their sorted order.
  const one = async (m) => {
    const dir = await realInside(roots, nodePath.join(root, m));
    if (!dir || !((await isDir(nodePath.join(dir.real, "slices"))) || (await readText(roots, nodePath.join(dir.real, "mission.yaml"))).text !== null)) return null;
    let plan; try { plan = await planOf(c, daemon, roots, { mission: m, project, dir, listOnly: true }); } catch { plan = { ok: false, why: "unreadable" }; }
    if (!plan?.ok) { const ids = await recordedIdsOf(roots, dir, m); return { id: m, ok: false, why: plan?.why ?? "unreadable", ...(ids.length ? { recordedIds: ids } : {}) }; }
    const items = (plan.items?.length ?? 0) + (plan.mayBeRelated?.length ?? 0);
    // The Work sidebar lists every mission by title, joined to the items' tags by the recorded ids
    // (proposed slices are marked, so the sidebar never lists them).
    return { id: m, ok: true, recordedId: plan.mission?.recordedId ?? null, title: plan.mission?.title ?? m, intent: plan.mission?.intent ?? null, shape: plan.mission?.shape ?? null, workshape: plan.mission?.workshape ?? "sdlc", ...(plan.mission?.tour ? { tour: true } : {}), folder: plan.mission?.folder ?? null, open: plan.mission?.open ?? 0, ...(plan.mission?.ended ? { ended: plan.mission.ended } : {}),
      // A service's health summary for the overview and the project page (its full page reads the rest).
      ...(plan.mission?.service ? { service: (({ lately, attention, docs, ...sum }) => sum)(plan.mission.service) } : {}),
      // The overview's one line and the sidebar's health line: needs you, stuck, open, last movement, and work in no slice.
      ...(plan.health ? { health: { open: plan.health.open, needsYou: plan.health.needsYou, stuck: plan.health.stuck, last: plan.health.last?.at ?? null }, notInSlice: plan.notInSlice?.length ?? 0 } : {}),
      // Its stuck count couldn't be checked in full (the shared read failed): said with the counts, wherever they're shown.
      ...(plan.stuckWhy ? { stuckWhy: plan.stuckWhy } : {}),
      slices: (plan.slices ?? []).map((x) => ({ key: x.key, id: x.id ?? null, aliases: x.aliases ?? [], title: x.title ?? x.key, stage: x.stage ?? null, ...(x.unlabelled ? { unlabelled: x.unlabelled } : {}),
        // The changed-proof mark, so the overview and the board read Changed as the mission page does, even where the slice's work read failed.
        ...(proofChanged(x) ? { changedProof: true } : {}),
        ...(x.scope ? { scope: x.scope } : {}), ...(x.run ? { run: { owner: x.run.owner, open: x.run.open, needsYou: x.run.needsYou, stuck: x.run.stuck, noOne: x.run.noOne, ...(x.run.awaitingProof ? { awaitingProof: true } : {}), last: x.run.last?.at ?? null, ...(x.run.since ? { since: x.run.since } : {}), ...runNext(x.run) } } : {}),
        ...(x.runUnknown ? { runUnknown: true } : {}),
        // The step board's two gate facts (plan.mjs sliceStep: In review, In QA), so a read of every mission places each slice (Live's structure).
        ...(x.reviewLinked ? { reviewLinked: true } : {}), ...(x.qaLinked ? { qaLinked: true } : {}),
        // A library thread's line counts, for its project's one line ("3 open · 1 next · 2 done").
        ...(x.cited ? { cited: { done: x.cited.done.length, open: x.cited.open.length, next: x.cited.next.length } } : {}), ...(x.notes ? { notes: { files: x.notes.files, updated: x.notes.updated } } : {}), ...(x.proposed ? { proposed: x.proposed } : {}),
        ...(x.area ? { area: (({ docs, items, ...sum }) => sum)(x.area) } : {}) })), noWork: plan.itemsKnown !== false && items === 0 && (plan.slices ?? []).every((x) => !x.itemCount) };
  };
  const names = (await subdirs(root, 50)).sort(), got = new Array(names.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(MISSION_READS, names.length) }, async () => { while (next < names.length) { const i = next++; got[i] = await one(names[i]); } }));
  const out = got.filter(Boolean);
  const shown = await withChatsOffer(daemon, await libraryOf(roots, dirs[0].real));
  // Whether its Operator is down: only for this machine's library (a paired machine's Operator isn't in this Core's catalog).
  const library = machinePathOf(dirs[0].real) ? shown : await withOperatorDown(daemon, shown, project);
  return { ok: true, project, title: dirs[0].title, missions: out, ...(library ? { library } : {}) };
}

/** The projects recorded in this Studio's Files roots (each project.yaml's metadata.id, in projectFolders: a root, one level down, or in
 *  its projects/ folder), so
 *  the Work sidebar can reach a project with nothing open. Ids only; a project found in more than one folder is listed once (its own read
 *  says the conflict). Bounded like projectMissions' scan. */
/** The recorded-projects scan reads every root's folders, so its answer is kept per root set.
 *  The last answer is served at once and refreshed behind after 60 s; the first read waits. A failed refresh keeps the last answer. */
const PROJECTS_MS = 60_000, projectsCache = new Map();
/** The real names a decision's reach is shown by (the project's recorded name, the mission's and slice's SPEC titles), read
 *  from their own files, never the daemon. Kept a minute per root set and node; a name that can't be read is its id. */
const NAMES_MS = 60_000, namesCache = new Map();
export async function nodeNames(roots, { project = "", mission = "", slice = "" } = {}, now = Date.now()) {
  const k = JSON.stringify([roots ?? {}, catalog.roots, project, mission, slice]), hit = namesCache.get(k);   // a new catalog project reads anew
  if (hit && now - hit.at < NAMES_MS) return hit.names;
  const names = { ...(project ? { project } : {}), ...(mission ? { mission } : {}), ...(mission && slice ? { slice } : {}) };
  try {
    if (project) find: for (const base of Object.values(roots ?? {})) for (const d of await projectFolders(base)) {
      const t = await readText(roots, nodePath.join(d, "project.yaml"));
      if (metadataId(t.text, "openrig.project/v0alpha1") === project) { names.project = projectTitle(t.text) || project; break find; }
    }
    const f = mission ? await findMission(roots, mission, project) : null;
    if (f?.dir) {
      const title = async (p, folder) => { const t = await readText(roots, p); return t.text !== null ? parseSpec(t.text, { folder })?.title || null : null; };
      names.mission = (await title(nodePath.join(f.dir.real, "SPEC.md"), mission)) || mission;
      if (names.slice) names.slice = (await title(nodePath.join(f.dir.real, "slices", slice, "SPEC.md"), slice)) || slice;
    }
  } catch { /* each name stays its id */ }
  if (namesCache.size > 500) namesCache.clear();
  namesCache.set(k, { names, at: now });
  return names;
}

export function cachedProjects(roots, now = Date.now(), scan = recordedProjects) {
  const k = JSON.stringify([roots ?? {}, catalog.roots]), hit = projectsCache.get(k);   // a new catalog project reads anew
  const refresh = () => {
    const e = projectsCache.get(k) ?? {};
    if (e.inflight) return e.inflight;
    e.inflight = scan(roots).then((ids) => { projectsCache.set(k, { ids, at: Date.now() }); return ids; },
      () => { if (e.ids) { projectsCache.set(k, { ids: e.ids, at: Date.now() }); return e.ids; } projectsCache.delete(k); return []; })
      .finally(() => { const cur = projectsCache.get(k); if (cur) delete cur.inflight; });
    projectsCache.set(k, e);
    return e.inflight;
  };
  if (hit?.ids) { if (now - hit.at > PROJECTS_MS) refresh(); return Promise.resolve(hit.ids); }
  return refresh();
}
/** The folder of the project recorded with this id in this Studio's Files roots (project.yaml's metadata.id, in projectFolders as
 *  recordedProjects scans), or null when none or more than one holds it. Exported for Needs you's evidence paths. */
export async function projectDirOf(roots, id) {
  if (typeof id !== "string" || !DIR.test(id)) return null;
  // One folder seen through two roots (a workspace root and its own projects/ added as a root) is one project, not an ambiguous
  // one: kept by its real path, as projectMissions and findMission do.
  const dirs = [];
  for (const base of Object.values(roots ?? {})) for (const d of await projectFolders(base)) {
    if (metadataId((await readText(roots, nodePath.join(d, "project.yaml"))).text, "openrig.project/v0alpha1") !== id) continue;
    const inside = await realInside(roots, d);
    if (inside && !dirs.some((x) => x.real === inside.real)) dirs.push({ d, real: inside.real });
  }
  return dirs.length === 1 ? dirs[0].d : null;
}
export { metadataId, readText };
async function recordedProjects(roots) {
  const ids = new Set(), on = new Map(), titles = new Map();
  for (const [key, base] of Object.entries(roots ?? {})) for (const d of await projectFolders(base)) {
    const text = (await readText(roots, nodePath.join(d, "project.yaml"))).text, id = metadataId(text, "openrig.project/v0alpha1");
    if (!id || !DIR.test(id)) continue;
    ids.add(id);
    const machine = /^m:([^:]+):/.exec(key)?.[1], title = projectTitle(text ?? "");
    if (machine) { if (!on.has(machine)) on.set(machine, new Set()); on.get(machine)?.add(id); }
    // Its recorded name, by id and (a copy on a paired machine) by "<id>@<machine>": Work names a project by it while its own read is
    // still on the way, never its raw id ("Still reading alpha, beta, gamma…").
    if (title) { if (!titles.has(id)) titles.set(id, title); if (machine && !titles.has(`${id}@${machine}`)) titles.set(`${id}@${machine}`, title); }   // the first folder's, both ways
  }
  if (projectHomes.size > 50) projectHomes.clear();
  projectHomes.set(JSON.stringify(roots ?? {}), on);
  if (projectTitles.size > 50) projectTitles.clear();
  projectTitles.set(JSON.stringify(roots ?? {}), titles);
  return [...ids].sort();
}
/** Which paired machine holds each recorded project, from the last scan of these folders (a fleet primary's "m:<machine>:<folder>" roots):
 *  machine id -> its project ids. The sidebar says which machines it's still reading while their projects' own reads are on the way. */
const projectHomes = new Map();
/** Each recorded project's name from the last scan of these folders: id, and "<id>@<machine>" for a paired machine's copy -> title. */
const projectTitles = new Map();
/** @param {any} roots */
export const titlesOfProjects = (roots) => Object.fromEntries(projectTitles.get(JSON.stringify(roots ?? {})) ?? new Map());
/** The paired machines holding recorded projects, by name, each with its projects: [{ id, name, projects }], by name. @param {any} roots */
export const machinesOfProjects = (roots) => [...(projectHomes.get(JSON.stringify(roots ?? {})) ?? new Map())]
  .map(([id, set]) => ({ id, name: machineNames.get(id) ?? id, projects: [...set].sort() }))
  .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true }));

/** Home's Latest : a decision the viewer answered reads "answered by you", never "done, not recorded". Core's list
 *  rows carry no answers, and the closing step of an answer given here may carry no provenance, so the evidence is the viewer's own answer
 *  rows, as Decided reads them (needs.mjs): Core's 'human-answer' reply from this person to that item. A reply Core's Slack gateway wrote
 *  (its slack-body tag) isn't an answer in this Studio. One bounded read, only when a done item to this person is shown; an unread list
 *  marks nothing.
 *  Sets answeredByYou: true on those items. */
export async function answeredByViewer(daemon, items, c) {
  const me = c?.person?.entityId ? personAddress(c.person) : null;
  // Core's ended list is compact (no humanIntent, no answers), so an ask is known by who it went to: this person, and it's done.
  const asks = items.filter((i) => i.state === "done" && i.assignee?.kind === "you" && !i.fyi && !i.machine);
  if (!me || !asks.length) return;
  const rows = await list(daemon, new URLSearchParams({ sourceSession: me, tag: "human-answer", sort: "updated", limit: "50" })).catch(() => null);
  const replied = new Set((rows ?? []).filter((r) => r?.sourceSession === me && Array.isArray(r.tags) && r.tags.includes("human-answer")
    && !r.tags.some((t) => typeof t === "string" && t.startsWith("slack-body:")))
    .map((r) => (typeof r.replyTo === "string" && r.replyTo) || (r.tags.find((t) => typeof t === "string" && t.startsWith("reply-to:")) ?? "").slice(9)));
  for (const i of asks) if (replied.has(i.id)) i.answeredByYou = true;
}

// A paired machine's mission work, kept by this Studio (each mission page read its whole list, ~1.9 MB through home Core's
// read-through, 17 s cold). The first read is whole; later ones within ROWS_FULL_MS ask only for rows updated since the last read (Core's
// updatedSince, with ROWS_OVERLAP_MS of overlap) and merge them by id; a whole read every ROWS_FULL_MS catches what a delta can't see (a row
// that lost its mission tag). A delta that didn't come back is unread, never the kept rows passed off as current.
// A whole read that fills its page (a mission with more than PAGE rows) is kept too, as the newest PAGE rows, the
// same list Core would answer; otherwise a large mission is read whole on every visit.
export const ROWS_FULL_MS = 10 * 60_000, ROWS_OVERLAP_MS = 60_000;
const keptRows = new Map();   // [machine, query] -> { rows: Map<id, row>, odd: row[], fullAt, at, coreAt (the newest tsUpdated read) }
/** Tests: forget the kept mission rows. */
export const forgetKeptRows = () => keptRows.clear();
/** @param {any} daemon @param {any} q @param {string} machine */
async function listKept(daemon, q, machine, now = Date.now()) {
  if (!q || typeof q === "string") return null;
  const key = JSON.stringify([machine, q.toString()]), k = keptRows.get(key);
  // Newest first, at most PAGE rows (what Core answers the whole query): a row updated past the page's oldest joins it, and the oldest leaves.
  const out = (/** @type {any} */ e) => {
    const ids = [...e.rows.values()].sort((a, b) => String(b?.tsUpdated ?? "").localeCompare(String(a?.tsUpdated ?? "")));
    for (const r of ids.splice(Math.max(0, PAGE - e.odd.length))) e.rows.delete(r.qitemId);
    return ids.concat(e.odd);
  };
  // The cut is on Core's own clock: the newest tsUpdated it has returned, less the overlap (the machine's clock
  // and this Studio's differ, so a cut on this host's clock could hide a row updated just after the last read). This host's clock only when
  // no row has a time yet.
  const newest = (/** @type {any[]} */ rs, /** @type {number} */ was) => rs.reduce((m, r) => { const v = Date.parse(r?.tsUpdated ?? ""); return Number.isFinite(v) && v > m ? v : m; }, was);
  if (k && now - k.fullAt < ROWS_FULL_MS) {
    const dq = new URLSearchParams(q); dq.set("updatedSince", new Date((k.coreAt ?? k.at) - ROWS_OVERLAP_MS).toISOString());
    const delta = await list(daemon, dq);
    if (delta === null) return null;
    if (delta.length < PAGE) {
      for (const r of delta) if (typeof r?.qitemId === "string") k.rows.set(r.qitemId, r);
      k.at = now; k.coreAt = newest(delta, k.coreAt ?? -Infinity); if (!Number.isFinite(k.coreAt)) k.coreAt = null;
      return out(k);
    }
    // More changed than one page holds: read it whole again.
  }
  const rows = await list(daemon, q);
  if (rows) {
    if (keptRows.size > 200) keptRows.clear();
    const coreAt = newest(rows, -Infinity);
    keptRows.set(key, { rows: new Map(rows.filter((r) => typeof r?.qitemId === "string").map((r) => [r.qitemId, r])), odd: rows.filter((r) => typeof r?.qitemId !== "string"), fullAt: now, at: now, coreAt: Number.isFinite(coreAt) ? coreAt : null });
  }
  return rows;
}
async function list(daemon, q) {
  if (!q || typeof q === "string") return null;   // Never an unfiltered list (a null or refused query reads nothing)
  const r = await daemon(`/api/queue/list?${q}`);
  if (r.status !== 200 || !Array.isArray(r.body)) return null;
  return r.body;
}

// An ended item's Who is who ended it and how (never its addressee), from Core's own closing step
// (its transitions: actor, the identity provenance Core stamped, closure reason). Compact list rows don't carry it, so it's read per item:
// bounded (CLOSER_MAX, 4 at a time, CLOSER_BUDGET_MS for the whole list) and cached by id + update time (an ended item rarely changes).
// An item not read in time carries no closer; the table then never says "you" for it (view.mjs table).
const ENDED_STATES = new Set(["done", "canceled", "failed", "denied"]);
const CLOSER_MAX = 60, CLOSER_BUDGET_MS = 2500, CLOSER_CACHE_MAX = 2000;
// The cache is shared by every viewer of this Studio, so it holds Core's RAW closing step
// ({actorSession, provenance, reason, at}), never a viewer-relative "you". Each request classifies the actor for ITS viewer (and with ITS
// agents list, so an unreadable list on one view doesn't freeze "someone"). A read in flight is shared by concurrent requests.
const closerCache = new Map(), closerInflight = new Map();
const stepOrder = (t) => (Number.isFinite(t?.transitionId) ? t.transitionId : null);
export function closingStep(hist) {
  if (!Array.isArray(hist)) return null;
  // Don't assume Core's order. When every step carries Core's transitionId, order by it; otherwise keep Core's (oldest first).
  const h = hist.every((t) => stepOrder(t) !== null) ? [...hist].sort((a, b) => stepOrder(a) - stepOrder(b)) : hist;
  // The step that ENDED it, not the last ended-state row: a note on an already-closed item is another 'done' transition by the note's author
  // with no closure reason (seen on a local Core: an admin's note after its close). So take the first step of the
  // trailing run of ended states.
  let n = h.length - 1;
  while (n >= 0 && !ENDED_STATES.has(h[n]?.state)) n--;
  if (n < 0) return null;
  while (n > 0 && ENDED_STATES.has(h[n - 1]?.state)) n--;
  return h[n];
}
/** Core's raw closing step for one item: {actorSession, provenance, reason, at, slack?}, null (nothing recorded), or undefined (unreadable now).
 *  Work's list read an unprovenanced Slack answer as 'someone' (only the item's own page and
 *  Decided applied the gateway's evidence). The same history read now carries it: slack: true when recordedViaSlack holds (one reply-row
 *  read, only for an unprovenanced person's answer). It's Core's data, the same for every viewer, so it's cached with the closing step. */
async function rawCloser(daemon, i) {
  const tr = await daemon(`/api/queue/${encodeURIComponent(i.id)}/transitions`).catch(() => null);
  const hist = tr?.status === 200 ? (Array.isArray(tr.body) ? tr.body : Array.isArray(tr.body?.transitions) ? tr.body.transitions : null) : null;
  if (!hist) return undefined;
  const t = closingStep(hist);
  // Work's list rows are Core LIST rows, and Core attaches `answers` only on the item's own read (GET
  // /api/queue/:id; routes/queue.js), never on a list row, so i.ask.recorded is empty here for every real row. Only when the gateway posted
  // this ask (already in the history read) is the item read once for Core's recorded answer; the evidence check is unchanged.
  let slack = null;
  if (slackPosted(hist)) {
    let rec = i.ask?.recorded ?? null;
    if (!rec) {
      const one = await daemon(`/api/queue/${encodeURIComponent(i.id)}`).catch(() => null);
      const row = one?.status === 200 ? (one.body?.item ?? one.body) : null;
      const last = row?.qitemId === i.id && Array.isArray(row.answers) ? row.answers.at(-1) : null;
      if (last && typeof last.by === "string" && /^[^\s@]+@external$/.test(last.by) && typeof last.text === "string")
        rec = { text: last.text, at: typeof last.at === "string" ? last.at : null, by: { kind: "person", address: last.by },
          provenance: last.recordedIdentity?.provenance ?? null, reply: typeof last.qitemId === "string" ? last.qitemId : null };
    }
    if (rec && await recordedViaSlack(daemon, { id: i.id, ask: { recorded: rec } }, hist).catch(() => false))
      slack = { by: rec.by.address, text: rec.text, at: rec.at, reply: rec.reply };   // Core's data, the same for every viewer
  }
  const closer = t && typeof t.actorSession === "string" && t.actorSession
    ? { actorSession: t.actorSession, provenance: t.identityProvenance ?? null, reason: typeof t.closureReason === "string" ? t.closureReason : null, at: t.ts ?? t.at ?? null }
    : null;
  return closer || slack ? { ...(closer ?? {}), ...(slack ? { slack } : {}) } : null;
}
export async function closersFor(daemon, items, c, { max = CLOSER_MAX, budgetMs = CLOSER_BUDGET_MS, cache = closerCache, inflight = closerInflight } = {}) {
  const keyOf = (i) => `${i.id}|${i.updatedAt ?? ""}`;
  const apply = (i, raw) => {
    if (raw?.actorSession) i.closer = { actor: classify(raw.actorSession, c.who), provenance: raw.provenance, reason: raw.reason, at: raw.at };
    // Each viewer's own words for the answerer (you, a name, someone): classified here, per viewer; the cached evidence is Core's.
    const sl = raw?.slack;
    if (sl && i.ask?.recorded) { if (i.ask.recorded.by?.address === sl.by) i.ask = { ...i.ask, recorded: { ...i.ask.recorded, via: "slack" } }; }
    else if (sl) i.ask = { ...(i.ask ?? {}), recorded: { text: sl.text, at: sl.at, by: classify(sl.by, c.who), provenance: null, reply: sl.reply, via: "slack" } };
  };
  const ended = items.filter((i) => ENDED_STATES.has(i.state));
  // Already known: every ended item, past the read cap too, at no cost.
  for (const i of ended) if (cache.has(keyOf(i))) apply(i, cache.get(keyOf(i)));
  const want = ended.filter((i) => !cache.has(keyOf(i))).slice(0, max);
  const deadline = Date.now() + budgetMs;
  let next = 0;
  const one = async (i) => {
    const key = keyOf(i);
    let p = inflight.get(key);
    if (!p) {
      p = rawCloser(daemon, i).then((raw) => {
        if (raw !== undefined) { if (cache.size >= CLOSER_CACHE_MAX) cache.delete(cache.keys().next().value); cache.set(key, raw); }   // unreadable: not cached, retried next time
        return raw;
      }).finally(() => inflight.delete(key));
      inflight.set(key, p);
    }
    apply(i, await p);
  };
  const worker = async () => { while (next < want.length && Date.now() < deadline) await one(want[next++]); };
  const all = Promise.all([worker(), worker(), worker(), worker()]);
  let timer;
  await Promise.race([all, new Promise((r) => { timer = setTimeout(r, Math.max(0, deadline - Date.now())); })]);
  clearTimeout(timer);
}

/** The folders Work reads projects from. A Studio with Files roots of its own reads those, exactly as before. A Studio with none (a fleet
 *  primary, the one Studio for every machine: it runs no teams and holds no project folders) reads each paired machine's shared folders,
 *  through home's Core and its host read-through (lib/hostfs.mjs): "m:<machine>:<folder>", the same ids the Files place opens. A machine
 *  Core lists as unreachable, or one whose folders can't be listed now, adds none this time; the list is kept MACHINE_ROOTS_MS.
 *  @param {any} cfg @param {any} daemon */
const MACHINE_ROOTS_MS = 60_000;
let machineRootsKept = /** @type {{ at: number, roots: Record<string, string> } | null} */ (null), machineRootsFlight = /** @type {Promise<any> | null} */ (null);
// Each machine's last good folder list and its name, so a machine out of reach keeps its folders (and their kept reads) for a while
// instead of vanishing from Work: { at, names: [folder] }. Its name is the machine list's.
const machineFolders = new Map(), machineNames = new Map();
export async function workRoots(cfg, daemon, { machines = machinesDefault, now = Date.now() } = {}) {
  if (Object.keys(cfg?.roots ?? {}).length) return cfg.roots;
  setMachineReads(daemon);
  if (machineRootsKept && now - machineRootsKept.at < MACHINE_ROOTS_MS) return machineRootsKept.roots;
  return (machineRootsFlight ??= (async () => {
    const list = await machines.machines(daemon).catch(() => ({ machines: [] }));
    const listed = (list.machines ?? []).filter((m) => m && typeof m.id === "string");
    // A machine with no name of its own (machines.mjs says "Unnamed machine") is named by its id here, so Work's unread line says which one.
    for (const m of listed) machineNames.set(m.id, String(m.unnamed || !m.name ? m.id : m.name));
    const got = await Promise.all(listed.map(async (m) => {
      // A machine Core lists as out of reach isn't asked (it would only wait); its last good folders stand, said as unread.
      const r = m.reach === "unreachable" ? null : await Promise.resolve(daemon(`/api/files/roots?host=${encodeURIComponent(m.id)}`)).catch(() => null);
      if (r?.status === 200 && Array.isArray(r.body?.roots)) {
        const names = r.body.roots.map((x) => x?.name).filter((n) => typeof n === "string");
        machineFolders.set(m.id, { at: Date.now(), names }); noteMachineRead(m.id, true);
        return names.map((n) => [m.id, n]);
      }
      const down = m.reach === "unreachable" ? "unreachable" : machineDown(r);
      noteMachineRead(m.id, !down, down);
      const kept = machineFolders.get(m.id);
      return down && kept && Date.now() - kept.at < KEEP_MS ? kept.names.map((n) => [m.id, n]) : [];
    }));
    const roots = {};
    for (const [id, name] of got.flat()) { const base = machineBase(id, name); if (base) roots[`m:${id}:${name}`] = base; }
    machineRootsKept = { at: Date.now(), roots };
    return roots;
  })().finally(() => { machineRootsFlight = null; }));
}
/** The paired machines Work couldn't read just now, by name, each with when its projects were last read well. */
export const unreadMachines = () => machinesUnread().map((u) => ({ id: u.machine, name: machineNames.get(u.machine) ?? u.machine, asOf: u.asOf, ...(u.why === "older" ? { older: true } : {}) }));
/** Tests: age the kept folder list (each machine's last good folders stay). */
export const expireMachineRoots = () => { machineRootsKept = null; };
/** Tests: forget the kept machine folders. */
export const forgetMachineRoots = () => { machineRootsKept = null; machineRootsFlight = null; machineFolders.clear(); machineNames.clear(); forgetReads(); foundMissions.clear(); keptRows.clear(); forgetScopes(); scopesUnrelayed.clear(); folderIdsKept.clear(); };

export async function handle(req, res, args) {
  const { path, viewer, daemon: core, json, cfg } = normalize(args);
  if (req.method !== "GET") return false;
  // A row tagged with a project's alias is that project's work, in every list, tree, count and plan Work reads.
  // A name a folder here records is that folder's project, whatever this machine's Core calls an alias: neither a link nor a row is moved off it.
  let recorded = null;
  const recordedIds = () => (recorded ??= sharedFolderIds(roots));
  const readIds = new Set();   // ids a plan read from its own project record during this request
  let waited = null;   // a queue-only view's one capped wait, shared by every queue read it makes
  const daemon = foldingAliases(core, async () => {
    await readCatalog(core);
    const map = aliasMap(catalogEntries());
    if (!map.size) return map;
    const ids = /^\/(tree|latest|item\/)/.test(path) ? await (waited ??= within(recordedIds(), FOLDER_IDS_WAIT_MS)) : await recordedIds();
    // Not in yet: no row is moved on a guess. The look goes on, and a later read has it.
    if (!ids) return new Map();
    return new Map([...map].filter(([alias]) => !ids.has(alias) && !readIds.has(alias)));
  });
  let roots = await workRoots(cfg, daemon);
  if (Object.keys(cfg?.roots ?? {}).length) await readCatalog(daemon);   // projects Core registered deeper inside a Files root
  // A paired machine Work couldn't read just now: said with the answer (its projects as of when), and a plan it can't find names that
  // machine, never "no project folders here". A machine whose OpenRig doesn't carry files across is said as needing a newer one.
  const unreadOut = () => { const u = Object.keys(cfg?.roots ?? {}).length ? [] : unreadMachines(); return u.length ? { machinesUnread: u } : {}; };
  const unreadWhy = () => {
    const u = unreadOut().machinesUnread; if (!u) return null;
    const older = u.filter((x) => x.older), gone = u.filter((x) => !x.older), names = (/** @type {any[]} */ xs) => xs.map((x) => x.name).join(", ");
    return [gone.length ? `Couldn't read ${names(gone)} just now, so ${gone.length === 1 ? "its" : "their"} plans can't be shown.` : "",
      older.length ? `${names(older)} need${older.length === 1 ? "s" : ""} a newer OpenRig to show ${older.length === 1 ? "its" : "their"} plans here.` : ""].filter(Boolean).join(" ");
  };
  const withUnread = (/** @type {any} */ x) => { const out = unreadOut(); if (!out.machinesUnread || !x || typeof x !== "object") return x; return x.ok === false && x.notFound ? { ...x, why: unreadWhy(), ...out } : { ...x, ...out }; };
  const c = await requestContext({ viewer, daemon, cfg, netName: args?.netName, netId: args?.netId, netAddress: args?.netAddress });
  /** @type {any} */ (c).readIds = readIds;
  /** @type {Promise<{ of: (row: any) => any, known: boolean }> | null} */ let judged = null;
  /** @type {any} */ (c).judge = () => (judged ??= sharedStuck(args));
  const url = new URL(req.url, "http://x");
  // A project on more than one paired machine (a fleet Studio) is listed once per machine and asked for as
  // "<id>@<machine>": every read for it (its missions, a mission, a slice, its names) sees only that machine's folders, so it resolves to
  // that machine's copy. A duplicate inside one machine still says it's in more than one folder. The key rides every link the pages
  // already build from their project, so nothing else carries the machine.
  const asked = url.searchParams.get("project") ?? "", at = asked.lastIndexOf("@");
  const onOneMachine = at > 0 && !Object.keys(cfg?.roots ?? {}).length && HOST_ID.test(asked.slice(at + 1));
  if (onOneMachine) {
    const pre = `m:${asked.slice(at + 1)}:`;
    roots = Object.fromEntries(Object.entries(roots ?? {}).filter(([k]) => k.startsWith(pre)));
    url.searchParams.set("project", asked.slice(0, at));
  }
  // A link that names a project by its alias is that project's. Not one that names a paired machine's copy, and not a name a folder
  // here records: that folder's project is asked for, whatever this machine's Core calls an alias.
  // Looking through the folders for that name is part of a bounded missions read, so it is done there, within that read's wait.
  const boundedMissions = path === "/plan" && ["missions", "bounded"].every((k) => url.searchParams.get(k) === "1") && !url.searchParams.get("mission") && !url.searchParams.get("slice");
  const projectOf = async (/** @type {string} */ name) => {
    const id = aliasMap(catalogEntries()).get(name);
    if (!id || (await recordedIds()).has(name)) return name;
    // The shared look can be behind a folder's new id, so look again before a link is moved off the name it asked for.
    if (!(await folderIds(roots)).has(name)) return id;
    readIds.add(name);
    return name;
  };
  if (!onOneMachine && url.searchParams.get("project")) {
    await readCatalog(core);
    const named = url.searchParams.get("project") ?? "";
    if (!boundedMissions) url.searchParams.set("project", await projectOf(named));
    // A name no folder can have (`old:site`) needs no look through the folders: it is read as its project before the name is checked.
    else if (!DIR.test(named)) url.searchParams.set("project", aliasMap(catalogEntries()).get(named) ?? named);
  }
  const [kind, ...rest] = path.replace(/^\/+/, "").split("/").map((s) => { try { return decodeURIComponent(s); } catch { return "\u0000"; } });
  const arg = rest.join("/");

  // An item's one home: this person's → Needs you; anyone else's or unknown → its Work page; unreadable → null.
  if (kind === "home" && ID.test(arg)) {
    const one = await daemon(`/api/queue/${encodeURIComponent(arg)}`);
    if (one.status !== 200 || one.body?.qitemId !== arg) return json(res, 200, { home: null });
    if (!c.item(one.body)) return json(res, 200, { home: null });
    return json(res, 200, homeOf(await waiting(c, daemon), arg));
  }

  if (kind === "item" && ID.test(arg)) {
    let at = daemon, one = await daemon(`/api/queue/${encodeURIComponent(arg)}`);
    // A fleet primary (no folders of its own) holds no project work itself: an item its own Core doesn't have may be a paired machine's
    // (a mission's "not in a slice" item opened to "This item isn't available here."). Each reachable machine is asked;
    // the one that has it answers the rest of this page's reads.
    let from = null, unread = /** @type {string[]} */ ([]);
    if (one.status === 404 && !Object.keys(cfg?.roots ?? {}).length) {
      const list = await machinesDefault.machines(daemon).catch(() => null);
      if (!list || (list.why && !(list.machines ?? []).length)) return json(res, 503, { ok: false, why: "Studio couldn't list the paired machines just now, so it can't look for this item on them. Try again in a minute." });
      const named = (/** @type {any} */ m) => String(m.unnamed || !m.name ? m.id : m.name);
      const all = (list.machines ?? []).filter((m) => m && typeof m.id === "string");
      unread = all.filter((m) => m.reach === "unreachable").map(named);
      const hits = await Promise.all(all.filter((m) => m.reach !== "unreachable").map(async (m) => {
        const via = viaHost(daemon, m.id), r = await Promise.resolve(via(`/api/queue/${encodeURIComponent(arg)}`)).catch(() => null);
        if (r?.status === 200 && r.body?.qitemId === arg) return { via, r, name: named(m) };
        if (r?.status !== 404) unread.push(named(m));   // no answer, or not one that says it isn't there
        return null;
      }));
      const hit = hits.find(Boolean);
      if (hit) { at = hit.via; one = hit.r; from = hit.name; }
    }
    // A machine that couldn't be asked may have it: said, with when to try again, never the plain dead end.
    if (one.status === 404 && unread.length) return json(res, 404, { ok: false, why: `This item may be on ${unread.slice(0, 2).join(" or ")}${unread.length > 2 ? ` or ${unread.length - 2} more` : ""}, which couldn't be reached just now. Try again in a minute.` });
    if (one.status === 404) return json(res, 404, { ok: false, why: "This item isn't available here." });
    if (one.status !== 200 || one.body?.qitemId !== arg) return json(res, 503, { ok: false, why: "This item couldn't be read." });
    const it = c.item(one.body);
    // OpenRig's own checks (the stuck sweep, wake escalations) are never items, so a link to one says what it is
    // instead of 'couldn't be read'.
    if (!it) return systemRow(one.body) ? json(res, 200, { ok: false, own: true, why: OWN_CHECK_WHY }) : json(res, 503, { ok: false, why: "This item couldn't be read." });
    // A held reply to a request row: its asker is that row's sender, read now on the machine that has it, so its asker sees only the wait here too.
    if (it.heldReply && !it.heldReply.asker && it.heldReply.for) {
      const q = await Promise.resolve(at(`/api/queue/${encodeURIComponent(it.heldReply.for)}`)).catch(() => null);
      const asker = q?.status === 200 && typeof q.body?.sourceSession === "string" ? q.body.sourceSession : null;
      // Projected again from the raw item with its asker known: c.item gave the wait to anyone but its owner while the asker wasn't known.
      if (asker) { const raw = (c.rawItem ?? c.item)(one.body); for (const k of Object.keys(it)) delete it[k]; Object.assign(it, c.hideHeld({ ...raw, heldReply: { ...raw.heldReply, asker } })); }
    }
    it.stream = c.stream(it.workstream);
    // Work's item page: Core's own stuck record and where the item is in its workflow, as the list says them (stuckOf, stepsFor).
    const stuck = stuckOf(one.body); if (stuck) it.stuck = stuck;
    await stepsFor(at, [it], [one.body], c).catch(() => {});
    const tr = await at(`/api/queue/${encodeURIComponent(arg)}/transitions`);
    const hist = tr.status === 200 ? (Array.isArray(tr.body) ? tr.body : Array.isArray(tr.body?.transitions) ? tr.body.transitions : null) : null;
    // Timeline: the item's chain (chainOfRecord, handedOffFrom) as one record — every transition in time order,
    // each naming its row. replyTo only says where an update posts (a Slack thread), so it's shown as related, never
    // as a chain step. Rows whose history can't be read are said, not silently dropped; steps missing a time are said too.
    // A row with no steps to show (on another host, or unread) is said where it sits in the chain, between the steps around it.
    // Capped so a week of rows can't fan out unbounded.
    let timeline = null, timelineBounded = false, timelineRowsTrimmed = false, timelineOrderFuzzy = false;
    // The page's poll (followItem) only compares the item's state, so it asks with ?timeline=0: no chain reads every 15 to 60s.
    const wantTimeline = url.searchParams.get("timeline") !== "0";
    // pushed:<host>:<id> names the host; pulled:<entry>:<id> names the pull entry it came through, which is not a host.
    const remoteOf = (id) => { const m = /^(pulled|pushed):([^:]+):(.+)$/.exec(id); return m ? { via: m[1], [m[1] === "pushed" ? "on" : "entry"]: m[2], id: m[3], raw: id } : null; };
    const refsOf = (b) => [...(Array.isArray(b?.chainOfRecord) ? b.chainOfRecord : []), ...(typeof b?.handedOffFrom === "string" ? [b.handedOffFrom] : [])]
      .filter((x) => typeof x === "string" && ID.test(x));
    let chainIds = [arg];
    const ownRefs = refsOf(one.body);
    if (wantTimeline && ownRefs.length) {
      // Walked back from the item, one hop at a time: each row read names its own references, since a workflow packet records only
      // the packet before it. Each row is read once (a loop ends), a row on another host ends its branch unread, and at most 30 rows
      // in all are kept, the nearest ones.
      const reads = [{ id: arg, row: one.body, summary: one.body.summary, trans: hist ?? [], gap: one.body.contentErasedAt ? "erased" : hist ? null : "unread", refs: ownRefs }]; // just read from this host: only its history failed
      const seenIds = new Set([arg]);
      let next = ownRefs;
      while (next.length) {
        const fresh = [...new Set(next)].filter((id) => !seenIds.has(id)), room = 30 - seenIds.size;
        if (fresh.length > room) timelineRowsTrimmed = true;
        const take = room > 0 ? fresh.slice(-room) : []; // the most recent references of this hop
        for (const id of take) seenIds.add(id);
        const got = await Promise.all(take.map(async (id) => {
          if (remoteOf(id)) return { id, remote: true, refs: [] };
          const [r, t] = await Promise.all([at(`/api/queue/${encodeURIComponent(id)}`).catch(() => null), at(`/api/queue/${encodeURIComponent(id)}/transitions`).catch(() => null)]);
          const rowOk = r?.status === 200 && r.body?.qitemId === id, transOk = t?.status === 200;
          // A 200 whose history body is null or malformed is not an empty history: the stretch is said, not shown as complete.
          const tb = transOk ? (Array.isArray(t.body) ? t.body : Array.isArray(t.body?.transitions) ? t.body.transitions : null) : null;
          return { id, row: rowOk ? r.body : null, summary: rowOk && typeof r.body?.summary === "string" ? r.body.summary : null,
            trans: tb ?? [],
            gap: rowOk && r.body?.contentErasedAt ? "erased" : rowOk ? (tb ? null : "unread") : r?.status === 404 ? "not-on-host" : "unread", // only a 404 says the row isn't here
            refs: rowOk ? refsOf(r.body) : [] };
        }));
        reads.push(...got);
        next = got.flatMap((x) => x.refs);
      }
      // Chain order: each row after the rows it names, the item last.
      const refsBy = new Map(reads.map((x) => [x.id, x.refs])), placed = new Set();
      chainIds = [];
      const place = (id) => { if (placed.has(id) || !refsBy.has(id)) return; placed.add(id); for (const p of refsBy.get(id)) place(p); chainIds.push(id); };
      place(arg);
      for (const x of reads) place(x.id); // a row reached only through a loop still gets a place
      chainIds = [...chainIds.filter((id) => id !== arg), arg];
      const byId = new Map(reads.map((x) => [x.id, x]));
      // Which rows are network requests: their relayed steps never name Core's relay as the doer (historyRuns suppresses the same).
      const netRows = new Set(reads.filter((x) => x.row && c.item(x.row)?.network).map((x) => x.id));
      // Row labels go through the shared formatter: external person IDs become display names, hub addresses are redacted.
      const labels = new Map(reads.map((x) => { const s = displaySummary(x.row ?? {}, c.who); return [x.id, typeof s === "string" && s.trim() ? s.trim().slice(0, 80) : null]; }));
      const all = reads.flatMap((x) => (x.trans ?? []).map((t) => ({ ...t, ord: chainIds.indexOf(x.id) })));
      timelineBounded = all.length > 300;
      const disp = (t) => String(t.ts ?? t.at ?? ""); // sort on the value the page shows
      const kept = all.sort((a, b) => disp(a).localeCompare(disp(b)) || a.ord - b.ord).slice(-300);
      // Another host's rows are never read, so their clocks never enter the order; history a local row imported from another host
      // (importedFrom.hostId) does, so steps timed by more than one host's clock are said too.
      timelineOrderFuzzy = kept.some((t, i) => disp(t) === "" || (i > 0 && disp(t) === disp(kept[i - 1])))
        || new Set(kept.map((t) => (typeof t.importedFrom?.hostId === "string" ? t.importedFrom.hostId : ""))).size > 1;
      const stepOf = (t) => ({ kind: "step", row: chainIds[t.ord], rowLabel: labels.get(chainIds[t.ord]) ?? null, at: t.ts ?? t.at ?? null,
        state: t.state ?? null, by: t.actorSession ?? null, actor: classify(t.actorSession, c.who), provenance: t.identityProvenance ?? null, net: netRows.has(chainIds[t.ord]),
        note: typeof t.transitionNote === "string" ? t.transitionNote.slice(0, 300) : null });
      // another host's row names its origin, never fetched, never linked; an unread row says why
      const markers = chainIds.flatMap((id, ord) => { const rem = remoteOf(id), x = byId.get(id);
        return rem ? [{ ord, m: { kind: "remote", ...rem } }] : x?.gap ? [{ ord, m: { kind: "gap", id, gap: x.gap } }] : []; });
      timeline = [];
      let mi = 0;
      for (const t of kept) { while (mi < markers.length && markers[mi].ord < t.ord) timeline.push(markers[mi++].m); timeline.push(stepOf(t)); }
      while (mi < markers.length) timeline.push(markers[mi++].m);
    }
    // An erased item with no chain references still marks its gap, so the page says the content is erased instead of hiding the section.
    if (wantTimeline && !timeline && one.body.contentErasedAt) timeline = [{ kind: "gap", id: arg, gap: "erased" }];
    // replyTo: which earlier item's Slack thread this item's updates post into. Related, never a chain step.
    let related = [];
    const replyTo = typeof one.body.replyTo === "string" && ID.test(one.body.replyTo) && !chainIds.includes(one.body.replyTo) ? one.body.replyTo : null;
    if (wantTimeline && replyTo) {
      const rel = await at(`/api/queue/${encodeURIComponent(replyTo)}`).catch(() => null);
      const rl = rel?.status === 200 ? displaySummary(rel.body ?? {}, c.who) : null;
      related = [{ id: replyTo, label: typeof rl === "string" && rl.trim() ? rl.trim().slice(0, 80) : null }];
    }
    let waitingOn = null;
    const blocker = blockerOf(it.blockedOn);
    if (blocker?.kind === "item") {
      const b = await at(`/api/queue/${encodeURIComponent(it.blockedOn)}`);
      const bi = b.status === 200 && b.body?.qitemId === it.blockedOn ? c.item(b.body) : null;
      waitingOn = bi ? { id: bi.id, title: bi.title, reference: bi.reference, yours: bi.assignee.kind === "you" && !bi.fyi } : { id: it.blockedOn, unavailable: true };
    } else if (blocker) waitingOn = blocker;
    // Core's Slack gateway records a person's answer with no identity
    // provenance, so it read 'someone'. Only positive evidence names them, in Slack: the gateway posted this ask to that person, and the
    // answer's own reply row is the gateway's Slack answer (recordedViaSlack). Then the Answered line and the ONE history step that applied
    // that reply carry via: "slack". An answer with provenance, or without that evidence, keeps Core's attribution.
    const slackStep = (await recordedViaSlack(at, it, hist)) ? slackReplyStep(hist, it.ask.recorded.by.address, it.ask.recorded.at) : undefined;
    if (slackStep !== undefined) it.ask.recorded.via = "slack";
    const startedSlice = await startedSliceOf(c, at, roots, one.body, it).catch(() => null);
    const ending = await endingOf(c, at, one.body, 20000).catch(() => null);
    return json(res, 200, {
      ok: true, item: it, waitingOn, ...(startedSlice ? { startedSlice } : {}), ...(ending ? { ending } : {}),
      // The breadcrumb's words: the project's, mission's and slice's titles (their ids stay the links), never a raw tag value.
      ...(it.project || it.mission ? { names: await nodeNames(roots, { project: it.project ?? "", mission: it.mission ?? "", slice: it.slice ?? "" }).catch(() => null) } : {}),
      history: hist ? hist.slice(-50).map((t) => ({ at: t.ts ?? t.at ?? null, state: t.state ?? null, by: t.actorSession ?? null,
        actor: classify(t.actorSession, c.who), provenance: t.identityProvenance ?? null, ...(slackStep && t === slackStep ? { via: "slack" } : {}),
        note: typeof t.transitionNote === "string" ? t.transitionNote.slice(0, 300) : null })) : null,
      historyBounded: !!hist && hist.length > 50,
      // Read from a paired machine (from): its rows are that machine's, and an item link opens this machine's first, so the page doesn't link them.
      ...(timeline || related.length ? { timeline, timelineBounded, timelineOrderFuzzy, related, timelineRowsTrimmed, ...(from ? { timelineOn: from } : {}) } : {}),
      // An item read from a paired machine whose Core doesn't relay its history (today's read-through): said, never a bare "can't be read".
      ...(!hist && from ? { historyWhy: `This item's history is on ${from} and can't be shown here yet.` } : {}),
    });
  }

  if (kind === "plan") {
    let mission = url.searchParams.get("mission") ?? "", slice = url.searchParams.get("slice") ?? "", project = url.searchParams.get("project") ?? "", dir = null;
    const missionsOnly = url.searchParams.get("missions") === "1" && project && !mission && !slice;
    if ((mission && !DIR.test(mission)) || (slice && !DIR.test(slice)) || (project && !DIR.test(project)) || (!mission && !slice && !missionsOnly)) return json(res, 404, { ok: false, why: "There's nothing at this address." });
    if (!Object.keys(roots ?? {}).length) return json(res, 200, { ok: false, noRoots: true, why: unreadWhy() ?? "Studio can't read any project folders here, so plans can't be shown.", ...unreadOut() });
    const own = Object.keys(cfg?.roots ?? {}).length > 0;
    if (missionsOnly) {
      // served=1 (the sidebar's read): the last good answer at once, refreshed behind. A page's own read (the overview, the project page,
      // the library following its first pass) is read now, so what it shows is current; "now" joins the same project's read already on
      // its way (the sidebar's, opened together with the overview), never a second read beside it, and never an answer already back.
      // (Separate reads from the overview and the sidebar would share one machine's six read slots, and some would end
      // "couldn't be read".)
      const keyOf = (/** @type {string} */ p) => JSON.stringify([p, roots, c?.person?.entityId ?? viewer?.entityId ?? ""]), key = keyOf(project);
      // A bounded read asked by an alias shares the project's own read.
      const options = async () => ({ own, config: own ? await studioConfigFile(cfg) : null });
      const read = async () => {
        const name = boundedMissions && !onOneMachine ? await projectOf(project) : project;
        return name === project ? projectMissions(c, daemon, roots, project, await options()) : servedMissions(keyOf(name), async () => projectMissions(c, daemon, roots, name, await options()), Date.now(), { readNow: true });
      };
      const served = url.searchParams.get("served") === "1", join = url.searchParams.get("join") === "1";
      // A page's ask again after "still reading" (join=1) takes the read it started, or its answer if that just came back.
      const asked = servedMissions(key, read, Date.now(), served || join ? { join } : { readNow: true });
      // bounded=1 (Work's own pages): never hold the request past MISSIONS_WAIT_MS. A large project read through a paired machine can take
      // minutes the first time (each mission is many file reads), and a web front in front of a Studio may cut a request at 100 s.
      // Past the wait it answers
      // "still reading" (202) while the read goes on; the page asks again with join=1 and gets that same read.
      if (url.searchParams.get("bounded") === "1") {
        asked.catch(() => {});   // answered by a later ask, or by none: never an unhandled failure
        let timer; const still = new Promise((r) => { timer = setTimeout(() => r(STILL_READING), MISSIONS_WAIT_MS); });
        try { const got = await Promise.race([asked, still]); if (got === STILL_READING) return json(res, 202, { ok: false, reading: true, why: "Still reading this project's missions." }); return json(res, 200, withUnread(got)); }
        catch { return json(res, 503, { ok: false, why: "The project's missions couldn't be read." }); }
        finally { clearTimeout(timer); }
      }
      try { return json(res, 200, withUnread(await asked)); }
      catch { return json(res, 503, { ok: false, why: "The project's missions couldn't be read." }); }
    }
    if (!mission) {
      const found = await findSliceMission(roots, slice, project);
      if (found.candidates) return json(res, 200, { ok: false, candidates: found.candidates, why: `Slice ${slice} is in more than one mission, so its plan can't be shown.` });
      mission = found.mission ?? ""; dir = found.dir ?? null;
    }
    if (!mission) return json(res, 200, { ok: false, notFound: true, why: "Studio can't read this slice's folder, so its plan can't be shown." });
    try { return json(res, 200, withUnread(await planOf(c, daemon, roots, { mission, slice, project, dir, canonicalSlice: url.searchParams.get("folder") === "1" }))); }
    catch { return json(res, 503, { ok: false, why: "The plan couldn't be read." }); }
  }

  // The recorded projects, a separate read so the queue tree (and Views) never waits on the
  // Files scan.
  // On a fleet primary, each paired machine with its projects, so the sidebar can say which machines it's still reading.
  // The library's chats line (read after the page, so the hub's answer never holds Work up).
  // The network's chats from Studio's own network roster (the host's networkChats), each with whether it has reported.
  if (kind === "chats") {
    const chats = typeof args?.networkChats === "function" ? await Promise.resolve(args.networkChats()).catch(() => null) : null;
    return json(res, 200, Array.isArray(chats) ? { ok: true, chats } : { ok: false });
  }
  if (kind === "projects") {
    const projects = await cachedProjects(roots).catch(() => []), own = Object.keys(cfg?.roots ?? {}).length > 0;
    const machines = own ? [] : machinesOfProjects(roots).map((m) => ({ ...m, projects: m.projects.filter((id) => projects.includes(id)) })).filter((m) => m.projects.length);
    // A project on more than one machine: each copy by its key ("<id>@<machine>", what its reads ask for) and its machine's name, so
    // Work lists one per machine. Never for a duplicate inside one machine (its read says so).
    /** @type {Record<string, { key: string, machine: string }[]>} */
    const perMachine = {};
    for (const m of machines) for (const id of m.projects) (perMachine[id] ??= []).push({ key: `${id}@${m.id}`, machine: m.name });
    for (const id of Object.keys(perMachine)) if (perMachine[id].length < 2) delete perMachine[id];
    const titles = Object.fromEntries(Object.entries(titlesOfProjects(roots)).filter(([k]) => projects.includes(k.replace(/@[^@]*$/, ""))));
    return json(res, 200, { ok: true, projects, ...(Object.keys(titles).length ? { titles } : {}), ...(machines.length ? { machines } : {}), ...(Object.keys(perMachine).length ? { perMachine } : {}), ...unreadOut() });
  }

  // Home's "Latest", the five items
  // that changed most recently, open or ended. The same two scopes Work reads (open items; ended ones), each only its newest five, so it's
  // never an unfiltered list or a full read. An ended item carries who ended it (the bounded closer read Work's table uses).
  if (kind === "latest") {
    // OpenRig's own housekeeping (a stuck sweep, a wake escalation) isn't the person's work, and neither is Core's bookkeeping (a team
    // notice, stream intake, a permission ask or receipt, a person's answer row: the main list's fold, workBookkeeping), so neither
    // takes one of the five places (Home's Today reads this too). Each read asks for a few more, so up to five remain after they're left out
    // (fewer only after a burst of more than LATEST_READ such rows). The test is Core's own markers (lib/housekeeping.mjs), never a title.
    const open = queryFor({ view: "in-flight" }, c); open.set("limit", String(LATEST_READ));
    const ended = new URLSearchParams({ sort: "updated", compact: "1", limit: String(LATEST_READ), state: CLOSED_STATES });
    const [a, b] = await Promise.all([list(daemon, open), list(daemon, ended)]);
    if (!a && !b) return json(res, 503, { ok: false, why: "The latest updates couldn't be read just now." });
    const t = (x) => { const v = Date.parse(x ?? ""); return Number.isFinite(v) ? v : -Infinity; };
    // An item that closed between the two reads is in both; keep its newer copy. No readAt, so the same answer is the same
    // text and a return to Home doesn't redraw it.
    const seen = new Set();
    const items = [...(a ?? []), ...(b ?? [])].filter((r) => !isOpenRigHousekeeping(r) && [null, "correction"].includes(workBookkeeping(r, c.who))).map((r) => c.item(r)).filter(Boolean).sort((x, y) => t(y.updatedAt) - t(x.updatedAt))
      .filter((i) => !seen.has(i.id) && seen.add(i.id)).slice(0, 5);
    for (const i of items) i.stream = c.stream(i.workstream);
    await Promise.all([closersFor(daemon, items, c), answeredByViewer(daemon, items, c)]);
    return json(res, 200, { ok: true, items: items.map(({ body, ...i }) => i), ...(!a || !b ? { partial: true } : {}) });
  }

  if (kind === "list" || kind === "tree") {
    const route = Object.fromEntries([...url.searchParams].filter(([k]) => ["view", "stream", "project", "mission", "slice", "agent"].includes(k)));
    if (kind === "tree" || !Object.keys(route).length) route.view = route.view ?? "in-flight";
    const q = queryFor(kind === "tree" ? { view: "in-flight" } : route, c);
    if (q === "unknown-person") return json(res, 200, { ok: true, items: [], why: "Choose who you're viewing as in the account menu to see what's yours.", chooseWho: true });
    if (!q) return json(res, 404, { ok: false, why: "There's nothing at this address." });
    const t0 = Date.now();
    // A history read shows a recent window by default. Done is windowed. A tag or agent list reads EVERY open
    // item (never windowed) plus the closed ones updated inside the window. Open-only views and the tree are unchanged.
    const tagged = kind === "list" && !route.view;
    const win = kind === "list" && (route.view === "done" || tagged) ? windowOf(url.searchParams.get("window")) : null;
    let rows;
    // 'all' keeps the separate open read too, so Show everything can never drop an old open item that 14/90 show.
    if (!win) rows = await list(daemon, q);
    else if (route.view === "done") { rows = await list(daemon, windowed(q, win)); if (rows) rows.historyCapped = rows.length >= win.limit; }
    else {
      const open = new URLSearchParams(q); open.set("activeOnly", "1");
      // The history read is CLOSED-only before its limit; with open states in it, 200 newer open rows could fill the
      // cap and push out a recent closed item (the open read already has every open item).
      const hist = windowed(q, win); hist.set("state", CLOSED_STATES);
      const [a, b] = await Promise.all([list(daemon, open), list(daemon, hist)]);
      if (a && b) { const seen = new Set(a.map((x) => x?.qitemId)); rows = [...a, ...b.filter((x) => !seen.has(x?.qitemId))]; rows.capped = a.length >= PAGE; rows.historyCapped = b.length >= win.limit; }
      else rows = null;
    }
    if (!rows) return json(res, 503, { ok: false, why: "The work couldn't be read." });
    // A workstream that covers more than its tag is read whole (the newest PAGE rows of the queue) and filed by the rule. The rows tagged
    // with it are read too, as the tag read did, so a busy queue never drops a row someone tagged with this workstream.
    if (kind === "list" && route.stream && coversAny(c.streams.find((s) => s.id === route.stream))) {
      const tq = new URLSearchParams({ sort: "updated", compact: "1", limit: String(PAGE), activeOnly: "1" }); tq.append("tag", `workstream:${route.stream}`);
      const tagged = await list(daemon, tq);
      if (tagged) { const seen = new Set(rows.map((x) => x?.qitemId)); const capped = rows.capped, hc = rows.historyCapped; rows = [...rows, ...tagged.filter((x) => !seen.has(x?.qitemId))]; rows.capped = capped; rows.historyCapped = hc; }
    }
    let unreadable = 0;
    const items = [], folded = [];
    // Work shows work, not bookkeeping: Core's bookkeeping rows (a team notice, a permission ask, a person's
    // answer row, a stream intake) are folded apart from the work, out of its counts and chips. Work's Needs you view keeps them: an open
    // permission ask is the person's to answer.
    const fold = route.view !== "needs-you";
    // Work's "Stuck": Core's own pickup record on the row (stuckOf, the services' rule), never a guess from its age alone.
    const judge = route.view === "done" ? judgedAsIs : await /** @type {any} */ (c).judge();
    for (const r of rows) { const it = c.item(r); if (it) { const st = judge.of(r); if (st) it.stuck = st; if (fold && workBookkeeping(r, c.who)) { folded.push(it); continue; } items.push(it); } else if (!systemRow(r)) unreadable++; }
    let shown = items, shownFolded = folded;
    if (route.view === "not-in-a-slice") { shown = items.filter((i) => !i.mission && !i.slice); shownFolded = folded.filter((i) => !i.mission && !i.slice); }
    // A workstream's list: the rows in it by the rule, as its main workstream or as one it's also in.
    if (kind === "list" && route.stream) { const inIt = (/** @type {any} */ i) => i.workstream === route.stream || (i.alsoIn ?? []).includes(route.stream); shown = shown.filter(inIt); shownFolded = shownFolded.filter(inIt); }
    for (const i of [...shown, ...shownFolded]) i.stream = c.stream(i.workstream);
    // Where each open row is in its workflow, read beside closersFor (they
    // write different fields), so a cold list waits at most the larger budget.
    if (kind === "list") await Promise.all([closersFor(daemon, shown, c), stepsFor(daemon, shown, rows, c)]);
    const out = { ok: true, readAt: new Date().toISOString(), tookMs: Date.now() - t0, bounded: win ? !!rows.capped : rows.length >= PAGE, unreadable, notices: judge.known ? c.missing : [...c.missing, STUCK_UNKNOWN],
      ...(win ? { window: { days: win.days, since: win.since, next: win.next, bounded: rows.historyCapped ? { limit: win.limit } : null } } : {}) };
    if (kind === "tree") return json(res, 200, { ...out, tree: tree(items, c, folded) });
    return json(res, 200, { ...out, route, items: shown.map(({ body, ...i }) => i), bookkeeping: shownFolded.map(({ body, ...i }) => i) });
  }
  return false;
}

export default handle;
