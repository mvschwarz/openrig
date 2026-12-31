import { createHash } from "node:crypto";
import type { QueueRepository, QueueUpdateInput } from "./queue-repository.js";
import type { MissedDutyPhase } from "./watchdog-policy-engine.js";
import { acknowledgeMissedDutyReport, isNewestDutyOccurrence, laterDutyDelivery, missedDutyReportTold, occurrenceFulfilledElsewhere, owedMissedDutyReports } from "./watchdog-delivery-receipts.js";
import { workflowHumanDestination } from "./workflow-human-destination.js";
import { shellQuote } from "../adapters/shell-quote.js";

export const MISSED_DUTY_TAG = "watchdog-missed-duty";
const ACTOR = "watchdog@system";
const OPEN = ["pending", "in-progress", "blocked"] as const;
const hash = (occurrenceId: string) => createHash("sha256").update(occurrenceId).digest("hex").slice(0, 20);

/** The notice a duty's missed occurrence opens when none of its job's is open: its id comes from the occurrence, so a
 *  repeated report finds it. */
export function missedDutyNoticeId(occurrenceId: string): string {
  return `qitem-watchdog-missed-${hash(occurrenceId)}`;
}
/** Marks an occurrence the person has been told about, on whichever notice told them. */
const toldTag = (occurrenceId: string) => `watchdog-occurrence:${hash(occurrenceId)}`;

function everyText(seconds: number): string {
  return seconds >= 120 ? `${Math.round(seconds / 60)} minutes` : `${seconds} seconds`;
}

/** Who hears that a scheduled duty didn't reach its seat: the registered person, else the seat that registered the duty. */
function noticeRecipient(queue: QueueRepository, seat: string, registeredBy: string | undefined, person: () => string): string | null {
  try {
    const address = person();
    if (queue.acceptsDestination(address)) return address;
  } catch { /* no person registered: the registering seat hears instead */ }
  return registeredBy && registeredBy !== seat && queue.acceptsDestination(registeredBy) ? registeredBy : null;
}

/** What happened to one occurrence, in the words the person reads. */
function account(duty: MissedDutyPhase, seat: string, at: string): string {
  const why = duty.reason ? `: ${duty.reason}` : ".";
  if (duty.phase === "owed") {
    return `A scheduled reminder for ${seat} was due at ${duty.dueAt} and hasn't reached it${why} Nothing was typed into the seat. OpenRig tries it again about every ${everyText(duty.retryEverySeconds)} until ${duty.owedUntil}, when the next regular reminder is due.`;
  }
  if (duty.phase === "missed" && duty.unconfirmed) {
    return `A scheduled reminder for ${seat} was due at ${duty.dueAt}, and its last try may have reached it, but that couldn't be confirmed${why} It isn't sent again automatically. Check the seat (rig capture ${shellQuote(seat)}) before sending it again by hand; the next regular reminder is a new occurrence.`;
  }
  if (duty.phase === "missed") {
    const ended = Date.parse(at) >= Date.parse(duty.owedUntil) ? `by ${duty.owedUntil}, when the next regular reminder was due` : `before its tries ran out`;
    return `A scheduled reminder for ${seat} was due at ${duty.dueAt} and didn't reach it ${ended}${why} Nothing was typed into the seat for it, and nothing more is sent for it; the next regular reminder is a new occurrence.`;
  }
  return `A scheduled reminder for ${seat} was due at ${duty.dueAt}, didn't reach it at first, and reached it at ${at}. That isn't proof its work ran; the seat's own result is.`;
}

/**
 * The person hears about a scheduled duty's missed reminders on one notice per duty: the first missed occurrence opens it,
 * and each later one is added to it while it's open, so a seat held for hours with a frequent reminder leaves one item, not
 * one per interval. Each report of an occurrence (owed, missed, delivered) is told once: the notice's write, the occurrence's
 * tag on it and the receipt's record of the report commit together, so a repeated report, or one retried after its result
 * was lost, writes nothing, on whichever notice is open. A report that couldn't be written (a failed write, or no one to
 * tell yet) stays owed on its receipt until missedDutyNoticeRetry completes it. The notice closes when the duty's newest
 * reminder reaches the seat, saying so; until then it stays open for the person. It holds, refuses and sends nothing to
 * the seat.
 */
export async function recordMissedDuty(queue: QueueRepository, input: { jobId: string; duty: MissedDutyPhase; seat: string;
  registeredBy?: string; message?: string; now?: () => Date; person?: () => string }): Promise<string | null> {
  const { duty, seat, jobId } = input;
  const db = queue.db;
  // When it happened, not when it's told: a report a later pass completes says the same time.
  const at = duty.at ?? (input.now ?? (() => new Date()))().toISOString();
  const told = toldTag(duty.occurrenceId);
  const settled = () => acknowledgeMissedDutyReport(db, duty.occurrenceId, duty.phase);
  /** The notice's write, the occurrence's tag on it and the receipt's record of this report, in one transaction. */
  const record = (qitemId: string, write: Omit<QueueUpdateInput, "qitemId" | "actorSession">, tag = true): string => {
    const events = db.transaction(() => {
      const tagged = tag ? queue.addTagsWithinTransaction({ qitemId, tags: [told], actorSession: ACTOR }).persistedEvents : [];
      const updated = queue.updateWithinTransaction({ qitemId, actorSession: ACTOR, ...write }).persistedEvents;
      settled();
      return [...tagged, ...updated];
    })();
    queue.notifyCommitted(events);
    return qitemId;
  };
  const close: Omit<QueueUpdateInput, "qitemId" | "actorSession"> = { state: "done", closureReason: "no-follow-on",
    transitionNote: `The reminder due at ${duty.dueAt} reached ${seat} at ${at}. That isn't proof its work ran; the seat's own result is.` };
  // Already told, on any notice: nothing is written again.
  if (missedDutyReportTold(db, duty.occurrenceId, duty.phase)) { settled(); return null; }
  // Its duty was recorded as done elsewhere: no notice says OpenRig keeps trying it. (One already open stays as it is.)
  if (occurrenceFulfilledElsewhere(db, duty.occurrenceId)) { settled(); return null; }
  const open = queue.list({ tag: [MISSED_DUTY_TAG, `watchdog-job:${jobId}`], state: [...OPEN], limit: 1 })[0];
  const toldHere = (open?.tags ?? []).includes(told);
  // A miss told after a later reminder of this duty reached its seat: while that reminder is still the duty's newest
  // occurrence, the miss isn't the duty's state now, so it's told once, on a notice that closes at once saying so. Once a
  // newer occurrence follows it, that one's outcome may still be open, so nothing is closed. An owed report after a later
  // delivery has nothing current to tell (its occurrence's end reports it).
  const later = duty.phase === "delivered" ? null : laterDutyDelivery(db, jobId, duty.occurrenceId);
  const current = (): boolean => !!later && isNewestDutyOccurrence(db, jobId, later.occurrenceId);
  const recovered: Omit<QueueUpdateInput, "qitemId" | "actorSession"> | null = later ? { state: "done", closureReason: "no-follow-on",
    transitionNote: `A later reminder${later.dueAt ? `, due at ${later.dueAt},` : ""} reached ${seat}${later.at ? ` at ${later.at}` : ""}. That isn't proof its work ran; the seat's own result is.` } : null;
  if (later && duty.phase === "owed") { settled(); return open?.qitemId ?? null; }
  if (duty.phase === "delivered") {
    // The duty's newest reminder reached the seat: its open notice closes, saying which one and when.
    if (open && isNewestDutyOccurrence(db, jobId, duty.occurrenceId)) return record(open.qitemId, close, !!duty.late);
    // Only an occurrence that missed its regular tries is told. An older one reported after a newer occurrence opened the
    // notice is told there and leaves it open: the newer one's own report settles it.
    if (!duty.late || toldHere) { settled(); return open?.qitemId ?? null; }
    if (open) return record(open.qitemId, { transitionNote: account(duty, seat, at) });
  } else if (open) {
    // Already told on this notice (its own, left open when that close failed): the close is completed only while the later
    // reminder is still the newest occurrence. Otherwise a newer occurrence's work may be open here, and the miss is
    // already on it, so nothing more is written.
    if (recovered && toldHere) {
      if (current()) return record(open.qitemId, recovered, false);
      settled(); return open.qitemId;
    }
    if (toldHere && duty.phase === "owed") { settled(); return open.qitemId; }
    return record(open.qitemId, { transitionNote: account(duty, seat, at) });
  }
  // No open notice: one that already told this occurrence (the person closed it, or it settled) is left as it is.
  const already = queue.list({ tag: [MISSED_DUTY_TAG, told], limit: 1 })[0];
  if (already) { settled(); return already.qitemId; }
  const qitemId = missedDutyNoticeId(duty.occurrenceId);
  if (queue.getById(qitemId)) { settled(); return qitemId; }
  const recipient = noticeRecipient(queue, seat, input.registeredBy, input.person ?? (() => workflowHumanDestination()));
  // No one to tell yet: the report stays owed on its receipt.
  if (!recipient) return null;
  // Recorded as done elsewhere while this report was on its way: nothing is opened.
  if (occurrenceFulfilledElsewhere(db, duty.occurrenceId)) { settled(); return null; }
  const says = input.message?.split("\n").find((line) => line.trim())?.trim().slice(0, 200);
  const closeAtOnce = duty.phase === "delivered" || current();
  await queue.create({
    qitemId, sourceSession: seat, destinationSession: recipient, wakeTrigger: "openrig",
    tags: [MISSED_DUTY_TAG, `watchdog-job:${jobId}`, told],
    // What's known about the seat's input: "didn't reach it" only when nothing was typed.
    summary: duty.phase === "delivered" ? `A scheduled reminder for ${seat} reached it late (due ${duty.dueAt})`
      : duty.unconfirmed ? `A scheduled reminder for ${seat} may not have reached it (due ${duty.dueAt})`
      : `A scheduled reminder for ${seat} didn't reach it (due ${duty.dueAt})`,
    body: [
      account(duty, seat, at),
      ...(says ? [`The reminder says: "${says}"`] : []),
      `This item stays open while ${seat}'s reminders aren't reaching it, and later missed ones are added to it. It closes when one reaches the seat. To let them through, look at the seat (rig capture ${shellQuote(seat)}): answer its prompt there if it's waiting on one, or start it if it isn't running.`,
      `A reminder reaching the seat isn't proof its work ran; the seat's own result is. Watchdog ${jobId}.`,
    ].join("\n\n"),
  // The receipt's record of this report commits in the create's own transaction (its in-transaction hook), with the notice.
  // A notice that closes at once records it with its close instead.
  }, () => { if (!closeAtOnce) settled(); });
  // Reached the seat late before the person was told, or a later reminder did: told once, and settled at once. A retry
  // finds this notice open and completes the close.
  if (duty.phase === "delivered") return record(qitemId, { state: "done", closureReason: "no-follow-on", transitionNote: `Reached ${seat} at ${at}.` }, false);
  if (closeAtOnce) {
    // A newer occurrence may have started during the create: then the notice stays open for it, telling this miss.
    if (current()) return record(qitemId, recovered!, false);
    settled();
  }
  return qitemId;
}

/**
 * Completes the reports no notice recorded when they were made: a write that failed, a daemon that stopped between a
 * wake's accounting and its report, or no one to tell yet. Each receipt keeps its report owed until a notice records it,
 * and this pass offers each again, oldest first, at the first call and then at most every `everyMs`. A job whose report
 * stays owed (no one to tell yet) is passed over for the rest of that pass. Nothing is sent to a seat.
 */
export function missedDutyNoticeRetry(queue: QueueRepository, opts: { everyMs: number; now?: () => Date; person?: () => string;
  onError?: (jobId: string, error: unknown) => void }): () => Promise<void> | undefined {
  const now = opts.now ?? (() => new Date());
  let last = -Infinity, running = false;
  return () => {
    const t = now().getTime();
    if (running || t - last < opts.everyMs) return undefined;
    last = t; running = true;
    return (async () => {
      const waiting = new Set<string>();
      for (const report of owedMissedDutyReports(queue.db)) {
        if (waiting.has(report.jobId)) continue;
        try {
          await recordMissedDuty(queue, { ...report, now, ...(opts.person ? { person: opts.person } : {}) });
          if (!missedDutyReportTold(queue.db, report.duty.occurrenceId, report.duty.phase)) waiting.add(report.jobId);
        } catch (error) {
          waiting.add(report.jobId);
          opts.onError?.(report.jobId, error);
        }
      }
    })().finally(() => { running = false; });
  };
}
