import type { Context } from "hono";
import { SeatRenameLifecycle, matchesSeatRenameRequest } from "../domain/seat-rename-lifecycle.js";
import { SeatAddressIdentity } from "../domain/seat-address-identity.js";
import type { RigRepository } from "../domain/rig-repository.js";
import type { QueueRepository } from "../domain/queue-repository.js";
import { WatchdogJobsRepository } from "../domain/watchdog-jobs-repository.js";
import type { TmuxAdapter } from "../adapters/tmux.js";
import type { GatewaySubsystem } from "../domain/gateway/gateway-subsystem.js";
import type { ClaudeCompactionEnforcer } from "../domain/claude-compaction-enforcer.js";
import type { OccupantInvalidator } from "../domain/occupant-invalidator.js";
import type { MissionControlReadLayer } from "../domain/mission-control/mission-control-read-layer.js";
import type { TranscriptStore } from "../domain/transcript-store.js";
import { SettingsStore } from "../domain/user-settings/settings-store.js";
import { previewSeatRenameConfiguration, applySeatRenameConfigMove } from "../domain/seat-rename-config.js";
import { join } from "node:path";
import { getCompatibleOpenRigPath, getOpenRigHome } from "../openrig-compat.js";
import { localSeatAddress, transportSenderSession } from "./require-sender-identity.js";
import type { SeatResolution } from "../domain/seat-move-work.js";
import { seatRenameRetryCommand, readSeatRenameRecord } from "../domain/seat-rename-paths.js";

/** No caller-supplied filesystem paths or plan objects. The daemon previews and applies its own native facts. */
export async function renameSeat(c: Context, resolveSeat: (ref: string) => SeatResolution) {
  const body: unknown = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body) || !("source" in body) || typeof body.source !== "string"
    || !("to" in body) || typeof body.to !== "string" || ("dryRun" in body && typeof body.dryRun !== "boolean"))
    return c.json({ ok: false, code: "invalid_request", message: "Name source, to and an optional boolean dryRun." }, 400);
  const actor = transportSenderSession(c) ?? ("operator" in body && typeof body.operator === "string" ? body.operator.trim() : "");
  const dryRun = "dryRun" in body && body.dryRun === true;
  if (!dryRun && (!actor || actor.startsWith("daemon:"))) return c.json({ ok: false, code: "actor_required", message: "Sender identity is required; pass --operator outside a managed seat." }, 400);
  const reason = "reason" in body && typeof body.reason === "string" ? body.reason.trim() : "";
  const renameId = "renameId" in body && typeof body.renameId === "string" ? body.renameId : "";
  if (!dryRun && (!reason || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(renameId))) return c.json({ ok: false, code: "invalid_request", message: "Apply needs a reason and a bounded renameId for retry." }, 400);
  const repo = c.get("rigRepo" as never) as RigRepository;
  const source = localSeatAddress(body.source, repo.db);
  const queue = c.get("queueRepo" as never) as QueueRepository | undefined;
  const tmux = c.get("tmuxAdapter" as never) as TmuxAdapter;
  const enforcer = c.get("compactionEnforcer" as never) as ClaudeCompactionEnforcer | undefined;
  const invalidator = c.get("occupantInvalidator" as never) as OccupantInvalidator | undefined;
  const gateway = c.get("gatewaySubsystem" as never) as GatewaySubsystem | undefined;
  const transcripts = c.get("transcriptStore" as never) as TranscriptStore | undefined;
  if (!queue || !tmux.deliveryGuard || !enforcer || !invalidator) return c.json({ ok: false, code: "rename_unavailable", message: "The native queue, delivery guard, compaction controller and occupant invalidator must be available; nothing renamed." }, 503);
  const home = getOpenRigHome(), settings = new SettingsStore(join(home, "config.json"));
  const service = new SeatRenameLifecycle(repo.db, new SeatAddressIdentity(repo.db, queue, new WatchdogJobsRepository(repo.db)), tmux.deliveryGuard, tmux, {
    topologyRoot: () => String(settings.resolveOne("topology.root").value),
    configuration: (from, to) => previewSeatRenameConfiguration(from, to, { home, settings, liveSlack: (from, to) => gateway?.seatRenameMoves(from, to) ?? [] }),
    native: { home, transcriptsRoot: transcripts?.transcriptsRoot ?? getCompatibleOpenRigPath("transcripts"),
      applyConfigMove: (move, from, to) => applySeatRenameConfigMove(move, from, to, entry => gateway?.applySeatRenameMove(entry),
        (from, resolved) => (c.get("missionControlReadLayer" as never) as MissionControlReadLayer | undefined)?.applySeatRenameMove(from, resolved)),
      beforeMove: from => enforcer.invalidateOccupant(from),
      invalidate: (from, to) => {
        invalidator.invalidateRetiringOccupant({ retiringSessionName: from, successorSessionName: to });
      } },
  });
  try {
    const retried = !dryRun ? await service.retry({ renameId, source, to: body.to, reason, actor }) : null;
    if (retried) return c.json({ ok: true, ...retried });
    const node = repo.db.prepare("SELECT n.id FROM nodes n JOIN rigs r ON r.id=n.rig_id WHERE n.id=? AND r.archived_at IS NULL").get(source) as { id: string } | undefined;
    const resolved = node ? { ok: true as const, seat: { nodeId: node.id } } : resolveSeat(source);
    if (!resolved.ok) return c.json(resolved, 404);
    const plan = await service.preview(resolved.seat.nodeId, body.to);
    const workRows = repo.db.prepare(`SELECT qitem_id AS qitemId,state,claimed_at AS claimedAt,blocked_on AS blockedOn,expires_at AS expiresAt,return_route AS returnRoute
      FROM queue_items WHERE qitem_id IN (SELECT json_extract(value,'$.qitemId') FROM json_each(?)) ORDER BY qitem_id`).all(JSON.stringify(plan.work.rows));
    const workJobs = repo.db.prepare(`SELECT job_id AS jobId,policy,state,target_session AS targetSession FROM watchdog_jobs
      WHERE job_id IN (SELECT json_extract(value,'$.jobId') FROM json_each(?)) ORDER BY job_id`).all(JSON.stringify(plan.work.jobs));
    if (dryRun) return c.json({ ok: true, dryRun: true, willMutate: false, ...plan, workRows, workJobs });
    return c.json({ ok: true, ...await service.apply({ renameId, plan, reason, actor }) });
  } catch (error) {
    const committed = dryRun ? undefined : repo.db.prepare("SELECT request_json,path_moves_pending FROM seat_renames WHERE rename_id=?").get(renameId) as { request_json: string; path_moves_pending: number } | undefined;
    const recorded = committed ? readSeatRenameRecord<Parameters<SeatRenameLifecycle["apply"]>[0]>(committed.request_json) : undefined;
    const sameRequest = recorded && matchesSeatRenameRequest(recorded, { source, to: body.to, reason, actor });
    if (committed?.path_moves_pending && sameRequest) return c.json({ ok: false, code: "rename_committed_moves_pending", renameId,
      retryCommand: seatRenameRetryCommand({ source, to: body.to, renameId, reason, actor }),
      message: `The seat was renamed; its recorded moves still need to finish. ${error instanceof Error ? error.message : "Retry the same rename."}` }, 409);
    return c.json({ ok: false, code: "rename_refused_or_incomplete", renameId: dryRun ? null : renameId,
      message: error instanceof Error ? error.message : "Rename did not complete; inspect or retry the same rename id." }, 409);
  }
}
