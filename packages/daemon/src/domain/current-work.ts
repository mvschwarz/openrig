/**
 * OPR.0.5.8.14 — derive the seat's current work node from the queue rows it holds.
 *
 * The only consumer today is `queue whoami`, which refocus reads so a returning agent
 * gets the intent of the mission and slice it actually owns. The derivation is
 * deliberately refusal-first: it answers ONLY when the seat's typed rows point at exactly
 * one work node. Anything else returns null with a named basis, because a guessed work
 * node is worse than an honest gap — it silently re-points a whole refocus at the wrong
 * outcome.
 *
 * Two properties are load-bearing and neither is obvious from the tag alone:
 *
 * 1. The canonical queue tags are `mission:<directory>` + `slice:<dot-id>`, e.g.
 *    `mission:release-0.5.8` + `slice:OPR.0.5.8.14`. All new handoffs use that pair.
 *    Some historical rows tag the mission by its SPEC frontmatter id instead, so the
 *    mission join also accepts that legacy form purely for compatibility — refusing an
 *    existing row would be the guess-refusal firing on good data. The legacy form is
 *    never the convention to reach for and is labelled as compat wherever it surfaces.
 *    (orch-lead ruling relayed 2026-09-01 09:43Z.)
 *
 * 2. There are two ambiguity checks and they run in a deliberate order.
 *
 *    WITHIN a row, a malformed baton is rejected up front, before any resolution: a row
 *    carrying two different mission values (or two different slice values) is not a
 *    well-formed baton at all, and rejecting malformed input is this module's job. Those
 *    rows never reach resolution.
 *
 *    ACROSS rows, resolution runs BEFORE counting and is failure-first. If every typed
 *    row resolves, ambiguity is judged on the resolved NODES rather than the raw tag
 *    strings, so two rows naming one slice through different forms collapse to one piece
 *    of work instead of reading as a conflict. But if any typed row fails to resolve, the
 *    answer is a refusal — an unresolved baton is unknown, not irrelevant, and letting the
 *    rows that happened to resolve carry the answer is precisely the guess this module
 *    exists to prevent. A basis-string disclosure does not discharge it: consumers read
 *    workNodePath, not the prose beside it.
 *
 *    Note the resolve-then-compare machinery below COULD tell you that two spellings name
 *    one directory. The within-row check does not use it, and that is a choice about what
 *    a valid baton is, not a limitation.
 */

import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import { parseFrontmatter } from "./slices/slice-indexer.js";
import { readRegularText } from "./workspace/project-catalog.js";
import { reanchorBuiltinStartupFile } from "./builtin-startup-files.js";
import { isRosterReadyNotice } from "./roster-ready-notice.js";
import { queueLabelLine } from "./queue-display.js";

export interface RoleOrientation {
  state: "unknown" | "no-record" | "not-declared" | "missing" | "present";
  reason?: string;
  recordedAt?: string;
  note?: string;
  files: Array<{
    path: string;
    absolutePath: string;
    ownerRoot: string;
    resolvedPath: string;
    resolvedOwnerRoot: string;
    state: "present" | "missing" | "unknown";
  }>;
}

/** Read the caller's explicit role bindings, not startup content or a guessed basename. */
export function deriveRole(db: Database.Database | undefined, nodeId: string | null): RoleOrientation {
  const unknown = (reason: string): RoleOrientation => ({ state: "unknown", reason, files: [] });
  if (!db || !nodeId) return unknown("calling node unavailable");
  try {
    const row = db.prepare("SELECT resolved_files_json, created_at FROM node_startup_context WHERE node_id = ?")
      .get(nodeId) as { resolved_files_json: string; created_at: string } | undefined;
    if (!row) return { state: "no-record", files: [] };
    const entries: unknown = JSON.parse(row.resolved_files_json);
    if (!Array.isArray(entries) || entries.some(entry => !entry || typeof entry !== "object"
      || Array.isArray(entry) || (entry.orientation !== undefined && entry.orientation !== "role"))) {
      return unknown("malformed startup record");
    }
    const marked = entries.filter(entry => entry.orientation === "role");
    if (marked.some(entry => [entry.path, entry.absolutePath, entry.ownerRoot]
      .some(value => typeof value !== "string" || !value.trim())
      || !path.isAbsolute(entry.absolutePath) || !path.isAbsolute(entry.ownerRoot))) {
      return unknown("malformed role binding");
    }
    const files: RoleOrientation["files"] = marked.map(entry => {
      const resolved = reanchorBuiltinStartupFile(entry);
      let state: "present" | "missing" | "unknown";
      try { state = fs.statSync(resolved.absolutePath).isFile() ? "present" : "missing"; }
      catch (error) {
        state = ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "") ? "missing" : "unknown";
      }
      return { path: entry.path, absolutePath: entry.absolutePath, ownerRoot: entry.ownerRoot,
        resolvedPath: resolved.absolutePath, resolvedOwnerRoot: resolved.ownerRoot, state };
    });
    return {
      state: files.some(file => file.state === "unknown") ? "unknown"
        : files.some(file => file.state === "missing") ? "missing" : files.length ? "present" : "not-declared",
      recordedAt: row.created_at,
      note: "Timestamp is the startup-context record write/attempt, not verified successful launch or current-byte equivalence to the spec.",
      files,
    };
  } catch { return unknown("startup record unavailable or malformed"); }
}

const MISSION_TAG = "mission:";
const SLICE_TAG = "slice:";
const PROJECT_TAG = "project:";

type MatchForm = "directory name" | "frontmatter id";

/**
 * How a match is described to a reader. The canonical tag pair is
 * `mission:<directory>` + `slice:<dot-id>`; anything else resolved here is compatibility
 * for rows already on the board, and says so, so nobody reads a basis string as a
 * convention to copy.
 */
function describeMatch(level: "mission" | "slice", form: MatchForm): string {
  if (level === "mission") {
    return form === "directory name"
      ? "canonical directory-name tag"
      : "legacy id-form tag (compat)";
  }
  return form === "frontmatter id"
    ? "canonical id tag"
    : "directory-name tag (compat)";
}

export interface CurrentWork {
  mission: string;
  slice: string;
  workNodePath: string;
  basis: string;
}

export interface CurrentWorkDerivation {
  currentWork: CurrentWork | null;
  /** Always present. Names why the answer is what it is, including every refusal. */
  currentWorkBasis: string;
}

export interface CurrentWorkRow {
  state?: string | null;
  tags?: string[] | null;
  /** Optional, but the production call site passes full queue items so it is populated
   *  there. A refusal that names the offending ROW is one command from actionable; one
   *  that names only the values leaves the reader to go find which row meant it. */
  qitemId?: string | null;
}

/**
 * A workspace may have more than one catalogued missions root. Callers that
 * still have one authoritative root can keep passing a string; catalog-aware
 * callers resolve the root from the row's project tag.
 */
export interface MissionsRootResolution {
  root: string | null;
  reason?: string;
  /** The root stands in for the row's own project root (or the row names none, and the rig's project stands in), and
   *  another root could hold a mission of the same name: the catalogue lists other project roots, or it, or the row's
   *  project in it, can't be read. Unset when the configured
   *  root is the only root a row's mission can live in (no catalogue configured), whatever the reason says. */
  ambiguous?: boolean;
}

export type MissionsRootResolver = string | null | ((row: CurrentWorkRow) => string | null | MissionsRootResolution);

type TaggedRow = CurrentWorkRow;

function resolveMissionsRoot(resolver: MissionsRootResolver, row: CurrentWorkRow): MissionsRootResolution {
  const resolved = typeof resolver === "function" ? resolver(row) : resolver;
  return typeof resolved === "object" && resolved !== null ? resolved : { root: resolved };
}

/** How a row is referred to in a refusal. Falls back cleanly when no id was supplied. */
function rowLabel(qitemId?: string | null): string {
  return qitemId ? `row ${qitemId}` : "a row";
}

/**
 * Only in-progress rows are considered — a ruled decision, not an oversight. But the
 * refusal has to say so: a seat whose one typed baton is BLOCKED holds real work, and
 * "you have no typed work" would be true about the query while false about the world.
 * "You hold nothing" and "your work is parked" call for different next actions, so the
 * string names the scope rather than implying an empty desk.
 */
const NO_TYPED_IN_PROGRESS =
  "no typed in-progress work (only in-progress rows are considered; a typed row that is " +
  "pending or blocked is not current work)";

interface Match {
  dir: string;
  form: MatchForm;
}

/**
 * Every DISTINCT non-empty value carried under `prefix` on one row.
 *
 * The tags column is persisted verbatim and nothing upstream enforces one value per
 * prefix, so array position carries no meaning. Taking the first match would make the
 * answer depend on insertion order — reversing the array would select a different slice.
 * Returning the set instead lets the caller refuse a genuinely conflicting row. Exact
 * duplicate strings collapse, because they are one value written twice.
 */
export function tagValues(tags: string[], prefix: string): string[] {
  const values = tags
    .filter((t) => t.startsWith(prefix))
    .map((t) => t.slice(prefix.length).trim())
    .filter((v) => v.length > 0);
  return [...new Set(values)];
}

const SPEC_SETTLED_NS = 2_000_000_000n;
const SPEC_ID_CACHE_ROOTS = 256;

/** A SPEC.md's signature, as `CurrentModelReader.readFact` takes one: device, inode, size and nanosecond times. A file
 *  changed in the last couple of seconds gets none, because a same-size edit within one coarse timestamp tick wouldn't
 *  change it; that file is read every time until it settles. Anything but a regular file throws. */
function specSignature(file: string): string | null {
  const st = fs.statSync(file, { bigint: true });
  if (!st.isFile()) throw new Error("not a regular file");
  const changed = st.mtimeNs > st.ctimeNs ? st.mtimeNs : st.ctimeNs;
  if (BigInt(Date.now()) * 1_000_000n - changed < SPEC_SETTLED_NS) return null;
  return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(":");
}

/** Each root's SPEC.md frontmatter ids by directory, reused only while that file's signature is unchanged. Every call
 *  still lists the root and stats each SPEC.md, so an edit, add, remove or rename shows on the next call. A root keeps
 *  entries only for directories its last listing had, and the oldest root goes past the cap. */
const specIds = new Map<string, Map<string, { signature: string; id: unknown }>>();

/** How much the id cache holds (one root's entries when it's named), for tests of its bound. */
export function workNodeIdCacheSizeForTests(root?: string): { roots: number; entries: number } {
  let entries = 0;
  for (const [cachedRoot, ids] of specIds) if (root === undefined || cachedRoot === root) entries += ids.size;
  return { roots: specIds.size, entries };
}

/**
 * Directories directly under `root` addressed by `wanted` — either because the directory
 * is named that, or because its SPEC.md frontmatter `id` is that. A directory can only
 * match once, so a name hit short-circuits its own frontmatter read.
 *
 * `inspectWorkNodeDirs` requires actual subdirectories (`statSync(...).isDirectory()`),
 * preserves whether `root` could be read as a directory (`ok: true` even when 0 children
 * match, vs `ok: false` with the OS error code when `readdirSync` fails), and records
 * whether any child directory check or `SPEC.md` read failed for a reason other than
 * ordinary absence/non-directory (`incomplete: true` when `statSync` or `readFileSync`
 * throws anything other than `ENOENT`/`ENOTDIR`, or `SPEC.md` isn't a regular file). `resolveWorkNodeDirs` keeps the
 * historical permissive contract for existing `current-work` consumers.
 */
export function inspectWorkNodeDirs(
  root: string,
  wanted: string,
): { ok: true; matches: Match[]; incomplete: boolean } | { ok: false; code?: string } {
  let entries: string[];
  try {
    entries = fs.readdirSync(root);
  } catch (err) {
    return { ok: false, code: (err as NodeJS.ErrnoException)?.code };
  }
  const out: Match[] = [];
  const previous = specIds.get(root);
  const next = new Map<string, { signature: string; id: unknown }>();
  let incomplete = false;
  for (const dir of entries.sort()) {
    const childPath = path.join(root, dir);
    let isDir = false;
    try {
      isDir = fs.statSync(childPath).isDirectory();
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") incomplete = true;
      continue;
    }
    if (!isDir) continue;
    const cached = previous?.get(dir);
    if (dir === wanted) {
      out.push({ dir, form: "directory name" });
      if (cached) next.set(dir, cached);
      continue;
    }
    // The same signature-keyed id cache as resolveWorkNodeDirs: a settled, unchanged SPEC.md isn't read again. A read
    // error still marks the inspection incomplete, exactly as without the cache.
    const file = path.join(childPath, "SPEC.md");
    // Only a regular SPEC.md is read: a FIFO or a device there would block this read, and the daemon's request with it.
    let before: string | null = null;
    try { before = specSignature(file); } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") incomplete = true;
      continue;
    }
    let id: unknown;
    if (before !== null && cached?.signature === before) {
      id = cached.id;
      next.set(dir, cached);
    } else {
      let raw: string;
      try {
        // Read what was opened, never the path again: a SPEC.md swapped for a FIFO after the check above would hold a path
        // read. readRegularText opens without blocking and refuses a descriptor that isn't a regular file.
        raw = readRegularText(file);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "ENOENT" && code !== "ENOTDIR") incomplete = true;
        continue;
      }
      id = parseFrontmatter(raw)["id"];
      if (before !== null) {
        try { if (specSignature(file) === before) next.set(dir, { signature: before, id }); } catch { /* changed under the read */ }
      }
    }
    if (id === wanted) out.push({ dir, form: "frontmatter id" });
  }
  keepSpecIds(root, next);
  return { ok: true, matches: out, incomplete };
}

export function resolveWorkNodeDirs(root: string, wanted: string): Match[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(root);
  } catch {
    specIds.delete(root);
    return [];
  }
  const previous = specIds.get(root);
  const next = new Map<string, { signature: string; id: unknown }>();
  const out: Match[] = [];
  for (const dir of entries.sort()) {
    const cached = previous?.get(dir);
    if (dir === wanted) {
      out.push({ dir, form: "directory name" });
      if (cached) next.set(dir, cached);
      continue;
    }
    const file = path.join(root, dir, "SPEC.md");
    let before: string | null = null;
    try {
      before = specSignature(file);
    } catch {
      // Gone, not a regular file or not statable: nothing to read. A FIFO or a device would block the read.
      continue;
    }
    let id: unknown;
    if (before !== null && cached?.signature === before) {
      id = cached.id;
      next.set(dir, cached);
    } else {
      let raw: string;
      try {
        raw = fs.readFileSync(file, "utf8");
      } catch {
        continue;
      }
      id = parseFrontmatter(raw)["id"];
      // Keep it only if the file didn't change while it was read.
      if (before !== null) {
        try {
          if (specSignature(file) === before) next.set(dir, { signature: before, id });
        } catch {
          // Changed under the read: don't keep it.
        }
      }
    }
    if (id === wanted) out.push({ dir, form: "frontmatter id" });
  }
  keepSpecIds(root, next);
  return out;
}

/** A root's ids as its latest listing found them, newest root last; the oldest root goes past the cap. */
function keepSpecIds(root: string, next: Map<string, { signature: string; id: unknown }>): void {
  specIds.delete(root);
  if (specIds.size >= SPEC_ID_CACHE_ROOTS) specIds.delete(specIds.keys().next().value!);
  specIds.set(root, next);
}

export type CreateScopeCheck =
  | { status: "unresolved"; tag: string; count: 0 }
  | { status: "ambiguous"; tag: string; count: number }
  | { status: "empty"; tag: "mission:" | "slice:" }
  | { status: "conflict"; tags: string[] }
  | { status: "unavailable"; tags: string[]; reason?: "missing-mission" }
  | { status: "skipped"; tags: string[] };

export type CreateScopeAdvisoryCode =
  | "unresolved_scope"
  | "ambiguous_scope"
  | "empty_scope"
  | "conflicting_scope"
  | "scope_check_unavailable"
  | "scope_check_skipped";

export interface CreateScopeAdvisory {
  code: CreateScopeAdvisoryCode;
  message: string;
}

export interface CreateScopeAdvisoryContext {
  verb: "handoff" | "handoff-and-complete";
  tagSource: "inherited" | "explicit" | "unknown";
  delivery?: "forwarded" | "in-process";
}

function displayScopeTag(raw: string): string | null {
  const cleaned = raw.replace(/[\x00-\x1f\x7f]+/g, "").trim();
  return cleaned.startsWith(MISSION_TAG) || cleaned.startsWith(SLICE_TAG) ? cleaned : null;
}

function displayScopeTags(tags: string[]): string[] {
  const displayed: string[] = [];
  for (const raw of tags) {
    const safe = displayScopeTag(raw);
    if (safe && !displayed.includes(safe)) displayed.push(safe);
  }
  return displayed;
}

function parseCreateScopeTags(tags: string[] | null | undefined): {
  missions: string[];
  slices: string[];
  emptyPrefixes: Array<"mission:" | "slice:">;
  scopeTags: string[];
} {
  const flat = (tags ?? []).flatMap((t) => t.split(",").map((s) => s.trim())).filter(Boolean);
  const missions: string[] = [];
  const slices: string[] = [];
  const emptyPrefixes: Array<"mission:" | "slice:"> = [];
  for (const t of flat) {
    if (t.startsWith(MISSION_TAG)) {
      const v = t.slice(MISSION_TAG.length).trim();
      if (!v) {
        if (!emptyPrefixes.includes(MISSION_TAG)) emptyPrefixes.push(MISSION_TAG);
      } else if (!missions.includes(v)) {
        missions.push(v);
      }
    } else if (t.startsWith(SLICE_TAG)) {
      const v = t.slice(SLICE_TAG.length).trim();
      if (!v) {
        if (!emptyPrefixes.includes(SLICE_TAG)) emptyPrefixes.push(SLICE_TAG);
      } else if (!slices.includes(v)) {
        slices.push(v);
      }
    }
  }
  const scopeTags: string[] = [];
  for (const raw of [
    ...missions.map((m) => `mission:${m}`),
    ...slices.map((s) => `slice:${s}`),
    ...emptyPrefixes,
  ]) {
    const safe = displayScopeTag(raw);
    if (safe && !scopeTags.includes(safe)) scopeTags.push(safe);
  }
  return { missions, slices, emptyPrefixes, scopeTags };
}

export function skippedCreateScopeAdvisory(tags: string[] | null | undefined): CreateScopeCheck | null {
  const { scopeTags } = parseCreateScopeTags(tags);
  return scopeTags.length > 0 ? { status: "skipped", tags: scopeTags } : null;
}

export function toCreateScopeAdvisory(check: CreateScopeCheck, context?: CreateScopeAdvisoryContext): CreateScopeAdvisory {
  let advisory: CreateScopeAdvisory;
  switch (check.status) {
    case "unresolved":
      advisory = { code: "unresolved_scope",
        message: `queue create scope check: ${displayScopeTag(check.tag) ?? check.tag} is unresolved (resolves to 0 directories); row was created.` };
      break;
    case "ambiguous":
      advisory = { code: "ambiguous_scope",
        message: `queue create scope check: ${displayScopeTag(check.tag) ?? check.tag} is ambiguous (resolves to ${check.count} directories, cannot uniquely resolve); row was created.` };
      break;
    case "empty":
      advisory = { code: "empty_scope",
        message: `queue create scope check: ${check.tag} has an empty value; row was created.` };
      break;
    case "conflict":
      advisory = { code: "conflicting_scope",
        message: `queue create scope check: conflicting scope tags (${displayScopeTags(check.tags).join(", ")}); row was created.` };
      break;
    case "unavailable": {
      const tags = displayScopeTags(check.tags).join(", ");
      const message = check.reason === "missing-mission"
        ? `queue create scope check unavailable (${tags}) without mission context: mission tag is missing; row was created.`
        : `queue create scope check unavailable (${tags}): could not run scope check on this host; row was created.`;
      advisory = { code: "scope_check_unavailable", message };
      break;
    }
    case "skipped":
      if (context?.delivery === "in-process") {
        advisory = { code: "scope_check_skipped",
          message: `queue ${context.verb} scope check skipped for self-id re-drive (${displayScopeTags(check.tags).join(", ")}); successor was accepted in process.` };
      } else if (context) {
        advisory = { code: "scope_check_skipped",
          message: `queue ${context.verb} scope check skipped for cross-host write (${displayScopeTags(check.tags).join(", ")}); row was forwarded.` };
      } else {
        advisory = { code: "scope_check_skipped",
          message: `queue create scope check skipped for cross-host write (${displayScopeTags(check.tags).join(", ")}); row was forwarded.` };
      }
      break;
    default: {
      const unreachable: never = check;
      return unreachable;
    }
  }
  if (!context) return advisory;

  const provenance = context.tagSource === "inherited"
    ? "requested effective scope tags were inherited from the source item"
    : context.tagSource === "explicit"
      ? "requested effective scope tags came from explicit tags supplied on this handoff"
      : "effective scope tag provenance is unknown";
  const message = advisory.message.replace(/^queue create/, `queue ${context.verb}`);
  return {
    ...advisory,
    message: `${message.slice(0, -1)}; ${provenance}.`,
  };
}

/**
 * Nonblocking post-create scope check (#2725). Distinguishes a completed check whose
 * mission/slice tag resolved to 0 or >1 directories from empty/conflicting scope tags
 * or a check that could not run because the catalogue, missions root, mission context,
 * or candidate SPEC metadata was unavailable.
 */
export function evaluateCreateScope(
  tags: string[] | null | undefined,
  resolveRoot: () => string | null,
): CreateScopeCheck | null {
  const { missions, slices, emptyPrefixes, scopeTags } = parseCreateScopeTags(tags);
  if (scopeTags.length === 0) return null;
  const unavailable = (reason?: "missing-mission", customTags = scopeTags): CreateScopeCheck => ({
    status: "unavailable",
    ...(reason ? { reason } : {}),
    tags: displayScopeTags(customTags),
  });

  let missionsRoot: string | null = null;
  try {
    missionsRoot = resolveRoot();
  } catch {
    missionsRoot = null;
  }
  if (!missionsRoot) return unavailable();

  try {
    fs.readdirSync(missionsRoot);
  } catch {
    return unavailable();
  }

  if (emptyPrefixes.length > 0) {
    return { status: "empty", tag: emptyPrefixes[0]! };
  }
  if (missions.length > 1) {
    return {
      status: "conflict",
      tags: displayScopeTags(missions.map((m) => `mission:${m}`)),
    };
  }
  if (slices.length > 1) {
    return {
      status: "conflict",
      tags: displayScopeTags(slices.map((s) => `slice:${s}`)),
    };
  }

  let resolvedMissionDir: string | null = null;
  if (missions.length === 1) {
    const missionTarget = missions[0]!;
    const missionTag = displayScopeTag(`mission:${missionTarget}`) ?? scopeTags[0]!;
    const missionCheck = inspectWorkNodeDirs(missionsRoot, missionTarget);
    if (!missionCheck.ok || missionCheck.incomplete) return unavailable();
    if (missionCheck.matches.length === 0) return { status: "unresolved", tag: missionTag, count: 0 };
    if (missionCheck.matches.length > 1) {
      return { status: "ambiguous", tag: missionTag, count: missionCheck.matches.length };
    }
    resolvedMissionDir = missionCheck.matches[0]!.dir;
  }

  if (slices.length === 1) {
    const sliceTarget = slices[0]!;
    const sliceTag = displayScopeTag(`slice:${sliceTarget}`) ?? scopeTags[0]!;
    if (!resolvedMissionDir) return unavailable("missing-mission", [sliceTag]);
    const slicesRoot = path.join(missionsRoot, resolvedMissionDir, "slices");
    const sliceCheck = inspectWorkNodeDirs(slicesRoot, sliceTarget);
    if (!sliceCheck.ok) {
      if (sliceCheck.code === "ENOENT" || sliceCheck.code === "ENOTDIR") {
        return { status: "unresolved", tag: sliceTag, count: 0 };
      }
      return unavailable();
    }
    if (sliceCheck.incomplete) return unavailable();
    if (sliceCheck.matches.length === 0) return { status: "unresolved", tag: sliceTag, count: 0 };
    if (sliceCheck.matches.length > 1) {
      return { status: "ambiguous", tag: sliceTag, count: sliceCheck.matches.length };
    }
  }

  return null;
}

interface Candidate {
  mission: string;
  slice: string;
  workNodePath: string;
  basis: string;
}

/** Resolve one typed row to a work node, or to the reason it could not be resolved. */
function resolveRow(
  missionsRoot: string | null,
  mission: string,
  slice: string,
): { ok: true; value: Candidate } | { ok: false; reason: string } {
  if (!missionsRoot) return { ok: false, reason: "no missions root configured" };
  const missionMatches = resolveWorkNodeDirs(missionsRoot, mission);
  if (missionMatches.length !== 1) {
    return {
      ok: false,
      reason: `mission ${mission} resolves to ${missionMatches.length} directories`,
    };
  }
  const missionMatch = missionMatches[0]!;

  const slicesRoot = path.join(missionsRoot, missionMatch.dir, "slices");
  const sliceMatches = resolveWorkNodeDirs(slicesRoot, slice);
  if (sliceMatches.length !== 1) {
    return { ok: false, reason: `slice ${slice} resolves to ${sliceMatches.length} directories` };
  }
  const sliceMatch = sliceMatches[0]!;

  return {
    ok: true,
    value: {
      mission,
      slice,
      workNodePath: path.join(slicesRoot, sliceMatch.dir),
      basis:
        `one typed in-progress work node; mission via ${describeMatch("mission", missionMatch.form)}, ` +
        `slice via ${describeMatch("slice", sliceMatch.form)}`,
    },
  };
}

export function deriveCurrentWork(
  rows: TaggedRow[],
  missionsRoot: MissionsRootResolver,
): CurrentWorkDerivation {
  const refuse = (currentWorkBasis: string): CurrentWorkDerivation => ({
    currentWork: null,
    currentWorkBasis,
  });

  if (!missionsRoot) return refuse("no missions root configured");

  const typed: { row: TaggedRow; mission: string; slice: string; qitemId?: string | null }[] = [];
  const conflicts: string[] = [];
  for (const r of rows) {
    if (r.state !== "in-progress") continue;
    const tags = r.tags ?? [];
    const missions = tagValues(tags, MISSION_TAG);
    const slices = tagValues(tags, SLICE_TAG);
    // A row missing either prefix is not a typed baton at all, so it is not this
    // derivation's business and never contributes a conflict.
    if (missions.length === 0 || slices.length === 0) continue;
    // Values are sorted for the message too, not just deduped: an order-dependent
    // explanation of an order-independence refusal would still be leaking array position.
    if (missions.length > 1) {
      conflicts.push(
        `${rowLabel(r.qitemId)} carries ${missions.length} distinct mission tags (${[...missions].sort().join(", ")})`,
      );
      continue;
    }
    if (slices.length > 1) {
      conflicts.push(
        `${rowLabel(r.qitemId)} carries ${slices.length} distinct slice tags (${[...slices].sort().join(", ")})`,
      );
      continue;
    }
    typed.push({ row: r, mission: missions[0]!, slice: slices[0]!, qitemId: r.qitemId });
  }

  // Conflicts outrank a usable sibling for the same reason an unresolved row does: the
  // seat's typed work is not unambiguous, and that is the whole precondition for answering.
  // This refuses even when the two values would resolve to one directory. Not because the
  // module could not check — resolveRow and the byPath dedupe below do exactly that across
  // rows — but because a single row naming its mission twice, differently, is MALFORMED,
  // and refusing malformed input is this module's job. Resolving it would be repairing a
  // caller's bad row on its behalf and calling the repair an answer.
  if (conflicts.length > 0) {
    return refuse(`conflicting typed tags: ${[...new Set(conflicts)].sort().join("; ")}`);
  }
  if (typed.length === 0) return refuse(NO_TYPED_IN_PROGRESS);

  // Resolve first, then count: different tag forms for one node must collapse to one node.
  const byPath = new Map<string, Candidate>();
  const failures: string[] = [];
  for (const { row, mission, slice, qitemId } of typed) {
    const root = resolveMissionsRoot(missionsRoot, row);
    const resolved = resolveRow(root.root, mission, slice);
    if (resolved.ok) {
      if (root.reason) resolved.value.basis += `; ${root.reason}`;
      if (!byPath.has(resolved.value.workNodePath)) {
        byPath.set(resolved.value.workNodePath, resolved.value);
      }
    } else {
      const reason = `${rowLabel(qitemId)} — ${[root.reason, resolved.reason].filter(Boolean).join("; ")}`;
      if (!failures.includes(reason)) failures.push(reason);
    }
  }

  // A typed row that did not resolve is UNKNOWN, never irrelevant. Answering from the rows
  // that happened to resolve would treat "I could not tell what this is" as "this does not
  // count" — the exact guess this derivation exists to refuse. Disclosing it in the basis
  // is not sufficient, because the consumer reads workNodePath and not the prose beside it.
  // So any resolution failure refuses outright, and the cross-form dedupe below is reached
  // only when EVERY typed row resolved.
  if (failures.length > 0) {
    return refuse(`typed work did not resolve: ${failures.join("; ")}`);
  }
  if (byPath.size > 1) {
    return refuse(`${byPath.size} distinct typed work nodes — refusing to guess`);
  }

  const only = [...byPath.values()][0];
  if (!only) return refuse("no typed in-progress work resolved to a work node");
  return { currentWork: only, currentWorkBasis: only.basis };
}

/**
 * OPR.0.7.0.12 — labelled work candidates, BESIDE the strict derivation above, never
 * loosening it. deriveCurrentWork answers "which one node is this seat's work" and refuses
 * anything short of certainty; this answers "what evidence does the queue hold", so the
 * refocus packet can show it and let the AGENT decide. Nothing here picks a winner:
 * candidates are evidence the agent may correct, and the absence of evidence is reported as
 * such rather than filled with the project root.
 *
 * - An in-progress row's own `mission:` tag (with or without `slice:`) is a direct candidate,
 *   labelled with that tag as its source. A tag that does not resolve on this host is named,
 *   never swapped for a same-named directory found some other way.
 * - An in-progress row with no mission tag offers its handoff ancestry: the nearest local
 *   ancestor's mission tag, as a labelled candidate. A retargeted handoff (new body, no tags)
 *   or an ancestor that is not on this host gives no assumed mission.
 * - Pending rows are possible next work; blocked rows are held work with their blocker and
 *   continuation. No order is implied between them. Each carries its own scope, resolved the
 *   same way, so with nothing in progress the trace can compare resolved directories, not names.
 * - A mission named only in body text is never evidence.
 */
export interface WorkCandidate {
  kind: "tag" | "ancestry";
  qitemId: string | null;
  /** The `project:` tags on the row the mission came from (the ancestor, for ancestry), sorted. */
  projects: string[];
  mission: string;
  slice: string | null;
  /** The slice node when the slice resolves, else the mission node; null when the mission does not. */
  workNodePath: string | null;
  intent: string | null;
  source: string;
  /** Why the tag did not fully resolve on this host, when it did not. */
  unresolved: string | null;
}

export interface WorkCandidates {
  missionsRoot: string | null;
  candidates: WorkCandidate[];
  /** In-progress rows whose work the queue cannot name. */
  unknown: Array<{ qitemId: string | null; summary: string | null; reason: string }>;
  /** `openrigNotice` marks the roster-ready notice when it names no mission. Other rows OpenRig sends can carry real
   *  work (for example, a relayed network request), so sender alone doesn't identify an informational notice. */
  next: Array<{ qitemId: string | null; summary: string | null; openrigNotice?: true } & RowScope>;
  held: Array<{ qitemId: string | null; summary: string | null; blockedOn: string | null; continuation: string | null; openrigNotice?: true } & RowScope>;
  /** Mission directories on this host, bounded, so an agent can name one without guessing. */
  missionsOnHost: string[];
  missionsOnHostTruncated: boolean;
  /** The seat's selected project's missions, under that project's own missions root. The whoami route adds it when it
   *  selects a healthy catalog project, so a seat whose project lives outside workspace.root can name one there. */
  projectMissions?: ProjectMissions;
}

/** A held or pending row's own scope: its tags, and the directories they resolve to through the row's project's
 *  missions root (resolveTagged, as for an in-progress tag candidate). */
export interface RowScope {
  /** The row's `mission:` tag values. Only a single one is resolved. */
  missions: string[];
  /** Its `slice:` tag, paired only when the row has exactly one mission and one slice tag. */
  slice: string | null;
  /** The resolved mission directory, or null. */
  missionPath: string | null;
  /** The resolved slice directory, or null. */
  slicePath: string | null;
  /** Why a mission or slice the row names did not resolve here; null when everything it names did. */
  unresolved: string | null;
  /** Why the row's tags were resolved under a root that stands in for its project's own (or the row names none, and the
   *  rig's project stands in) while another root could hold a mission of the same name
   *  (MissionsRootResolution.ambiguous); null otherwise, including when no catalogue is
   *  configured and the configured root is the only one. Kept even when the mission resolved there. */
  missionsRootFallback: string | null;
}

/** One project's mission directories, bounded as missionsOnHost is. */
export interface ProjectMissions {
  project: string;
  missionsRoot: string;
  names: string[];
  truncated: boolean;
}

interface CandidateRow extends TaggedRow {
  sourceSession?: string | null;
  summary?: string | null;
  body?: string | null;
  blockedOn?: string | null;
  handedOffFrom?: string | null;
  chainOfRecord?: string[] | null;
}

export interface WorkCandidateLookups {
  /** A row by id on this host, or null when it is not here (remote or removed). */
  getRow: (qitemId: string) => CandidateRow | null;
  /** The recorded park continuation of a blocked row, or null. */
  continuationOf: (qitemId: string) => string | null;
}

const MISSIONS_ON_HOST_LIMIT = 30;

/** A lineage id kept qualified by its sender because it maps to no row of that sender here (#4658 follow-up):
 *  `pushed:<host>:<id>` for a push, `pulled:<entry>:<id>` for a pull. */
const QUALIFIED_LINEAGE_ID = /^(?:pushed|pulled):[^:]+:./;

const BLOCK_SCALAR = new Set(["|", ">", "|-", ">-", "|+", ">+"]);

/**
 * The one-line `intent:` from SPEC.md frontmatter, read the way trace-to-root.py's `intent()`
 * reads it: a block scalar (`>-`, `|`, …) joins its indented lines with spaces, and wrapping
 * quotes are removed. parseFrontmatter is line-by-line and would return the indicator itself.
 */
export function frontmatterIntent(raw: string): string | null {
  const match = /^---\s*\n([\s\S]*?)\r?\n---(?:\s*\n|$)/.exec(raw);
  if (!match) return null;
  const lines = match[1]!.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const found = /^intent:\s*(.*)$/.exec(lines[index]!);
    if (!found) continue;
    const value = found[1]!.trim();
    if (BLOCK_SCALAR.has(value)) {
      const block: string[] = [];
      for (const later of lines.slice(index + 1)) {
        if (later && !/^\s/.test(later)) break;
        if (later.trim()) block.push(later.trim());
      }
      return block.join(" ") || null;
    }
    if (value.length >= 2 && value[0] === value.at(-1) && (value[0] === '"' || value[0] === "'")) {
      if (value[0] === '"') {
        try { return JSON.parse(value) as string; } catch { /* fall through to a plain strip */ }
      }
      return value.slice(1, -1) || null;
    }
    return value || null;
  }
  return null;
}

function readIntent(nodePath: string): string | null {
  try {
    return frontmatterIntent(fs.readFileSync(path.join(nodePath, "SPEC.md"), "utf8"));
  } catch {
    return null;
  }
}

function resolveTagged(missionsRoot: string | null, mission: string, slice: string | null):
  Pick<WorkCandidate, "workNodePath" | "intent" | "unresolved"> {
  if (!missionsRoot) return { workNodePath: null, intent: null, unresolved: "no missions root configured" };
  const missions = resolveWorkNodeDirs(missionsRoot, mission);
  if (missions.length !== 1) {
    return { workNodePath: null, intent: null,
      unresolved: `mission ${mission} resolves to ${missions.length} directories on this host` };
  }
  const missionPath = path.join(missionsRoot, missions[0]!.dir);
  if (!slice) return { workNodePath: missionPath, intent: readIntent(missionPath), unresolved: null };
  const slicesRoot = path.join(missionPath, "slices");
  const slices = resolveWorkNodeDirs(slicesRoot, slice);
  if (slices.length !== 1) {
    // The mission is the slice's own parent, not a substitute: its intent is still the work's.
    return { workNodePath: missionPath, intent: readIntent(missionPath),
      unresolved: `slice ${slice} resolves to ${slices.length} directories under ${missions[0]!.dir}` };
  }
  const slicePath = path.join(slicesRoot, slices[0]!.dir);
  return { workNodePath: slicePath, intent: readIntent(slicePath), unresolved: null };
}

function listMissions(missionsRoot: string | null): { names: string[]; truncated: boolean } {
  if (!missionsRoot) return { names: [], truncated: false };
  try {
    const names = fs.readdirSync(missionsRoot, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && fs.existsSync(path.join(missionsRoot, entry.name, "SPEC.md")))
      .map(entry => entry.name)
      .sort();
    return { names: names.slice(0, MISSIONS_ON_HOST_LIMIT), truncated: names.length > MISSIONS_ON_HOST_LIMIT };
  } catch {
    return { names: [], truncated: false };
  }
}

/** A project's missions as the work packet lists them, read from the missions root its catalog entry resolves. */
export function listProjectMissions(project: string, missionsRoot: string): ProjectMissions {
  return { project, missionsRoot, ...listMissions(missionsRoot) };
}

const SUMMARY_FROM_BODY_CHARS = 240;

/** A held or pending row's summary, or when it has none, its body's first line with a word in it (a leading Markdown
 *  heading, quote or list marker dropped), bounded: the row still gets a label someone can recognise. */
function summaryOf(row: CandidateRow): string | null {
  if (row.summary?.trim()) return row.summary;
  return queueLabelLine(row.body, SUMMARY_FROM_BODY_CHARS, true) || null;
}

/** A held or pending row's scope, resolved as an in-progress tag candidate is. Rows sharing a scope resolve it once. */
function scopeOf(row: CandidateRow, missionsRoot: MissionsRootResolver, resolvedScopes: Map<string, RowScope>): RowScope {
  const tags = row.tags ?? [];
  const missions = tagValues(tags, MISSION_TAG);
  const slices = tagValues(tags, SLICE_TAG);
  const slice = missions.length === 1 && slices.length === 1 ? slices[0]! : null;
  const scope: RowScope = { missions, slice, missionPath: null, slicePath: null, unresolved: null, missionsRootFallback: null };
  if (missions.length === 0) return scope;
  if (missions.length > 1) return { ...scope, unresolved: `${missions.length} mission tags; none is resolved on its own` };
  const root = resolveMissionsRoot(missionsRoot, row);
  const key = JSON.stringify([root.root, root.reason, root.ambiguous === true, missions[0], slice]);
  const known = resolvedScopes.get(key);
  if (known) return known;
  const resolved = resolveTagged(root.root, missions[0]!, slice);
  // resolveTagged names the deepest node it resolved, and a slice's directory is <mission>/slices/<slice>.
  const slicePath = slice && !resolved.unresolved ? resolved.workNodePath : null;
  const result: RowScope = { ...scope,
    missionPath: slicePath ? path.dirname(path.dirname(slicePath)) : resolved.workNodePath,
    slicePath,
    unresolved: resolved.unresolved,
    missionsRootFallback: root.ambiguous ? root.reason ?? "another root could hold a mission of the same name" : null };
  resolvedScopes.set(key, result);
  return result;
}

export function deriveWorkCandidates(
  rows: CandidateRow[],
  missionsRoot: MissionsRootResolver,
  lookups: WorkCandidateLookups,
  defaultMissionsRoot: string | null = typeof missionsRoot === "string" ? missionsRoot : null,
): WorkCandidates {
  const candidates: WorkCandidate[] = [];
  const unknown: WorkCandidates["unknown"] = [];
  const next: WorkCandidates["next"] = [];
  const held: WorkCandidates["held"] = [];
  const resolvedScopes = new Map<string, RowScope>();
  const seen = new Set<string>();
  const add = (candidate: WorkCandidate) => {
    const key = `${candidate.kind}|${candidate.projects.join(",")}|${candidate.mission}|${candidate.slice ?? ""}|${candidate.workNodePath ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(candidate);
  };

  for (const row of rows) {
    const tags = row.tags ?? [];
    const missions = tagValues(tags, MISSION_TAG);
    const qitemId = row.qitemId ?? null;
    const summary = row.summary ?? null;
    // The roster notice is information about the team, not work. Reuse its existing identity predicate; the daemon
    // also sends real work on behalf of other actors, which must still participate in the mission choice.
    const notice = missions.length === 0 && isRosterReadyNotice({ qitem_id: qitemId ?? "", source_session: row.sourceSession ?? "" })
      ? { openrigNotice: true as const } : {};
    if (row.state === "pending") {
      next.push({ qitemId, summary: summaryOf(row), ...notice, ...scopeOf(row, missionsRoot, resolvedScopes) });
      continue;
    }
    if (row.state === "blocked") {
      held.push({ qitemId, summary: summaryOf(row), blockedOn: row.blockedOn ?? null,
        continuation: qitemId ? lookups.continuationOf(qitemId) : null, ...notice, ...scopeOf(row, missionsRoot, resolvedScopes) });
      continue;
    }
    if (row.state !== "in-progress") continue;

    if (missions.length > 0) {
      const slices = tagValues(tags, SLICE_TAG);
      // One slice tag belongs to its mission; anything else is shown without a slice rather
      // than paired by array position.
      const slice = missions.length === 1 && slices.length === 1 ? slices[0]! : null;
      const projects = tagValues(tags, PROJECT_TAG).sort();
      for (const mission of [...missions].sort()) {
        const root = resolveMissionsRoot(missionsRoot, row);
        const resolved = resolveTagged(root.root, mission, slice);
        add({ kind: "tag", qitemId, projects, mission, slice,
          ...resolved,
          source: `tag mission:${mission}${slice ? ` + slice:${slice}` : ""} on ${rowLabel(qitemId)}${root.reason ? `; ${root.reason}` : ""}` });
      }
      continue;
    }

    // No mission tag: handoff ancestry is a lead, not truth.
    const ancestry = [...(row.chainOfRecord ?? [])].reverse();
    if (row.handedOffFrom && !ancestry.includes(row.handedOffFrom)) ancestry.unshift(row.handedOffFrom);
    if (ancestry.length === 0) {
      unknown.push({ qitemId, summary, reason: "no mission tag and no handoff ancestry" });
      continue;
    }
    let found = false;
    for (const ancestorId of ancestry) {
      // A lineage id kept qualified by its sender (routes/queue.ts) is also a valid local queue id; it is never the
      // local row created with the same id. A row's own handoff link names a local row.
      if (ancestorId !== row.handedOffFrom && QUALIFIED_LINEAGE_ID.test(ancestorId)) {
        unknown.push({ qitemId, summary,
          reason: `handoff ancestor ${ancestorId} is a qualified lineage id, not a local row here; no mission assumed` });
        found = true;
        break;
      }
      const ancestor = lookups.getRow(ancestorId);
      if (!ancestor) {
        unknown.push({ qitemId, summary,
          reason: `handoff ancestor ${ancestorId} is not on this host (remote or removed); no mission assumed` });
        found = true;
        break;
      }
      const ancestorMissions = tagValues(ancestor.tags ?? [], MISSION_TAG);
      if (ancestorMissions.length === 0) continue;
      if ((row.tags ?? []).length === 0 && (row.body ?? "") !== (ancestor.body ?? "")) {
        unknown.push({ qitemId, summary,
          reason: `retargeted handoff from ${ancestorId} (new body, no tags); no mission assumed` });
        found = true;
        break;
      }
      const ancestorProjects = tagValues(ancestor.tags ?? [], PROJECT_TAG).sort();
      for (const mission of [...ancestorMissions].sort()) {
        const root = resolveMissionsRoot(missionsRoot, ancestor);
        const resolved = resolveTagged(root.root, mission, null);
        add({ kind: "ancestry", qitemId, projects: ancestorProjects, mission, slice: null,
          ...resolved,
          source: `handoff ancestor ${ancestorId} carries mission:${mission}; ${rowLabel(qitemId)} itself is untagged${root.reason ? `; ${root.reason}` : ""}` });
      }
      found = true;
      break;
    }
    if (!found) unknown.push({ qitemId, summary, reason: "no handoff ancestor carries a mission tag" });
  }

  const listed = listMissions(defaultMissionsRoot);
  return { missionsRoot: defaultMissionsRoot, candidates, unknown, next, held,
    missionsOnHost: listed.names, missionsOnHostTruncated: listed.truncated };
}

/**
 * What plain `queue whoami` shows when the strict derivation names no current work but the
 * seat holds in-progress rows: every candidate those rows point at, each with its project,
 * mission, slice, folder and source row, and an instruction to choose. Nothing here picks one;
 * the agent does. A count alone ("2 distinct typed work nodes") is not enough to choose from.
 * Null when there is nothing to choose between: a settled current work node, or no
 * in-progress rows.
 */
export interface CurrentWorkChoice {
  instruction: string;
  candidates: WorkCandidate[];
  /** In-progress rows whose work the queue cannot name. */
  unknown: WorkCandidates["unknown"];
}

export const CURRENT_WORK_CHOICE_INSTRUCTION =
  "OpenRig did not choose your current work. Choose the candidate your actual work belongs to; " +
  "each names its project, mission, slice, folder and the row it came from (rig queue show <qitemId>).";

export function deriveCurrentWorkChoice(
  derivation: CurrentWorkDerivation,
  rows: CandidateRow[],
  missionsRoot: MissionsRootResolver,
  lookups: WorkCandidateLookups,
  defaultMissionsRoot: string | null = typeof missionsRoot === "string" ? missionsRoot : null,
): CurrentWorkChoice | null {
  if (derivation.currentWork) return null;
  const inProgress = rows.filter((row) => row.state === "in-progress");
  if (inProgress.length === 0) return null;
  const { candidates, unknown } = deriveWorkCandidates(inProgress, missionsRoot, lookups, defaultMissionsRoot);
  return { instruction: CURRENT_WORK_CHOICE_INSTRUCTION, candidates, unknown };
}
