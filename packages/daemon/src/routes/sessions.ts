import { DeliveryGuardError } from "../domain/seat-delivery-guard.js";
import { createScanSlots } from "../domain/scan-slots.js";
import type Database from "better-sqlite3";
import type { Context } from "hono";
import { expectedConversation, resolveExpectedConversation, resolveVerifiedConversation, type ExpectedConversation } from "../domain/expected-conversation.js";
import { unknownModelObservation, type CurrentModelReader } from "../domain/model-divergence/current-model-reader.js";
import { RemoteControlObservationStore } from "../domain/remote-control-observations.js";
import { currentTurnResults } from "../domain/recent-turn-results.js";
import { inventoryCaptureOptions, type ShadowCapture } from "../domain/shadow-capture.js";
import { Hono } from "hono";
import { observeInventoryHandler } from "../domain/request-phase-observer.js";
import { getSelfHostId } from "../domain/hosts/fanout-contract.js";
import { NATIVE_SESSIONS_PAGE, nativeSessionsForNode, nativeSessionRecord } from "../domain/native-session-history.js";
import { readSeatContext } from "../domain/seat-context.js";
import type { RigRepository } from "../domain/rig-repository.js";
import type { SessionRegistry } from "../domain/session-registry.js";
import type { NodeLauncher } from "../domain/node-launcher.js";
import type { CmuxAdapter } from "../adapters/cmux.js";
import type { TmuxAdapter } from "../adapters/tmux.js";
import type { NodeCmuxService } from "../domain/node-cmux-service.js";
import type { TranscriptStore } from "../domain/transcript-store.js";
import type { AgentActivityStore } from "../domain/agent-activity-store.js";
import type { SeatActivityService } from "../domain/seat-activity-service.js";
import type { SeatStructuralActivityService } from "../domain/seat-structural-activity-service.js";
import {
  attachAgentActivity,
  attachTerminalActivityAndWork,
  getNodeInventory,
  getNodeDetail,
  getNodeInventoryWithContext,
  getNodeDetailWithContext,
  deriveCanonicalFromEntry,
  type AssignedWorkCounts,
} from "../domain/node-inventory.js";
import type { ContextUsageStore } from "../domain/context-usage-store.js";
import type { RigLifecycleService } from "../domain/rig-lifecycle-service.js";
import type { CaptureResult, SessionTransport } from "../domain/session-transport.js";
import type { PreviewRateLimiter } from "../domain/preview/preview-rate-limiter.js";
import type { ClaimService } from "../domain/claim-service.js";
import type { PodRigInstantiator } from "../domain/rigspec-instantiator.js";
import type { SnapshotCapture } from "../domain/snapshot-capture.js";
import { convergeOp } from "../domain/topology-converge.js";
import type { RestoreOrchestrator } from "../domain/restore-orchestrator.js";
import { launchStatusIsRunning } from "../domain/restore-orchestrator.js";
import { authBearerTokenMiddleware } from "../middleware/auth-bearer-token.js";
import type { MiddlewareHandler } from "hono";
import type { EventBus } from "../domain/event-bus.js";
import { validateCommunityResumeToken, validateResumeToken, validateSessionFileFormat } from "../domain/resume-token-validation.js";
import { isCommunityHarnessRuntime } from "../domain/built-in-runtimes.js";
import { loadCommunityHarnessPreset } from "../domain/community-harness-presets.js";
import type { PermissionDriftReader } from "../domain/permission-drift-observer.js";
import { runSyncSiteWhenSlow } from "../domain/sync-site-wrap.js";
import { nativeIdFromLine } from "../domain/native-record-identity.js";
import { readStandbyStop, standbyServerEnded } from "../domain/seat-standby.js";
import { readProcessTableCensusNow, type ProcessTableCensus } from "../domain/process-table.js";


/** The node inventory's synchronous steps run one at a time, each after a turn of the event loop. They're SQLite work
 *  that can't yield, so concurrent requests ran their whole builds back to back and a read queued behind a burst (a
 *  /healthz, a queue read) waited for all of them; now it waits for one step. Steps that await I/O run outside.
 *  A step that takes the slow threshold or more is named `site` in the slow-operation log. That's its own synchronous
 *  time, measured once its turn comes: not the wait for the turn, and not the settling of a promise it returns. */
let inventoryTurn: Promise<void> = Promise.resolve();
async function inventoryStep<T>(site: string, work: () => T): Promise<Awaited<T>> {
  const previous = inventoryTurn;
  let release = () => {};
  inventoryTurn = new Promise<void>((resolve) => { release = () => resolve(); });
  try {
    await previous;
    await new Promise<void>((resolve) => setImmediate(resolve));
    return await runSyncSiteWhenSlow(site, work);
  } finally {
    release();
  }
}

function terminalAuthGuard(): MiddlewareHandler {
  return async (c, next) => {
    const token = (c.get("terminalBearerToken" as never) as string | null | undefined) ?? null;
    const mw = authBearerTokenMiddleware({ expectedToken: token, diagnosticContext: "terminal" });
    return mw(c, next);
  };
}

export const sessionsRoutes = new Hono();
export const nodesRoutes = new Hono();
export const sessionAdminRoutes = new Hono();

function getDeps(c: { get: (key: string) => unknown }) {
  return {
    shadowCapture: c.get("shadowCapture" as never) as ShadowCapture | undefined,
    rigRepo: c.get("rigRepo" as never) as RigRepository,
    sessionRegistry: c.get("sessionRegistry" as never) as SessionRegistry,
    nodeLauncher: c.get("nodeLauncher" as never) as NodeLauncher,
    tmuxAdapter: c.get("tmuxAdapter" as never) as TmuxAdapter,
    cmuxAdapter: c.get("cmuxAdapter" as never) as CmuxAdapter,
    agentActivityStore: c.get("agentActivityStore" as never) as AgentActivityStore | undefined,
    seatActivityService: c.get("seatActivityService" as never) as SeatActivityService | undefined,
    seatStructuralActivityService: c.get("seatStructuralActivityService" as never) as SeatStructuralActivityService | undefined,
    rigLifecycleService: c.get("rigLifecycleService" as never) as RigLifecycleService | undefined,
    restoreOrchestrator: c.get("restoreOrchestrator" as never) as RestoreOrchestrator | undefined,
  };
}

/** A seat a launch names: its logical or node id, as before, or else a session name, matched against this rig's
 *  inventory by the name each seat records (an adopted seat's raw tmux name) or derives, never by converting the string.
 *  The ref is compared as given and, when it has no `@`, also as `ref@<rig>`. One seat is the seat. More than one, or
 *  none, names the rig's candidate seats with their session names. */
function resolveLaunchSeat(db: Parameters<typeof getNodeInventory>[0], rigId: string, rig: { rig: { name: string }; nodes: Array<{ id: string; logicalId: string }> }, ref: string):
  { ok: true; logicalId: string }
  | { ok: false; code: "node_not_found"; error: string }
  | { ok: false; code: "seat_ambiguous"; error: string; candidates: Array<{ logicalId: string; sessionName: string | null }> } {
  const direct = rig.nodes.find((node) => node.logicalId === ref || node.id === ref);
  if (direct) return { ok: true, logicalId: direct.logicalId };
  const inventory = getNodeInventory(db, rigId);
  const wanted = new Set(ref.includes("@") ? [ref] : [ref, `${ref}@${rig.rig.name}`]);
  const named = (name: string | null | undefined) => name != null && wanted.has(name);
  const sessionName = (entry: (typeof inventory)[number]) => entry.canonicalSessionName ?? deriveCanonicalFromEntry(entry);
  const matches = [...new Map(inventory
    .filter((entry) => named(entry.canonicalSessionName) || named(deriveCanonicalFromEntry(entry)))
    .map((entry) => [entry.logicalId, entry])).values()];
  if (matches.length === 1) return { ok: true, logicalId: matches[0]!.logicalId };
  const listed = (entries: typeof inventory) => entries.map((entry) => `${entry.logicalId} (${sessionName(entry) ?? "no session name"})`).join(", ");
  return matches.length > 1
    ? {
      ok: false, code: "seat_ambiguous",
      error: `"${ref}" matches more than one seat in rig "${rig.rig.name}": ${listed(matches)}. Name one by its logical id.`,
      candidates: matches.map((entry) => ({ logicalId: entry.logicalId, sessionName: sessionName(entry) ?? null })),
    }
    : { ok: false, code: "node_not_found", error: `Node "${ref}" not found in rig "${rig.rig.name}"${inventory.length > 0 ? `. Its seats: ${listed(inventory)}` : ""}.` };
}

function narrowLaunchErrorStatus(code: string | undefined): 404 | 409 | 500 {
  if (code === "rig_not_found" || code === "no_matching_nodes" || code === "snapshot_not_found" || code === "snapshot_wrong_rig" || code === "no_usable_snapshot") return 404;
  if (code === "snapshot_unusable" || code === "selection_changed") return 409;
  return 500;
}

// OPR.0.4.3.20 FR-7 (Gap 2a) — build the runtime adapters + fsOps a node-subset
// launch needs so its pod-aware seats run the SAME resume/continuity verification
// as a full restore (mirrors routes/snapshots.ts). Without these, launchNodeSubset
// skipped verification and returned `fresh-primed` — a silent fresh-prime. When no
// adapters are wired, FR-7's fail-closed lands a resume seat at awaiting-decision.
async function resumeLaunchOpts(c: { get: (key: string) => unknown }): Promise<{
  adapters: Record<string, import("../domain/runtime-adapter.js").RuntimeAdapter>;
  fsOps: { exists(path: string): boolean };
}> {
  const adapters = (c.get("runtimeAdapters" as never) as Record<string, import("../domain/runtime-adapter.js").RuntimeAdapter> | undefined) ?? {};
  const fs = await import("node:fs");
  return { adapters, fsOps: { exists: (p: string) => fs.existsSync(p) } };
}

// GET /api/rigs/:rigId/sessions
sessionsRoutes.get("/", (c) => {
  const rigId = c.req.param("rigId")!;
  const { sessionRegistry } = getDeps(c);
  return c.json(sessionRegistry.getSessionsForRig(rigId));
});

type RigNodesOptions = { full: boolean; skipModel: boolean; assignedByDest?: Map<string, AssignedWorkCounts> };

export async function projectRigNodesPayload(c: Context, rigId: string, opts: RigNodesOptions): Promise<unknown[]> {
  return (await projectRigsNodesPayload(c, [rigId], opts)).get(rigId)!;
}

/** Several rigs' node rows, each rig's built as its own GET /api/rigs/:id/nodes builds it, with one model observation for
 *  all of them. The observation reads every tmux pane (twice) and each seat's record: once per rig, a fleet read cost one
 *  such pass per rig, which took seconds on a busy host. Rigs are read in the given order; ids are distinct. */
export async function projectRigsNodesPayload(c: Context, rigIds: readonly string[], opts: RigNodesOptions): Promise<Map<string, unknown[]>> {
  const built: Array<{ rigId: string; nodes: Awaited<ReturnType<typeof buildRigNodes>> }> = [];
  for (const rigId of rigIds) built.push({ rigId, nodes: await buildRigNodes(c, rigId, opts) });
  const deps = getDeps(c);
  // Slice 13 fix 2 — HOST ATTRIBUTION AT THE SOURCE. A daemon only inventories its own seats, so
  // every row it serves lives on THIS host; stamping the boot-reconciled self-id here means a
  // merged multi-host roster stays attributable row-by-row (a roster missing a host is legible as
  // partial instead of looking authoritative). Explicit null before the boot reconcile: the key is
  // always present, so "not yet known" is a value, never an absence a consumer can misread.
  // selfHostId ONLY — never host.name (display-only; the DP4 conflation healthz already refuses).
  const hostSelfId = getSelfHostId();
  const modelReader = opts.skipModel ? undefined : c.get("currentModelReader" as never) as CurrentModelReader | undefined;
  const observations = modelReader ? await modelReader.observeInventory(built.flatMap((rig) => rig.nodes)) : null;
  // #3513: the Remote Control session the seat's own hooks last reported, for its current occupant and conversation;
  // null when none applies. An observation with its time ("last seen"), not proof of a live connection.
  const remoteControlStore = new RemoteControlObservationStore(deps.rigRepo.db);
  const remoteControlOf = (nodeId: string) => {
    try {
      return remoteControlStore.current({ nodeId,
        isCurrentOccupant: (generation) => deps.sessionRegistry.isOccupantContinuedByAdoption(nodeId, generation) });
    } catch {
      return null;
    }
  };
  const out = new Map<string, unknown[]>();
  let offset = 0;
  for (const { rigId, nodes } of built) {
    out.set(rigId, nodes.map((n, i) => ({ ...n, hostSelfId,
      modelObservation: observations?.[offset + i] ?? unknownModelObservation(opts.skipModel ? "not-requested" : "observer-unavailable"),
      turnResults: currentTurnResults(deps.rigRepo.db, n),
      remoteControl: remoteControlOf(n.nodeId),
    })));
    offset += nodes.length;
  }
  return out;
}

/** One rig's inventory with its activity, terminal and work: everything but the model observation and the per-seat rows
 *  added with it. */
async function buildRigNodes(c: Context, rigId: string, opts: RigNodesOptions) {
  const deps = getDeps(c);
  const contextUsageStore = c.get("contextUsageStore" as never) as ContextUsageStore | undefined;
  const transcriptStore = c.get("transcriptStore" as never) as TranscriptStore | undefined;
  const inventory = await inventoryStep("nodes.inventory.build", () => contextUsageStore
    ? getNodeInventoryWithContext(deps.rigRepo.db, rigId, contextUsageStore, transcriptStore)
    : getNodeInventory(deps.rigRepo.db, rigId));
  // Slice 15 — enrich with the two new orthogonal primitives. Order is
  // independent (each enrichment reads its own source), so the chain
  // composes cleanly with attachAgentActivity. The non-inference
  // contract is preserved at the data layer; this route is purely
  // assembling the JSON response.
  // OPR.0.4.3 healthz-wedge amplification fix: cheap by default (no per-node tmux
  // capture). Opt into the per-node fallback with ?full=true / ?refresh=true — the
  // latter already implies a fresh sweep before projection.
  // The default path reads no pane, so it is one more synchronous step; a full read awaits pane captures, outside.
  const attachActivity = () => attachAgentActivity(inventory, {
    ...inventoryCaptureOptions(deps.rigRepo.db, deps.shadowCapture),
    tmuxAdapter: deps.tmuxAdapter,
    activityStore: deps.agentActivityStore,
    structuralActivity: deps.seatStructuralActivityService,
    // ACTIVITY D1+D2 — the SAME SeatActivityService instance `attachTerminalActivityAndWork` reads
    // just below. One observation now feeds both the TERMINAL column and the ACTIVITY verdict.
    //
    // They can still DISAGREE, deliberately: TERMINAL projects the cached `isActiveWithinWindow`
    // computed at POLL time, while ACTIVITY re-ages the raw `lastActivityAt` against the REQUEST
    // clock. When the tmux read has been failing, `pollSeat` leaves the last record in place, so the
    // cached boolean can stay `true` long after the pane went quiet — TERMINAL keeps reporting that
    // stale `true` and ACTIVITY refuses it.
    //
    // That divergence IS the stale-cache protection working, not an inconsistency to reconcile. Do
    // not "fix" it by making ACTIVITY trust the cached boolean again: the re-aging is the guard, and
    // removing it restores a state where an unavailable observation reads as an affirmative liveness
    // claim.
    seatActivity: deps.seatActivityService,
    captureFallback: opts.full,
  });
  const withActivity = opts.full ? await attachActivity() : await inventoryStep("nodes.inventory.activity_sync", attachActivity);
  return inventoryStep("nodes.inventory.terminal_work", () => attachTerminalActivityAndWork(withActivity, {
    db: deps.rigRepo.db,
    seatActivity: deps.seatActivityService,
    agentActivity: deps.agentActivityStore,
    assignedByDest: opts.assignedByDest,
  }));
}

// GET /api/rigs/:rigId/nodes — node inventory projection
// ?refresh=true triggers a context-monitor re-sample before responding
// ?model=false skips the model observation (each row reads it as not-requested), for a reader that discards it
nodesRoutes.get("/", observeInventoryHandler, async (c) => {
  const rigId = c.req.param("rigId")!;
  const deps = getDeps(c);
  // Only existence is needed here; the inventory below builds the response.
  const rig = deps.rigRepo.db.prepare("SELECT 1 FROM rigs WHERE id = ?").get(rigId);
  if (!rig) return c.json({ error: `Rig "${rigId}" not found. List rigs with: rig ps` }, 404);

  const refresh = c.req.query("refresh") === "true";
  if (refresh) {
    const monitor = c.get("contextMonitor" as never) as { pollOnce(): Promise<void> } | undefined;
    if (monitor) {
      try {
        await monitor.pollOnce();
      } catch (err) {
        return c.json({
          error: "Context refresh failed. Stale data may be returned.",
          code: "context_refresh_failed",
          detail: err instanceof Error ? err.message : String(err),
        }, 502);
      }
    }
  }

  const full = c.req.query("full") === "true" || refresh;
  const skipModel = c.req.query("model") === "false";
  const nodes = await projectRigNodesPayload(c, rigId, { full, skipModel });
  return c.json(nodes);
});

// GET /api/rigs/:rigId/nodes/:logicalId — node detail
// GET /api/rigs/:rigId/nodes/:logicalId/native-sessions?limit=&cursor=
// A seat's native sessions, newest first, by its node identity: how each began and every start into it, what was seen of a
// recap, when it ended and whether its record can still be read. Paged: pass nextCursor back as cursor for older ones. The
// node read's admission; no native ids or tokens.
nodesRoutes.get("/:logicalId/native-sessions", (c) => {
  const rigId = c.req.param("rigId")!;
  const logicalId = c.req.param("logicalId")!;
  const deps = getDeps(c);
  if (!deps.rigRepo.getRig(rigId)) return c.json({ error: `Rig "${rigId}" not found. List rigs with: rig ps` }, 404);
  const node = deps.rigRepo.db.prepare("SELECT id FROM nodes WHERE rig_id = ? AND logical_id = ?").get(rigId, logicalId) as { id: string } | undefined;
  if (!node) return c.json({ error: `Node "${logicalId}" not found in rig "${rigId}". Check node IDs with: rig ps --nodes` }, 404);
  const limitRaw = c.req.query("limit"), cursor = c.req.query("cursor") || undefined;
  const limit = limitRaw === undefined ? undefined : Number(limitRaw);
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) {
    return c.json({ error: "invalid_limit", message: `limit must be a whole number from 1 to ${NATIVE_SESSIONS_PAGE.max}.` }, 400);
  }
  const page = nativeSessionsForNode(deps.rigRepo.db, node.id, { limit, cursor });
  if (!page) return c.json({ error: "invalid_cursor", message: `'${cursor}' isn't one of this seat's native sessions. Start again without cursor.` }, 400);
  return c.json({ nodeId: node.id, ...page });
});

// GET /api/rigs/:rigId/nodes/:logicalId/context
// What this seat was told, in the order it meets it, each piece with where it came from (seat-context.ts). Read-only:
// the launch record, the seat's guidance file as it is now, its skills and the pointers it is told to run.
nodesRoutes.get("/:logicalId/context", (c) => {
  const rigId = c.req.param("rigId")!;
  const logicalId = c.req.param("logicalId")!;
  const deps = getDeps(c);
  if (!deps.rigRepo.getRig(rigId)) return c.json({ error: `Rig "${rigId}" not found. List rigs with: rig ps` }, 404);
  const context = readSeatContext(deps.rigRepo.db, rigId, logicalId);
  if (!context) return c.json({ error: `Node "${logicalId}" not found in rig "${rigId}". Check node IDs with: rig ps --nodes` }, 404);
  return c.json(context);
});

nodesRoutes.get("/:logicalId", async (c) => {
  const rigId = c.req.param("rigId")!;
  const logicalId = c.req.param("logicalId")!;
  const deps = getDeps(c);
  const rig = deps.rigRepo.getRig(rigId);
  if (!rig) return c.json({ error: `Rig "${rigId}" not found. List rigs with: rig ps` }, 404);
  const contextUsageStore = c.get("contextUsageStore" as never) as ContextUsageStore | undefined;
  const detail = contextUsageStore
    ? getNodeDetailWithContext(deps.rigRepo.db, rigId, logicalId, contextUsageStore)
    : getNodeDetail(deps.rigRepo.db, rigId, logicalId);
  if (!detail) return c.json({ error: `Node "${logicalId}" not found in rig "${rigId}". Check node IDs with: rig ps --nodes` }, 404);
  // Node DETAIL is a single node — the per-node tmux capture is cheap here, so
  // detail always runs the full fallback (freshest needs_input for the one seat).
  const [detailWithActivity] = await attachAgentActivity([detail], { ...inventoryCaptureOptions(deps.rigRepo.db, deps.shadowCapture), tmuxAdapter: deps.tmuxAdapter, activityStore: deps.agentActivityStore, seatActivity: deps.seatActivityService, captureFallback: true });
  const [detailWithTerminalAndWork] = attachTerminalActivityAndWork(detailWithActivity ? [detailWithActivity] : [detail], {
    db: deps.rigRepo.db,
    seatActivity: deps.seatActivityService,
    agentActivity: deps.agentActivityStore,
  });
  if (detail.canonicalSessionName && deps.agentActivityStore) {
    detail.latestHookActivity = deps.agentActivityStore.getLatestForNode({
      nodeId: detail.nodeId, sessionName: detail.canonicalSessionName,
      order: detail.runtime === "claude-code" ? "source" : "arrival",
    });
  }
  Object.assign(detail, {
    needsAttention: detailWithTerminalAndWork?.needsAttention,
    arbitratedNeedsInput: detailWithTerminalAndWork?.arbitratedNeedsInput,
    needsInputEvidence: detailWithTerminalAndWork?.needsInputEvidence,
    agentActivity: detailWithTerminalAndWork?.agentActivity,
    terminalActive: detailWithTerminalAndWork?.terminalActive,
    // ARCH RULING 3a947fb1: serve the raw lastActivityAt fact on node-detail too
    // (the list route serves the whole entry wholesale) — same per-seat surface.
    lastActivityAt: detailWithTerminalAndWork?.lastActivityAt,
    hasAssignedWork: detailWithTerminalAndWork?.hasAssignedWork,
    pendingWorkCount: detailWithTerminalAndWork?.pendingWorkCount,
    // Slice 13 fix 2 — same host attribution as the list route (see its comment).
    hostSelfId: getSelfHostId(),
  });

  // W3: detail is a single explicit seat, so this read-only filesystem
  // observation is allowed here. It is deliberately absent from the list path.
  const observer = c.get("permissionDriftObserver" as never) as PermissionDriftReader | undefined;
  if (observer) {
    const row = deps.rigRepo.db.prepare("SELECT id FROM nodes WHERE rig_id = ? AND logical_id = ?")
      .get(rigId, logicalId) as { id: string } | undefined;
    if (row) detail.permissionDrift = observer.diagnose(row.id);
  }

  // PL-019 item 5: surface in-progress qitems on node-detail when the
  // node has a session name (matches /graph payload's enrichment shape).
  if (detail.canonicalSessionName) {
    const rows = deps.rigRepo.db.prepare(
      `SELECT qitem_id, body, tier
         FROM queue_items
         WHERE state = 'in-progress' AND destination_session = ?
         ORDER BY ts_updated DESC
         LIMIT 3`
    ).all(detail.canonicalSessionName) as Array<{ qitem_id: string; body: string; tier: string | null }>;
    Object.assign(detail, {
      currentQitems: rows.map((r) => ({
        qitemId: r.qitem_id,
        bodyExcerpt: r.body.length > 80 ? `${r.body.slice(0, 80)}…` : r.body,
        tier: r.tier,
      })),
    });
  }

  // Enrich transcript info from TranscriptStore (not available to pure DB helper)
  const transcriptStore = c.get("transcriptStore" as never) as TranscriptStore | undefined;
  if (transcriptStore?.enabled && detail.canonicalSessionName) {
    const path = transcriptStore.getTranscriptPath(rig.rig.name, detail.canonicalSessionName);
    detail.transcript = {
      enabled: true,
      path,
      tailCommand: `rig transcript ${detail.canonicalSessionName} --tail 100`,
    };
  }

  return c.json(detail);
});

// POST /api/rigs/:rigId/nodes/:logicalId/launch
nodesRoutes.post("/:logicalId/launch", async (c) => {
  const rigId = c.req.param("rigId")!;
  const logicalId = c.req.param("logicalId")!;
  const { rigRepo, nodeLauncher } = getDeps(c);

  const rig = rigRepo.getRig(rigId);
  if (!rig) {
    return c.json({ ok: false, code: "rig_not_found", error: `Rig "${rigId}" not found` }, 404);
  }

  const seat = resolveLaunchSeat(rigRepo.db, rigId, rig, logicalId);
  if (!seat.ok) return c.json({ ok: false, code: seat.code, error: seat.error }, seat.code === "seat_ambiguous" ? 409 : 404);
  const node = rig.nodes.find((entry) => entry.logicalId === seat.logicalId)!;

  const body = await c.req.json().catch(() => ({})) as { snapshotId?: string; keepModel?: unknown; retryStartupFrom?: { member?: Record<string, unknown>; rigRoot?: string } };
  if (body.retryStartupFrom !== undefined) {
    const retry = body.retryStartupFrom;
    if (body.snapshotId || body.keepModel !== undefined || !retry || !retry.member || typeof retry.member !== "object" || Array.isArray(retry.member) || typeof retry.rigRoot !== "string") {
      return c.json({ ok: false, code: "invalid_retry", message: "Supply retryStartupFrom.member and an absolute rigRoot, without snapshotId or keepModel." }, 400);
    }
    const instantiator = c.get("podInstantiator" as never) as PodRigInstantiator | undefined;
    if (!instantiator) return c.json({ ok: false, code: "internal_error", message: "Pod instantiator unavailable" }, 500);
    const result = await instantiator.retryFirstStart(rigId, node.id, retry.member, retry.rigRoot);
    return c.json(result, result.ok ? 201 : processLimitsStatus(result.code) ?? (result.code === "failed" ? 500 : 409));
  }

  // A model the seat's original process ran, for this launch from that exact snapshot only.
  const keepModel = typeof body.keepModel === "string" ? body.keepModel.trim() : undefined;
  if (body.keepModel !== undefined && (!keepModel || typeof body.snapshotId !== "string" || !body.snapshotId.trim())) {
    return c.json({ ok: false, code: "invalid_keep_model", message: "keepModel needs a model id and the snapshotId of the launch it applies to." }, 400);
  }

  // A seat the idle reaper put to sleep keeps its session with a dead pane (a wake that failed leaves it so). Launching it
  // is the same resume the wake does, in that pane: a new session would collide with the kept one.
  const standby = body.snapshotId === undefined && !keepModel ? readStandbyStop(rigRepo.db, node.id) : null;
  if (node.podId || body.snapshotId !== undefined || standby) {
    if (body.snapshotId === undefined && !standby) {
      const instantiator = c.get("podInstantiator" as never) as PodRigInstantiator | undefined;
      const firstStart = await instantiator?.launchFirstMaterializedNode(rigId, node.id);
      if (firstStart) {
        if (firstStart.ok) (c.get("snapshotCapture" as never) as SnapshotCapture | undefined)?.captureSnapshot(rigId, "auto-rehydrate");
        return c.json(firstStart, firstStart.ok ? 201
          : processLimitsStatus(firstStart.code) ?? (firstStart.code === "target_liveness_unknown" ? 503 : 409));
      }
    }
    const { restoreOrchestrator } = getDeps(c);
    if (!restoreOrchestrator) {
      return c.json({ ok: false, code: "internal_error", error: "Restore orchestrator not available" }, 500);
    }
    const tmux = getDeps(c).tmuxAdapter;
    const guard = tmux?.deliveryGuard;
    const launchOpts = { expectedNodeId: node.id, snapshotId: body.snapshotId, ...(keepModel ? { keepModel } : {}), ...(await resumeLaunchOpts(c)) };
    // Under the seat's lifecycle lease, its kept session is read: a session tmux says is gone (the server answered) can't
    // be resumed in place, so the seat takes the ordinary launch, as before standby, from its snapshot. So does one on a
    // server that has ended: tmux can't be reached, and the process table shows the server the stop recorded is gone.
    // A session that's there, or one tmux couldn't be asked about with no such evidence, keeps the resume in its own pane
    // (an unknown isn't taken for gone).
    // A census begun now, inside the lease after the stop's record is read: a shared one already in flight may have begun
    // before the stop recorded its server, and would show that server missing.
    const census = (c.get("processCensus" as never) as (() => Promise<ProcessTableCensus | null>) | undefined) ?? readProcessTableCensusNow;
    // Entered: the lease admitted this request. A wake that changed the seat's occupant while it waited is refused by the
    // guard before that (guard_target_changed): the standby this launch read is gone, which is the resume's own
    // standby_changed refusal. Nothing is retried and no ordinary launch runs; errors after admission are left as they are.
    let entered = false;
    let resumed: Awaited<ReturnType<typeof restoreOrchestrator.launchSingleNode>> | null = null;
    try {
      resumed = standby && guard ? await guard.lifecycle([node.id], async () => {
        entered = true;
        const kept = await tmux.probeSession(standby.session).catch(() => null);
        if (kept?.state === "absent") return null;
        if (kept?.state === "transport_unavailable" && await standbyServerEnded(standby, census)) return null;
        return restoreOrchestrator.launchSingleNode(rigId, node.logicalId, { ...launchOpts, requireCurrentOccupant: true, standby });
      }) : null;
    } catch (error) {
      if (!entered && (error as { code?: string }).code === "guard_target_changed") {
        return c.json({ ok: false, code: "standby_changed",
          message: "The seat's standby stop changed while this launch waited (a wake resumed it, say), so nothing was launched." }, 409);
      }
      throw error;
    }
    const result = resumed ?? await restoreOrchestrator.launchSingleNode(rigId, node.logicalId, launchOpts);
    if (!result.ok) {
      return c.json(result, narrowLaunchErrorStatus(result.code));
    }
    const failedTarget = result.failedTargets?.find((n) => n.logicalId === node.logicalId);
    if (failedTarget) {
      return c.json({ ok: false, code: "target_liveness_unknown", error: `Target '${node.logicalId}' tmux probe failed (fail-closed). Cannot determine if seat is live.`, failedTargets: result.failedTargets }, 503);
    }
    const launchedNode = result.launched?.[0];
    if (launchedNode) {
      // OPR.0.4.3.20 FR-7 — a restore that landed awaiting-decision / attention_required
      // / failed is NOT a successful launch (no session is running). Never report it as
      // 201 ok:true — surface it honestly so the CLI exits non-zero.
      if (!launchStatusIsRunning(launchedNode.status)) {
        return c.json({
          ok: false, rigId, nodeId: launchedNode.nodeId, logicalId: launchedNode.logicalId,
          code: launchedNode.status, status: launchedNode.status, error: launchedNode.error,
          launched: result.launched, held: result.held, warnings: result.warnings,
          snapshotSelection: result.snapshotSelection, nonTargetEffects: result.nonTargetEffects,
        }, launchedNode.status === "failed" ? 500 : 409);
      }
      return c.json({ ok: true, rigId, nodeId: launchedNode.nodeId, logicalId: launchedNode.logicalId, launched: result.launched, held: result.held, alreadyRunning: result.alreadyRunning, warnings: result.warnings, snapshotSelection: result.snapshotSelection, nonTargetEffects: result.nonTargetEffects }, 201);
    }
    const alreadyRunningNode = result.alreadyRunning?.find((n) => n.logicalId === node.logicalId);
    if (alreadyRunningNode) {
      return c.json({ ok: true, rigId, nodeId: alreadyRunningNode.nodeId, logicalId: alreadyRunningNode.logicalId, code: "already_running", launched: result.launched, held: result.held, alreadyRunning: result.alreadyRunning, snapshotSelection: result.snapshotSelection, nonTargetEffects: result.nonTargetEffects });
    }
    return c.json(result);
  }

  const result = await nodeLauncher.launchNode(rigId, node.logicalId);

  if (!result.ok) {
    const status = result.code === "node_not_found" ? 404
      : result.code === "already_bound" ? 409
      : result.code === "invalid_session_name" ? 400
      // #3253: a seat whose process limit can't be applied; only an unverified check may pass on retry.
      : result.code === "process_limits_unverified" ? 409
      : /^process_limits_/.test(result.code) ? 422
      : 500;
    return c.json(result, status);
  }

  return c.json(result, 201);
});

/** #3253: the HTTP status of a launch refused for the seat's process limit, as the legacy launch maps it (only an
 *  unverified check may pass on retry: 409; the rest are 422); undefined for any other code. */
function processLimitsStatus(code: string | undefined): 409 | 422 | undefined {
  if (code === "process_limits_unverified") return 409;
  return code !== undefined && /^process_limits_/.test(code) ? 422 : undefined;
}

// POST /api/rigs/:rigId/nodes/launch-subset — multi-target managed subset launch
nodesRoutes.post("/launch-subset", async (c) => {
  const rigId = c.req.param("rigId")!;
  const { restoreOrchestrator } = getDeps(c);
  if (!restoreOrchestrator) {
    return c.json({ ok: false, code: "internal_error", error: "Restore orchestrator not available" }, 500);
  }
  const body = await c.req.json().catch(() => ({})) as { seats?: string[]; holdReason?: string; snapshotId?: string; plan?: boolean; nonTargetMode?: "unchanged" | "detach_and_hold" };
  if (!Array.isArray(body.seats) || body.seats.length === 0) {
    return c.json({ ok: false, code: "invalid_request", error: "Request body must include a non-empty 'seats' array of logical IDs" }, 400);
  }
  // Each seat may be named by its session name too. A name more than one seat answers to isn't launched: it's reported in
  // `ambiguousSeats` with its candidates, beside `unmatchedIds`, and the other seats go ahead. One that matches nothing is
  // passed on as given, and the launch reports it unmatched as before.
  const rig = getDeps(c).rigRepo.getRig(rigId);
  const seats: string[] = [];
  const ambiguousSeats: Array<{ seat: string; candidates: Array<{ logicalId: string; sessionName: string | null }>; message: string }> = [];
  for (const ref of body.seats) {
    const seat = rig && typeof ref === "string" ? resolveLaunchSeat(getDeps(c).rigRepo.db, rigId, rig, ref) : null;
    if (seat && !seat.ok && seat.code === "seat_ambiguous") {
      ambiguousSeats.push({ seat: ref, candidates: seat.candidates, message: seat.error });
      continue;
    }
    seats.push(seat?.ok ? seat.logicalId : ref);
  }
  const ambiguity = ambiguousSeats.length > 0 ? { ambiguousSeats } : {};
  if (seats.length === 0) {
    return c.json({ ok: false, code: "seat_ambiguous", error: "Each seat named matches more than one seat, so there is nothing to launch.", ...ambiguity }, 409);
  }
  const result = body.plan === true
    ? restoreOrchestrator.planNodeSubset(rigId, seats, { holdReason: body.holdReason, snapshotId: body.snapshotId, nonTargetMode: body.nonTargetMode })
    : await restoreOrchestrator.launchNodeSubset(rigId, seats, { holdReason: body.holdReason, snapshotId: body.snapshotId, namedSeats: true, ...(await resumeLaunchOpts(c)) });
  if (!result.ok) {
    return c.json({ ...result, ...ambiguity }, narrowLaunchErrorStatus(result.code));
  }
  // OPR.0.4.3.20 FR-7 — a target that landed awaiting-decision / attention_required /
  // failed is NOT launched (no running session). Success requires at least one running
  // launch AND zero non-running targets; otherwise surface ok:false + 409 so the CLI
  // exits non-zero and never prints a false "Launched".
  const launchedEntries = result.launched ?? [];
  const nonRunning = launchedEntries.filter((n) => !launchStatusIsRunning(n.status));
  const running = launchedEntries.filter((n) => launchStatusIsRunning(n.status));
  const status = nonRunning.length > 0 ? 409 : running.length > 0 ? 201 : 200;
  return c.json({ ...result, ...ambiguity, ok: nonRunning.length === 0 && result.ok }, status);
});

// GET /api/rigs/:rigId/nodes/:logicalId/preview?lines=N
//
// Preview Terminal v0 (PL-018): returns the seat's last N lines via
// SessionTransport.capture. Rate-limited per session through the
// daemon-side PreviewRateLimiter (default 1 sec window) so live polling
// from multiple panes doesn't hammer tmux.
//
// Returns 404 when the rig/node/session can't be resolved (UI surfaces
// this as "preview unavailable on this rig"). Returns 503 when
// SessionTransport is missing from context (degraded daemon).
const previewCaptures = new WeakMap<SessionTransport, Map<string, Promise<CaptureResult>>>();

/** Share only overlapping reads of the same seat and line count. Settled failures are never retained. */
async function capturePreview(transport: SessionTransport, sessionName: string, lines: number): Promise<CaptureResult> {
  let captures = previewCaptures.get(transport);
  if (!captures) { captures = new Map(); previewCaptures.set(transport, captures); }
  const key = JSON.stringify([sessionName, lines]);
  const existing = captures.get(key);
  if (existing) return existing;
  const pending = transport.capture(sessionName, { lines });
  captures.set(key, pending);
  try {
    return await pending;
  } finally {
    captures.delete(key);
  }
}

nodesRoutes.get("/:logicalId/preview", terminalAuthGuard(), async (c) => {
  const rigId = c.req.param("rigId")!;
  const logicalId = c.req.param("logicalId")!;
  const deps = getDeps(c);
  const sessionTransport = c.get("sessionTransport" as never) as SessionTransport | undefined;
  const rateLimiter = c.get("previewRateLimiter" as never) as PreviewRateLimiter<{
    content: string;
    lines: number;
    sessionName: string;
    capturedAt: string;
  }> | undefined;
  if (!sessionTransport) {
    return c.json({ error: "preview_unavailable", hint: "SessionTransport not configured on this daemon." }, 503);
  }

  const rig = deps.rigRepo.getRig(rigId);
  if (!rig) return c.json({ error: `Rig "${rigId}" not found.` }, 404);

  // Resolve canonical session name. The node-detail projector already
  // does this; we re-use the raw rig object to keep the route cheap.
  const node = rig.nodes.find((n) => n.logicalId === logicalId || n.id === logicalId);
  if (!node) return c.json({ error: `Node "${logicalId}" not found in rig "${rigId}".` }, 404);
  const sessionName = node.binding?.tmuxSession;
  if (!sessionName) {
    return c.json({
      error: "session_unbound",
      hint: "Node has no tmux session yet. Use rig up or rig launch to start the seat.",
    }, 409);
  }

  const linesRaw = c.req.query("lines");
  const linesParsed = linesRaw ? parseInt(linesRaw, 10) : NaN;
  // Clamp lines to a sensible range; default 50 matches the v0 UI pref.
  const lines = Number.isFinite(linesParsed) && linesParsed > 0
    ? Math.min(linesParsed, 1000)
    : 50;

  // Cache key includes the line count so a 50-line poll doesn't poison
  // a 200-line manual fetch (and vice versa).
  const cacheKey = `${sessionName}:${lines}`;
  const cached = rateLimiter?.get(cacheKey);
  if (cached) {
    return c.json(cached.payload);
  }

  const result = await capturePreview(sessionTransport, sessionName, lines);
  if (!result.ok) {
    return c.json({
      error: result.reason ?? "capture_failed",
      hint: result.error,
      sessionName,
    }, 502);
  }
  const payload = {
    content: result.content ?? "",
    lines: result.lines ?? lines,
    sessionName,
    capturedAt: new Date().toISOString(),
  };
  rateLimiter?.set(cacheKey, payload);
  return c.json(payload);
});

// POST /api/rigs/:rigId/nodes/:logicalId/open-cmux
nodesRoutes.post("/:logicalId/open-cmux", terminalAuthGuard(), async (c) => {
  const rigId = c.req.param("rigId")!;
  const logicalId = c.req.param("logicalId")!;
  const nodeCmuxService = c.get("nodeCmuxService" as never) as NodeCmuxService | undefined;

  if (!nodeCmuxService) {
    return c.json({ ok: false, error: "cmux service not available", code: "unavailable" }, 500);
  }

  const result = await nodeCmuxService.openOrFocusNodeSurface(rigId, logicalId);
  if (!result.ok && result.code === "not_found") {
    return c.json(result, 404);
  }
  return c.json(result);
});

// POST /api/rigs/:rigId/nodes/:logicalId/focus
nodesRoutes.post("/:logicalId/focus", async (c) => {
  const rigId = c.req.param("rigId")!;
  const logicalId = c.req.param("logicalId")!;
  const { rigRepo, cmuxAdapter } = getDeps(c);

  const rig = rigRepo.getRig(rigId);
  if (!rig) return c.json({ error: "rig not found" }, 404);

  const node = rig.nodes.find((n) => n.logicalId === logicalId);
  if (!node) return c.json({ error: "node not found" }, 404);

  const cmuxSurface = node.binding?.cmuxSurface;
  if (!cmuxSurface) {
    return c.json({ error: "node has no cmux surface binding" }, 409);
  }

  const result = await cmuxAdapter.focusSurface(cmuxSurface);
  return c.json(result);
});

// DELETE /api/rigs/:rigId/nodes/:logicalId
nodesRoutes.delete("/:logicalId", async (c) => {
  const rigId = c.req.param("rigId")!;
  const nodeRef = c.req.param("logicalId")!;
  const fallbackDestination = c.req.query("fallback");
  const { rigLifecycleService } = getDeps(c);
  if (!rigLifecycleService) {
    return c.json({ error: "Lifecycle service not available" }, 500);
  }

  const result = await rigLifecycleService.removeNode(rigId, nodeRef, { fallbackDestination });
  if (!result.ok) {
    const status = result.code === "rig_not_found" ? 404
      : result.code === "node_not_found" ? 404
      : result.code === "active_qitems" ? 409
      : result.code === "fallback_not_running" ? 409
      : result.code === "fallback_in_target" ? 409
      : result.code === "kill_failed" ? 409
      : 500;
    return c.json(result, status);
  }

  return c.json(result, 200);
});

// GET /api/sessions/:sessionName/preview?lines=N
//
// Preview Terminal v0 (PL-018) — session-keyed alias for /preview.
// Used by surfaces that hold a sessionName but not a (rigId, logicalId)
// pair (Steering Loop State panel, Slice Story View Topology tab).
// Behavior identical to the rig+node-keyed route otherwise.
sessionAdminRoutes.get("/:sessionName/preview", terminalAuthGuard(), async (c) => {
  const sessionName = c.req.param("sessionName")!;
  const sessionTransport = c.get("sessionTransport" as never) as SessionTransport | undefined;
  const rateLimiter = c.get("previewRateLimiter" as never) as PreviewRateLimiter<{
    content: string;
    lines: number;
    sessionName: string;
    capturedAt: string;
  }> | undefined;
  if (!sessionTransport) {
    return c.json({ error: "preview_unavailable", hint: "SessionTransport not configured on this daemon." }, 503);
  }

  const linesRaw = c.req.query("lines");
  const linesParsed = linesRaw ? parseInt(linesRaw, 10) : NaN;
  const lines = Number.isFinite(linesParsed) && linesParsed > 0
    ? Math.min(linesParsed, 1000)
    : 50;

  const cacheKey = `${sessionName}:${lines}`;
  const cached = rateLimiter?.get(cacheKey);
  if (cached) return c.json(cached.payload);

  const result = await capturePreview(sessionTransport, sessionName, lines);
  if (!result.ok) {
    return c.json({
      error: result.reason ?? "capture_failed",
      hint: result.error,
      sessionName,
    }, 502);
  }
  const payload = {
    content: result.content ?? "",
    lines: result.lines ?? lines,
    sessionName,
    capturedAt: new Date().toISOString(),
  };
  rateLimiter?.set(cacheKey, payload);
  return c.json(payload);
});

// POST /api/sessions/:sessionName/reconcile — OPR.0.3.4.3 no-launch reconcile.
// Adopt a LIVE hand-resumed canonical session back into its persisted node via
// the reconcile_session converge op (sugar over the topology spine). Never
// launches/kills/replays startup or writes input into the target pane.
sessionAdminRoutes.post("/:sessionName/reconcile", terminalAuthGuard(), async (c) => {
  const sessionName = c.req.param("sessionName")!;
  const claimService = c.get("claimService" as never) as ClaimService | undefined;
  const podInstantiator = c.get("podInstantiator" as never) as PodRigInstantiator | undefined;
  if (!claimService || !podInstantiator) {
    return c.json({ error: "Reconcile unavailable: claim service not configured on this daemon." }, 503);
  }

  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const rigId = typeof body["rigId"] === "string" ? body["rigId"] : undefined;
  const logicalId = typeof body["logicalId"] === "string" ? body["logicalId"] : undefined;
  if ((rigId && !logicalId) || (!rigId && logicalId)) {
    return c.json({ error: "rigId and logicalId must be provided together (or both omitted)." }, 400);
  }

  const converged = await convergeOp(
    { instantiator: podInstantiator, claimService },
    rigId ?? "",
    { kind: "reconcile_session", sessionName, rigId, logicalId },
    ".",
  );
  if (converged.kind !== "reconcile_session" || !converged.supported) {
    return c.json({ error: "Unexpected converge result for reconcile_session" }, 500);
  }
  const outcome = converged.outcome;

  if (!outcome.ok) {
    switch (outcome.code) {
      case "session_not_found":
      case "node_not_found":
      case "rig_not_found":
        return c.json(outcome, 404);
      case "node_mismatch":
        return c.json(outcome, 409);
      default:
        return c.json(outcome, 500);
    }
  }

  return c.json(outcome, 200);
});

// Deliberately separate from /reconcile: old daemons must return 404, never adopt. Each repair changes only its own record:
// the missing pane binding, or a proven launch's ownership of a session registered as claimed.
const repairRoute = (repair: "missing-pane" | "launch-ownership") => async (c: Context) => {
  const body: unknown = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return c.json({ error: "Supply a JSON object with optional rigId and logicalId." }, 400);
  }
  const input = body as Record<string, unknown>;
  for (const key of ["rigId", "logicalId"]) {
    if (input[key] !== undefined && (typeof input[key] !== "string" || !(input[key] as string).trim())) {
      return c.json({ error: `${key} must be a non-empty string.` }, 400);
    }
  }
  const rigId = input.rigId as string | undefined, logicalId = input.logicalId as string | undefined;
  if (!!rigId !== !!logicalId) return c.json({ error: "rigId and logicalId must be provided together (or both omitted)." }, 400);
  const claimService = c.get("claimService" as never) as ClaimService | undefined;
  const instantiator = c.get("podInstantiator" as never) as PodRigInstantiator | undefined;
  if (!claimService || !instantiator) return c.json({ error: `The ${repair === "missing-pane" ? "missing-pane" : "launch-ownership"} repair is unavailable on this daemon.` }, 503);
  const result = await convergeOp({ instantiator, claimService }, rigId ?? "", {
    kind: "reconcile_session", sessionName: c.req.param("sessionName")!, rigId, logicalId,
    ...(repair === "missing-pane" ? { repairMissingPane: true } : { repairLaunchOwnership: true }),
  }, ".");
  if (result.kind !== "reconcile_session" || !result.supported) return c.json({ error: "Unexpected repair result." }, 500);
  const outcome = result.outcome;
  if (outcome.ok) return c.json(outcome, 200);
  if (outcome.code === "tmux_unavailable") return c.json(outcome, 503);
  if (outcome.code === "repair_timed_out") return c.json(outcome, 504);
  if (outcome.code === "reconcile_error") return c.json(outcome, 500);
  return c.json(outcome, 409);
};
sessionAdminRoutes.post("/:sessionName/repair-missing-pane", terminalAuthGuard(), repairRoute("missing-pane"));
sessionAdminRoutes.post("/:sessionName/repair-launch-ownership", terminalAuthGuard(), repairRoute("launch-ownership"));

// POST /api/sessions/:sessionName/clear-attention — OPR.0.3.4.10.
sessionAdminRoutes.post("/:sessionName/clear-attention", terminalAuthGuard(), async (c) => {
  const sessionName = c.req.param("sessionName")!;
  const reconciler = c.get("seatAttentionReconciler" as never) as import("../domain/seat-attention-reconciler.js").SeatAttentionReconciler | undefined;
  if (!reconciler) {
    return c.json({ error: "Seat attention reconciler not configured on this daemon." }, 503);
  }
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const reason = typeof body["reason"] === "string" ? body["reason"].trim() : undefined;
  const result = await reconciler.clearAttention(sessionName, reason ? { reason } : undefined);
  if (!result.ok) {
    return c.json(result, result.code === "not_in_attention" ? 409 : 422);
  }
  return c.json(result, 200);
});

// POST /api/sessions/:sessionName/resume-token — OPR.0.4.0.22.
// Managed, attested, audited SET of a seat's durable resume token (the
// host-upgrade de-risk gate; replaces the manual-SQLite-edit anti-pattern).
// GUARDED by terminalAuthGuard() (credential write). The raw token arrives in
// the request BODY (the CLI reads it from stdin, never argv) and is NEVER
// echoed back, placed in an error message, logged, or written to the audit
// event — it is credential-class.
sessionAdminRoutes.post("/:sessionName/resume-token", terminalAuthGuard(), async (c) => {
  const sessionName = c.req.param("sessionName")!;
  const { sessionRegistry } = getDeps(c);
  const eventBus = c.get("eventBus" as never) as EventBus | undefined;

  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const reason = typeof body["reason"] === "string" ? body["reason"].trim() : "";
  if (!reason) {
    return c.json({ error: "missing_reason", message: "set-resume-token requires --reason (operator attestation)." }, 400);
  }

  const ctx = sessionRegistry.findResumeContextByName(sessionName);
  if (!ctx) {
    return c.json({ error: "session_not_found", message: `Session '${sessionName}' not found.` }, 404);
  }

  // FR-2: validate per runtime; reject malformed. The error is redacted (it
  // never contains the token value). Community harnesses with an installed
  // preset declaring `resume: true` persist `community:<runtime>` (#4551).
  let validation: { ok: true; resumeType: string; token: string } | { ok: false; error: string };
  if (isCommunityHarnessRuntime(ctx.runtime)) {
    const preset = loadCommunityHarnessPreset(ctx.runtime);
    if (!preset.ok) {
      return c.json({
        error: "invalid_token",
        message: `set-resume-token requires an installed community harness preset for "${ctx.runtime}" with resume enabled.`,
      }, 422);
    }
    if (!preset.preset.resume) {
      return c.json({
        error: "invalid_token",
        message: `Community harness "${ctx.runtime}" does not declare resume support (resume: true).`,
      }, 422);
    }
    if (preset.preset.protocol === "pi-rpc") {
      const fileValidation = validateSessionFileFormat(body["token"], ctx.runtime);
      validation = fileValidation.ok
        ? { ok: true, resumeType: `community:${ctx.runtime}`, token: fileValidation.token }
        : fileValidation;
    } else {
      validation = validateCommunityResumeToken(ctx.runtime, body["token"]);
    }
  } else {
    validation = validateResumeToken(ctx.runtime, body["token"]);
  }
  if (!validation.ok) {
    return c.json({ error: "invalid_token", message: validation.error }, 422);
  }

  // FR-1: operator/attested provenance OUTRANKS hook/scrape.
  sessionRegistry.updateResumeToken(ctx.sessionId, validation.resumeType, validation.token, "operator");

  // FR-5: append-only audit event — NO raw token.
  if (eventBus) {
    eventBus.emit({
      type: "session.resume_token_set",
      rigId: ctx.rigId,
      nodeId: ctx.nodeId,
      sessionName,
      sessionId: ctx.sessionId,
      resumeType: validation.resumeType,
      previousProvenance: (ctx.currentProvenance as "hook" | "scrape" | "operator" | null) ?? null,
      newProvenance: "operator",
      source: "operator_set",
      reason,
      redacted: true,
    });
  }

  // Response carries NO token (FR-2 redaction).
  return c.json({
    ok: true,
    sessionName,
    resumeType: validation.resumeType,
    provenance: "operator",
    previousProvenance: ctx.currentProvenance ?? null,
    reason,
    redacted: true,
  }, 200);
});

// POST /api/sessions/:sessionRef/unclaim
sessionAdminRoutes.post("/:sessionRef/unclaim", terminalAuthGuard(), async (c) => {
  const sessionRef = c.req.param("sessionRef")!;
  const { rigLifecycleService } = getDeps(c);
  if (!rigLifecycleService) {
    return c.json({ error: "Lifecycle service not available" }, 500);
  }

  const result = await rigLifecycleService.unclaimSession(sessionRef);
  if (!result.ok) {
    const status = result.code === "session_not_found" ? 404 : 409;
    return c.json(result, status);
  }

  return c.json(result, 200);
});

// Cap the served suffix — the caller polls; a runaway record must not become a runaway response.
const MAX_SUFFIX_BYTES = 8 * 1024 * 1024;

/** A record line type a caller may ask to leave out (`omit`): a top-level "type" value. */
const OMIT_TYPE = /^[a-z][a-z0-9_.-]{0,63}$/, OMIT_MAX = 8;
/** The marker's own type, so no real record line is taken for one. */
const OMITTED_MARKER = "openrig.omitted";

/** The byte window both record routes take: `sinceBytes`, an optional exclusive end `untilBytes` that needs it, and an
 *  optional `omit` (comma-separated line types, which also needs it). Answers a 400 Response for a malformed value. */
function recordByteWindow(c: Context): { since: number; sinceRaw: string | undefined; until: number | undefined; omit: string[] | undefined; find?: string } | Response {
  const sinceRaw = c.req.query("sinceBytes");
  const since = sinceRaw === undefined ? 0 : Number(sinceRaw);
  if (!Number.isSafeInteger(since) || since < 0 || sinceRaw === "") {
    return c.json({ error: "invalid_since_bytes", message: "sinceBytes must be a non-negative safe integer." }, 400);
  }
  const omitRaw = c.req.query("omit");
  let omit: string[] | undefined;
  if (omitRaw !== undefined) {
    const types = omitRaw.split(",");
    if (sinceRaw === undefined || types.length > OMIT_MAX || types.some((t) => !OMIT_TYPE.test(t))) {
      return c.json({ error: "invalid_omit", message: `omit must be 1-${OMIT_MAX} comma-separated record line types (lowercase letters, digits, '.', '_' or '-'), and needs sinceBytes.` }, 400);
    }
    omit = [...new Set(types)];
  }
  const find = c.req.query("find");
  if (find !== undefined && (sinceRaw === undefined || !find || find.length > FIND_MAX || /[\r\n]/.test(find) || omit)) {
    return c.json({ error: "invalid_find", message: `find must be 1-${FIND_MAX} characters with no line break (a record's lines hold none), needs sinceBytes, and can't be combined with omit.` }, 400);
  }
  const untilRaw = c.req.query("untilBytes");
  if (untilRaw === undefined) return { since, sinceRaw, until: undefined, omit, ...(find !== undefined ? { find } : {}) };
  const until = Number(untilRaw);
  if (sinceRaw === undefined || untilRaw === "" || !Number.isSafeInteger(until) || until <= since) {
    return c.json({ error: "invalid_until_bytes", message: "untilBytes must be a safe integer greater than sinceBytes, and needs sinceBytes." }, 400);
  }
  return { since, sinceRaw, until, omit, ...(find !== undefined ? { find } : {}) };
}

/** Leave out the whole lines of `buf` whose top-level type is in `omit`, each replaced by a same-offset marker: one JSON
 *  line {"type":"openrig.omitted","omittedType":t,"bytes":n}, where n is the left-out line's length in bytes without its
 *  newline, which is kept. A caller restores record offsets by counting a marker line as n bytes (or by padding it back to
 *  n). Only lines that start and end inside the served bytes are candidates: the first segment (it may begin mid-line,
 *  unless the read started at the record's start) and a last segment with no newline are served as they are, and so is
 *  any line that doesn't parse or whose marker wouldn't be shorter. */
function omitLines(buf: Buffer, fromRecordStart: boolean, omit: Set<string>): Buffer {
  const parts: Buffer[] = [];
  let kept = 0, at = 0;
  if (!fromRecordStart) { const nl = buf.indexOf(0x0a); if (nl < 0) return buf; at = nl + 1; }
  const needles = [...omit].map((t) => Buffer.from(`"${t}"`));
  for (let nl = buf.indexOf(0x0a, at); nl >= 0; at = nl + 1, nl = buf.indexOf(0x0a, at)) {
    const line = buf.subarray(at, nl);
    if (!needles.some((n) => line.includes(n))) continue;
    let type: unknown;
    try { type = (JSON.parse(line.toString("utf8")) as { type?: unknown })?.type; } catch { continue; }
    if (typeof type !== "string" || !omit.has(type)) continue;
    const marker = Buffer.from(JSON.stringify({ type: OMITTED_MARKER, omittedType: type, bytes: line.length }));
    if (marker.length >= line.length) continue;
    parts.push(buf.subarray(kept, at), marker); kept = nl;
  }
  if (!parts.length) return buf;
  parts.push(buf.subarray(kept));
  return Buffer.concat(parts);
}

/** Find in a record (`find`): the literal is matched in the record's raw bytes, ASCII letters either case, newest first. */
/** At most two record scans at once on this daemon; a third waits up to 10 s for a slot, then is told the daemon is busy. */
const findSlots = createScanSlots(2, 10_000);
const FIND_MAX = 256, FIND_CHUNK = 4 * 1024 * 1024, FIND_HITS = 60, FIND_MS = 2000, FIND_LINE = 256 * 1024, FIND_HEAD = 4096;
/** At most this many bytes of lines in one find answer (like MAX_SUFFIX_BYTES for reads): a paired machine's slow link carries a step
 *  in seconds, and the scan goes on from where the budget stopped it. */
const FIND_BYTES = 4 * 1024 * 1024;
/** A pattern over a latin1 decoding of the bytes (one char per byte): each byte of the literal as itself, ASCII letters as [xX]. */
function findPattern(literal: string): RegExp {
  let src = "";
  for (const b of Buffer.from(literal, "utf8")) {
    const ch = String.fromCharCode(b), lo = ch.toLowerCase(), up = ch.toUpperCase();
    src += /[a-z]/i.test(ch) && b < 0x80 ? `[${lo}${up}]` : `\\x${b.toString(16).padStart(2, "0")}`;
  }
  return new RegExp(src, "g");
}
type FindHit = { offset: number; bytes: number; line?: string; head?: string; long?: true };
/** Scan [since, end) of an open record backward, a chunk at a time, yielding to the event loop between chunks: the lines that
 *  hold the literal, newest first, until `maxHits` lines, `maxMs`, or since. A line of at most FIND_LINE bytes comes back whole;
 *  a longer one by its offset, size and first FIND_HEAD bytes (long). -> hits, scannedFrom (the line start down to which every
 *  line was examined: the next scan ends there), done (since reached). `end` must be a line start or the record's end. */
export async function findInRecord(handle: Pick<import("node:fs/promises").FileHandle, "read">, o: { since: number; end: number; literal: string;
  maxHits?: number; maxMs?: number; maxBytes?: number; now?: () => number; signal?: AbortSignal }): Promise<{ hits: FindHit[]; scannedFrom: number; done: boolean; scannedAt?: string }> {
  const pattern = findPattern(o.literal), width = Buffer.byteLength(o.literal), now = o.now ?? Date.now, t0 = now();
  const maxHits = o.maxHits ?? FIND_HITS, maxMs = o.maxMs ?? FIND_MS, maxBytes = o.maxBytes ?? FIND_BYTES, hits: FindHit[] = [];
  let sent = 0;
  const full = () => hits.length >= maxHits || sent >= maxBytes;
  // What a hit of this many bytes adds to the answer (a long line: its head), and whether it still fits: the budget is checked with the next
  // hit in it, so an answer never passes maxBytes; the first hit always goes, so a scan always moves on.
  const cost = (bytes: number) => (bytes <= FIND_LINE ? bytes : FIND_HEAD);
  const fits = (bytes: number) => hits.length < maxHits && (hits.length === 0 || sent + cost(bytes) <= maxBytes);
  const keep = (h: FindHit) => { hits.push(h); sent += h.line !== undefined ? h.bytes : FIND_HEAD; };
  const read = async (from: number, to: number) => { const b = Buffer.alloc(to - from); const { bytesRead } = await handle.read(b, 0, b.length, from); return b.subarray(0, bytesRead); };
  const hit = async (start: number, stop: number, buf?: Buffer): Promise<FindHit> => {
    const bytes = stop - start;
    if (bytes <= FIND_LINE) return { offset: start, bytes, line: (buf ?? await read(start, stop)).toString("utf8") };
    return { offset: start, bytes, head: (await read(start, start + FIND_HEAD)).toString("utf8"), long: true };
  };
  // stop: a hit that doesn't fit the budget ends this scan (the next one starts at it); without it the loop read the same chunk again until
  // the clock ran out.
  let e = o.end, chunks = 0, stop = false;
  while (e > o.since && !full() && !stop) {
    if (chunks++ && now() - t0 >= maxMs) break;
    if (o.signal?.aborted) break;   // its reader has gone: no one reads the rest
    const s = Math.max(o.since, e - FIND_CHUNK), buf = await read(s, e);
    // The first line start inside the chunk; its last byte is the newline that ends the line before e, which starts no line in it.
    const nl = s === o.since ? -1 : buf.subarray(0, buf.length - 1).indexOf(0x0a);
    if (nl < 0 && s > o.since) {
      // One line longer than a chunk: walk back to its start, looking for the literal in each piece (pieces overlap by its width).
      let found = pattern.test(buf.toString("latin1")), from = s, start = -1;
      pattern.lastIndex = 0;
      while (from > o.since && start < 0) {
        // Its reader has gone: stop here, unfinished. e is still a line start, so nothing resumes mid-line.
        if (o.signal?.aborted) return { hits, scannedFrom: Math.max(e, o.since), done: false };
        const a = Math.max(o.since, from - FIND_CHUNK), piece = await read(a, Math.min(from + width - 1, e));
        const k = piece.subarray(0, from - a).lastIndexOf(0x0a);
        if (k >= 0) start = a + k + 1;
        else if (a === o.since) start = o.since;
        if (!found) { found = pattern.test(piece.toString("latin1", k >= 0 ? k + 1 : 0)); pattern.lastIndex = 0; }
        from = a;
        await new Promise((r) => setImmediate(r));
      }
      // A hit that doesn't fit the budget is left for the next scan, which ends at this line's end (e) and so finds it again.
      if (found && !fits(e - start)) break;
      if (found) keep(await hit(start, e));
      e = start;
      continue;
    }
    // Whole lines from the chunk's first line start (or since) to e; the cut line before it is read again with the next chunk.
    // Where each matching line starts and ends (numbers only: a chunk dense with matches costs no strings), then the newest ones taken.
    const first = nl < 0 ? 0 : nl + 1, text = buf.toString("latin1", first), found: number[] = [];
    let lastLine = -1;
    for (let m = pattern.exec(text); m; m = pattern.exec(text)) {
      const a = text.lastIndexOf("\n", m.index) + 1;
      if (a === lastLine) continue;
      lastLine = a;
      const z = text.indexOf("\n", m.index), b = z < 0 ? text.length : z;
      found.push(a, b);
      pattern.lastIndex = b + 1;
    }
    pattern.lastIndex = 0;
    // Every line in [s + first, e) is examined. At the hit cap or the byte budget, the next scan ends at the line after the newest one
    // not taken.
    let next = s === o.since ? o.since : s + first;
    for (let k = found.length - 2; k >= 0; k -= 2) {
      const a = found[k]!, b = found[k + 1]!;
      if (!fits(b - a)) { next = s + first + b + 1; stop = true; break; }
      keep(await hit(s + first + a, s + first + b, buf.subarray(first + a, first + b)));
    }
    e = next;
    await new Promise((r) => setImmediate(r));
  }
  const scannedFrom = Math.max(e, o.since);
  // When the line the scan stopped at was written, so a page can say how far back it has looked: the first "timestamp" from there on, in
  // the next 64 KiB (a line with none, a tool result say, takes the next line's).
  const at = scannedFrom > o.since ? /"timestamp"\s*:\s*"([0-9T:.+\-Z]{10,40})"/.exec((await read(scannedFrom, Math.min(o.end, scannedFrom + 16 * FIND_HEAD))).toString("latin1"))?.[1] : undefined;
  return { hits, scannedFrom, done: e <= o.since, ...(at && Number.isFinite(Date.parse(at)) ? { scannedAt: at } : {}) };
}

/** Serve a native record's identity and, with sinceBytes, its raw suffix: the one reader the current and earlier record
 *  routes share. Identity and bytes come from the same open file; appends preserve the identity, and replacing a record at
 *  the same path changes it, even if its native id is unchanged. Throws when the file can't be opened or read.
 *  With `until` (the optional untilBytes), the suffix is [since, min(until, totalBytes)), still capped at MAX_SUFFIX_BYTES;
 *  the answer then carries `untilBytes`, the exclusive end offset of the bytes served, and `truncated` says the cap left
 *  out bytes before that bound. A Core without untilBytes ignores the parameter and omits the field, so its presence
 *  alone tells a caller the bound was honoured. Without `until` the answer is unchanged.
 *  With `omit`, the same bytes are read (the window and the cap are counted in record bytes), and each whole line of an
 *  omitted type is served as a same-offset marker (omitLines); the answer then carries `omit`, the types left out, and a
 *  Core without the option ignores it and omits the field. */
function serveNativeRecord(c: Context, o: {
  fs: typeof import("node:fs"); path: string; generation: string | null; sessionId: string; runtime: string; since: number; sinceRaw: string | undefined;
  until?: number; omit?: string[]; find?: string; checkIdentity: boolean; mismatchCode: string; receipt: Record<string, unknown>; assertCurrent?: () => void;
}): Response | Promise<Response> {
  const { fs } = o;
  const fd = fs.openSync(o.path, "r");
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error("record is not a regular file");
    const totalBytes = stat.size;
    const generationId = JSON.stringify([o.generation, o.sessionId, o.path, stat.dev, stat.ino, stat.birthtimeMs]);
    if (o.checkIdentity) {
      // Native records are append-only. Identify the opened file at its first identity-bearing line,
      // rather than parsing megabytes of old conversation again on every suffix poll.
      let pending = "", nativeId: string | undefined;
      for (let offset = 0; offset < Math.min(totalBytes, MAX_SUFFIX_BYTES) && nativeId === undefined;) {
        const chunk = Buffer.alloc(Math.min(64 * 1024, totalBytes - offset, MAX_SUFFIX_BYTES - offset));
        const n = fs.readSync(fd, chunk, 0, chunk.length, offset);
        if (!n) break;
        pending += chunk.subarray(0, n).toString("utf8"); offset += n;
        for (let newline = pending.indexOf("\n"); newline >= 0; newline = pending.indexOf("\n")) {
          const line = pending.slice(0, newline); pending = pending.slice(newline + 1);
          // The one identity rule (native-record-identity.ts), shared with the overhead read.
          nativeId = nativeIdFromLine(line, o.runtime);
          if (nativeId !== undefined) break;
        }
      }
      if (nativeId !== o.sessionId) {
        return c.json({ error: o.mismatchCode, message: "The opened record does not identify the selected native conversation." }, 409);
      }
    }
    o.assertCurrent?.();
    if (o.sinceRaw === undefined) return c.json({ generationId, sessionId: o.sessionId, runtime: o.runtime, totalBytes, ...o.receipt });
    if (o.since > totalBytes) return c.json({ error: "record_truncated", message: "Generation record shrank below the requested byte boundary." }, 409);
    const end = o.until === undefined ? totalBytes : Math.min(o.until, totalBytes);
    if (o.find !== undefined) return findAnswer(c, { ...o, find: o.find, end, totalBytes, generationId, stat });
    const length = Math.min(end - o.since, MAX_SUFFIX_BYTES);
    const buf = Buffer.alloc(length);
    const read = fs.readSync(fd, buf, 0, length, o.since);
    const served = o.omit ? omitLines(buf.subarray(0, read), o.since === 0, new Set(o.omit)) : buf.subarray(0, read);
    return c.json({ generationId, sessionId: o.sessionId, runtime: o.runtime, totalBytes, ...o.receipt, suffix: served.toString("utf8"),
      truncated: end - o.since > read, ...(o.until === undefined ? {} : { untilBytes: o.since + read }), ...(o.omit ? { omit: o.omit } : {}) });
  } finally {
    fs.closeSync(fd);
  }
}

/** serveNativeRecord's `find`: scan [since, end) of the same file (checked again by device, inode and birth time once it is open
 *  for the scan, so a record replaced since its identity read is refused, never scanned). The answer carries the identity, `find`
 *  (echoed, so a caller can tell a Core that scans from one that served a suffix), the hits, scannedFrom and done. */
async function findAnswer(c: Context, o: { fs: typeof import("node:fs"); path: string; sessionId: string; runtime: string; since: number;
  find: string; end: number; totalBytes: number; generationId: string; receipt: Record<string, unknown>; stat: import("node:fs").Stats;
  assertCurrent?: () => void }): Promise<Response> {
  // A reader that has gone (its request aborted) leaves the line, and a scan it started stops (createScanSlots, findInRecord).
  const signal: AbortSignal | undefined = c.req.raw?.signal;
  const release = await findSlots.take(signal);
  if (!release) return c.json({ error: "find_busy", message: "This machine is already searching other conversations; try again in a moment." }, 503);
  let handle: import("node:fs/promises").FileHandle;
  try { handle = await o.fs.promises.open(o.path, "r"); } catch (err) { release(); throw err; }
  try {
    const now = await handle.stat();
    if (now.dev !== o.stat.dev || now.ino !== o.stat.ino || now.birthtimeMs !== o.stat.birthtimeMs || now.size < o.end) {
      return c.json({ error: "record_changed", message: "The record changed while it was being searched." }, 409);
    }
    // The occupant checked again now the scan starts: the seat may have changed occupant while this waited for a slot, and the file being the
    // same one says nothing about that (CodeRabbit on #5312). A change throws, refused by the route as at the first check.
    o.assertCurrent?.();
    const found = await findInRecord(handle, { since: o.since, end: o.end, literal: o.find, signal });
    return c.json({ generationId: o.generationId, sessionId: o.sessionId, runtime: o.runtime, totalBytes: o.totalBytes, ...o.receipt,
      find: o.find, hits: found.hits, scannedFrom: found.scannedFrom, done: found.done, ...(found.scannedAt ? { scannedAt: found.scannedAt } : {}) });
  } finally {
    try { await handle.close(); } finally { release(); }
  }
}

// GET /api/sessions/:sessionName/generation-record?sinceBytes=N[&untilBytes=M]
// (and generation-record-expected): untilBytes ends the suffix early and comes back as the served end (serveNativeRecord).
// Mechanics-gate fix (desk ruling d9b3989a): the CONSUMPTION-BY-EFFECT source for `rig walk`.
// Serves the seat's current-generation append-only conversation record identity plus the suffix
// from sinceBytes. Claude uses its context sidecar; Codex joins the current bound pane/process
// to its native thread and then the existing context store's thread table — never a pane snapshot
// or a transcript-recency search. Refuses LOUD when the seat has no resolvable record: verification is
// impossible, never receive an empty success.
// Round-2 (r2 HIGH-2): raw conversation bytes with no transcript redaction — a TERMINAL-CLASS
// surface behind the same bearer gate as its neighbors (401/401/200; null-token loopback passes).
const generationRecord = async (c: Context) => {
  // #3886: load before identity checks; no await may separate their closing read from openSync.
  const fs = await import("node:fs");
  const sessionName = c.req.param("sessionName")!;
  let expected: ExpectedConversation | undefined;
  if (c.req.path.endsWith("/generation-record-expected")) {
    try { expected = expectedConversation({ nodeId: c.req.query("expectedNodeId"), sessionName,
      runtime: c.req.query("expectedRuntime"), nativeId: c.req.query("expectedNativeId") }); }
    catch (error) { return c.json({ error: "invalid_expected_identity", message: (error as Error).message }, 400); }
  }
  const store = c.get("contextUsageStore" as never) as ContextUsageStore | undefined;
  if (!store) {
    return c.json({ error: expected ? "expected_identity_unavailable" : "unsupported_runtime", message: "No context-usage store on this daemon; the seat's generation record cannot be resolved." }, 409);
  }
  const { sessionRegistry: registry, tmuxAdapter } = getDeps(c);
  const context = registry?.findResumeContextByName(sessionName);
  const occupant = context ? registry.currentOccupantTenure(context.nodeId) : null;
  const runtime = context?.runtime ?? "claude-code";
  let transcriptPath: string | null;
  let sessionId: string | null;
  let original: Awaited<ReturnType<typeof resolveExpectedConversation>> | undefined;
  if (expected) {
    try { original = await resolveExpectedConversation(expected, registry, tmuxAdapter, store);
      sessionId = original.identity.nativeId; transcriptPath = original.path;
    } catch (error) { return c.json({ error: error instanceof DeliveryGuardError ? error.code : "expected_identity_unavailable", message: (error as Error).message }, 409); }
  } else if (runtime === "codex") {
    try {
      original = await resolveVerifiedConversation({ nodeId: context!.nodeId, sessionName, runtime: "codex" }, registry, tmuxAdapter, store);
      sessionId = original.identity.nativeId;
      transcriptPath = original.path;
    } catch (error) { return c.json({ error: "record_identity_unverified",
      message: error instanceof DeliveryGuardError && error.code === "expected_identity_mismatch"
        ? `The occupant binding changed while resolving '${sessionName}'.` : (error as Error).message }, 409); }
  } else {
    const usage = store.readAndNormalize(sessionName);
    transcriptPath = usage.transcriptPath;
    sessionId = usage.sessionId;
  }
  if (!transcriptPath || !sessionId) {
    return c.json({ error: "unsupported_runtime", message: `No current-generation record resolves for '${sessionName}' (${runtime}) — consumption cannot be verified for this seat.` }, 409);
  }
  const byteWindow = recordByteWindow(c);
  if (byteWindow instanceof Response) return byteWindow;
  const { since, sinceRaw, until, omit, find } = byteWindow;
  try {
    if (expected) { original = await resolveExpectedConversation(expected, registry, tmuxAdapter, store); transcriptPath = original.path; }
    original?.assertCurrent();
    return await serveNativeRecord(c, {
      fs, path: original?.path ?? transcriptPath, generation: original?.generation ?? occupant?.generationUuid ?? null, sessionId, runtime,
      since, sinceRaw, until, omit, find, checkIdentity: runtime === "codex" || !!expected, mismatchCode: expected ? "expected_identity_mismatch" : "record_identity_mismatch",
      receipt: expected ? { checkedIdentity: expected, identityContract: 1 as const } : {}, assertCurrent: () => original?.assertCurrent(),
    });
  } catch (err) {
    return c.json({ error: expected ? err instanceof DeliveryGuardError ? err.code : "expected_identity_unavailable"
      : err instanceof DeliveryGuardError ? "record_identity_unverified" : "record_unreadable", message: `Generation record for '${sessionName}' is unreadable: ${(err as Error).message}` }, 409);
  }
};
// GET /api/sessions/:sessionName/generation-record-session?nodeId=<node>&session=<entry id>&sinceBytes=N[&untilBytes=M]
// An EARLIER native session's record, chosen by the id its native-sessions entry carries for this seat's node: the native id
// and runtime Core recorded for that session pick the file, never a native id from the caller. The same terminal class,
// raw bytes and response as generation-record (not a redacted transcript).
const earlierSessionRecord = async (c: Context) => {
  const fs = await import("node:fs");
  const sessionName = c.req.param("sessionName")!;
  const nodeId = c.req.query("nodeId") ?? "", entryId = c.req.query("session") ?? "";
  if (!nodeId || !entryId) return c.json({ error: "invalid_session_ref", message: "nodeId and session (a native-sessions entry id) are required." }, 400);
  const registry = c.get("sessionRegistry" as never) as SessionRegistry;
  const seats = registry.db.prepare("SELECT 1 FROM sessions WHERE node_id = ? AND session_name = ? LIMIT 1").get(nodeId, sessionName);
  const ref = seats ? nativeSessionRecord(registry.db, nodeId, entryId) : null;
  if (!ref) return c.json({ error: "session_not_for_node", message: `'${entryId}' isn't a native session of '${sessionName}' on this node.` }, 409);
  if (!ref.nativeId || (ref.runtime !== "claude-code" && ref.runtime !== "codex")) {
    return c.json({ error: "unsupported_runtime", message: `No native record is read for that session of '${sessionName}' (${ref.runtime ?? "unknown runtime"}${ref.nativeId ? "" : ", no native id recorded"}).` }, 409);
  }
  if (ref.record === "absent") return c.json({ error: "record_gone", message: `That session's native record is no longer in the seat's ${ref.runtime} home.` }, 404);
  if (ref.record === "unknown" || ref.record === null) return c.json({ error: "record_unreadable", message: `That session's native record couldn't be looked for in the seat's ${ref.runtime} home.` }, 409);
  const byteWindow = recordByteWindow(c);
  if (byteWindow instanceof Response) return byteWindow;
  const { since, sinceRaw, until, omit, find } = byteWindow;
  try {
    return await serveNativeRecord(c, { fs, path: ref.record, generation: `session:${entryId}`, sessionId: ref.nativeId, runtime: ref.runtime,
      since, sinceRaw, until, omit, find, checkIdentity: true, mismatchCode: "record_identity_mismatch", receipt: { session: entryId } });
  } catch (err) {
    return c.json({ error: "record_unreadable", message: `That session's record for '${sessionName}' is unreadable: ${(err as Error).message}` }, 409);
  }
};
sessionAdminRoutes.get("/:sessionName/generation-record-session", terminalAuthGuard(), earlierSessionRecord);
sessionAdminRoutes.get("/:sessionName/generation-record", terminalAuthGuard(), generationRecord);
sessionAdminRoutes.get("/:sessionName/generation-record-expected", terminalAuthGuard(), generationRecord);
