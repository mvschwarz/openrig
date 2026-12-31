import { OutboxHandlerError, type OutboxHandler } from "./outbox-handler.js";
import { queueOnlyRowId, withWatchdogReceipts } from "./watchdog-delivery-receipts.js";
import { DeliveryGuardError } from "./seat-delivery-guard.js";
import { PARKED_OWNER_COMPACTION_PENDING, PARKED_OWNER_POLICY_NAME } from "./policies/parked-owner-consumer.js";
import { writtenFact, type SessionTransport } from "./session-transport.js";
import { readSendOutcome } from "./connection-contract.js";
import { cutReminderForNote, parkedRowNote, sliceWholeChars } from "./park-wake-text.js";
import type { QueuePriority, QueueRepository } from "./queue-repository.js";
import { NOTED_ON_PARKED_ROW, NOTED_ON_QUEUED_ROW, QUEUED_AS_ROW } from "./watchdog-history-log.js";
import type { WatchdogUsageLimitState } from "./watchdog-usage-limit.js";
import {
  formatWatchdogDeliveryMessage,
  type DeliveryFn,
  type DeliveryOutcome,
  type DeliveryRequest,
  type WatchdogDeliverySource,
} from "./watchdog-policy-engine.js";

/** A reminder's cold row at a queue-only seat: no nudge, created by OpenRig, its id fixed by the occurrence. */
export interface QueueOnlyReminderRow {
  qitemId: string;
  destinationSession: string;
  body: string;
  summary: string;
  tags: string[];
  /** The row's priority, so a reminder's urgency stays visible in the queue. No watchdog reminder is urgent today, and
   *  without one the row is routine. */
  priority?: QueuePriority;
  /** Commit the scheduled occurrence receipt in the row's transaction. */
  recordDelivery?: () => void;
}

/** A watchdog target on another installation: `member@rig@host` whose host isn't this one. Its host and its seat there,
 *  or null for a local target. */
export function remoteSeatOfTarget(target: string, isLocalHost: (hostId: string) => boolean): { hostId: string; session: string } | null {
  const parts = target.split("@");
  if (parts.length < 3 || parts.some((part) => !part)) return null;
  const hostId = parts[parts.length - 1]!;
  return isLocalHost(hostId) ? null : { hostId, session: parts.slice(0, -1).join("@") };
}

/** A reminder's row for a seat on another host, sent as `rig queue create --host` sends one: an ordinary row with its wake,
 *  its id fixed by the occurrence, so every try of that occurrence is the same row there. */
export interface RemoteReminderRow {
  hostId: string;
  qitemId: string;
  destinationSession: string;
  body: string;
  summary: string;
  tags: string[];
  nudge: true;
}

/** Production queue writers shared with the recovery fixtures. */
export function watchdogQueueWriters(queue: QueueRepository) {
  return {
    createQueueRow: ({ recordDelivery, ...row }: QueueOnlyReminderRow) =>
      queue.create({ ...row, sourceSession: "watchdog@system", nudge: false, wakeTrigger: "openrig" }, recordDelivery)
      .then(({ qitemId, state }) => ({ qitemId, state })),
    noteParkedRows: ({ owner, notes, recordDelivery }: { owner: string; notes: Array<{ qitemId: string; jobId: string; note: string }>; recordDelivery?: () => void }) =>
      queue.noteParkedRows(owner, notes, recordDelivery),
    noteQueuedRow: ({ jobId, destinationSession, note, recordDelivery }: { jobId: string; destinationSession: string; note: string; recordDelivery?: (qitemId: string) => void }) =>
      queue.noteOpenWatchdogRow(jobId, destinationSession, note, recordDelivery),
  };
}

/** The most ids one occurrence tries past a closed row of its own before giving up with no input. */
const QUEUE_ONLY_ROW_ID_TRIES = 100;
const OPEN_ROW_STATES = new Set(["pending", "in-progress", "blocked"]);
// These guard refusals cannot name this attempt's managed recipient. Other pre-input failures
// (transport unavailable, a draft, a paused guard) still name their recipient and retain their own outcome.
const UNRESOLVED_GUARD_TARGET = new Set(["guard_target_changed", "guard_target_unknown"]);

/** The input adapter; scheduled occurrence custody is reconciled outside the actual transport call. */
export function makeWatchdogDeliver(deps: {
  sessionTransport: Pick<SessionTransport, "send">;
  outbox?: OutboxHandler;
  now?: () => Date;
  retryIntervalSeconds?: number;
  retryCap?: number;
  readUsageLimitState?: (sessionName: string) => WatchdogUsageLimitState | null;
  hasPendingPostCompactStage?: (sessionName: string) => boolean;
  isTerminalSeat?: (sessionName: string) => boolean;
  createContinuityAction?: (action: NonNullable<DeliveryRequest["continuityAction"]>) => Promise<void>;
  /** The seat's typing guard is at queue-only (#3076): a person types in its terminal, so OpenRig's reminders are never
   *  typed there. */
  isQueueOnlySeat?: (sessionName: string) => boolean;
  /** Creates a reminder's cold row in the seat's queue, with no nudge, and returns the stored row: an existing id is
   *  that row, as it is now. */
  createQueueRow?: (row: QueueOnlyReminderRow) => Promise<{ qitemId: string; state: string }>;
  /** The live parked rows of the target whose current park this job wakes: at a queue-only seat the reminder is noted
   *  on them, not made into another row. */
  resolveParkedRows?: (input: { jobId: string; targetSession: string }) => string[];
  /** A target on another installation (`member@rig@host`, a host that isn't this one): its host and its seat there. A
   *  reminder for it becomes a queue row on that host, which wakes the seat with its own receiver. */
  remoteSeatOf?: (targetSession: string) => { hostId: string; session: string } | null;
  /** Creates the reminder's row through this daemon's own queue create, with the host named, as `rig queue create --host`
   *  does: pushed to that host, or staged here for a host that pulls. The create's HTTP status and JSON body. */
  queueReminderOnHost?: (row: RemoteReminderRow) => Promise<{ status: number; body: unknown }>;
  /** Whether a periodic-reminder job is a queue park's timer (a park armed it), not an ordinary periodic reminder. Absent,
   *  every periodic reminder is treated as a park timer, as before. */
  isParkWakeJob?: (jobId: string) => boolean;
  wakeStandby?: (destination: string, owed: () => boolean) => Promise<boolean> | undefined;
  /** The queue wake's receiver check (QueueRepository.wakeReceiverFor): why nothing can hear the seat now, having asked its
   *  cold start as a queue wake does; null when something may. */
  wakeReceiverFor?: (destination: string) => "unroutable" | "terminal-seat" | "stopped" | null;
  notificationCurrent?: (jobId: string) => boolean;
  resolveSharedParkReminder?: (jobId: string) => string | null;
  /** Writes each note on its parked row, in one transaction, while the row is still `owner`'s and its current park is
   *  still the job's; returns the rows noted. */
  noteParkedRows?: (input: { owner: string; notes: Array<{ qitemId: string; jobId: string; note: string }>; recordDelivery?: () => void }) => string[];
  /** Notes a later occurrence on the job's earlier cold row at the seat while that row is open (claimed or not), and
   *  returns its id; null when there is none. */
  noteQueuedRow?: (input: { jobId: string; destinationSession: string; note: string; recordDelivery?: (qitemId: string) => void }) => string | null;
}): DeliveryFn {
  /** At a queue-only seat the reminder is never typed. About a parked row of the seat, it's noted on that row, here,
   *  before the delivery says so; a later occurrence of a job whose cold row is still open is noted on that row;
   *  anything else becomes one cold row. A row or note that can't be written leaves the occurrence owed, with no input. */
  const queueOnly = async (targetSession: string, message: string, continuity: boolean, source: WatchdogDeliverySource, recordDelivery?: DeliveryRequest["recordQueueDelivery"]): Promise<DeliveryOutcome> => {
    // The parked-owner reminder is about rows already in the seat's queue, which are the reminder: its policy skips a
    // queue-only seat. A seat that turned queue-only after the policy decided holds it, never as a row or a note.
    if (source.policy === PARKED_OWNER_POLICY_NAME) return { status: "retained", sent: false, inputPhase: "not_reached", outboxIds: [] };
    const failed = (error: string): DeliveryOutcome => ({ status: "failed", sent: false, inputPhase: "not_reached", error });
    try {
      // A digest's members are default wakes, one per row; a lone reminder carries its own text onto its rows.
      const parked = source.parkedRows?.map(row => ({ ...row, note: parkedRowNote(row.jobId) }))
        ?? (source.members || continuity ? []
          : (deps.resolveParkedRows?.({ jobId: source.jobId, targetSession }) ?? [])
            .map(qitemId => ({ qitemId, jobId: source.jobId, note: parkedRowNote(source.jobId, message) })));
      if (parked.length) {
        const noted = deps.noteParkedRows?.({ owner: targetSession, notes: parked, recordDelivery: () => recordDelivery?.({ code: NOTED_ON_PARKED_ROW, targetSession }) }) ?? [];
        if (!noted.length) return failed("The parked row the reminder is about could not be noted (it left its park); nothing was typed.");
        return { status: "ok", code: NOTED_ON_PARKED_ROW, sentMessage: message };
      }
      if (!source.members) {
        const noted = deps.noteQueuedRow?.({ jobId: source.jobId, destinationSession: targetSession,
          recordDelivery: qitemId => recordDelivery?.({ code: NOTED_ON_QUEUED_ROW, targetSession, queuedQitemId: qitemId }),
          note: `watchdog reminder again: watchdog ${source.jobId}; delivery=${NOTED_ON_QUEUED_ROW}; nothing typed\nreminder: ${cutReminderForNote(message.trim(), source.jobId)}` }) ?? null;
        if (noted) return { status: "ok", code: NOTED_ON_QUEUED_ROW, queuedQitemId: noted, sentMessage: message };
      }
      if (!source.occurrenceId) return failed("The reminder has no occurrence to name its queue row; nothing was created or typed.");
      const firstLine = message.split("\n").find(line => line.trim())?.trim() ?? source.policy;
      const row = { destinationSession: targetSession, body: formatWatchdogDeliveryMessage(source, message),
        summary: `Watchdog (${source.policy}): ${sliceWholeChars(firstLine, 160)}`,
        tags: ["watchdog", "queue-only", `watchdog-job:${source.jobId}`, `policy:${source.policy}`] };
      // The occurrence's row, or, once that row is closed (the same occurrence due again), the first free derived id:
      // a closed row is never the reminder.
      const base = queueOnlyRowId(source.occurrenceId);
      for (let n = 1; n <= QUEUE_ONLY_ROW_ID_TRIES; n++) {
        const qitemId = n === 1 ? base : base + "-" + n;
        const stored = await deps.createQueueRow!({ ...row, qitemId,
          recordDelivery: () => recordDelivery?.({ code: QUEUED_AS_ROW, targetSession, queuedQitemId: qitemId }) });
        if (OPEN_ROW_STATES.has(stored.state)) return { status: "ok", code: QUEUED_AS_ROW, queuedQitemId: stored.qitemId, sentMessage: message };
      }
      return failed(`Every queue row id for this occurrence up to ${base}-${QUEUE_ONLY_ROW_ID_TRIES} is a closed row; nothing was created or typed.`);
    } catch (err) {
      return failed(err instanceof Error ? err.message : String(err));
    }
  };

  /** The reminder as one row on the seat's host, by the occurrence's id. Any row that id holds there, open or already done,
   *  is this occurrence's (its create may have succeeded while the answer was lost), so it's never made a second time. For a
   *  host that pulls, the row staged here is it: a try is a delivery once that host's acknowledgement of collecting it is
   *  recorded here; before that, the try isn't, within the occurrence's ordinary retries. */
  const remoteRow = async (remote: { hostId: string; session: string }, message: string, source: WatchdogDeliverySource,
    recordDelivery?: DeliveryRequest["recordQueueDelivery"]): Promise<DeliveryOutcome> => {
    const failed = (error: string): DeliveryOutcome => ({ status: "failed", sent: false, inputPhase: "not_reached", error });
    if (!source.occurrenceId) return failed("The reminder has no occurrence to name its queue row; nothing was created or typed.");
    const firstLine = message.split("\n").find(line => line.trim())?.trim() ?? source.policy;
    const qitemId = queueOnlyRowId(source.occurrenceId);
    try {
      const res = await deps.queueReminderOnHost!({ hostId: remote.hostId, qitemId, destinationSession: remote.session,
        body: formatWatchdogDeliveryMessage(source, message), summary: `Watchdog (${source.policy}): ${sliceWholeChars(firstLine, 160)}`,
        tags: ["watchdog", `watchdog-job:${source.jobId}`, `policy:${source.policy}`], nudge: true });
      const body = (res.body && typeof res.body === "object" ? res.body : {}) as Record<string, unknown>;
      // Staged here for a host that pulls, with no acknowledgement of its collection recorded here. That host may not have
      // collected it, or may have (its row and wake made) with the acknowledgement lost. Either way it isn't a confirmed
      // delivery: this try settles as not delivered, with nothing typed here, and the occurrence's ordinary retries offer the
      // same staged row. The row stays staged for that host to collect after those retries end too.
      if (body.staged === true && body.state !== "accepted") {
        return failed(`The reminder is staged here for ${remote.hostId}, which receives by pull, and its collection isn't confirmed here yet: that host may not have collected it, or may have and its acknowledgement hasn't arrived. This reminder's later tries offer the same staged row, and it stays staged for that host to collect even after they end. Nothing was typed here.`);
      }
      if (res.status >= 200 && res.status < 300) {
        const storedId = typeof body.qitemId === "string" ? body.qitemId : qitemId;
        recordDelivery?.({ code: QUEUED_AS_ROW, targetSession: remote.session, queuedQitemId: storedId });
        return { status: "ok", code: QUEUED_AS_ROW, queuedQitemId: storedId, sentMessage: message };
      }
      const detail = [body.detail, body.message, body.error].find((v): v is string => typeof v === "string") ?? `HTTP ${res.status}`;
      return failed(body.outcome === "indeterminate"
        ? `The reminder's row on ${remote.hostId} may have been created (${detail}), and that host may already have woken the seat. The next try uses the same row id, and whatever row it finds there counts as this reminder, so it isn't made twice. Nothing was typed here.`
        : `The reminder couldn't be queued on ${remote.hostId} (${detail}). Nothing was typed here.`);
    } catch (err) {
      return failed(err instanceof Error ? err.message : String(err));
    }
  };

  const deliver: DeliveryFn = async (request, source) => {
    let targetSession = request.targetSession;
    const originalMessage = request.message;
    const continuityAction = request.continuityAction;
    const refreshTarget = request.refreshTarget ?? source.resolveTarget;
    let continuityActionCompleted = false;
    // One attempt has one recipient (#4420). A move that changes it before any input ends the attempt with nothing
    // written; the occurrence stays owed, and the next pass dispatches it to the new recipient through the whole path
    // below (standby, queue-only, guards). Once input reached the seat, the attempt is that seat's and is never moved.
    let recipientChanged = false;
    const recipientMoved = (): DeliveryOutcome => ({ status: "failed", sent: false, inputPhase: "not_reached", recipientChanged: true,
      error: "The reminder recipient changed before input; nothing was written, and the next pass delivers it to the current recipient.",
      targetSession, continuityActionCompleted });
    // An unresolved recipient (the job gone or changed, or its seat draining) before any input is not a spent attempt:
    // the receipt gives its claim back.
    let recipientUnresolved = false;
    const unresolved = (): DeliveryOutcome => ({ status: "failed", sent: false, inputPhase: "not_reached", recipientUnresolved: true,
      error: "The current recipient could not be resolved.", targetSession });
    /** true while the current recipient is still this attempt's; false once a move changed it; null when unresolved. */
    const recipientCurrent = (): boolean | null => {
      const currentTarget = refreshTarget?.();
      if (currentTarget === null) { recipientUnresolved = true; return null; }
      if (currentTarget && currentTarget !== targetSession) recipientChanged = true;
      return !recipientChanged;
    };
    try {
      const initialTarget = refreshTarget?.();
      if (initialTarget === null) return unresolved();
      // A caller that passes its own refresh (the receipts) chose this attempt's recipient: a different one now is a
      // move, checked below. Otherwise the attempt starts at the current recipient.
      if (initialTarget && !request.refreshTarget) targetSession = initialTarget;
      const sharedReminder = source.members ? null : deps.resolveSharedParkReminder?.(source.jobId) ?? null;
      // The queue-only writer names the row from main's occurrence id where the policy keeps one (#4420).
      const queueSource = source.queueRowOccurrenceId ? { ...source, occurrenceId: source.queueRowOccurrenceId } : source;
      const message = sharedReminder ?? originalMessage;
      // The seat lease can delay input. Refuse a frozen payload only when the rows it can name left their park
      // for good (closed, or transferred away): a park that merely moved to another timer is live work, not a
      // refusal, and the delivery still settles with its own transport outcome. A changed recipient refuses it too.
      const notificationCurrent = () => recipientCurrent() === true && (source.members ?? [source]).every(({ jobId }) =>
        deps.notificationCurrent?.(jobId) !== false && (deps.resolveSharedParkReminder?.(jobId) ?? null) === sharedReminder);
      if (!notificationCurrent()) return recipientChanged ? recipientMoved()
        : { status: "failed", sent: false, inputPhase: "not_reached", error: "no longer current: park or transfer state changed", targetSession };
      const checkTerminal = () => {
        if (source.policy === PARKED_OWNER_POLICY_NAME && deps.isTerminalSeat?.(targetSession))
          throw new DeliveryGuardError("terminal_seat", "A terminal seat cannot consume an automated parked-owner reminder; route its obligation to an agent seat. No input was written.");
      };
      checkTerminal();
      if (continuityAction) {
        await deps.createContinuityAction?.(continuityAction);
        continuityActionCompleted = true;
      }
      // A seat on another installation: nothing here can type into it, so the reminder becomes an ordinary queue row on its
      // host, whose own wake (standby resume, cold start, guards) reaches the seat. Nothing is typed locally.
      const remote = deps.queueReminderOnHost ? deps.remoteSeatOf?.(targetSession) ?? null : null;
      if (remote) {
        const current = recipientCurrent();
        if (current === null) return unresolved();
        if (!current) return recipientMoved();
        return { ...await remoteRow(remote, message, queueSource, request.recordQueueDelivery), continuityActionCompleted, targetSession };
      }
      if (deps.isQueueOnlySeat?.(targetSession) && deps.createQueueRow) {
        const current = recipientCurrent();
        if (current === null) return unresolved();
        if (!current) return recipientMoved();
        return { ...await queueOnly(targetSession, message, continuityAction !== undefined, queueSource, request.recordQueueDelivery), continuityActionCompleted, targetSession };
      }
      // A standby seat (one the idle reaper stopped) is resumed for any reminder, as a queue wake resumes it: the reminder is
      // what's owed. A queue park's timer (a periodic-reminder job a park armed) is owed only while its rows are still parked;
      // an ordinary periodic reminder is owed as itself.
      {
        const parkTimer = source.policy === "periodic-reminder" && (source.parkedRows !== undefined || (deps.isParkWakeJob?.(source.jobId) ?? true));
        const owed = () => !parkTimer ? true : source.parkedRows
          ? source.parkedRows.length > 0 && source.parkedRows.every(({ jobId, qitemId }) => deps.resolveParkedRows?.({ jobId, targetSession }).includes(qitemId))
          : (deps.resolveParkedRows?.({ jobId: source.jobId, targetSession }).length ?? 0) > 0;
        const starting = deps.wakeStandby?.(targetSession, owed);
        if (starting) {
          const resumed = await starting;
          // A move during the standby wait leaves the wake owed at its new recipient, not unconfirmed here.
          const current = recipientCurrent();
          if (current === null) return unresolved();
          if (!current) return recipientMoved();
          if (!resumed) return { status: "failed", sent: false, inputPhase: "not_reached", error: "Standby resume was not confirmed.", targetSession };
          if (!owed()) return { status: "failed", sent: false, inputPhase: "not_reached", error: "The park wake is no longer owed.", targetSession };
        }
      }
      const current = recipientCurrent();
      if (current === null) return unresolved();
      if (!current) return recipientMoved();
      if (deps.isQueueOnlySeat?.(targetSession) && deps.createQueueRow) {
        return { ...await queueOnly(targetSession, message, continuityAction !== undefined, queueSource, request.recordQueueDelivery), continuityActionCompleted, targetSession };
      }
      // The queue wake's own receiver check: a seat that isn't running (stopped, crashed while recorded running, or an
      // address nothing can hold) gets nothing typed, and its cold start is asked for as a queue wake asks for it, where the
      // seat allows one. The occurrence stays owed for the seat once it runs. A terminal seat keeps its own handling below.
      const missing = deps.wakeReceiverFor?.(targetSession) ?? null;
      if (missing === "stopped" || missing === "unroutable") {
        return { status: "failed", sent: false, inputPhase: "not_reached", continuityActionCompleted, targetSession,
          error: missing === "stopped"
            ? "The seat isn't running, so nothing was typed. OpenRig asked to start it where the seat allows a cold start; the reminder goes once it runs."
            : "Nothing can hear this address now, so nothing was typed; the reminder goes once something can." };
      }
      // A receipt-tracked send never replays uncertain input, so only an untracked one can repeat.
      const tracked = source.policy === "periodic-reminder" || source.policy === "artifact-pool-ready" || source.policy === "edge-artifact-required";
      const warning = deps.outbox && tracked ? "" : "Delivery may repeat after an unconfirmed attempt.\n";
      const payload = formatWatchdogDeliveryMessage(source, warning + message);
      checkTerminal();
      // SessionTransport still owns recipient, approval and draft protection. Only an occurrence admitted by the
      // outer receipt check reaches this current input request, including when several reminders share it.
      // SessionTransport calls beforeWrite before the paste and again before Enter: the recipient is checked only until
      // the paste, so text already in a seat's composer is submitted there and accounted to it.
      let inputPasted = false;
      const parkedOwnerGuard = source.policy === PARKED_OWNER_POLICY_NAME && (deps.hasPendingPostCompactStage || deps.isTerminalSeat);
      const beforeWrite = refreshTarget || parkedOwnerGuard ? () => {
        // Its own code: the `draft_` prefix makes the transport report no input, and, unlike `draft_input_changed`, the
        // seat's draft-aware delivery doesn't keep the refused send as a message held for the old seat.
        if (!inputPasted && recipientCurrent() !== true) {
          throw new DeliveryGuardError("draft_recipient_changed", "The reminder recipient changed or could not be resolved before input; no text was written.");
        }
        if (!parkedOwnerGuard) return;
        checkTerminal();
        if (deps.hasPendingPostCompactStage?.(targetSession)) throw new DeliveryGuardError("managed_compaction_pending", PARKED_OWNER_COMPACTION_PENDING);
      } : undefined;
      // The transport's own attempt id on this send's delivery evidence, so the wake attempt's record joins it.
      let transportAttemptId: string | undefined;
      const result = await deps.sessionTransport.send(targetSession, payload,
        // Typed, never queued for a seat's hook bridge: the watchdog's receipts and accounting read only a typed outcome,
        // so a queued reminder would read delivered before anything took it (#3270).
        { actorSession: "watchdog@system", openrigNotice: true, auditPointer: source.jobId, noHookBridge: true, notificationCurrent,
          onDeliveryEvidence: (id: string) => { transportAttemptId = id; },
          ...(beforeWrite ? { beforeWrite } : {}), ...(refreshTarget ? { onInputEffect: (effect: "pasted" | "submitted") => { if (effect === "pasted") inputPasted = true; } } : {}) });
      const evidence = transportAttemptId ? { transportAttemptId } : {};
      if ((recipientChanged || recipientUnresolved) && result.sent === false && result.inputPhase !== "attempted" && result.inputPhase !== "written") {
        // Nothing reached the seat, but the transport's attempt id still joins this attempt to its delivery evidence.
        return { ...(recipientChanged ? recipientMoved() : unresolved()), ...evidence };
      }
      if (source.policy === PARKED_OWNER_POLICY_NAME && UNRESOLVED_GUARD_TARGET.has(result.reason ?? "")
        && result.sent === false && result.inputPhase !== "attempted" && result.inputPhase !== "written") {
        // A guard-target refusal: nothing reached the seat, but its attempt id still joins this attempt to its delivery evidence.
        return { ...unresolved(), ...evidence };
      }
      const fact = readSendOutcome(result, writtenFact(result));
      // A held reminder keeps the transport's own reason (what held it), as a failure does, so its history can name it.
      if (result.outcome === "retained") return { status: "retained", sent: result.sent, inputPhase: result.inputPhase, outboxIds: result.outboxIds, continuityActionCompleted, fact, targetSession,
        ...(result.reason ? { transportReason: result.reason } : {}), ...evidence };
      const sentIds = result.outboxIds?.length ? { outboxIds: result.outboxIds } : {};
      return result.ok
        ? { status: "ok", continuityActionCompleted, fact, targetSession, ...(sharedReminder === null ? {} : { sentMessage: message }), ...evidence, ...sentIds }
        : { status: "failed", fact, targetSession, error: result.error, sent: result.sent, ...(result.reason ? { transportReason: result.reason } : {}), ...evidence, ...sentIds,
          ...(result.inputPhase ? { inputPhase: result.inputPhase } : {}),
          ...(result.sent === false && result.inputPhase === "not_reached" && result.noInputCode ? { code: result.noInputCode } : {}), continuityActionCompleted };
    } catch (err) {
      // Only these typed refusals establish the input boundary. Matching error text never does.
      const code = err instanceof OutboxHandlerError && err.code === "retained_quota_full" ? "retained_quota_full"
        : err instanceof DeliveryGuardError && err.code === "terminal_seat" ? "terminal_seat" : undefined;
      return {
        status: "failed",
        ...(code ? { code, inputPhase: "not_reached" as const } : {}),
        error: err instanceof Error ? err.message : String(err),
        continuityActionCompleted,
        targetSession,
      };
    }
  };
  return deps.outbox ? withWatchdogReceipts(deliver, { ...deps, outbox: deps.outbox }) : deliver;
}
