import { ActivityGrantStore } from "./activity-grants.js";
import type Database from "better-sqlite3";
import { monotonicFactory } from "ulid";
import { randomUUID } from "node:crypto";

const ulid = monotonicFactory();
/** How long a pending context grant may go without any late launch record before
 *  fillLateLaunchRecord treats "no record" as "never arriving" and bounds its cleanup anyway. */
const NEVER_ARRIVES_BOUND_MS = 10 * 60_000;
import type { Session, Binding } from "./types.js";
import { boundSessionNameProblem, validateSessionName } from "./session-name.js";
import { formatWatchdogRegistrationError } from "./watchdog-auto-registration.js";
import type { ClaudeLaunchedProcess, ClaudeResumeRotation } from "./native-process-lineage.js";
import { parseClaudeLaunchRecord, type ClaudeLaunchRecord, type LaunchRigVia } from "./claude-launch-record.js";
import { reusedStatement } from "../db/reused-statement.js";
import { launchAttemptAt, readLaunchResult } from "./community-harness-launch-result.js";
import type { SessionContinuity, SessionRecap } from "./native-session-history.js";

// GHOST-STAGE atom-B (P12 3548d8eb) — the occupant-generation tenure.
export type OccupantKind = "initial" | "handover" | "adopt" | "fresh";
export interface OccupantTenure {
  id: string;
  nodeId: string;
  generationOrdinal: number;
  generationUuid: string;
  kind: OccupantKind;
  nativeSessionIdAtBoot: string | null;
  bootAt: string;
}
interface OccupantTenureRow {
  id: string;
  node_id: string;
  generation_ordinal: number;
  generation_uuid: string;
  kind: string;
  native_session_id_at_boot: string | null;
  boot_at: string;
}

interface BindingFields {
  attachmentType?: "tmux" | "external_cli";
  tmuxSession?: string;
  tmuxWindow?: string;
  tmuxPane?: string;
  externalSessionName?: string;
  cmuxWorkspace?: string;
  cmuxSurface?: string;
}

/** A token write that changes the value invalidates what was known about how the old one began. */
const CLEAR_ROTATION_ON_TOKEN_CHANGE =
  "resume_rotated_from = CASE WHEN resume_token IS ? THEN resume_rotated_from ELSE NULL END, " +
  "resume_rotated_process = CASE WHEN resume_token IS ? THEN resume_rotated_process ELSE NULL END";

/** The columns `claudeResumeRotation` reads. */
export const CLAUDE_RESUME_ROTATION_COLUMNS = "resume_token, resume_provenance, resume_rotated_from, resume_rotated_process, resume_launch_process";

function launchedProcess(json: string | null | undefined): (ClaudeLaunchedProcess & { token?: unknown }) | null {
  try {
    const process = JSON.parse(json ?? "null") as (Partial<ClaudeLaunchedProcess> & { token?: unknown }) | null;
    return process && Number.isInteger(process.pid) && typeof process.startedAt === "string" && process.startedAt
      ? { pid: process.pid!, startedAt: process.startedAt, token: process.token } : null;
  } catch { return null; }
}

/** Whether a recorded process is one a hook adopted rather than one OpenRig launched. */
function adoptedProcessRecord(json: string | null): boolean {
  try { return (JSON.parse(json ?? "null") as { adopted?: unknown } | null)?.adopted === true; } catch { return false; }
}

/** The rotation a Claude identity proof may accept besides the stored token (#1077): the token
 *  OpenRig launched this row's process on, when the first hook after that launch, sent by that
 *  process, said Claude continued it as the stored token, or a later hook from that same process
 *  moved its conversation there (`/clear`, an in-process `/resume`); and that process, the only one
 *  whose argv may name it. The hook's process must be the one the launch path itself observed starting on
 *  that token (`resume_launch_process`): a process that replaced it before its hook arrived is not.
 *  Null unless the stored token is still that hook's own record. Callers pass it as `rotation`. */
export function claudeResumeRotation(row: {
  resume_token?: string | null;
  resume_provenance?: string | null;
  resume_rotated_from?: string | null;
  resume_rotated_process?: string | null;
  resume_launch_process?: string | null;
} | null | undefined): ClaudeResumeRotation | null {
  if (!row || row.resume_provenance !== "hook") return null;
  const from = row.resume_rotated_from?.trim();
  if (!from || from === row.resume_token?.trim()) return null;
  const hooked = launchedProcess(row.resume_rotated_process);
  const launch = launchedProcess(row.resume_launch_process);
  if (!hooked || !launch || launch.token !== from || launch.pid !== hooked.pid || launch.startedAt !== hooked.startedAt) return null;
  return { token: from, process: { pid: hooked.pid, startedAt: hooked.startedAt } };
}

/** #3484: the rotation a Codex identity proof may accept besides the stored token: the conversation the seat's Codex
 *  process was started to resume, when a hook sent by that same process (read from the process table by the daemon)
 *  then reported the stored token (a `/clear` in the same process). Only that process's argv may name the earlier
 *  conversation. Null unless the stored token is still that hook's own record. Callers pass it as `rotation`. */
export function codexResumeRotation(row: {
  resume_token?: string | null;
  resume_provenance?: string | null;
  resume_rotated_from?: string | null;
  resume_rotated_process?: string | null;
} | null | undefined): ClaudeResumeRotation | null {
  if (!row || row.resume_provenance !== "hook") return null;
  const from = row.resume_rotated_from?.trim();
  if (!from || from === row.resume_token?.trim()) return null;
  const hooked = launchedProcess(row.resume_rotated_process);
  return hooked ? { token: from, process: { pid: hooked.pid, startedAt: hooked.startedAt } } : null;
}

/** #3484: the process the daemon's own resume launch proved on the stored conversation (a hook never records it). It is
 *  kept in the rotation columns with the stored token as `resume_rotated_from`, which is no rotation
 *  (see `codexResumeRotation`). Only a rotation of that same process (pid and start time) may later be recorded. */
export function codexResumeAnchor(row: {
  resume_token?: string | null;
  resume_rotated_from?: string | null;
  resume_rotated_process?: string | null;
} | null | undefined): ClaudeLaunchedProcess | null {
  if (!row) return null;
  const token = row.resume_token?.trim();
  if (!token || row.resume_rotated_from?.trim() !== token) return null;
  const hooked = launchedProcess(row.resume_rotated_process);
  return hooked ? { pid: hooked.pid, startedAt: hooked.startedAt } : null;
}

/** #3766: a Claude seat's launch fence, when it applies (set for the seat's current occupant generation). `process` is
 *  the canonical process: the one the seat's latest launch path observed and published (`sessions.resume_launch_process`
 *  of the node's latest session row), or null while none is published. */
export interface ClaudeLaunchFence {
  state: "pending" | "required";
  generation: string | null;
  process: ClaudeLaunchedProcess | null;
}

/** What a fence entry replaced, so a restart that stopped nothing can put it back. */
export interface ClaudeLaunchFenceSnapshot {
  existed: boolean;
  launchFence: string | null;
  generation: string | null;
  armedGeneration: string | null;
  armedAt: string | null;
}

/** Resume-token provenance precedence (OPR.0.4.0.22; adoption rung added by
 *  OPR.0.4.3.20 FR-3). Higher rank wins; a lower-rank write never overwrites a
 *  higher-rank persisted token.
 *  operator/attested (deliberate set) > hook (runtime self-report) >
 *  adoption (captured at the reconcile/adopt/bind boundary) > scrape (pane).
 *  adoption sits BELOW hook deliberately: a live runtime hook self-report is
 *  fresher than an adoption-time snapshot, so hook must be able to refresh an
 *  adoption token (FR-3 §2.4 — do not freeze the token at adoption time and
 *  reintroduce the staleness the survive slice exists to kill). */
export const RESUME_PROVENANCE_RANK: Record<string, number> = {
  scrape: 0,
  adoption: 1,
  hook: 2,
  operator: 3,
};

/** OPR.0.4.3.20 FR-4 — the latest live session per node, shape needed by the
 *  resume-metadata refresher (structurally compatible with ResumeRefreshSession). */
export interface LatestLiveSession {
  nodeId: string;
  sessionId: string;
  sessionName: string;
  status: string;
  runtime: string | null;
  resumeType: string | null;
  resumeToken: string | null;
  cwd: string | null;
  /** The community harness this session was launched for, when it was. */
  communityHarness?: string | null;
  /** `claimed` for a session OpenRig didn't launch (adopted, bound, or joined with `rig attach --self`). */
  origin?: string | null;
}

export interface WatchdogRegistrationObserver {
  ensure(nodeId: string, sessionName: string): unknown;
  assertCoverage(nodeId: string, sessionName: string): unknown;
  isEligibleSessionName?(sessionName: string): boolean;
  reconcileHandover?(nodeId: string, sessionName: string): unknown;
}

export interface CurrentSessionAddress {
  nodeId: string; sessionId: string; sessionName: string; senderAddress: string;
  logicalId: string; rigName: string;
}

const CURRENT_SESSION = `SELECT r.name, r.archived_at, n.id AS nodeId, n.logical_id AS logicalId,
      s.id AS sessionId, s.session_name AS sessionName, s.status,
      replace(n.logical_id, '.', '-') || '@' || r.name AS senderAddress
    FROM nodes n JOIN rigs r ON r.id=n.rig_id
    JOIN bindings b ON b.node_id=n.id AND b.tmux_session IS NOT NULL
    CROSS JOIN sessions s ON s.node_id=n.id AND s.session_name=b.tmux_session
      AND s.id=(SELECT id FROM sessions WHERE node_id=n.id ORDER BY id DESC LIMIT 1)`;
const EXACT_CURRENT_SESSION = `${CURRENT_SESSION} WHERE b.tmux_session=? AND r.archived_at IS NULL
        AND COALESCE(s.status, '') NOT IN ('superseded', 'detached', 'exited')`;
// A derived address ends in '@' and the rig's name, so the rig is one named by the text after one of the address's '@'s
// (the second parameter lists them). Only those rigs' seats are compared, instead of every binding ever recorded: an
// address whose rig is gone, such as an old queue row's destination, finds no rig and reads nothing more.
// CROSS JOIN keeps that order: those rigs first, then their seats by (rig_id, logical_id), then each seat's binding and
// latest session.
const DERIVED_CURRENT_SESSION = `SELECT r.name, r.archived_at, n.id AS nodeId, n.logical_id AS logicalId,
      s.id AS sessionId, s.session_name AS sessionName, s.status,
      replace(n.logical_id, '.', '-') || '@' || r.name AS senderAddress
    FROM rigs r CROSS JOIN nodes n ON n.rig_id=r.id
    CROSS JOIN bindings b ON b.node_id=n.id AND b.tmux_session IS NOT NULL
    CROSS JOIN sessions s ON s.node_id=n.id AND s.session_name=b.tmux_session
      AND s.id=(SELECT id FROM sessions WHERE node_id=n.id ORDER BY id DESC LIMIT 1)
    WHERE r.name IN (SELECT value FROM json_each(?)) AND replace(n.logical_id, '.', '-') || '@' || r.name=?`;
type CurrentSessionRow = CurrentSessionAddress & { name: string; archived_at?: string | null; status: string };

// Inventory passes physical names for every seat. The OR with a derived alias made each lookup walk all nodes (or all
// historical sessions). Seek the exact name first; only an absent active exact match needs the alias walk. It stays one
// statement, so both alternatives observe the same database snapshot without a transaction: the lookup runs inside
// callers that are iterating a cursor, where better-sqlite3 refuses a BEGIN, and on read models that offer only
// prepare. `exact` isn't materialized, because building that table on every call was most of the old statement's cost,
// and the statement is reused instead of compiled each time.
const CURRENT_SESSION_ROWS = `WITH exact AS NOT MATERIALIZED (${EXACT_CURRENT_SESSION})
    SELECT * FROM exact
    UNION ALL
    ${DERIVED_CURRENT_SESSION} AND NOT EXISTS (SELECT 1 FROM exact)`;

/** Every text that follows an '@' in the address: the names its rig could have. */
function rigNamesIn(address: string): string[] {
  const names: string[] = [];
  for (let at = address.indexOf("@"); at >= 0; at = address.indexOf("@", at + 1)) names.push(address.slice(at + 1));
  return names;
}

/** Explicit node/binding join: never reverse-parse a flattened team address.
 * Physical names win over derived names. Archived/historical bindings cannot
 * advertise a new alias, and two current matches never pick an arbitrary seat. */
export function resolveCurrentSessionAddress(db: Database.Database, address: string): CurrentSessionAddress | null {
  const rows = reusedStatement(db, CURRENT_SESSION_ROWS)
    .all(address, JSON.stringify(rigNamesIn(address)), address) as CurrentSessionRow[];
  const active = rows.filter(row => row.archived_at == null && !['superseded', 'detached', 'exited'].includes(row.status));
  const exact = active.filter(row => row.sessionName === address);
  // A derived address cannot take another seat's saved spelling. The same seat
  // can continue after the old rig generation stopped or was archived by replacement.
  const pool = exact.length ? exact : active.filter(row => !hasOtherSeatHistory(db, address, row.nodeId));
  if (pool.length !== 1) return null;
  const row = pool[0]!;
  return { nodeId: row.nodeId, sessionId: row.sessionId, sessionName: row.sessionName,
    senderAddress: row.senderAddress, logicalId: row.logicalId, rigName: row.name };
}

/** A read pass over many seats asks for the same addresses several times: `rig ps` asks per seat for its hooks and
 *  again for its provider-failure record, and per queue destination. Inside this, each address resolves once and the
 *  later asks get that answer. The pass is synchronous, so nothing this daemon writes lands inside it (as the waiting
 *  view's per-listing table checks), and the answers go when it ends: none outlives the read that made it. */
const addressPasses = new WeakMap<Database.Database, Map<string, string>>();
export function withEachAddressResolvedOnce<T>(db: Database.Database, read: () => T): T {
  if (addressPasses.has(db)) return read();
  addressPasses.set(db, new Map());
  try { return read(); } finally { addressPasses.delete(db); }
}

/** Resolve live routing to the current physical tmux session. Historical readers
 * use savedSessionName instead so reconnecting does not redirect saved context. */
export function physicalSessionName(db: Database.Database, address: string): string {
  if (!address.includes("@")) return address;
  const pass = addressPasses.get(db);
  const known = pass?.get(address);
  if (known !== undefined) return known;
  // A curated/legacy read model with no binding table has no aliases to resolve.
  const physical = reusedStatement(db, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='bindings'").get()
    ? resolveCurrentSessionAddress(db, address)?.sessionName ?? address : address;
  pass?.set(address, physical);
  return physical;
}

/** Only this predecessor may be omitted when selecting a same-seat successor.
 * Unknown state and another logical seat remain competing owners. */
export function isStoppedSeatPredecessor(
  previous: { rigName: string; logicalId: string; archivedAt?: string | null; latestStatus?: string | null },
  current: { rigName: string; logicalId: string },
): boolean {
  return previous.rigName === current.rigName && previous.logicalId === current.logicalId
    && (previous.archivedAt != null || ["exited", "detached", "superseded"].includes(previous.latestStatus ?? ""));
}

/** Stopped/archived generations of the same rig/logical seat are its own history;
 * every other saved owner still reserves the spelling, including archived ones. */
export function hasOtherSeatHistory(db: Database.Database, address: string, nodeId: string): boolean {
  const owners = reusedStatement(db, `SELECT r.*, n.logical_id AS logicalId,
      target.logical_id AS targetLogicalId, target_rig.name AS targetRigName,
      (SELECT status FROM sessions WHERE node_id=n.id ORDER BY id DESC LIMIT 1) AS latestStatus
    FROM sessions s JOIN nodes n ON n.id=s.node_id JOIN rigs r ON r.id=n.rig_id
    JOIN nodes target ON target.id=? JOIN rigs target_rig ON target_rig.id=target.rig_id
    WHERE s.session_name=? AND s.node_id<>?`)
    .all(nodeId, address, nodeId) as Array<{ name: string; archived_at?: string | null; logicalId: string; targetLogicalId: string; targetRigName: string; latestStatus: string }>;
  return owners.some(owner => !isStoppedSeatPredecessor(
    { rigName: owner.name, logicalId: owner.logicalId, archivedAt: owner.archived_at, latestStatus: owner.latestStatus },
    { rigName: owner.targetRigName, logicalId: owner.targetLogicalId }));
}

/** Saved transcript/native context keeps an exact session spelling, even when
 * the same node now advertises that spelling from a different physical session. */
export function savedSessionName(db: Database.Database, address: string): string {
  if (db.prepare("SELECT 1 FROM sessions WHERE session_name=? LIMIT 1").get(address)) return address;
  return physicalSessionName(db, address);
}

export class SessionAddressConflict extends Error {
  readonly code = "address_conflict";
  constructor(address: string) { super(`Team address '${address}' conflicts with another member. Choose another member name.`); }
}

export class SessionRegistry {
  readonly db: Database.Database;
  /** #3634: fired after a session of a node is recorded as running, so a daemon-owned per-rig job that archive
   *  retired comes back when a seat of that rig runs again (restore or launch without unarchive). */
  onSessionRunning?: (nodeId: string) => void;
  /** Judges whether a kept run-bound context credential was actually delivered to the runner. Set by the owner
   *  that holds the tmux adapter; absent means the delivery cannot be judged, and a late bind proceeds.
   *  The session is the one bindLateIdentity was called for - a handover's new session row may already be
   *  "current" for the node by the time this runs, so the node alone cannot be trusted to name the right one. */
  judgeContextGrantDelivery?: (nodeId: string, session?: string) => Promise<"delivered" | "not_delivered" | "unknown" | void> | "delivered" | "not_delivered" | "unknown" | void;
  private watchdogRegistrationObserver?: WatchdogRegistrationObserver;
  constructor(db: Database.Database, watchdogRegistrationObserver?: WatchdogRegistrationObserver) {
    this.db = db;
    this.watchdogRegistrationObserver = watchdogRegistrationObserver;
  }

  resolveAddress(address: string): CurrentSessionAddress | null {
    return resolveCurrentSessionAddress(this.db, address);
  }

  /** #2895 (a): whether `rig send <sender>` can find this sender, by the transport's own resolution (a current
   *  address, or a session row on a node of a rig). A three-part `member@rig@host` label is a cross-host origin that
   *  `rig send` forwards, so it counts. A stopped seat still has its rows, so it counts too. Any lookup error ⇒ true,
   *  which keeps today's reply line. */
  senderIsSendable(sender: string): boolean {
    if (sender.split("@").length === 3) return true;
    try {
      if (this.resolveAddress(sender)) return true;
      return this.db.prepare(`SELECT 1 FROM sessions s JOIN nodes n ON n.id = s.node_id JOIN rigs r ON r.id = n.rig_id
        WHERE s.session_name = ? LIMIT 1`).get(sender) !== undefined;
    } catch {
      return true;
    }
  }

  /** Current queue equivalence, not a rewrite of recorded identity. A raw name
   * reused by another node has ambiguous history: do not newly attribute its
   * old rows through the logical spelling. Exact raw access stays unchanged. */
  sessionAddresses(address: string): string[] {
    const target = this.resolveAddress(address);
    if (!target) return [address];
    const names = new Set([address, target.senderAddress]);
    const history = this.db.prepare("SELECT DISTINCT node_id FROM sessions WHERE session_name=?").all(target.sessionName) as Array<{ node_id: string }>;
    if (address === target.sessionName || history.every(row => row.node_id === target.nodeId)) names.add(target.sessionName);
    return [...names].filter(name => name === address || this.resolveAddress(name)?.nodeId === target.nodeId);
  }

  /** Run before effects as well as at registration. Declared logical collisions
   * cannot race two launches into advertising the same address. Reconnecting
   * this same node is not a clash. No binding or record is renamed here. */
  assertAddressAvailable(nodeId: string, sessionName: string, tmux = true): void {
    const node = this.db.prepare(`SELECT n.logical_id, r.name FROM nodes n JOIN rigs r ON r.id=n.rig_id WHERE n.id=?`)
      .get(nodeId) as { logical_id: string; name: string } | undefined;
    if (!node) return; // the existing FK/registration error owns an unknown node
    const logical = `${node.logical_id.replace(/\./g, '-')}@${node.name}`;
    const continuing = this.db.prepare("SELECT 1 FROM sessions WHERE node_id=? LIMIT 1").get(nodeId) !== undefined;
    // An established exact/raw session can reconnect as before. A newly advertised
    // logical name cannot take another seat's saved spelling, even after unbind/archive.
    if (tmux && !(continuing && sessionName === logical)
      && hasOtherSeatHistory(this.db, logical, nodeId)) {
      throw new SessionAddressConflict(logical);
    }
    const proposed = tmux ? [sessionName, logical] : [sessionName];
    // b.* keeps registration valid before the optional external-CLI binding columns exist.
    const other = this.db.prepare(`SELECT r.*, n.id AS nodeId, n.logical_id AS logicalId,
        replace(n.logical_id, '.', '-') || '@' || r.name AS logicalAddress,
        b.*,
        (SELECT session_name FROM sessions WHERE node_id=n.id ORDER BY id DESC LIMIT 1) AS latestName,
        (SELECT status FROM sessions WHERE node_id=n.id ORDER BY id DESC LIMIT 1) AS latestStatus
      FROM nodes n JOIN rigs r ON r.id=n.rig_id LEFT JOIN bindings b ON b.node_id=n.id WHERE n.id<>?`)
      .all(nodeId) as Array<{ nodeId: string; name: string; logicalId: string; latestStatus: string | null; archived_at?: string | null; logicalAddress: string; tmux_session: string | null; external_session_name?: string | null; latestName: string | null }>;
    for (const row of other) {
      if (row.archived_at != null) continue;
      // The supported no-probe replacement also keeps a stopped same-seat generation.
      if (isStoppedSeatPredecessor(
        { rigName: row.name, logicalId: row.logicalId, archivedAt: row.archived_at, latestStatus: row.latestStatus },
        { rigName: node.name, logicalId: node.logical_id })) continue;
      const physical = row.tmux_session ?? row.external_session_name;
      for (const address of proposed) {
        const currentOther = physical && (!row.latestName || row.latestName === physical);
        if ((address === row.logicalAddress && !(continuing && address === logical && !currentOther))
          || (currentOther && address === physical)) {
          throw new SessionAddressConflict(address);
        }
      }
    }
  }

  setWatchdogRegistrationObserver(observer: WatchdogRegistrationObserver): void {
    this.watchdogRegistrationObserver = observer;
  }

  registerSession(
    nodeId: string,
    sessionName: string,
    kind: OccupantKind = "initial",
    reservedGeneration?: string | null,
    /** The launch keeps the name the seat was bound to (an adopted seat's own name): accepted when boundSessionNameProblem finds none.
     *  launchedCwd: the folder this launch starts the seat in, which rig down also cleans. */
    opts?: { keptBoundName?: boolean; launchedCwd?: string },
  ): Session {
    if (!validateSessionName(sessionName) && !(opts?.keptBoundName === true && boundSessionNameProblem(sessionName) === null)) {
      throw new Error(
        `Invalid session name "${sessionName}": must match legacy r{NN}-{suffix} or canonical {pod}-{member}@{rig} format with allowed characters (a-z, A-Z, 0-9, -, _, ., @)`
      );
    }

    this.assertAddressAvailable(nodeId, sessionName);
    const id = ulid();
    // The row is born marked unknown (where the schema has the mark and a ledger); a successful mint clears it.
    const mark = this.initialTenureMark();
    this.db
      .prepare(
        `INSERT INTO sessions (id, node_id, session_name, restore_policy${mark.column}) VALUES (?, ?, ?, COALESCE((SELECT restore_policy FROM nodes WHERE id = ?), 'resume_if_possible')${mark.value})`
      )
      .run(id, nodeId, sessionName, nodeId);
    this.recordLaunchedCwd(id, opts?.launchedCwd);
    this.mintOccupantTenureBestEffort(nodeId, kind, reservedGeneration, id, mark); // atom-B: mint this occupant generation
    this.observeWatchdogRegistration(nodeId, sessionName, kind);
    return this.rowToSession(
      this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as SessionRow
    );
  }

  /** The folder a launch started this session in, which rig down also cleans. A database without the column records none. */
  recordLaunchedCwd(sessionId: string, cwd: string | null | undefined): void {
    if (!cwd) return;
    try { this.db.prepare("UPDATE sessions SET launched_cwd = ? WHERE id = ?").run(cwd, sessionId); } catch { /* no column */ }
  }

  /** What started this session, recorded by the start path that made the row (migration 210). Each path writes it once it
   *  knows: a restore writes 'resumed' only once startup resumed the native conversation, and 'fresh' when it fell back.
   *  A database without the column records none. */
  setContinuity(sessionId: string, continuity: SessionContinuity): void {
    try { this.db.prepare("UPDATE sessions SET continuity = ? WHERE id = ?").run(continuity, sessionId); } catch { /* no column */ }
  }

  /** What was seen of a predecessor recap sent as this session's first input (handover's evidence terms), or 'none'. */
  setRecap(sessionId: string, recap: SessionRecap): void {
    try { this.db.prepare("UPDATE sessions SET recap = ? WHERE id = ?").run(recap, sessionId); } catch { /* no column */ }
  }

  /** Register a claimed session — skips naming validation, sets origin='claimed', startup_status='ready'. */
  registerClaimedSession(
    nodeId: string,
    sessionName: string,
    kind: OccupantKind = "adopt",
    reservedGeneration?: string | null,
  ): Session {
    this.assertAddressAvailable(nodeId, sessionName, this.getBindingForNode(nodeId)?.attachmentType !== "external_cli");
    const id = ulid();
    // As in registerSession: born marked unknown where the schema has the mark and a ledger; a successful mint clears it.
    const mark = this.initialTenureMark();
    this.db
      .prepare(
        `INSERT INTO sessions (id, node_id, session_name, status, origin, startup_status, restore_policy${mark.column}) VALUES (?, ?, ?, 'running', 'claimed', 'ready', COALESCE((SELECT restore_policy FROM nodes WHERE id = ?), 'resume_if_possible')${mark.value})`
      )
      .run(id, nodeId, sessionName, nodeId);
    // An adopted process wasn't started by OpenRig: that's what started this session. A handover's or runtime switch's
    // successor (kind "handover") is recorded by that path, which knows its source.
    if (kind === "adopt") this.setContinuity(id, "adopted");
    this.mintOccupantTenureBestEffort(nodeId, kind, reservedGeneration, id, mark); // atom-B: mint this occupant generation
    this.observeWatchdogRegistration(nodeId, sessionName, kind);
    try { new ActivityGrantStore(this.db).reconcileBinding(nodeId); }
    catch { /* Optional run attribution must not fail an already registered claimed session. */ }
    this.onSessionRunning?.(nodeId);

    return this.rowToSession(
      this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as SessionRow
    );
  }

  /**
   * atom-B — mint (or CONTINUE) the occupant-generation tenure for a node. RELAUNCH is a CONTINUATION:
   * if the same native session id is already recorded for this node, return the existing tenure WITHOUT
   * minting a new generation. A new occupant (initial/handover/adopt, or a new/unknown native session)
   * mints the next generation_ordinal with a fresh generation_uuid. Append-only — the ledger is never
   * mutated. (Relaunch also naturally continues by NOT re-calling the register verbs; the native-session
   * dedup here is the safety net for a re-register.)
   */
  /** atom-B — mint the occupant tenure at a register verb, but FAIL-ISOLATED: a session registration
   *  (a core operation) must NOT die because the additive occupant-generation ledger write failed
   *  (e.g. a db that has not run migration 060). On failure we LOG loudly (once per process — a
   *  missing ledger table in production is a visible defect) and let the register succeed.
   *  Where the schema has the mark (209) and the ledger (060), the session row was normally INSERTED with
   *  occupant_tenure_unknown = 1, so a failed mint needs no further write: the ledger's newest row is
   *  still the PREVIOUS occupant's, and currentOccupantTenure reads the marked newest session as unknown
   *  (null). When the column probe errored, the row was inserted without the mark, so a failed mint marks it
   *  here (best effort; see initialTenureMark). A successful mint clears the mark; a failed clear leaves it set
   *  (unknown, never the previous generation). Neither write ever fails the registration. A re-registration whose RESERVED generation is
   *  already the node's newest tenure (handover recovery: the mint hits generation_uuid UNIQUE) is this
   *  occupant's tenure, so it is cleared too. Direct callers that REQUIRE the tenure use
   *  `mintOccupantTenure` (which throws). */
  private mintOccupantTenureBestEffort(
    nodeId: string,
    kind: OccupantKind,
    reservedGeneration: string | null | undefined,
    sessionId: string,
    mark: { marked: boolean; probeErrored: boolean },
  ): void {
    let known = false;
    let generation: string | null = null;
    try {
      generation = this.mintOccupantTenure(nodeId, kind, null, reservedGeneration).generationUuid;
      known = true;
    } catch (e) {
      known = this.newestTenureIsReserved(nodeId, reservedGeneration);
      if (known) generation = reservedGeneration ?? null;
      if (!known && !SessionRegistry.tenureMintWarned) {
        SessionRegistry.tenureMintWarned = true;
        // Attributable (node_id + kind/verb) so a failed mint is traceable from logs (orch note 1);
        // once-per-process to avoid spamming a stale-migration db, but the FIRST failure pins the node.
        console.warn(
          `[session-registry] occupant-tenure mint FAILED for node_id="${nodeId}" (kind=${kind}): ${(e as Error).message} — ` +
            `registration proceeds, but generation-scoped ghost-stage protection is UNAVAILABLE for this node. ` +
            `Ensure migration 060_occupant_tenures ran. (Further mint failures suppressed this process.)`,
        );
      }
    }
    // The row's own occupant generation: what ties a launched row to its launch's tenure (launchContinuedByAdoption).
    if (generation) {
      try { this.db.prepare("UPDATE sessions SET occupant_generation = ? WHERE id = ?").run(generation, sessionId); }
      catch { /* no column (before migration 242): the tie reads from the ledger by time, as for older rows */ }
    }
    if (known && mark.marked) {
      try { this.db.prepare("UPDATE sessions SET occupant_tenure_unknown = 0 WHERE id = ?").run(sessionId); }
      catch { /* The mark stays: the generation reads as unknown until a later registration mints. */ }
    }
    if (!known && mark.probeErrored) {
      // The column probe errored, so the row was inserted without naming the mark. Where the column does exist, that left
      // the default 0, and the ledger's newest tenure (the PREVIOUS occupant's) would read as current. Mark it now, on
      // the failure path only. On a pre-209 schema this write fails for the missing column, and there is no mark to set.
      try { this.db.prepare("UPDATE sessions SET occupant_tenure_unknown = 1 WHERE id = ?").run(sessionId); }
      catch { /* no column (pre-209), or an unwritable row: registration still succeeds */ }
    }
  }
  private static tenureMintWarned = false;

  /** The mark a new session row is inserted with. The INSERT names the column only once the column probe has
   *  confirmed it: a probe that finds no column (pre-209), or that errors, inserts without it, as before the mark
   *  existed, so a schema that can't be read never stops registration. With the column confirmed, a ledger probe
   *  that finds no ledger (pre-060) has no tenure to mistake and keeps the default 0; one that finds it, or errors,
   *  inserts marked, and a successful mint then clears the mark. When the column probe errored and the mint then fails, the
   *  row is marked after the fact (best effort; see mintOccupantTenureBestEffort), so a migrated schema still reads the
   *  generation as unknown rather than the previous occupant's. */
  private initialTenureMark(): { column: string; value: string; marked: boolean; probeErrored: boolean } {
    const MARKED = { column: ", occupant_tenure_unknown", value: ", 1", marked: true, probeErrored: false };
    const UNMARKED = { column: "", value: "", marked: false, probeErrored: false };
    let hasColumn: boolean;
    try {
      hasColumn = Boolean(this.db.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'occupant_tenure_unknown'").get());
    } catch { return { ...UNMARKED, probeErrored: true }; }
    if (!hasColumn) return UNMARKED;
    let hasLedger: boolean;
    try {
      hasLedger = Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'occupant_tenures'").get());
    } catch { return MARKED; }
    return hasLedger ? MARKED : UNMARKED;
  }

  /** Handover recovery: the reserved generation is already the node's newest tenure, so it is this occupant's. */
  private newestTenureIsReserved(nodeId: string, reservedGeneration: string | null | undefined): boolean {
    if (!reservedGeneration) return false;
    try {
      const row = this.db
        .prepare("SELECT generation_uuid AS g FROM occupant_tenures WHERE node_id = ? ORDER BY generation_ordinal DESC LIMIT 1")
        .get(nodeId) as { g: string } | undefined;
      return row?.g === reservedGeneration;
    } catch {
      return false;
    }
  }

  private observeWatchdogRegistration(nodeId: string, sessionName: string, kind: OccupantKind): void {
    const observer = this.watchdogRegistrationObserver;
    if (!observer) return;
    if (observer.isEligibleSessionName?.(sessionName) === false) {
      if (kind === "handover" && observer.reconcileHandover) {
        this.runWatchdogEnsure(nodeId, sessionName, () => observer.reconcileHandover!(nodeId, sessionName));
      }
      return;
    }
    this.runWatchdogEnsure(nodeId, sessionName, () => observer.ensure(nodeId, sessionName));
    try {
      observer.assertCoverage(nodeId, sessionName);
    } catch (error) {
      console.warn(
        `[session-registry] watchdog coverage FAILED for node_id="${nodeId}" ` +
        `session="${sessionName}": ${formatWatchdogRegistrationError(error)}`,
      );
    }
  }

  private runWatchdogEnsure(nodeId: string, sessionName: string, ensure: () => unknown): void {
    try {
      ensure();
    } catch (error) {
      if (!SessionRegistry.watchdogEnsureWarned) {
        SessionRegistry.watchdogEnsureWarned = true;
        console.warn(
          `[session-registry] watchdog auto-registration FAILED for node_id="${nodeId}" ` +
          `session="${sessionName}": ${formatWatchdogRegistrationError(error)} ` +
          `(further ensure failures suppressed this process)`,
        );
      }
    }
  }
  private static watchdogEnsureWarned = false;

  /** Reserve the generation that a managed process will carry before it starts. The capability probe
   * is read-only: a failed/missing ledger yields null and launch continues without fabricating state. */
  reserveOccupantGeneration(): string | null {
    try {
      this.db.prepare("SELECT 1 FROM occupant_tenures LIMIT 1").get();
      return randomUUID();
    } catch {
      return null;
    }
  }

  /** True only when this exact generation is registered for this exact node. Throws on ledger faults so
   * callers can preserve the distinct generation_resolver_error verdict. */
  isOccupantGenerationRegistered(nodeId: string, generationUuid: string): boolean {
    return Boolean(this.db.prepare(
      "SELECT 1 FROM occupant_tenures WHERE node_id = ? AND generation_uuid = ? LIMIT 1",
    ).get(nodeId, generationUuid));
  }

  /** True when this generation is registered for this node and only no-launch adoptions ('adopt': reconcile, bind,
   * self-attach) were registered after it. Adoption registers the same live process again without replacing it, so
   * that occupant is still the seat's; a launch kind after it (initial, fresh, handover) replaced it. Throws on ledger
   * faults, like isOccupantGenerationRegistered. */
  isOccupantContinuedByAdoption(nodeId: string, generationUuid: string): boolean {
    return Boolean(this.db.prepare(
      `SELECT 1 FROM occupant_tenures e WHERE e.node_id = ? AND e.generation_uuid = ? AND NOT EXISTS (
         SELECT 1 FROM occupant_tenures l WHERE l.node_id = e.node_id AND l.generation_ordinal > e.generation_ordinal
           AND l.kind <> 'adopt') LIMIT 1`,
    ).get(nodeId, generationUuid));
  }

  /** The occupant a count or floor condition is keyed to: the generation of the newest tenure that was a launch (initial,
   *  fresh, handover), not an adoption. A no-launch adoption keeps the same key; a real launch changes it, which is when a
   *  once-per-occupant condition arms again. Null when the node has no launch tenure. Throws on ledger faults. */
  occupantLaunchKey(nodeId: string): string | null {
    const row = this.db.prepare("SELECT generation_uuid FROM occupant_tenures WHERE node_id = ? AND kind <> 'adopt' ORDER BY generation_ordinal DESC LIMIT 1")
      .get(nodeId) as { generation_uuid: string } | undefined;
    return row?.generation_uuid ?? null;
  }

  mintOccupantTenure(
    nodeId: string,
    kind: OccupantKind,
    nativeSessionIdAtBoot?: string | null,
    reservedGeneration?: string | null,
  ): OccupantTenure {
    if (nativeSessionIdAtBoot != null && nativeSessionIdAtBoot !== "") {
      const existing = this.db
        .prepare(
          "SELECT * FROM occupant_tenures WHERE node_id = ? AND native_session_id_at_boot = ? ORDER BY generation_ordinal DESC LIMIT 1"
        )
        .get(nodeId, nativeSessionIdAtBoot) as OccupantTenureRow | undefined;
      if (existing) return this.rowToTenure(existing); // continuation — no new generation
    }
    const nextOrdinal =
      (((this.db
        .prepare("SELECT MAX(generation_ordinal) AS m FROM occupant_tenures WHERE node_id = ?")
        .get(nodeId) as { m: number | null }).m) ?? 0) + 1;
    const id = ulid();
    const generationUuid = reservedGeneration || randomUUID();
    this.db
      .prepare(
        "INSERT INTO occupant_tenures (id, node_id, generation_ordinal, generation_uuid, kind, native_session_id_at_boot) VALUES (?, ?, ?, ?, ?, ?)"
      )
      .run(id, nodeId, nextOrdinal, generationUuid, kind, nativeSessionIdAtBoot ?? null);
    return this.rowToTenure(
      this.db.prepare("SELECT * FROM occupant_tenures WHERE id = ?").get(id) as OccupantTenureRow
    );
  }

  /** The LIVE (latest) occupant generation for a node, or null. Consumers compare an entry's minting
   *  generation_uuid to this to gate stale-generation state (the ghost-stage defect). */
  currentOccupantTenure(nodeId: string): OccupantTenure | null {
    // The tenure and the node's newest session's mark are read in ONE statement (one SQLite snapshot): two reads
    // could pair an older tenure with a newer registration committed in between. A marked newest registration has
    // no tenure of its own (its mint failed), so this row is the PREVIOUS occupant's: the generation is unknown.
    // "Newest" is insertion order, by rowid: SQLite gives each new row a rowid above every row in the table, so it
    // holds across daemon restarts whatever the clock does. created_at follows the wall clock and can step back;
    // the ULID id is monotonic only within one process, so a restart with the clock set back can mint a lower id.
    let row: (OccupantTenureRow & { newest_session_mark?: number | null }) | undefined;
    try {
      row = this.db.prepare(
        `SELECT t.*, (SELECT s.occupant_tenure_unknown FROM sessions s WHERE s.node_id = t.node_id
           ORDER BY s.rowid DESC LIMIT 1) AS newest_session_mark
         FROM occupant_tenures t WHERE t.node_id = ? ORDER BY t.generation_ordinal DESC LIMIT 1`,
      ).get(nodeId) as typeof row;
    } catch (e) {
      // Only a schema KNOWN to lack the mark (pre-209) reads the newest tenure as before. On a schema that has it, a
      // failed read is an error, as it was before the mark: never the previous generation, and never null, which
      // callers read as "no tenure" or "unknown". Callers keep their resolver-error answer.
      if (!this.sessionMarkColumnKnownAbsent()) throw e;
      row = this.db
        .prepare("SELECT * FROM occupant_tenures WHERE node_id = ? ORDER BY generation_ordinal DESC LIMIT 1")
        .get(nodeId) as typeof row;
    }
    if (!row) return null;
    if (row.newest_session_mark === 1) return null;
    return this.rowToTenure(row);
  }

  /** True when this node HAS recorded occupant tenures but its current generation can't be named: the newest
   *  registration is marked (its mint failed), so currentOccupantTenure reads null although the ledger isn't empty.
   *  False when the current generation is known, and when the node has no tenure at all (a genuinely unrecorded
   *  generation), including on a schema known to lack the mark (pre-209), where nothing can be marked. Throws on other
   *  ledger faults, like isOccupantGenerationRegistered, so callers keep their resolver-error answer. */
  isOccupantGenerationUnknown(nodeId: string): boolean {
    try {
      return Boolean(this.db.prepare(
        `SELECT 1 FROM occupant_tenures t WHERE t.node_id = ? AND (SELECT s.occupant_tenure_unknown FROM sessions s
           WHERE s.node_id = t.node_id ORDER BY s.rowid DESC LIMIT 1) = 1 LIMIT 1`,
      ).get(nodeId));
    } catch (e) {
      if (this.sessionMarkColumnKnownAbsent()) return false;
      throw e;
    }
  }

  /** True only when the schema was read and sessions has no occupant_tenure_unknown column. */
  private sessionMarkColumnKnownAbsent(): boolean {
    try {
      return !this.db.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'occupant_tenure_unknown'").get();
    } catch {
      return false;
    }
  }


  /** ghost-stage (b): the LIVE occupant generation_uuid for the node currently backing a session
   *  NAME, or null when UNKNOWN (no session row / no node / no tenure — consumers treat null as
   *  UNKNOWN, never as a match against a stale generation). This is the resolver the compaction
   *  enforcer's gen-scoped stage gate consumes. Never throws (a bad lookup returns null). */
  currentOccupantGenerationForSession(sessionName: string): string | null {
    try {
      sessionName = physicalSessionName(this.db, sessionName);
      const row = this.db
        .prepare("SELECT node_id FROM sessions WHERE session_name = ? ORDER BY id DESC LIMIT 1")
        .get(sessionName) as { node_id: string } | undefined;
      if (!row) return null;
      return this.currentOccupantTenure(row.node_id)?.generationUuid ?? null;
    } catch {
      return null; // UNKNOWN on any lookup failure (e.g. a db without the tenure ledger)
    }
  }

  /** Name existence is independent of best-effort tenure recording. */
  carriesSessionName(sessionName: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM nodes n JOIN rigs r ON r.id = n.rig_id
      WHERE r.archived_at IS NULL AND (
        EXISTS (SELECT 1 FROM sessions s WHERE s.node_id = n.id AND s.session_name = ?)
        OR EXISTS (SELECT 1 FROM bindings b WHERE b.node_id = n.id AND (b.tmux_session = ? OR b.external_session_name = ?))
      ) LIMIT 1`).get(sessionName, sessionName, sessionName);
  }

  private rowToTenure(row: OccupantTenureRow): OccupantTenure {
    return {
      id: row.id,
      nodeId: row.node_id,
      generationOrdinal: row.generation_ordinal,
      generationUuid: row.generation_uuid,
      kind: row.kind as OccupantKind,
      nativeSessionIdAtBoot: row.native_session_id_at_boot,
      bootAt: row.boot_at,
    };
  }

  /** An observed or recorded status. It leaves a requested stop in place (#2940): an observation, the startup
   *  reconcile or a compensation must not undo a person's stop. A later start or resume writes a new session row,
   *  which starts without a request. */
  updateStatus(sessionId: string, status: string): void {
    if (["exited", "detached", "superseded"].includes(status)) new ActivityGrantStore(this.db).revokeForSession(sessionId, status);
    this.db
      .prepare("UPDATE sessions SET status = ?, last_seen_at = datetime('now') WHERE id = ?")
      .run(status, sessionId);
    if (status === "running" && this.onSessionRunning) {
      const row = this.db.prepare("SELECT node_id FROM sessions WHERE id = ?").get(sessionId) as { node_id: string } | undefined;
      if (row) this.onSessionRunning(row.node_id);
    }
  }

  /** #2940: record a stop request durably before the first step that stops anything, without changing the status.
   *  Returns this row's earlier request, which only a stop proven to have had no effect puts back. */
  requestStop(sessionId: string, attemptId: string): { flag: number; attempt: string | null } | null {
    const prev = this.db.prepare("SELECT intentionally_stopped AS flag, stop_attempt AS attempt FROM sessions WHERE id = ?")
      .get(sessionId) as { flag: number; attempt: string | null } | undefined;
    if (!prev) return null;
    this.db.prepare("UPDATE sessions SET intentionally_stopped = 1, stop_attempt = ? WHERE id = ?").run(attemptId, sessionId);
    return prev;
  }

  /** #2940: put back the request this attempt replaced, only while the row still carries this attempt and is still
   *  live or detached (running, idle, unknown or detached: a detached row tmux shows again can be stopped too). An older
   *  or concurrent stop recorded its own attempt and is left alone, a confirmed stop (exited) is kept, and a replacement
   *  session is another row. With `retryable` (a seat pool's own stop), the request goes back whatever the row's status,
   *  an already exited one included, while the row still carries this attempt: that stop changed nothing, so it stays
   *  retryable, and a confirmation or another stop would have replaced the attempt. Returns whether the row changed. */
  revertStopRequest(
    sessionId: string, attemptId: string, prev: { flag: number; attempt: string | null }, opts?: { retryable?: boolean },
  ): boolean {
    return this.db.prepare(
      "UPDATE sessions SET intentionally_stopped = ?, stop_attempt = ? WHERE id = ? AND stop_attempt = ? AND (? = 1 OR status IN ('running', 'idle', 'unknown', 'detached'))",
    ).run(prev.flag, prev.attempt, sessionId, attemptId, opts?.retryable ? 1 : 0).changes > 0;
  }

  /** A supported stop is distinct from an observed exit: this confirms one (status exited, request kept). Only a new
   *  session row (a later start or resume) is without it. #2940: confirming clears the attempt that recorded the
   *  request; a request whose attempt is still set is pending, whatever the row's status. */
  markIntentionallyStopped(sessionId: string): void {
    new ActivityGrantStore(this.db).revokeForSession(sessionId, "stopped");
    this.db.prepare(
      `UPDATE sessions SET status = 'exited', intentionally_stopped = 1${stopAttemptCleared(this.db)}, last_seen_at = datetime('now') WHERE id = ?`,
    ).run(sessionId);
  }

  /** Record a supported stop on a row that keeps its status: a rolled-back launch's superseded session is
   * occupant history, and turning it into an exit would make it a restore candidate. Confirmed, like
   * markIntentionallyStopped: the attempt is cleared. */
  recordStopIntent(sessionId: string): void {
    this.db.prepare(`UPDATE sessions SET intentionally_stopped = 1${stopAttemptCleared(this.db)} WHERE id = ?`).run(sessionId);
  }

  updateStartupStatus(sessionId: string, status: "pending" | "ready" | "attention_required" | "failed", completedAt?: string): void {
    if (completedAt) {
      this.db
        .prepare("UPDATE sessions SET startup_status = ?, startup_completed_at = ? WHERE id = ?")
        .run(status, completedAt, sessionId);
    } else {
      this.db
        .prepare("UPDATE sessions SET startup_status = ? WHERE id = ?")
        .run(status, sessionId);
    }
  }

  // OPR.0.4.0.22 — resume-token provenance precedence. A deliberate
  // operator/attested set is authoritative and OUTRANKS the runtime hook, the
  // adoption-boundary capture, and the pane scrape (hook > adoption > scrape).
  // A lower-rank write must never clobber a higher-rank persisted token.
  //
  // OPR.0.4.3.20 FR-3 — validity-before-rank guard: an empty/whitespace token
  // is a SKIP, never a write. "Flakiness = missing = no-write, not a bad
  // write." This runs BEFORE the rank comparison so NO caller (a flaky hook,
  // adoption capture, or scrape) can ever replace a valid stored token with an
  // empty one, even from a higher-provenance source.
  //
  // Returns whether a write actually happened: `true` on UPDATE, `false` on an
  // empty-token skip or a lower-rank no-op. Callers that only set-and-forget can
  // ignore it; the adoption-capture path uses it so its audit event never
  // falsely claims a captured write when the provenance guard refused it.
  /** Record that this session was launched for a community harness, selected through its preset. With `runner`, also
   *  record what that launch's preset declared: `runner: true` (1), OpenRig's hosted Pi-protocol runner for
   *  `protocol: pi-rpc` ("pi-rpc", 2), or neither (0), so activity reads the launched occupant's declaration, never a
   *  later preset edit. Without it (a restore carrying only the selection) the field is left as is. The hooks the preset
   *  declared its own script posts (`activity_hooks`) are recorded with the runner declaration, none as NULL. */
  recordCommunityHarnessSelection(sessionId: string, app: string, runner?: boolean | "pi-rpc", activityHooks?: readonly string[]): void {
    if (runner !== undefined && sessionCommunityRunnerSelect(this.db, "sessions") !== "NULL") {
      this.db.prepare("UPDATE sessions SET agent_app = ?, agent_runner = ? WHERE id = ?")
        .run(app, runner === "pi-rpc" ? AGENT_RUNNER_HOSTED_PI_RPC : runner ? AGENT_RUNNER_PRESET : 0, sessionId);
      if (sessionActivityHooksSelect(this.db, "sessions") !== "NULL") {
        this.db.prepare("UPDATE sessions SET agent_activity_hooks = ? WHERE id = ?")
          .run(activityHooks?.length ? JSON.stringify(activityHooks) : null, sessionId);
      }
      return;
    }
    this.db.prepare("UPDATE sessions SET agent_app = ? WHERE id = ?").run(app, sessionId);
  }

  updateResumeToken(sessionId: string, type: string, token: string, provenance?: "hook" | "scrape" | "operator" | "adoption"): boolean {
    if (typeof token !== "string" || token.trim().length === 0) return false;
    if (provenance) {
      const existing = this.db.prepare(
        "SELECT resume_provenance FROM sessions WHERE id = ?"
      ).get(sessionId) as { resume_provenance: string | null } | undefined;
      const existingProv = existing?.resume_provenance ?? null;
      if (existingProv) {
        const existingRank = RESUME_PROVENANCE_RANK[existingProv] ?? -1;
        const newRank = RESUME_PROVENANCE_RANK[provenance] ?? -1;
        if (newRank < existingRank) return false; // lower-rank cannot overwrite higher-rank
      }
    }
    const prov = provenance ?? null;
    // OPR.0.4.3.20 FR-6 — stamp-on-verify (+ equal-value-refresh): a token
    // (re-)derived from live state IS a verification, so refresh the freshness
    // marker + mark the last probe `resumable` on EVERY successful write, even
    // when the token value is unchanged (a re-verified-but-unchanged token must
    // not look untouched). The plan reads these to compute present/stale.
    this.db
      .prepare(
        "UPDATE sessions SET resume_type = ?, resume_token = ?, resume_provenance = COALESCE(?, resume_provenance), " +
          "resume_last_verified = datetime('now'), resume_last_probe_status = 'resumable', " +
          `${CLEAR_ROTATION_ON_TOKEN_CHANGE} WHERE id = ?`,
      )
      .run(type, token, prov, token, token, sessionId);
    return true;
  }

  /** A community harness's conversation for this launch: one its launcher reported (`launcher`), or one OpenRig named and
   *  passed to it (`passed`). Recorded with no verification stamp: neither is a verification, so the session doesn't read
   *  as resumable. */
  recordLauncherReportedToken(sessionId: string, type: string, token: string, provenance: "launcher" | "passed" = "launcher"): boolean {
    if (typeof token !== "string" || token.trim().length === 0) return false;
    this.db
      .prepare(
        "UPDATE sessions SET resume_type = ?, resume_token = ?, resume_provenance = ?, " +
          "resume_last_verified = NULL, resume_last_probe_status = NULL, " +
          `${CLEAR_ROTATION_ON_TOKEN_CHANGE} WHERE id = ?`,
      )
      .run(type, token, provenance, token, token, sessionId);
    return true;
  }

  /** #4551: a late launcher record, written only while the session still has no conversation, so a token recorded meanwhile
   *  (a hook, say) is kept. */
  fillLauncherReportedToken(sessionId: string, type: string, token: string): boolean {
    if (typeof token !== "string" || token.trim().length === 0) return false;
    return this.db
      .prepare(
        "UPDATE sessions SET resume_type = ?, resume_token = ?, resume_provenance = 'launcher', " +
          "resume_last_verified = NULL, resume_last_probe_status = NULL, " +
          `${CLEAR_ROTATION_ON_TOKEN_CHANGE} WHERE id = ? AND (resume_token IS NULL OR resume_token = '')`,
      )
      .run(type, token, token, token, sessionId).changes > 0;
  }

  /** #4551: the result file of this session's community launch whose launcher hadn't reported within the launch wait. */
  recordLaunchResultFile(sessionId: string, file: string): void {
    if (sessionLaunchResultFileSelect(this.db, "sessions") === "NULL") return;
    this.db.prepare("UPDATE sessions SET launch_result_file = ? WHERE id = ?").run(file, sessionId);
  }

  /** #4551: this session's own late launcher record, read through the launch-result checks into an empty token only: the
   *  snapshot refresher's read, and a handover's or fresh launch's before its snapshot. False when there's no record file,
   *  the record is another attempt's or another harness's, or the session already has a token. A filled record binds the
   *  late identity, which is when a pending run-bound context credential activates.
   *
   *  A launcher that never writes a record at all leaves a kept credential's bootstrap cleanup
   *  unbound, since nothing else ever calls bindLateIdentity for it - the periodic refresh that calls this every
   *  tick is the only thing that still runs. Past NEVER_ARRIVES_BOUND_MS since a pending grant's issuance, bind
   *  anyway, so judgeContextGrantDelivery's own bounded cleanup still runs instead of leaving the bootstrap key in
   *  the tmux session env indefinitely. The bound is generous: wide enough that a merely slow (not absent)
   *  launcher's own eventual record still wins first. */
  fillLateLaunchRecord(sessionId: string, harness: string, now: () => Date = () => new Date()): Promise<boolean> {
    const file = this.getLaunchResultFile(sessionId);
    const read = file ? readLaunchResult(launchAttemptAt(file), harness) : undefined;
    const filled = read?.ok === true && this.fillLauncherReportedToken(sessionId, `community:${harness}`, read.nativeRef);
    if (filled) return this.bindLateIdentity(sessionId);
    const row = this.db.prepare("SELECT node_id FROM sessions WHERE id = ?").get(sessionId) as { node_id: string } | undefined;
    if (!row) return Promise.resolve(false);
    const overdue = new ActivityGrantStore(this.db).pendingContextGrantsForNode(row.node_id)
      .some((grant) => now().getTime() - Date.parse(grant.issuedAt) >= NEVER_ARRIVES_BOUND_MS);
    if (!overdue) return Promise.resolve(false);
    return this.bindLateIdentity(sessionId);
  }

  /** A filled record binds the late identity, which is when a kept run-bound context credential activates.
   *  The credential's delivery is judged first and awaited: binding first would activate a credential that
   *  never reached the runner, and a seat that cannot report cannot then be corrected. */
  private async bindLateIdentity(sessionId: string): Promise<boolean> {
    try {
      const row = this.db.prepare("SELECT node_id, session_name FROM sessions WHERE id = ?")
        .get(sessionId) as { node_id: string; session_name: string } | undefined;
      if (row) {
        // This row's own session, not whatever the node's "current" session now is: a handover already
        // moving "current" to a successor's new row must not erase this session's own acknowledgement.
        const judgment = await this.judgeContextGrantDelivery?.(row.node_id, row.session_name);
        // An unreadable acknowledgement is not evidence a credential delivered: reconciling now could still
        // activate it on a binding match alone, granting reporting authority without a confirmed transition.
        if (judgment !== "unknown") new ActivityGrantStore(this.db).reconcileBinding(row.node_id, { activateContextScope: true });
      }
    } catch { /* optional run attribution must not fail the late-identity fill */ }
    return true;
  }

  /** The launch result file kept for this session, or null. */
  getLaunchResultFile(sessionId: string): string | null {
    if (sessionLaunchResultFileSelect(this.db, "sessions") === "NULL") return null;
    const row = this.db.prepare("SELECT launch_result_file FROM sessions WHERE id = ?").get(sessionId) as { launch_result_file: string | null } | undefined;
    return row?.launch_result_file ?? null;
  }

  /** Record a Claude SessionStart hook's session id, with the evidence of how it began (#1077).
   *
   * The write itself follows `updateResumeToken`'s hook rank. The first hook carrying the node's
   * current occupant generation after OpenRig launched this row with `--resume <T1>` consumes that
   * launch, whatever its source: only that hook can name T1 as the token it replaced, and only when
   * it reports `source: "resume"`, a different id, and the launch marker OpenRig put on that
   * process's command (`OPENRIG_RESUME_LAUNCH=T1`), which a Claude started by hand in the pane does
   * not carry, and when the caller observed that the hook came from the launched process itself
   * (`claudeHookFromLaunchedProcess`): a child `claude -p --resume` inherits the marker but is a
   * different process. The rotation keeps that process (pid and start time), and only it may later
   * name T1.
   *
   * Once that first hook is consumed, a later current-generation hook that the launch's own recorded process sent
   * (`resume_launch_process`, matched by pid and start time; the caller binds the hook to it as above) moves the
   * conversation inside that process: `/clear`, an in-process `/resume` or `/compact`. Its argv still names the launch's
   * token, so the rotation is re-anchored there instead of cleared. A child `claude -p --resume` sharing the seat's
   * environment, or a replacement process, isn't that process, which leaves today's refusal in place. */
  recordHookSessionIdentity(
    sessionId: string,
    type: string,
    token: string,
    evidence: { source: string | null; currentGeneration: boolean; resumeLaunch?: string | null; launchedProcess?: ClaudeLaunchedProcess | null },
  ): boolean {
    return this.db.transaction(() => {
      const launched = (this.db.prepare("SELECT resume_launch_token FROM sessions WHERE id = ?").get(sessionId) as
        { resume_launch_token: string | null } | undefined)?.resume_launch_token?.trim() || null;
      const written = this.updateResumeToken(sessionId, type, token, "hook");
      // `by` marks a re-anchor (a later move inside the launched process): the row holds a new conversation, so the native
      // session list doesn't fold it into the launch's (native-session-history.ts). The proof reads only pid and start time.
      const rotate = (from: string, process: ClaudeLaunchedProcess, by?: string) => this.db
        .prepare("UPDATE sessions SET resume_rotated_from = ?, resume_rotated_process = ? WHERE id = ?")
        .run(from, JSON.stringify({ pid: process.pid, startedAt: process.startedAt, ...(by ? { by } : {}) }), sessionId);
      if (launched && evidence.currentGeneration) {
        this.db.prepare("UPDATE sessions SET resume_launch_token = NULL WHERE id = ?").run(sessionId);
        if (written && evidence.source === "resume" && evidence.resumeLaunch?.trim() === launched
          && evidence.launchedProcess && launched !== token.trim()) rotate(launched, evidence.launchedProcess);
      } else if (!launched && written && evidence.currentGeneration && evidence.launchedProcess) {
        const launch = launchedProcess((this.db.prepare("SELECT resume_launch_process FROM sessions WHERE id = ?").get(sessionId) as
          { resume_launch_process: string | null } | undefined)?.resume_launch_process);
        const from = typeof launch?.token === "string" ? launch.token.trim() : "";
        if (launch && from && from !== token.trim() && launch.pid === evidence.launchedProcess.pid
          && launch.startedAt === evidence.launchedProcess.startedAt) rotate(from, evidence.launchedProcess, evidence.source?.trim() || "later-hook");
      }
      return written;
    })();
  }

  /** The conversation this row's launch recorded its process starting on (`resume_launch_process`'s token): what that
   *  process's argv names. Null when no launch recorded one. */
  launchedConversation(sessionId: string): string | null {
    const row = this.db.prepare("SELECT resume_launch_process FROM sessions WHERE id = ?").get(sessionId) as
      { resume_launch_process: string | null } | undefined;
    const token = launchedProcess(row?.resume_launch_process)?.token;
    return typeof token === "string" && token.trim() ? token.trim() : null;
  }

  /** Record a Codex SessionStart hook's conversation id (#3484). The write follows `updateResumeToken`'s hook rank.
   *  `from` is set when the daemon read the hook's own process as the one running the conversation the row stored (`storedToken`)
   *  then: that process and the earlier conversation its argv names. The rotation is recorded only when, at the write, the
   *  row still stores that conversation (the one the launch proved) and still records that same process; otherwise the
   *  token is written as for any hook and no rotation is recorded, so the send guard keeps refusing. */
  recordCodexHookSessionIdentity(
    sessionId: string,
    type: string,
    token: string,
    from?: { token: string; process: ClaudeLaunchedProcess; storedToken: string } | null,
  ): boolean {
    return this.db.transaction(() => {
      const current = this.db.prepare("SELECT resume_token, resume_provenance, resume_rotated_from, resume_rotated_process FROM sessions WHERE id = ?").get(sessionId) as
        Parameters<typeof codexResumeRotation>[0];
      // Only the first move away from the conversation the launch proved: two reports of later `/clear` can reach the
      // route in either order, and nothing here can tell which is the newer (see the route).
      const recorded = codexResumeAnchor(current);
      const stands = !!from && !!recorded && from.token === from.storedToken && current?.resume_token?.trim() === from.storedToken
        && recorded.pid === from.process.pid && recorded.startedAt === from.process.startedAt;
      const written = this.updateResumeToken(sessionId, type, token, "hook");
      if (written && stands) {
        // A rotation when the conversation moved; when it is back on the one the process started on, the same record is
        // that conversation's anchor again.
        this.db.prepare("UPDATE sessions SET resume_rotated_from = ?, resume_rotated_process = ? WHERE id = ?")
          .run(from!.token, JSON.stringify({ pid: from!.process.pid, startedAt: from!.process.startedAt }), sessionId);
      }
      return written;
    })();
  }

  /** The process a Codex resume launch proved on `token` (#3484), kept as the anchor a later rotation must match.
   *  Recorded only while the row's stored conversation is that token. */
  recordCodexResumeLaunchAnchor(sessionId: string, token: string, process: ClaudeLaunchedProcess): boolean {
    const wanted = token.trim();
    if (!wanted) return false;
    return this.db.prepare("UPDATE sessions SET resume_rotated_from = ?, resume_rotated_process = ? WHERE id = ? AND trim(resume_token) = ?")
      .run(wanted, JSON.stringify({ pid: process.pid, startedAt: process.startedAt }), sessionId, wanted).changes > 0;
  }

  /** The conversation a Codex row records, the rotation recorded with it and the anchor (#3484). */
  codexResumeState(sessionId: string): { token: string | null; rotation: ClaudeResumeRotation | null; anchor: ClaudeLaunchedProcess | null } {
    const row = this.db.prepare(
      "SELECT resume_token, resume_provenance, resume_rotated_from, resume_rotated_process FROM sessions WHERE id = ?",
    ).get(sessionId) as Parameters<typeof codexResumeRotation>[0];
    return { token: row?.resume_token?.trim() || null, rotation: codexResumeRotation(row), anchor: codexResumeAnchor(row) };
  }

  /** The resume launch armed for this row and not yet consumed by a hook, if any. */
  armedResumeLaunch(sessionId: string): string | null {
    return (this.db.prepare("SELECT resume_launch_token FROM sessions WHERE id = ?").get(sessionId) as
      { resume_launch_token: string | null } | undefined)?.resume_launch_token?.trim() || null;
  }

  /** Arm the launch about to resume `token` in this row's Claude process (null for a fresh launch).
   *  Recorded before the launch, since the SessionStart hook can land before the launch returns. It
   *  certifies nothing: it only lets the first hook after this launch name the token it replaced. */
  recordResumeLaunch(sessionId: string, token: string | null): void {
    this.db.transaction(() => {
      this.db.prepare("UPDATE sessions SET resume_launch_token = ?, resume_launch_process = NULL WHERE id = ?").run(token?.trim() || null, sessionId);
      // #3766: every later launch of a fenced seat rebinds its fence: pending, with no arm, until this launch's own
      // process is published. An unfenced seat is unchanged.
      if (this.hasLaunchFence()) {
        this.db.prepare(`UPDATE seat_hook_bridge SET launch_fence = 'pending', armed_generation = NULL, armed_at = NULL
          WHERE node_id = (SELECT node_id FROM sessions WHERE id = ?) AND launch_fence IS NOT NULL`).run(sessionId);
      }
    })();
  }

  /** The process the launch path observed starting on `token`, right after that launch succeeded
   *  (`observeClaudeResumeLaunch`). Only a rotation whose hook came from this process counts. On a fenced seat it is
   *  published with the fence's `required` state in one write (#3766). */
  recordResumeLaunchProcess(sessionId: string, token: string, process: ClaudeLaunchedProcess): void {
    this.publishLaunchProcess(sessionId, JSON.stringify({ token: token.trim(), pid: process.pid, startedAt: process.startedAt }));
  }

  /** A fresh launch's process with the conversation its `--session-id` named, as the launch's own record observed it: the
   *  record a resume launch keeps (`resume_launch_process`), so a later `/clear` in that process re-anchors its rotation
   *  (`recordHookSessionIdentity`). It never changes a launch fence: a seat whose fence applies (`launchFence`, for its
   *  current occupant) only gains the token on a published record naming the same process, and a row armed for a resume
   *  launch keeps that launch's record. A fence left from an earlier occupant doesn't apply, so it doesn't hold this back;
   *  while the current generation is unknown, `launchFence` keeps the fence, so it does. */
  recordFreshLaunchConversation(sessionId: string, token: string, process: ClaudeLaunchedProcess): void {
    if (!token.trim()) return;
    this.db.transaction(() => {
      const row = this.db.prepare("SELECT node_id, resume_launch_token, resume_launch_process FROM sessions WHERE id = ?").get(sessionId) as
        { node_id: string; resume_launch_token: string | null; resume_launch_process: string | null } | undefined;
      if (!row || row.resume_launch_token?.trim()) return;
      const current = launchedProcess(row.resume_launch_process);
      if (current ? current.pid !== process.pid || current.startedAt !== process.startedAt : this.launchFence(row.node_id)) return;
      this.db.prepare("UPDATE sessions SET resume_launch_process = ? WHERE id = ?")
        .run(JSON.stringify({ token: token.trim(), pid: process.pid, startedAt: process.startedAt }), sessionId);
    })();
  }

  /** #3766: a fresh launch's process on a fenced seat, as the launch path observed it (the pane's one foreground Claude).
   *  It carries no resume token, so it is process evidence for the fence and never resume-rotation proof. An unfenced seat
   *  records nothing. */
  recordFreshLaunchProcess(sessionId: string, process: ClaudeLaunchedProcess): void {
    if (!this.hasLaunchFence()) return;
    const fenced = this.db.prepare(`SELECT 1 FROM seat_hook_bridge WHERE node_id = (SELECT node_id FROM sessions WHERE id = ?)
      AND launch_fence IS NOT NULL`).get(sessionId);
    if (fenced) this.publishLaunchProcess(sessionId, JSON.stringify({ pid: process.pid, startedAt: process.startedAt }));
  }

  /** #3766: a Claude started in a fenced seat's pane without OpenRig is an actual launch of the seat, so it rebinds the
   *  fence: it becomes the canonical process, as fresh evidence (no token: never resume-rotation proof; a launch marker
   *  armed for another launch is cleared). Only while the fence is still required for `relaunch.retired`, the process the
   *  caller saw gone; the caller holds the seat's lease and checks again after this, synchronously. */
  adoptRelaunchedClaude(nodeId: string, relaunch: { retired: ClaudeLaunchedProcess; process: ClaudeLaunchedProcess }): boolean {
    const fence = this.launchFence(nodeId);
    if (fence?.state !== "required" || fence.process?.pid !== relaunch.retired.pid || fence.process.startedAt !== relaunch.retired.startedAt) return false;
    const latest = this.db.prepare("SELECT id FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1").get(nodeId) as { id: string } | undefined;
    if (!latest) return false;
    // Marked adopted: it's the seat's process for the fence, but OpenRig didn't start it, so it never proves a launch's
    // ownership (recordedLaunchProcesses leaves it out).
    this.db.prepare("UPDATE sessions SET resume_launch_token = NULL, resume_launch_process = ? WHERE id = ?")
      .run(JSON.stringify({ pid: relaunch.process.pid, startedAt: relaunch.process.startedAt, adopted: true }), latest.id);
    return true;
  }

  private publishLaunchProcess(sessionId: string, record: string): void {
    this.db.transaction(() => {
      this.db.prepare("UPDATE sessions SET resume_launch_process = ? WHERE id = ?").run(record, sessionId);
      if (this.hasLaunchFence()) {
        this.db.prepare(`UPDATE seat_hook_bridge SET launch_fence = 'required'
          WHERE node_id = (SELECT node_id FROM sessions WHERE id = ?) AND launch_fence IS NOT NULL`).run(sessionId);
      }
    })();
  }

  /** #3766: what a Claude launch of this row started (`ClaudeLaunchRecord`), recorded at the launch. Replaces any earlier
   *  record: it names its own process, so a record is never read for another one. A schema without the column records
   *  nothing. */
  recordClaudeLaunch(sessionId: string, record: ClaudeLaunchRecord): void {
    if (!this.hasClaudeLaunchColumn()) return;
    this.db.prepare("UPDATE sessions SET claude_launch = ? WHERE id = ?").run(JSON.stringify(record), sessionId);
  }

  /** The Claude launch recorded for this row, or null. */
  claudeLaunch(sessionId: string): ClaudeLaunchRecord | null {
    if (!this.hasClaudeLaunchColumn()) return null;
    const row = this.db.prepare("SELECT claude_launch FROM sessions WHERE id = ?").get(sessionId) as { claude_launch: string | null } | undefined;
    return parseClaudeLaunchRecord(row?.claude_launch);
  }

  /** The processes OpenRig's own launch recorded for a session row: a Claude launch (`claude_launch`), the process a resume
   *  launch was proved on (`resume_launch_process`), a Codex resume launch's proven process (codexResumeAnchor, or after its
   *  first `/clear` codexResumeRotation, which records only that same process) and the
   *  process a launch observed starting where none of those hold it (`launch_process`: a fresh Codex launch, a successor).
   *  Each holds a pid and its start time. */
  private recordedLaunchProcesses(row: Record<string, unknown>): Array<{ pid: number; startedAt: string }> {
    const found: Array<{ pid: number; startedAt: string }> = [];
    const claude = parseClaudeLaunchRecord(typeof row.claude_launch === "string" ? row.claude_launch : null);
    if (claude) found.push({ pid: claude.pid, startedAt: claude.startedAt });
    // A process a hook adopted (a Claude started in the pane without OpenRig, adoptRelaunchedClaude) isn't one OpenRig launched.
    const resumedRecord = typeof row.resume_launch_process === "string" ? row.resume_launch_process : null;
    const resumed = launchedProcess(resumedRecord);
    if (resumed && !adoptedProcessRecord(resumedRecord)) found.push({ pid: resumed.pid, startedAt: resumed.startedAt });
    const anchor = codexResumeAnchor(row as Parameters<typeof codexResumeAnchor>[0]);
    if (anchor) found.push(anchor);
    // After the conversation's first `/clear` the anchor becomes this rotation, recorded only for that same launched process.
    const rotated = codexResumeRotation(row as Parameters<typeof codexResumeRotation>[0]);
    if (rotated) found.push(rotated.process);
    const started = launchedProcess(typeof row.launch_process === "string" ? row.launch_process : null);
    if (started) found.push({ pid: started.pid, startedAt: started.startedAt });
    return found;
  }

  /** The launched row's resume metadata, onto a row that has no token of its own (restoreLaunchedOrigin's resume half, for a
   *  caller that reads the live conversation first): a token the row has, captured or written since, is kept. */
  carryLaunchedResume(sessionId: string, launchedId: string): void {
    const row = this.db.prepare("SELECT resume_token FROM sessions WHERE id = ?").get(sessionId) as { resume_token: string | null } | undefined;
    if (!row || row.resume_token != null) return;
    const columns = new Set((this.db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>).map((c) => c.name));
    const launched = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(launchedId) as Record<string, unknown> | undefined;
    if (!launched || launched.resume_token == null) return;
    const names = ["resume_type", "resume_token", "resume_provenance", "resume_last_verified", "resume_last_probe_status",
      "resume_launch_token", "resume_rotated_from", "resume_rotated_process", "resume_launch_process"].filter((name) => columns.has(name));
    // Conditional on the row still having no token, so a write that lands meanwhile is kept.
    this.db.prepare(`UPDATE sessions SET ${names.map((n) => `${n} = ?`).join(", ")} WHERE id = ? AND resume_token IS NULL`)
      .run(...names.map((n) => launched[n] ?? null), sessionId);
  }

  /** The agent process OpenRig's launch observed starting for this session (`launch_process`), where no other launch record
   *  holds it. Best-effort: a database without the column records nothing. */
  recordLaunchProcess(sessionId: string, process: { pid: number; startedAt: string }): void {
    try { this.db.prepare("UPDATE sessions SET launch_process = ? WHERE id = ?").run(JSON.stringify({ pid: process.pid, startedAt: process.startedAt }), sessionId); }
    catch { /* no column on this database: nothing to record */ }
  }

  /** The node's newest `launched` session row whose recorded launch process is this process (the same pid with the same
   *  start time: the same process), or null. What proves that a live process is the one OpenRig's launch started. */
  launchedRowOfProcess(nodeId: string, process: { pid: number; startedAt: string }): { id: string; createdAt: string; generation: string | null } | null {
    const rows = this.db.prepare("SELECT * FROM sessions WHERE node_id = ? AND origin = 'launched' ORDER BY created_at DESC, rowid DESC")
      .all(nodeId) as Array<Record<string, unknown>>;
    for (const row of rows) {
      if (this.recordedLaunchProcesses(row).some((p) => p.pid === process.pid && p.startedAt === process.startedAt)) {
        return { id: String(row.id), createdAt: String(row.created_at),
          generation: typeof row.occupant_generation === "string" && row.occupant_generation ? row.occupant_generation : null };
      }
    }
    return null;
  }

  /** Whether the launch that registered a launched row is still the seat's occupant by the tenure ledger: its launch tenure
   *  has only no-launch adoptions after it (isOccupantContinuedByAdoption). The tenure is the row's own recorded generation;
   *  a row written before that was recorded is tied by time only when exactly one launch tenure was minted in its
   *  registration's second or the next that no other row registered in that window accounts for (each other row's own
   *  recorded generation is its tenure; one with none recorded leaves it unknown). A tenure marked unknown (`occupant_tenure_unknown`: its mint failed) on that row or any row registered since means
   *  the ledger can't show what occupies the seat, so it isn't proof; so is a mark that can't be read on a schema not known
   *  to predate it (that throws). False when it can't be tied. Throws on ledger faults, as isOccupantContinuedByAdoption does. */
  launchContinuedByAdoption(nodeId: string, launched: { id: string; createdAt: string; generation: string | null }): boolean {
    const since = "(SELECT rowid FROM sessions WHERE id = ?)";
    let unknownSince: boolean;
    try {
      unknownSince = !!this.db.prepare(`SELECT 1 FROM sessions WHERE node_id = ? AND occupant_tenure_unknown = 1 AND rowid >= ${since} LIMIT 1`)
        .get(nodeId, launched.id);
    } catch (e) {
      // Only a schema known to predate the mark (209) has nothing marked; a mark that can't be read isn't proof.
      if (!this.sessionMarkColumnKnownAbsent()) throw e;
      unknownSince = false;
    }
    if (unknownSince) return false;
    if (launched.generation) return this.isOccupantContinuedByAdoption(nodeId, launched.generation);
    // A row from before generations were recorded is tied by time to the one launch tenure in its window that no other row
    // registered there accounts for: each other row's own recorded generation is its tenure, so it's not this row's to take.
    // Another row in the window whose tenure can't be told (none recorded) leaves the tie unknown.
    const others = this.db.prepare(`SELECT occupant_generation AS generation FROM sessions WHERE node_id = ? AND rowid > ${since}
      AND created_at <= datetime(?, '+1 second')`).all(nodeId, launched.id, launched.createdAt) as Array<{ generation: string | null }>;
    if (others.some((row) => !row.generation)) return false;
    const accounted = new Set(others.map((row) => row.generation));
    const rows = (this.db.prepare(`SELECT generation_uuid FROM occupant_tenures WHERE node_id = ? AND kind <> 'adopt'
      AND boot_at >= ? AND boot_at <= datetime(?, '+1 second')`).all(nodeId, launched.createdAt, launched.createdAt) as Array<{ generation_uuid: string }>)
      .filter((row) => !accounted.has(row.generation_uuid));
    return rows.length === 1 && this.isOccupantContinuedByAdoption(nodeId, rows[0]!.generation_uuid);
  }


  /** A session row registered for a process OpenRig launched, which a no-launch adoption registered as claimed: it takes back
   *  the launch's origin, its continuity (how that process started: the adoption's `adopted` stands for a process OpenRig
   *  didn't start, so it's replaced) and the launch's records (where cwd, launcher, harness, launch result and activity hooks
   *  came from), and, unless `resume: false`, the conversation's resume metadata where this row has none of its own, from the
   *  launched row. Its name, binding, tenure and every other field already set on it are kept. Call only on proof that both
   *  rows are the same process. */
  restoreLaunchedOrigin(sessionId: string, launchedId: string, opts: { resume?: boolean } = {}): void {
    const columns = new Set((this.db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>).map((c) => c.name));
    const launched = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(launchedId) as Record<string, unknown> | undefined;
    const current = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(sessionId) as Record<string, unknown> | undefined;
    if (!launched || !current || launched.origin !== "launched") throw new Error("the launched session to restore from isn't recorded as launched");
    const carry = (names: readonly string[]) => names.filter((name) => columns.has(name) && current[name] == null && launched[name] != null);
    const receipts = carry(["launched_cwd", "claude_launch", "launch_process", "launch_result_file", "agent_app", "agent_runner", "agent_activity_hooks"]);
    // The conversation's resume metadata moves as one: only onto a row with no token of its own, or with the same token.
    const resume = ["resume_type", "resume_token", "resume_provenance", "resume_last_verified", "resume_last_probe_status",
      "resume_launch_token", "resume_rotated_from", "resume_rotated_process", "resume_launch_process"];
    const sameConversation = current.resume_token == null || current.resume_token === launched.resume_token;
    const moved = [...receipts, ...(opts.resume !== false && sameConversation ? carry(resume) : [])];
    const sets = ["origin = 'launched'", ...(columns.has("continuity") ? ["continuity = ?"] : []), ...moved.map((name) => `${name} = ?`)];
    const values = [...(columns.has("continuity") ? [launched.continuity ?? null] : []), ...moved.map((name) => launched[name])];
    this.db.prepare(`UPDATE sessions SET ${sets.join(", ")} WHERE id = ?`).run(...values, sessionId);
  }

  /** The Claude launch recorded for this process (pid and start time), on any of the node's rows; null otherwise. A kept-
   *  pane relaunch reads it to carry the installation's launcher forward. */
  claudeLaunchOfProcess(nodeId: string, process: { pid: number; startedAt: string }): ClaudeLaunchRecord | null {
    if (!this.hasClaudeLaunchColumn()) return null;
    const rows = this.db.prepare("SELECT claude_launch FROM sessions WHERE node_id = ? AND claude_launch IS NOT NULL").all(nodeId) as Array<{ claude_launch: string }>;
    for (const row of rows) {
      const record = parseClaudeLaunchRecord(row.claude_launch);
      if (record && record.pid === process.pid && record.startedAt === process.startedAt) return record;
    }
    return null;
  }

  /** Adds the `rig` a running Claude's own PATH leads to (read from its environment by `rig doctor`: the CLI's real path,
   *  how it was found, and for a PATH lookup the `rig` found) to the launch record of the node's newest session, only when
   *  that record names this process (pid and start time) and names no rig command yet. Only those fields are written; the
   *  rest of the record is kept as stored. False when nothing was written, so a repeat writes nothing. */
  recordClaudeLaunchRigCli(nodeId: string, process: { pid: number; startedAt: string },
    rig: { rigCli: string; rigVia: LaunchRigVia; rigPath?: string }): boolean {
    if (!this.hasClaudeLaunchColumn() || !rig.rigCli) return false;
    const row = this.db.prepare("SELECT id, claude_launch FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1")
      .get(nodeId) as { id: string; claude_launch: string | null } | undefined;
    const record = parseClaudeLaunchRecord(row?.claude_launch);
    if (!row?.claude_launch || !record || record.rigCli || record.pid !== process.pid || record.startedAt !== process.startedAt) return false;
    let stored: Record<string, unknown>;
    try { stored = JSON.parse(row.claude_launch) as Record<string, unknown>; } catch { return false; }
    // Written only over the record just read, so a launch recorded meanwhile is never overwritten.
    return this.db.prepare("UPDATE sessions SET claude_launch = ? WHERE id = ? AND claude_launch = ?")
      .run(JSON.stringify({ ...stored, rigCli: rig.rigCli, rigVia: rig.rigVia, ...(rig.rigPath ? { rigPath: rig.rigPath } : {}) }), row.id, row.claude_launch).changes > 0;
  }

  /** The Claude launch record of the node's newest session row (by id), or null: the row `rig ps --nodes` reports the seat
   *  from (node-inventory.ts), whose record is the one its `seatRig` was read from. latestClaudeLaunch picks by the record's
   *  own time instead, which can be another row's when the clock was set back between them. */
  newestSessionClaudeLaunch(nodeId: string): ClaudeLaunchRecord | null {
    if (!this.hasClaudeLaunchColumn()) return null;
    const row = this.db.prepare("SELECT claude_launch FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1")
      .get(nodeId) as { claude_launch: string | null } | undefined;
    return parseClaudeLaunchRecord(row?.claude_launch);
  }

  /** #4488: the node's most recent Claude launch record, on any of its rows: the start path its next launch reuses. */
  latestClaudeLaunch(nodeId: string): ClaudeLaunchRecord | null {
    if (!this.hasClaudeLaunchColumn()) return null;
    const rows = this.db.prepare("SELECT claude_launch FROM sessions WHERE node_id = ? AND claude_launch IS NOT NULL").all(nodeId) as Array<{ claude_launch: string }>;
    let latest: ClaudeLaunchRecord | null = null;
    for (const row of rows) {
      const record = parseClaudeLaunchRecord(row.claude_launch);
      if (record && (!latest || (record.recordedAt || record.startedAt) > (latest.recordedAt || latest.startedAt))) latest = record;
    }
    return latest;
  }

  private claudeLaunchColumn: boolean | undefined;
  private hasClaudeLaunchColumn(): boolean {
    this.claudeLaunchColumn ??= (this.db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>)
      .some((column) => column.name === "claude_launch");
    return this.claudeLaunchColumn;
  }

  private launchFenceColumns: boolean | undefined;
  /** Whether this database has the fence's columns (migration 205); a test schema without them has no fence. */
  private hasLaunchFence(): boolean {
    this.launchFenceColumns ??= (this.db.prepare("PRAGMA table_info(seat_hook_bridge)").all() as Array<{ name: string }>)
      .some((column) => column.name === "launch_fence");
    return this.launchFenceColumns;
  }

  /** #3766: the seat's launch fence, when it applies: set, and set for the seat's current occupant generation (a new
   *  occupant retires it; the generation check already refuses the old one's waiters and hooks). While the current
   *  generation is unknown the fence is kept: only a known mismatch retires it. Null for an unfenced seat, whose paths
   *  are unchanged. */
  launchFence(nodeId: string): ClaudeLaunchFence | null {
    if (!this.hasLaunchFence()) return null;
    const row = this.db.prepare("SELECT launch_fence, launch_fence_generation FROM seat_hook_bridge WHERE node_id = ?")
      .get(nodeId) as { launch_fence: string | null; launch_fence_generation: string | null } | undefined;
    if (row?.launch_fence !== "pending" && row?.launch_fence !== "required") return null;
    // Only a KNOWN different generation retires the fence. An unknown one (null: a failed mint) keeps it, so a delayed
    // report from the earlier process of the same occupant still meets the process check.
    const current = this.currentOccupantTenure(nodeId)?.generationUuid ?? null;
    if (current !== null && current !== row.launch_fence_generation) return null;
    const latest = this.db.prepare("SELECT resume_launch_process FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1")
      .get(nodeId) as { resume_launch_process: string | null } | undefined;
    const process = launchedProcess(latest?.resume_launch_process);
    return { state: row.launch_fence, generation: row.launch_fence_generation, process: process ? { pid: process.pid, startedAt: process.startedAt } : null };
  }

  /** #3766: an in-place restart fences the seat before it stops the old process: pending for the current occupant, and
   *  the bridge's persisted arm cleared. A seat that never opted in to the bridge gets a row with no preference. Returns
   *  what it replaced, for `restoreLaunchFence`. */
  enterLaunchFence(nodeId: string, generation: string | null): ClaudeLaunchFenceSnapshot | null {
    if (!this.hasLaunchFence()) return null;
    return this.db.transaction(() => {
      const before = this.db.prepare("SELECT launch_fence, launch_fence_generation, armed_generation, armed_at FROM seat_hook_bridge WHERE node_id = ?")
        .get(nodeId) as { launch_fence: string | null; launch_fence_generation: string | null; armed_generation: string | null; armed_at: string | null } | undefined;
      this.db.prepare(`INSERT INTO seat_hook_bridge (node_id, launch_fence, launch_fence_generation) VALUES (?, 'pending', ?)
        ON CONFLICT(node_id) DO UPDATE SET launch_fence = 'pending', launch_fence_generation = excluded.launch_fence_generation,
          armed_generation = NULL, armed_at = NULL`).run(nodeId, generation);
      return { existed: !!before, launchFence: before?.launch_fence ?? null, generation: before?.launch_fence_generation ?? null,
        armedGeneration: before?.armed_generation ?? null, armedAt: before?.armed_at ?? null };
    })();
  }

  /** A restart that stopped nothing puts the fence and the persisted arm back as they were. */
  restoreLaunchFence(nodeId: string, snapshot: ClaudeLaunchFenceSnapshot | null): void {
    if (!snapshot || !this.hasLaunchFence()) return;
    this.db.transaction(() => {
      if (!snapshot.existed) {
        this.db.prepare("DELETE FROM seat_hook_bridge WHERE node_id = ? AND desired IS NULL").run(nodeId);
        this.db.prepare("UPDATE seat_hook_bridge SET launch_fence = NULL, launch_fence_generation = NULL WHERE node_id = ?").run(nodeId);
        return;
      }
      this.db.prepare(`UPDATE seat_hook_bridge SET launch_fence = ?, launch_fence_generation = ?, armed_generation = ?, armed_at = ?
        WHERE node_id = ?`).run(snapshot.launchFence, snapshot.generation, snapshot.armedGeneration, snapshot.armedAt, nodeId);
    })();
  }

  /** True when this row's hook-recorded resume rotation started from `token`. */
  claudeResumeRotatedFrom(sessionId: string, token: string): boolean {
    const row = this.db.prepare(
      `SELECT ${CLAUDE_RESUME_ROTATION_COLUMNS} FROM sessions WHERE id = ? AND resume_type = 'claude_id'`,
    ).get(sessionId) as Parameters<typeof claudeResumeRotation>[0];
    return claudeResumeRotation(row)?.token === token.trim();
  }

  /** Evidence available to readiness callers that did not launch this Claude process. */
  claudeReadinessOptions(sessionId: string): import("./runtime-adapter.js").ReadinessOptions | undefined {
    const row = this.db.prepare(`SELECT ${CLAUDE_RESUME_ROTATION_COLUMNS} FROM sessions WHERE id = ?`)
      .get(sessionId) as Parameters<typeof claudeResumeRotation>[0];
    const resumeToken = row?.resume_token?.trim();
    if (!resumeToken) return undefined;
    const resumeRotation = claudeResumeRotation(row);
    return { resumeToken, ...(resumeRotation ? { resumeRotation } : {}) };
  }

  /** A forked occupant (nodes.continuity_outcome = 'forked') whose own id is still pending must never
   *  record an id another session row already holds: in a fork's process that is its parent's
   *  (or a predecessor's) conversation, not its own. */
  isForkClaimingHeldToken(sessionId: string, type: string, token: string): boolean {
    return Boolean(this.db.prepare(
      "SELECT 1 FROM sessions s JOIN nodes n ON n.id = s.node_id WHERE s.id = ? AND n.continuity_outcome = 'forked' " +
        "AND EXISTS (SELECT 1 FROM sessions o WHERE o.id != s.id AND o.resume_type = ? AND o.resume_token = ?)",
    ).get(sessionId, type, token));
  }

  /** Test durable identity without returning the stored credential or changing
   *  its provenance. An equal protected token needs no lower-ranked write. */
  resumeTokenMatches(sessionId: string, type: string, token: string): boolean {
    if (!type.trim() || !token.trim()) return false;
    return Boolean(this.db.prepare(
      "SELECT 1 FROM sessions WHERE id = ? AND resume_type = ? AND resume_token = ?",
    ).get(sessionId, type, token));
  }

  /** Preserve a resume target that was attempted but not verified.
   *
   * Attention outcomes include live chooser prompts, runner exits, and
   * readiness timeouts, so reaching one cannot certify the token as resumable.
   * Only fill an empty session row: a concurrent hook/operator write is
   * stronger evidence and must win. */
  recordResumeAttempt(sessionId: string, type: string, token: string): boolean {
    const normalizedType = type.trim();
    const normalizedToken = token.trim();
    if (!normalizedType || !normalizedToken) return false;
    const result = this.db
      .prepare(
        "UPDATE sessions SET resume_type = ?, resume_token = ?, resume_provenance = NULL, " +
          "resume_last_verified = NULL, resume_last_probe_status = NULL, resume_rotated_from = NULL, resume_rotated_process = NULL " +
          "WHERE id = ? AND (resume_token IS NULL OR trim(resume_token) = '') " +
          "AND resume_provenance IS NULL AND resume_last_verified IS NULL AND resume_last_probe_status IS NULL",
      )
      .run(normalizedType, normalizedToken, sessionId);
    return result.changes > 0;
  }

  /** OPR.0.4.3.20 FR-6 — record a live resume-probe outcome WITHOUT clearing the
   *  token. On `resumable` it stamps the freshness marker (equal-value-refresh);
   *  on `not_resumable` / `inconclusive` it marks the PRESENT token stale so the
   *  restore plan surfaces it as `stale/unverified — re-verify` (never a silent
   *  null). This replaces the old clear-on-not-resumable behavior (§2.1b) — the
   *  token stays put; FR-7's blank/fresh rollback catches an actually-unresumable
   *  token at restore time. */
  markResumeProbeResult(sessionId: string, status: "resumable" | "not_resumable" | "inconclusive"): void {
    if (status === "resumable") {
      this.db
        .prepare("UPDATE sessions SET resume_last_verified = datetime('now'), resume_last_probe_status = 'resumable' WHERE id = ?")
        .run(sessionId);
      return;
    }
    this.db
      .prepare("UPDATE sessions SET resume_last_probe_status = ? WHERE id = ?")
      .run(status, sessionId);
  }

  /** OPR.0.4.0.22 — resolve a canonical session name to the context needed to
   *  set its resume token: the latest session row + its node's runtime + the
   *  current resume provenance. Match inventory's ID ordering: the monotonic
   *  factory preserves registration order through clock rollback in this daemon.
   *  Returns null when no session matches. */
  findResumeContextByName(sessionName: string): {
    sessionId: string;
    nodeId: string;
    rigId: string;
    runtime: string | null;
    currentProvenance: string | null;
  } | null {
    sessionName = savedSessionName(this.db, sessionName);
    const row = this.db.prepare(
      `SELECT s.id as session_id, s.node_id, n.rig_id, n.runtime, s.resume_provenance
       FROM sessions s
       JOIN nodes n ON n.id = s.node_id
       WHERE s.session_name = ?
       ORDER BY s.id DESC LIMIT 1`
    ).get(sessionName) as {
      session_id: string;
      node_id: string;
      rig_id: string;
      runtime: string | null;
      resume_provenance: string | null;
    } | undefined;
    if (!row) return null;
    return {
      sessionId: row.session_id,
      nodeId: row.node_id,
      rigId: row.rig_id,
      runtime: row.runtime,
      currentProvenance: row.resume_provenance ?? null,
    };
  }

  clearResumeToken(sessionId: string): void {
    // OPR.0.4.3.20 FR-6 — also null the verification-freshness columns so a
    // cleared slot carries no orphan freshness. NOTE: after §2.1b the refresher
    // validate path marks-stale instead of clearing, so this has no in-tree
    // caller on the live path; kept for explicit-clear callers/tests.
    this.db
      .prepare("UPDATE sessions SET resume_type = NULL, resume_token = NULL, resume_provenance = NULL, resume_last_verified = NULL, resume_last_probe_status = NULL, resume_rotated_from = NULL, resume_rotated_process = NULL WHERE id = ?")
      .run(sessionId);
  }

  markDetached(sessionId: string): void {
    this.updateStatus(sessionId, "detached");
  }

  markSuperseded(sessionId: string): void {
    this.updateStatus(sessionId, "superseded");
  }

  clearBinding(nodeId: string): void {
    this.db.prepare("DELETE FROM bindings WHERE node_id = ?").run(nodeId);
  }

  getSessionsForRig(rigId: string): Session[] {
    const rows = this.db
      .prepare(
        `SELECT s.* FROM sessions s
         JOIN nodes n ON s.node_id = n.id
         WHERE n.rig_id = ?
         ORDER BY s.created_at, s.rowid`
      )
      .all(rigId) as SessionRow[];

    return rows.map((r) => this.rowToSession(r));
  }

  /** The sessions of these seats of the rig, in getSessionsForRig's order: exactly its rows for these seats, read
   *  through the per-seat index instead of every session the rig ever had. */
  getSessionsForNodes(rigId: string, nodeIds: readonly string[]): Session[] {
    const rows = this.db
      .prepare(
        `SELECT s.* FROM sessions s
         JOIN nodes n ON s.node_id = n.id
         WHERE n.rig_id = ? AND s.node_id IN (SELECT value FROM json_each(?))
         ORDER BY s.created_at, s.rowid`
      )
      .all(rigId, JSON.stringify(nodeIds)) as SessionRow[];

    return rows.map((r) => this.rowToSession(r));
  }

  /** OPR.0.4.3.20 FR-4 — the latest session PER NODE, filtered to live statuses
   *  (running / idle / unknown), with the fields the resume-metadata refresher
   *  needs. Lifted from rig-teardown so both the teardown pre-down path and the
   *  FR-4 periodic/manual snapshot refresh call ONE query (no duplication). */
  getLatestLiveSessions(rigId: string, includeStandby = false): LatestLiveSession[] {
    const rows = this.db.prepare(`
      SELECT n.id as node_id, s.id as session_id, s.session_name, s.status, n.runtime, n.cwd, s.resume_type, s.resume_token,
        s.origin, ${sessionCommunityHarnessSelect(this.db)} as community_harness
      FROM nodes n
      JOIN sessions s ON s.node_id = n.id
      WHERE n.rig_id = ?
        AND s.id = (SELECT s2.id FROM sessions s2 WHERE s2.node_id = n.id ORDER BY s2.created_at DESC, s2.id DESC LIMIT 1)
        AND (s.status IN ('running', 'idle', 'unknown') ${includeStandby ? `OR (s.status = 'exited' AND s.intentionally_stopped = 1
          AND EXISTS (SELECT 1 FROM bindings b WHERE b.node_id = s.node_id AND b.tmux_session = s.session_name)
          AND EXISTS (SELECT 1 FROM events e WHERE e.seq = (SELECT MAX(seq) FROM events WHERE node_id = s.node_id AND type = 'session.stopped')
            AND json_extract(e.payload, '$.sessionId') = s.id AND json_extract(e.payload, '$.standbyPane') IS NOT NULL))` : ""})
    `).all(rigId) as Array<{ node_id: string; session_id: string; session_name: string; status: string; runtime: string | null; cwd: string | null; resume_type: string | null; resume_token: string | null; origin: string | null; community_harness: string | null }>;

    return rows.map((r) => ({
      nodeId: r.node_id,
      sessionId: r.session_id,
      sessionName: r.session_name,
      status: r.status,
      runtime: r.runtime,
      resumeType: r.resume_type,
      resumeToken: r.resume_token,
      cwd: r.cwd,
      communityHarness: r.community_harness,
      origin: r.origin,
    }));
  }

  /** The node's newest session row of any origin, by created_at then id. With no binding row, a newest row OpenRig launched
   *  names the address the seat last ran under (`rig seat stop`, `rig seat clean` and `rig down` delete the binding row and
   *  keep the session rows): restore launches it there, and the startup review looks for it there. A newest row OpenRig
   *  didn't launch (an adopted seat's) names nothing to keep. */
  newestSession(nodeId: string): { sessionName: string; status: string; intentionallyStopped: boolean; origin: string } | null {
    const row = this.db.prepare(
      "SELECT session_name, status, intentionally_stopped, origin FROM sessions WHERE node_id = ? ORDER BY created_at DESC, id DESC LIMIT 1",
    ).get(nodeId) as { session_name: string; status: string; intentionally_stopped: number; origin: string } | undefined;
    return row ? { sessionName: row.session_name, status: row.status, intentionallyStopped: row.intentionally_stopped === 1, origin: row.origin } : null;
  }

  getBindingForNode(nodeId: string): Binding | null {
    const row = this.db
      .prepare("SELECT * FROM bindings WHERE node_id = ?")
      .get(nodeId) as BindingRow | undefined;

    return row ? this.rowToBinding(row) : null;
  }

  updateBinding(nodeId: string, fields: BindingFields): Binding {
    // Atomic upsert: entire read-modify-write is inside a transaction
    const upsert = this.db.transaction(() => {
      const existing = this.db
        .prepare("SELECT * FROM bindings WHERE node_id = ?")
        .get(nodeId) as BindingRow | undefined;

      if (existing) {
        // Partial update: only overwrite fields that are provided
        this.db
          .prepare(
            `UPDATE bindings SET
              attachment_type = ?,
              tmux_session = ?,
              tmux_window = ?,
              tmux_pane = ?,
              external_session_name = ?,
              cmux_workspace = ?,
              cmux_surface = ?,
              updated_at = datetime('now')
            WHERE node_id = ?`
          )
          .run(
            // A write that names a tmux session and no type binds a tmux pane (rig bind, a launch, a pane repair): it's a
            // tmux binding, even over a node attached from an outside program, so its readers never call it attached.
            fields.attachmentType ?? (fields.tmuxSession ? "tmux" : existing.attachment_type) ?? "tmux",
            fields.tmuxSession ?? existing.tmux_session,
            fields.tmuxWindow ?? existing.tmux_window,
            fields.tmuxPane ?? existing.tmux_pane,
            fields.externalSessionName ?? existing.external_session_name,
            fields.cmuxWorkspace ?? existing.cmux_workspace,
            fields.cmuxSurface ?? existing.cmux_surface,
            nodeId
          );
      } else {
        const id = ulid();
        this.db
          .prepare(
            `INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_window, tmux_pane, external_session_name, cmux_workspace, cmux_surface)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            id,
            nodeId,
            fields.attachmentType ?? "tmux",
            fields.tmuxSession ?? null,
            fields.tmuxWindow ?? null,
            fields.tmuxPane ?? null,
            fields.externalSessionName ?? null,
            fields.cmuxWorkspace ?? null,
            fields.cmuxSurface ?? null
          );
      }
    });

    // A read-then-write: at the top level it reserves the writer first, so a write another connection commits between the read
    // and the write can't fail it on a stale snapshot. Inside a caller's transaction it's a savepoint, and the caller's mode holds.
    upsert.immediate();

    return this.rowToBinding(
      this.db.prepare("SELECT * FROM bindings WHERE node_id = ?").get(nodeId) as BindingRow
    );
  }

  // -- Row-to-domain mappers --

  private rowToSession(row: SessionRow): Session {
    return {
      id: row.id,
      nodeId: row.node_id,
      sessionName: row.session_name,
      status: row.status,
      resumeType: row.resume_type ?? null,
      resumeToken: row.resume_token ?? null,
      // OPR.0.4.3.20 FR-6 — carry provenance + verification freshness so a
      // snapshot's serialized sessions (and getSessionsForRig) surface token
      // state in the restore plan. Nullable/degrading for pre-45 rows.
      resumeProvenance: row.resume_provenance ?? null,
      resumeLastVerified: row.resume_last_verified ?? null,
      resumeLastProbeStatus: row.resume_last_probe_status ?? null,
      restorePolicy: row.restore_policy ?? "resume_if_possible",
      lastSeenAt: row.last_seen_at,
      createdAt: row.created_at,
      origin: (row.origin === "claimed" ? "claimed" : "launched"),
      startupStatus: (row.startup_status as Session["startupStatus"]) ?? "pending",
      startupCompletedAt: row.startup_completed_at ?? null,
      // Present only on a session launched for a community harness, so other sessions read as before.
      ...(row.agent_app ? { communityHarness: row.agent_app } : {}),
    };
  }

  private rowToBinding(row: BindingRow): Binding {
    return {
      id: row.id,
      nodeId: row.node_id,
      attachmentType: (row.attachment_type as Binding["attachmentType"]) ?? "tmux",
      tmuxSession: row.tmux_session,
      tmuxWindow: row.tmux_window,
      tmuxPane: row.tmux_pane,
      externalSessionName: row.external_session_name ?? null,
      cmuxWorkspace: row.cmux_workspace,
      cmuxSurface: row.cmux_surface,
      updatedAt: row.updated_at,
    };
  }
}

// -- Raw DB row types (snake_case) --

interface SessionRow {
  id: string;
  node_id: string;
  session_name: string;
  status: string;
  resume_type: string | null;
  resume_token: string | null;
  restore_policy: string | null;
  last_seen_at: string | null;
  created_at: string;
  origin: string;
  startup_status: string | null;
  startup_completed_at: string | null;
  agent_app?: string | null;
  // OPR.0.4.3.20 FR-3/FR-6 — resume ledger provenance + verification freshness.
  resume_provenance?: string | null;
  resume_last_verified?: string | null;
  resume_last_probe_status?: string | null;
}

interface BindingRow {
  id: string;
  node_id: string;
  attachment_type: string | null;
  tmux_session: string | null;
  tmux_window: string | null;
  tmux_pane: string | null;
  external_session_name: string | null;
  cmux_workspace: string | null;
  cmux_surface: string | null;
  updated_at: string;
}

const sessionsHaveCommunityHarness = new WeakMap<Database.Database, boolean>();
const sessionsHaveStopAttempt = new WeakMap<Database.Database, boolean>();

/** #2940: the assignment that clears a confirmed stop's attempt, on a database that has the column (none before it). */
function stopAttemptCleared(db: Database.Database): string {
  let has = sessionsHaveStopAttempt.get(db);
  if (has === undefined) {
    has = (db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name?: string }>).some(row => row.name === "stop_attempt");
    sessionsHaveStopAttempt.set(db, has);
  }
  return has ? ", stop_attempt = NULL" : "";
}

/** The SQL that reads a session's recorded community harness: the retained storage column, or NULL on a schema without that column
 *  (as other optional columns are read), so a partial schema reads every seat as before. The schema check is made
 *  once per database: the column only appears through a migration, which runs before these reads. */
export function sessionCommunityHarnessSelect(db: Database.Database, alias = "s"): string {
  let has = sessionsHaveCommunityHarness.get(db);
  if (has === undefined) {
    has = (db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name?: string }>).some(row => row.name === "agent_app");
    sessionsHaveCommunityHarness.set(db, has);
  }
  return has ? `${alias}.agent_app` : "NULL";
}

/** The community harness a seat was last launched for: the selection on the newest of its session rows that records one.
 *  A newer row without one, such as the provisional session of a restore launch that couldn't tell the harness (#4047),
 *  doesn't hide it. Null when no row records one, or on a schema without the column. Callers still require it to name the
 *  seat's current runtime (`communityHarnessOf`), so a seat never launched for an installed preset gets no adapter. */
export function seatRecordedCommunityHarness(db: Database.Database, nodeId: string): string | null {
  const app = sessionCommunityHarnessSelect(db);
  if (app === "NULL") return null;
  const row = db.prepare(`SELECT ${app} AS app FROM sessions s WHERE s.node_id = ? AND ${app} IS NOT NULL
    ORDER BY s.created_at DESC, s.id DESC LIMIT 1`).get(nodeId) as { app: string } | undefined;
  return row?.app ?? null;
}

const sessionsHaveCommunityRunner = new WeakMap<Database.Database, boolean>();

/** The SQL that reads whether a session's community app was launched as a runner: 1, 0, or NULL. NULL also on a schema
 *  without the column, so a legacy database reads every seat as before (never a runner opt-in). */
/** `sessions.agent_runner`: 1, a preset's own runner (`runner: true`); 2, OpenRig's hosted Pi-protocol runner for a
 *  `protocol: pi-rpc` preset. Both are runners; only the second speaks Pi's RPC protocol. */
export const AGENT_RUNNER_PRESET = 1;
export const AGENT_RUNNER_HOSTED_PI_RPC = 2;
/** The session was launched for a runner of either kind. */
export function recordedRunner(value: number | null | undefined): boolean {
  return value === AGENT_RUNNER_PRESET || value === AGENT_RUNNER_HOSTED_PI_RPC;
}

export function sessionCommunityRunnerSelect(db: Database.Database, alias = "s"): string {
  let has = sessionsHaveCommunityRunner.get(db);
  if (has === undefined) {
    has = (db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name?: string }>).some(row => row.name === "agent_runner");
    sessionsHaveCommunityRunner.set(db, has);
  }
  return has ? `${alias}.agent_runner` : "NULL";
}

const sessionsHaveLaunchResultFile = new WeakMap<Database.Database, boolean>();

/** The SQL that reads a session's kept launch result file (#4551), or NULL on a schema without the column. */
export function sessionLaunchResultFileSelect(db: Database.Database, alias = "s"): string {
  let has = sessionsHaveLaunchResultFile.get(db);
  if (has === undefined) {
    has = (db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name?: string }>).some(row => row.name === "launch_result_file");
    sessionsHaveLaunchResultFile.set(db, has);
  }
  return has ? `${alias}.launch_result_file` : "NULL";
}

const sessionsHaveActivityHooks = new WeakMap<Database.Database, boolean>();

/** The SQL that reads the hooks a session's community preset declared at its launch (`activity_hooks`, a JSON list),
 *  or NULL on a schema without the column. The reconcile pass and the hook route both read it through this, never the
 *  preset file, so a seat keeps what its launch declared. */
export function sessionActivityHooksSelect(db: Database.Database, alias = "s"): string {
  let has = sessionsHaveActivityHooks.get(db);
  if (has === undefined) {
    has = (db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name?: string }>).some(row => row.name === "agent_activity_hooks");
    sessionsHaveActivityHooks.set(db, has);
  }
  return has ? `${alias}.agent_activity_hooks` : "NULL";
}

/** A recorded `activity_hooks` declaration's event names, or null when none was recorded or it can't be read. */
export function recordedActivityHooks(value: string | null | undefined): string[] | null {
  if (!value) return null;
  try {
    const hooks: unknown = JSON.parse(value);
    return Array.isArray(hooks) && hooks.length > 0 && hooks.every(hook => typeof hook === "string") ? hooks : null;
  } catch {
    return null;
  }
}
