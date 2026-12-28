import { readRestorePoolState } from "../domain/seat-pool-slots.js";
import { expectedConversation, resolveExpectedConversation, type ExpectedConversation } from "../domain/expected-conversation.js";
import { reserveOperation, validOperationId } from "../domain/operation-correlation.js";
import { seatRuntimeHome } from "../domain/seat-runtime-home.js";
import type { ContextUsageStore } from "../domain/context-usage-store.js";
// The TUI's selection/consent boundary. State comes from existing repositories;
// effects remain owned by kernel materialization, restore, and seat lifecycle.
import { Hono, type Context } from "hono";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type Database from "better-sqlite3";
import type { RigRepository } from "../domain/rig-repository.js";
import type { SessionRegistry } from "../domain/session-registry.js";
import type { SnapshotRepository } from "../domain/snapshot-repository.js";
import type { SnapshotCapture } from "../domain/snapshot-capture.js";
import { restoreLaunchCwd, type RestoreOrchestrator } from "../domain/restore-orchestrator.js";
import type { RuntimeAdapter } from "../domain/runtime-adapter.js";
import type { PodRigInstantiator } from "../domain/rigspec-instantiator.js";
import type { ResumeMetadataRefresher } from "../domain/resume-metadata-refresher.js";
import { isMissingTmuxServer, type TmuxAdapter } from "../adapters/tmux.js";
import type { Node, RigWithRelations, Snapshot, SnapshotData } from "../domain/types.js";
import { defaultProbeRuntimes, prepareNewKernelCwd } from "../domain/kernel-boot.js";
import { SettingsStore } from "../domain/user-settings/settings-store.js";
import { buildRestorePlanPreview, collectPreviewSessionRows } from "../domain/restore-plan-preview.js";
import { piWrittenConversationForecast } from "../domain/pi-written-conversation.js";
import { seatsStoppedBeforeStart } from "../domain/seat-stop-before-start.js";
import { assessCurrentStateRehydrateEligibility } from "../domain/rehydrate-eligibility.js";
import { currentRestoreSnapshot } from "../domain/current-restore-snapshot.js";
import { currentOriginal, latestRuntimeHomeRecord, observeRuntimeHome, readRuntimeHomeState, selectedHomePlan, type RuntimeHomeRecordRef } from "../domain/seat-runtime-home-record.js";
import { transportSenderSession } from "./require-sender-identity.js";
import { HISTORY_REF_RE, listSeatHistories, listSharedHistories } from "../domain/shared-history-selection.js";
import { deriveCanonicalSessionName, deriveSessionName } from "../domain/session-name.js";
import { observeSolePane } from "../domain/pane-binding-observation.js";
import { assessNativeResumeProbe } from "../domain/native-resume-probe.js";
import { verifyCodexPaneProcess, verifyPaneIdleShell, type NativeProcessLister } from "../domain/native-process-lineage.js";
import { RigSpecCodec } from "../domain/rigspec-codec.js";
import { RigSpecSchema } from "../domain/rigspec-schema.js";
import { seatLifecycleService } from "./seat.js";
import { authBearerTokenMiddleware } from "../middleware/auth-bearer-token.js";
import { readFreshOccupantRelations } from "../domain/fresh-occupant-relation.js";
import { CLAUDE_DEFAULT_MODE, NativePermissionStore } from "../domain/native-permission-store.js";
import { readSeatEffort, resolveSeatEffort } from "../domain/seat-effort.js";
import { recordedProcessEnded } from "../domain/reconciler.js";
import { readProcessTableCensusNow } from "../domain/process-table.js";

export const startupRoutes = new Hono();
startupRoutes.use("*", async (c, next) => {
  const response = await authBearerTokenMiddleware({
    expectedToken: dep<string | null>(c, "terminalBearerToken") ?? null,
  })(c, next);
  if (response?.status === 401) return c.json({ ok: false, code: "terminal_auth_unavailable", freshAllowed: false,
    message: "This TUI cannot authenticate to the selected daemon. Check the instance and its terminal-token access, then refresh. No seat was started." }, 401);
  return response;
});
const active = new WeakMap<Database.Database, Set<string>>();
function dep<T>(c: Context, key: string): T { return c.get(key as never) as T; }
function repo(c: Context) { return dep<RigRepository>(c, "rigRepo"); }
function sessions(c: Context) { return dep<SessionRegistry>(c, "sessionRegistry"); }
function tmux(c: Context) { return dep<TmuxAdapter>(c, "tmuxAdapter"); }

/** A consent version derived from consumed state, never a second owner ledger. */
export function startupRevision(db: Database.Database, node: Node): string {
  const currentNode = db.prepare("SELECT * FROM nodes WHERE id = ?").get(node.id);
  const history = db.prepare("SELECT id, status, resume_type, resume_token FROM sessions WHERE node_id = ? ORDER BY id").all(node.id);
  const context = db.prepare("SELECT runtime, projection_entries_json, resolved_files_json, startup_actions_json FROM node_startup_context WHERE node_id = ?").get(node.id);
  return createHash("sha256").update(JSON.stringify({ node: currentNode, history, context })).digest("hex");
}

async function exclusive(c: Context, key: string, action: () => Promise<Response>): Promise<Response> {
  const db = repo(c).db;
  let locks = active.get(db);
  if (!locks) { locks = new Set(); active.set(db, locks); }
  if (locks.has(key)) return c.json({ ok: false, code: "operation_in_progress", message: "This operation is already running. Refresh to reconcile its result." }, 409);
  locks.add(key);
  try { return await action(); } finally { locks.delete(key); }
}

function currentSnapshot(c: Context, rig: RigWithRelations) {
  return currentRestoreSnapshot(repo(c).db, dep<SnapshotRepository>(c, "snapshotRepo"), rig);
}

function sharedHistoryDeps(c: Context) {
  return { rigRepo: repo(c), snapshotRepo: dep<SnapshotRepository>(c, "snapshotRepo"),
    restoreOrchestrator: dep<RestoreOrchestrator>(c, "restoreOrchestrator") };
}

/** `keepModel`, original-only: a model for this launch only (the one the original ran), bound by the review's revision. */
type HistoryRefs = { snapshotId: string; historySessionId: string; retained?: true; keepModel?: string };
type SelectedState = { review: string; native: string } | { permissionUnavailable: true };

/** The captured locator must still name the registry's same native history.
 * Status and verification freshness can change without changing that identity. */
function selectedSourceMatches(captured: SnapshotData["sessions"][number], live: Record<string, unknown>): boolean {
  return captured.resumeType === live.resume_type
    && captured.resumeToken === live.resume_token
    && (captured.resumeProvenance ?? null) === (live.resume_provenance ?? null)
    && (captured.restorePolicy ?? "resume_if_possible") === (live.restore_policy ?? "resume_if_possible")
    && (captured.communityHarness ?? null) === (live.agent_app ?? null);
}

/** The existing launch override is a pure persisted-settings resolution. It
 * includes member envelopes/rules as well as an explicit mode and defaults. */
function selectedPermissionFacts(c: Context, rigId: string, nodeId: string, runtime: string) {
  const store = new NativePermissionStore(repo(c).db);
  const choice = store.read(nodeId);
  const plannedOverride = store.launchOverride(nodeId, runtime);
  const resolved = store.resolve(nodeId, runtime);
  // Restore consumes the override first, then re-derives the policy posture
  // from its saved provenance. A readable custom policy can differ from the
  // persisted cache, so review exactly that pure decision as well.
  const plannedLaunchPosture = plannedOverride.codexPermissions || plannedOverride.permissionMode
    ? null : plannedOverride.launchPosture ?? dep<RestoreOrchestrator>(c, "restoreOrchestrator").resolveRestorePosture(nodeId, rigId);
  const mode = plannedOverride.codexPermissions ? null : plannedOverride.permissionMode
    ?? (plannedLaunchPosture === "auto" && runtime !== "claude-code" ? "floor"
      : plannedLaunchPosture === "floor" && runtime === "claude-code" ? (plannedOverride.claudeNativeDefault ? CLAUDE_DEFAULT_MODE : "acceptEdits")
      : plannedLaunchPosture);
  return { mode,
    source: plannedOverride.codexPermissions ? "member_envelope" : choice ? "saved_choice" : resolved.source,
    plannedOverride, plannedLaunchPosture,
    ...(plannedOverride.claudePermissions ? { rulesSource: "member_rules" } : {}) };
}

function selectedFacts(c: Context, rigId: string, nodeId: string, refs: HistoryRefs) {
  const rig = repo(c).getRig(rigId);
  const node = rig?.nodes.find(item => item.id === nodeId);
  if (!rig || !node) return null;
  const retained = refs.retained ? dep<SnapshotRepository>(c, "snapshotRepo").selectRestoreUsable(rigId, refs.snapshotId) : null;
  const snapshot = refs.retained ? (retained?.ok ? retained.snapshot : null)
    : currentRestoreSnapshot(repo(c).db, dep<SnapshotRepository>(c, "snapshotRepo"), rig, nodeId);
  if (!snapshot || snapshot.id !== refs.snapshotId) return null;
  return { rig, node, snapshot };
}

/** Exact review inputs. Native checks omit expected changes to status/binding
 * made by this very launch, while still fencing source identity and settings. */
function selectedState(c: Context, rigId: string, nodeId: string, refs: HistoryRefs, snapshot: Snapshot): SelectedState | null {
  const db = repo(c).db;
  const one = (sql: string, ...args: string[]) => db.prepare(sql).get(...args);
  const rig = one("SELECT * FROM rigs WHERE id = ?", rigId);
  const node = one("SELECT * FROM nodes WHERE id = ? AND rig_id = ?", nodeId, rigId);
  const source = one("SELECT * FROM sessions WHERE id = ? AND node_id = ?", refs.historySessionId, nodeId) as Record<string, unknown> | undefined;
  const saved = one("SELECT id, data, status, kind FROM snapshots WHERE id = ? AND rig_id = ?", refs.snapshotId, rigId) as
    { id: string; data: string; status: string; kind: string } | undefined;
  if (!rig || !node || !source || !saved) return null;
  let data: SnapshotData;
  try { data = JSON.parse(saved.data) as SnapshotData; } catch { return null; }
  const selectedRows = data.sessions?.filter(row => row.nodeId === nodeId && row.id === refs.historySessionId) ?? [];
  const savedNode = data.nodes?.find(item => item.id === nodeId);
  if (!savedNode || selectedRows.length !== 1 || !selectedSourceMatches(selectedRows[0]!, source)) return null;
  const savedSelection = { id: saved.id, status: saved.status, kind: saved.kind,
    node: savedNode, source: selectedRows[0], startupContext: data.nodeStartupContext?.[nodeId] ?? null,
    activeOccupant: data.activeOccupantsByNode?.[nodeId] ?? null,
    legacyOccupant: data.activeSessionIdByNode?.[nodeId] ?? null,
    rosterIncludes: data.topologyRoster?.intendedNodeIds.includes(nodeId) ?? null };
  // ended_at moves with status: a trigger sets it when this launch supersedes a selected row that hadn't ended (a detached
  // row after a reboot), so it isn't a change to the selected source either.
  const { status: _status, last_seen_at: _seen, startup_status: _startup, ended_at: _ended, ...stableSource } = source;
  const context = one("SELECT * FROM node_startup_context WHERE node_id = ?", nodeId);
  const permissions = one("SELECT * FROM node_permission_selections WHERE node_id = ?", nodeId);
  let permissionPlan: ReturnType<typeof selectedPermissionFacts>;
  try { permissionPlan = selectedPermissionFacts(c, rigId, nodeId, savedNode.runtime ?? ""); }
  catch { return { permissionUnavailable: true }; }
  // A recorded runtime home binds here too, even one recorded with the value the seat already had, and so does which home
  // this resume uses for the selected original.
  const runtimeHomeRecord = latestRuntimeHomeRecord(db, nodeId);
  const homeRuntime = (node as { runtime?: string | null }).runtime;
  const runtimeHomePlan = homeRuntime === "codex" || homeRuntime === "claude-code"
    ? selectedHomePlan(db, nodeId, homeRuntime, selectedRows[0]!.resumeToken ?? null) : null;
  const stable = { rig, node, savedSelection, stableSource, context, permissions, permissionPlan, runtimeHomeRecord, runtimeHomePlan };
  const native = createHash("sha256").update(JSON.stringify(stable)).digest("hex");
  const histories = db.prepare("SELECT id, status, resume_type, resume_token, restore_policy FROM sessions WHERE node_id = ? ORDER BY id").all(nodeId);
  const binding = one("SELECT * FROM bindings WHERE node_id = ?", nodeId);
  const occupancy = readFreshOccupantRelations(db, rigId)[nodeId] ?? null;
  // A kept model is part of what was reviewed; without one, nothing is added.
  const review = createHash("sha256").update(JSON.stringify({ stable, histories, binding, occupancy,
    snapshotId: snapshot.id, historySessionId: refs.historySessionId, ...(refs.keepModel ? { keepModel: refs.keepModel } : {}) })).digest("hex");
  return { review, native };
}

/** The runtime home the selected resume launches in, and any operator-recorded home beside the one the snapshot
 *  captured, with whether the current record was made for the selected history's conversation. A record made for
 *  another conversation, or a correction newer than the snapshot's, is shown here and bound by the review's revision;
 *  the conversation ids themselves aren't repeated. */
function selectedRuntimeHome(c: Context, node: Node, snapshot: Snapshot, historySessionId: string) {
  if (node.runtime !== "codex" && node.runtime !== "claude-code") return null;
  const state = readRuntimeHomeState(repo(c).db, sessions(c), node.id, node.runtime);
  const selectedToken = snapshot.data.sessions.find(row => row.id === historySessionId)?.resumeToken ?? null;
  const shown = (record: RuntimeHomeRecordRef | null | undefined) => record
    ? { revision: record.revision, home: record.home, slot: record.slot, operationId: record.operationId, recordedAt: record.recordedAt } : null;
  // Which home this resume uses: the one recorded for the selected original (as it stands, or written back first), or the
  // seat's home as set, with no record revision for this original. Whether the selected original's record is in that
  // home is shown as context, never as a stop.
  const plan = selectedHomePlan(repo(c).db, node.id, node.runtime, selectedToken);
  const home = plan.kind === "as_set" ? state.home : plan.record.home;
  const uses = { ...(plan.kind === "as_set"
    ? { plan: "as_set" as const, home, why: plan.why, ...(plan.otherConversation ? { otherConversationRecord: { revision: plan.otherConversation.revision } } : {}) }
    : { plan: plan.kind === "apply" ? "apply_recorded_for_selected" as const : "as_recorded" as const, home, revision: plan.record.revision }),
    ...(home && selectedToken ? { selectedInHome: observeRuntimeHome(home, node.runtime, selectedToken).original } : {}) };
  return { value: state.home, source: state.source, authentication: "unconfirmed" as const,
    record: shown(state.record), snapshotRecord: shown(snapshot.data.runtimeHomeRecordsByNode?.[node.id]),
    recordedFor: state.record ? state.record.original !== null && state.record.original === selectedToken ? "selected_history" : "another_conversation" : null,
    uses };
}

/** The seat's reference in its current rig, which the seat lifecycle resolves to this seat alone: its canonical address, or for
 *  a seat with no pod, its logical id at its rig. A name the seat last ran under can't stand in for it: that can be any name
 *  the seat was given, another rig's spelling included. Nor can a flat seat's derived terminal name, which the lifecycle
 *  matches only against seats' latest session names. Which name a launch starts under is the launcher's, not this. */
function seatRef(rig: RigWithRelations, node: Node) {
  const dot = node.logicalId.indexOf(".");
  return dot > 0 && dot < node.logicalId.length - 1
    ? deriveCanonicalSessionName(node.logicalId.slice(0, dot), node.logicalId.slice(dot + 1), rig.rig.name)
    : `${node.logicalId}@${rig.rig.name}`;
}

/** Whether the process recorded for the seat's latest session, under `sessionName`, is proven ended (recordedProcessEnded,
 *  as the fresh launch reads it after a host restart). No evidence, a census that can't be read, or a latest session
 *  under another name is no proof. */
async function recordedSeatProcessEnded(c: Context, nodeId: string, sessionName: string): Promise<boolean> {
  const latest = repo(c).db.prepare("SELECT session_name, created_at FROM sessions WHERE node_id = ? ORDER BY created_at DESC, id DESC LIMIT 1")
    .get(nodeId) as { session_name: string; created_at: string } | undefined;
  if (!latest || latest.session_name !== sessionName) return false;
  return recordedProcessEnded(repo(c).db, { nodeId, sessionName, createdAt: latest.created_at }, () => readProcessTableCensusNow().catch(() => null));
}

async function observeSeat(c: Context, rig: RigWithRelations, node: Node) {
  const dot = node.logicalId.indexOf(".");
  // Where restore would launch the seat: its binding's name, else the name its newest OpenRig-launched session ran under
  // (restore-orchestrator.ts keeps it the same way), else the derived name.
  const binding = sessions(c).getBindingForNode(node.id);
  const newest = binding ? null : sessions(c).newestSession(node.id);
  const kept = newest?.origin === "launched" ? newest.sessionName : null;
  const name = binding?.tmuxSession ?? kept ?? (node.podId && dot > 0
    ? deriveCanonicalSessionName(node.logicalId.slice(0, dot), node.logicalId.slice(dot + 1), rig.rig.name)
    : deriveSessionName(rig.rig.name, node.logicalId));
  try {
    // A kept name another seat now runs under is that seat's terminal, not evidence this seat is running, and a launch there
    // would conflict with it. Say so without reading the other seat's pane.
    const holder = !binding && kept ? sessions(c).resolveAddress(kept) : null;
    if (holder && holder.nodeId !== node.id) {
      // A fresh start doesn't use the kept name: the lifecycle launches it under the seat's own derived address, so it stays
      // open while no terminal is there.
      const fresh = dot > 0 && dot < node.logicalId.length - 1
        ? deriveCanonicalSessionName(node.logicalId.slice(0, dot), node.logicalId.slice(dot + 1), rig.rig.name)
        : deriveSessionName(rig.rig.name, node.logicalId);
      const freshFree = (await tmux(c).probeSession(fresh)).state === "absent";
      return { state: "address_conflict", sessionName: name, freshFree,
        detail: `${holder.senderAddress} now runs under ${kept}, the name this seat last ran under, so that terminal isn't this seat's. Nothing was started; stop that seat or free the name, then retry${freshFree ? `, or start this seat fresh under its own address ${fresh}` : ""}.` };
    }
    const presence = await tmux(c).probeSession(name);
    if (presence.state === "absent") return { state: "stopped", detail: "No live terminal", sessionName: name };
    // This seat has no open terminal only when tmux says no server answers at its socket (nothing listens on it, or it's
    // gone, as after a reboot) and the seat's recorded process is proven ended, the fresh launch's proof. A server can
    // lose its socket file and keep running (an age cleanup of /tmp, say); a launch then would start a second agent on the
    // same conversation. After a reboot the recorded process is gone, or its pid belongs to a later process. Any other
    // answer, a seat with no recorded process included, leaves it unknown.
    if (presence.state === "transport_unavailable") return isMissingTmuxServer(presence) && await recordedSeatProcessEnded(c, node.id, name)
      ? { state: "transport_unavailable", serverMissing: true as const, sessionName: name,
        detail: "No terminal server answers at this seat's socket and its last recorded process has ended, so this seat has no open terminal. Start/resume can create one; it cannot overwrite an existing terminal." }
      : { state: "transport_unavailable", sessionName: name,
        detail: "The terminal server couldn't be reached, so whether this seat has an open terminal isn't known. Start/resume can attempt atomic creation; it cannot overwrite an existing terminal." };
    const pane = await observeSolePane(tmux(c), name);
    if (!pane.ok) return { state: "unverified", detail: pane.detail, sessionName: name };
    if (node.runtime === "terminal") return { state: "running", detail: "Terminal is available", sessionName: name };
    const paneCommand = await tmux(c).getPaneCommand(pane.pane);
    const paneContent = (tmux(c).capturePaneScreen ? await tmux(c).capturePaneScreen(pane.pane) : await tmux(c).capturePaneContent(pane.pane, 40)) ?? "";
    const listProcesses = dep<NativeProcessLister | undefined>(c, "listProcesses");
    let probe = assessNativeResumeProbe({ runtime: node.runtime, paneCommand, paneContent });
    if (node.runtime === "codex" && (probe.code === "returned_to_shell" || probe.code === "awaiting_runtime")) {
      const process = await verifyCodexPaneProcess({ target: pane.pane, tmux: tmux(c), listProcesses });
      if (process) {
        const currentPaneCommand = await tmux(c).getPaneCommand(pane.pane);
        const currentPaneContent = (tmux(c).capturePaneScreen ? await tmux(c).capturePaneScreen(pane.pane) : await tmux(c).capturePaneContent(pane.pane, 40)) ?? "";
        probe = assessNativeResumeProbe({ runtime: node.runtime, paneCommand: currentPaneCommand,
          paneContent: currentPaneContent, codexProcessVerified: true });
      }
    }
    // A script-launched runtime reads as `sh` until the script hands over the foreground: name a shell only when proven idle.
    if (probe.code === "returned_to_shell" && !await verifyPaneIdleShell({ target: pane.pane, tmux: tmux(c),
      listProcesses })) {
      return { state: "attention_required", sessionName: name,
        detail: `The pane shows a shell that is not a proven idle shell; a launch script may still be starting ${node.runtime === "claude-code" ? "Claude" : "Codex"}.` };
    }
    // A shell that got here was proved idle above: no agent is present.
    return { state: probe.status === "resumed" ? "running" : "attention_required", detail: probe.detail, sessionName: name,
      ...(probe.code === "returned_to_shell" ? { idleShell: true as const } : {}) };
  } catch (error) {
    return { state: "unverified", detail: error instanceof Error ? error.message : String(error), sessionName: name };
  }
}

async function refreshNativeMetadata(c: Context, rigId: string) {
  const refresher = dep<ResumeMetadataRefresher | undefined>(c, "resumeMetadataRefresher");
  if (refresher) await refresher.refresh(sessions(c).getLatestLiveSessions(rigId), { fillNullOnly: true });
}

/** Plain reads share one in-flight probe; nothing is kept once it settles. Writes that act on the answer
 *  (kernel setup, resume, the start choice) call `defaultProbeRuntimes` themselves for a probe of their own. */
let readProbe: ReturnType<typeof defaultProbeRuntimes> | null = null;
function probeRuntimesForRead(): ReturnType<typeof defaultProbeRuntimes> {
  if (!readProbe) readProbe = defaultProbeRuntimes().finally(() => { readProbe = null; });
  return readProbe;
}

/** Seats observed at once on a read, so a large rig doesn't fire a burst of tmux calls. */
export const STARTUP_OBSERVE_CONCURRENCY = 4;

startupRoutes.get("/prerequisites", async (c) => c.json(await probeRuntimesForRead()));
startupRoutes.post("/terminal", (c) => exclusive(c, "terminal", async () => {
  const result = await tmux(c).startServer();
  return c.json(result, result.ok ? 200 : 409);
}));

// First setup materializes the builtin topology only. No occupant is launched.
startupRoutes.post("/kernel", (c) => exclusive(c, "kernel", async () => {
  const body = await c.req.json().catch(() => ({}));
  if (body.runtime !== "codex" && body.runtime !== "claude-code") return c.json({ ok: false, message: "Choose an authenticated runtime for the new kernel." }, 400);
  const existing = repo(c).findRigsByName("kernel");
  if (existing.length > 1) return c.json({ ok: false, message: "More than one kernel exists; select an exact rig before continuing." }, 409);
  if (existing.length === 1) return c.json({ ok: true, rigId: existing[0]!.id, reused: true });
  const auth = await defaultProbeRuntimes();
  if ((body.runtime === "codex" ? auth.codex : auth.claudeCode) === "unavailable") return c.json({ ok: false, code: "provider_prerequisite", message: "The selected runtime is unavailable or unauthenticated. Repair that prerequisite and retry; fresh history will not fix it." }, 409);
  const root = kernelRoot();
  const source = readFileSync(root + (body.runtime === "codex" ? "rig-codex-only.yaml" : "rig-claude-only.yaml"), "utf8");
  const result = await dep<PodRigInstantiator>(c, "podInstantiator").materialize(source, root, {
    cwdOverride: prepareNewKernelCwd(new SettingsStore().resolveConfig().workspaceRoot),
  });
  return c.json(result.ok ? { ok: true, rigId: result.result.rigId, message: "Kernel prepared. Choose the seats to start." } : result, result.ok ? 200 : 409);
}));

function kernelRoot() { return fileURLToPath(new URL("../../specs/rigs/launch/kernel/", import.meta.url)); }

startupRoutes.get("/:rigId", async (c) => {
  const rig = repo(c).getRig(c.req.param("rigId"));
  if (!rig) return c.json({ ok: false, message: "Rig is no longer available." }, 404);
  const snapshot = currentSnapshot(c, rig);
  const plan = buildRestorePlanPreview(rig, snapshot, collectPreviewSessionRows(repo(c).db, rig, snapshot), undefined, Date.now(), readFreshOccupantRelations(repo(c).db, rig.rig.id), undefined, undefined, readRestorePoolState(repo(c).db, rig.nodes), seatsStoppedBeforeStart(repo(c).db, rig.nodes.map((node) => node.id)),
    piWrittenConversationForecast(repo(c).db, dep<Record<string, RuntimeAdapter>>(c, "runtimeAdapters")));
  const observations = new Array<Awaited<ReturnType<typeof observeSeat>>>(rig.nodes.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(STARTUP_OBSERVE_CONCURRENCY, rig.nodes.length) }, async () => {
    while (next < rig.nodes.length) {
      const i = next++;
      observations[i] = await observeSeat(c, rig, rig.nodes[i]!);
    }
  });
  const [auth] = await Promise.all([probeRuntimesForRead(), ...workers]);
  const history = sessions(c).getSessionsForRig(rig.rig.id);
  const seats = [];
  for (const [i, node] of rig.nodes.entries()) {
    const forecast = plan.nodes.find((entry) => entry.logicalId === node.logicalId)!;
    const hasHistory = history.some((session) => session.nodeId === node.id);
    const available = node.runtime === "codex" ? auth.codex !== "unavailable" : node.runtime === "claude-code" ? auth.claudeCode !== "unavailable" : true;
    const observed = observations[i]!;
    seats.push({ ...forecast, hasHistory, nodeId: node.id, runtime: node.runtime, model: node.model,
      revision: startupRevision(repo(c).db, node), observed,
      contextPending: history.some((session) => session.nodeId === node.id && dep<import("../domain/startup-orchestrator.js").StartupOrchestrator>(c, "startupOrchestrator")?.canContinueStartup(node.id, session.id)),
      freshAllowed: available && (observed.state === "stopped" || ("freshFree" in observed && observed.freshFree)),
      ...(!available ? { prerequisite: `${node.runtime} is unavailable or unauthenticated. Repair it and retry; fresh history cannot repair this prerequisite.` } : {}) });
  }
  return c.json({ rigId: rig.rig.id, rigName: rig.rig.name, seats, ...(plan.warnings ? { warnings: plan.warnings } : {}) });
});

startupRoutes.get("/:rigId/nodes/:nodeId/history", (c) => {
  if (new URL(c.req.url).search) return c.json({ ok: false, code: "invalid_request", message: "This list takes no query fields." }, 400);
  const result = listSeatHistories(sharedHistoryDeps(c), c.req.param("rigId"), c.req.param("nodeId"));
  return c.json(result, result.ok ? 200 : result.code === "seat_unavailable" ? 404 : 409);
});

startupRoutes.post("/:rigId/nodes/:nodeId/history/validate", async (c) => {
  if (new URL(c.req.url).search) return c.json({ ok: false, code: "invalid_request", message: "Validation takes no query fields." }, 400);
  const body: unknown = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)
    || Object.keys(body).sort().join(",") !== "historySessionId,snapshotId"
    || typeof (body as Record<string, unknown>).snapshotId !== "string"
    || typeof (body as Record<string, unknown>).historySessionId !== "string"
    || !HISTORY_REF_RE.test((body as { snapshotId: string }).snapshotId)
    || !HISTORY_REF_RE.test((body as { historySessionId: string }).historySessionId)) {
    return c.json({ ok: false, code: "invalid_request", message: "Supply one snapshotId and historySessionId from the history list." }, 400);
  }
  const refs = body as { snapshotId: string; historySessionId: string };
  const result = listSharedHistories(sharedHistoryDeps(c), c.req.param("rigId"), c.req.param("nodeId"), refs);
  if (!result.ok) return c.json(result, result.code === "seat_unavailable" ? 404 : 409);
  return c.json({ ok: true, rigId: result.rigId, nodeId: result.nodeId, logicalId: result.logicalId,
    snapshotId: result.snapshotId, history: result.histories[0], eligibleForAttempt: true, mutated: false });
});

/** `original`: the original-only routes also take an optional `keepModel`, a model id for this launch only. */
function selectedRefs(value: unknown, apply = false, original = false): (HistoryRefs & { revision?: string }) | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;
  const kept = original && "keepModel" in body;
  const keys = Object.keys(body).filter((key) => !kept || key !== "keepModel").sort().join(",");
  if (keys !== (apply ? "action,historySessionId,revision,snapshotId" : "historySessionId,snapshotId")
    || !HISTORY_REF_RE.test(String(body.snapshotId)) || !HISTORY_REF_RE.test(String(body.historySessionId))
    || typeof body.snapshotId !== "string" || typeof body.historySessionId !== "string") return null;
  if (apply && (body.action !== "resume" || typeof body.revision !== "string" || !/^[a-f0-9]{64}$/.test(body.revision))) return null;
  const keepModel = kept && typeof body.keepModel === "string" ? body.keepModel.trim() : undefined;
  if (kept && !keepModel) return null;
  return { snapshotId: body.snapshotId, historySessionId: body.historySessionId,
    ...(keepModel ? { keepModel } : {}), ...(apply ? { revision: body.revision as string } : {}) };
}

function redactDiagnostic(value: string | null | undefined, tokens: readonly string[]): string | null {
  if (value == null) return null;
  return tokens.reduce((text, token) => text.replaceAll(token, "[redacted]"), value);
}

/** What the original-only preview reports about the seat's current conversation beside the banked one. */
type CurrentConversation = { state: "same"; basis: "record" | "running_agent" }
  | { state: "changed"; message: string; identityEvidence?: { code: string; detail: string } }
  | { state: "unknown"; reason: string; identityEvidence?: { code: string; detail: string } };

// Native conversation ids are UUIDs, and the reused resolver's reasons can name ids other than the banked one.
const NATIVE_ID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const idFree = (text: string, banked: string) => (redactDiagnostic(text, [banked]) ?? text).replace(NATIVE_ID_RE, "[redacted]");

/** For the original-only preview: whether the seat's current conversation is still the banked one. The selected history
 *  row can keep its token while the seat has moved on, so it isn't enough by itself. The seat's record is read as its
 *  runtime home's original is (the live occupant's row, or a stopped seat's newest row that a rolled-back launch didn't
 *  leave), and a present agent, behind a gate or not, is compared by its proved native identity. Only another
 *  conversation is `changed`; one that can't be established is `unknown`, reported, and never read as the banked one. */
async function currentConversation(c: Context, rigName: string, node: Node, refs: HistoryRefs, snapshot: Snapshot,
  observed: { state: string; sessionName: string; idleShell?: true; serverMissing?: true }): Promise<CurrentConversation> {
  const banked = snapshot.data.sessions.find(row => row.nodeId === node.id && row.id === refs.historySessionId)?.resumeToken ?? null;
  const recorded = currentOriginal(repo(c).db, node.id);
  if (recorded.original && recorded.original !== banked) return { state: "changed", message: recordChanged(rigName) };
  // No agent of this seat is present in a stopped seat, a proved-idle shell, a kept name another seat runs under, or with
  // no server at its socket and its recorded process ended (observeSeat): the record decides there.
  if (observed.state === "stopped" || observed.state === "address_conflict" || observed.idleShell || observed.serverMissing) return recorded.original && recorded.original === banked
    ? { state: "same", basis: "record" }
    : { state: "unknown", reason: recorded.candidates
      ? "This seat's record names more than one current session, so which conversation it holds isn't established."
      : "This seat's record doesn't name a current conversation, so whether it's still the saved one isn't established." };
  const unknownPresent = "An agent may be running in this seat, and its current conversation couldn't be established, so whether it's still the saved one isn't known.";
  if ((node.runtime !== "claude-code" && node.runtime !== "codex") || !banked) return { state: "unknown", reason: unknownPresent };
  try {
    await resolveExpectedConversation({ nodeId: node.id, sessionName: observed.sessionName, runtime: node.runtime, nativeId: banked },
      sessions(c), tmux(c), dep<ContextUsageStore | undefined>(c, "contextUsageStore"));
    return { state: "same", basis: "running_agent" };
  } catch (error) {
    const code = (error as { code?: string }).code ?? "expected_identity_unavailable";
    const identityEvidence = { code, detail: idFree(error instanceof Error ? error.message : String(error), banked) };
    return code === "expected_identity_mismatch"
      ? { state: "changed", identityEvidence, message: `This seat is running a different conversation from the saved one, or its occupant changed while it was read, so the saved conversation can't be resumed from here. Refresh the review; to save the current conversation, run rig snapshot ${rigName}.` }
      : { state: "unknown", identityEvidence, reason: unknownPresent };
  }
}

function recordChanged(rigName: string): string {
  return `This seat's record changed since it was saved (most often a /clear, /resume or new conversation; also a changed resume type or restore policy), so the saved conversation can't be resumed from here. To save the current one, run rig snapshot ${rigName}; to start the seat blank, run rig seat launch <seat> --fresh --reason <why>.`;
}

/** Original-only: each launch setting this resume passes, beside the one the snapshot saved for the seat. It compares
 *  OpenRig's saved records, not the original process (a seat's saved model can differ from the one its process ran);
 *  a null model, effort or profile passes none, so the runtime's own default applies. The cwd is never null: a seat
 *  with none resumes in "." (restoreLaunchCwd), and the cwd matches by what each value resolves to, so a seat with no
 *  cwd saved and none now matches. The runtime home and its sign-in are under settingsSource. */
function savedSettingsComparison(saved: Node, applied: { model: string | null; effort: string | null; cwd: string; codexProfile: string | null }) {
  const pair = (was: string | null | undefined, now: string | null) => ({ saved: was ?? null, applied: now, matches: (was ?? null) === now });
  const fields = { model: pair(saved.model, applied.model), effort: pair(resolveSeatEffort(saved).effective, applied.effort),
    cwd: { ...pair(saved.cwd, applied.cwd), matches: restoreLaunchCwd(saved.cwd) === applied.cwd },
    codexProfile: pair(saved.codexConfigProfile, applied.codexProfile) };
  return { basis: "snapshot_seat_record" as const, allMatch: Object.values(fields).every((field) => field.matches), ...fields };
}

// The list/validate contract supplies both references. This review adds the
// consent revision for precisely one captured row, without native preparation.
async function reviewSelectedHistory(c: Context, retained = false) {
  const query = new URL(c.req.url).searchParams;
  const fields = Object.fromEntries(query.entries());
  const refs = selectedRefs(fields, false, retained);
  if (!refs || [...query.keys()].length !== Object.keys(fields).length) return c.json({ ok: false, code: "invalid_request", message: retained
    ? "Supply snapshotId and historySessionId from the history list, and keepModel only once, naming a model."
    : "Supply snapshotId and historySessionId from the history list." }, 400);
  if (retained) refs.retained = true;
  const rigId = c.req.param("rigId")!, nodeId = c.req.param("nodeId")!;
  const selection = listSharedHistories(sharedHistoryDeps(c), rigId, nodeId, refs);
  if (!selection.ok) return c.json(selection, selection.code === "seat_unavailable" ? 404 : 409);
  const facts = selectedFacts(c, rigId, nodeId, refs);
  const state = facts && selectedState(c, rigId, nodeId, refs, facts.snapshot);
  if (state && "permissionUnavailable" in state) return c.json({ ok: false, code: "permission_unavailable",
    message: "The selected seat's saved permission choice needs repair before launch." }, 409);
  if (!facts) return c.json({ ok: false, code: "selection_changed", message: "The selected source changed. Refresh the history list." }, 409);
  // The saved snapshot still stands, but the seat's own record no longer matches it, most often because a /clear,
  // /resume or new conversation recorded a different conversation; refreshing would show the same saved one again.
  if (!state) return c.json({ ok: false, code: "selection_changed", message: recordChanged(facts.rig.rig.name) }, 409);
  const forecast = buildRestorePlanPreview({ ...facts.rig, nodes: [facts.node] }, facts.snapshot,
    collectPreviewSessionRows(repo(c).db, { ...facts.rig, nodes: [facts.node] }, facts.snapshot), undefined, Date.now(), {},
    { nodeId, historySessionId: refs.historySessionId }, undefined, undefined, undefined,
    piWrittenConversationForecast(repo(c).db, dep<Record<string, RuntimeAdapter>>(c, "runtimeAdapters"))).nodes[0]!;
  const observed = await observeSeat(c, facts.rig, facts.node);
  // Only positive evidence of another conversation refuses; an unknown one is reported beside the saved forecast.
  const current = retained ? await currentConversation(c, facts.rig.rig.name, facts.node, refs, facts.snapshot, observed) : undefined;
  if (current?.state === "changed") return c.json({ ok: false, code: "selection_changed", message: current.message,
    ...(current.identityEvidence ? { identityEvidence: current.identityEvidence } : {}) }, 409);
  const checked = selectedState(c, rigId, nodeId, refs, facts.snapshot);
  if (checked && "permissionUnavailable" in checked) return c.json({ ok: false, code: "permission_unavailable",
    message: "The selected seat's saved permission choice needs repair before launch." }, 409);
  if (!checked || checked.review !== state.review) return c.json({ ok: false, code: "selection_changed", message: "The selected source changed during review. Refresh." }, 409);
  const capturedNode = facts.snapshot.data.nodes.find(node => node.id === nodeId);
  let permission: ReturnType<typeof selectedPermissionFacts>;
  try { permission = selectedPermissionFacts(c, rigId, nodeId, facts.node.runtime ?? ""); }
  catch { return c.json({ ok: false, code: "permission_unavailable", message: "The selected seat's saved permission choice needs repair before launch." }, 409); }
  const effort = readSeatEffort(repo(c).db, nodeId);
  const runtimeHome = selectedRuntimeHome(c, facts.node, facts.snapshot, refs.historySessionId);
  let home: ReturnType<typeof seatRuntimeHome> = {};
  if (retained && (facts.node.runtime === "claude-code" || facts.node.runtime === "codex")) {
    try { home = seatRuntimeHome(repo(c).db, nodeId, facts.node.runtime); }
    catch { return c.json({ ok: false, partial: true, code: "account_home_unavailable", message: "The current selected runtime home could not be resolved." }, 409); }
  }
  return c.json({ ok: true, contract: "startup-history.v1", ...(retained ? { intent: "resume-original" } : {}), rigId, nodeId, logicalId: facts.node.logicalId,
    snapshotId: refs.snapshotId, historySessionId: refs.historySessionId, history: selection.histories[0],
    forecast, observed: { state: observed.state, sessionName: observed.sessionName, ...("serverMissing" in observed ? { serverMissing: true } : {}) },
    settingsSource: { model: refs.keepModel ? { value: refs.keepModel, source: "kept_for_this_launch", insteadOf: facts.node.model ?? null }
      : { value: retained ? facts.node.model : capturedNode?.model ?? null, source: retained ? "current_node" : "snapshot" },
      ...(retained ? { cwd: { value: facts.node.cwd, source: "current_node" },
        accountHome: { value: home.home ?? (facts.node.runtime === "codex" ? process.env.CODEX_HOME : process.env.CLAUDE_CONFIG_DIR) ?? null,
          source: home.source ?? ((facts.node.runtime === "codex" ? process.env.CODEX_HOME : process.env.CLAUDE_CONFIG_DIR) ? "daemon_environment" : "native_default"), authentication: "unconfirmed" } } : {}),
      effort: { value: retained ? effort?.effective ?? null : effort?.choice ?? capturedNode?.effort ?? null,
        source: retained ? effort?.source ?? "runtime_default" : effort?.choice ? "saved_choice" : "snapshot" },
      permission,
      codexProfile: { value: facts.node.codexConfigProfile ?? null, source: "current_node" },
      ...(runtimeHome ? { runtimeHome } : {}) },
    // The cwd by the launch's own rule: an original-only launch plans the seat with its current cwd, and its live seat is
    // this same node, so one with no cwd resumes in ".".
    ...(retained && capturedNode ? { savedSettings: savedSettingsComparison(capturedNode, { model: refs.keepModel ?? facts.node.model ?? null,
      effort: effort?.effective ?? null, cwd: restoreLaunchCwd(facts.node.cwd), codexProfile: facts.node.codexConfigProfile ?? null }) } : {}),
    ...(current ? { currentConversation: current } : {}),
    revision: state.review, mutated: false });
 }
startupRoutes.get("/:rigId/nodes/:nodeId", c => reviewSelectedHistory(c));
startupRoutes.get("/:rigId/nodes/:nodeId/original", c => reviewSelectedHistory(c, true));

async function applySelectedHistory(c: Context, original = false) {
  if (new URL(c.req.url).search) return c.json({ ok: false, code: "invalid_request", message: "Apply takes no query fields." }, 400);
  const body = await c.req.json().catch(() => null);
  let expected: ExpectedConversation | undefined;
  if (original) {
    if (!body || typeof body.operationId !== "string" || !validOperationId(body.operationId))
      return c.json({ ok: false, code: "invalid_request", message: "An operationId UUID is required for original-only resume." }, 400);
    try { expected = expectedConversation(body.expectedOriginal); }
    catch { return c.json({ ok: false, code: "invalid_request", message: "Supply the banked expectedOriginal identity." }, 400); }
  }
  const refs = selectedRefs(original && body ? { action: body.action, snapshotId: body.snapshotId,
    historySessionId: body.historySessionId, revision: body.revision, ...("keepModel" in body ? { keepModel: body.keepModel } : {}) } : body, true, original);
  if (!refs) return c.json({ ok: false, code: "invalid_request", message: "Apply requires action resume, snapshotId, historySessionId and the selected review revision"
    + (original ? ", and a keepModel only as reviewed, naming a model." : ".") }, 400);
  const rigId = c.req.param("rigId")!, nodeId = c.req.param("nodeId")!;
  if (original) refs.retained = true;
  return exclusive(c, nodeId, async () => {
    let identityIssue: { code: string; detail: string } | null = null;
    const partial = (code: string, message: string, extra: Record<string, unknown> = {}) => c.json({ ok: false, partial: true, code, message,
      ...(identityIssue ? { identityEvidence: identityIssue } : {}),
      operationId: body.operationId, rigId, nodeId, snapshotId: refs.snapshotId, historySessionId: refs.historySessionId, ...extra }, 409);
    const matchesRunning = async () => {
      if (!expected || expected.nodeId !== nodeId) return false;
      try {
        const found = await resolveExpectedConversation(expected, sessions(c), tmux(c), dep<ContextUsageStore | undefined>(c, "contextUsageStore"));
        found.assertCurrent(); identityIssue = null; return true;
      } catch (error) {
        identityIssue = { code: (error as { code?: string }).code ?? "expected_identity_unavailable",
          detail: redactDiagnostic(error instanceof Error ? error.message : String(error), expected ? [expected.nativeId] : []) ?? "Current native identity could not be read." };
        return false;
      }
    };
    let originalOperation: ReturnType<typeof reserveOperation> | undefined;
    if (original) {
      const target = repo(c).getRig(rigId)?.nodes.find(node => node.id === nodeId);
      if (!target || expected!.nodeId !== nodeId || target.runtime !== expected!.runtime)
        return partial("original_changed", "The selected rig, node or runtime differs from the banked original.");
      const operation = originalOperation = reserveOperation(repo(c).db, body.operationId, "seat.resume-original", [rigId, nodeId],
        JSON.stringify({ ...refs, revision: body.revision, expectedOriginal: expected }));
      if (operation.state === "conflict" || operation.state === "invalid" || operation.state === "absent")
        return partial("operation_conflict", "The operation ID selects different input.");
      if (operation.state === "fresh") operation.recordCreated(rigId, nodeId);
    }
    const selection = listSharedHistories(sharedHistoryDeps(c), rigId, nodeId, refs);
    if (!selection.ok) return original ? partial(selection.code, selection.message) : c.json(selection, selection.code === "seat_unavailable" ? 404 : 409);
    const facts = selectedFacts(c, rigId, nodeId, refs);
    if (original) {
      const captured = facts?.snapshot.data.sessions.find(row => row.nodeId === nodeId && row.id === refs.historySessionId);
      if (!captured || captured.resumeToken !== expected!.nativeId || facts?.node.runtime !== expected!.runtime)
        return partial("original_changed", "The retained source does not establish the expected original conversation.");
      if (await matchesRunning()) {
        // A retry of the same operation keeps its answer: its own launch changed what the review covers. Any other request
        // also says whether it matches the current review, since a running original applies nothing from it. The review is
        // read again after the identity lookup; a record that can't be read leaves the answer unknown, not an error.
        const reread = () => {
          try { return facts && selectedState(c, rigId, nodeId, refs, facts.snapshot); } catch { return "unreadable" as const; }
        };
        const now = originalOperation?.state === "replay" ? undefined : reread();
        const review = now === undefined ? null : now === "unreadable" || now && "permissionUnavailable" in now ? "unknown"
          : now && refs.revision === now.review ? "current" : "changed";
        const message = review === "changed" ? "The original is already running, so nothing was launched. This request doesn't match the "
            + "current review (the seat changed since it was reviewed, or the request differs from what was reviewed), so any model kept "
            + "in it wasn't applied."
          : review === "unknown" ? "The original is already running, so nothing was launched, and any model kept in this request wasn't "
            + `applied. The seat's ${now === "unreadable" ? "current record" : "permission choice"} couldn't be read, so whether this request `
            + "matches the current review couldn't be checked."
          : null;
        return c.json({ ok: true, code: "already_running_original", operationId: body.operationId, rigId, nodeId, nativeEffect: false,
          ...(review ? { review } : {}), ...(message ? { message } : {}) });
      }
      // A persisted operation is never dispatched twice, including after restart or an uncertain effect. A home written back
      // before an earlier launch of this review (its record's operation id) that is still the seat's latest home record wasn't
      // put back, so the answer names it. A home record that can't be read is reported as unknown, never as no write.
      if (originalOperation?.state === "replay") {
        const unconfirmed = "The original-only operation is recorded but its current native outcome is unconfirmed. Inspect this seat; no second launch was attempted.";
        let latest: RuntimeHomeRecordRef | null;
        try { latest = latestRuntimeHomeRecord(repo(c).db, nodeId); }
        catch {
          return partial("operation_unconfirmed", unconfirmed + " The seat's recorded home couldn't be read, so whether an earlier attempt left a home "
            + "written to the seat couldn't be checked.", { runtimeHome: { written: "unknown" } });
        }
        const written = refs.revision && latest?.operationId === `resume-${refs.revision.slice(0, 40)}` ? latest : null;
        return partial("operation_unconfirmed", unconfirmed
          + (written ? " An earlier attempt with this review wrote the selected original's recorded home to the seat before launching, and it wasn't put back." : ""),
          written ? { runtimeHome: { written: { home: written.home, revision: written.revision }, putBack: null, notPutBack: "outcome_unknown" } } : {});
      }
    }
    const state = facts && selectedState(c, rigId, nodeId, refs, facts.snapshot);
    if (state && "permissionUnavailable" in state) return original
      ? partial("permission_unavailable", "The selected seat's current permission choice could not be resolved.")
      : c.json({ ok: false, code: "permission_unavailable", message: "The selected seat's saved permission choice needs repair before launch." }, 409);
    if (!facts || !state || refs.revision !== state.review) return original ? partial("selection_changed", "The selected seat or history changed. Refresh the review.") : c.json({ ok: false, code: "selection_changed", message: "The selected seat or history changed. Refresh the review." }, 409);
    // The review's own revision binds which home this resume uses for the selected original.
    const selectedToken = facts.snapshot.data.sessions.find(row => row.id === refs.historySessionId)?.resumeToken ?? null;
    const homeRuntime = facts.node.runtime === "codex" || facts.node.runtime === "claude-code" ? facts.node.runtime : null;
    const homePlan = homeRuntime ? selectedHomePlan(repo(c).db, nodeId, homeRuntime, selectedToken) : null;
    const bound = { review: state.review, native: state.native };
    const observed = await observeSeat(c, facts.rig, facts.node);
    // A seat with no open terminal launches as any start or resume does: tmux creates its session atomically, never over
    // an existing one. That holds for a stopped seat and for one whose server is gone with its recorded process ended
    // (observeSeat; after a reboot, say); a transport answer that doesn't show that, or a terminal that couldn't be
    // checked, starts nothing, and says so without suggesting an occupant.
    const noTerminal = observed.state === "stopped" || "serverMissing" in observed;
    const said = observed.state === "address_conflict" ? observed.detail
      : observed.state === "transport_unavailable" ? "The terminal server couldn't be reached, so whether this seat has an open terminal isn't known. No resume was started. Start the terminal server once the seat is known to be gone (t in rig tui's seat list, or POST /api/startup/terminal), then choose again."
      : observed.state === "unverified" ? "This seat's terminal couldn't be checked, so whether an agent runs there isn't known. No resume was started." : null;
    if (!noTerminal) return original ? partial(observed.state, said ?? "The current occupant is not established as the expected original. It was left untouched.") : c.json({ ok: false, code: observed.state, message: said ?? "The selected seat is running or its terminal state is uncertain. No resume was started." }, 409);
    // The ordinary path keeps its daemon-account prerequisite. Original-only resume uses
    // the selected seat home at the existing native adapter; no daemon login is represented as its account proof.
    if (!original) {
      const prerequisites = await defaultProbeRuntimes();
      if ((facts.node.runtime === "codex" ? prerequisites.codex : prerequisites.claudeCode) === "unavailable") return c.json({ ok: false, code: "provider_prerequisite", message: "The selected provider is unavailable or unauthenticated. No resume was started." }, 409);
    }
    const beforeEffect = () => {
      const again = listSharedHistories(sharedHistoryDeps(c), rigId, nodeId, refs);
      const current = selectedFacts(c, rigId, nodeId, refs);
      const revision = current && selectedState(c, rigId, nodeId, refs, current.snapshot);
      return again.ok && !!revision && "review" in revision && revision.review === bound.review;
    };
    if (!beforeEffect()) return original
      ? partial("selection_changed", "The selected seat or history changed during prerequisites. No resume was started.")
      : c.json({ ok: false, code: "selection_changed", message: "The selected seat or history changed during prerequisites. No resume was started." }, 409);
    // The selected original's recorded home goes back into the seat's slot before the launch, as a new revision for that
    // original, so the launch reads it as it reads any home. The rest of the apply is bound to the state after that write.
    let appliedHome: RuntimeHomeRecordRef | null = null;
    if (homePlan?.kind === "apply" && homeRuntime && selectedToken) {
      appliedHome = seatLifecycleService(c).applySelectedRuntimeHome({ nodeId, runtime: homeRuntime, rigId, logicalId: facts.node.logicalId,
        plan: homePlan, original: selectedToken, operationId: `resume-${bound.review.slice(0, 40)}`, operator: transportSenderSession(c) ?? null });
      const rebound = appliedHome && selectedState(c, rigId, nodeId, refs, facts.snapshot);
      if (!appliedHome || !rebound || !("review" in rebound)) {
        return original ? partial("selection_changed", "The seat's recorded runtime home changed before launch. No resume was started.")
          : c.json({ ok: false, code: "selection_changed", message: "The seat's recorded runtime home changed before launch. No resume was started." }, 409);
      }
      bound.review = rebound.review;
      bound.native = rebound.native;
    }
    // The home this resume is bound to, fixed before the launch: a record made during the launch's await doesn't change
    // what's reported. as_set carries no record revision for this original.
    const attempted = !homeRuntime || !homePlan ? null : appliedHome
      ? { home: appliedHome.home, revision: appliedHome.revision, recordedFor: "selected_history" as const, appliedBeforeLaunch: true }
      : homePlan.kind === "as_recorded" ? { home: homePlan.record.home, revision: homePlan.record.revision, recordedFor: "selected_history" as const, appliedBeforeLaunch: false }
        : { home: readRuntimeHomeState(repo(c).db, sessions(c), nodeId, homeRuntime).home, revision: null, recordedFor: null, appliedBeforeLaunch: false,
          why: homePlan.kind === "as_set" ? homePlan.why : undefined,
          ...(homePlan.kind === "as_set" && homePlan.otherConversation ? { otherConversationRecord: { revision: homePlan.otherConversation.revision } } : {}) };
    // The seat's conversation before the launch: a written-back home is put back only once it's current again.
    const originalBefore = appliedHome && homeRuntime ? readRuntimeHomeState(repo(c).db, sessions(c), nodeId, homeRuntime).original : null;
    const diagnosticTokens = () => {
      const tokens = new Set<string>(facts.snapshot.data.sessions.filter(row => row.nodeId === nodeId)
        .map(row => row.resumeToken).filter((token): token is string => !!token));
      for (const row of repo(c).db.prepare("SELECT resume_token FROM sessions WHERE node_id = ?").all(nodeId) as Array<{ resume_token: string | null }>) {
        if (row.resume_token) tokens.add(row.resume_token);
      }
      return [...tokens];
    };
    let launchedBindingId: string | undefined;
    const beforeNative = (resultSessionId?: string, bindingId?: string) => {
      const rig = repo(c).getRig(rigId);
      if (!rig?.nodes.some(node => node.id === nodeId && node.logicalId === facts.node.logicalId)) return false;
      if (!refs.retained && dep<SnapshotRepository>(c, "snapshotRepo").findLatestRestoreUsable(rigId)?.id !== refs.snapshotId) return false;
      if (refs.retained && !dep<SnapshotRepository>(c, "snapshotRepo").selectRestoreUsable(rigId, refs.snapshotId).ok) return false;
      const current = selectedState(c, rigId, nodeId, refs, facts.snapshot);
      if (!current || !("native" in current) || current.native !== bound.native) return false;
      if (!resultSessionId) return true;
      const result = repo(c).db.prepare("SELECT node_id, session_name, status FROM sessions WHERE id = ?").get(resultSessionId) as
        { node_id: string; session_name: string; status: string } | undefined;
      const binding = sessions(c).getBindingForNode(nodeId);
      const running = repo(c).db.prepare("SELECT id FROM sessions WHERE node_id = ? AND status = 'running'").all(nodeId) as Array<{ id: string }>;
      const owned = !!bindingId && result?.node_id === nodeId && result.status === "running" && binding?.id === bindingId
        && binding?.tmuxSession === result.session_name && running.length === 1 && running[0]?.id === resultSessionId
        && (!launchedBindingId || launchedBindingId === bindingId);
      if (owned) launchedBindingId = bindingId;
      return owned;
    };
    const beforeRegistration = () => {
      if (!beforeNative()) return false;
      if (sessions(c).getBindingForNode(nodeId)) return false;
      const running = repo(c).db.prepare("SELECT id FROM sessions WHERE node_id = ? AND status = 'running'").all(nodeId);
      return running.length === 0;
    };
    let result: Awaited<ReturnType<RestoreOrchestrator["launchSingleNode"]>>;
    try {
      result = await dep<RestoreOrchestrator>(c, "restoreOrchestrator").launchSingleNode(rigId, facts.node.logicalId, {
        snapshotId: refs.snapshotId, adapters: dep<Record<string, RuntimeAdapter>>(c, "runtimeAdapters"), fsOps: { exists: existsSync },
        selectedHistory: { nodeId, historySessionId: refs.historySessionId, beforeEffect, beforeRegistration, beforeNative, ...(original ? { currentChoices: true as const } : {}) },
        ...(refs.keepModel ? { keepModel: refs.keepModel } : {}),
      });
    } catch (error) {
      // An error out of the launch can come before or after the terminal or the native resume, so what it left is
      // unknown: a written-back home stays as applied, nothing is put back, and the result names that home.
      return c.json({ ok: false, ...(original ? { partial: true, operationId: body.operationId,
          ...(identityIssue ? { identityEvidence: identityIssue } : {}) } : {}), rigId, nodeId, snapshotId: refs.snapshotId, historySessionId: refs.historySessionId,
        code: original ? "operation_unconfirmed" : "launch_error", sourceSessionId: refs.historySessionId, resultSessionId: null,
        message: original ? "The original-only effect did not return a confirmed result. Reconcile this operation and seat before retrying."
          : "The launch failed with an error, so whether the selected conversation started isn't known. Inspect this seat before retrying.",
        error: redactDiagnostic(error instanceof Error ? error.message : String(error), diagnosticTokens()),
        ...(attempted ? { runtimeHome: { attempted, sessionRegistered: null,
          ...(appliedHome ? { putBack: null, notPutBack: "outcome_unknown" } : {}) } } : {}) }, original ? 409 : 500);
    }
    const outcome = result.launched?.[0];
    const ok = result.ok && outcome?.status === "resumed" && outcome.sourceSessionId === refs.historySessionId
      && !!outcome.resultSessionId && !!launchedBindingId && beforeNative(outcome.resultSessionId, launchedBindingId)
      && (!original || await matchesRunning() && beforeNative(outcome.resultSessionId, launchedBindingId));
    // A written-back home is put back only when the launch is known to have been rolled back or never to have started, and
    // the seat's conversation is the one it had before. Known means one of the orchestrator's positive facts: its
    // compensation left no terminal (none created, or tmux confirmed the stop) and put the earlier state back, or it
    // returned before the launch (notStarted, or no outcome for this seat), so no session was registered and no resume
    // was sent. A terminal registered without a resume, an unconfirmed creation or stop, a thrown launch, a confirmed
    // resume (a Claude conversation continued under a new id included) and an outcome that isn't known all keep it, and
    // the result says which.
    const rolledBack = !!appliedHome && !!homeRuntime && !ok && (!outcome || outcome.compensated === true || outcome.notStarted === true)
      && readRuntimeHomeState(repo(c).db, sessions(c), nodeId, homeRuntime).original === originalBefore;
    const putBack = appliedHome && homeRuntime && rolledBack
      ? seatLifecycleService(c).revertSelectedRuntimeHome({ nodeId, runtime: homeRuntime, rigId, logicalId: facts.node.logicalId,
        applied: appliedHome, operator: transportSenderSession(c) ?? null })
      : null;
    const notPutBack = putBack ? undefined : ok ? "resume_confirmed" : rolledBack ? "changed_since_apply" : "outcome_unknown";
    const tokens = diagnosticTokens();
    const response = { ok, ...(original ? { partial: !ok, operationId: body.operationId,
      ...(identityIssue ? { identityEvidence: identityIssue } : {}) } : {}), rigId, nodeId, snapshotId: refs.snapshotId, historySessionId: refs.historySessionId,
      code: !ok && outcome?.status === "resumed" ? "resume_unconfirmed" : outcome?.status ?? result.code ?? "resume_unconfirmed",
      sourceSessionId: refs.historySessionId, resultSessionId: outcome?.resultSessionId ?? null,
      message: redactDiagnostic(outcome?.error ?? result.message ?? (ok ? "Selected native history resumed and joined." : "Selected resume was not confirmed; inspect this seat before retrying."), tokens),
      warnings: result.warnings?.map(warning => redactDiagnostic(warning, tokens)),
      attentionEvidence: redactDiagnostic(outcome?.attentionEvidence, tokens),
      ...(outcome?.processLimits ? { processLimits: outcome.processLimits } : {}),
      // The kept model selected for this launch and the one it replaced; selected isn't proof that the agent started.
      ...(outcome?.keptModel ? { keptModel: outcome.keptModel } : {}),
      // The home this resume was bound to and attempted, and whether OpenRig registered a terminal session for it. That's
      // not the native resume: whether that ran and took is `ok` and `code`. A written-back home's put-back, or why it
      // stayed. The conversation id itself isn't repeated.
      ...(attempted ? { runtimeHome: { attempted, sessionRegistered: !!outcome?.resultSessionId,
        ...(appliedHome ? { putBack: putBack ? { home: putBack.home, revision: putBack.revision } : null, ...(notPutBack ? { notPutBack } : {}) } : {}) } } : {}) };
    return c.json(response, ok ? 200 : 409);
  });
 }
startupRoutes.post("/:rigId/nodes/:nodeId", c => applySelectedHistory(c));
startupRoutes.post("/:rigId/nodes/:nodeId/original", c => applySelectedHistory(c, true));

startupRoutes.post("/:rigId/:logicalId", async (c) => {
  const rig = repo(c).getRig(c.req.param("rigId"));
  const node = rig?.nodes.find((entry) => entry.logicalId === c.req.param("logicalId"));
  if (!rig || !node) return c.json({ ok: false, message: "Selected seat is no longer available." }, 404);
  return exclusive(c, node.id, async () => {
    const body = await c.req.json().catch(() => ({}));
    if (!["resume", "start", "fresh", "continue"].includes(body.action) || typeof body.revision !== "string") return c.json({ ok: false, message: "A named action and current seat revision are required." }, 400);
    if (body.revision !== startupRevision(repo(c).db, node)) return c.json({ ok: false, code: "selection_changed", message: "The seat changed since this choice was displayed. Refresh and make a new decision." }, 409);
    const observed = await observeSeat(c, rig, node);
    if (body.action === "continue") {
      // A kept name another seat runs under is said as it is, as the other actions below say it.
      if (observed.state === "address_conflict") return c.json({ ok: false, code: observed.state, message: observed.detail, sessionName: observed.sessionName }, 409);
      const result = await seatLifecycleService(c).continueStartup(seatRef(rig, node));
      await refreshNativeMetadata(c, rig.rig.id);
      return c.json(result, result.ok ? 200 : 409);
    }
    // A present or unprobeable pane is never overwritten, even on explicit fresh. A fresh start of a seat whose kept name another
    // seat runs under goes on only while its own address has no terminal.
    const freshPastConflict = body.action === "fresh" && "freshFree" in observed && observed.freshFree;
    if (observed.state !== "stopped" && !(observed.state === "transport_unavailable" && body.action !== "fresh") && !freshPastConflict) return c.json({ ok: observed.state === "running", code: observed.state,
      message: observed.detail, sessionName: observed.sessionName }, observed.state === "running" ? 200 : 409);
    if (node.runtime === "codex" || node.runtime === "claude-code") {
      const auth = await defaultProbeRuntimes();
      if ((node.runtime === "codex" ? auth.codex : auth.claudeCode) === "unavailable") return c.json({ ok: false, code: "provider_prerequisite", freshAllowed: false,
        message: `${node.runtime} is unavailable or unauthenticated. Repair it and retry. Starting a fresh conversation cannot repair authentication.` }, 409);
    }
    if (body.revision !== startupRevision(repo(c).db, node)) return c.json({ ok: false, code: "selection_changed",
      message: "The seat changed while prerequisites were checked. Refresh before making a new decision." }, 409);
    const history = sessions(c).getSessionsForRig(rig.rig.id).filter((session) => session.nodeId === node.id);
    if (body.action === "start" && history.length > 0) return c.json({ ok: false, code: "history_present", message: "This seat has prior history. Choose resume, or explicitly confirm a fresh conversation." }, 409);
    if (body.action === "fresh") {
      const result = await seatLifecycleService(c).launchFresh({ seatRef: seatRef(rig, node), fresh: true,
        reason: `TUI explicit fresh consent for ${node.logicalId}, observed revision ${body.revision}`, stop: false });
      await refreshNativeMetadata(c, rig.rig.id);
      if (result.ok) dep<SnapshotCapture>(c, "snapshotCapture").captureSnapshot(rig.rig.id, "auto-rehydrate");
      return c.json(result, result.ok ? 200 : 409);
    }
    // Never-occupied builtin seats reuse materialization's existing launch effect.
    if (history.length === 0 && rig.rig.name === "kernel") {
      const root = kernelRoot();
      const raw = RigSpecCodec.parse(readFileSync(root + (node.runtime === "codex" ? "rig-codex-only.yaml" : "rig-claude-only.yaml"), "utf8"));
      const spec = RigSpecSchema.normalize(raw as Record<string, unknown>);
      const pod = spec.pods.find((entry) => entry.id === node.logicalId.split(".")[0]);
      const member = pod?.members.find((entry) => `${pod.id}.${entry.id}` === node.logicalId);
      if (!pod || !member || member.agentRef !== node.agentRef || member.runtime !== node.runtime) return c.json({ ok: false, message: "This kernel seat differs from the installed definition; its owner must repair the startup source." }, 409);
      const result = await dep<PodRigInstantiator>(c, "podInstantiator").launchBinding({ rigId: rig.rig.id, rigSpec: spec, rigRoot: root, pod,
        member: { ...member, ...(node.model ? { model: node.model } : {}) }, qualifiedId: node.logicalId, nodeId: node.id, cwdOverride: node.cwd ?? undefined,
        createCwd: true }); // a never-occupied kernel seat starts from its installed definition, a spec entry point
      await refreshNativeMetadata(c, rig.rig.id);
      dep<SnapshotCapture>(c, "snapshotCapture").captureSnapshot(rig.rig.id, "auto-rehydrate");
      const after = await observeSeat(c, rig, node);
      const ok = result.status === "launched" && after.state === "running";
      return c.json({ ...result, ok, observed: after, ...(!ok ? { message: after.detail, freshAllowed: false } : {}) }, ok ? 200 : 409);
    }
    const selectedRig = { ...rig, nodes: [node] };
    let snapshot = currentSnapshot(c, selectedRig);
    if (!snapshot) {
      const eligibility = assessCurrentStateRehydrateEligibility(repo(c).db, selectedRig);
      if (!eligibility.ok) return c.json({ ok: false, code: "startup_source_unavailable", message: eligibility.blockers.join("; ") }, 409);
      snapshot = dep<SnapshotCapture>(c, "snapshotCapture").captureSnapshot(rig.rig.id, "auto-rehydrate");
    }
    const forecast = buildRestorePlanPreview(selectedRig, snapshot, collectPreviewSessionRows(repo(c).db, selectedRig, snapshot), undefined, Date.now(),
      {}, undefined, undefined, undefined, undefined, piWrittenConversationForecast(repo(c).db, dep<Record<string, RuntimeAdapter>>(c, "runtimeAdapters"))).nodes[0]!;
    if (history.length > 0 && forecast.intendedAction !== "resume-original") return c.json({ ok: false, code: "resume_unavailable", freshAllowed: forecast.freshRequired,
      message: forecast.reason ?? "The prior conversation cannot be resumed under this seat's configured policy. A fresh conversation needs a separate decision." }, 409);
    const result = await dep<RestoreOrchestrator>(c, "restoreOrchestrator").launchSingleNode(rig.rig.id, node.logicalId, {
      snapshotId: snapshot.id, adapters: dep<Record<string, RuntimeAdapter>>(c, "runtimeAdapters"), fsOps: { exists: existsSync },
    });
    const outcome = result.launched?.[0];
    const ok = result.ok && (!outcome || ["resumed", "fresh-primed"].includes(outcome.status));
    await refreshNativeMetadata(c, rig.rig.id);
    return c.json({ ...result, ok, code: outcome?.status ?? result.code,
      message: outcome?.error ?? result.message ?? (outcome?.status === "resumed" ? "Previous conversation resumed." : "Seat launch reconciled.") }, ok ? 200 : 409);
  });
});
