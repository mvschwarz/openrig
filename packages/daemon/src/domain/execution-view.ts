import { physicalSessionName } from "./session-registry.js";
import { resolveNodeFile } from "./scope/node-file.js";
import { belongsToProject, projectTagIds } from "./workspace/project-catalog.js";
import { inspectGraph } from "./workflow-reconciliation.js";
import { createProofPolicyRead, readMissionReadiness, readProjectReadinessAsync, readSliceReadiness } from "./proof/judgments.js";
import { lifecycleObligations } from "./lifecycle-obligations.js";
import { renderWorkflowProjectCommand } from "./workflow-projector.js";
import { QueueWakeRepository } from "./queue-wake-repository.js";
import { localQueueWakeSource, readWithCurrentParkBoundary } from "./current-park-arm.js";
import { isTypedGateBlocker, placeTagOf } from "./queue-repository.js";
// S27 (OPR.0.5.6.27) — the execution view: one JSON document answering the six
// execution questions (who-where, sequencing, care-dial, done-ness-by-rung, park
// honesty, parallelism health), EVERY field derived at read time.
//
// The laws this module obeys (design contract, DESIGN-execution-view-data-contract):
// - DERIVED, NEVER AUTHORED: no field is copied from a label a human wrote about
//   state; volatile facts come from the DB, slice frontmatter, git, statfs, and
//   the daemon's own build stamp — at read time, per call. No cache, no scheduler.
// - INDETERMINATE FLOOR: an unreachable or unconfigured source renders the string
//   "INDETERMINATE" (with a named basis), never idle/dead/done/false.
// - THE LADDER IS THE SCHEMA: done-ness is five named rungs
//   (locked/built/reviewed/folded/adopted); a single "done" boolean does not exist.
//   What a team recorded about a slice (its `status:` word, a `merged:<pr>` report)
//   is shown beside the rungs as labelled testimony and never sets one.
// - PROJECTION, NOT AUTHORITY: every cell carries the row/artifact/command that
//   makes it one command from source.
//
// Data conventions consumed (landed with this slice):
// - EC-1: slice frontmatter `depends_on:` + `SOFT-AFTER: [ids] — reason` line in
//   the Territory section (exact regex below — a designated machine line, not
//   prose scraping).
// - EC-2: the latest queue row tagged `format:wave-map-v1` carries a fenced
//   ```json block with {waves:[{id,slices,serialized_order?,review_model?}]}.
//   Dial: frontmatter `approved-spec-dial`.
// - EC-3: dispatch batons carry a body line `worktree_path=<path>`; rows without
//   it join by naming only and are marked fragile_join.

import * as fs from "node:fs";
import * as path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { parse as parseYaml } from "yaml";
import type Database from "better-sqlite3";
import { parseFrontmatter, sliceStatusBucket } from "./slices/slice-indexer.js";
import { lastInboxCheckInAt, lastMeaningfulTransition } from "./queue-waiting.js";
import { derivePickup, readPickupCompaction, type PickupCompactionReader } from "./queue-pickup.js";
import { resolveWorkNodeDirs } from "./current-work.js";
import { resolveLegacyTopologyRigsRoot } from "./user-settings/settings-store.js";
import { BUILD_INFO, type BuildInfo } from "../build-info.js";
import { validateMissionComposition } from "./lifecycle-manifest.js";
import { cooperativeReadFile, readRowsCooperatively } from "./execution-candidate-reader.js";
import { recordSlowDiagnostic } from "./sync-site-wrap.js";

export const INDETERMINATE = "INDETERMINATE" as const;
export type Indeterminate = typeof INDETERMINATE;

export interface ExecutionViewDeps {
  db: Database.Database;
  /** The missions root (workspace.slices_root). Null => fs-derived sections floor
   *  to INDETERMINATE; the queue-derived sections still answer. */
  slicesRoot: () => string | null;
  /** THE one activity oracle (S19 locked contract): SeatActivityService's
   *  ARBITRATED seat-keyed read — the same source rig ps, node inventory, and
   *  parked-query consume. The vocabulary (working | idle-at-prompt | unknown)
   *  and the separate needsInput {count, reason} pass through UNTRANSLATED —
   *  this module never re-arbitrates. sessions.status and the parallel
   *  AgentActivityStore ingest are NOT acceptable stand-ins (live specimen:
   *  working lanes labeled `superseded`). Absent => INDETERMINATE floors. */
  seatActivity?: {
    getSeatStateBySession(sessionName: string): {
      activity: "working" | "idle-at-prompt" | "unknown";
      needsInput: { count: number; reason: string | null };
      decidedBy: string | null;
      changedAt: string;
      backgroundWork?: { observedAt: string } | null;
    } | null;
  };
  pickupCompaction?: PickupCompactionReader;
  /** The owner's answered permission-prompt waits (AgentActivityStore.endedPersonWaits), the reader the queue's own pickup
   *  reading uses, so a row reads the same here as through the queue. Absent, the wait counts as none. */
  personWait?: (session: string, sinceMs: number, untilMs: number) => { waitedMs: number; lastEndedAt: string } | null;
  now?: () => Date;
  buildInfo?: BuildInfo;
  /** Injectable for tests; synchronous fakes are also accepted. */
  exec?: (cmd: string, args: string[]) => string | Promise<string>;
  /** Injectable rigs root for review-artifact scanning (tests). */
  rigsRoot?: () => string;
}

interface QueueRowLite {
  summary?: string | null;
  qitem_id: string;
  source_session: string;
  destination_session: string;
  state: string;
  tags: string | null;
  body: string | null;
  claimed_at: string | null;
  last_heartbeat: string | null;
  blocked_on: string | null;
  ts_created: string;
  ts_updated: string;
  post_claim_motion?: number;
}

const execFileAsync = promisify(execFile);

async function defaultExec(cmd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(cmd, args, { encoding: "utf8", timeout: 5000 });
  return stdout.trim();
}

function parseTags(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return raw.split(",").map((s) => s.trim()).filter(Boolean);
  }
}

/** EC-3 — the designated machine line, exact. */
const WORKTREE_LINE = /^worktree_path=(\S+)$/m;
/** EC-1 — the designated soft-edge machine line, exact. */
const SOFT_AFTER_LINE = /^SOFT-AFTER:\s*\[([^\]]*)\]/m;
/** EC-2 — the fenced JSON block in a wave-map row body. */
const WAVE_MAP_BLOCK = /```json\s*\n([\s\S]*?)\n```/;

/** Frontmatter values arrive as raw strings from parseFrontmatter; EC-1 writes
 *  inline JSON arrays (`depends_on: ["OPR..."]`), so parse that shape here. */
function parseArrayField(v: unknown): string[] | Indeterminate {
  if (Array.isArray(v)) return v.map(String);
  if (typeof v === "string" && v.trim().startsWith("[")) {
    try {
      const parsed = JSON.parse(v.trim());
      return Array.isArray(parsed) ? parsed.map(String) : INDETERMINATE;
    } catch {
      return INDETERMINATE;
    }
  }
  return INDETERMINATE;
}

const SLICE_TAG = /^slice:(.+)$/;
const CANDIDATE_TAG = /^candidate:(.+)$/;
/** A recorded merge report: `merged:<pr-number>` on a row bound to the slice. */
const MERGED_TAG = /^merged:(\d+)$/;
/** `recorded_at` is when the row recorded the merge, not when it happened. `linked`
 *  is true when the same row's `candidate:<sha>` resolves to the slice's built commit. */
interface MergeReport { pr: string; row: string; recorded_at: string; linked: boolean }

/** Candidate identity is a COMMIT, not a string. Production carries mixed forms —
 *  abbreviated tags (`dced9edb0`), full 40-hex artifact fields, and annotated
 *  fields (`dced9edb0 (exact tip over base …)`). Extract the leading hex token;
 *  anything without one is malformed and floors excluded, never matched. */
const SHA_TOKEN = /^([0-9a-fA-F]{7,40})(?:\b|$)/;
function extractShaToken(raw: string | null): string | null {
  if (!raw) return null;
  const m = raw.trim().match(SHA_TOKEN);
  return m?.[1] ? m[1].toLowerCase() : null;
}

/** Resolve a (possibly abbreviated) sha token to its full commit id via the repo
 *  context. Ambiguous or non-resolving tokens return null — raw prefix string
 *  equality is never accepted as commit identity. */
async function resolveCommit(
  exec: NonNullable<ExecutionViewDeps["exec"]>,
  repoCtx: string,
  token: string,
  cache: Map<string, string | null>,
): Promise<string | null> {
  if (cache.has(token)) return cache.get(token) ?? null;
  let full: string | null = null;
  try {
    full = (await exec("git", ["-C", repoCtx, "rev-parse", "--verify", `${token}^{commit}`])).toLowerCase();
  } catch {
    full = null; // ambiguous, unknown, or malformed at the object store — floors honestly
  }
  cache.set(token, full);
  return full;
}

/** Numeric-aware compare of release-mission dir names (release-0.5.10 > release-0.5.6). */
function compareReleaseDirs(a: string, b: string): number {
  const nums = (s: string) => (s.match(/\d+/g) ?? []).map(Number);
  const na = nums(a);
  const nb = nums(b);
  for (let i = 0; i < Math.max(na.length, nb.length); i++) {
    const d = (na[i] ?? -1) - (nb[i] ?? -1);
    if (d !== 0) return d;
  }
  return a.localeCompare(b);
}

function missionReferences(missionsRoot: string | null, mission: string): string[] {
  const references = new Set([mission]);
  if (!missionsRoot) return [...references];
  try {
    const nodeFile = resolveNodeFile(path.join(missionsRoot, mission));
    if (!nodeFile) return [...references];
    const fm = parseFrontmatter(fs.readFileSync(nodeFile, "utf8"));
    if (typeof fm["id"] === "string") references.add(fm["id"] as string);
  } catch {
    // A missing authored node is valid legacy state; the directory name still binds.
  }
  return [...references];
}

/** The mission: tags a row carries, as written. */
function missionTags(raw: string | null): string[] {
  return parseTags(raw).filter((t) => t.startsWith("mission:")).map((t) => t.slice("mission:".length));
}

/** A row that carries a mission: tag binds only to the mission that tag names, by exact
 *  match; a body mention binds only a row with no mission: tag at all. The SQL LIKE that
 *  selects candidates is a substring match, so `mission:AB` and a body that merely
 *  mentions `A` both reach this check and are decided here. */
function rowBindsToMission(raw: string | null, references: readonly string[]): boolean {
  const tagged = missionTags(raw);
  return tagged.length === 0 || tagged.some((t) => namesMission(t, references));
}

/** Exact match, folding ASCII case the way the SQL LIKE that selects candidates does. */
function namesMission(tag: string, references: readonly string[]): boolean {
  const fold = (value: string): string => value.replace(/[A-Z]/g, (c) => c.toLowerCase());
  return references.some((reference) => fold(reference) === fold(tag));
}

interface SliceFacts {
  dir: string;
  specPath: string;
  id: string | Indeterminate;
  frontmatter: Record<string, unknown>;
  body: string;
}

function readMissionSlices(missionsRoot: string, mission: string): SliceFacts[] {
  const slicesDir = path.join(missionsRoot, mission, "slices");
  let entries: string[];
  try {
    entries = fs.readdirSync(slicesDir);
  } catch {
    return [];
  }
  const out: SliceFacts[] = [];
  for (const dir of entries.sort()) {
    const specPath = resolveNodeFile(path.join(slicesDir, dir));
    if (!specPath) continue;
    let raw: string;
    try {
      raw = fs.readFileSync(specPath, "utf8");
    } catch {
      continue;
    }
    const fm = parseFrontmatter(raw);
    out.push({
      dir,
      specPath,
      id: typeof fm["id"] === "string" ? (fm["id"] as string) : INDETERMINATE,
      frontmatter: fm,
      body: raw.replace(/^---\n[\s\S]*?\n---\n?/, ""),
    });
  }
  return out;
}

/** Locate the slice facts for a dep id, resolving out-of-mission deps to their
 *  own release dir by id prefix (OPR.0.5.5.x -> release-0.5.5). Exported for its test. */
export function resolveDep(
  depId: string,
  current: SliceFacts[],
  missionsRoot: string | null,
  cache: Map<string, SliceFacts | null>,
): SliceFacts | null {
  const inMission = current.find((s) => s.id === depId);
  if (inMission) return inMission;
  if (cache.has(depId)) return cache.get(depId) ?? null;
  let found: SliceFacts | null = null;
  // Any project's prefix (dot-id's 2-3 uppercase letters), so a nested project's own release ids resolve too.
  const m = depId.match(/^[A-Z]{2,3}\.(\d+\.\d+\.\d+)\.\d+$/);
  if (m && missionsRoot) {
    const releaseDir = `release-${m[1]}`;
    for (const s of readMissionSlices(missionsRoot, releaseDir)) {
      if (s.id === depId) {
        found = s;
        break;
      }
    }
  }
  cache.set(depId, found);
  return found;
}

interface WaveMapData {
  rowId: string | Indeterminate;
  waves: { id: string; slices: string[]; serialized_order?: string[]; review_model?: string }[];
}

interface ArrangementSlice {
  plannedOwners: Array<{ component: string; owner: string; source: string }>;
  path: string;
  order: number;
  wave?: string;
  reviewModel?: string;
  dependsOn?: string[];
}

function isValidGitRef(ref: string): boolean {
  if (typeof ref !== "string" || !ref || ref.startsWith("-") || ref === "@") return false;
  if (ref.startsWith("/") || ref.endsWith("/") || ref.includes("//")) return false;
  if (ref.includes("..") || ref.includes("@{") || ref.endsWith(".")) return false;
  if (/[\s\x00-\x1f\x7f~^:?*\[\\]/.test(ref)) return false;
  const parts = ref.split("/");
  for (const part of parts) {
    if (part.startsWith(".") || part.endsWith(".lock") || part === "") return false;
  }
  return true;
}

type ArrangementData =
  | { state: "missing"; missionPath: string }
  | { state: "malformed"; missionPath: string; warning: string; declaredIntegrationRef?: string }
  | {
      state: "valid";
      missionPath: string;
      byId: Map<string, ArrangementSlice>;
      byDir: Map<string, ArrangementSlice>;
      guidance: Array<{ label: string; text: string; source: string; wave?: string }>;
      integrationRef?: string;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function hasTable(db: Database.Database, table: string): boolean {
  return Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table));
}

function hasColumn(db: Database.Database, table: string, column: string): boolean {
  if (!hasTable(db, table)) return false;
  return db.prepare(`PRAGMA table_info(${table})`).all().some((row) => (row as { name?: string }).name === column);
}

/** The packet's own renderer, so the view and the packet's Continuation print one command. */
function lifecycleProjectAction(input: {
  instanceId: string;
  packetId: string;
  stepId: string;
  acceptance: Record<string, unknown> | null;
  binding: Record<string, unknown> | null;
}): string {
  const acceptance = input.acceptance
    ? {
        candidate: String(input.acceptance["candidate"]),
        verdicts: Array.isArray(input.acceptance["verdicts"])
          ? input.acceptance["verdicts"].filter((value): value is string => typeof value === "string")
          : [],
        evidence_ref: String(input.acceptance["evidence_ref"]),
      }
    : undefined;
  return renderWorkflowProjectCommand({
    instanceId: input.instanceId,
    packetId: input.packetId,
    step: { id: input.stepId, acceptance },
    binding: input.binding,
  });
}

/**
 * S06 lifecycle projection for the existing execution view. Mutable owner,
 * queue state, and blocker facts are joined from queue_items at read time;
 * lifecycle_binding_json carries identity/provenance only. Older databases
 * have no migration-079 columns and therefore return an honest empty list.
 */
function readLifecycleExecutions(db: Database.Database, mission: string, projectIds?: readonly string[]): Array<Record<string, unknown>> {
  if (!hasColumn(db, "workflow_instances", "lifecycle_binding_json")) return [];
  const rows = db.prepare(
    `SELECT wi.*, ws.spec_json
       FROM workflow_instances wi
       LEFT JOIN workflow_specs ws
         ON ws.name = wi.workflow_name AND ws.version = wi.workflow_version
      WHERE wi.lifecycle_binding_json IS NOT NULL
      ORDER BY wi.created_at, wi.instance_id`,
  ).all() as Array<Record<string, unknown>>;
  const hasBindings = hasTable(db, "workflow_frontier_bindings");
  const hasFailures = hasTable(db, "workflow_failure_occurrences");
  const wakes = new QueueWakeRepository(db);
  const output: Array<Record<string, unknown>> = [];
  for (const row of rows) {
    const binding = parseJsonRecord(row["lifecycle_binding_json"]);
    const identity = isRecord(binding["identity"]) ? binding["identity"] as Record<string, unknown> : {};
    if (identity["mission"] !== mission || (projectIds && !projectIds.includes(String(identity["project"])))) continue;
    const instanceId = String(row["instance_id"]);
    const frontier = parseJsonStringList(row["current_frontier_json"]);
    const specRoot = parseJsonRecord(row["spec_json"]);
    const steps = Array.isArray(specRoot["steps"])
      ? (specRoot["steps"] as unknown[]).filter(isRecord)
      : [];
    const unknowns: string[] = [];
    const packets = frontier.map((packetId) => {
      const matches = hasBindings
        ? db.prepare(`SELECT * FROM workflow_frontier_bindings WHERE instance_id = ? AND packet_id = ?`).all(instanceId, packetId) as Array<Record<string, unknown>>
        : [];
      const packet = db.prepare(
        `SELECT * FROM queue_items WHERE qitem_id = ?`,
      ).get(packetId) as Record<string, unknown> | undefined;
      const transition = hasTable(db, "queue_transitions") ? db.prepare(
        `SELECT ts, state, transition_note, actor_session FROM queue_transitions
          WHERE qitem_id = ? ORDER BY transition_id DESC LIMIT 1`,
      ).get(packetId) ?? null : null;
      const wake = wakes.getStatus(packetId);
      const blocker = typeof packet?.blocked_on === "string" ? db.prepare(
        `SELECT qitem_id, summary, destination_session, state, evidence_ref FROM queue_items WHERE qitem_id = ?`,
      ).get(packet.blocked_on) ?? null : null;
      const schedule = wake && wake.kind !== "blocker" && hasTable(db, "watchdog_jobs") ? db.prepare(
        `SELECT policy, interval_seconds, last_evaluation_at FROM watchdog_jobs WHERE job_id = ?`,
      ).get(wake.ref) ?? null : null;
      if (matches.length !== 1) unknowns.push(`frontier packet ${packetId} has ${matches.length} step bindings`);
      if (!packet) unknowns.push(`frontier packet ${packetId} has no queue row`);
      const stepId = matches.length === 1 ? String(matches[0]!["step_id"]) : null;
      const step = stepId ? steps.find((candidate) => candidate["id"] === stepId) : undefined;
      const acceptance = step && isRecord(step["acceptance"]) ? step["acceptance"] : null;
      return {
        packet_id: packetId,
        step_id: stepId ?? INDETERMINATE,
        owner: packet?.destination_session ?? INDETERMINATE,
        queue_state: packet?.state ?? INDETERMINATE,
        blocked_on: packet?.blocked_on ?? null,
        blocker,
        summary: packet?.summary ?? null,
        evidence_ref: packet?.evidence_ref ?? null,
        objective: step?.["objective"] ?? null,
        latest_transition: transition,
        wake,
        wake_schedule: schedule,
        depends_on: step && Array.isArray(step["depends_on"]) ? step["depends_on"] : [],
        gate: step && isRecord(step["gate"]) ? step["gate"] : null,
        acceptance,
        targeted_action: matches.length === 1 && packet
          ? lifecycleProjectAction({ instanceId, packetId, stepId: stepId!, acceptance, binding })
          : INDETERMINATE,
      };
    });
    const failures = hasFailures
      ? (db.prepare(
          `SELECT occurrence_id, step_id, failure_reason, status, redrive_packet_id, failed_at, resolved_at
             FROM workflow_failure_occurrences WHERE instance_id = ? ORDER BY failed_at, occurrence_id`,
        ).all(instanceId) as Array<Record<string, unknown>>).map((failure) => ({
          occurrence_id: failure["occurrence_id"],
          step_id: failure["step_id"],
          status: failure["status"],
          failure_reason: failure["failure_reason"],
          redrive_packet_id: failure["redrive_packet_id"],
          failed_at: failure["failed_at"],
          resolved_at: failure["resolved_at"],
          targeted_action:
            failure["status"] === "unresolved" &&
            row["status"] !== "completed" &&
            row["status"] !== "aborted"
            ? `rig workflow resume ${instanceId} --occurrence ${String(failure["occurrence_id"])}`
            : null,
        }))
      : [];
    output.push({
      instance_id: instanceId,
      workflow_name: row["workflow_name"],
      workflow_version: row["workflow_version"],
      description: specRoot["description"] ?? null,
      steps: steps.map((step) => ({ id: step["id"], objective: step["objective"] ?? null, next_hop: step["next_hop"] ?? null })),
      status: row["status"],
      operation_key: row["lifecycle_operation_key"],
      compiled_input_digest: row["compiled_input_digest"],
      identity,
      sources: Array.isArray(binding["sources"]) ? binding["sources"] : [],
      dependencies: Array.isArray(binding["dependencies"]) ? binding["dependencies"] : [],
      graph_source: binding["graphSource"] ?? null,
      reconciliation: inspectGraph(db, instanceId),
      boundary_obligations: lifecycleObligations(db, instanceId, binding,
        steps.filter((step) => typeof step["id"] === "string").map((step) => ({ id: String(step["id"]) })), frontier),
      frontier_packets: packets,
      failure_occurrences: failures,
      unknowns,
    });
  }
  return output;
}

function parseJsonRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "string") return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function parseJsonStringList(value: unknown): string[] {
  if (typeof value !== "string") return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) && parsed.every((item) => typeof item === "string") ? parsed : [];
  } catch {
    return [];
  }
}

/** #3616's read-back: a mission's planned arrangement as this view reads it (the same reader), for each active slice
 *  of its composition. `missing` (no mission.yaml) and `malformed` are the view's own states, with its warning. */
export function readPlannedArrangement(missionsRoot: string, mission: string):
  | { state: "missing" }
  | { state: "malformed"; warning: string }
  | { state: "valid"; slices: Array<{ dir: string; id: string | null; wave: string | null; plannedOwners: Array<{ component: string; owner: string }>; dependsOn: string[] | null }> } {
  const facts = readMissionSlices(missionsRoot, mission);
  const arrangement = readArrangement(missionsRoot, mission, facts);
  if (arrangement.state === "missing") return { state: "missing" };
  if (arrangement.state === "malformed") return { state: "malformed", warning: arrangement.warning };
  return {
    state: "valid",
    slices: [...arrangement.byDir].map(([dir, entry]) => {
      const id = facts.find((slice) => slice.dir === dir)?.id;
      return {
        dir,
        id: typeof id === "string" && id !== INDETERMINATE ? id : null,
        wave: entry.wave ?? null,
        plannedOwners: entry.plannedOwners.map(({ component, owner }) => ({ component, owner })),
        dependsOn: entry.dependsOn ?? null,
      };
    }),
  };
}

/** The manifest arrangement is optional. Missing means compatibility fallback;
 * malformed means the same fallback plus ONE named warning cell in `sources`.
 * A valid manifest becomes the ordering/wave/dependency authority. */
function readArrangement(missionsRoot: string, mission: string, slices: SliceFacts[]): ArrangementData {
  const missionRoot = path.join(missionsRoot, mission);
  const missionPath = path.join(missionRoot, "mission.yaml");
  if (!fs.existsSync(missionPath)) return { state: "missing", missionPath };
  let declaredIntegrationRef: string | undefined;
  try {
    const manifest = parseYaml(fs.readFileSync(missionPath, "utf8")) as unknown;
    if (!isRecord(manifest)) throw new Error("root is not a mapping");
    const arrangement = manifest["arrangement"];
    if (isRecord(arrangement) && isRecord(arrangement["source"])) {
      const raw = arrangement["source"]["integration_ref"];
      if (raw !== undefined) {
        declaredIntegrationRef = typeof raw === "string" ? raw : String(raw);
      }
    }
    const compositionMembers = validateMissionComposition(manifest, missionPath);
    const waveReview = new Map<string, string>();
    const waveBySlice = new Map<string, string>();
    const guidance: Array<{ label: string; text: string; source: string; wave?: string }> = [];
    const addGuidance = (label: string, value: unknown, field: string, wave?: string) => {
      if (typeof value === "string" && value.trim()) guidance.push({
        label, text: value.trim().replace(/\s+/g, " "), source: `${missionPath}#arrangement.${field}`,
        ...(wave ? { wave } : {}),
      });
    };
    let integrationRef: string | undefined;
    if (isRecord(arrangement)) {
      for (const [field, label, key] of [
        ["source", "Integration decision", "rule"],
        ["planning_posture", "Planning posture", "rule"],
        ["execution_posture", "Execution posture", "parallelism"],
        ["integration_exit", "Shared acceptance", "rule"],
      ] as const) {
        const value = arrangement[field];
        if (isRecord(value)) addGuidance(label, value[key], `${field}.${key}`);
      }
      const source = arrangement["source"];
      if (isRecord(source) && source["integration_ref"] !== undefined) {
        const raw = source["integration_ref"];
        if (typeof raw !== "string" || !isValidGitRef(raw.trim())) {
          throw new Error("arrangement.source.integration_ref must be a valid Git ref name not starting with '-'");
        }
        integrationRef = raw.trim();
      }
    }
    if (isRecord(arrangement) && arrangement["waves"] != null) {
      if (!Array.isArray(arrangement["waves"])) throw new Error("arrangement.waves is not a list");
      for (const [index, rawWave] of arrangement["waves"].entries()) {
        if (!isRecord(rawWave) || typeof rawWave["id"] !== "string") {
          throw new Error("arrangement.waves contains an invalid entry");
        }
        let waveSlices: unknown[];
        if (Array.isArray(rawWave["slices"])) {
          waveSlices = rawWave["slices"];
        } else if (isRecord(rawWave["lanes"])) {
          const lanes = Object.values(rawWave["lanes"]);
          if (lanes.some((value) => !Array.isArray(value))) throw new Error("arrangement.waves lanes are not lists");
          waveSlices = lanes.flatMap((value) => value as unknown[]);
        } else {
          throw new Error("arrangement.waves entry has neither slices nor lanes");
        }
        if (waveSlices.some((value) => typeof value !== "string")) {
          throw new Error("arrangement.waves contains a non-string slice id");
        }
        for (const sliceId of waveSlices as string[]) waveBySlice.set(sliceId, rawWave["id"]);
        if (typeof rawWave["review_model"] === "string") waveReview.set(rawWave["id"], rawWave["review_model"]);
        for (const [key, label] of [["admission", "Admission"], ["review", "Review"], ["exit", "Exit"]] as const)
          addGuidance(label, rawWave[key], `waves[${index}].${key}`, rawWave["id"]);
      }
    }
    const byId = new Map<string, ArrangementSlice>();
    const byDir = new Map<string, ArrangementSlice>();
    for (const member of compositionMembers) {
      if (!member.active) continue;
      const ref = member.ref;
      const resolved = member.path;
      if (path.basename(resolved) !== "slice.yaml") throw new Error(`slice ref must address slice.yaml: ${ref}`);
      const relative = path.relative(fs.realpathSync(path.join(missionRoot, "slices")), resolved);
      const dir = relative.split(path.sep)[0];
      if (!dir || dir === "..") throw new Error(`slice ref is outside slices/: ${ref}`);
      const sliceManifest = parseYaml(fs.readFileSync(resolved, "utf8")) as unknown;
      if (!isRecord(sliceManifest)) throw new Error(`${ref} root is not a mapping`);
      const execution = sliceManifest["execution"];
      if (execution != null && !isRecord(execution)) throw new Error(`${ref} execution is not a mapping`);
      const dependsRaw = isRecord(execution) ? execution["depends_on"] : undefined;
      if (dependsRaw != null && (!Array.isArray(dependsRaw) || dependsRaw.some((v) => typeof v !== "string"))) {
        throw new Error(`${ref} execution.depends_on is not a string list`);
      }
      const facts = slices.find((slice) => slice.dir === dir);
      const wave = isRecord(execution) && typeof execution["wave"] === "string"
        ? execution["wave"]
        : facts && facts.id !== INDETERMINATE
          ? waveBySlice.get(facts.id)
          : undefined;
      const entry: ArrangementSlice = {
        plannedOwners: (() => {
          const sdlc = sliceManifest["sdlc"];
          const components = isRecord(sdlc) ? sdlc["components"] : null;
          return Array.isArray(components) ? components.flatMap((component, index) =>
            isRecord(component) && typeof component["id"] === "string" && typeof component["owner"] === "string"
              ? [{ component: component["id"], owner: component["owner"], source: `${resolved}#sdlc.components[${index}].owner` }] : []) : [];
        })(),
        path: resolved,
        order: member.order,
        ...(wave ? { wave } : {}),
        ...(wave && waveReview.has(wave) ? { reviewModel: waveReview.get(wave)! } : {}),
        ...(dependsRaw ? { dependsOn: dependsRaw as string[] } : {}),
      };
      byDir.set(dir, entry);
      if (facts && facts.id !== INDETERMINATE) byId.set(facts.id, entry);
    }
    return { state: "valid", missionPath, byId, byDir, guidance, ...(integrationRef ? { integrationRef } : {}) };
  } catch (err) {
    return {
      state: "malformed",
      missionPath,
      warning: err instanceof Error ? err.message : String(err),
      ...(declaredIntegrationRef !== undefined ? { declaredIntegrationRef } : {}),
    };
  }
}

/** The mission's wave-map row, chosen from the rows the candidate read already returned: those include every row whose
 *  tags name the mission, so a second scan of the whole queue table isn't needed. Matching is case-insensitive, as LIKE
 *  is, and the newest row wins. */
function readWaveMap(candidates: readonly QueueRowLite[], missions: string[], projectIds?: readonly string[]): WaveMapData {
  const needles = missions.map((mission) => `mission:${mission}`.toLowerCase());
  const row = candidates
    .filter((r) => {
      const tags = r.tags?.toLowerCase() ?? "";
      return tags.includes("format:wave-map-v1") && needles.some((needle) => tags.includes(needle));
    })
    .sort((a, b) => (a.ts_created < b.ts_created ? 1 : a.ts_created > b.ts_created ? -1 : 0));
  const selectedRow = row.find(r => missionTags(r.tags).some((t) => namesMission(t, missions)) && (!projectIds || belongsToProject(r.tags, projectIds)));
  if (!selectedRow?.body) return { rowId: INDETERMINATE, waves: [] };
  const block = selectedRow.body.match(WAVE_MAP_BLOCK);
  if (!block) return { rowId: INDETERMINATE, waves: [] };
  try {
    const parsed = JSON.parse(block[1] ?? "");
    if (parsed?.format !== "wave-map-v1" || !Array.isArray(parsed.waves)) {
      return { rowId: INDETERMINATE, waves: [] };
    }
    return { rowId: selectedRow.qitem_id, waves: parsed.waves };
  } catch {
    return { rowId: INDETERMINATE, waves: [] };
  }
}

interface ReviewArtifactFact {
  path: string;
  verdict: string;
  candidateSha: string | null;
  artifactType: string | null;
}

/** One parsed review drop, before it is joined to a slice. */
interface ReviewDrop extends ReviewArtifactFact { slice: string | null }

/** The legacy global registry, listed and parsed once per execution-view read. */
interface ReviewRegistry { readable: boolean; drops: ReviewDrop[] }

/** Files read, or time spent, before projection work yields to the event loop. Both are soft:
 * one synchronous file/SQLite read must finish before another request can run. */
const REGISTRY_SLICE_FILES = 32;
const PROJECTION_SLICE_MS = 8;

function readReviewDrop(file: string): ReviewDrop | null {
  let raw: string;
  try { raw = fs.readFileSync(file, "utf8"); }
  catch { return null; }
  const fm = parseFrontmatter(raw);
  return { path: file,
    verdict: typeof fm["verdict"] === "string" ? fm["verdict"] : INDETERMINATE,
    candidateSha: typeof fm["candidate_sha"] === "string" ? fm["candidate_sha"] : null,
    artifactType: typeof fm["artifact_type"] === "string" ? fm["artifact_type"] : null,
    slice: typeof fm["slice"] === "string" ? fm["slice"] : null };
}

function listReviewFiles(dir: string): string[] | null {
  try { return fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith(".md")).map((f) => path.join(dir, f)); }
  catch { return null; }
}

/** Every rig's `state/review*` drops, in the order a per-slice scan met them. Every slice of one read joins this same
 *  list, so the registry is read once per read, not once per slice; it yields between files so other work runs. */
async function readReviewRegistry(rigsRoot: string): Promise<ReviewRegistry> {
  let rigs: string[];
  try { rigs = fs.readdirSync(rigsRoot); } catch { return { readable: false, drops: [] }; }
  const drops: ReviewDrop[] = [];
  let read = 0;
  let sliceStart = performance.now();
  for (const rig of rigs) {
    const stateDir = path.join(rigsRoot, rig, "state");
    let entries: string[];
    try { entries = fs.readdirSync(stateDir); } catch { continue; }
    for (const entry of entries.filter((e) => e.startsWith("review"))) {
      for (const file of listReviewFiles(path.join(stateDir, entry)) ?? []) {
        if (read >= REGISTRY_SLICE_FILES || performance.now() - sliceStart >= PROJECTION_SLICE_MS) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          read = 0;
          sliceStart = performance.now();
        }
        read++;
        const drop = readReviewDrop(file);
        if (drop) drops.push(drop);
      }
    }
  }
  return { readable: true, drops };
}

/** Read review drops co-located with this slice, plus the legacy global registry
 * when no catalogued project was selected (`registry` is null for a project-scoped read). Both sources keep the same slice and
 * built-commit join; unbound global artifacts cannot establish project review. */
function scanReviewArtifacts(registry: ReviewRegistry | null, sliceDirOrId: string[], proofDir: string): ReviewArtifactFact[] | Indeterminate {
  const out: ReviewArtifactFact[] = [];
  const join = (drops: ReviewDrop[], local: boolean) => {
    for (const { slice, ...fact } of drops) {
      if (!slice || !sliceDirOrId.includes(slice)) continue;
      // A local QA/guard drop does not become a review leg merely by living in proof/.
      if (local && !["rev1-r1", "rev1-r2", "adjudication"].includes(fact.artifactType ?? "")) continue;
      out.push(fact);
    }
  };
  const localFiles = listReviewFiles(proofDir);
  join((localFiles ?? []).map(readReviewDrop).filter((drop): drop is ReviewDrop => drop !== null), true);
  if (registry) join(registry.drops, false);
  return localFiles !== null || registry?.readable ? out : INDETERMINATE;
}

type Rung =
  | { value: boolean; basis: string }
  | { value: Indeterminate | "NOT_APPLICABLE"; basis: string };

async function gitAncestor(exec: ExecutionViewDeps["exec"], repoCtx: string, sha: string, ref: string, declaredRef?: string): Promise<Rung> {
  const run = exec ?? defaultExec;
  try {
    await run("git", ["-C", repoCtx, "merge-base", "--is-ancestor", sha, ref]);
    return { value: true, basis: `git -C ${repoCtx} merge-base --is-ancestor ${sha} ${ref} (exit 0)` };
  } catch (err) {
    const { code, status } = err as { code?: string | number; status?: number };
    if (code === 1 || status === 1) {
      return { value: false, basis: `git -C ${repoCtx} merge-base --is-ancestor ${sha} ${ref} (exit 1)` };
    }
    const refContext = declaredRef ? ` (${declaredRef})` : "";
    return { value: INDETERMINATE, basis: `merge-base failed in ${repoCtx}${refContext}: ${(err as Error).message?.slice(0, 120)}` };
  }
}

export async function buildExecutionView(deps: ExecutionViewDeps, opts?: {
  mission?: string; rig?: string; project?: string;
  /** The selected project's current and former ids (#3261); defaults to `project` alone. */
  projectIds?: readonly string[];
  /** Every current and former id the catalogued projects claim, so rows none of them claims are counted. */
  cataloguedProjectIds?: readonly string[];
  /** The selected project's former ids that can't apply, as the project read reports them. */
  aliasWarnings?: readonly string[];
  /** The caller's request: once it's aborted (the client went away), the read stops at its next window. */
  signal?: AbortSignal;
}): Promise<Record<string, unknown>> {
  const projectionStarted = performance.now();
  const membershipIds = opts?.project ? (opts.projectIds ?? [opts.project]) : undefined;
  const now = deps.now ?? (() => new Date());
  const exec = deps.exec ?? defaultExec;
  const buildInfo = deps.buildInfo ?? BUILD_INFO;
  const derivedAt = now().toISOString();
  const asof = () => now().toISOString();

  const missionsRoot = deps.slicesRoot();

  // Default mission: the newest real in-progress mission on the board. The TUI
  // asks without a mission before it has any mission state of its own; choosing
  // the lexically newest directory can surface a planned future release instead
  // of the mission people are actually executing. Explicit `?mission=` still
  // wins, and the historical newest-directory behavior remains the fallback.
  let mission: string | Indeterminate = opts?.mission ?? INDETERMINATE;
  if (mission !== INDETERMINATE && missionsRoot) {
    const matches = resolveWorkNodeDirs(missionsRoot, mission);
    if (matches.length === 1) mission = matches[0]!.dir;
  }
  if (mission === INDETERMINATE && missionsRoot) {
    const active = deps.db
      .prepare(`SELECT tags, body FROM queue_items WHERE state = 'in-progress' ORDER BY ts_updated DESC`)
      .all() as Array<{ tags: string | null; body: string | null }>;
    for (const row of active) {
      if (membershipIds && !belongsToProject(row.tags, membershipIds)) continue;
      // The row's newest mission tag is where it is now (placeTagOf): a handoff that names a new mission keeps the older ones before it.
      const tag = placeTagOf(parseTags(row.tags), "mission:");
      // Canonical tags win; the conventional handoff line keeps older/body-only batons visible.
      const bodyMissions = [...new Set(
        [...(row.body?.matchAll(/^Mission:[ \t]+(\S+)[ \t]*$/gm) ?? [])].map((match) => match[1]!),
      )];
      const candidate = tag ?? (bodyMissions.length === 1 ? bodyMissions[0] : undefined);
      const matches = candidate ? resolveWorkNodeDirs(missionsRoot, candidate) : [];
      if (matches.length === 1) {
        mission = matches[0]!.dir;
        break;
      }
    }
  }
  if (mission === INDETERMINATE && missionsRoot) {
    try {
      const releases = fs.readdirSync(missionsRoot).filter((d) => /^release-\d/.test(d));
      const newest = releases.sort(compareReleaseDirs)[releases.length - 1];
      if (newest) mission = newest;
    } catch {
      /* stays INDETERMINATE */
    }
  }

  const slices = missionsRoot && mission !== INDETERMINATE ? readMissionSlices(missionsRoot, mission) : [];
  const sliceIds = slices.map((s) => s.id).filter((x): x is string => x !== INDETERMINATE);
  const depCache = new Map<string, SliceFacts | null>();

  // ---- queue rows bound to this mission: its mission: tag by exact match, a body mention only for untagged rows ----
  const missionRefs = mission === INDETERMINATE ? [] : missionReferences(missionsRoot, mission);
  const missionLikes = mission === INDETERMINATE ? ["%"] : missionRefs.map((reference) => `%${reference}%`);
  const missionWhere = missionLikes.map(() => "(tags LIKE ? OR body LIKE ?)").join(" OR ");
  // post_claim_motion feeds only derivePickup's legacy fallback, which pending and in-progress rows reach: a blocked row
  // returns parked and a closed row terminal before the count is read. Every row and body is still selected here (the
  // ladder, EC-3 and wave-map evidence need historical rows); only their unused history count is skipped.
  const candidateSelect = `SELECT qitem_id, source_session, destination_session, state, tags, body, summary, claimed_at,
              last_heartbeat, blocked_on, ts_created, ts_updated,
              CASE WHEN queue_items.state IN ('pending','in-progress') THEN (SELECT COUNT(*) FROM queue_transitions t
                 WHERE t.qitem_id = queue_items.qitem_id
                   AND t.ts > queue_items.claimed_at
                   AND t.transition_note IS NOT 'claimed') ELSE 0 END AS post_claim_motion
         FROM queue_items`;
  const candidateBinds = missionLikes.flatMap((like) => [like, like]);
  // On a WAL database file this full scan runs on its own readonly connection in rowid windows, yielding between
  // windows so unrelated work can run even when few rows match; the same filter runs inside each window, so the rows
  // are the ones the single statement returns. A native open, a large row or a window's matching rows can still
  // block for a while, since the window bound is soft. It sees committed data as of its first read. Inside a
  // transaction, or for a memory or non-WAL database, it stays one synchronous read on the main handle (no await on
  // that branch).
  const cooperativeFile = cooperativeReadFile(deps.db);
  const candidateStarted = performance.now();
  const candidateRead = cooperativeFile === null
    ? null
    : await readRowsCooperatively<QueueRowLite>(cooperativeFile, "queue_items",
      `${candidateSelect} WHERE queue_items.rowid > ? AND queue_items.rowid <= ? AND (${missionWhere})`, candidateBinds,
      undefined, undefined, { signal: opts?.signal });
  const candidateRows = candidateRead
    ? candidateRead.rows
    : deps.db.prepare(`${candidateSelect} WHERE (${missionWhere})`).all(...candidateBinds) as QueueRowLite[];
  const candidateMs = performance.now() - candidateStarted;
  opts?.signal?.throwIfAborted();

  const missionRows = candidateRows.filter(row => mission === INDETERMINATE || rowBindsToMission(row.tags, missionRefs));
  const rows = missionRows.filter(row => !membershipIds || belongsToProject(row.tags, membershipIds));
  // #3261: a row whose project tag no catalogued project claims (current or former id) is excluded above. It's counted, so
  // a hidden row never reads as gone.
  const catalogued = membershipIds && opts?.cataloguedProjectIds ? new Set(opts.cataloguedProjectIds) : null;
  const uncatalogued = catalogued
    ? missionRows.map(row => projectTagIds(row.tags)).filter(ids => ids.length > 0 && !ids.some(id => catalogued.has(id)))
    : [];

  const sliceOfRow = (r: QueueRowLite): string | null => {
    for (const t of parseTags(r.tags)) {
      const m = t.match(SLICE_TAG);
      if (m?.[1]) return m[1];
    }
    const bodySlices = [...new Set(
      [...(r.body?.matchAll(/^Slice:[ \t]+(\S+)[ \t]*$/gm) ?? [])].map((match) => match[1]!),
    )];
    return bodySlices.length === 1 ? bodySlices[0]! : null;
  };

  // ---- Q1: who is on what, where ----
  const lanes: Record<string, unknown>[] = [];
  // Repo context for the ladder's git legs: the first REACHABLE worktree_path
  // carried by ANY row bound to this mission (worktrees share the repo's refs).
  // In-progress lanes are preferred by trying them first below; this fallback
  // scan means one historical EC-3 row is enough to make folded derivable.
  let repoCtx: string | null = null;
  for (const r of rows) {
    const m = r.body?.match(WORKTREE_LINE);
    if (!m?.[1]) continue;
    try {
      await exec("git", ["-C", m[1], "rev-parse", "--git-dir"]);
      repoCtx = m[1];
      break;
    } catch {
      /* unreachable candidate — keep scanning */
    }
  }
  // A lane is a row doing the slice's work. A row parked on `external:<what>`
  // is also listed, as a waiting lane: `external:` records an outside dependency
  // (a review, a decision, a capacity limit, a lifecycle step). It does not mean an
  // outside party owns the work, or that the parked seat is the slice's builder.
  // It stays marked `waiting` so it is never mistaken for active work, and it
  // yields to an in-progress lane on the same slice. Rows parked on a qitem, a
  // human seat, or a fold:/auth: gate are not lanes.
  const sliceKey = (slice: string): string => slices.find((s) => s.id === slice || s.dir === slice)?.dir ?? slice;
  const activeSlices = new Set(
    rows.filter((r) => r.state === "in-progress").flatMap((r) => sliceOfRow(r) ?? []).map(sliceKey),
  );
  const isExternalPark = (r: QueueRowLite): boolean =>
    r.state === "blocked" && isTypedGateBlocker(r.blocked_on) && r.blocked_on!.startsWith("external:");
  let rowSliceStart = performance.now();
  for (const r of rows.filter((r) => r.state === "in-progress" || (isExternalPark(r) && !activeSlices.has(sliceKey(sliceOfRow(r) ?? ""))))) {
    if (performance.now() - rowSliceStart >= PROJECTION_SLICE_MS) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      rowSliceStart = performance.now();
    }
    const slice = sliceOfRow(r);
    if (!slice) continue;
    const wtMatch = r.body?.match(WORKTREE_LINE);
    let worktreePath: string | Indeterminate = INDETERMINATE;
    let branch: string | Indeterminate = INDETERMINATE;
    let headSha: string | Indeterminate = INDETERMINATE;
    let fragileJoin = false;
    let joinBasis: string;
    if (wtMatch?.[1]) {
      worktreePath = wtMatch[1];
      joinBasis = "EC-3 worktree_path field on the row body";
      try {
        branch = await exec("git", ["-C", worktreePath, "rev-parse", "--abbrev-ref", "HEAD"]);
        headSha = await exec("git", ["-C", worktreePath, "rev-parse", "HEAD"]);
        if (!repoCtx) repoCtx = worktreePath;
      } catch {
        branch = INDETERMINATE;
        headSha = INDETERMINATE;
        joinBasis += " (path unreachable at read time)";
      }
    } else {
      fragileJoin = true;
      joinBasis = "row/branch naming only (EC-3 field absent — legacy baton)";
    }
    const arbitrated = deps.seatActivity?.getSeatStateBySession(r.destination_session) ?? null;
    const pickup = derivePickup({
      state: r.state,
      // A blocked row's pickup is parked before it reads its history, so that history is not read at all.
      lastMeaningfulAt: r.state === "blocked" ? undefined : lastMeaningfulTransition(deps.db, r.qitem_id)?.at,
      activity: arbitrated?.activity, needsInput: arbitrated?.needsInput.count, needsInputReason: arbitrated?.needsInput.reason,
      backgroundWork: arbitrated?.backgroundWork ?? null, compaction: readPickupCompaction(deps.pickupCompaction, r.destination_session),
      inboxCheckInAt: () => lastInboxCheckInAt(deps.db, r.destination_session),
      personWait: (sinceMs, untilMs) => deps.personWait?.(r.destination_session, sinceMs, untilMs) ?? null,
      claimedAt: r.claimed_at,
      lastHeartbeat: r.last_heartbeat,
      postClaimMotionCount: Number(r.post_claim_motion ?? 0),
      now: now(),
    });
    lanes.push({
      qitem_id: r.qitem_id,
      slice,
      seat: r.destination_session,
      worktree_path: worktreePath,
      branch,
      head_sha: headSha,
      fragile_join: fragileJoin,
      join_basis: joinBasis,
      activity: arbitrated
        ? {
            activity: arbitrated.activity,
            needs_input: arbitrated.needsInput,
            decided_by: arbitrated.decidedBy,
            changed_at: arbitrated.changedAt,
            source: "SeatActivityService arbitrated seat state (the one oracle; vocabulary passed through untranslated)",
          }
        : {
            activity: INDETERMINATE,
            basis: deps.seatActivity ? "no arbitrated state for this seat" : "seat-activity oracle not wired on this deps set",
            source: "SeatActivityService arbitrated seat state (no answer floors INDETERMINATE, never idle/dead)",
          },
      pickup,
      waiting: r.state === "blocked" ? { on: r.blocked_on } : null,
      source: { qitem_id: r.qitem_id },
    });
  }

  // ---- arrangement authority: mission/slice YAML, with legacy EC-2 fallback ----
  const waveMap = mission === INDETERMINATE
    ? { rowId: INDETERMINATE as Indeterminate, waves: [] }
    : readWaveMap(candidateRows, missionReferences(missionsRoot, mission), membershipIds);
  const arrangement = missionsRoot && mission !== INDETERMINATE
    ? readArrangement(missionsRoot, mission, slices)
    : null;
  const declaredRef = arrangement?.state === "valid"
    ? arrangement.integrationRef
    : arrangement?.state === "malformed"
      ? arrangement.declaredIntegrationRef
      : undefined;
  const isUnusableDeclaration = arrangement?.state === "malformed" && arrangement.declaredIntegrationRef !== undefined;
  const targetRef = arrangement?.state === "valid" && arrangement.integrationRef
    ? arrangement.integrationRef
    : "main";
  const lifecycleExecutions = mission === INDETERMINATE ? [] : readLifecycleExecutions(deps.db, mission, membershipIds);
  const arrangementSlice = (id: string, dir?: string): ArrangementSlice | null => {
    if (arrangement?.state !== "valid") return null;
    return arrangement.byId.get(id) ?? (dir ? arrangement.byDir.get(dir) : undefined) ?? null;
  };
  const waveOfSlice = (id: string): { wave: string; rank: number; review_model?: string } | null => {
    if (arrangement?.state === "valid") {
      const facts = slices.find((slice) => slice.id === id);
      const item = arrangementSlice(id, facts?.dir);
      if (!item?.wave) return null;
      return {
        wave: item.wave,
        rank: item.order,
        ...(item.reviewModel ? { review_model: item.reviewModel } : {}),
      };
    }
    for (let wi = 0; wi < waveMap.waves.length; wi++) {
      const w = waveMap.waves[wi];
      if (!w) continue;
      const order = w.serialized_order ?? w.slices;
      const si = order.indexOf(id);
      if (si >= 0 || w.slices.includes(id)) {
        return { wave: w.id, rank: wi * 100 + (si >= 0 ? si : 50), review_model: w.review_model };
      }
    }
    return null;
  };

  // ---- Q4 ladder (also feeds Q2's deps-folded) ----
  const rigsRoot = (deps.rigsRoot ?? resolveLegacyTopologyRigsRoot)();
  const commitCache = new Map<string, string | null>();
  // Read on first use and shared by every slice of this read; the next read lists the registry again.
  let registryRead: Promise<ReviewRegistry> | undefined;
  const ladderOf = async (facts: SliceFacts): Promise<Record<string, unknown>> => {
    const fm = facts.frontmatter;
    const locked: Rung = typeof fm["approved-spec-at"] === "string"
      ? { value: true, basis: `frontmatter approved-spec-at=${fm["approved-spec-at"]}` }
      : { value: false, basis: "no approved-spec-at in frontmatter; plan lock is a Part B step (rig scope slice approve --scope spec), so the default flow reads false here whatever the recorded status" };
    // The team's own word for the slice: the node file's status:, as the scopes views read it (never PROGRESS.md),
    // bucketed by the table `GET /api/slices` uses. Testimony: it never sets a rung or next-up.
    const rawStatus = fm["status"];
    const statusWord = typeof rawStatus === "string" && rawStatus.trim() ? rawStatus.trim() : null;
    const nodeFile = path.basename(facts.specPath);
    const recorded_status = statusWord
      ? { word: statusWord, bucket: sliceStatusBucket(statusWord), basis: `${nodeFile} frontmatter status:, recorded by the team, not verified; it never sets a rung` }
      : { word: null, bucket: null, basis: `no status: in ${nodeFile} frontmatter` };
    // built: latest candidate:<sha> tag on a row bound to this slice.
    const candRows = rows
      .filter((r) => sliceOfRow(r) === facts.id || sliceOfRow(r) === facts.dir)
      .sort((a, b) => (a.ts_created < b.ts_created ? 1 : -1));
    let candidateSha: string | null = null;
    let candidateRow: string | null = null;
    for (const r of candRows) {
      // A row carrying a merged: tag reports a merge; it is not a build, so it never picks the built candidate.
      if (parseTags(r.tags).some((t) => MERGED_TAG.test(t))) continue;
      for (const t of parseTags(r.tags)) {
        const m = t.match(CANDIDATE_TAG);
        if (m?.[1]) {
          candidateSha = m[1];
          candidateRow = r.qitem_id;
          break;
        }
      }
      if (candidateSha) break;
    }
    // Candidate identity is COMMIT-AWARE: the tag token resolves to a full
    // commit id through the repo context; raw prefix string equality is never
    // commit identity.
    const builtToken = extractShaToken(candidateSha);
    const builtResolved = builtToken && repoCtx ? await resolveCommit(exec, repoCtx, builtToken, commitCache) : null;
    const built = candidateSha
      ? {
          candidate_sha: builtToken ?? candidateSha,
          resolved_commit: builtResolved ?? INDETERMINATE,
          basis: `candidate:* tag on row ${candidateRow}${builtResolved ? " (resolved to full commit via repo context)" : repoCtx ? " (token did not resolve to a commit)" : " (no repo context to resolve through)"}`,
        }
      : { candidate_sha: INDETERMINATE, basis: "no candidate:* tag on any row bound to this slice (unbuilt and unrecorded are indistinguishable here)" };
    // reviewed: registry artifacts naming this slice, SCOPED TO THE BUILT COMMIT —
    // the contract is {legs+verdicts at sha}. Mixed production forms (abbreviated
    // tags, full shas, annotated fields) join by RESOLVED commit; malformed,
    // ambiguous, or non-resolving inputs are excluded with the reason carried —
    // they neither clear nor poison.
    const registry = opts?.project ? null : await (registryRead ??= readReviewRegistry(rigsRoot));
    const artifacts = scanReviewArtifacts(registry, [facts.dir, ...(typeof facts.id === "string" ? [facts.id] : [])], path.join(path.dirname(facts.specPath), "proof"));
    let reviewed: Record<string, unknown>;
    if (artifacts === INDETERMINATE) {
      reviewed = { value: INDETERMINATE, basis: opts?.project ? `slice-local review-artifact root unreadable (${path.dirname(facts.specPath)}/proof)` : `review-artifact roots unreadable (slice proof/ and ${rigsRoot})`, legs: [] };
    } else if (!candidateSha || !builtToken) {
      reviewed = { value: INDETERMINATE, basis: "no built candidate token to scope review legs to", legs: [] };
    } else if (!builtResolved) {
      reviewed = {
        value: INDETERMINATE,
        basis: repoCtx
          ? `built token ${builtToken} did not resolve to a commit — identity join impossible`
          : "no repo context to resolve candidate identity through",
        legs: [],
      };
    } else {
      const excluded: { path: string; reason: string }[] = [];
      const atCommit: ReviewArtifactFact[] = [];
      for (const a of artifacts) {
        const token = extractShaToken(a.candidateSha);
        if (!token) {
          excluded.push({ path: a.path, reason: "malformed candidate_sha (no sha token)" });
          continue;
        }
        const resolved = await resolveCommit(exec, repoCtx!, token, commitCache);
        if (!resolved) {
          excluded.push({ path: a.path, reason: `token ${token} did not resolve to a commit` });
          continue;
        }
        if (resolved === builtResolved) atCommit.push(a);
      }
      reviewed = atCommit.length === 0
        ? { value: INDETERMINATE, basis: `no review artifact resolves to the built commit ${builtResolved.slice(0, 9)} on the registry surface checked`, legs: [], excluded }
        : {
            value: atCommit.every((a) => ["CLEAR", "PASS"].includes(a.verdict)),
            basis: `frontmatter verdicts at ${atCommit.length} artifact(s) joined by resolved commit ${builtResolved.slice(0, 9)}`,
            legs: atCommit.map((a) => ({ path: a.path, verdict: a.verdict, candidate_sha: a.candidateSha, artifact_type: a.artifactType })),
            excluded,
          };
    }
    // The selected project has no binding to the OpenRig daemon's source.
    // Missing Git objects cannot establish applicability. Keep daemon ancestry
    // only on the legacy unscoped view, with its existing unknown/false rules.
    const ancestry: Rung = isUnusableDeclaration
      ? { value: INDETERMINATE, basis: `declared integration_ref unusable (${declaredRef})` }
      : !candidateSha
        ? { value: INDETERMINATE, basis: "no candidate sha to test" }
        : !repoCtx
          ? { value: INDETERMINATE, basis: "no reachable repo context (no EC-3 worktree on the board)" }
          : await gitAncestor(exec, repoCtx, builtResolved ?? candidateSha, targetRef, declaredRef);
    // A merge report (`merged:<pr-number>` on a row bound to the slice) is recorded,
    // not verified: it carries no repository, commit or landed commit. So it is
    // always shown as its own signal and never turns the answer ancestry gave. It
    // changes the answer only when the SAME row also carries a `candidate:<sha>`
    // that resolves, through the repo context and a usable integration ref, to the
    // slice's built commit. Squash and rebase merges leave the candidate off the
    // integration ref, so only that link reads such a merge as merged, and only
    // from ancestry's false: an answer ancestry could not give is never turned true.
    const reports: MergeReport[] = [];
    for (const r of candRows) { // newest first
      const tags = parseTags(r.tags);
      const pr = tags.map((t) => t.match(MERGED_TAG)?.[1]).find((n): n is string => !!n);
      if (!pr) continue;
      const token = extractShaToken(tags.map((t) => t.match(CANDIDATE_TAG)?.[1]).find((n): n is string => !!n) ?? null);
      const resolved = token && repoCtx ? await resolveCommit(exec, repoCtx, token, commitCache) : null;
      reports.push({ pr, row: r.qitem_id, recorded_at: r.ts_created, linked: !!builtResolved && resolved === builtResolved });
    }
    const report = reports.find((r) => r.linked) ?? reports[0] ?? null;
    const reportNote = report
      ? `merged:${report.pr} recorded on row ${report.row} at ${report.recorded_at}${report.linked ? "; that row is linked to the built candidate, but only a false from ancestry is turned true, so the answer stays as ancestry gives it" : "; that row is not linked to the built candidate, so it does not change this answer"}`
      : null;
    const folded: Rung & { merge_report?: MergeReport } = !report
      ? ancestry
      : report.linked && ancestry.value === false
        ? {
            value: true,
            basis: `reported merged in #${report.pr} for candidate ${(builtResolved ?? "").slice(0, 9)}, recorded on row ${report.row} at ${report.recorded_at}; candidate is not an ancestor of ${targetRef} (${ancestry.basis})`,
            merge_report: report,
          }
        : { ...ancestry, basis: `${ancestry.basis}; ${reportNote}`, merge_report: report };
    const adopted: Rung = opts?.project
      ? { value: "NOT_APPLICABLE", basis: "selected project has no binding to the OpenRig daemon source; daemon adoption is not project progress" }
      : !candidateSha || !repoCtx
        ? { value: INDETERMINATE, basis: ancestry.basis }
        : buildInfo.commit
          ? await gitAncestor(exec, repoCtx, builtResolved ?? candidateSha, buildInfo.commit)
          : { value: INDETERMINATE, basis: "daemon build stamp absent (dev run) — adopted rung underivable" };
    return { slice_id: facts.id, dir: facts.dir, recorded_status, locked, built, reviewed, folded, adopted };
  };

  const ladderCache = new Map<string, Record<string, unknown>>();
  const ladderFor = async (facts: SliceFacts): Promise<Record<string, unknown>> => {
    const key = facts.specPath;
    if (!ladderCache.has(key)) ladderCache.set(key, await ladderOf(facts));
    return ladderCache.get(key)!;
  };

  // Keep Git children serial and bounded per call; caches belong to this read,
  // so mutable refs (HEAD/main) are observed again on the next request.
  const q4: Record<string, unknown>[] = [];
  let sliceLoopStart = performance.now();
  for (const s of slices) {
    if (performance.now() - sliceLoopStart >= PROJECTION_SLICE_MS) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      opts?.signal?.throwIfAborted();
      sliceLoopStart = performance.now();
    }
    q4.push(await ladderFor(s));
  }
  // #2761: say once what the mission records for the ladder, so missing records never read as missing work.
  const withCandidate = q4.filter((l) => (l["built"] as { candidate_sha?: unknown }).candidate_sha !== INDETERMINATE).length;
  const withMergeReport = q4.filter((l) => !!(l["folded"] as { merge_report?: unknown }).merge_report).length;
  const q4Records = {
    slices: q4.length,
    with_candidate: withCandidate,
    with_merge_report: withMergeReport,
    repo_context: repoCtx ?? INDETERMINATE,
    basis: q4.length === 0
      ? "no slices in this mission"
      : withCandidate === 0
        ? "no slice in this mission has a candidate:<sha> row, so built, reviewed and merged read INDETERMINATE: not recorded, which is not the same as not done. The default flow (sdlc-conventions.md Part A) doesn't record them; each slice's recorded_status is the team's own word"
        : `${withCandidate} of ${q4.length} slices have a candidate:<sha> row; ${repoCtx ? `merged is tested in repo context ${repoCtx}` : "no row carries worktree_path= (EC-3), so merged can't be tested"}`,
  };

  // ---- Q2 sequencing ----
  const q2 = [];
  sliceLoopStart = performance.now();
  for (const s of slices) {
    if (performance.now() - sliceLoopStart >= PROJECTION_SLICE_MS) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      opts?.signal?.throwIfAborted();
      sliceLoopStart = performance.now();
    }
    const fm = s.frontmatter;
    const arranged = typeof s.id === "string" ? arrangementSlice(s.id, s.dir) : null;
    const dependsOn = arranged?.dependsOn ?? parseArrayField(fm["depends_on"]);
    const softMatch = s.body.match(SOFT_AFTER_LINE);
    const softAfter = softMatch?.[1] ? softMatch[1].split(",").map((x) => x.trim()).filter(Boolean) : [];
    // Only LIVE rows can hold work blocked: stale blockedOn on a terminal row is
    // record, not state, and must not govern dispatchability.
    const blockedRows = rows
      .filter((r) => (sliceOfRow(r) === s.id || sliceOfRow(r) === s.dir) && r.blocked_on
        && ["pending", "in-progress", "blocked"].includes(r.state))
      .map((r) => ({ qitem_id: r.qitem_id, blocked_on: r.blocked_on }));
    const claimedLane = lanes.some((l) => l.slice === s.id || l.slice === s.dir);
    const ownFolded = (await ladderFor(s))["folded"] as Rung;
    let nextUp: boolean | Indeterminate;
    let nextUpBasis: string;
    if (dependsOn === INDETERMINATE) {
      nextUp = INDETERMINATE;
      nextUpBasis = "depends_on absent from frontmatter (EC-1 not applied here)";
    } else if (blockedRows.length > 0) {
      nextUp = false;
      nextUpBasis = `blocked rows present (${blockedRows.map((b) => b.qitem_id).join(", ")})`;
    } else if (claimedLane) {
      nextUp = false;
      nextUpBasis = "already claimed in-progress";
    } else if (ownFolded.value === true) {
      nextUp = false;
      nextUpBasis = `own candidate already folded to ${targetRef} — nothing left to dispatch`;
    } else if (ownFolded.value === INDETERMINATE) {
      // Unknown own-completion must never read as dispatchable — INDETERMINATE
      // is the honest verdict, not true (the S24/S25 live false-green class).
      nextUp = INDETERMINATE;
      nextUpBasis = `own completion rung INDETERMINATE (${ownFolded.basis})`;
    } else {
      nextUp = true;
      nextUpBasis = "unblocked, unclaimed";
      for (const dep of dependsOn) {
        const depFacts = resolveDep(dep, slices, missionsRoot, depCache);
        if (!depFacts) {
          nextUp = INDETERMINATE;
          nextUpBasis = `dep ${dep} unresolvable on this missions root`;
          break;
        }
        const depLadder = await ladderFor(depFacts);
        const foldedRung = depLadder["folded"] as Rung;
        if (foldedRung.value === INDETERMINATE) {
          nextUp = INDETERMINATE;
          nextUpBasis = `dep ${dep} folded-rung INDETERMINATE (${foldedRung.basis})`;
          break;
        }
        if (foldedRung.value === false) {
          nextUp = false;
          nextUpBasis = `dep ${dep} not folded`;
          break;
        }
      }
    }
    const wave = typeof s.id === "string" ? waveOfSlice(s.id) : null;
    q2.push({
      slice_id: s.id,
      dir: s.dir,
      planned_owners: arranged?.plannedOwners ?? [],
      work_rows: rows.filter(r => (sliceOfRow(r) === s.id || sliceOfRow(r) === s.dir)
        && ["pending", "in-progress", "blocked"].includes(r.state))
        .sort((a, b) => b.ts_updated.localeCompare(a.ts_updated))
        .map(r => ({ qitem_id: r.qitem_id, seat: r.destination_session, state: r.state,
          summary: r.summary ?? null, blocked_on: r.blocked_on, claimed_at: r.claimed_at })),
      depends_on: dependsOn,
      soft_after: softAfter,
      blocked_on_rows: blockedRows,
      next_up: nextUp,
      next_up_basis: nextUpBasis,
      next_up_rank: nextUp === true && wave ? wave.rank : null,
      source: {
        spec_path: s.specPath,
        wave_map_row: waveMap.rowId,
        ...(arranged ? { arrangement_path: arranged.path } : {}),
      },
    });
  }

  // ---- Q3 care dial ----
  const q3 = slices.map((s) => {
    const wave = typeof s.id === "string" ? waveOfSlice(s.id) : null;
    const dial = typeof s.frontmatter["approved-spec-dial"] === "string"
      ? (s.frontmatter["approved-spec-dial"] as string)
      : INDETERMINATE;
    return {
      slice_id: s.id,
      build_wave: wave?.wave ?? INDETERMINATE,
      review_model: wave?.review_model ?? INDETERMINATE,
      planning_dial: dial,
      source: {
        wave_map_row: waveMap.rowId,
        ...(typeof s.id === "string" && arrangementSlice(s.id, s.dir)
          ? { arrangement_path: arrangementSlice(s.id, s.dir)!.path }
          : {}),
        dial: dial === INDETERMINATE ? "no approved-spec-dial frontmatter field" : `frontmatter approved-spec-dial at ${s.specPath}`,
      },
    };
  });

  // ---- Q5 park honesty ----
  const localWakes = localQueueWakeSource(deps.db);
  const q5 = [];
  rowSliceStart = performance.now();
  for (const r of rows.filter((r) => r.state === "blocked" || (r.claimed_at && ["in-progress", "pending"].includes(r.state)))) {
    if (performance.now() - rowSliceStart >= PROJECTION_SLICE_MS) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      rowSliceStart = performance.now();
    }
    const activity = deps.seatActivity?.getSeatStateBySession(r.destination_session);
    const pickup = derivePickup({
      // As in Q1: a blocked row is parked before its history is read; its armed wake is still looked up below.
      lastMeaningfulAt: r.state === "blocked" ? undefined : lastMeaningfulTransition(deps.db, r.qitem_id)?.at,
      activity: activity?.activity, needsInput: activity?.needsInput.count, needsInputReason: activity?.needsInput.reason,
      backgroundWork: activity?.backgroundWork ?? null, compaction: readPickupCompaction(deps.pickupCompaction, r.destination_session),
      inboxCheckInAt: () => lastInboxCheckInAt(deps.db, r.destination_session),
      personWait: (sinceMs, untilMs) => deps.personWait?.(r.destination_session, sinceMs, untilMs) ?? null,
      state: r.state,
      claimedAt: r.claimed_at,
      lastHeartbeat: r.last_heartbeat,
      postClaimMotionCount: Number(r.post_claim_motion ?? 0),
      now: now(),
    });
    const wake = readWithCurrentParkBoundary(boundary => deps.db
      .prepare(`SELECT w.wake_ref, w.phase FROM ${localWakes} w
        WHERE w.qitem_id = ? AND w.phase = 'armed'
          AND w.transition_id = (SELECT MAX(a.transition_id) FROM ${localWakes} a
            WHERE a.qitem_id = w.qitem_id AND a.phase = 'armed')
          ${boundary}
        ORDER BY w.transition_id DESC LIMIT 1`)
      .get(r.qitem_id), deps.db) as { wake_ref: string; phase: string } | undefined;
    // park_kind is a CLOSED enum from the DESIGN: deliberate-with-wake |
    // stalled | indeterminate. Nothing else may leak in (the live artifact
    // once emitted 'working' here), and the enum member is lowercase.
    let parkKind: "deliberate-with-wake" | "stalled" | "indeterminate";
    if (pickup.state === "parked" && wake) {
      parkKind = "deliberate-with-wake";
    } else if (pickup.state === "stalled-after-claim" || pickup.stall) {
      parkKind = "stalled";
    } else {
      parkKind = "indeterminate";
    }
    const ageMinutes = r.claimed_at ? Math.floor((now().getTime() - Date.parse(r.claimed_at)) / 60_000) : null;
    q5.push({
      qitem_id: r.qitem_id,
      pickup_state: pickup.state,
      ...(pickup.evidence ? { pickup_evidence: pickup.evidence } : {}),
      ...(pickup.stall ? { pickup_stall: pickup.stall } : {}),
      park_kind: parkKind,
      park_kind_basis: wake
        ? `armed wake ${wake.wake_ref} on queue_transition_wakes`
        : "no armed wake row (deliberate-park-without-wake vs strand is underivable here — rig parked owns wake diagnosis)",
      wake_target: wake?.wake_ref ?? null,
      age_minutes: ageMinutes,
      source: { qitem_id: r.qitem_id },
    });
  }

  // ---- Q6 parallelism health ----
  const inProgressSeats = new Set(rows.filter((r) => r.state === "in-progress").map((r) => physicalSessionName(deps.db, r.destination_session)));
  // Idle capacity: the ROSTER comes from sessions (names only); idleness comes
  // from the ACTIVITY ORACLE — sessions.status is not consulted (it labeled
  // live working lanes `superseded` on the real board).
  let idleSeats: number | Indeterminate = INDETERMINATE;
  let idleBasis = "seat-activity oracle not wired on this deps set";
  if (deps.seatActivity) {
    try {
      const roster = deps.db
        .prepare(`SELECT DISTINCT session_name FROM sessions`)
        .all() as { session_name: string }[];
      idleSeats = roster.filter((s) => {
        if (inProgressSeats.has(s.session_name)) return false;
        const a = deps.seatActivity!.getSeatStateBySession(s.session_name);
        // Capacity = arbitrated idle-at-prompt with NOTHING demanding input —
        // a needs-input seat is waiting on someone, not available.
        return !!a && a.activity === "idle-at-prompt" && a.needsInput.count === 0;
      }).length;
      idleBasis = "arbitrated seat state idle-at-prompt with needsInput.count=0 over the sessions roster (names only), minus seats holding in-progress rows";
    } catch {
      idleSeats = INDETERMINATE;
      idleBasis = "sessions roster unreadable";
    }
  }
  const heavyRow = rows.find((r) => r.state === "in-progress" && parseTags(r.tags).includes("heavy-slot"));
  let dfMargin: Record<string, unknown> = { available_kib: INDETERMINATE, basis: "no readable path for statfs" };
  const dfPath = repoCtx ?? missionsRoot;
  if (dfPath) {
    try {
      const st = fs.statfsSync(dfPath);
      dfMargin = {
        available_kib: Math.floor((st.bavail * st.bsize) / 1024),
        path: dfPath,
        basis: "fs.statfsSync at read time",
      };
    } catch {
      dfMargin = { available_kib: INDETERMINATE, path: dfPath, basis: "statfs failed" };
    }
  }
  const readPolicy = createProofPolicyRead();
  const readiness = missionsRoot && mission !== INDETERMINATE ? readMissionReadiness(path.join(missionsRoot, mission), readPolicy) : null;
  // Each displayed slice's own outcome, on its ladder row, for the views that count done slices over the whole ladder (Studio's Work and
  // the TUI). Mission readiness judges active members only, so an inactive slice (still shown, still in the total) is read here, once, with
  // the same policy reader; an active one reuses what mission readiness already read. Mission readiness, its active count and eligibility
  // are unchanged: an inactive slice's accepted outcome counts it done where it's shown, never as active work.
  if (readiness && missionsRoot && mission !== INDETERMINATE) {
    const judged = new Map(readiness.slices.map((s) => [s.scope, s.readiness] as const));
    for (const row of q4) {
      const dir = row["dir"];
      if (typeof dir !== "string" || !dir) continue;
      row["readiness"] = judged.get(dir) ?? readSliceReadiness(path.join(missionsRoot, mission, "slices", dir), undefined, readPolicy);
    }
  }
  for (const sequenced of q2) {
    const derived = readiness?.slices.find(s => s.scope === sequenced.dir);
    if (!derived?.readiness.configured) continue;
    sequenced.next_up = derived.eligible === null ? INDETERMINATE : derived.eligible && derived.readiness.state !== "ready" && sequenced.work_rows.length === 0;
    sequenced.next_up_basis = `Attributed proof readiness ${readiness!.revision}; dependency eligibility ${derived.eligible}`
      + (derived.dependsOnBasis === "not-recorded"
        ? "; no order recorded (depends_on INDETERMINATE, EC-1), so eligibility assumed no recorded edges"
        : derived.dependsOnBasis === "frontmatter-advisory"
          ? "; only the SPEC frontmatter lists depends_on, which readiness treats as advisory, so eligibility assumed no recorded edges"
          : derived.dependsOnBasis === "frontmatter-unparsed"
            ? "; only the SPEC frontmatter lists depends_on, in a form EC-1 doesn't define (not an inline JSON array), so eligibility assumed no recorded edges"
            : "");
  }
  const q6 = {
    lanes_live: lanes.filter((l) => l.waiting === null).length,
    lanes_possible: q2.filter((s) => s.next_up === true).length,
    idle_seats_with_capacity: { value: idleSeats, basis: idleBasis },
    heavy_slot_holder: heavyRow
      ? { value: heavyRow.qitem_id, basis: "in-progress row tagged heavy-slot" }
      : { value: null, basis: "no in-progress row tagged heavy-slot — absence of the tag, not proof of an idle lane" },
    df_margin: dfMargin,
  };

  const view = {
    ...(opts?.project ? { project: opts.project, membership: "exact project:<id> queue tags and lifecycle identity, for the project's id or a former id its project.yaml declares under aliases; unscoped rows excluded" } : {}),
    ...(catalogued ? { uncatalogued_project_tags: { rows: uncatalogued.length, ids: [...new Set(uncatalogued.flat())].sort() } } : {}),
    ...(membershipIds && opts?.aliasWarnings?.length ? { alias_warnings: [...opts.aliasWarnings] } : {}),
    view: "execution",
    readiness,
    project_readiness: missionsRoot ? await readProjectReadinessAsync(missionsRoot, readPolicy) : null,
    // Authored guidance is carried verbatim in meaning, never parsed into edges or acceptance.
    planning_guidance: arrangement?.state === "valid" ? arrangement.guidance : [],
    mission,
    derived_at: derivedAt,
    sources: {
      queue_db: { asof: asof(), basis: "queue_items/queue_transitions/queue_transition_wakes/sessions at read time" },
      slice_frontmatter: { root: missionsRoot ?? INDETERMINATE, asof: asof() },
      wave_map: {
        row: waveMap.rowId,
        asof: asof(),
        ...(arrangement?.state === "valid" ? { superseded_by: `${arrangement.missionPath} + referenced slice.yaml files` } : {}),
      },
      ...(arrangement?.state === "valid"
        ? {
            arrangement: {
              manifest: arrangement.missionPath,
              asof: asof(),
              basis: "mission.yaml composition order + referenced slice.yaml execution fields",
            },
          }
        : arrangement?.state === "malformed"
          ? {
              arrangement: {
                value: INDETERMINATE,
                manifest: arrangement.missionPath,
                asof: asof(),
                basis: `mission.yaml arrangement malformed (${arrangement.warning}); fallback to legacy format:wave-map-v1 and SPEC frontmatter`,
              },
            }
          : {}),
      git: { basis: repoCtx ? `per-lane git -C; repo context ${repoCtx}` : "no reachable repo context", asof: asof() },
      build_info: { commit: buildInfo.commit ?? INDETERMINATE, asof: asof(), basis: "OpenRig daemon source build; not a selected project deployment" },
      review_artifacts: { root: rigsRoot, asof: asof() },
      disk: { asof: asof() },
      workflow_lifecycle: {
        asof: asof(),
        basis: "workflow_instances identity joined to packet bindings, failure occurrences, workflow spec, and current queue rows at read time",
      },
    },
    lifecycle_instances: lifecycleExecutions,
    q1_lanes: lanes,
    q2_sequencing: q2,
    q3_care: q3,
    q4_ladder: q4,
    q4_records: q4Records,
    q5_park: q5,
    q6_parallelism: q6,
  };
  // Measurement only, for a slow projection: its elapsed time, the candidate read's elapsed time, and the candidate
  // read's longest synchronous stretch, which a whole-view or awaited span cannot show. The main-handle read is one
  // stretch. Counts and times only; no row content.
  const projectionMs = performance.now() - projectionStarted;
  recordSlowDiagnostic(projectionMs, {
    schema: "openrig.execution-view/v1",
    utc: new Date().toISOString(),
    projectionMs,
    candidateMs,
    candidateRows: candidateRows.length,
    candidateRead: candidateRead ? "windowed" : "main-handle",
    candidateWindows: candidateRead?.windows ?? null,
    candidateLongestStretchMs: candidateRead?.longestStretchMs ?? candidateMs,
  });
  return view;
}
