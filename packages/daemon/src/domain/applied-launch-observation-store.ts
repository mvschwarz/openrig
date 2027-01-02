import type { StatusLineDecision } from "./types.js";
import type Database from "better-sqlite3";
import type {
  AppliedLaunchAxis,
  AppliedLaunchObservation,
  AppliedLaunchState,
  CodexObservedApprovalPolicy,
} from "./permission-drift.js";
import type { AppliedClaudeAutoMode } from "./claude-auto-mode.js";
import type { AppliedClaudeDeniedMcpServers, ClaudeDeniedMcpNotApplied } from "./claude-denied-mcp-servers.js";

/** "null" records a launch that sent no block; anything unreadable reads as unknown. */
function parseAppliedAutoMode(json: string): AppliedClaudeAutoMode | undefined {
  try { return JSON.parse(json) as AppliedClaudeAutoMode; } catch { return undefined; }
}

function parseAppliedDeniedMcpServers(json: string): AppliedClaudeDeniedMcpServers | undefined {
  try { return JSON.parse(json) as AppliedClaudeDeniedMcpServers; } catch { return undefined; }
}

function parseDeniedMcpNotApplied(json: string | null | undefined): ClaudeDeniedMcpNotApplied | undefined {
  try {
    const value = JSON.parse(json ?? "null");
    return typeof value?.bytes === "number" && typeof value.digest === "string" ? { bytes: value.bytes, digest: value.digest } : undefined;
  } catch { return undefined; }
}

function parseAppliedDeny(json: string): import("./claude-permission-rules.js").AppliedClaudeDenyInsteadOfPrompting | undefined {
  try { const value = JSON.parse(json); return value === null || typeof value === "boolean" || value?.unknown === "settings_file" ? value : undefined; } catch { return undefined; }
}

function parseStatusLineDecision(json: string | null | undefined): StatusLineDecision | undefined {
  try {
    const value = JSON.parse(json ?? "null");
    if (value?.decision === "collector_added" && value.collectorAdded === true) return { decision: "collector_added", collectorAdded: true };
    if (value?.decision === "unknown" && value.collectorAdded === false
      && ["settings_unreadable", "private_staging_failed", "collector_unavailable", "settings_disabled"].includes(value.reason)) {
      return { decision: "unknown", reason: value.reason, collectorAdded: false };
    }
    if (value?.decision !== "kept_custom" || value.collectorAdded !== false) return undefined;
    if (value.layer !== undefined && !["user", "project", "local", "--settings"].includes(value.layer)) return undefined;
    return { decision: "kept_custom", ...(value.layer ? { layer: value.layer } : {}), collectorAdded: false };
  } catch { return undefined; }
}

export interface StoredAppliedLaunchObservation extends AppliedLaunchObservation {
  generationUuid: string;
  observedAt: string;
}

interface ObservationRow {
  generation_uuid: string;
  runtime: string;
  axis: string;
  observation_state: string;
  value: string | null;
  reason: string | null;
  approval_policy: CodexObservedApprovalPolicy | null;
  daemon_opt_out?: number | null;
  network_override?: number | null;
  codex_version?: string | null;
  claude_auto_mode_json?: string | null;
  claude_denied_mcp_servers_json?: string | null;
  claude_denied_mcp_not_applied_json?: string | null;
  claude_deny_instead_of_prompting_json?: string | null;
  observed_at: string;
  status_line_decision_json?: string | null;
  claude_notes_folder?: string | null;
}

function rowToStoredObservation(row: ObservationRow): StoredAppliedLaunchObservation {
  const statusLineDecision = parseStatusLineDecision(row.status_line_decision_json);
  const deniedNotApplied = parseDeniedMcpNotApplied(row.claude_denied_mcp_not_applied_json);
  return {
    ...(deniedNotApplied ? { claudeDeniedMcpNotApplied: deniedNotApplied } : {}),
    ...(statusLineDecision ? { statusLineDecision } : {}),
    ...(row.claude_notes_folder ? { claudeNotesFolder: row.claude_notes_folder } : {}),
    generationUuid: row.generation_uuid,
    runtime: row.runtime,
    axis: row.axis as AppliedLaunchAxis,
    state: row.observation_state as AppliedLaunchState,
    value: row.value,
    ...(row.reason ? { reason: row.reason } : {}),
    ...(row.approval_policy ? { approvalPolicy: row.approval_policy } : {}),
    ...(row.daemon_opt_out === 0 || row.daemon_opt_out === 1 ? { daemonOptOut: row.daemon_opt_out === 1 } : {}),
    ...(row.network_override === 0 || row.network_override === 1 ? { networkOverride: row.network_override === 1 } : {}),
    ...(row.codex_version ? { codexVersion: row.codex_version } : {}),
    ...(row.claude_auto_mode_json != null ? { claudeAutoMode: parseAppliedAutoMode(row.claude_auto_mode_json) } : {}),
    ...(row.claude_denied_mcp_servers_json != null ? { claudeDeniedMcpServers: parseAppliedDeniedMcpServers(row.claude_denied_mcp_servers_json) } : {}),
    ...(row.claude_deny_instead_of_prompting_json != null ? { claudeDenyInsteadOfPrompting: parseAppliedDeny(row.claude_deny_instead_of_prompting_json) } : {}),
    observedAt: row.observed_at,
  };
}

/**
 * Best-effort, generation-scoped persistence for the exact argument value
 * returned by a successful managed launch. Missing migrations and DB failures
 * degrade to UNKNOWN; they never turn a successful provider launch into a
 * failed launch.
 */
export class AppliedLaunchObservationStore {
  constructor(private readonly db: Database.Database) {}

  /** A dispatched in-place restart changes only these settings facts, never a successor's observation. */
  updateCurrentClaudeSettings(nodeId: string, generationUuid: string, settings: {
    statusLineDecision?: StatusLineDecision | null; claudeNotesFolder?: string | null;
  }): boolean {
    try {
      const notes = this.hasNotesFolderColumn() && settings.claudeNotesFolder !== undefined;
      const statusLine = settings.statusLineDecision !== undefined;
      if (!notes && !statusLine) return false;
      return this.db.prepare(`
        UPDATE applied_launch_observations SET ${[
          ...(statusLine ? ["status_line_decision_json = ?"] : []), ...(notes ? ["claude_notes_folder = ?"] : []),
        ].join(", ")}
         WHERE generation_uuid = ?
           AND generation_uuid = (
             SELECT generation_uuid FROM occupant_tenures WHERE node_id = ? ORDER BY generation_ordinal DESC LIMIT 1
           )
           AND NOT EXISTS (
             SELECT 1 FROM applied_launch_observation_invalidations WHERE generation_uuid = ?
           )
      `).run(...(statusLine ? [settings.statusLineDecision ? JSON.stringify(settings.statusLineDecision) : null] : []),
        ...(notes ? [settings.claudeNotesFolder ?? null] : []), generationUuid, nodeId, generationUuid).changes > 0;
    } catch {
      return false;
    }
  }

  /** A dispatched restart can recover a missing current observation, but never a successor or an invalidated one. */
  updateCurrentPermissionObservation(nodeId: string, generationUuid: string, observation: AppliedLaunchObservation): boolean {
    try {
      return this.db.transaction(() => {
        const current = this.db.prepare(`
          SELECT generation_uuid FROM occupant_tenures WHERE node_id = ? ORDER BY generation_ordinal DESC LIMIT 1
        `).get(nodeId) as { generation_uuid: string } | undefined;
        if (current?.generation_uuid !== generationUuid) return false;
        const prior = this.readCurrent(nodeId);
        return this.recordGeneration(generationUuid, { ...prior, ...observation });
      })();
    } catch { return false; }
  }

  recordGeneration(generationUuid: string, observation: AppliedLaunchObservation): boolean {
    try {
      const autoModeColumn = this.hasAutoModeColumn();
      const deniedMcpServersColumn = this.hasDeniedMcpServersColumn();
      const block = observation.claudeAutoMode;
      const denied = observation.claudeDeniedMcpServers;
      if ((!autoModeColumn || block === undefined) && (!deniedMcpServersColumn || denied === undefined)) {
        return this.upsert(generationUuid, observation, autoModeColumn, deniedMcpServersColumn);
      }
      try {
        return this.db.transaction(() => {
          if (!this.upsert(generationUuid, observation, autoModeColumn, deniedMcpServersColumn)) return false;
          if (autoModeColumn && block !== undefined) this.db.prepare("UPDATE applied_launch_observations SET claude_auto_mode_json = ? WHERE generation_uuid = ?")
            .run(JSON.stringify(block), generationUuid);
          if (deniedMcpServersColumn && denied !== undefined) this.db.prepare("UPDATE applied_launch_observations SET claude_denied_mcp_servers_json = ? WHERE generation_uuid = ?")
            .run(JSON.stringify(denied), generationUuid);
          const notApplied = observation.claudeDeniedMcpNotApplied;
          if (deniedMcpServersColumn && notApplied) this.db.prepare("UPDATE applied_launch_observations SET claude_denied_mcp_not_applied_json = ? WHERE generation_uuid = ?")
            .run(JSON.stringify(notApplied), generationUuid);
          return true;
        })();
      } catch {
        // A failed settings write records both fields as unknown; no older value survives.
        return this.upsert(generationUuid, observation, autoModeColumn, deniedMcpServersColumn);
      }
    } catch {
      return false;
    }
  }

  /** Writes the permission observation. Where the column exists it resets the auto mode block to unknown (NULL). */
  private upsert(generationUuid: string, observation: AppliedLaunchObservation, autoModeColumn: boolean, deniedMcpServersColumn: boolean): boolean {
    const statusLineColumn = this.hasStatusLineDecisionColumn();
    const resumeFactColumns = this.hasCodexResumeFactColumns();
    const denyColumn = (this.db.prepare("PRAGMA table_info(applied_launch_observations)").all() as { name: string }[]).some(c => c.name === "claude_deny_instead_of_prompting_json");
    const notesColumn = this.hasNotesFolderColumn();
    return this.db.prepare(`
      INSERT INTO applied_launch_observations (
        generation_uuid, runtime, axis, observation_state, value, reason, approval_policy, daemon_opt_out, observed_at${denyColumn ? ", claude_deny_instead_of_prompting_json" : ""}${statusLineColumn ? ", status_line_decision_json" : ""}${resumeFactColumns ? ", network_override, codex_version" : ""}${notesColumn ? ", claude_notes_folder" : ""}
      )
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, datetime('now')${denyColumn ? ", ?" : ""}${statusLineColumn ? ", ?" : ""}${resumeFactColumns ? ", ?, ?" : ""}${notesColumn ? ", ?" : ""}
       WHERE NOT EXISTS (
         SELECT 1
           FROM applied_launch_observation_invalidations
          WHERE generation_uuid = ?
       )
      ON CONFLICT(generation_uuid) DO UPDATE SET
        runtime = excluded.runtime,
        axis = excluded.axis,
        observation_state = excluded.observation_state,
        value = excluded.value,
        reason = excluded.reason,
        approval_policy = excluded.approval_policy,
        daemon_opt_out = excluded.daemon_opt_out,${denyColumn ? "\n        claude_deny_instead_of_prompting_json = excluded.claude_deny_instead_of_prompting_json," : ""}${autoModeColumn ? "\n        claude_auto_mode_json = NULL," : ""}${deniedMcpServersColumn ? "\n        claude_denied_mcp_servers_json = NULL,\n        claude_denied_mcp_not_applied_json = NULL," : ""}
        ${statusLineColumn ? "status_line_decision_json = excluded.status_line_decision_json," : ""}
        ${notesColumn ? "claude_notes_folder = excluded.claude_notes_folder," : ""}
        ${resumeFactColumns ? "network_override = excluded.network_override, codex_version = excluded.codex_version," : ""}
        observed_at = excluded.observed_at
    `).run(
      generationUuid,
      observation.runtime,
      observation.axis,
      observation.state,
      observation.value,
      observation.reason ?? null,
      observation.approvalPolicy ?? null,
      observation.daemonOptOut === undefined ? null : observation.daemonOptOut ? 1 : 0,
      ...(denyColumn ? [observation.claudeDenyInsteadOfPrompting === undefined ? null : JSON.stringify(observation.claudeDenyInsteadOfPrompting)] : []),
      ...(statusLineColumn ? [observation.statusLineDecision ? JSON.stringify(observation.statusLineDecision) : null] : []),
      ...(resumeFactColumns
        ? [observation.networkOverride === undefined ? null : observation.networkOverride ? 1 : 0, observation.codexVersion ?? null]
        : []),
      ...(notesColumn ? [observation.claudeNotesFolder ?? null] : []),
      generationUuid,
    ).changes > 0;
  }

  private codexResumeFactColumns: boolean | undefined;
  private notesFolderColumn: boolean | undefined;
  private hasNotesFolderColumn(): boolean {
    this.notesFolderColumn ??= (this.db.prepare("PRAGMA table_info(applied_launch_observations)").all() as { name: string }[])
      .some(column => column.name === "claude_notes_folder");
    return this.notesFolderColumn;
  }
  /** Databases without migration 237 have neither column; they still record the other launch facts. */
  private hasCodexResumeFactColumns(): boolean {
    this.codexResumeFactColumns ??= (this.db.prepare("PRAGMA table_info(applied_launch_observations)").all() as { name: string }[])
      .some(column => column.name === "codex_version");
    return this.codexResumeFactColumns;
  }

  private statusLineDecisionColumn: boolean | undefined;
  private hasStatusLineDecisionColumn(): boolean {
    this.statusLineDecisionColumn ??= (this.db.prepare("PRAGMA table_info(applied_launch_observations)").all() as { name: string }[])
      .some(column => column.name === "status_line_decision_json");
    return this.statusLineDecisionColumn;
  }

  private autoModeColumn: boolean | undefined;
  private deniedMcpServersColumn: boolean | undefined;

  private hasDeniedMcpServersColumn(): boolean {
    this.deniedMcpServersColumn ??= (this.db.prepare("PRAGMA table_info(applied_launch_observations)").all() as { name: string }[])
      .some(column => column.name === "claude_denied_mcp_servers_json");
    return this.deniedMcpServersColumn;
  }

  /** Databases without migration 171 have no auto mode column; they still record the permission observation. */
  private hasAutoModeColumn(): boolean {
    this.autoModeColumn ??= (this.db.prepare("PRAGMA table_info(applied_launch_observations)").all() as { name: string }[])
      .some(column => column.name === "claude_auto_mode_json");
    return this.autoModeColumn;
  }

  invalidateGeneration(generationUuid: string): boolean {
    try {
      return this.db.transaction(() => {
        const exists = this.db.prepare(
          "SELECT 1 FROM occupant_tenures WHERE generation_uuid = ?",
        ).get(generationUuid);
        if (!exists) return false;
        this.db.prepare(`
          INSERT OR IGNORE INTO applied_launch_observation_invalidations (generation_uuid)
          VALUES (?)
        `).run(generationUuid);
        this.db.prepare("DELETE FROM applied_launch_observations WHERE generation_uuid = ?").run(generationUuid);
        return true;
      })();
    } catch {
      return false;
    }
  }

  readCurrent(nodeId: string): StoredAppliedLaunchObservation | null {
    try {
      const row = this.db.prepare(`
        SELECT o.*
          FROM (
            SELECT generation_uuid
              FROM occupant_tenures
             WHERE node_id = ?
             ORDER BY generation_ordinal DESC
             LIMIT 1
          ) current_tenure
          JOIN applied_launch_observations o
            ON o.generation_uuid = current_tenure.generation_uuid
          LEFT JOIN applied_launch_observation_invalidations invalidated
            ON invalidated.generation_uuid = current_tenure.generation_uuid
         WHERE invalidated.generation_uuid IS NULL
      `).get(nodeId) as ObservationRow | undefined;
      if (!row) return null;
      return rowToStoredObservation(row);
    } catch {
      return null;
    }
  }

  /** readCurrent's observation for every node that has one recorded, in one read; unknown nodes are absent. */
  readCurrentObservations(): Map<string, StoredAppliedLaunchObservation> {
    try {
      const rows = this.db.prepare(`
        SELECT t.node_id, o.*
          FROM occupant_tenures t
          JOIN applied_launch_observations o
            ON o.generation_uuid = t.generation_uuid
          LEFT JOIN applied_launch_observation_invalidations invalidated
            ON invalidated.generation_uuid = t.generation_uuid
         WHERE invalidated.generation_uuid IS NULL
           AND t.generation_ordinal = (
             SELECT MAX(latest.generation_ordinal) FROM occupant_tenures latest WHERE latest.node_id = t.node_id
           )
      `).all() as Array<ObservationRow & { node_id: string }>;
      return new Map(rows.map((row) => [row.node_id, rowToStoredObservation(row)]));
    } catch {
      return new Map();
    }
  }

  /** readCurrent's daemon choice for every node that has one recorded, in one read; unknown nodes are absent. */
  readCurrentDaemonOptOuts(): Map<string, boolean> {
    const out = new Map<string, boolean>();
    for (const [nodeId, obs] of this.readCurrentObservations()) {
      if (obs.daemonOptOut !== undefined) out.set(nodeId, obs.daemonOptOut);
    }
    return out;
  }
}
