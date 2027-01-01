import { belongsToProject } from "../workspace/project-catalog.js";
import type { CatalogMissionsRoots } from "../workspace/project-read.js";
// Slice Story View v0 — slice indexer.
//
// Reads slice folders from a configured filesystem root. The default
// workspace contract is `workspace/missions/<mission>/slices/<slice>`;
// explicitly configured flat roots (`workspace/slices/<slice>`) remain
// supported for compatibility. The indexer parses each slice's
// frontmatter + acceptance section markers and exposes a
// normalized Slice record stitched against already-shipped tables
// (queue_items, queue_transitions, mission_control_actions) and
// dogfood-evidence directories.
//
// MVP context: single-developer, single-user, single-host. v0 uses the
// slice folder as the navigable entity. NO new SQLite migrations, NO new
// event types: read-only projection over existing data + the filesystem.

import * as fs from "node:fs";
import * as path from "node:path";
import type Database from "better-sqlite3";
import { parseScopeTags } from "./qitem-membership.js";
import { AsciiLiteralMatcher } from "./ascii-literal-matcher.js";
import { cooperativeReadFile, readRowsCooperatively } from "../execution-candidate-reader.js";
import { NODE_FILE_PRECEDENCE, resolveNodeFile, withSpecFirst } from "../scope/node-file.js";
import { readLegacyMissionStatus } from "../scope/mission-frontmatter.js";
import { runSyncSite } from "../sync-site-wrap.js";

export type SliceStatus = "active" | "done" | "closed" | "blocked" | "draft";

const QUEUE_COUNT_STATES = [
  "pending",
  "in-progress",
  "done",
  "blocked",
  "failed",
  "denied",
  "canceled",
  "handed-off",
] as const;

export type ObservedQueueState = (typeof QUEUE_COUNT_STATES)[number];
/** State totals for GET /api/slices. A row contributes only when its tags
 * resolve to one physical slice with a known project and mission.
 */
export type SliceQueueCounts = Record<ObservedQueueState, number>;

const KNOWN_QUEUE_STATES = new Set<string>(QUEUE_COUNT_STATES);

/** Queue-derived state (#2729) for `GET /api/slices`, read beside the authored
 *  `status` and never stored. Order of precedence among open rows is
 *  blocked, then in-progress, then pending. `idle` means matched rows exist
 *  and none is open; it does not say nobody is working on the slice. `none`
 *  means no row matched. `unknown` means the counts could not be read, and is
 *  never reported as `idle` or `none`.
 */
export const SLICE_QUEUE_DERIVED_STATES = ["blocked", "in-progress", "pending", "idle", "none", "unknown"] as const;
export type SliceQueueDerivedState = (typeof SLICE_QUEUE_DERIVED_STATES)[number];

/** Derive the queue state from observed counts. `null` or absent counts are `unknown`. */
export function deriveSliceQueueState(counts: SliceQueueCounts | null | undefined): SliceQueueDerivedState {
  if (!counts) return "unknown";
  if (counts.blocked > 0) return "blocked";
  if (counts["in-progress"] > 0) return "in-progress";
  if (counts.pending > 0) return "pending";
  for (const state of QUEUE_COUNT_STATES) {
    if (counts[state] > 0) return "idle";
  }
  return "none";
}

function zeroQueueCounts(): SliceQueueCounts {
  return {
    pending: 0,
    "in-progress": 0,
    done: 0,
    blocked: 0,
    failed: 0,
    denied: 0,
    canceled: 0,
    "handed-off": 0,
  };
}

type PhysicalPathResolution =
  | { ok: true; path: string }
  | { ok: false; missing: boolean; error: unknown };

/** Physical path for queue-count keys. A symlinked root without `..` keeps its alias spelling,
 *  and its target can itself contain `..` after another symlink, so use the native realpath. */
function resolveCanonicalPhysicalPath(absPath: string): PhysicalPathResolution {
  try {
    return { ok: true, path: fs.realpathSync.native(absPath) };
  } catch (err) {
    return { ok: false, missing: (err as NodeJS.ErrnoException).code === "ENOENT", error: err };
  }
}

function canonicalPhysicalPath(absPath: string): string | null {
  const resolved = resolveCanonicalPhysicalPath(absPath);
  return resolved.ok ? resolved.path : null;
}

export type ConfiguredRootResolution = {
  identity: string;
  physicalPath: string | null;
  status: "ok" | "missing" | "unreadable";
  captureError?: unknown;
};

/** The absolute identity and physical path of a configured root, used for the walk, the
 *  duplicate check, project ownership, readiness, and every published path. A relative
 *  spelling is made absolute from the working directory. The kernel applies a `..` component
 *  to the directory a symlink points at, but `path.resolve` removes it from the text first,
 *  so `/work/link/../missions` and `/work/missions` can be two directories. Every configured
 *  root is resolved once with `fs.realpathSync.native`: a `..` root takes the resolved
 *  physical path as its identity, while a root without `..` keeps its normalized spelling as
 *  its identity alongside the captured physical path. If resolution fails, its spelling is
 *  retained only as identity metadata while its status marks it missing (`ENOENT`) or
 *  unreadable so walks, route ownership, and project readiness never re-resolve or walk an
 *  unresolved root during the same operation. */
function resolveConfiguredRoot(root: string): ConfiguredRootResolution {
  if (root.length === 0) {
    return {
      identity: root,
      physicalPath: null,
      status: "missing",
      captureError: Object.assign(new Error("ENOENT: no such file or directory, scandir ''"), { code: "ENOENT" }),
    };
  }
  const absolute = path.isAbsolute(root) ? root : process.cwd() + path.sep + root;
  const hasDotDot = absolute.split(/[\\/]+/).includes("..");
  const lookupPath = hasDotDot ? absolute : path.resolve(absolute);
  const resolved = resolveCanonicalPhysicalPath(lookupPath);
  if (!resolved.ok) {
    return {
      identity: lookupPath,
      physicalPath: null,
      status: resolved.missing ? "missing" : "unreadable",
      captureError: resolved.error,
    };
  }
  return {
    identity: hasDotDot ? resolved.path : lookupPath,
    physicalPath: resolved.path,
    status: "ok",
  };
}

function parseTypedQueueScope(rawTags: string | null | undefined): {
  projects: Set<string>;
  missions: Set<string>;
  slices: Set<string>;
} | null {
  if (rawTags == null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawTags);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const projects = new Set<string>();
  const missions = new Set<string>();
  const slices = new Set<string>();
  for (const element of parsed) {
    if (typeof element !== "string") continue;
    for (const rawToken of element.split(",")) {
      const token = rawToken.trim();
      if (token.startsWith("project:")) {
        const value = token.slice("project:".length);
        if (value) projects.add(value);
      } else if (token.startsWith("mission:")) {
        const value = token.slice("mission:".length);
        if (value) missions.add(value);
      } else if (token.startsWith("slice:")) {
        const value = token.slice("slice:".length);
        if (value) slices.add(value);
      }
    }
  }
  return { projects, missions, slices };
}

export interface SliceQitemRef {
  qitemId: string;
  state: string;
  sourceSession: string;
  destinationSession: string;
  tier: string | null;
  tsUpdated: string;
}

export interface SliceProofPacket {
  /** Directory name under the dogfood-evidence root. */
  dirName: string;
  /** Absolute path on disk. */
  absPath: string;
  /** Markdown file paths (relative to dirName). Latest-first by mtime. */
  markdownFiles: string[];
  /** Inline-renderable image paths (relative to dirName). */
  screenshots: string[];
  /** Video file paths (relative to dirName). Empty array if QA hasn't captured one yet. */
  videos: string[];
  /** Trace zip paths (relative to dirName). */
  traces: string[];
  /** mtime of the directory (ISO string). */
  mtime: string;
}

/** V0.3.1 slice 13 walk-item 7 — `workflow_spec: <name>@<version>`
 *  frontmatter declaration. When set, the Topology tab projects a
 *  spec graph from this declaration via WorkflowSpecCache.getByName-
 *  Version + projectSpecGraph, even when no live workflow_instance
 *  is bound. Null when the field is absent or malformed. */
export interface WorkflowSpecRef {
  name: string;
  version: string;
}

export interface SliceRecord {
  /** Folder name (canonical id). */
  name: string;
  /** Mission folder id when discovered under missions/<mission>/slices/<slice>. */
  missionId: string | null;
  /** Absolute filesystem path of the slice folder. */
  slicePath: string;
  /** Display name from frontmatter or first H1; falls back to name. */
  displayName: string;
  /** Optional rail-item code (PL-005, PL-019, etc.) parsed from frontmatter. */
  railItem: string | null;
  /** Mapped status from frontmatter status field. */
  status: SliceStatus;
  /** Raw status string from frontmatter (for debugging). */
  rawStatus: string | null;
  /** Joined qitem ids from queue_items matched by frontmatter rail-item or slice-name body. */
  qitemIds: string[];
  /** Commit refs parsed from frontmatter (phase-X-shipped-commits, target-commit, etc.). */
  commitRefs: string[];
  /** Latest matching dogfood-evidence directory (or null). */
  proofPacket: SliceProofPacket | null;
  /** Max of slice folder mtimes + matched qitem ts_updated values. */
  lastActivityAt: string | null;
  /** Sources cited in frontmatter (e.g. PRDs, planner-briefs). */
  files: string[];
  /** Parsed `workflow_spec: <name>@<version>` frontmatter declaration; null when absent or malformed. */
  workflowSpec: WorkflowSpecRef | null;
}

export interface SliceListEntry {
  name: string;
  missionId: string | null;
  displayName: string;
  railItem: string | null;
  /** Mirrors SliceRecord.workflowSpec; null when absent or malformed. */
  workflowSpec: WorkflowSpecRef | null;
  status: SliceStatus;
  rawStatus: string | null;
  /** OPR.0.3.2.17 — frontmatter `description` / `summary` from the
   *  slice's primary doc (README/IMPLEMENTATION-PRD/PROGRESS). Used by
   *  the storytelling adapter as the ConceptCard.oneLiner for
   *  `rawStatus === "candidate"` slices. null when absent. */
  description: string | null;
  /** Existing legacy display-membership count; separate from state totals. */
  qitemCount: number;
  /** Added by GET /api/slices as fresh state totals; null when scope or physical-candidate discovery is unresolved. */
  queueCounts?: SliceQueueCounts | null;
  hasProofPacket: boolean;
  lastActivityAt: string | null;
  /** PL-007 — absolute filesystem path of the slice folder. UI resolves
   *  workspace kind by matching this against RigSpec.workspace.repos[].path
   *  / knowledgeRoot. Always populated by toListEntry. */
  slicePath: string;
}

export interface SliceIndexerOpts {
  projectId?: string;
  /** Former ids the project declares (#3261): rows tagged with one still belong to `projectId`. */
  projectAliases?: readonly string[];
  missionId?: string;
  /** Root directory containing slice folders. */
  slicesRoot: string;
  /** Additional compatible roots to scan after the primary root. */
  additionalSliceRoots?: string[];
  /** Catalogued projects' missions roots (#3553). Carried for terminal mission/slice view index contexts only; the indexer's own listing keeps using `slicesRoot` + `additionalSliceRoots`.
   * When a getter is given, the roots are re-read on every access, so a project added after daemon start joins terminal scope resolution without a restart.
   * The getter also names the roots it couldn't read, so a scope that may live there reads as unavailable, not gone. */
  catalogMissionsRoots?: readonly string[] | (() => CatalogMissionsRoots);
  /** Root directory containing dogfood-evidence directories. */
  dogfoodEvidenceRoot: string | null;
  /** SQLite handle for read-only joins to queue_items + transitions + actions. */
  db: Database.Database;
  /** Cache TTL in milliseconds. Default 60_000 (60s) — re-walks on next request after expiry. */
  cacheTtlMs?: number;
}

interface CachedListing {
  entries: SliceListEntry[];
  physicalPathsBySlicePath: ReadonlyMap<string, string>;
  rootsKey: string;
  expiresAt: number;
}

interface CachedSlice {
  record: SliceRecord;
  expiresAt: number;
}

/** Which slice a frontmatter id names. An id counts only when exactly one slice
 *  location declares it and no directory is named the same, so a copied SPEC or a
 *  second mission's slice can never pull rows into another slice. */
interface SliceIdAliases {
  nameById: Map<string, string>;
  idByName: Map<string, string>;
  rootsKey: string;
  expiresAt: number;
}

interface MissionIdAliases extends SliceIdAliases {
  idByPath: Map<string, string>;
}

interface SliceLocation {
  name: string;
  missionId: string | null;
  slicePath: string;
  physicalSlicePath: string;
}

/** the per-generation batch membership index. Replaces the
 *  per-slice queue_items scans (353 tier-1 wildcard+ORDER-BY scans + up to 3
 *  body-LIKE scans per zero-typed slice = ~10s cold at host scale,
 *  synchronously blocking the event loop) with TWO streamed scans per
 *  generation. Semantics are byte-equivalent to the per-slice path and are
 *  pinned by test: typed-authoritative gating (VM-004), per-slice 500
 *  confirmed cap in ts_created DESC/qitem_id DESC order, term-first fallback
 *  assembly, SQL-LIKE ASCII-only case folding, %/_ wildcards spanning
 *  newline, and the per-term 500 cap. Schema shape is INSPECTED up front:
 *  queue_items absent => a structurally empty index that is
 *  still published with its location metadata; the tags column absent => the
 *  typed scan is skipped and the body-only fallback is used; and any PRAGMA /
 *  typed / fallback EXECUTION failure propagates to the caller rather than
 *  being degraded or cached. */
interface MembershipIndex {
  /** slice name -> CONFIRMED typed qitem ids (scan order = ts DESC, id DESC; capped 500/slice). */
  typedBySlice: Map<string, string[]>;
  /** slice name -> its eligible fallback terms in authored precedence order. */
  fallbackTermsBySlice: Map<string, string[]>;
  /** fallback term -> qitem ids in row (rowid) order, capped 500/term. */
  fallbackByTerm: Map<string, string[]>;
  /** location names the index was built from — a get() on a folder created
   *  mid-operation (not in this set) forces a rebuild so fresh folders
   *  resolve membership exactly like the per-slice path did. */
  knownSlices: Set<string>;
}

type TypedMembershipRow = { qitem_id: string; tags: string | null };
type FallbackMembershipRow = { qitem_id: string; body: string; tags?: string | null };
/** The rows one membership build asks for next. A fallback scan's rows arrive in rowid-ordered batches, then null. */
type MembershipScan = { kind: "typed" } | { kind: "fallback"; tagsColumnPresent: boolean };
type MembershipBuild = Generator<MembershipScan, MembershipIndex, Iterable<TypedMembershipRow> | Iterable<FallbackMembershipRow> | null>;

const TYPED_MEMBERSHIP_SQL = `SELECT qitem_id, tags FROM queue_items WHERE tags LIKE '%slice:%' ORDER BY ts_created DESC, qitem_id DESC`;
const FALLBACK_MEMBERSHIP_SQL = `SELECT qitem_id, body, tags FROM queue_items`;
const FALLBACK_BODY_MEMBERSHIP_SQL = `SELECT qitem_id, body FROM queue_items`;
// The same scans one rowid window at a time, for readRowsCooperatively. The typed window carries ts_created so the
// rows can be put in TYPED_MEMBERSHIP_SQL's order afterwards.
const WINDOW = `queue_items.rowid > ? AND queue_items.rowid <= ?`;
const TYPED_MEMBERSHIP_WINDOW_SQL = `SELECT qitem_id, tags, ts_created FROM queue_items WHERE ${WINDOW} AND tags LIKE '%slice:%'`;
const FALLBACK_MEMBERSHIP_WINDOW_SQL = `SELECT qitem_id, body, tags FROM queue_items WHERE ${WINDOW}`;
const FALLBACK_BODY_MEMBERSHIP_WINDOW_SQL = `SELECT qitem_id, body FROM queue_items WHERE ${WINDOW}`;

/** SQLite's ascending order for one column value: NULL, then numbers, then text by its UTF-8 bytes (BINARY), then
 *  blobs by their bytes. Nothing is allocated per comparison: the typed sort makes O(n log n) of them. */
function compareSqliteValues(a: unknown, b: unknown): number {
  const rank = (v: unknown) => v === null || v === undefined ? 0 : typeof v === "number" || typeof v === "bigint" ? 1 : typeof v === "string" ? 2 : 3;
  const ra = rank(a), rb = rank(b);
  if (ra !== rb) return ra - rb;
  if (ra === 0) return 0;
  if (ra === 1) return (a as number) < (b as number) ? -1 : (a as number) > (b as number) ? 1 : 0;
  if (ra === 2) return compareUtf8(a as string, b as string);
  return Buffer.compare(a as Buffer, b as Buffer);
}

/** Two strings in the order of their UTF-8 bytes, which is code point order. UTF-16 unit order differs only where a
 *  surrogate (U+D800-DFFF, half of a code point above U+FFFF) meets a unit in U+E000-FFFF: moving surrogates above
 *  that range at the first differing unit gives code point order. */
function compareUtf8(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    let x = a.charCodeAt(i), y = b.charCodeAt(i);
    if (x === y) continue;
    if (x >= 0xd800 && y >= 0xd800) {
      x = x >= 0xe000 ? x - 0x800 : x + 0x2000;
      y = y >= 0xe000 ? y - 0x800 : y + 0x2000;
    }
    return x - y;
  }
  return a.length - b.length;
}

/** Puts windowed typed rows in TYPED_MEMBERSHIP_SQL's order: ts_created DESC, then qitem_id DESC. */
function inTypedMembershipOrder(rows: Array<TypedMembershipRow & { ts_created: unknown }>): TypedMembershipRow[] {
  return rows.sort((a, b) => compareSqliteValues(b.ts_created, a.ts_created) || compareSqliteValues(b.qitem_id, a.qitem_id));
}

function sameServedScope(a: Set<string> | null, b: Set<string> | null): boolean {
  if (a === null || b === null) return a === b;
  return a.size === b.size && [...a].every((name) => b.has(name));
}

// --- SQL-LIKE-equivalent matching -------------------------
// SQLite LIKE semantics, replicated byte-for-byte (test-pinned):
//   - ASCII-ONLY case folding (A-Z <-> a-z; æ vs Æ do NOT fold),
//   - `%` matches any run and `_` exactly ONE CHARACTER (code point) — both
//     spanning newlines and astral chars (a surrogate pair is one `_`), so
//     the translated regexes MUST compile with the `su` flags
//     (LIKE_REGEXP_FLAGS below): dotAll for newline, `u` for code-point
//     stepping. A [\s\S] translation would count UTF-16 code units and
//     miss e.g. `a😀b` against `%a_b%` (guard blocker pin).
//   - every other byte is literal (regex specials escaped).

/** The one flag set every translated LIKE regex compiles with. */
const LIKE_REGEXP_FLAGS = "su";

/** Lowercase ASCII A-Z only — never Unicode (SQLite LIKE's fold). */
function asciiFold(s: string): string {
  return s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

/** SQLite LIKE stops matching at the first raw U+0000 in
 *  the haystack (guard-reproduced against the parent per-slice SQL; a NUL
 *  is production-reachable via POST /api/queue/create JSON bodies). Apply
 *  BEFORE asciiFold/prefilter/confirm so a term occurring only after a NUL
 *  never matches, exactly like the parent. */
function sqliteVisiblePrefix(s: string): string {
  const i = s.indexOf("\u0000");
  return i === -1 ? s : s.slice(0, i);
}

/** Translate a run of LIKE-pattern characters (%/_ wildcards, everything
 *  else literal with regex specials escaped). No anchors — callers add
 *  them only where LIKE full-match semantics diverge from contains. */
function likePatternBodyToRegExpSource(patternBody: string): string {
  let out = "";
  for (const ch of patternBody) {
    if (ch === "%") out += ".*";
    else if (ch === "_") out += ".";
    else out += ch.replace(/[.*+?^${}()|[\]\\]/, "\\$&");
  }
  return out;
}

/** pattern-side facet — translate the FULL bound LIKE
 *  pattern for one fallback term, exactly as the parent SQL saw it:
 *  build `%<term>%` and truncate THE PATTERN at the first U+0000 (SQLite
 *  truncates patterns too — a NUL inside the term LOSES the trailing
 *  wildcard, leaving an end-anchored `%prefix`).
 *  - Untruncated pattern (the overwhelmingly common no-NUL case):
 *    `%term%` is exactly a contains-match, so the term translates
 *    UNANCHORED (an anchored `^.*x.*$` form measured a ~80x benchmark
 *    regression: every non-matching row pays a greedy scan per branch).
 *    The membership scan answers plain ASCII literals with
 *    AsciiLiteralMatcher instead; this translation serves the rest.
 *  - Truncated pattern: LIKE full-match semantics now matter (the lost
 *    trailing `%` end-anchors the remainder), so translate the truncated
 *    pattern verbatim and anchor `^...$`.
 *  Compile with LIKE_REGEXP_FLAGS. */
function likeBoundPatternToRegExpSource(term: string): string {
  const bound = `%${term}%`;
  const pattern = sqliteVisiblePrefix(bound);
  if (pattern === bound) {
    return likePatternBodyToRegExpSource(asciiFold(term));
  }
  return "^" + likePatternBodyToRegExpSource(asciiFold(pattern)) + "$";
}

const FRONTMATTER_DELIM = "---";
const DEFAULT_CACHE_TTL_MS = 60_000;

const STATUS_TO_BUCKET: Record<string, SliceStatus> = {
  active: "active",
  "in-flight": "active",
  ratified: "active",
  "draft-pending-orch-ratification": "draft",
  draft: "draft",
  // VM-005 (release-0.4.7): the scaffold-template frontmatter status TOKEN —
  // a fresh `rig scope` slice is honestly a draft, not active (it previously
  // fell through to mapStatus's terminal default). Distinct grammar from the
  // scaffold-placeholder twin modules, which classify bracket-wrapped body
  // TEXT — a cousin of, not a home for, this frontmatter token literal.
  placeholder: "draft",
  done: "done",
  shipped: "done",
  promoted: "done",
  closed: "done",
  "closed-wontfix": "closed",
  "closed-deferred": "closed",
  "closed-superseded": "closed",
  "closed-stale": "closed",
  blocked: "blocked",
  "parked-with-evidence": "blocked",
};

/** The bucket a slice's frontmatter `status:` word falls in, as `GET /api/slices` reports it (sdlc-conventions.md A2). */
export function sliceStatusBucket(raw: string | undefined): SliceStatus {
  if (!raw) return "draft";
  const normalized = raw.toLowerCase().trim();
  if (STATUS_TO_BUCKET[normalized]) return STATUS_TO_BUCKET[normalized];
  // Heuristic fallbacks.
  if (normalized.includes("done") || normalized.includes("ship") || normalized.includes("close")) return "done";
  if (normalized.includes("block") || normalized.includes("park")) return "blocked";
  if (normalized.includes("draft") || normalized.includes("pending")) return "draft";
  return "active";
}

export type QueueCountRow = { state: string; tags: string | null };
const QUEUE_COUNT_SQL = `SELECT state, tags FROM queue_items WHERE tags LIKE '%slice:%'`;
// The same rows one rowid window at a time, for readRowsCooperatively. The count is per row, so their order is free.
const QUEUE_COUNT_WINDOW_SQL = `SELECT state, tags FROM queue_items WHERE queue_items.rowid > ? AND queue_items.rowid <= ? AND tags LIKE '%slice:%'`;

export class SliceIndexer {
  readonly projectId?: string;
  /** `projectId` and its declared former ids: the tags this indexer's project membership accepts. */
  readonly projectIds: readonly string[];
  readonly missionId?: string;
  private readonly configuredSlicesRoot: string;
  private readonly configuredAdditionalSliceRoots: string[];
  private resolvedRootsForOperation: ConfiguredRootResolution[] | null = null;
  readonly dogfoodEvidenceRoot: string | null;
  /** Workflows in Spec Library v0: exposed read-only so the slices
   *  route's `boundToWorkflow` lens filter can call
   *  `findSliceWorkflowBinding(db, qitemIds)` without re-injecting
   *  the db handle elsewhere. Internal callers continue to use it
   *  the same way; read-only consumer outside the class. */
  readonly db: Database.Database;
  private readonly catalogMissionsRootsSource: readonly string[] | (() => CatalogMissionsRoots);
  private readonly cacheTtlMs: number;
  private listingCache: CachedListing | null = null;
  private detailCache: Map<string, CachedSlice> = new Map();
  // batch membership index (see MembershipIndex doc).
  private membershipIndex: MembershipIndex | null = null;
  // An index read cooperatively for the next build with the same served scope (getCooperatively).
  private preparedMembership: { served: Set<string> | null; index: MembershipIndex } | null = null;
  // Counts invalidate() calls, so a cooperative read can tell that one landed during its awaits.
  private invalidations = 0;
  // Slice id <-> directory name map, built once per cache window (same TTL as the listing).
  private idAliases: SliceIdAliases | null = null;
  private missionAliases: MissionIdAliases | null = null;
  // Depth of open withMembershipBatch scopes.
  private batchDepth = 0;
  private compositionBasis: string | null = null;
  // VM-005: authored mission-status sidecar cache (same TTL as the listing).
  private missionStatusCache: {
    statuses: Record<string, { authoredStatus: string | null }>;
    expiresAt: number;
  } | null = null;

  constructor(opts: SliceIndexerOpts) {
    this.projectId = opts.projectId;
    this.projectIds = opts.projectId ? [opts.projectId, ...(opts.projectAliases ?? [])] : [];
    this.missionId = opts.missionId;
    this.configuredSlicesRoot = opts.slicesRoot;
    this.configuredAdditionalSliceRoots = opts.additionalSliceRoots ?? [];
    this.catalogMissionsRootsSource = opts.catalogMissionsRoots ?? [];
    this.dogfoodEvidenceRoot = opts.dogfoodEvidenceRoot;
    this.db = opts.db;
    this.cacheTtlMs = opts.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  }

  /** Current filesystem identity of the configured root, resolved at read time. */
  get slicesRoot(): string {
    return (this.resolvedRootsForOperation ?? this.resolveConfiguredRoots())[0]?.identity ?? "";
  }

  /** Current filesystem identities of the configured additional roots. */
  get additionalSliceRoots(): string[] {
    return (this.resolvedRootsForOperation ?? this.resolveConfiguredRoots()).slice(1).map((root) => root.identity);
  }

  /** The walkable catalog roots (catalogRoots().roots). */
  get catalogMissionsRoots(): readonly string[] {
    return this.catalogRoots().roots;
  }

  /** The catalog's walkable and unreadable roots from one read: an array source unchanged with none unreadable, or a
   *  getter called on every access. Any throw degrades to none, so catalog discovery failure keeps today's fallback. */
  catalogRoots(): CatalogMissionsRoots {
    if (typeof this.catalogMissionsRootsSource !== "function") return { roots: this.catalogMissionsRootsSource, unavailable: [] };
    try { return this.catalogMissionsRootsSource(); }
    catch { return { roots: [], unavailable: [] }; }
  }

  /** Configured roots with captured identity, physical path, and status for the current operation. */
  configuredRootResolutions(): ReadonlyArray<ConfiguredRootResolution> {
    return (this.resolvedRootsForOperation ?? this.resolveConfiguredRoots()).map((root) => ({ ...root }));
  }

  /** Capture configured roots once for an operation that spans async yields. */
  captureConfiguredRoots(): ConfiguredRootResolution[] {
    return this.resolvedRootsForOperation
      ? this.resolvedRootsForOperation.map((root) => ({ ...root }))
      : this.resolveConfiguredRoots();
  }

  /** Run a synchronous step with a previously captured root snapshot, without holding it across awaits. */
  withCapturedRoots<T>(roots: ReadonlyArray<ConfiguredRootResolution>, fn: () => T): T {
    const previous = this.resolvedRootsForOperation;
    this.resolvedRootsForOperation = roots.map((root) => ({ ...root }));
    try {
      return fn();
    } finally {
      this.resolvedRootsForOperation = previous;
    }
  }

  /** Map a published path under a captured configured root identity to the corresponding path
   *  under that root's captured physical target so reads never re-traverse a symlink alias. */
  physicalPathFor(publishedPath: string): string {
    const normalized = path.resolve(publishedPath);
    const rootsKey = this.rootsCacheKey();
    if (
      this.listingCache
      && this.listingCache.expiresAt > Date.now()
      && this.listingCache.rootsKey === rootsKey
    ) {
      const cached = this.listingCache.physicalPathsBySlicePath.get(normalized);
      if (cached !== undefined) return cached;
    }
    const roots = this.sliceRootResolutions();
    if (roots.length > 1) {
      const location = this.readSliceLocations().find((candidate) => path.resolve(candidate.slicePath) === normalized);
      if (location) return location.physicalSlicePath;
    }
    let bestMatch: { identity: string; physicalPath: string } | null = null;
    for (const root of roots) {
      if (normalized !== root.identity) {
        const prefix = root.identity.endsWith(path.sep) ? root.identity : `${root.identity}${path.sep}`;
        if (!normalized.startsWith(prefix)) continue;
      }
      if (!bestMatch || root.identity.length > bestMatch.identity.length) {
        bestMatch = root;
      }
    }
    if (!bestMatch || bestMatch.identity === bestMatch.physicalPath) return publishedPath;
    const relative = path.relative(bestMatch.identity, normalized);
    return relative.length === 0 ? bestMatch.physicalPath : path.join(bestMatch.physicalPath, relative);
  }

  /** Keep one configured-root snapshot across a synchronous compound read. */
  withResolvedRoots<T>(fn: () => T): T {
    if (this.resolvedRootsForOperation !== null) return fn();
    this.resolvedRootsForOperation = this.resolveConfiguredRoots();
    try {
      return fn();
    } finally {
      this.resolvedRootsForOperation = null;
    }
  }

  /** Returns true when any configured slice root exists on disk. */
  isReady(): boolean {
    return this.sliceRootResolutions().some((root) => this.isDirectory(root.physicalPath));
  }

  /** The explicit COMPOSITE-OPERATION scope: a
   *  caller performing list()-plus-per-slice-get() as ONE user-visible
   *  operation (the slices route's boundToWorkflow lens, ReviewGatherer.
   *  composeMission) wraps it here so every inner list/get shares ONE
   *  membership batch instead of building one per uncached get (the 2+2N
   *  regression). Contract, pinned by test:
   *   - the OUTERMOST open never reuses a prior operation's batch (drops
   *     any existing one); the index is LAZY, so the first membership
   *     access inside the scope builds from then-current queue state —
   *     request-boundary freshness, no snapshot claim;
   *   - nested/reentrant scopes share the outermost batch;
   *   - the outermost exit ALWAYS clears (finally — exception-safe), so
   *     separate operations never share a generation;
   *   - standalone list()/get() outside any scope keep their own
   *     one-operation batch semantics unchanged (their clears are
   *     conditional on depth === 0).
   *  Synchronous by design — matches the synchronous list/get call graph. */
  withMembershipBatch<T>(fn: () => T): T {
    if (this.batchDepth === 0) this.reconcileComposition();
    if (this.batchDepth === 0) this.membershipIndex = null;
    this.batchDepth++;
    try {
      return fn();
    } finally {
      this.batchDepth--;
      if (this.batchDepth === 0) this.membershipIndex = null;
    }
  }

  /** Drops both caches. Used by tests + by a future explicit-refresh route. */
  invalidate(): void {
    this.invalidations++;
    this.listingCache = null;
    this.detailCache.clear();
    this.missionStatusCache = null;
    this.membershipIndex = null;
    this.preparedMembership = null;
    this.idAliases = null;
    this.missionAliases = null;
  }

  /** VM-005 B1 (the narrow C-vii exception; arch ruling b8d91aee…) — the
   *  READ-AFTER-WRITE seam: POST /:missionId/complete writes the mission
   *  README status, and the sidecar's 60s TTL would otherwise keep serving
   *  the pre-write word to /api/slices while /api/missions/:id reads the
   *  new word from disk. This drops the WHOLE missionStatusCache blob and
   *  nothing else (listing/detail caches untouched — drop-the-blob, never
   *  full-flush: zero coherence gain and a 60s registry churn were the
   *  ruling's reasons to reject the alternatives). The sole write path
   *  calls it post-success; the next read rebuilds from disk (README =
   *  SSOT). Out-of-band file writes remain the TTL regime by design. */
  invalidateMissionStatusCache(): void {
    this.missionStatusCache = null;
  }

  /** VM-005 (release-0.4.7) — the authored mission-status sidecar for the
   *  slices list payload: one mission-README frontmatter read per indexed
   *  mission, inside the same 60s cache discipline as the listing. Keys are
   *  missions with at least one INDEXED slice (zero-slice missions have no
   *  indexed slices and never appear here — the tree's discovery walk owns
   *  that population). Read semantics are LOCKSTEP with
   *  routes/missions.ts readMissionStatus (SPEC.md first, then README.md;
   *  the top-level YAML status string, no enum validation, non-empty-or-null) — pinned by test. */
  missionAuthoredStatuses(): Record<string, { authoredStatus: string | null }> {
    if (!this.isReady()) return {};
    const now = Date.now();
    if (this.missionStatusCache && this.missionStatusCache.expiresAt > now) {
      return this.missionStatusCache.statuses;
    }
    const indexedMissionIds = new Set<string>();
    for (const entry of this.list()) {
      if (entry.missionId) indexedMissionIds.add(entry.missionId);
    }
    const statuses: Record<string, { authoredStatus: string | null }> = {};
    for (const { physicalPath: root } of this.sliceRootResolutions()) {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(root, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        if (!indexedMissionIds.has(entry.name)) continue;
        if (entry.name in statuses) continue; // first root wins, matching the slice walk
        statuses[entry.name] = {
          authoredStatus: this.readMissionAuthoredStatus(path.join(root, entry.name)),
        };
      }
    }
    this.missionStatusCache = { statuses, expiresAt: now + this.cacheTtlMs };
    return statuses;
  }

  /** Lockstep twin of routes/missions.ts readMissionStatus (see the sidecar
   *  doc above; the lockstep test pins both reads agree on the same bytes). */
  private readMissionAuthoredStatus(missionPath: string): string | null {
    return readLegacyMissionStatus(missionPath);
  }

  list(): SliceListEntry[] {
    if (this.resolvedRootsForOperation === null) return this.withResolvedRoots(() => this.list());
    if (!this.isReady()) return [];
    if (this.batchDepth === 0) this.reconcileComposition();
    const now = Date.now();
    const rootsKey = this.rootsCacheKey();
    if (this.listingCache && this.listingCache.expiresAt > now && this.listingCache.rootsKey === rootsKey) {
      return this.listingCache.entries;
    }
    const locations = this.readSliceLocations();
    const physicalPathsBySlicePath = new Map<string, string>();
    for (const location of locations) {
      physicalPathsBySlicePath.set(path.resolve(location.slicePath), location.physicalSlicePath);
    }
    // ONE batch membership index serves this whole rebuild (the <=4 LIKE-
    // execution load contract), then drops so later uncached operations
    // read current queue state (operation scoping) — unless
    // an enclosing withMembershipBatch scope owns the batch lifetime.
    let entries: SliceListEntry[];
    try {
      // list() answers every location: served = ALL (null).
      entries = locations.map((location) => this.toListEntry(location, null));
    } finally {
      if (this.batchDepth === 0) this.membershipIndex = null;
    }
    this.listingCache = { entries, physicalPathsBySlicePath, rootsKey, expiresAt: now + this.cacheTtlMs };
    return entries;
  }

  /** The folder of the mission whose first slice list() would show, or null when
   *  no listed slice belongs to it. Walks the same locations as list() but builds
   *  no listing entries, so it never reads queue membership. */
  missionPath(missionId: string): string | null {
    if (!this.isReady()) return null;
    const location = this.readSliceLocations().find((candidate) => candidate.missionId === missionId);
    return location ? path.resolve(location.slicePath, "..", "..") : null;
  }

  get(name: string): SliceRecord | null {
    if (!this.isReady()) return null;
    if (this.batchDepth === 0) this.reconcileComposition();
    const now = Date.now();
    const cached = this.detailCache.get(name);
    if (cached && cached.expiresAt > now) {
      return cached.record;
    }
    const location = this.findSliceLocation(name);
    if (!location) return null;

    // Uncached get(): its own operation-scoped batch, dropped afterward so
    // the next uncached operation sees current queue state
    // — unless an enclosing withMembershipBatch scope owns the batch lifetime.
    let record: SliceRecord;
    try {
      // A standalone uncached get() answers exactly ONE slice, so it serves
      // {name}; inside an open withMembershipBatch scope the operation is
      // composite and serves ALL (null).
      record = this.buildRecord(location, this.batchDepth > 0 ? null : new Set([name]));
    } finally {
      if (this.batchDepth === 0) this.membershipIndex = null;
    }
    this.detailCache.set(name, { record, expiresAt: now + this.cacheTtlMs });
    return record;
  }

  /** get(), for a route: when the record isn't cached, its membership scans are read first on their own read-only
   *  connection, one rowid window at a time, yielding to the event loop between windows (readRowsCooperatively).
   *  A standalone get() otherwise reads every queue row, bodies included, in one synchronous stretch. The record is
   *  then built exactly as get() builds it, from that index. Inside an open withMembershipBatch scope, or when the
   *  read can't run cooperatively (a transaction, a memory database or a non-WAL file), this is get(). */
  async getCooperatively(name: string, roots?: ReadonlyArray<ConfiguredRootResolution>): Promise<SliceRecord | null> {
    const captured = roots ?? this.captureConfiguredRoots();
    const withRoots = <TValue>(step: () => TValue): TValue => this.withCapturedRoots(captured, step);
    const plan = withRoots(() => {
      if (this.batchDepth > 0 || !this.isReady()) return { immediate: true as const, record: this.get(name) };
      this.reconcileComposition();
      const cached = this.detailCache.get(name);
      const file = cached && cached.expiresAt > Date.now() ? null : cooperativeReadFile(this.db);
      if (!file || !this.findSliceLocation(name)) return { immediate: true as const, record: this.get(name) };
      return { immediate: false as const, file };
    });
    if (plan.immediate) return plan.record;
    return this.withCooperativeMembership(plan.file, new Set([name]), () => withRoots(() => this.get(name)), captured);
  }

  /** withMembershipBatch(), for a route whose batch starts with list(): when the listing isn't cached, the batch's
   *  membership index is read first as getCooperatively reads it, then `fn` runs in the batch with that index. */
  async withMembershipBatchCooperatively<T>(fn: () => T, roots?: ReadonlyArray<ConfiguredRootResolution>): Promise<T> {
    const captured = roots ?? this.captureConfiguredRoots();
    const withRoots = <TValue>(step: () => TValue): TValue => this.withCapturedRoots(captured, step);
    const plan = withRoots(() => {
      if (this.batchDepth > 0 || !this.isReady()) return { immediate: true as const, value: this.withMembershipBatch(fn) };
      this.reconcileComposition();
      const file = this.listingCache
        && this.listingCache.expiresAt > Date.now()
        && this.listingCache.rootsKey === this.rootsCacheKey()
        ? null
        : cooperativeReadFile(this.db);
      if (!file) return { immediate: true as const, value: this.withMembershipBatch(fn) };
      return { immediate: false as const, file };
    });
    if (plan.immediate) return plan.value;
    return this.withCooperativeMembership(plan.file, null, () => withRoots(() => this.withMembershipBatch(fn)), captured);
  }

  /** Reads the membership index for `served` cooperatively, then runs `fn` with it as the next membership build. An
   *  invalidate() during the read's awaits makes that index older than the caches `fn` fills: the request is still
   *  answered from it, as of the read's start, and nothing it cached is kept. */
  private async withCooperativeMembership<T>(
    file: string,
    served: Set<string> | null,
    fn: () => T,
    roots?: ReadonlyArray<ConfiguredRootResolution>,
  ): Promise<T> {
    const invalidations = this.invalidations;
    const index = await this.readMembershipIndexCooperatively(file, served, roots);
    if (invalidations === this.invalidations) return this.withPreparedMembership(served, index, fn);
    try {
      return this.withPreparedMembership(served, index, fn);
    } finally {
      this.invalidate();
    }
  }

  /** Runs `fn` with `index` as the next membership build for `served`. The await that read it is over, so nothing
   *  else runs between here and that build; a cache drop in between (invalidate) discards it. */
  private withPreparedMembership<T>(served: Set<string> | null, index: MembershipIndex, fn: () => T): T {
    this.preparedMembership = { served, index };
    try {
      return fn();
    } finally {
      this.preparedMembership = null;
    }
  }

  // Quiet reconciliation must notice new native membership before the legacy metadata TTL.
  // This is a cache key over physical roots, authored bytes and directory entries, not another scope parser.
  private reconcileComposition(): void {
    const roots = this.sliceRootResolutions();
    const rootIdentities = roots.map((root) => [root.identity, root.physicalPath]);
    const rows = roots.flatMap(({ physicalPath: root }) => {
      if (!fs.existsSync(root)) return [];
      return fs.readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory()).flatMap(entry => {
        const mission = path.join(root, entry.name), manifest = path.join(mission, "mission.yaml");
        if (!fs.existsSync(manifest)) return [];
        const children = path.join(mission, "slices");
        return [[manifest, fs.readFileSync(manifest, "utf8"), fs.existsSync(children) ? fs.readdirSync(children).sort() : []]];
      });
    });
    const next = JSON.stringify({ rootIdentities, rows });
    if (this.compositionBasis !== null && this.compositionBasis !== next) this.invalidate();
    this.compositionBasis = next;
  }

  /** The `slice:` tag values that name this slice: its directory name and, when
   *  its node file declares one that no other slice shares, its frontmatter id. */
  sliceTagKeys(name: string): string[] {
    const id = this.sliceIdAliases().idByName.get(name);
    return id ? [name, id] : [name];
  }

  /** The `mission:` tag values for this location: its directory name and its own
   *  authored ID, unless a differently named mission in any configured root claims that ID. */
  missionTagKeys(missionId: string, slicePath?: string): string[] {
    const aliases = this.missionIdAliases();
    const missionPath = slicePath ? this.missionPathOfSlice(missionId, this.physicalPathFor(slicePath)) : null;
    const id = missionPath
      ? aliases.idByPath.get(missionPath)
      : aliases.idByName.get(missionId);
    return id ? [missionId, id] : [missionId];
  }

  /**
   * Observed per-state queue counts (#2729) for `GET /api/slices`.
   * Matches exact typed tags against physical slice candidates across the
   * configured roots and the request's catalog project missions roots, then
   * updates only a listed candidate. Missing project or mission tags count
   * only when the remaining tags identify one resolved project/mission slice;
   * list first-wins/filter behavior does not resolve ambiguity. Incomplete
   * catalog or candidate-root discovery yields null totals rather than
   * treating unseen candidates as absent.
   * Queue rows are read in one uncapped shared scan, independent of the 60s
   * listing cache.
   */
  observedQueueCounts(
    entries: ReadonlyArray<Pick<SliceListEntry, "name" | "missionId" | "slicePath">>,
    resolveProjectId: (slicePath: string) => string | null = () => this.projectId ?? null,
    candidateOptions: { additionalSliceRoots?: readonly string[]; complete?: boolean; canonicalProjectId?: (id: string) => string;
      /** Hands over the per-row count instead of running the statement: the caller runs it over rows it read itself
       *  (readQueueCountRowsCooperatively, countQueueRowsCooperatively), filling the returned counts in place. It's
       *  not called when there's nothing to count. */
      deferRows?: (countRow: (row: QueueCountRow) => void) => void } = {},
  ): Map<string, SliceQueueCounts | null> {
    const result = new Map<string, SliceQueueCounts | null>();
    interface TargetScope {
      projectId: string | null;
      missionId: string | null;
      missionKeys: Set<string>;
      sliceKeys: Set<string>;
      counts: SliceQueueCounts | null;
    }
    const targetsBySliceToken = new Map<string, TargetScope[]>();
    const visibleCountsByPath = new Map<string, SliceQueueCounts | null>();
    const projectIdsByPath = new Map<string, string | null>();
    const canonicalPathsByInput = new Map<string, PhysicalPathResolution>();
    let physicalIdentityComplete = true;
    const resolveCountPath = (slicePath: string): PhysicalPathResolution => {
      const inputPath = path.resolve(slicePath);
      const cached = canonicalPathsByInput.get(inputPath);
      if (cached) return cached;
      const resolved = resolveCanonicalPhysicalPath(slicePath);
      canonicalPathsByInput.set(inputPath, resolved);
      return resolved;
    };
    const canonicalizeCountPath = (slicePath: string): string | null => {
      const resolved = resolveCountPath(slicePath);
      return resolved.ok ? resolved.path : null;
    };
    const projectForPath = (slicePath: string): string | null => {
      const physicalPath = canonicalizeCountPath(slicePath);
      if (!physicalPath) {
        physicalIdentityComplete = false;
        return null;
      }
      if (!projectIdsByPath.has(physicalPath)) {
        projectIdsByPath.set(physicalPath, resolveProjectId(physicalPath));
      }
      return projectIdsByPath.get(physicalPath) ?? null;
    };

    for (const entry of entries) {
      const readPath = this.physicalPathFor(entry.slicePath);
      const resolved = resolveCountPath(readPath);
      if (!resolved.ok) {
        if (!resolved.missing) physicalIdentityComplete = false;
        result.set(entry.slicePath, null);
        continue;
      }
      const physicalPath = resolved.path;
      const projectId = entry.missionId ? projectForPath(readPath) : null;
      const counts = entry.missionId && projectId ? zeroQueueCounts() : null;
      if (!visibleCountsByPath.has(physicalPath)) {
        visibleCountsByPath.set(physicalPath, counts);
      } else if (visibleCountsByPath.get(physicalPath) === null || counts === null) {
        visibleCountsByPath.set(physicalPath, null);
      }
      result.set(entry.slicePath, visibleCountsByPath.get(physicalPath) ?? null);
    }
    if (!physicalIdentityComplete) {
      for (const slicePath of result.keys()) result.set(slicePath, null);
      return result;
    }
    if (candidateOptions.complete === false) {
      for (const slicePath of result.keys()) result.set(slicePath, null);
      return result;
    }
    if (![...visibleCountsByPath.values()].some((counts) => counts !== null)) return result;

    let candidateScanComplete = true;
    const candidateLocations = this.walkSliceLocations(
      true,
      candidateOptions.additionalSliceRoots ?? [],
      () => { candidateScanComplete = false; },
    );
    if (!candidateScanComplete) {
      for (const slicePath of result.keys()) result.set(slicePath, null);
      return result;
    }

    // Keep one target per resolved physical path even when overlapping roots
    // discover it more than once. Authored IDs belong to that path, not to the
    // first visible location that happens to share its directory name.
    const locationsByPath = new Map<string, SliceLocation>();
    for (const location of candidateLocations) {
      const physicalPath = canonicalizeCountPath(location.physicalSlicePath);
      if (!physicalPath) {
        candidateScanComplete = false;
        continue;
      }
      if (!locationsByPath.has(physicalPath)) locationsByPath.set(physicalPath, location);
    }
    if (!candidateScanComplete) {
      for (const slicePath of result.keys()) result.set(slicePath, null);
      return result;
    }
    const missionIdsByPhysicalPath = this.missionIdAliasesForCounting(
      candidateOptions.additionalSliceRoots ?? [],
      () => { candidateScanComplete = false; },
    );
    if (!candidateScanComplete) {
      for (const slicePath of result.keys()) result.set(slicePath, null);
      return result;
    }
    const candidateNames = new Set([...locationsByPath.values()].map((location) => location.name));
    const sliceIdsByPath = new Map<string, string | null>();
    const pathsBySliceId = new Map<string, Set<string>>();
    for (const [physicalPath, location] of locationsByPath) {
      const id = this.readSliceIdForCounting(
        location.physicalSlicePath,
        () => { candidateScanComplete = false; },
      );
      sliceIdsByPath.set(physicalPath, id);
      if (!id || candidateNames.has(id)) continue;
      const claimants = pathsBySliceId.get(id) ?? new Set<string>();
      claimants.add(physicalPath);
      pathsBySliceId.set(id, claimants);
    }

    for (const [physicalPath, location] of locationsByPath) {
      const missionKeys = new Set<string>();
      if (location.missionId) {
        const missionPath = this.missionPathOfSlice(location.missionId, location.physicalSlicePath);
        const canonicalMissionPath = missionPath ? canonicalizeCountPath(missionPath) : null;
        if (!canonicalMissionPath) {
          candidateScanComplete = false;
          continue;
        }
        missionKeys.add(location.missionId);
        const missionId = missionIdsByPhysicalPath.get(canonicalMissionPath);
        if (missionId) missionKeys.add(missionId);
      }
      const sliceKeys = new Set<string>([location.name]);
      const sliceId = sliceIdsByPath.get(physicalPath);
      if (sliceId && !candidateNames.has(sliceId) && pathsBySliceId.get(sliceId)?.size === 1) {
        sliceKeys.add(sliceId);
      }
      const target: TargetScope = {
        projectId: projectForPath(location.physicalSlicePath),
        missionId: location.missionId,
        missionKeys,
        sliceKeys,
        counts: visibleCountsByPath.get(physicalPath) ?? null,
      };
      for (const token of sliceKeys) {
        const list = targetsBySliceToken.get(token);
        if (list) list.push(target);
        else targetsBySliceToken.set(token, [target]);
      }
    }
    if (!candidateScanComplete || !physicalIdentityComplete) {
      for (const slicePath of result.keys()) result.set(slicePath, null);
      return result;
    }

    if (targetsBySliceToken.size === 0) return result;

    // The state-count read is a separate operation from the slice listing, which is
    // already built by now. If it fails at any point (schema inspection, prepare or
    // a row read part-way through), drop every partial counter and report null
    // counts (derived state `unknown`) so the available slice rows still return.
    // A failure of the listing itself is not caught here and propagates as before.
    try {
      const columns = this.db.prepare(`PRAGMA table_info(queue_items)`).all() as Array<{ name: string }>;
      if (columns.length === 0 || !columns.some((c) => c.name === "tags")) {
        // The queue cannot be read, so no row can be called absent. Report null
        // counts (derived state `unknown`) instead of observed zero.
        for (const slicePath of result.keys()) result.set(slicePath, null);
        return result;
      }

      const countRow = (row: QueueCountRow): void => {
        if (!KNOWN_QUEUE_STATES.has(row.state)) return;
        const scope = parseTypedQueueScope(row.tags);
        if (!scope || scope.projects.size > 1 || scope.slices.size === 0) return;
        const taggedProject = scope.projects.values().next().value;
        // A former id a catalogued project declares counts as that project (#3261).
        const rowProject = taggedProject === undefined ? undefined : candidateOptions.canonicalProjectId?.(taggedProject) ?? taggedProject;
        const firstSlice = scope.slices.values().next().value!;
        const candidates = targetsBySliceToken.get(firstSlice);
        if (!candidates) return;

        let uniqueMatch: TargetScope | null = null;
        for (const target of candidates) {
          if (rowProject !== undefined && target.projectId !== rowProject) continue;
          let allSlicesMatch = true;
          for (const slice of scope.slices) {
            if (!target.sliceKeys.has(slice)) {
              allSlicesMatch = false;
              break;
            }
          }
          if (!allSlicesMatch) continue;
          let allMissionsMatch = true;
          for (const mission of scope.missions) {
            if (!target.missionKeys.has(mission)) {
              allMissionsMatch = false;
              break;
            }
          }
          if (!allMissionsMatch) continue;
          if (uniqueMatch) {
            uniqueMatch = null;
            break;
          }
          uniqueMatch = target;
        }

        if (!uniqueMatch?.projectId || !uniqueMatch.missionId || !uniqueMatch.counts) return;
        uniqueMatch.counts[row.state as ObservedQueueState]++;
      };
      if (candidateOptions.deferRows) {
        candidateOptions.deferRows(countRow);
        return result;
      }
      const rows = this.db.prepare(QUEUE_COUNT_SQL).iterate() as Iterable<QueueCountRow>;
      runSyncSite("slices.queue_counts_scan", () => {
        for (const row of rows) countRow(row);
      });
    } catch {
      for (const slicePath of result.keys()) result.set(slicePath, null);
    }

    return result;
  }

  // --- internals ---

  /** observedQueueCounts' rows, read on their own read-only connection one rowid window at a time, yielding to the event
   *  loop between windows (readRowsCooperatively), for a route to pass in as `rows` before its synchronous work. The
   *  statement reads every row's tags, which sit past its body, in one stretch. Null when the read can't run this way
   *  (a transaction, a memory database or a non-WAL file) or there's no tags column: the count then reads them itself. */
  /** Runs a deferred count (observedQueueCounts' deferRows) over the rows in time-sized chunks, yielding to the event
   *  loop between chunks, so counting a large queue's tagged rows isn't one synchronous stretch. A chunk ends once it
   *  has run `targetMs`; each row is counted once, in order. */
  async countQueueRowsCooperatively(rows: readonly QueueCountRow[], countRow: (row: QueueCountRow) => void, targetMs = 16): Promise<void> {
    let next = 0;
    while (next < rows.length) {
      const started = performance.now();
      do countRow(rows[next++]!);
      while (next < rows.length && performance.now() - started < targetMs);
      if (next < rows.length) await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  async readQueueCountRowsCooperatively(): Promise<QueueCountRow[] | null> {
    const file = cooperativeReadFile(this.db);
    if (!file) return null;
    const columns = this.db.prepare(`PRAGMA table_info(queue_items)`).all() as Array<{ name: string }>;
    if (!columns.some((c) => c.name === "tags")) return null;
    return (await readRowsCooperatively<QueueCountRow>(file, "queue_items", QUEUE_COUNT_WINDOW_SQL, [])).rows;
  }

  private readSliceLocations(): SliceLocation[] {
    return this.walkSliceLocations(false, [], undefined, this.missionId || undefined);
  }

  /** Every slice location under the roots. A requested mission is filtered before
   *  directory-name deduplication; otherwise the first matching name wins unless
   *  `physical` asks for every folder. */
  private walkSliceLocations(
    physical = false,
    additionalRoots: readonly string[] = [],
    onReadError?: () => void,
    missionId?: string,
  ): SliceLocation[] {
    const locations: SliceLocation[] = [];
    const seen = new Set<string>();
    const addLocation = (location: SliceLocation) => {
      if (missionId !== undefined && location.missionId !== missionId) return;
      if (!physical) {
        if (seen.has(location.name)) return;
        seen.add(location.name);
      }
      locations.push(location);
    };

    const seenPhysicalRoots = new Set<string>();
    for (const { identity, physicalPath } of this.sliceRootResolutions(additionalRoots, onReadError)) {
      if (seenPhysicalRoots.has(physicalPath)) continue;
      seenPhysicalRoots.add(physicalPath);
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(physicalPath, { withFileTypes: true });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") onReadError?.();
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        const entryPath = path.join(identity, entry.name);
        const physicalEntryPath = path.join(physicalPath, entry.name);
        const nestedSlicesRoot = path.join(entryPath, "slices");
        const physicalNestedSlicesRoot = path.join(physicalEntryPath, "slices");
        if (this.isDirectory(physicalNestedSlicesRoot, onReadError)) {
          let nestedEntries: fs.Dirent[];
          try {
            nestedEntries = fs.readdirSync(physicalNestedSlicesRoot, { withFileTypes: true });
          } catch {
            nestedEntries = [];
            onReadError?.();
          }
          for (const nested of nestedEntries) {
            if (!nested.isDirectory() || nested.name.startsWith(".")) continue;
            addLocation({
              name: nested.name,
              missionId: entry.name,
              slicePath: path.join(nestedSlicesRoot, nested.name),
              physicalSlicePath: path.join(physicalNestedSlicesRoot, nested.name),
            });
          }
          continue;
        }
        addLocation({
          name: entry.name,
          missionId: null,
          slicePath: entryPath,
          physicalSlicePath: physicalEntryPath,
        });
      }
    }
    return locations.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** The cache key for the roots in effect: the operation's captured snapshot, else the roots as they resolve now. A
   *  plain read (`/api/missions/:id` calls list() directly) and a captured one (`/api/slices`) get the same key while the
   *  roots are the same, so they share one cached listing; a key per kind of caller made each rebuild the other's. */
  private rootsCacheKey(): string {
    return JSON.stringify(this.sliceRootResolutions().map((root) => [root.identity, root.physicalPath]));
  }

  private sliceIdAliases(): SliceIdAliases {
    if (this.resolvedRootsForOperation === null) return this.withResolvedRoots(() => this.sliceIdAliases());
    const now = Date.now();
    const rootsKey = this.rootsCacheKey();
    if (this.idAliases && this.idAliases.expiresAt > now && this.idAliases.rootsKey === rootsKey) return this.idAliases;
    // Claims are counted over every physical slice folder in every mission, not just the
    // ones this indexer shows: a mission-scoped indexer must still see that another
    // mission's slice shares the id, and so must one that hides a same-named folder.
    // One slice found under two roots (same mission, same name) is still one claim.
    const physical = this.walkSliceLocations(true);
    const names = new Set(physical.map((location) => location.name));
    const idOfPath = new Map<string, string | null>();
    const claims = new Map<string, Set<string>>();
    for (const location of physical) {
      const id = this.readSliceId(location.physicalSlicePath);
      idOfPath.set(location.physicalSlicePath, id);
      if (!id || names.has(id)) continue;
      const claimants = claims.get(id) ?? new Set<string>();
      claimants.add(`${location.missionId ?? ""}/${location.name}`);
      claims.set(id, claimants);
    }
    const nameById = new Map<string, string>();
    const idByName = new Map<string, string>();
    for (const location of this.readSliceLocations()) {
      const id = idOfPath.get(location.physicalSlicePath);
      if (!id || claims.get(id)?.size !== 1) continue;
      nameById.set(id, location.name);
      idByName.set(location.name, id);
    }
    this.idAliases = { nameById, idByName, rootsKey, expiresAt: now + this.cacheTtlMs };
    return this.idAliases;
  }

  private missionPathOfSlice(missionId: string, slicePath: string): string | null {
    const slicesDir = path.dirname(slicePath);
    if (path.basename(slicesDir) !== "slices") return null;
    const missionDir = path.dirname(slicesDir);
    return path.basename(missionDir) === missionId ? path.resolve(missionDir) : null;
  }

  private missionIdAliasesForCounting(
    additionalRoots: readonly string[],
    onReadError: () => void,
  ): Map<string, string> {
    const missionNames = new Set<string>();
    const missions: Array<{ name: string; missionPath: string; id: string | null }> = [];
    const claims = new Map<string, Set<string>>();
    const seenRoots = new Set<string>();
    for (const { physicalPath: root } of this.sliceRootResolutions(additionalRoots, onReadError)) {
      if (seenRoots.has(root)) continue;
      seenRoots.add(root);
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(root, { withFileTypes: true });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") onReadError();
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        const entryPath = path.join(root, entry.name);
        if (!this.isDirectory(path.join(entryPath, "slices"), onReadError)) continue;
        const missionPath = canonicalPhysicalPath(entryPath);
        if (!missionPath) {
          onReadError();
          continue;
        }
        missionNames.add(entry.name);
        const id = this.readSliceIdForCounting(entryPath, onReadError);
        missions.push({ name: entry.name, missionPath, id });
        if (id) {
          const claimants = claims.get(id) ?? new Set<string>();
          claimants.add(entry.name);
          claims.set(id, claimants);
        }
      }
    }
    const idByPath = new Map<string, string>();
    for (const { name, missionPath, id } of missions) {
      const validId = id && !missionNames.has(id) && claims.get(id)?.size === 1 ? id : null;
      if (validId) idByPath.set(missionPath, validId);
    }
    return idByPath;
  }

  private missionIdAliases(): MissionIdAliases {
    if (this.resolvedRootsForOperation === null) return this.withResolvedRoots(() => this.missionIdAliases());
    const now = Date.now();
    const rootsKey = this.rootsCacheKey();
    if (this.missionAliases && this.missionAliases.expiresAt > now && this.missionAliases.rootsKey === rootsKey) return this.missionAliases;
    const missionNames = new Set<string>();
    const missions: Array<{ name: string; missionPath: string; id: string | null }> = [];
    const claims = new Map<string, Set<string>>();
    for (const { physicalPath: root } of this.sliceRootResolutions()) {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(root, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        const entryPath = path.join(root, entry.name);
        if (!this.isDirectory(path.join(entryPath, "slices"))) continue;
        missionNames.add(entry.name);
        const id = this.readSliceId(entryPath);
        missions.push({ name: entry.name, missionPath: path.resolve(entryPath), id });
        if (id) {
          const claimants = claims.get(id) ?? new Set<string>();
          claimants.add(entry.name);
          claims.set(id, claimants);
        }
      }
    }
    const idByPath = new Map<string, string>();
    const idsByName = new Map<string, Set<string | null>>();
    const nameById = new Map<string, string>();
    for (const { name, missionPath, id } of missions) {
      const validId = id && !missionNames.has(id) && claims.get(id)?.size === 1 ? id : null;
      if (validId) {
        idByPath.set(missionPath, validId);
        nameById.set(validId, name);
      }
      const ids = idsByName.get(name) ?? new Set<string | null>();
      ids.add(validId);
      idsByName.set(name, ids);
    }
    const idByName = new Map<string, string>();
    for (const [name, ids] of idsByName) {
      if (ids.size !== 1) continue;
      const only = ids.values().next().value;
      if (only) idByName.set(name, only);
    }
    this.missionAliases = { nameById, idByName, idByPath, rootsKey, expiresAt: now + this.cacheTtlMs };
    return this.missionAliases;
  }

  /** The `id:` the slice's node file declares, read the way the execution view reads it. */
  private readSliceId(slicePath: string): string | null {
    const nodeFile = resolveNodeFile(slicePath);
    if (!nodeFile) return null;
    try {
      const id = parseFrontmatter(fs.readFileSync(nodeFile, "utf8"))["id"];
      return typeof id === "string" && id.length > 0 ? id : null;
    } catch {
      return null;
    }
  }

  /**
   * Counting needs to retain uncertainty about authored IDs: an unreadable
   * hidden candidate must not disappear from the ambiguity set. Keep optional
   * absence and readable nodes without IDs compatible with the lenient reader.
   */
  private readSliceIdForCounting(slicePath: string, onReadError: () => void): string | null {
    let nodeFile: string | null = null;
    for (const name of NODE_FILE_PRECEDENCE) {
      const candidate = path.join(slicePath, name);
      try {
        fs.statSync(candidate);
        nodeFile = candidate;
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          onReadError();
          return null;
        }
      }
    }
    if (!nodeFile) return null;
    try {
      const id = parseFrontmatter(fs.readFileSync(nodeFile, "utf8"))["id"];
      return typeof id === "string" && id.length > 0 ? id : null;
    } catch {
      onReadError();
      return null;
    }
  }

  private findSliceLocation(name: string): SliceLocation | null {
    return this.readSliceLocations().find((location) => location.name === name) ?? null;
  }

  private isDirectory(absPath: string, onReadError?: () => void): boolean {
    try {
      return fs.statSync(absPath).isDirectory();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") onReadError?.();
      return false;
    }
  }

  /** The distinct, absolute roots to scan, each with its metadata identity and captured
   *  physical path (see `resolveConfiguredRoot`). Published slice paths are built from
   *  `identity` (keeping a symlink alias as metadata), while filesystem walks and reads use
   *  `physicalPath` so one operation reads one captured root. Inside `withResolvedRoots`, the
   *  captured snapshot roots are used as they are so one request does not re-resolve them
   *  mid-operation. A root that was missing at capture stays excluded for that operation, and
   *  an unreadable root reports a read error and stays excluded rather than passing an
   *  unresolved spelling to `fs.readdirSync` and `path.join`. */
  private sliceRootResolutions(
    additionalRoots: readonly string[] = [],
    onReadError?: () => void,
  ): Array<{ identity: string; physicalPath: string }> {
    const configuredRoots = this.resolvedRootsForOperation ?? this.resolveConfiguredRoots();
    const roots = [
      ...configuredRoots,
      ...additionalRoots.map(resolveConfiguredRoot),
    ];
    const seen = new Set<string>();
    const out: Array<{ identity: string; physicalPath: string }> = [];
    for (const root of roots) {
      if (root.status === "missing") continue;
      if (root.status === "unreadable") {
        onReadError?.();
        continue;
      }
      if (root.identity.length === 0 || root.physicalPath === null || seen.has(root.identity)) continue;
      seen.add(root.identity);
      out.push({ identity: root.identity, physicalPath: root.physicalPath });
    }
    return out;
  }

  private resolveConfiguredRoots(): ConfiguredRootResolution[] {
    return [this.configuredSlicesRoot, ...this.configuredAdditionalSliceRoots].map(resolveConfiguredRoot);
  }

  private toListEntry(location: SliceLocation, served: Set<string> | null): SliceListEntry {
    const { name, missionId, slicePath, physicalSlicePath } = location;
    const frontmatter = this.readPrimaryFrontmatter(physicalSlicePath);
    const status = this.mapStatus(frontmatter["status"] as string | undefined);
    const railItem = this.extractRailItem(frontmatter, missionId);
    const qitemIds = this.matchQitems(name, served);
    const proofPacket = this.findProofPacket(name, this.missionId ? missionId : null);
    const lastActivityAt = this.computeLastActivity(physicalSlicePath, qitemIds, proofPacket);

    return {
      name,
      missionId,
      displayName: this.extractDisplayName(physicalSlicePath, frontmatter, name),
      railItem,
      workflowSpec: parseWorkflowSpecRef(frontmatter["workflow_spec"]),
      status,
      rawStatus: (frontmatter["status"] as string | undefined) ?? null,
      // OPR.0.3.2.17 — surface frontmatter `description` (or `summary`
      // fallback) so the storytelling adapter can use it as the
      // ConceptCard.oneLiner without a separate detail fetch. The
      // detail endpoint stays the source of truth for full body
      // content; this is the short-form summary mirror.
      description: extractDescription(frontmatter),
      qitemCount: qitemIds.length,
      hasProofPacket: proofPacket !== null,
      lastActivityAt,
      slicePath,
    };
  }

  private buildRecord(location: SliceLocation, served: Set<string> | null): SliceRecord {
    const { name, missionId, slicePath, physicalSlicePath } = location;
    const frontmatter = this.readPrimaryFrontmatter(physicalSlicePath);
    const status = this.mapStatus(frontmatter["status"] as string | undefined);
    const railItem = this.extractRailItem(frontmatter, missionId);
    const qitemIds = this.matchQitems(name, served);
    const proofPacket = this.findProofPacket(name, this.missionId ? missionId : null);
    const lastActivityAt = this.computeLastActivity(physicalSlicePath, qitemIds, proofPacket);
    const commitRefs = this.extractCommitRefs(frontmatter);
    const files = this.listSliceFiles(physicalSlicePath);

    return {
      name,
      missionId,
      slicePath,
      displayName: this.extractDisplayName(physicalSlicePath, frontmatter, name),
      railItem,
      status,
      rawStatus: (frontmatter["status"] as string | undefined) ?? null,
      qitemIds,
      commitRefs,
      proofPacket,
      lastActivityAt,
      files,
      workflowSpec: parseWorkflowSpecRef(frontmatter["workflow_spec"]),
    };
  }

  private readPrimaryFrontmatter(slicePath: string): Record<string, unknown> {
    // Merge canonical slice frontmatter in document-order, with PROGRESS.md
    // last so the current lifecycle cursor overrides older dispatch metadata
    // while README.md/IMPLEMENTATION-PRD.md still supply slice title, rail item,
    // and source refs when PROGRESS.md is sparse.
    // THIS MERGE IS LATER-WINS (the Object.assign below), so the node file must sit in the SLOT
    // README.md always held — not at the front. Prepending SPEC.md let a stale README.md or
    // IMPLEMENTATION-PRD.md overwrite the live SPEC.md field by field, silently, on exactly the
    // both-present nodes this compatibility work exists to serve. Resolve ONE node file and keep
    // the original order around it; PROGRESS.md stays last as the lifecycle cursor.
    const selectedNode = resolveNodeFile(slicePath);
    const candidates = [
      "IMPLEMENTATION-PRD.md",
      ...(selectedNode ? [path.basename(selectedNode)] : []),
      "PROGRESS.md",
    ];
    const merged: Record<string, unknown> = {};
    for (const candidate of candidates) {
      const fullPath = path.join(slicePath, candidate);
      if (!fs.existsSync(fullPath)) continue;
      const fm = parseFrontmatter(fs.readFileSync(fullPath, "utf8"));
      if (Object.keys(fm).length > 0) {
        Object.assign(merged, fm);
      }
    }
    if (Object.keys(merged).length > 0) return merged;

    // Some slices only have a planner-brief at this point.
    // Best-effort: any planner-brief shape. Prefer lowercase .md first so
    // uppercase/mixed-case siblings cannot displace an existing lowercase brief.
    try {
      const entries = fs.readdirSync(slicePath, { withFileTypes: true }).filter((e) => e.isFile());
      const ordered = [
        ...entries.filter((e) => e.name.endsWith(".md")),
        ...entries.filter((e) => !e.name.endsWith(".md") && e.name.toLowerCase().endsWith(".md")),
      ];
      for (const e of ordered) {
        try {
          const fm = parseFrontmatter(fs.readFileSync(path.join(slicePath, e.name), "utf8"));
          if (Object.keys(fm).length > 0) return fm;
        } catch {
          // Single unreadable file — continue to remaining markdown entries.
        }
      }
    } catch {
      // Slice folder unreadable — return empty.
    }
    return {};
  }

  private extractDisplayName(slicePath: string, frontmatter: Record<string, unknown>, fallback: string): string {
    if (typeof frontmatter["title"] === "string") return frontmatter["title"] as string;
    if (typeof frontmatter["slice"] === "string") return frontmatter["slice"] as string;
    // Pull the first H1 from the primary doc.
    for (const candidate of withSpecFirst(["README.md", "IMPLEMENTATION-PRD.md", "PROGRESS.md"])) {
      const fullPath = path.join(slicePath, candidate);
      if (!fs.existsSync(fullPath)) continue;
      const content = fs.readFileSync(fullPath, "utf8");
      const m = content.match(/^# (.+?)$/m);
      if (m && m[1]) return m[1].trim();
    }
    return fallback;
  }

  private extractRailItem(frontmatter: Record<string, unknown>, missionId: string | null): string | null {
    return this.extractExplicitRailItem(frontmatter) ?? missionId;
  }

  private extractExplicitRailItem(frontmatter: Record<string, unknown>): string | null {
    const raw = frontmatter["rail-item"];
    if (typeof raw === "string") {
      // Strip array brackets if YAML parser dropped them as a string ("[PL-008]").
      const stripped = raw.replace(/^\[|\]$/g, "").trim();
      if (stripped.length > 0) return stripped.split(",")[0]!.trim();
    }
    if (Array.isArray(raw) && raw.length > 0 && typeof raw[0] === "string") return raw[0];
    const related = frontmatter["related-rail-items"];
    if (typeof related === "string") {
      const stripped = related.replace(/^\[|\]$/g, "").trim();
      if (stripped.length > 0) return stripped.split(",")[0]!.trim();
    }
    if (Array.isArray(related) && related.length > 0 && typeof related[0] === "string") return related[0];
    return null;
  }

  private extractCommitRefs(frontmatter: Record<string, unknown>): string[] {
    const refs: string[] = [];
    for (const [key, value] of Object.entries(frontmatter)) {
      if (typeof value !== "string") continue;
      // Match keys like phase-a-shipped-commits / target-commit / phase-a-base-commit.
      if (!/commits?$/.test(key)) continue;
      // Comma- or whitespace-separated 7+ char hex tokens are the heuristic.
      const tokens = value.split(/[\s,]+/).filter((t) => /^[0-9a-f]{7,40}$/i.test(t));
      refs.push(...tokens);
    }
    // Dedup while preserving order.
    return Array.from(new Set(refs));
  }

  private mapStatus(raw: string | undefined): SliceStatus {
    return sliceStatusBucket(raw);
  }

  private matchQitems(sliceName: string, served: Set<string> | null): string[] {
    // V0.3.1 slice 17 founder-walk-workspace-state-correctness (walk item 3): the previous implementation unioned substring matches on
    // [sliceName, railItem, missionId]. The missionId term over-matched
    // — every qitem tagged `mission:<id>` appeared under EVERY slice in
    // that mission. Fix: when typed `slice:<name>` tag rows exist for
    // this slice, the missionId substring term is dropped from the
    // union; the typed tag is the authoritative slice membership signal.
    // Substring fallback (including the missionId term) is preserved for
    // slices whose qitem corpus pre-dates the typed-tag convention so
    // legacy mission-aware workspaces don't regress.
    // both tiers now answer from the per-generation batch
    // membership index (TWO scans per generation instead of O(slices) scans;
    // see ensureMembershipIndex). TWO-TIER DOCTRINE unchanged: the SIGNAL
    // tier answers from canonical typed membership ONLY; this DISPLAY tier
    // carries the gated legacy substring fallback. Never promote a
    // display-tier match into a signal. (P3)
    const ids = new Set<string>();
    {
      let index = this.ensureMembershipIndex(served);
      if (!index.knownSlices.has(sliceName)) {
        // Folder created mid-generation: rebuild so the fresh slice resolves
        // membership immediately (parity with the old per-slice queries).
        this.membershipIndex = null;
        this.idAliases = null;
        index = this.ensureMembershipIndex(served);
      }
      // 1. Typed-tag matches (VM-004 authoritative): confirmed rows for this
      // slice, in ts_created DESC/qitem_id DESC scan order, capped at 500
      // confirmed per slice by the builder.
      const typed = index.typedBySlice.get(sliceName);
      if (typed && typed.length > 0) {
        for (const id of typed) ids.add(id);
      } else {
        // 2. Substring fallback — executes ONLY when zero CONFIRMED typed
        // rows exist (the deliberate VM-004 gating). The builder records the
        // exact per-slice eligible terms after it knows whether this mission
        // has adopted typed membership. Term-first assembly preserves the
        // original stable ordering/caps for every eligible term.
        for (const term of index.fallbackTermsBySlice.get(sliceName) ?? []) {
          const bucket = index.fallbackByTerm.get(term);
          if (bucket) for (const id of bucket) ids.add(id);
        }
      }
    }
    // The broad catch that used to wrap this block
    // is REMOVED. It existed for "queue_items table absent", which the schema
    // probe in ensureMembershipIndex now answers structurally. Left in place
    // it would re-swallow a REFUSED build and cache the refusal as an empty
    // detail, defeating the propagation contract: a genuine scan fault must
    // reach the caller, not masquerade as a slice with no membership.
    // V0.3.1 slice 17 walk item 10 — forward-fix #1. Sort qitemIds DESC
    // by ts_created so the slice-detail Queue tab renders newest first
    // (HG-5). The ScopePages.ScopeQueueRollup frontend sort still runs
    // as a belt-and-suspenders measure for code paths that bypass this
    // helper, but the backend is the authoritative consistency point.
    // Fallback to qitem-id lex DESC when ts_created is unavailable (the
    // id encodes the timestamp prefix `qitem-YYYYMMDDHHMMSS-...`).
    const idsArr = Array.from(ids);
    if (idsArr.length <= 1) return idsArr;
    try {
      const placeholders = idsArr.map(() => "?").join(",");
      const tsRows = this.db.prepare(
        `SELECT qitem_id, ts_created FROM queue_items WHERE qitem_id IN (${placeholders})`,
      ).all(...idsArr) as Array<{ qitem_id: string; ts_created: string | null }>;
      const tsByQitemId = new Map<string, string>();
      for (const r of tsRows) if (r.ts_created) tsByQitemId.set(r.qitem_id, r.ts_created);
      idsArr.sort((a, b) => {
        const tsA = tsByQitemId.get(a) ?? a;
        const tsB = tsByQitemId.get(b) ?? b;
        if (tsA === tsB) return 0;
        return tsA < tsB ? 1 : -1; // DESC
      });
    } catch {
      // Sort failure (e.g. ts_created column absent): fall back to
      // qitem-id lex DESC. id format encodes the timestamp so this
      // still yields newest-first in practice.
      idsArr.sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
    }
    return idsArr;
  }

  /** build (or reuse) the per-generation membership index.
   *  TWO queue_items scans per generation, replacing O(slices) per-slice
   *  scans.
   *
   *  SCHEMA IS INSPECTED UP FRONT, never inferred from a
   *  swallowed error:
   *   - queue_items absent -> a structurally EMPTY index that is still
   *     PUBLISHED with its location metadata (knownSlices/terms), so get/list
   *     keep their semantics and no rebuild loop occurs;
   *   - tags column absent -> the typed scan is SKIPPED and Scan 2 uses the
   *     body-only query shape;
   *   - any PRAGMA / typed / fallback EXECUTION failure PROPAGATES to the
   *     caller and NOTHING is published (buckets accumulate locally and are
   *     published only on full success), so an interrupted build can never be
   *     cached as a plausible-but-incomplete answer.
   *
   *   Scan 1 (typed): `tags LIKE '%slice:%'` prefilter, ORDER BY ts_created
   *     DESC, qitem_id DESC (P2 determinism preserved), parseScopeTags as the
   *     authoritative row-level confirm; a row credits EVERY slice it tags;
   *     cap after 500 CONFIRMED per slice (never a pre-confirmation LIMIT —
   *     the B2/VM-004 rule). Global: every location, regardless of `served`.
   *   Scan 2 (fallback): one streamed pass over (body, tags) evaluated
   *     against the term universe of the SERVED zero-typed locations — all of
   *     them for list() and any open withMembershipBatch scope, exactly one
   *     for a standalone uncached get(). Plain ASCII literal terms are all
   *     answered by one AsciiLiteralMatcher pass per haystack; the other
   *     terms share a combined regex that is a PREFILTER only. Every term is
   *     then confirmed per row so overlapping terms all credit (no
   *     consuming-alternation loss). Terms use SQL-LIKE-equivalent
   *     matching (ASCII fold, NUL cut, %/_ wildcards); bucket order is row (rowid)
   *     order — the same order the un-ORDERed per-term `LIMIT 500` queries
   *     returned; cap 500 per term.
   *
   *  `served` is the EXPLICIT scope of the current
   *  public operation — the slice names actually being answered, or null for
   *  "all known locations" — threaded through the call chain (get/list ->
   *  buildRecord/toListEntry -> matchQitems -> here), never ambient state. It
   *  narrows FRONTMATTER READS ONLY: locations, knownSlices, the typed scan
   *  and the all-location typedMissions verdict are established FIRST, so the
   *  cross-slice modern/legacy rule stays byte-identical (R5 differential). */
  private ensureMembershipIndex(served: Set<string> | null): MembershipIndex {
    // OPERATION-scoped, never TTL-scoped: the index lives
    // only for the duration of one public cold list() or one uncached
    // get() (the public entry points clear it), so separate uncached
    // operations always see current queue state — parent-equivalent
    // freshness — while one cold list still shares one batch.
    if (this.membershipIndex) {
      return this.membershipIndex;
    }
    // A cooperative read made for this operation's scope serves its first build, once.
    const prepared = this.preparedMembership;
    if (prepared && sameServedScope(prepared.served, served)) {
      this.preparedMembership = null;
      this.membershipIndex = prepared.index;
      return prepared.index;
    }

    // The same build as readMembershipIndexCooperatively, over synchronous statements on this connection.
    const build = this.membershipBuild(served);
    let step = build.next();
    while (!step.done) {
      if (step.value.kind === "typed") {
        step = build.next(this.db.prepare(TYPED_MEMBERSHIP_SQL).iterate() as Iterable<TypedMembershipRow>);
      } else {
        const scan = this.db.prepare(step.value.tagsColumnPresent ? FALLBACK_MEMBERSHIP_SQL : FALLBACK_BODY_MEMBERSHIP_SQL);
        // The build reads the whole scan as one batch, so this labels the scan as main did. The cooperative read's
        // windows aren't labelled: each is bounded, and a label writes two log records per call.
        runSyncSite("slices.membership_term_scan", () => build.next(scan.iterate() as Iterable<FallbackMembershipRow>));
        step = build.next(null);
      }
    }
    this.membershipIndex = step.value;
    return this.membershipIndex;
  }

  /** The membership build readRowsCooperatively drives: the same scans, read on their own read-only connection one
   *  rowid window at a time, yielding to the event loop between windows. Each scan is one read transaction, so the
   *  fallback scan's snapshot can be newer than the typed scan's. A read or build failure propagates and nothing is
   *  published; the caller hands the index to the next build (withPreparedMembership). */
  private async readMembershipIndexCooperatively(
    file: string,
    served: Set<string> | null,
    roots?: ReadonlyArray<ConfiguredRootResolution>,
  ): Promise<MembershipIndex> {
    const withRoots = <TValue>(fn: () => TValue): TValue => (roots ? this.withCapturedRoots(roots, fn) : fn());
    const build = this.membershipBuild(served);
    let step = withRoots(() => build.next());
    while (!step.done) {
      if (step.value.kind === "typed") {
        const typed = await readRowsCooperatively<TypedMembershipRow & { ts_created: unknown }>(file, "queue_items", TYPED_MEMBERSHIP_WINDOW_SQL, []);
        step = withRoots(() => build.next(inTypedMembershipOrder(typed.rows)));
      } else {
        const sql = step.value.tagsColumnPresent ? FALLBACK_MEMBERSHIP_WINDOW_SQL : FALLBACK_BODY_MEMBERSHIP_WINDOW_SQL;
        await readRowsCooperatively<FallbackMembershipRow>(file, "queue_items", sql, [], undefined, undefined, {
          onWindow: (rows) => { withRoots(() => build.next(rows)); },
        });
        step = withRoots(() => build.next(null));
      }
    }
    return step.value;
  }

  /** One membership build (ensureMembershipIndex's doc above), as a generator that asks its driver for each scan's
   *  rows: the typed scan's in TYPED_MEMBERSHIP_SQL's order, then the fallback scan's in rowid-ordered batches ending
   *  with null. It reads frontmatter and builds the maps itself, so both drivers build the same index. */
  private *membershipBuild(served: Set<string> | null): MembershipBuild {
    const typedBySlice = new Map<string, string[]>();
    const fallbackTermsBySlice = new Map<string, string[]>();
    const fallbackByTerm = new Map<string, string[]>();
    const knownSlices = new Set<string>();

    // SCHEMA TRUTH UP FRONT. The queue_items
    // shape is INSPECTED, never inferred from a swallowed scan error: a
    // failing scan used to be recorded as "tags column missing", silently
    // degrading membership under a false structural label. PRAGMA answers
    // the structural question; every EXECUTION failure below then propagates.
    const columns = this.db.prepare(`PRAGMA table_info(queue_items)`).all() as Array<{ name: string }>;
    // Zero columns is the ONE structural degradation: the table does not
    // exist (a harness without the migration). Membership is structurally
    // empty — but the index is still PUBLISHED with its location metadata so
    // get/list keep today's semantics and no rebuild loop occurs.
    const tableAbsent = columns.length === 0;
    const tagsColumnPresent = columns.some((c) => c.name === "tags");

    // GLOBAL facts first — locations and knownSlices are cheap (a directory
    // walk, no file reads) and must cover EVERY location regardless of scope:
    // the typed scan and the mission-level verdict below depend on them.
    const locations = this.readSliceLocations();
    for (const location of locations) knownSlices.add(location.name);

    // Scan 1 — typed membership. Runs ONLY when the schema probe found the
    // tags column; its absence is structural and skips the scan (no catch
    // needed to discover it). An EXECUTION failure here propagates: it is a
    // real fault, not a shape fact, and must not be laundered into a
    // "tags column missing" degrade nor allow a later fallback scan.
    if (!tableAbsent && tagsColumnPresent) {
      const typedRows = (yield { kind: "typed" }) as Iterable<TypedMembershipRow>;
      const scanOrder = new Map<string, number>();
      runSyncSite("slices.membership_typed_scan", () => {
        for (const r of typedRows) {
          if (this.projectId && !belongsToProject(r.tags, this.projectIds)) continue;
          scanOrder.set(r.qitem_id, scanOrder.size);
          for (const tagged of parseScopeTags(r.tags).slices) {
            const bucket = typedBySlice.get(tagged);
            if (!bucket) typedBySlice.set(tagged, [r.qitem_id]);
            else if (bucket.length < 500) bucket.push(r.qitem_id);
          }
        }
      });

      // A tag may name a slice by its frontmatter id instead of its directory
      // name. Fold such rows into that slice's bucket. The id map is read only
      // when some tag matches no directory name.
      const unresolved = [...typedBySlice.keys()].filter((key) => !knownSlices.has(key));
      if (unresolved.length > 0) {
        const { nameById } = this.sliceIdAliases();
        for (const id of unresolved) {
          const name = nameById.get(id);
          if (!name) continue;
          const merged = new Set([...(typedBySlice.get(name) ?? []), ...typedBySlice.get(id)!]);
          const ordered = [...merged].sort((a, b) => scanOrder.get(a)! - scanOrder.get(b)!);
          typedBySlice.set(name, ordered.slice(0, 500));
        }
      }
    }

    // Scan 2 — fallback buckets for the zero-typed slices' eligible term
    // universe. A typed sibling marks a mission modern: its zero-typed slices
    // retain their own name and any explicitly authored rail, but omit both
    // missionId and a rail value merely defaulted from missionId. Legacy
    // missions with no typed slice preserve the complete old term order.
    const typedMissions = new Set<string>();
    for (const location of locations) {
      if (location.missionId && (typedBySlice.get(location.name)?.length ?? 0) > 0) {
        typedMissions.add(location.missionId);
      }
    }
    // Frontmatter is read HERE and only here, and
    // only for locations that can actually consult fallback terms: those the
    // current operation SERVES and that have no confirmed typed membership.
    // A served slice with typed rows returns from typedBySlice and never
    // touches these terms, so it needs no membership frontmatter at all.
    // Everything the eligibility rule depends on (locations, typedBySlice,
    // typedMissions over ALL locations) is already fixed above, so narrowing
    // these reads cannot move the modern/legacy verdict.
    //
    // The authored/default rail distinction is drawn HERE, where the terms are
    // built: it matters only for modern missions, because a default-derived
    // rail IS the mission id and must not reintroduce the mission-wide
    // fallback that typed sibling membership disables.
    const fallbackTerms = new Set<string>();
    for (const location of locations) {
      const slice = location.name;
      if (served !== null && !served.has(slice)) continue;
      const typed = typedBySlice.get(slice);
      if (typed && typed.length > 0) continue;
      const frontmatter = this.readPrimaryFrontmatter(location.physicalSlicePath);
      const railItem = this.extractRailItem(frontmatter, location.missionId);
      const explicitRailItem = this.extractExplicitRailItem(frontmatter);
      const modernMission = location.missionId !== null && typedMissions.has(location.missionId);
      const terms = Array.from(new Set(
        [
          slice,
          modernMission ? explicitRailItem : railItem,
          modernMission ? null : location.missionId,
        ].filter((v): v is string => !!v),
      ));
      fallbackTermsBySlice.set(slice, terms);
      for (const term of terms) fallbackTerms.add(term);
    }
    if (!tableAbsent && fallbackTerms.size > 0) {
      const termList = Array.from(fallbackTerms);
      // Plain ASCII terms (names without `_`, `%`, non-ASCII or U+0000) are
      // answered by ONE transition pass over the raw haystack plus a visit per
      // matched output (AsciiLiteralMatcher), instead of a single RegExp
      // alternating every term; a row that matches still gets per-term work
      // below. Only the remaining terms keep the translated-LIKE regex, with
      // its own prefilter, so the matched set is unchanged.
      const literalIdOfTerm = new Int32Array(termList.length).fill(-1);
      const literalTerms: string[] = [];
      termList.forEach((term, index) => {
        if (!AsciiLiteralMatcher.eligible(term)) return;
        literalIdOfTerm[index] = literalTerms.length;
        literalTerms.push(term);
      });
      const literal = literalTerms.length > 0 ? new AsciiLiteralMatcher(literalTerms) : null;
      const literalMarks = new Uint32Array(literalTerms.length);
      const patternRegexes = termList.map((term, index) =>
        literalIdOfTerm[index] === -1 ? new RegExp(likeBoundPatternToRegExpSource(term), LIKE_REGEXP_FLAGS) : null,
      );
      const patternSources = patternRegexes.filter((re): re is RegExp => re !== null).map((re) => `(?:${re.source})`);
      const patternPrefilter = patternSources.length > 0 ? new RegExp(patternSources.join("|"), LIKE_REGEXP_FLAGS) : null;
      // Buckets accumulate LOCALLY and are published
      // to the index only after the scan completes. Previously they were
      // pre-seeded on the published map and a broad catch let a partially
      // filled result be cached as authoritative: an interrupted build served
      // a plausible-but-incomplete membership. An execution failure now
      // propagates and NOTHING is published.
      const localBuckets = new Map<string, string[]>();
      for (const term of termList) localBuckets.set(term, []);
      let stamp = 0;
      for (
        let batch = (yield { kind: "fallback", tagsColumnPresent }) as Iterable<FallbackMembershipRow> | null;
        batch !== null;
        batch = (yield { kind: "fallback", tagsColumnPresent }) as Iterable<FallbackMembershipRow> | null
      ) for (const r of batch) {
        if (this.projectId && !belongsToProject(r.tags, this.projectIds)) continue;
        // A non-TEXT value (a BLOB) failed the build here before this matcher:
        // asciiFold/sqliteVisiblePrefix threw on it. The literal pass reads
        // code units and would skip it silently, so fail it the same way.
        if (typeof r.body !== "string" || (r.tags != null && typeof r.tags !== "string")) {
          throw new TypeError(`queue_items row ${r.qitem_id}: body and tags must be TEXT`);
        }
        // Stamps tell this row's marks from earlier rows' without clearing;
        // restart them before the Uint32 wraps.
        if (stamp === 0xffffffff) {
          literalMarks.fill(0);
          stamp = 0;
        }
        stamp++;
        // Both haystacks are scanned (no short-circuit) so every literal hit is marked.
        const bodyHit = literal !== null && literal.scan(r.body, literalMarks, stamp);
        const tagsHit = literal !== null && r.tags != null && literal.scan(r.tags, literalMarks, stamp);
        let hayBody: string | null = null;
        let hayTags: string | null = null;
        let patternHit = false;
        if (patternPrefilter) {
          hayBody = asciiFold(sqliteVisiblePrefix(r.body));
          hayTags = r.tags != null ? asciiFold(sqliteVisiblePrefix(r.tags)) : null;
          patternHit = patternPrefilter.test(hayBody) || (hayTags !== null && patternPrefilter.test(hayTags));
        }
        if (!bodyHit && !tagsHit && !patternHit) continue;
        for (let index = 0; index < termList.length; index++) {
          const literalId = literalIdOfTerm[index]!;
          const re = patternRegexes[index];
          const hit = literalId !== -1
            ? literalMarks[literalId] === stamp
            : patternHit && (re!.test(hayBody!) || (hayTags !== null && re!.test(hayTags)));
          if (hit) {
            const bucket = localBuckets.get(termList[index]!)!;
            if (bucket.length < 500) bucket.push(r.qitem_id);
          }
        }
      }
      for (const [term, ids] of localBuckets) fallbackByTerm.set(term, ids);
    }

    return { typedBySlice, fallbackTermsBySlice, fallbackByTerm, knownSlices };
  }

  private discoverMissionIds(): Set<string> {
    const missionIds = new Set<string>();
    for (const { physicalPath: root } of this.sliceRootResolutions()) {
      let entries: fs.Dirent[];
      try { entries = fs.readdirSync(root, { withFileTypes: true }); }
      catch { continue; }
      for (const entry of entries) {
        if ((!entry.isDirectory() && !entry.isSymbolicLink()) || entry.name.startsWith(".")) continue;
        // Project readers treat every non-dot directory or symlink entry as a mission;
        // ownership needs only its name and never follows a sibling link.
        missionIds.add(entry.name);
      }
    }
    return missionIds;
  }

  private proofDirectoryMissionOwner(dirName: string, missionIds: ReadonlySet<string>): string | null {
    let owner: string | null = null;
    for (const candidate of missionIds) {
      if (!dirName.startsWith(candidate)) continue;
      const separator = dirName[candidate.length];
      if (separator !== "-" && separator !== "." && separator !== "_") continue;
      if (!owner || candidate.length > owner.length) owner = candidate;
    }
    return owner;
  }

  private findProofPacket(sliceName: string, missionId: string | null): SliceProofPacket | null {
    if (!this.dogfoodEvidenceRoot) return null;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(this.dogfoodEvidenceRoot, { withFileTypes: true });
    } catch {
      return null;
    }

    // Qualified proof directories use the observed `<mission>-<slice>` form:
    // the literal mission ID must lead the name at a separator boundary. If
    // known mission IDs overlap, the longest prefix owns the directory. This
    // is a fixture-supported rule, not a historically documented contract.
    // Unqualified reads retain their legacy slice-only token match. Once a
    // qualified directory is attributed, slice tokens match against the
    // remainder after that mission prefix and separator (`vN` handling unchanged);
    // latest mtime remains the tie-break among same-mission matches.
    let knownMissionIds: Set<string> | null = null;
    if (missionId) {
      knownMissionIds = this.discoverMissionIds();
      knownMissionIds.add(missionId);
    }
    const sliceTokens = sliceName.split("-").filter((t) => t.length > 0 && !/^v\d+$/.test(t));
    const matches: { dirent: fs.Dirent; mtime: number }[] = [];
    for (const dirent of entries) {
      if (!dirent.isDirectory()) continue;
      if (knownMissionIds && this.proofDirectoryMissionOwner(dirent.name, knownMissionIds) !== missionId) continue;
      const tokenSource = knownMissionIds && missionId ? dirent.name.slice(missionId.length + 1) : dirent.name;
      const dirTokenSet = new Set(tokenSource.split(/[-._]/).filter((t) => t.length > 0));
      const allTokensPresent = sliceTokens.every((t) => dirTokenSet.has(t));
      if (!allTokensPresent) continue;
      try {
        const st = fs.statSync(path.join(this.dogfoodEvidenceRoot, dirent.name));
        matches.push({ dirent, mtime: st.mtimeMs });
      } catch {
        // skip
      }
    }
    if (matches.length === 0) return null;
    matches.sort((a, b) => b.mtime - a.mtime);
    const winner = matches[0]!;
    const absPath = path.join(this.dogfoodEvidenceRoot, winner.dirent.name);
    return this.scanProofPacket(absPath, winner.dirent.name, winner.mtime);
  }

  private scanProofPacket(absPath: string, dirName: string, mtimeMs: number): SliceProofPacket {
    const markdownFiles: { rel: string; mtime: number }[] = [];
    const screenshots: string[] = [];
    const videos: string[] = [];
    const traces: string[] = [];

    const walk = (dir: string, relPrefix: string): void => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full, rel);
          continue;
        }
        if (!entry.isFile()) continue;
        const lower = entry.name.toLowerCase();
        if (lower.endsWith(".md")) {
          try {
            const st = fs.statSync(full);
            markdownFiles.push({ rel, mtime: st.mtimeMs });
          } catch {
            markdownFiles.push({ rel, mtime: 0 });
          }
        } else if (lower.endsWith(".png") || lower.endsWith(".jpg") || lower.endsWith(".jpeg") || lower.endsWith(".gif") || lower.endsWith(".webp")) {
          screenshots.push(rel);
        } else if (lower.endsWith(".mp4") || lower.endsWith(".webm") || lower.endsWith(".mov")) {
          videos.push(rel);
        } else if (lower.endsWith(".zip") && rel.includes("trace")) {
          traces.push(rel);
        }
      }
    };

    walk(absPath, "");
    markdownFiles.sort((a, b) => b.mtime - a.mtime);

    return {
      dirName,
      absPath,
      markdownFiles: markdownFiles.map((m) => m.rel),
      screenshots: screenshots.sort(),
      videos: videos.sort(),
      traces: traces.sort(),
      mtime: new Date(mtimeMs).toISOString(),
    };
  }

  private computeLastActivity(slicePath: string, qitemIds: string[], proofPacket: SliceProofPacket | null): string | null {
    let maxMs = 0;
    try {
      const st = fs.statSync(slicePath);
      maxMs = Math.max(maxMs, st.mtimeMs);
    } catch {
      // ignore
    }
    if (qitemIds.length > 0) {
      try {
        const placeholders = qitemIds.map(() => "?").join(",");
        const row = this.db.prepare(
          `SELECT MAX(ts_updated) AS mx FROM queue_items WHERE qitem_id IN (${placeholders})`
        ).get(...qitemIds) as { mx: string | null } | undefined;
        if (row?.mx) {
          const ms = Date.parse(row.mx);
          if (!Number.isNaN(ms)) maxMs = Math.max(maxMs, ms);
        }
      } catch {
        // ignore (queue_items absent)
      }
    }
    if (proofPacket) {
      const ms = Date.parse(proofPacket.mtime);
      if (!Number.isNaN(ms)) maxMs = Math.max(maxMs, ms);
    }
    return maxMs > 0 ? new Date(maxMs).toISOString() : null;
  }

  private listSliceFiles(slicePath: string): string[] {
    try {
      return fs.readdirSync(slicePath, { withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => e.name)
        .sort();
    } catch {
      return [];
    }
  }
}

// --- frontmatter parser (intentionally minimal; YAML lite) ---

export function parseFrontmatter(content: string): Record<string, unknown> {
  if (!content.startsWith(FRONTMATTER_DELIM)) return {};
  const rest = content.slice(FRONTMATTER_DELIM.length);
  const endIdx = rest.indexOf(`\n${FRONTMATTER_DELIM}`);
  if (endIdx === -1) return {};
  const body = rest.slice(0, endIdx);
  const out: Record<string, unknown> = {};
  for (const line of body.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const colonIdx = trimmed.indexOf(":");
    if (colonIdx === -1) continue;
    const key = trimmed.slice(0, colonIdx).trim();
    let value = trimmed.slice(colonIdx + 1).trim();
    // Strip wrapping quotes.
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

/** V0.3.1 slice 13 walk-item 7 — parse `workflow_spec: <name>@<version>`
 *  frontmatter into a structured ref. Returns null when the value is
 *  missing, non-string, or doesn't match the `<name>@<version>` shape.
 *  Exported so the missions route can reuse the same parser on the
 *  mission README's frontmatter. */
/**
 * OPR.0.3.2.17 — extract a short description from slice frontmatter.
 * Tries `description` first, then `summary`. Returns null when both
 * are absent or non-string. Whitespace trimmed; empty strings become
 * null so the adapter's graceful-empty fallback fires.
 */
export function extractDescription(frontmatter: Record<string, unknown>): string | null {
  for (const key of ["description", "summary"]) {
    const v = frontmatter[key];
    if (typeof v === "string") {
      const trimmed = v.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return null;
}

export function parseWorkflowSpecRef(raw: unknown): WorkflowSpecRef | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const atIdx = trimmed.lastIndexOf("@");
  if (atIdx <= 0 || atIdx === trimmed.length - 1) return null;
  const name = trimmed.slice(0, atIdx).trim();
  const version = trimmed.slice(atIdx + 1).trim();
  if (!name || !version) return null;
  return { name, version };
}
