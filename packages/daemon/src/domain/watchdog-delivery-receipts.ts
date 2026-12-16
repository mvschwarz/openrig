import { OutboxHandler } from "./outbox-handler.js";
import { QueueWakeRepository } from "./queue-wake-repository.js";
import { resolveWakeRetryCap, resolveWakeRetryIntervalSeconds } from "./queue-wake-ladder.js";
import type { DeliveryFn, DeliveryOutcome, WatchdogDeliverySource } from "./watchdog-policy-engine.js";
import { isQueueOnlyDeliveryCode, QUEUED_AS_ROW, type QueueOnlyDeliveryCode } from "./watchdog-history-log.js";
import type { WatchdogUsageLimitState } from "./watchdog-usage-limit.js";

const PREFIX = "watchdog-occurrence-";

/** The id of the cold row a reminder occurrence becomes at a queue-only seat: a retried occurrence (or digest) finds the
 *  same row. */
export function queueOnlyRowId(occurrenceId: string): string {
  return `qitem-watchdog-${occurrenceId.replace(/[^A-Za-z0-9-]/g, "-")}`;
}
type Receipt = { attempts: number; retryAt?: string; message: string; nextAction?: string; terminalReason?: string; ended?: boolean; error?: string; heldIds?: string[];
  usageLimit?: { identity: string; asOf: string; resetsAt: string; ordinaryRetryAt: string };
  /** A changed account/occupant or positive activity invalidated this old limit for this occurrence. */
  ignoreLimitThrough?: string;
  /** At a queue-only seat (#3076), what the occurrence became; its outbox `delivered` is custody, not typed input. */
  queueOnly?: { code: QueueOnlyDeliveryCode; qitemId?: string };
  /** The attempt was to a queue-only seat: it writes a queue row or note, never terminal input. */
  queueOnlyTarget?: boolean };

/** Occurrence custody uses the existing outbox. The watchdog's own loop is its only retry driver.
 * This is for scheduled periodic reminders, including digests, and for the artifact policies (`artifact-pool-ready`,
 * `edge-artifact-required`); other condition policies keep their existing receipts. */
export function withWatchdogReceipts(send: DeliveryFn, deps: {
  outbox: OutboxHandler; now?: () => Date; retryIntervalSeconds?: number; retryCap?: number;
  isQueueOnlySeat?: (sessionName: string) => boolean;
  readUsageLimitState?: (sessionName: string) => WatchdogUsageLimitState | null;
}): DeliveryFn {
  const { outbox } = deps;
  const wakes = new QueueWakeRepository(outbox.db);
  const now = deps.now ?? (() => new Date());
  const interval = deps.retryIntervalSeconds ?? resolveWakeRetryIntervalSeconds();
  const cap = deps.retryCap ?? resolveWakeRetryCap();
  const readLimit = (session: string) => {
    try { return deps.readUsageLimitState?.(session) ?? null; } catch { return null; }
  };
  const members = (source: WatchdogDeliverySource) => !source.occurrenceId
    || !(source.policy === "periodic-reminder" || source.policy === "artifact-pool-ready" || source.policy === "edge-artifact-required") ? []
    : (source.policy === "periodic-reminder" ? (source.members ?? [{ jobId: source.jobId, occurrenceId: source.occurrenceId }])
      : [{ jobId: source.jobId, occurrenceId: source.occurrenceId }])
      .map(member => ({ ...member, id: PREFIX + member.occurrenceId }));
  const read = (id: string): Receipt | undefined => {
    const row = outbox.db.prepare("SELECT guard_delivery FROM outbox_entries WHERE outbox_id=?").get(id) as { guard_delivery: string | null };
    return row.guard_delivery ? JSON.parse(row.guard_delivery).watchdog : undefined;
  };
  const save = (id: string, receipt: Receipt) => outbox.db.prepare(
    "UPDATE outbox_entries SET guard_delivery=json_set(COALESCE(guard_delivery,'{}'),'$.watchdog',json(?),'$.ids',json(?)) WHERE outbox_id=?",
  ).run(JSON.stringify(receipt), JSON.stringify([id]), id);
  const reconcile = (source: WatchdogDeliverySource): DeliveryOutcome | null => {
    const selected = members(source);
    if (!selected.length) return null;
    const entries = selected.map(m => outbox.getById(m.id));
    if (entries.every(e => e?.deliveryState === "delivered")) {
      const first = read(selected[0]!.id);
      return { status: "ok", occurrenceTracked: true, reconciled: true, outboxIds: selected.map(m => m.id), sentMessage: first?.message,
        targetSession: entries[0]?.destinationSession,
        ...(first?.queueOnly ? { code: first.queueOnly.code, ...(first.queueOnly.qitemId ? { queuedQitemId: first.queueOnly.qitemId } : {}) } : {}) };
    }
    if (entries.every(e => e?.deliveryState === "retained" || e?.deliveryState === "retired")) {
      return { status: "retained", occurrenceTracked: true, reconciled: true, targetSession: entries[0]?.destinationSession,
        outboxIds: [...new Set(selected.flatMap(m => [m.id, ...(read(m.id)?.heldIds ?? [])]))] };
    }
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry) continue;
      let receipt = read(selected[i]!.id);
      if (entry.deliveryState === "failed" && receipt?.usageLimit) {
        const held = receipt.usageLimit, current = readLimit(entry.destinationSession);
        const recovered = current && (current.identity !== held.identity || Date.parse(current.clearedAt ?? "") > Date.parse(held.asOf));
        const stillLimited = current?.identity === held.identity && current.limit?.asOf === held.asOf
          && current.limit.resetsAt === held.resetsAt;
        if (recovered) {
          receipt = { ...receipt, usageLimit: undefined, retryAt: undefined, ignoreLimitThrough: held.asOf };
          save(entry.outboxId, receipt);
        } else if (!stillLimited && receipt.retryAt !== held.ordinaryRetryAt) {
          // Keep the old comparison key until the next attempt: a move after this unreadable tick still wakes early.
          receipt = { ...receipt, retryAt: held.ordinaryRetryAt };
          save(entry.outboxId, receipt);
        }
      }
      if (receipt?.ended || receipt?.terminalReason) return selected.length > 1 ? { status: "failed", occurrenceTracked: true, deferred: true, targetSession: entry.destinationSession }
        : { status: "failed", occurrenceTracked: true, targetSession: entry.destinationSession, outboxIds: [entry.outboxId],
          error: receipt.error ?? receipt.terminalReason, occurrenceComplete: true, terminalReason: receipt.terminalReason, nextAction: receipt.nextAction };
      if (entry.deliveryState === "sending" || entry.deliveryState === "indeterminate") {
        if (selected.length > 1) return { status: "failed", occurrenceTracked: true, deferred: true, targetSession: entry.destinationSession };
        // At a queue-only seat the interrupted write was a queue row or note: nothing could have been typed, so the
        // occurrence isn't ended. Its own open row is its delivery; without one it's owed again, under the same id (the
        // row is created idempotently by that id), so a park's one-shot wake isn't spent without a row or note.
        if (receipt?.queueOnlyTarget) {
          const qitemId = queueOnlyRowId(selected[0]!.occurrenceId);
          // One transaction, as a normal completion's finalize and receipt are: a stop between them can't leave the entry
          // delivered without its queue receipt (the row pointer).
          const queued = outbox.db.transaction(() => {
            const row = outbox.db.prepare("SELECT state FROM queue_items WHERE qitem_id=?").get(qitemId) as { state: string } | undefined;
            const open = !!row && ["pending", "in-progress", "blocked"].includes(row.state);
            if (entry.deliveryState === "indeterminate") outbox.claimForDelivery(entry.outboxId);
            outbox.finalizeDelivery(entry.outboxId, open ? "delivered" : "failed");
            if (open) save(entry.outboxId, { ...receipt, queueOnly: { code: QUEUED_AS_ROW, qitemId } });
            return open;
          })();
          if (!queued) return null;
          return { status: "ok", occurrenceTracked: true, reconciled: true, outboxIds: [entry.outboxId], sentMessage: receipt.message,
            targetSession: entry.destinationSession, code: QUEUED_AS_ROW, queuedQitemId: qitemId };
        }
        return { status: "failed", occurrenceTracked: true, occurrenceComplete: true, targetSession: entry.destinationSession,
          inputPhase: "attempted", error: "Prior scheduled input is unconfirmed; no replay was attempted.",
          outboxIds: selected.map(m => m.id),
          nextAction: `Inspect outbox ${entry.outboxId} and the recipient before any manual replay; input is unconfirmed. This occurrence ends; the next regular cycle is a new occurrence.` };
      }
      if (entry.deliveryState === "pending" && source.policy !== "periodic-reminder") {
        // A claim rolled back before transport restores attempts to zero; that intent is still owed, not uncertain.
        if (receipt?.attempts === 0) continue;
        // An artifact intent exists before transport by contract. Without a durable result, do not replay it; persist
        // uncertainty so later passes don't mistake this for a still-unclaimed intent.
        outbox.db.prepare("UPDATE outbox_entries SET delivery_state = 'indeterminate' WHERE outbox_id = ? AND delivery_state = 'pending'").run(entry.outboxId);
        return { status: "failed", occurrenceTracked: true, occurrenceComplete: true, targetSession: entry.destinationSession,
          inputPhase: "attempted", error: "Prior artifact send intent has no recorded result; no replay was attempted.",
          outboxIds: [entry.outboxId], nextAction: `Inspect outbox ${entry.outboxId} and the recipient before any manual replay; this occurrence ends without a result.` };
      }
      if (entry.deliveryState === "delivered" || entry.deliveryState === "retained" || entry.deliveryState === "retired"
        || (receipt?.retryAt && Date.parse(receipt.retryAt) > now().getTime())) {
        // A pass can have collected new jobs before another member's receipt landed. Re-group next pass.
        return { status: "failed", occurrenceTracked: true, deferred: true, retryAt: receipt?.retryAt, targetSession: entry.destinationSession };
      }
    }
    return null;
  };

  const deliver: DeliveryFn = async (request, source) => {
    let selected = members(source);
    let activeRequest: typeof request = { ...request };
    let deliveryClaimed = false;
    // Before the claim the owed occurrence follows the current recipient. A claimed attempt keeps its recipient: the
    // delivery compares each re-check with it and ends with no input when a move changed it (#4420), so a claimed
    // receipt is never redirected.
    const resolveTarget = () => {
      const target = source.resolveTarget?.();
      if (target === null) return null;
      if (target && !deliveryClaimed) activeRequest = { ...activeRequest, targetSession: target };
      return target ?? activeRequest.targetSession;
    };
    /** Gives the claim back with no input written: the same occurrence stays owed, without spending its attempt. */
    const releaseClaim = () => outbox.db.transaction(() => {
      for (const member of selected) {
        const receipt = read(member.id);
        const attempts = Math.max(0, (receipt?.attempts ?? 1) - 1);
        // An unattempted intent is pending; after earlier no-input attempts it is failed and still retryable.
        outbox.db.prepare("UPDATE outbox_entries SET delivery_state = ? WHERE outbox_id = ? AND delivery_state = 'sending'")
          .run(attempts === 0 ? "pending" : "failed", member.id);
        if (receipt) save(member.id, { ...receipt, attempts });
      }
    })();
    /** A queue-only artifact delivery becomes a delivered receipt, at the seat it was written for. A receipt an attempt
     *  already holds (in flight or uncertain) is left as it is. */
    const recordQueued = (members: typeof selected, code: QueueOnlyDeliveryCode, delivery: DeliveryOutcome) => outbox.db.transaction(() => {
      for (const member of members) {
        if (!outbox.getById(member.id)) {
          outbox.record({ outboxId: member.id, senderSession: "watchdog@system", destinationSession: delivery.targetSession ?? activeRequest.targetSession,
            body: activeRequest.message, auditPointer: member.jobId });
        }
        if (!["pending", "failed"].includes(outbox.getById(member.id)!.deliveryState)) continue;
        // An owed receipt from an earlier no-input attempt at another seat follows the delivery, as a claim's does.
        outbox.db.prepare("UPDATE outbox_entries SET destination_session = ? WHERE outbox_id = ?")
          .run(delivery.targetSession ?? activeRequest.targetSession, member.id);
        const receipt = read(member.id);
        outbox.claimForDelivery(member.id);
        outbox.finalizeDelivery(member.id, "delivered");
        save(member.id, { attempts: receipt?.attempts ?? 0, message: request.message,
          queueOnly: { code, ...(delivery.queuedQitemId ? { qitemId: delivery.queuedQitemId } : {}) } });
      }
    })();
    const initialTarget = resolveTarget();
    if (!initialTarget) return { status: "failed", deferred: true, sent: false, inputPhase: "not_reached" };
    if (source.resolveTarget) activeRequest = { ...activeRequest, refreshTarget: resolveTarget };
    // Queue-only artifact receipts commit in the queue writer's transaction, before control returns to this wrapper.
    let queued: typeof selected = [];
    if (source.policy !== "periodic-reminder" && deps.isQueueOnlySeat?.(activeRequest.targetSession)) { queued = selected; selected = []; }
    if (!selected.length) {
      // An occurrence a receipt already accounts for (delivered as typed input before the seat turned queue-only, say)
      // isn't written again as a row or note, whoever calls.
      const prior = queued.length ? reconcile(source) : null;
      if (prior) return prior;
      const delivery = await send({ ...activeRequest, recordQueueDelivery: delivery =>
        recordQueued(queued, delivery.code, { ...delivery, status: "ok" }) }, source);
      // Nothing was written and nothing is spent: the job stays due for its current recipient, or until it resolves.
      if ((delivery.recipientChanged || delivery.recipientUnresolved) && (delivery.sent === false || delivery.inputPhase === "not_reached")) {
        return { ...delivery, deferred: true };
      }
      // The row or note is this occurrence's delivery. Its receipt lets a pass after a failed history write reconcile it,
      // at this seat or at the typed seat the work moved to, instead of sending it again (#4420).
      if (delivery.status === "ok" && isQueueOnlyDeliveryCode(delivery.code)) recordQueued(queued, delivery.code, delivery);
      return { ...delivery, targetSession: delivery.targetSession ?? activeRequest.targetSession };
    }
    const prior = reconcile(source);
    if (prior) return prior;
    const claimed = outbox.db.transaction(() => {
      for (const member of selected) {
        const existing = outbox.getById(member.id);
        if (!existing) {
          outbox.record({ outboxId: member.id, senderSession: "watchdog@system", destinationSession: activeRequest.targetSession,
            body: activeRequest.message, auditPointer: member.jobId });
          save(member.id, { attempts: 0, message: request.message });
        } else if (["pending", "failed"].includes(existing.deliveryState) && existing.destinationSession !== activeRequest.targetSession) {
          // No input started for this receipt. Carry the same owed occurrence to the current recipient before claiming it;
          // an in-flight or uncertain row is never redirected or replayed here.
          outbox.db.prepare("UPDATE outbox_entries SET destination_session = ? WHERE outbox_id = ? AND delivery_state IN ('pending', 'failed')")
            .run(activeRequest.targetSession, member.id);
        }
      }
      // Synchronous transaction: no other drainer can claim a subset between the check and these writes.
      if (selected.some(m => !["pending", "failed"].includes(outbox.getById(m.id)!.deliveryState))) return false;
      const queueOnlyTarget = deps.isQueueOnlySeat?.(activeRequest.targetSession) === true;
      for (const member of selected) {
        outbox.claimForDelivery(member.id);
        const receipt = read(member.id) ?? { attempts: 0, message: request.message };
        save(member.id, { attempts: receipt.attempts + 1, message: request.message,
          ...(receipt.ignoreLimitThrough ? { ignoreLimitThrough: receipt.ignoreLimitThrough } : {}), ...(queueOnlyTarget ? { queueOnlyTarget } : {}) });
      }
      return true;
    })();
    if (!claimed) return { status: "failed", occurrenceTracked: true, deferred: true };
    deliveryClaimed = true;
    const beforeTransportTarget = resolveTarget();
    if (!beforeTransportTarget || beforeTransportTarget !== activeRequest.targetSession) {
      releaseClaim();
      return { status: "failed", occurrenceTracked: true, deferred: true, sent: false, inputPhase: "not_reached" };
    }
    const beforeLimit = selected.some(m => wakes.hasOwedOneShotParkWake(m.jobId)) ? readLimit(activeRequest.targetSession) : null;
    let result: DeliveryOutcome;
    try { result = await send(source.resolveTarget ? { ...activeRequest, refreshTarget: resolveTarget } : activeRequest, source); }
    catch (error) { result = { status: "failed", error: (error as Error).message }; }
    const noInput = result.sent === false || result.inputPhase === "not_reached";
    if ((result.recipientChanged || result.recipientUnresolved) && noInput) {
      // Moved, or not resolvable (the job gone or changed, or its seat draining), before any input: not a failed attempt.
      // The next pass claims it again for the current recipient once it resolves.
      releaseClaim();
      return { status: "failed", occurrenceTracked: true, deferred: true, sent: false, inputPhase: "not_reached", targetSession: activeRequest.targetSession };
    }
    // A reminder whose send can't reach its seat ends, as on main. An artifact job keeps its receipt for custody only: a
    // refusal before input leaves it owed and the job active, as main leaves an artifact job (#4420).
    const permanent = source.policy === "periodic-reminder" && (result.transportReason === "transport_unavailable"
      || result.code === "terminal_seat" || result.code === "retained_quota_full");
    const afterLimit = noInput && beforeLimit && (result.transportReason === "target_needs_input"
      || (result.status === "retained" && result.transportReason === "draft_input_busy")) ? readLimit(activeRequest.targetSession) : null;
    const memberOutcomes: Record<string, DeliveryOutcome> = {};
    outbox.db.transaction(() => {
      for (const member of selected) {
        const receipt = read(member.id)!;
        let retryAt: string | undefined, nextAction: string | undefined, terminalReason: string | undefined;
        let usageLimit: Receipt["usageLimit"], error = result.error;
        // An account/occupant move during the await must also invalidate the old hook on subsequent retries.
        if (beforeLimit?.limit && afterLimit && (beforeLimit.identity !== afterLimit.identity
          || Date.parse(afterLimit.clearedAt ?? "") > Date.parse(beforeLimit.limit.asOf))) {
          if (!(Date.parse(receipt.ignoreLimitThrough ?? "") >= Date.parse(beforeLimit.limit.asOf))) {
            receipt.ignoreLimitThrough = beforeLimit.limit.asOf;
          }
        }
        // No input reached the seat: keep this park's same occurrence owed until delivery or the park ends.
        const owedParkWake = noInput && wakes.hasOwedOneShotParkWake(member.jobId);
        const exhausted = receipt.attempts > cap && !owedParkWake;
        const unavailable = permanent && !owedParkWake;
        const limit = afterLimit?.limit;
        const currentLimit = owedParkWake && afterLimit && limit && beforeLimit?.identity === afterLimit.identity
          && Date.parse(limit.resetsAt) > now().getTime()
          && !(Date.parse(afterLimit.clearedAt ?? "") > Date.parse(limit.asOf))
          && !(Date.parse(receipt.ignoreLimitThrough ?? "") >= Date.parse(limit.asOf));
        // A draft-aware refusal writes no input. With the current limit hook, the same owed park wake
        // uses #3508's reset retry instead of ending as a retained occurrence without a retry.
        const status = result.status === "retained" && currentLimit ? "failed" : result.status;
        const state = status === "ok" ? "delivered" : status === "retained" ? "retained"
          : noInput ? "failed" : "indeterminate";
        if (status === "retained") {
          nextAction = `Retained by existing input protection; inspect held messages ${(result.outboxIds ?? []).join(", ")}. Nothing was delivered.`;
        }
        if (status === "failed") {
          if (noInput && unavailable) {
            terminalReason = "watchdog_delivery_unavailable";
            nextAction = `Inspect outbox ${member.id}: ${result.error ?? result.transportReason ?? "delivery failed"}. Fix the destination and register a replacement reminder.`;
          } else if (noInput && exhausted) {
            nextAction = `Inspect outbox ${member.id}: retry budget exhausted. This occurrence ends; the next regular cycle is a new occurrence. A one-shot timer records its failed wake and ends.`;
          } else if (noInput) {
            retryAt = new Date(now().getTime() + interval * 1000).toISOString();
            if (currentLimit) {
              usageLimit = { identity: afterLimit.identity, ...limit, ordinaryRetryAt: retryAt };
              retryAt = limit.resetsAt;
              error = `${result.error ?? "Wake refused"}; usage limit until ${retryAt}`;
            }
            nextAction = `Occurrence remains owed; retry at ${retryAt}. Inspect outbox ${member.id}.`;
          } else {
            nextAction = `Inspect outbox ${member.id} and the recipient before any manual replay; input is unconfirmed. This occurrence ends; the next regular cycle is a new occurrence.`;
          }
        }
        const ended = status === "failed" && (!noInput || unavailable || exhausted);
        outbox.finalizeDelivery(member.id, state);
        save(member.id, { ...receipt, ...(usageLimit ? { usageLimit, error } : {}), ...(ended ? { ended: true, error } : {}), ...(result.status === "retained" ? { heldIds: result.outboxIds ?? [] } : {}),
          ...(result.status === "ok" && isQueueOnlyDeliveryCode(result.code)
            ? { queueOnly: { code: result.code, ...(result.queuedQitemId ? { qitemId: result.queuedQitemId } : {}) } } : {}),
          ...(retryAt ? { retryAt } : {}), ...(nextAction ? { nextAction } : {}),
          ...(terminalReason ? { terminalReason } : {}) });
        memberOutcomes[member.jobId] = { ...result, status, targetSession: result.targetSession ?? activeRequest.targetSession,
          ...(usageLimit ? { error } : {}), occurrenceTracked: true, ...(ended ? { occurrenceComplete: true } : {}),
          outboxIds: [...new Set([member.id, ...(result.outboxIds ?? [])])], ...(retryAt ? { retryAt } : {}),
          ...(nextAction ? { nextAction } : {}), ...(terminalReason ? { terminalReason } : {}) };
      }
    })();
    return { ...memberOutcomes[selected[0]!.jobId]!, memberOutcomes };
  };
  deliver.reconcile = reconcile;
  return deliver;
}
