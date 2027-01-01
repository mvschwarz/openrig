import type Database from "better-sqlite3";
import { DRAFT_HELD_BEHIND_EARLIER, DRAFT_HELD_ELIGIBLE_TAG, DRAFT_HELD_PER_SENDER, DRAFT_HELD_REASONS, HELD_QUOTA_BYTES, HELD_QUOTA_COUNT, HELD_RETRY_NOT_ADMITTED, OutboxHandler, OutboxHandlerError, PERSON_DRAFT_HELD_TAG, STANDBY_WAKE_HELD_TAG, WAKE_INTENT_PREFIX, type OutboxEntry } from "./outbox-handler.js";
import { isOpenRigSender } from "../lib/pane-envelope.js";
import { HOOK_BRIDGE_CHANNEL } from "./hook-bridge.js";

/** OpenRig's own senders, which have their own schedules: the daemon and its subsystem actors (`isOpenRigSender`), and the
 *  `…@system` machinery (a watchdog, the wake ladder), as the stuck sweep reads them. */
const openRigOwnSender = (sender: string): boolean => isOpenRigSender(sender) || sender.endsWith("@system");
/** A plain message from an agent or a person: not a queue wake (it has its own retry) and not OpenRig's own notice or
 *  sender (the daemon, a watchdog, a notice), which keep their own schedules. */
const plainMessage = (opts: SendOpts): opts is SendOpts & { actorSession: string } => !opts.queueWake && !opts.openrigNotice && !!opts.actorSession && !openRigOwnSender(opts.actorSession);
/** Whether this plain message is delivered with the draft-aware checks at the seat now (by its mode, or by a middle level
 *  that admits it as draft-aware), as the draft-held pass itself reads it: there a message held for a draft is typed
 *  once the input is clear. */
const draftAwareOn = (guard: SeatDeliveryGuard, nodeId: string, opts: SendOpts): boolean =>
  guard.deliversDraftAware(nodeId, { source: "agent", urgent: !!opts.urgent });
import { DeliveryGuardError, type GuardTarget, type LeftoverSettlement, type SeatDeliveryGuard, type UnknownEnter, type WithheldPaste } from "./seat-delivery-guard.js";
import { withheldInputNotice } from "./outbox-handler.js";
import type { SendOpts, SendResult } from "./session-transport.js";

const PRE_INPUT_REFUSALS = new Set(["draft_input_busy", "draft_input_unknown", "draft_input_changed", "draft_wake_superseded", DRAFT_HELD_BEHIND_EARLIER, HELD_RETRY_NOT_ADMITTED,
  "target_needs_input", "wait_for_idle_timeout", "target_activity_unknown", "target_runtime_unverified", "target_runtime_not_running", "target_runtime_conflict",
  "invalid_wait_for_idle", "invalid_dangerously_interact", "dangerously_interact_requires_reason", "prompt_override_audit_unavailable",
  "transport_unavailable", "session_missing", "tmux_unavailable"]);

/** Only an already-held retry can regain custody after these confirmed pre-input refusals. Ordinary sends keep their
 *  existing refusal mapping; an attempted or uncertain write must never become eligible for automatic delivery. */
export function confirmedUnwrittenRetry(result: SendResult, inputWritten = false): boolean {
  return !result.ok && result.sent === false && result.inputPhase === "not_reached" && !inputWritten
    && (PRE_INPUT_REFUSALS.has(result.reason ?? "") || ["guard_target_changed", "caller_cancelled", "delivery_in_progress",
      "mid_work", "send_failed", "pane_in_mode", "typing_guard_enabled", "native_input_pending", "expected_identity_mismatch", "expected_identity_unavailable", "expected_activity_superseded"].includes(result.reason ?? ""));
}

export interface GuardedDeliverySummary {
  id: string;
  state: "sending" | "held" | "complete" | "failed" | "indeterminate";
  reason: string;
  /** A message held before any paste although its composer read as empty (such as a Codex message that wouldn't stay
   *  visible in its viewport, #2242): the input read's own status and reason, and the guard's explanation, so the
   *  summary doesn't read as an unknown composer or a draft. */
  inputRead?: { status: "empty"; reason: string; message: string };
}

/** Historical attempts contain outcomes, never executable options or callbacks. */
interface Receipt { inputRoute?: "typed"; ids: string[]; result?: SendResult; expectedIdentity?: import("./expected-conversation.js").ExpectedConversation;
  expectedActivity?: unknown;
  /** The delivery ID's first-bind message digest (outbox bindExpectedIdentity), kept through this path's receipts. */
  inputDigest?: string;
  watchdog?: { nextAction?: string } }
type Deliver = (session: string, text: string, opts: SendOpts) => Promise<SendResult>;
/** Applicability needs the intended queue row and recipient, not a saved delivery receipt. */
/** A handoff's notice to the holder (the queue's own prefix for it). */
const KEPT_NOTICE_PREFIX = `${WAKE_INTENT_PREFIX}claim-overridden-`;
export type QueueWakeFacts = Pick<OutboxEntry, "outboxId" | "auditPointer" | "destinationSession">;

export class DraftAwareDelivery {
  private readonly outbox: OutboxHandler;
  private readonly sends = new Set<Promise<SendResult>>();
  private wakeApplicable?: (entries: readonly QueueWakeFacts[]) => boolean;
  private wakeFenced?: (entry: QueueWakeFacts) => boolean;

  constructor(private readonly db: Database.Database, private readonly guard: SeatDeliveryGuard, private readonly deliver: Deliver) {
    this.outbox = new OutboxHandler(db);
    guard.attachLeftoverSettlement((ids, how, at) => this.settleWithheld(ids, how, at),
      (ids, attemptId, at, field) => this.pressedWithheld(ids, attemptId, at, field));
  }

  /** OpenRig's Enter on a paste the guard left unsubmitted has an outcome no read showed: it went in and no read showed
   *  whether the seat took it (`pressedAt`), or its key reported a failure, so it may or may not have gone in
   *  (`enterFailedAt`). Each of its deliveries' receipts that still names that paste unsettled keeps when, in that
   *  field of WithheldPaste, so the finding doesn't say OpenRig submitted nothing once a restart forgets the guard's
   *  record. It settles nothing, and nothing reads it as Enter authority. Reporting only; a receipt that can't be written
   *  stays as it was. */
  pressedWithheld(ids: readonly string[], attemptId: string, at: string, field: UnknownEnter): void {
    try {
      const update = this.db.prepare(`UPDATE outbox_entries SET guard_delivery=json_set(guard_delivery,?,?)
        WHERE outbox_id=? AND json_valid(guard_delivery) AND json_extract(guard_delivery,'$.withheldPaste.attemptId')=?
          AND json_extract(guard_delivery,'$.withheldResolved') IS NULL`);
      const path = field === "enterFailedAt" ? "$.withheldPaste.enterFailedAt" : "$.withheldPaste.pressedAt";
      this.db.transaction(() => { for (const id of ids) update.run(path, at, id, attemptId); })();
    } catch { /* reporting only */ }
  }

  /** A paste the guard left unsubmitted stopped standing: each of its deliveries' receipts says how and when, so the
   *  stuck sweep and the display surfaces stop naming it. Reporting only; a receipt that can't be written stays as it was. */
  settleWithheld(ids: readonly string[], how: LeftoverSettlement, at: string): void {
    try {
      // The first settlement stands; nothing rewrites it.
      const update = this.db.prepare(`UPDATE outbox_entries SET guard_delivery=json_set(guard_delivery,'$.withheldResolved',json(?))
        WHERE outbox_id=? AND json_valid(guard_delivery) AND json_extract(guard_delivery,'$.withheldPaste') IS NOT NULL
          AND json_extract(guard_delivery,'$.withheldResolved') IS NULL`);
      // OpenRig's own Enter on a wake whose row had moved on says so: the wake was superseded, and submitted all the same.
      const superseded = how === "submitted" && this.wakeSuperseded(ids);
      this.db.transaction(() => { for (const id of ids) update.run(JSON.stringify({ at, how, ...(superseded ? { superseded: true } : {}) }), id); })();
    } catch { /* reporting only */ }
    if (how !== "submitted" && how !== "clear") return;
    // A wake's row stops saying its input holds the message once the seat took it, or once the input read empty with no
    // Enter of OpenRig's: then it stays indeterminate and says the message was cleared or submitted there, which is
    // unknown. Only a row whose result still says its input holds this very message changes, so anything recorded since
    // stands, and only while the row still waits on the seat the wake went to. A row sent to another seat since (a reroute
    // that stages no wake leaves this result on it) keeps its result: its new seat was never told.
    try {
      const where = "qitem_id = ? AND destination_session = ? AND last_nudge_result LIKE 'indeterminate:%' AND instr(last_nudge_result, ?) > 0";
      const taken = this.db.prepare(`UPDATE queue_items SET last_nudge_attempt = ?, last_nudge_result = 'delivered-ack-pending' WHERE ${where}`);
      const cleared = this.db.prepare(`UPDATE queue_items SET last_nudge_result = replace(last_nudge_result, ?, ?) WHERE ${where}`);
      for (const id of ids) {
        const entry = this.outbox.getById(id);
        if (!entry?.auditPointer) continue;
        const notice = withheldInputNotice(id, "");
        if (how === "submitted") taken.run(at, entry.auditPointer, entry.destinationSession, notice);
        else cleared.run(notice, `input read empty at ${at}: OpenRig's unsubmitted message ${id} was cleared or submitted at the seat; which is unknown. It had been there since `,
          entry.auditPointer, entry.destinationSession, notice);
      }
    } catch { /* reporting only */ }
  }

  /** Whether these deliveries are queue wakes their rows no longer want (closed, claimed or moved on): their paste, still
   *  in the input, is submitted all the same (a wake points at its row, which carries the work), and the result says so. */
  wakeSuperseded(ids: readonly string[]): boolean {
    if (!this.wakeApplicable) return false;
    const entries = ids.map(id => this.outbox.getById(id)).filter((entry): entry is OutboxEntry => !!entry?.auditPointer);
    try { return entries.length > 0 && !this.wakeApplicable(entries); } catch { return false; }
  }

  configureWakes(applicable: (entries: readonly QueueWakeFacts[]) => boolean, fenced?: (entry: QueueWakeFacts) => boolean): void {
    this.wakeApplicable = applicable;
    this.wakeFenced = fenced;
  }

  /** A queue wake the guard held without writing it (refused at the write, or held first because the input was busy) is settled by what is true
   *  of its row at the moment the hold is recorded, in that same transaction (#4419): one that no longer applies (its row closed or moved on)
   *  ends as superseded, as the queue ends a pending one, and keeps no place in the seat's held-message quota; the others fold with their
   *  sender's earlier held messages as any held message does. Left held as they were, uncoalesced: a wake whose row a transfer fenced (the
   *  transfer settles it) and a handoff's notice a scrub blanked (the queue rebuilds it from its record, or retires it). */
  private settleHeldWakes(ids: readonly string[], entries: readonly QueueWakeFacts[]): void {
    const current: string[] = [];
    const apart: string[] = [];
    for (const id of ids) {
      const entry = entries.find((e) => e?.outboxId === id);
      if (!entry || !this.wakeApplicable || this.wakeApplicable([entry])) { current.push(id); continue; }
      // A notice a scrub blanked is the queue's to write again or retire; one with its text that no longer applies is ended like any other wake.
      if ((id.startsWith(KEPT_NOTICE_PREFIX) && this.outbox.getById(id)?.body === "") || this.wakeFenced?.(entry)) { apart.push(id); continue; }
      this.db.prepare(`UPDATE outbox_entries SET delivery_state='failed',
        tags=CASE WHEN EXISTS (SELECT 1 FROM json_each(COALESCE(tags,'[]')) WHERE value='queue:wake-superseded') THEN tags
          ELSE json_insert(COALESCE(tags,'[]'),'$[#]','queue:wake-superseded') END
        WHERE outbox_id=? AND delivery_state='retained'`).run(id);
    }
    for (const id of current) this.outbox.coalesceSettled(id, current, apart);
  }

  /** Read-only history for the held-messages surface. It is not consulted by send. */
  lookup(id: string): GuardedDeliverySummary | null {
    const row = this.db.prepare("SELECT guard_delivery FROM outbox_entries WHERE outbox_id=?").get(id) as { guard_delivery: string | null } | undefined;
    if (!row?.guard_delivery) return null;
    const receipt = JSON.parse(row.guard_delivery) as Receipt;
    const entry = this.outbox.getById(id)!;
    // Route/identity retention alone is not an attempt. A held attempt has a result;
    // unfinished attempts keep their sending/indeterminate phase, including native custody.
    if (!receipt.result && !receipt.watchdog?.nextAction && ["pending", "retained", "retired"].includes(entry.deliveryState)) return null;
    const state = entry.deliveryState === "retained" || entry.deliveryState === "retired" ? "held"
      : entry.deliveryState === "delivered" ? "complete" : entry.deliveryState === "sending" ? "sending" : entry.deliveryState === "failed" ? "failed" : "indeterminate";
    const reason = entry.deliveryState === "retired" ? "message_retired" : receipt.result?.reason ?? receipt.watchdog?.nextAction
      ?? (state === "sending" ? "delivery_in_progress" : state === "complete" ? "delivered" : "interrupted_write");
    // The receipt already holds the distinction; carry it for a retained message whose composer read as empty.
    const read = receipt.result?.inputReadFailure;
    const inputRead = entry.deliveryState === "retained" && read?.status === "empty" && typeof receipt.result?.error === "string"
      ? { status: "empty" as const, reason: read.reason, message: receipt.result.error } : undefined;
    return { id: receipt.ids[0]!, state, reason, ...(inputRead ? { inputRead } : {}) };
  }

  /** What this path keeps from a delivery's last receipt when it replaces it. A delivery ID's first-bind message digest
   *  names its input across a relay's re-stamped envelope, so a held send that's retried later is still the same input.
   *  The facts of its own paste the guard left in the input with the Enter withheld (`withheldPaste`, with any later Enter
   *  of OpenRig's on it whose result wasn't seen or whose key reported a failure, and how that ended, `withheldResolved`)
   *  outlast a later attempt held before any paste, a restart's recovery among them; `result` is the new attempt's, and
   *  one of its own replaces them, while one that reached the input ends them (the input was clear). */
  private kept(id: string, result?: SendResult): { inputDigest?: string; withheldPaste?: WithheldPaste; withheldResolved?: unknown } {
    const row = this.db.prepare("SELECT guard_delivery FROM outbox_entries WHERE outbox_id=?").get(id) as { guard_delivery: string | null } | undefined;
    let previous: { inputDigest?: unknown; withheldPaste?: WithheldPaste; withheldResolved?: unknown } = {};
    try { if (row?.guard_delivery) previous = JSON.parse(row.guard_delivery) ?? {}; } catch { previous = {}; }
    const digest = typeof previous.inputDigest === "string" ? { inputDigest: previous.inputDigest } : {};
    if (result?.withheldPaste) return { ...digest, withheldPaste: result.withheldPaste };
    if (!previous.withheldPaste) return digest;
    const reached = result?.sent === true || result?.inputPhase === "written" || result?.inputPhase === "attempted";
    const resolved = previous.withheldResolved ?? (reached ? { at: new Date().toISOString(), how: "clear" } : undefined);
    return { ...digest, withheldPaste: previous.withheldPaste, ...(resolved ? { withheldResolved: resolved } : {}) };
  }

  /** The existing per-seat lease serializes requests. Each current request gets an attempt, not an old result. `held`: the
   *  transport already kept this request out of a person's draft under this same lease, with nothing typed (its pre-input
   *  refusal): the attempt records that result instead of delivering, so the message is held as any held for a draft. */
  async send(session: string, text: string, opts: SendOpts, ids: string[], checkInput = true, held?: SendResult): Promise<SendResult> {
    if (!ids.length || new Set(ids).size !== ids.length) throw new DeliveryGuardError("invalid_delivery_ids", "Distinct delivery IDs are required.");
    const pending = this.attempt(session, text, opts, { ids, inputRoute: "typed", ...(opts.expectedIdentity ? { expectedIdentity: opts.expectedIdentity } : {}),
      ...(opts.expectedActivity !== undefined ? { expectedActivity: opts.expectedActivity } : {}) }, checkInput, held);
    this.sends.add(pending);
    try { return await pending; }
    finally { this.sends.delete(pending); }
  }

  private async attempt(session: string, text: string, opts: SendOpts, receipt: Receipt, checkInput: boolean, held?: SendResult): Promise<SendResult> {
    let result: SendResult;
    let inputWritten = false;
    const target = this.guard.target(session);
    const entries: QueueWakeFacts[] = !opts.queueWake ? [] : opts.committedOutboxIds
      ? receipt.ids.map(id => this.outbox.getById(id)!)
      : [{ outboxId: receipt.ids[0]!, auditPointer: opts.auditPointer ?? null, destinationSession: session }];
    let recorded = false;
    // The outer activity check can already own a held row. Fresh activity receipts remain the outer layer's to settle.
    const claimed = opts.deliverNowOrNotAtAll ? receipt.ids.filter(id => opts.activityDeliveryClaims?.get(id) === "retained") : [];
    let quotaFull = false;
    if (!opts.deliverNowOrNotAtAll) try {
      this.db.transaction(() => {
        for (const id of receipt.ids) {
          const entry = opts.committedOutboxIds ? this.outbox.getById(id) : null;
          this.outbox.retain(entry ? { ...entry, tags: entry.tags ?? undefined, auditPointer: entry.auditPointer ?? undefined }
            : { outboxId: id, senderSession: opts.actorSession ?? "unknown", destinationSession: session, body: text,
              auditPointer: opts.auditPointer, identityProvenance: opts.identityProvenance, identityPrincipal: opts.identityPrincipal, ...(opts.urgent ? { urgency: "urgent" } : {}) },
            target, !!opts.committedOutboxIds, { coalesce: false, sameSend: receipt.ids });
          this.db.prepare("UPDATE outbox_entries SET delivery_state='sending',guard_delivery=? WHERE outbox_id=?")
            .run(JSON.stringify({ ...receipt, ...this.kept(id) }), id);
        }
      })();
      recorded = true;
    } catch (error) {
      if (opts.expectedIdentity) throw error; // A conditional send cannot lose its durable constraint and still type.
      /* Legacy bookkeeping cannot veto input; report its absence with the actual result. */
      quotaFull = error instanceof OutboxHandlerError && error.code === "retained_quota_full";
    }
    try {
      // Same-sender order: while this sender's earlier plain message is still held for the draft, a later one goes behind
      // it instead of being typed first (a stale request would then follow its correction). It's held, with its own
      // outcome, and typed after the earlier one; nothing is refused. Only a saved message with room in the quota waits,
      // and only while draft-aware delivery is on, the one mode in which the earlier message is typed once the input clears.
      if (checkInput && (recorded || opts.deliverNowOrNotAtAll) && this.holdsBehindEarlier(target, text, opts, receipt.ids)) {
        throw new DeliveryGuardError(DRAFT_HELD_BEHIND_EARLIER, opts.deliverNowOrNotAtAll
          ? "An earlier message from this sender is held for this seat's draft. This send would have to wait; nothing was pasted or retained."
          : "An earlier message from this sender is held for this seat's draft. This one is held behind it and typed after it, in order; nothing was pasted.");
      }
      // An opted-in retry of a message already held for the draft claims that record before input: a retained row
      // reopened to pending and claimed for delivery, so the attempt's actual result settles it instead of leaving
      // it replayable for the idle pass. A failed claim rolls its reopen back and refuses input. Another attempt's
      // sending row is never typed or settled here; this attempt's outer activity claim is already owned. A pending
      // record joined before identity resolution may proceed only while it is still pending or can be claimed from held.
      if (opts.deliverNowOrNotAtAll) {
        for (const id of receipt.ids) {
          if (opts.activityDeliveryClaims?.has(id)) continue;
          try {
            const claimedRow = this.db.transaction(() => {
              const state = this.outbox.getById(id)?.deliveryState;
              if (state === "sending") throw new Error("another attempt holds this record");
              if (state !== "retained") {
                const joinedState = opts.deliveryStateAtAdmission?.get(id);
                if (joinedState && (joinedState !== "pending" || state !== "pending")) throw new Error("overlapping record moved on");
                return false;
              }
              if (!this.outbox.reopenHeld(id) || !this.outbox.claimForDelivery(id)) throw new Error("held record moved on");
              this.db.prepare("UPDATE outbox_entries SET guard_delivery=? WHERE outbox_id=?").run(JSON.stringify({ ...receipt, ...this.kept(id) }), id);
              return true;
            })();
            if (claimedRow) claimed.push(id);
          } catch {
            throw new DeliveryGuardError("delivery_in_progress", "The held message could not be claimed for this retry. No input was written.");
          }
        }
      }
      for (const id of claimed) {
        const binding = this.outbox.getById(id)?.guardBinding;
        if (binding && JSON.stringify(binding) !== JSON.stringify(target))
          throw new DeliveryGuardError("guard_target_changed", "The held message belongs to a different seat binding. No input was written.");
      }
      // A paste the guard left unsubmitted (#2429) is recognized here, to be submitted ahead of this delivery, unless the
      // delivery needs an idle seat: submitting it starts a turn, so that delivery is held as before.
      if (checkInput) await this.guard.beforeInput(session, false, undefined,
        opts.waitForIdleMs === undefined && !opts.preserveInput && opts.expectedActivity === undefined && !opts.deliverNowOrNotAtAll ? "recognize" : undefined);
      result = held ?? await this.deliver(session, text, { ...opts,
        onInputEffect: (phase, written) => { inputWritten = true; opts.onInputEffect?.(phase, written); },
        beforeWrite: () => {
          if (opts.queueWake && !this.wakeApplicable?.(entries)) throw new DeliveryGuardError("draft_wake_superseded", "The queue wake is no longer applicable; no further input was written.");
          opts.beforeWrite?.();
        },
      });
    } catch (error) {
      const guardError = error instanceof DeliveryGuardError;
      const effect = (error ?? {}) as { inputWritten?: boolean; inputAttempted?: boolean; enterAttempted?: boolean };
      inputWritten ||= effect.inputWritten === true;
      const inputPhase = inputWritten ? "written" : effect.inputAttempted ? "attempted" : guardError ? "not_reached" : undefined;
      const detail = inputWritten
        ? `Text was written to '${session}' but ${effect.enterAttempted ? "the Enter outcome is unconfirmed" : "Enter was not sent"}: ${error instanceof Error ? error.message : String(error)}`
        : guardError ? error.message : "The delivery attempt ended without a reliable write result. Repeating the request may duplicate input.";
      result = { ok: false, sessionName: session, outcome: "failed", inputPhase,
        ...(inputWritten || inputPhase === "not_reached" ? { sent: inputWritten } : {}),
        reason: guardError ? error.code : "delivery_indeterminate", error: detail,
        ...(guardError && error.inputReadFailure ? { inputReadFailure: error.inputReadFailure } : {}) };
    }
    if (inputWritten) result = { ...result, sent: true };
    // A queue wake whose row moved on between its own paste and its Enter (the check before the key): the paste stays in
    // the input, so it's kept as one whose Enter the guard withheld. A later delivery or the bounded follow-up submits it
    // while the input shows exactly it, and says it was superseded, as for any wake whose row moved on while it sat there.
    if (!result.ok && inputWritten && result.reason === "draft_wake_superseded" && !result.withheldPaste)
      await this.guard.keepOwnPaste(session, "draft_wake_superseded").catch(() => undefined);
    // The guard withheld this paste's Enter: the receipt keeps its facts, the guard's record names these deliveries, and
    // the result says what the input now holds.
    const withheldPaste = result.ok ? undefined : result.withheldPaste ?? this.guard.withheldPaste(session);
    if (withheldPaste && inputWritten) {
      this.guard.attributeWithheld(session, receipt.ids);
      const notice = withheldInputNotice(receipt.ids[0]!, withheldPaste.pastedAt ?? withheldPaste.recordedAt);
      result = { ...result, withheldPaste, error: [result.error, `The ${notice}.`].filter(Boolean).join(" ") };
    }
    const preInputRefusal = PRE_INPUT_REFUSALS.has(result.reason ?? "");
    const noWrite = !result.ok && !inputWritten && preInputRefusal;
    // This request never enters held custody, even when a last-moment check refuses it. Keep the actual input phase:
    // a paste may already have happened, in which case this is an incomplete attempt rather than a cancellation.
    if (opts.deliverNowOrNotAtAll) {
      // A claimed held record settles by its actual result through the same transitions as a recorded one:
      // delivered once typed, indeterminate while the paste outcome is unknown, retained again when nothing was
      // written — so a successful or uncertain retry is never offered again by the idle pass.
      if (claimed.length) {
        const state = confirmedUnwrittenRetry(result, inputWritten) ? "retained"
          : result.inputPhase === "attempted" || result.inputPhase === "written" ? "indeterminate"
          : result.sent === false ? "failed" : result.ok && (result.verified || !opts.verify) ? "delivered" : "indeterminate";
        try {
          this.db.transaction(() => {
            for (const id of claimed) {
              this.outbox.finalizeDelivery(id, state);
              this.db.prepare("UPDATE outbox_entries SET guard_delivery=? WHERE outbox_id=?").run(JSON.stringify({ ...receipt, result, ...this.kept(id, result) }), id);
            }
          })();
        } catch { /* Left 'sending'; recover() settles it as uncertain, never as replayable. */ }
      }
      return result;
    }
    // A queue wake held without a write is settled by its own row's state, whichever way it was held: refused at the write
    // (draft_wake_superseded), or held first because the input was busy, which comes back before the write's own check (#4419).
    const heldWakes = noWrite && !!opts.queueWake;
    // A plain message from an agent or a person, held only for a draft in the input, is typed once the input is clear. A
    // queue wake has its own retry, and OpenRig's own senders (the daemon, a watchdog, a notice) their own schedules, so
    // neither is. It keeps its own outcome while the seat's held quota has room; at a full quota it takes its sender's
    // place as any held message does (#2430). Past DRAFT_HELD_PER_SENDER from one sender, that sender's oldest is
    // coalesced into its newest (supersedeDraftHeld), so one sender can't fill the quota.
    // A refusal about the message itself (tabs or control characters, a long Codex paste, a viewport too small for it)
    // asks the sender to send it differently: typing it later would only meet the same refusal, so it's held as before.
    // A refusal of this message's own paste: it can't be typed as it is, so a held one stops being owed to the draft.
    const ownPasteRefused = noWrite && !!result.inputReadFailure?.reason.startsWith("paste_");
    const draftHeld = noWrite && opts.expectedActivity === undefined && plainMessage(opts) && DRAFT_HELD_REASONS.has(result.reason ?? "")
      && !result.inputReadFailure?.reason.startsWith("paste_")
      && !!target.nodeId && this.outbox.fitsWithoutCoalescing(target.nodeId, text);
    // Held for a person's draft at a seat without the draft-aware checks: the transport kept it out of that draft, or this
    // sender's earlier message is held for it. Marked (PERSON_DRAFT_HELD_TAG) so the held-message passes try it at that
    // seat, through ordinary delivery, once the draft has ended.
    const personHold = noWrite && (!!result.personDraft || !!result.personDraftHold
      || (result.reason === DRAFT_HELD_BEHIND_EARLIER && !!target.nodeId && !draftAwareOn(this.guard, target.nodeId, opts)));
    if (noWrite) result = { ...result, ok: true, sent: false, verified: false, outcome: "retained",
      warning: ownPasteRefused
        ? "Held, not delivered: this message can't be typed as it is (the error says why). Send it again changed; this one won't be typed later."
        : draftHeld && personHold && result.reason === DRAFT_HELD_BEHIND_EARLIER
        ? "Held, not delivered yet: an earlier message of yours is held for a person's draft at this seat. This one is typed right after it once that draft has ended and the input is clear; nothing else is replayed."
        : draftHeld && personHold && result.personDraftHold
        ? "Held, not delivered yet: this seat's input box hasn't read empty since a person's draft there held this message, so nothing was typed into it. It's typed once the input is clear, after any earlier held message; nothing else is replayed."
        : draftHeld && personHold
        ? "Held, not delivered yet: a person is writing a draft in this seat's input, so nothing was typed into it. This message is typed once the input is clear, after any earlier held message; nothing else is replayed."
        : draftHeld && result.reason === DRAFT_HELD_BEHIND_EARLIER
        ? "Held, not delivered yet: an earlier message of yours is held for this seat's draft. This one is typed right after it once the input is clear, while draft-aware delivery stays on; nothing else is replayed."
        : draftHeld
        ? "Held, not delivered yet: the input shows a draft. It's typed once the input is clear while draft-aware delivery stays on, after any earlier held message; nothing else is replayed."
        : "Held, not delivered. Retry the current request when the input is free; no saved callback or message is replayed automatically." };
    else if (!inputWritten && result.sent === false && result.inputPhase !== "not_reached") {
      // A wait-path failure can follow a dispatched native write. Only a positive pre-input result proves no write.
      const { sent: _sent, ...uncertain } = result; result = uncertain;
    }
    // Whatever became of this delivery's own text, its record says it submitted OpenRig's earlier paste. A wake whose row
    // moved on while its paste sat there is submitted too, and said to be superseded.
    if (this.guard.submittedOwnLeftover(session)) {
      const earlier = this.guard.submittedLeftoverIds(session);
      const superseded = earlier.length > 0 && this.wakeSuperseded(earlier);
      result = { ...result, ownPasteSubmitted: true,
        warning: [result.warning, "OpenRig first submitted its own earlier paste, left unsubmitted in this seat's input.",
          superseded ? `That paste was queue wake ${earlier[0]}, whose row had moved on: it was superseded.` : undefined].filter(Boolean).join(" ") };
    } else if (this.guard.pressedOwnLeftover(session)) {
      // Still OpenRig's to press only while its next read showed exactly that paste (#14's rule).
      const again = this.guard.withheldRecord(target.nodeId)?.disowned === false;
      result = { ...result, warning: [result.warning, "OpenRig pressed Enter on its own earlier paste, left unsubmitted in this seat's input, but the input didn't then read empty, so whether the seat took it is unconfirmed.",
        again ? "While the input still shows exactly that paste, it stays OpenRig's for a later try."
          : "OpenRig won't press Enter on it again, and the seat is shown as holding it until its input reads empty."].filter(Boolean).join(" ") };
    }
    // A claimed checked send's ID does deduplicate (one effect), as an activity-bound one does.
    if (opts.deliveryId && !opts.committedOutboxIds && opts.expectedActivity === undefined && !opts.deliveryClaimed) result = { ...result,
      warning: [result.warning, "Delivery IDs do not deduplicate requests; this is a new input attempt."].filter(Boolean).join(" ") };
    const state = noWrite ? "retained" : result.sent === false ? "failed" : result.ok && (result.verified || !opts.verify) ? "delivered" : "indeterminate";
    const superseded: string[] = [];
    if (recorded) {
      try {
        this.db.transaction(() => {
          superseded.length = 0;
          for (const id of receipt.ids) {
            this.outbox.finalizeDelivery(id, state);
            if (ownPasteRefused) this.outbox.withdrawDraftHeld(id, { pasteRefused: true });
            const tag = (value: string) => this.db.prepare(`UPDATE outbox_entries SET tags=json_insert(COALESCE(tags,'[]'),'$[#]',?)
                WHERE outbox_id=? AND NOT EXISTS (SELECT 1 FROM json_each(COALESCE(outbox_entries.tags,'[]')) WHERE value=?)`).run(value, id, value);
            if (personHold && (draftHeld || heldWakes)) tag(PERSON_DRAFT_HELD_TAG);
            if (draftHeld) {
              tag(DRAFT_HELD_ELIGIBLE_TAG);
              superseded.push(...this.outbox.supersedeDraftHeld(id));
            }
            this.db.prepare("UPDATE outbox_entries SET guard_delivery=? WHERE outbox_id=?").run(JSON.stringify({ ...receipt, result, ...this.kept(id, result) }), id);
          }
          // Settled as held: only now does it take its sender's place (#2430); a delivered attempt never absorbs held ones. A queue wake
          // that no longer applies is not held at all, and the others fold among themselves (#4419).
          if (state === "retained") {
            if (heldWakes) this.settleHeldWakes(receipt.ids, entries);
            else for (const id of receipt.ids) this.outbox.coalesceSettled(id, receipt.ids);
          }
        })();
      } catch { recorded = false; }
    }
    if (!recorded) {
      const quota = `This seat's held-message quota is full (${HELD_QUOTA_COUNT} messages or ${HELD_QUOTA_BYTES / (1024 * 1024)} MB)`;
      // "Retry" only when the guard held it and nothing was typed; otherwise repeating it may duplicate input.
      const warning = quotaFull
        ? noWrite
          ? `${quota}, so this message wasn't saved or delivered. Read or retire what's held (rig seat held-messages ${session}), then retry.`
          : `${quota}, so no receipt was saved for this message, which ${result.sent === true ? "was" : "may have been"} typed. Repeating it may duplicate input.`
        : "Delivery bookkeeping is unavailable; this result describes the input attempt, not a saved receipt. Repeating the request may duplicate input.";
      // The input was protected, but failed bookkeeping cannot claim durable custody of its message. Nothing then holds
      // it for the draft, so its promise to type it later isn't repeated.
      if (noWrite) result = { ...result, ok: false, outcome: "failed" };
      return { ...result, warning: [draftHeld ? undefined : result.warning, warning].filter(Boolean).join(" ") };
    }
    // Past the per-sender bound, the sender learns which of its held messages this one superseded.
    if (superseded.length) result = { ...result, warning: [result.warning, `This supersedes your earlier held message${superseded.length === 1 ? "" : "s"} ${superseded.join(", ")} here (past ${DRAFT_HELD_PER_SENDER} from one sender); ${superseded.length === 1 ? "it stays" : "they stay"} readable by ID and won't be typed.`].filter(Boolean).join(" ") };
    return { ...result, outboxIds: receipt.ids };
  }

  /** Same-sender order, one rule for the typed path and for the transport before a hook bridge can take a send: while
   *  this sender's earlier plain message is still owed to the draft (held, or claimed by its retry) at this exact
   *  occupant, this one waits behind it. Only a plain message while draft-aware delivery is on, with room in the seat's
   *  held quota unless deliverNowOrNotAtAll refuses without retaining it. A read that fails lets the message go as before. */
  holdsBehindEarlier(target: GuardTarget, text: string, opts: SendOpts, ids: readonly string[]): boolean {
    if (!plainMessage(opts) || !target.nodeId) return false;
    try {
      // Without the draft-aware checks at the seat, only a message held for a person's draft is owed to a clearing draft
      // there (PERSON_DRAFT_HELD_TAG): one held while the seat was draft-aware isn't typed at it, so nothing waits behind it.
      const aware = draftAwareOn(this.guard, target.nodeId, opts);
      return (opts.deliverNowOrNotAtAll || this.outbox.fitsWithoutCoalescing(target.nodeId, text))
        && this.outbox.hasEarlierDraftHeld(opts.actorSession, target, ids, aware ? undefined : PERSON_DRAFT_HELD_TAG);
    } catch { return false; }
  }

  /** At daemon start, before anything in this process can take a claim (startup runs it before the hook bridge's sweep
   *  starts): preserve uncertainty in old history without scheduling a replay. A message the hook bridge queued that no
   *  waiter took was never handed to anyone, so it stays queued for the bridge to deliver, once, by its own rules. */
  recover(): void {
    this.db.prepare(`UPDATE outbox_entries SET delivery_state='indeterminate' WHERE guard_delivery IS NOT NULL AND delivery_state='sending'
      AND NOT (CASE WHEN json_valid(guard_delivery) THEN json_extract(guard_delivery,'$.channel') IS ?
        AND json_extract(guard_delivery,'$.state') IS 'queued' ELSE 0 END)`).run(HOOK_BRIDGE_CHANNEL);
    // `IS`, not `=`: a receipt with no channel or state reads NULL there, and `NOT NULL` would skip the row.
    // A draft-held message claimed with no receipt yet, such as one the hook bridge handed back for typing
    // (HookBridge.releaseForTyping) before the typed send wrote its own: whether it was typed is unknown, and it would
    // otherwise hold its sender's later messages behind it for good.
    // A message kept for a sleeping seat's wake, claimed by the held-message pass, is the same: unknown, never replayed.
    this.db.prepare(`UPDATE outbox_entries SET delivery_state='indeterminate' WHERE guard_delivery IS NULL AND delivery_state='sending'
      AND EXISTS (SELECT 1 FROM json_each(COALESCE(outbox_entries.tags,'[]')) WHERE value IN (?, ?))`).run(DRAFT_HELD_ELIGIBLE_TAG, STANDBY_WAKE_HELD_TAG);
  }

  async stop(): Promise<void> { await Promise.allSettled([...this.sends]); }
}
