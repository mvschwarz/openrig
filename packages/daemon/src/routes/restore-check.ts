import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type Database from "better-sqlite3";
import { Hono } from "hono";
import { OPENRIG_HOME } from "../openrig-compat.js";
import { RestoreCheckService, type RestoreCheckDeps, type NodeInventoryEntry, type StartupContextProbeResult } from "../domain/restore-check-service.js";
import { createDesiredClaudeActivityHooksReader } from "../domain/desired-claude-activity-hooks.js";
import { deriveRelayEvents } from "../domain/claude-activity-hooks.js";
import { getNodeInventory } from "../domain/node-inventory.js";
import { readMaterializedRoster } from "../domain/snapshot-capture.js";
import { resolveLegacyTopologyRigsRoot } from "../domain/user-settings/settings-store.js";
import type { RigRepository } from "../domain/rig-repository.js";
import type { SnapshotRepository } from "../domain/snapshot-repository.js";
import { assessCurrentStateRehydrateEligibility, snapshotMatchesCurrentOccupants } from "../domain/rehydrate-eligibility.js";
import { readRestorePoolState } from "../domain/seat-pool-slots.js";
import { seatsStoppedBeforeStart } from "../domain/seat-stop-before-start.js";
import { piRestoreForecast } from "../domain/pi-conversation-record.js";
import { piWrittenConversationForecast } from "../domain/pi-written-conversation.js";
import { readTopologyRoster } from "../domain/snapshot-capture.js";

function getDeps(c: { get(key: never): unknown }): {
  rigRepo: RigRepository;
  snapshotRepo: SnapshotRepository;
} {
  return {
    rigRepo: c.get("rigRepo" as never) as RigRepository,
    snapshotRepo: c.get("snapshotRepo" as never) as SnapshotRepository,
  };
}

export const restoreCheckRoutes = new Hono();

function getNodeIdMap(db: Database.Database, rigId: string): Map<string, string> {
  const rows = db.prepare(
    "SELECT id, logical_id FROM nodes WHERE rig_id = ?"
  ).all(rigId) as Array<{ id: string; logical_id: string }>;
  return new Map(rows.map((row) => [row.logical_id, row.id]));
}

function parseStartupContextJsonField<T>(
  raw: string,
  fieldName: string,
  nodeId: string,
): { ok: true; value: T } | { ok: false; evidence: string } {
  try {
    const parsed = JSON.parse(raw) as T;
    return { ok: true, value: parsed };
  } catch (err) {
    return {
      ok: false,
      evidence: `Persisted startup context JSON parse failed for node ${nodeId} field ${fieldName}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function getStartupContext(db: Database.Database, nodeId: string): StartupContextProbeResult {
  try {
    const row = db.prepare(
      "SELECT projection_entries_json, resolved_files_json, startup_actions_json, runtime FROM node_startup_context WHERE node_id = ?"
    ).get(nodeId) as
      | {
          projection_entries_json: string;
          resolved_files_json: string;
          startup_actions_json: string;
          runtime: string | null;
        }
      | undefined;

    if (!row) {
      return {
        status: "missing",
        evidence: `Persisted startup context missing for node ${nodeId}`,
      };
    }

    const resolvedFiles = parseStartupContextJsonField<unknown[]>(row.resolved_files_json, "resolved_files_json", nodeId);
    if (!resolvedFiles.ok) {
      return { status: "malformed", evidence: resolvedFiles.evidence };
    }
    if (!Array.isArray(resolvedFiles.value)) {
      return {
        status: "malformed",
        evidence: `Persisted startup context field resolved_files_json is not an array for node ${nodeId}`,
      };
    }

    const projectionEntries = parseStartupContextJsonField<unknown[]>(row.projection_entries_json, "projection_entries_json", nodeId);
    if (!projectionEntries.ok) {
      return { status: "malformed", evidence: projectionEntries.evidence };
    }
    if (!Array.isArray(projectionEntries.value)) {
      return {
        status: "malformed",
        evidence: `Persisted startup context field projection_entries_json is not an array for node ${nodeId}`,
      };
    }
    if (projectionEntries.value.some((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return true;
      const candidate = entry as Record<string, unknown>;
      return typeof candidate["absolutePath"] !== "string" || candidate["absolutePath"].trim() === "";
    })) {
      return { status: "malformed", evidence: `Persisted startup context field projection_entries_json contains an invalid selection member for node ${nodeId}` };
    }

    const startupActions = parseStartupContextJsonField<unknown[]>(row.startup_actions_json, "startup_actions_json", nodeId);
    if (!startupActions.ok) {
      return { status: "malformed", evidence: startupActions.evidence };
    }
    if (!Array.isArray(startupActions.value)) {
      return {
        status: "malformed",
        evidence: `Persisted startup context field startup_actions_json is not an array for node ${nodeId}`,
      };
    }

    return {
      status: "ok",
      runtime: row.runtime,
      resolvedStartupFiles: resolvedFiles.value.flatMap((file) => {
        if (!file || typeof file !== "object") return [];
        const candidate = file as Record<string, unknown>;
        if (typeof candidate["absolutePath"] !== "string" || candidate["absolutePath"].trim() === "") return [];
        return [{
          absolutePath: candidate["absolutePath"].trim(),
          required: candidate["required"] !== false,
          path: typeof candidate["path"] === "string" ? candidate["path"] : null,
          deliveryHint: typeof candidate["deliveryHint"] === "string" ? candidate["deliveryHint"] : null,
          ownerRoot: typeof candidate["ownerRoot"] === "string" ? candidate["ownerRoot"] : null,
        }];
      }),
      projectionEntries: projectionEntries.value.flatMap((entry) => {
        if (!entry || typeof entry !== "object") return [];
        const candidate = entry as Record<string, unknown>;
        if (typeof candidate["absolutePath"] !== "string" || candidate["absolutePath"].trim() === "") return [];
        return [{
          absolutePath: candidate["absolutePath"].trim(),
          effectiveId: typeof candidate["effectiveId"] === "string" ? candidate["effectiveId"] : null,
          category: typeof candidate["category"] === "string" ? candidate["category"] : null,
          sourcePath: typeof candidate["sourcePath"] === "string" ? candidate["sourcePath"] : null,
          resourceType: typeof candidate["resourceType"] === "string" ? candidate["resourceType"] : null,
          resourcePath: typeof candidate["resourcePath"] === "string" ? candidate["resourcePath"] : null,
        }];
      }),
    };
  } catch (err) {
    return {
      status: "probe_error",
      evidence: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * OPR.0.4.3.22 — build a RestoreCheckService wired to the live daemon
 * repositories. Extracted so the rig-status compose route can consume the SAME
 * restore-check readiness signal (RecoveryPlan) the `/api/restore-check` route
 * emits, rather than re-implementing it (ponytail: one restore-check, composed).
 */
export function createRestoreCheckService(
  rigRepo: RigRepository,
  snapshotRepo: SnapshotRepository,
  /** The daemon's runtime adapters: the Pi one reads a seat's runner sidecar (#5224). */
  runtimeAdapters?: Record<string, unknown>,
): RestoreCheckService {
  const forecast = piRestoreForecast(rigRepo.db, runtimeAdapters);
  const written = piWrittenConversationForecast(rigRepo.db, runtimeAdapters);
  const serviceDeps: RestoreCheckDeps = {
    stateDir: OPENRIG_HOME,
    getRecordedSpecSource: (rigId: string) => rigRepo.getRigSpecBootstrapSource(rigId),
    substrateRoot: dirname(resolveLegacyTopologyRigsRoot()),
    probeQueueStore: () => {
      try {
        // The durable queue is the daemon's SQLite table. Empty is a valid
        // state; restore-check only proves the store can be queried.
        rigRepo.db.prepare("SELECT qitem_id FROM queue_items LIMIT 0").all();
        return { available: true, evidence: "Daemon SQLite queue_items store is queryable; an empty queue is valid" };
      } catch (err) {
        return {
          available: false,
          evidence: `Daemon SQLite queue_items store could not be queried: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },
    getDesiredClaudeActivityHooks: createDesiredClaudeActivityHooksReader(rigRepo.db, {
      exists: existsSync, readFile: (path) => readFileSync(path, "utf8"),
    }),
    getClaudeActivityHookEvents: () => deriveRelayEvents(
      { exists: existsSync, readFile: (path) => readFileSync(path, "utf-8") },
      resolve(import.meta.dirname, "../../assets/plugins/openrig-core/hooks/claude.json"),
    ).map(({ event }) => event),
    listRigs: () => {
      const rigs = rigRepo.listRigs();
      return rigs.map((r) => ({ rigId: r.id, name: r.name }));
    },
    getNodeInventory: (rigId: string) => {
      const nodeIdByLogicalId = getNodeIdMap(rigRepo.db, rigId);
      return getNodeInventory(rigRepo.db, rigId).map((entry) => ({
        ...entry,
        nodeId: nodeIdByLogicalId.get(entry.logicalId) ?? null,
      })) as NodeInventoryEntry[];
    },
    getStartupContext: (nodeId: string) => {
      return getStartupContext(rigRepo.db, nodeId);
    },
    // The roster a current-state restore uses: the latest recorded one, read as snapshot capture reads it (a malformed
    // one throws, and restore-check reports the restore inputs as unknown).
    getMaterializedRoster: (rigId: string) => readMaterializedRoster(rigRepo.db, rigId),
    hasSnapshot: (rigId: string) => snapshotRepo.hasSnapshot(rigId),
    getLatestSnapshot: (rigId: string) => {
      const snapshot = snapshotRepo.getLatestSnapshot(rigId);
      return snapshot ? { id: snapshot.id, kind: snapshot.kind } : null;
    },
    getRestoreInputs: (rigId: string) => {
      const rig = rigRepo.getRig(rigId);
      if (!rig) return { unavailable: `Rig ${rigId} no longer exists` };
      const poolState = readRestorePoolState(rigRepo.db, rig.nodes);
      // Restore keeps these seats down as it does drained pool agents. Read beside the pool state, so a failed input read
      // below keeps them.
      const stoppedBeforeStart = seatsStoppedBeforeStart(rigRepo.db, rig.nodes.map((node) => node.id));
      try {
        const selected = snapshotRepo.selectRestoreUsable(rigId);
        if (!selected.ok || !snapshotMatchesCurrentOccupants(snapshotRepo.db, rig, selected.snapshot)) {
          // A current-state rehydrate takes its roster from the rig's recorded topology roster, so a member outside it
          // is left as it is there too. A malformed roster stops that restore; restore-check then claims nothing about it.
          let notRestoredNodeIds: string[] | undefined;
          try {
            const roster = readTopologyRoster(snapshotRepo.db, rigId);
            if (roster) notRestoredNodeIds = rig.nodes.map((node) => node.id).filter((nodeId) => !roster.includes(nodeId));
          } catch { notRestoredNodeIds = undefined; }
          return {
            currentStateRehydrate: assessCurrentStateRehydrateEligibility(snapshotRepo.db, rig, written),
            poolState,
            stoppedBeforeStart,
            reason: selected.ok ? "Selected snapshot names an older occupant" : selected.message,
            ...(notRestoredNodeIds ? { notRestoredNodeIds } : {}),
          };
        }
        return { snapshot: selected.snapshot, servicesRecord: rigRepo.getServicesRecord(rigId),
          poolState, stoppedBeforeStart };
      } catch (err) {
        return { unavailable: err instanceof Error ? err.message : String(err), poolState, stoppedBeforeStart };
      }
    },
    probeDaemonHealth: () => {
      // We're inside the daemon — if this route is responding, daemon is healthy
      return { healthy: true, evidence: "Daemon running (responding to API requests)" };
    },
    exists: (path: string) => {
      try { return existsSync(path); } catch { return false; }
    },
    readFile: (path: string) => readFileSync(path, "utf-8"),
    writtenPiConversation: (node) => {
      if (!node.nodeId) return { written: false, record: null };
      const latest = rigRepo.db.prepare("SELECT id FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1").get(node.nodeId) as { id: string } | undefined;
      return latest ? forecast({ id: latest.id, resumeToken: node.resumeToken ?? null }, node.runtime) : { written: false, record: null };
    },
  };
  return new RestoreCheckService(serviceDeps);
}

// GET /api/restore-check?rig=<name>&noQueue=true&noHooks=true&compact=1
restoreCheckRoutes.get("/", async (c) => {
  const deps = getDeps(c);
  const rigFilter = c.req.query("rig") ?? undefined;
  const noQueue = c.req.query("noQueue") === "true";
  const noHooks = c.req.query("noHooks") === "true";
  const compact = c.req.query("compact") === "1";
  // OPR.0.4.0.29 FR-2: --ready stays compact but INCLUDES ready-seat detail.
  const includeReady = c.req.query("ready") === "1";

  try {
    const service = createRestoreCheckService(deps.rigRepo, deps.snapshotRepo, c.get("runtimeAdapters" as never) as Record<string, unknown> | undefined);
    const resolver = c.get("podInstantiator" as never) as import("../domain/rigspec-instantiator.js").PodRigInstantiator | undefined;
    const opts = { rig: rigFilter, noQueue, noHooks, compact, includeReady };
    const result = resolver ? await service.checkWithStartupSelection(opts, resolver.seatStartupSelection) : service.check(opts);

    if (compact) {
      const compactResult = {
        verdict: result.verdict,
        readiness: result.readiness,
        counts: result.counts,
        classCounts: result.classCounts,
        rigs: result.rigs.map((r) => ({
          rigId: r.rigId,
          rigName: r.rigName,
          status: r.status,
          verdict: r.verdict,
          expectedNodes: r.expectedNodes,
          runningReadyNodes: r.runningReadyNodes,
          blockedNodes: r.blockedNodes,
          caveatNodes: r.caveatNodes,
        })),
        // --ready (ready=1) keeps the ready-seat checks in compact mode;
        // default compact drops the green (ready) checks for token safety.
        checks: includeReady ? result.checks : result.checks.filter((ch) => ch.status !== "green"),
        recovery: {
          status: result.recovery.status,
          summary: result.recovery.summary,
          actions: result.recovery.actions,
          blocked: result.recovery.blocked,
        },
      };
      return c.json(compactResult);
    }

    return c.json(result);
  } catch (err) {
    const evidence = `Service error: ${err instanceof Error ? err.message : String(err)}`;

    return c.json({
      verdict: "unknown",
      readiness: {
        status: "unknown",
        reason: "unknown_probe_state",
        blockingRigCount: 0,
        caveatRigCount: 0,
        unknownRigCount: 0,
      },
      continuity: {
        status: "not_proven",
        evidence: "Strict same-session/provider-context resume is not verified by restore-check v1.",
        provenCapabilities: [],
        unprovenCapabilities: ["provider_session_resume", "context_window_preservation", "interrupted_work_functional_resume"],
      },
      rigs: [],
      hostInfra: {
        status: "unknown",
        evidence: "Host bootstrap/autostart source could not be inspected because restore-check route failed",
      },
      recovery: {
        status: "unknown",
        summary: "Recovery status could not be inspected because the restore-check route failed.",
        actions: [],
        blocked: [],
        unknown: [{
          scope: "host",
          reason: evidence,
        }],
      },
      counts: { red: 0, yellow: 0, green: 0 },
      checks: [{
        check: "probe.error",
        status: "red",
        evidence,
        remediation: "Check daemon logs with: rig daemon logs",
      }],
      repairPacket: [{
        step: 1,
        command: "Check daemon logs with: rig daemon logs",
        rationale: evidence,
        safe: true,
        blocking: true,
      }],
    }, 500);
  }
});
