import type Database from "better-sqlite3";
import {
  resolveActiveSnapshotSession,
  deriveActiveOccupantsByNode,
  deriveActiveSessionIdByNode,
  deriveRehydrateOccupantsByNode,
  deriveRehydrateSessionIdByNode,
} from "./active-occupant.js";
import type { RigRepository } from "./rig-repository.js";
import type { SessionRegistry } from "./session-registry.js";
import type { EventBus } from "./event-bus.js";
import { carriesDownSeatResumeSources, EVENT_SNAPSHOT_KEEP, EVENT_SNAPSHOT_KINDS, type SnapshotRepository } from "./snapshot-repository.js";
import type { PersistedEvent } from "./types.js";
import type { CheckpointStore } from "./checkpoint-store.js";
import type { Snapshot, SnapshotData } from "./types.js";
import { RigNotFoundError } from "./errors.js";
import { readFreshOccupantRelations } from "./fresh-occupant-relation.js";
import { runtimeHomeRecordsByNode } from "./seat-runtime-home-record.js";

interface SnapshotCaptureDeps {
  db: Database.Database;
  rigRepo: RigRepository;
  sessionRegistry: SessionRegistry;
  eventBus: EventBus;
  snapshotRepo: SnapshotRepository;
  checkpointStore: CheckpointStore;
}

export class SnapshotCapture {
  readonly db: Database.Database;
  private rigRepo: RigRepository;
  private sessionRegistry: SessionRegistry;
  private eventBus: EventBus;
  private snapshotRepo: SnapshotRepository;
  private checkpointStore: CheckpointStore;

  constructor(deps: SnapshotCaptureDeps) {
    if (deps.db !== deps.rigRepo.db) {
      throw new Error("SnapshotCapture: rigRepo must share the same db handle");
    }
    if (deps.db !== deps.sessionRegistry.db) {
      throw new Error("SnapshotCapture: sessionRegistry must share the same db handle");
    }
    if (deps.db !== deps.eventBus.db) {
      throw new Error("SnapshotCapture: eventBus must share the same db handle");
    }
    if (deps.db !== deps.snapshotRepo.db) {
      throw new Error("SnapshotCapture: snapshotRepo must share the same db handle");
    }
    if (deps.db !== deps.checkpointStore.db) {
      throw new Error("SnapshotCapture: checkpointStore must share the same db handle");
    }

    this.db = deps.db;
    this.rigRepo = deps.rigRepo;
    this.sessionRegistry = deps.sessionRegistry;
    this.eventBus = deps.eventBus;
    this.snapshotRepo = deps.snapshotRepo;
    this.checkpointStore = deps.checkpointStore;
  }

  /** Capture truthful occupancy and, on periodic ticks, eligible whole-session resume sources. */
  captureSnapshot(rigId: string, kind: string, opts?: { intendedNodeIds?: string[]; /** Slice 16: notify after the caller's own
    transaction commits, not from inside it. */ deferNotify?: (event: PersistedEvent) => void }): Snapshot {
    const data = this.readSnapshotData(rigId, kind, opts);
    const { snapshot, persistedEvent } = this.db.transaction(() => {
      const snapshot = this.snapshotRepo.createSnapshot(rigId, kind, data);
      const persistedEvent = this.eventBus.persistWithinTransaction({ type: "snapshot.created", rigId, snapshotId: snapshot.id, kind });
      return { snapshot, persistedEvent };
    })();
    // An event snapshot is kept by kind, as a periodic one is. Retention only: a failed prune never costs this capture, and
    // the next capture of the kind prunes again.
    if (EVENT_SNAPSHOT_KINDS.has(kind)) {
      try { this.snapshotRepo.pruneSnapshotsByKindKeepingUsable(rigId, kind, EVENT_SNAPSHOT_KEEP); } catch { /* retried next capture */ }
    }
    if (opts?.deferNotify) opts.deferNotify(persistedEvent);
    else this.eventBus.notifySubscribers(persistedEvent);
    return snapshot;
  }

  readSnapshotData(rigId: string, kind: string, opts?: { intendedNodeIds?: string[] }): SnapshotData {
    // 1. Get rig with nodes, edges, bindings
    const rig = this.rigRepo.getRig(rigId);
    if (!rig) {
      throw new RigNotFoundError(rigId);
    }

    // 2. Get sessions with resume metadata
    const sessions = this.sessionRegistry.getSessionsForRig(rigId);

    // 2b. OPR.0.5.7.1 D1 — capture the ACTIVE-OCCUPANT relation explicitly,
    // through the ONE shared derivation (active-occupant.ts) that the live
    // no-snapshot preview also uses, so the sibling paths cannot drift.
    const recorded = kind === "auto-rehydrate" ? readFreshOccupantRelations(this.db, rigId) : {};
    const activeSessionIdByNode = kind === "auto-rehydrate"
      ? deriveRehydrateSessionIdByNode(sessions, rig.nodes.map((n) => n.id), recorded)
      : deriveActiveSessionIdByNode(sessions, rig.nodes.map((n) => n.id));
    const activeOccupantsByNode = kind === "auto-rehydrate"
      ? deriveRehydrateOccupantsByNode(sessions, rig.nodes.map((n) => n.id), recorded)
      : deriveActiveOccupantsByNode(sessions, rig.nodes.map((n) => n.id));

    const requestedRoster = opts?.intendedNodeIds;
    const materializedRoster = requestedRoster ? null : this.materializedRoster(rigId);
    const intendedNodeIds = requestedRoster ?? materializedRoster ?? rig.nodes.map((node) => node.id);
    const allNodeIds = new Set(rig.nodes.map((node) => node.id));
    if (
      new Set(intendedNodeIds).size !== intendedNodeIds.length
      || intendedNodeIds.some((nodeId) => !allNodeIds.has(nodeId))
    ) {
      throw new Error("Snapshot intended roster must contain unique node ids belonging to the target rig");
    }

    // 3. Get checkpoints as map (latest per node)
    const checkpoints = this.checkpointStore.getCheckpointsForRig(rigId);

    // 4. Get pods + continuity state + startup context
    const podRows = this.db.prepare("SELECT * FROM pods WHERE rig_id = ?")
      .all(rigId) as Array<{ id: string; rig_id: string; namespace: string; label: string; summary: string | null; continuity_policy_json: string | null; created_at: string }>;
    const podIds = podRows.map((p) => p.id);
    const continuityRows = podIds.length > 0
      ? this.db.prepare(`SELECT * FROM continuity_state WHERE pod_id IN (${podIds.map(() => "?").join(",")})`)
          .all(...podIds) as Array<{ pod_id: string; node_id: string; status: string; artifacts_json: string | null; last_sync_at: string | null; updated_at: string }>
      : [];

    const nodeStartupContext: Record<string, import("./types.js").NodeStartupSnapshot | null> = {};
    for (const node of rig.nodes) {
      const ctx = this.db.prepare("SELECT * FROM node_startup_context WHERE node_id = ?")
        .get(node.id) as { projection_entries_json: string; resolved_files_json: string; startup_actions_json: string; runtime: string; guidance_file?: string | null } | undefined;
      nodeStartupContext[node.id] = ctx ? {
        projectionEntries: JSON.parse(ctx.projection_entries_json),
        resolvedStartupFiles: JSON.parse(ctx.resolved_files_json),
        startupActions: JSON.parse(ctx.startup_actions_json),
        runtime: ctx.runtime,
        ...(ctx.guidance_file ? { guidanceFile: ctx.guidance_file } : {}),
      } : null;
    }

    // 4b. Get env receipt from services record if services exist
    const servicesRecord = this.rigRepo.getServicesRecord(rigId);
    let envReceipt: import("./types.js").EnvReceipt | null = null;
    if (servicesRecord?.latestReceiptJson) {
      try {
        envReceipt = JSON.parse(servicesRecord.latestReceiptJson);
      } catch { /* receipt_only — no checkpoint available */ }
    }

    const environmentBindingsByNode: NonNullable<SnapshotData["environmentBindingsByNode"]> = {};
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='environment_bindings'").get()) {
      for (const node of rig.nodes) {
        const binding = this.db.prepare("SELECT binding_id,resource_json,generation,config_json FROM environment_bindings WHERE node_id=?").get(node.id) as { binding_id: string; resource_json: string | null; generation: string | null; config_json: string } | undefined;
        if (!binding?.resource_json) continue;
        const checkpoint = this.db.prepare("SELECT receipt_json FROM environment_operations WHERE binding_id=? AND kind='checkpoint' AND state='confirmed' ORDER BY rowid DESC LIMIT 1").get(binding.binding_id) as { receipt_json: string } | undefined;
        const cp = checkpoint ? JSON.parse(checkpoint.receipt_json) : null, config = JSON.parse(binding.config_json);
        environmentBindingsByNode[node.id] = { version: 1, bindingId: binding.binding_id, resourceId: JSON.parse(binding.resource_json).id, generation: binding.generation,
          checkpointId: cp?.checkpointId ?? null, nativeType: cp?.nativeType ?? null, nativeId: cp?.nativeId ?? null,
          destinationCwd: `${config.guestRoot}/work`, nativeState: `${config.guestRoot}/native` };
      }
    }
    // 5. Assemble SnapshotData
    const data: SnapshotData = {
      rig: rig.rig,
      nodes: rig.nodes,
      edges: rig.edges,
      sessions,
      activeSessionIdByNode,
      activeOccupantsByNode,
      topologyRoster: {
        version: 1,
        source: requestedRoster
          ? "operator_explicit"
          : materializedRoster
            ? "materialized_topology"
            : "legacy_current_nodes",
        intendedNodeIds,
      },
      checkpoints,
      ...(Object.keys(environmentBindingsByNode).length ? { environmentBindingsByNode } : {}),
      ...(() => {
        const records = runtimeHomeRecordsByNode(this.db, rig.nodes.map(node => node.id));
        return Object.keys(records).length ? { runtimeHomeRecordsByNode: records } : {};
      })(),
      pods: podRows.map((p) => ({ id: p.id, rigId: p.rig_id, namespace: p.namespace, label: p.label, summary: p.summary, continuityPolicyJson: p.continuity_policy_json, createdAt: p.created_at })),
      continuityStates: continuityRows.map((r) => ({ podId: r.pod_id, nodeId: r.node_id, status: r.status as "healthy" | "degraded" | "restoring", artifactsJson: r.artifacts_json, lastSyncAt: r.last_sync_at, updatedAt: r.updated_at })),
      nodeStartupContext,
      envReceipt,
    };

    // A periodic tick between separate per-agent launches must not erase the
    // down agents' selected resume sources. Keep occupancy absent, and copy the
    // entire source into this snapshot so pruning the predecessor is harmless.
    if (carriesDownSeatResumeSources(kind) && rig.nodes.some(node => activeOccupantsByNode[node.id]?.kind === "absent")) {
      let previous: Snapshot | null = null;
      try { previous = this.snapshotRepo.findLatestRestoreUsable(rigId); }
      catch (error) {
        // Capture remains crash insurance even when the optional history lookup
        // fails, as the scheduler's existing lookup-failure contract requires.
        console.warn(`Periodic snapshot: resume sources unavailable for ${rigId}: ${String(error)}`);
      }
      if (previous) {
        const fresh = readFreshOccupantRelations(this.db, rigId);
        for (const node of rig.nodes) {
          if (activeOccupantsByNode[node.id]?.kind !== "absent"
            || previous.data.nodes.find(prior => prior.id === node.id)?.runtime !== node.runtime) continue;
          const occupant = resolveActiveSnapshotSession(previous.data, node.id);
          const source = occupant.kind === "resolved" ? occupant.session
            : occupant.kind === "none" ? previous.data.periodicResumeSourcesByNode?.[node.id] : undefined;
          if (!source || source.nodeId !== node.id) continue;
          // The prior occupant is a candidate, not permission to revive a
          // retired conversation after a newer (including deliberate fresh) launch.
          const newest = sessions.filter(row => row.nodeId === node.id)
            .reduce<typeof source | null>((latest, row) => !latest || row.id > latest.id ? row : latest, null);
          if (!newest || newest.id !== source.id
            || (Object.hasOwn(fresh, node.id) && fresh[node.id] !== source.id)) continue;
          const retained = newest.resumeToken ? newest : source;
          if ((node.restorePolicy ?? newest.restorePolicy ?? "resume_if_possible") !== "resume_if_possible"
            || (node.restorePolicy ?? retained.restorePolicy ?? "resume_if_possible") !== "resume_if_possible"
            || !retained.resumeToken?.trim() || !retained.resumeType || retained.resumeType === "none") continue;
          (data.periodicResumeSourcesByNode ??= {})[node.id] = structuredClone({
            ...retained, status: newest.status,
          });
        }
      }
    }

    return data;
  }

  private materializedRoster(rigId: string): string[] | null {
    return readMaterializedRoster(this.db, rigId);
  }
}

/** The rig's latest recorded topology roster (node ids), or null when none is recorded. A malformed recorded roster
 *  throws: it isn't the same as no roster, which means every current node. */
export function readMaterializedRoster(db: Database.Database, rigId: string): string[] | null {
  const row = db.prepare(
    "SELECT payload FROM events WHERE rig_id = ? AND type = 'topology.roster_recorded' ORDER BY seq DESC LIMIT 1",
  ).get(rigId) as { payload: string } | undefined;
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.payload) as { intendedNodeIds?: unknown };
    if (!Array.isArray(parsed.intendedNodeIds) || !parsed.intendedNodeIds.every((id) => typeof id === "string")) {
      throw new Error("latest topology roster event has no string intendedNodeIds array");
    }
    return parsed.intendedNodeIds;
  } catch (error) {
    throw new Error(`Cannot capture snapshot from malformed authoritative topology roster: ${(error as Error).message}`);
  }
}

// Both restore-check call sites use the same authoritative roster reader.
export { readMaterializedRoster as readTopologyRoster };
