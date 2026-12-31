// Idle lead notice (0.8.7 slice 05): a seat's lead hears once per sustained episode that the seat sits idle with no work.
//
// Enabled per seat or per rig by registering this policy (`rig watchdog register --policy idle-lead-notice`), off
// otherwise. It reads the same seat diagnosis the parked-owner consumer does (diagnoseSeatParked), through the shared
// idleWithNoWork rule: unknown or stale is never idle, held work is waiting, and a working seat is never idle, row or no
// row. Standby, stopped and usage-limited seats aren't idle. It tells the seat's lead (its delegation parent or its
// `escalates_to` seat, which may be on another host) with one ordinary queue row, and never starts, stops or assigns.
import { createHash } from "node:crypto";
import { idleWithNoWork, type SeatParkedDiagnosis } from "../parked-query.js";
import type { Policy, PolicyEvaluation, PolicyJob } from "./types.js";

export const IDLE_LEAD_NOTICE_POLICY_NAME = "idle-lead-notice";
export const IDLE_LEAD_NOTICE_TAG = "idle-lead-notice";
export const IDLE_LEAD_NOTICE_ID_PREFIX = "qitem-idle-lead-";
/** The seat a notice is about, so its next episode is read from its own notices. */
export const IDLE_SEAT_TAG_PREFIX = "idle-seat:";
/** The initial episode threshold: an unmeasured product default, configurable per job (`context.thresholdMinutes`). */
export const DEFAULT_IDLE_THRESHOLD_MINUTES = 60;

/** Quiet: nothing new to tell about any seat this pass. */
export const IDLE_LEAD_NOTHING_NEW = "idle_lead_nothing_new";
/** Told once, then quiet while it repeats (the engine's repeated-quiet rule): an idle seat with no lead to tell. */
export const IDLE_LEAD_NO_LEAD = "idle_lead_no_lead";

export interface IdleLeadSeat { seatNodeId: string; sessionName: string }

export interface IdleLeadNotice {
  qitemId: string;
  seat: string;
  lead: string;
  idleSince: string;
  thresholdMinutes: number;
}

export interface IdleLeadNoticeDeps {
  /** The running seats a job covers: one seat, or every seat of a rig (a rig anchor target). */
  seatsOf: (target: string) => IdleLeadSeat[];
  diagnoseSeat: (seat: IdleLeadSeat) => SeatParkedDiagnosis;
  /** A row that informs its seat and isn't work (a notice OpenRig sent it). */
  isInformational: (qitemId: string) => boolean;
  /** When the seat's work last changed, from durable records: the latest transition on an actionable row addressed to it.
   *  With `after`, only a change later than that is read (null when there's none): the policy passes it once nothing earlier
   *  can change its answer, so a long-lived seat's whole history isn't read at every pass. */
  lastWorkChangeAt: (seat: IdleLeadSeat, after?: string | null) => string | null;
  /** When the seat was last recorded doing something other than idling (a durable activity event), or null. */
  lastActiveAt: (seat: IdleLeadSeat) => string | null;
  /** When the latest idle notice about this seat was created, or null. */
  lastNoticeAt: (seat: IdleLeadSeat) => string | null;
  /** The seat's lead: its delegation parent or its `escalates_to` seat, on this host or another; null with why when none. */
  leadOf: (seat: IdleLeadSeat) => { owner: string | null; reason: string };
  /** Creates the notice row at the lead (same host, or through the queue's cross-host create). */
  notify: (notice: IdleLeadNotice) => Promise<{ ok: true; qitemId: string } | { ok: false; error: string }>;
  /** This host's id, which the notice's id includes: two hosts with a seat of the same name don't make the same row. */
  hostId?: () => string | null;
  /** The seat is waiting on its person to sign in again: it isn't idle with nothing to do (the parked-owner consumer's own
   *  check). One that can't be read isn't evidence: the seat is read as it otherwise is. */
  seatSignedOut?: (sessionName: string) => boolean;
  /** A managed compaction's restore is still owed to the seat: it's mid-compaction, not idle with nothing to do. */
  compactionPending?: (sessionName: string) => boolean;
  now?: () => Date;
}

const later = (...times: Array<string | null | undefined>): string | null =>
  times.filter((t): t is string => !!t && Number.isFinite(Date.parse(t))).sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null;

/** The notice's row id: one per host, seat and its last durable change, so a retry or a second daemon pass finds the same
 *  row, and the same seat name on another host (whose notice may reach the same lead) makes another. */
export function idleLeadNoticeId(seat: string, lastDurableChange: string | null, hostId: string | null = null): string {
  const key = hostId ? `${hostId}\n${seat}\n${lastDurableChange ?? "none"}` : `${seat}\n${lastDurableChange ?? "none"}`;
  return `${IDLE_LEAD_NOTICE_ID_PREFIX}${createHash("sha256").update(key).digest("hex").slice(0, 20)}`;
}

export function thresholdMinutesOf(job: Pick<PolicyJob, "context">): number {
  const raw = (job.context ?? {}).thresholdMinutes;
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_IDLE_THRESHOLD_MINUTES;
}

export function makeIdleLeadNoticePolicy(deps: IdleLeadNoticeDeps): Policy {
  return {
    name: IDLE_LEAD_NOTICE_POLICY_NAME,
    async evaluate(job: PolicyJob): Promise<PolicyEvaluation> {
      const now = (deps.now ?? (() => new Date()))();
      const thresholdMinutes = thresholdMinutesOf(job);
      const noticed: Array<{ seat: string; lead: string; qitemId: string; idleSince: string }> = [];
      const noLead: Array<{ seat: string; reason: string }> = [];
      const failed: Array<{ seat: string; lead: string; error: string }> = [];
      for (const seat of deps.seatsOf(job.target.session)) {
        const diagnosis = deps.diagnoseSeat(seat);
        if (!idleWithNoWork(diagnosis, deps.isInformational)) continue;
        // A seat waiting on a sign-in or a compaction's restore isn't idle with nothing to do, though its prompt can look it.
        // (A running background job is already in the diagnosis: idleWithNoWork reads its backgroundWork.)
        let waiting = false;
        try { waiting = deps.seatSignedOut?.(seat.sessionName) === true || deps.compactionPending?.(seat.sessionName) === true; }
        catch { /* not knowing reads the seat as it otherwise is */ }
        if (waiting) continue;
        // The episode starts at the later of entering idle and the seat's last work change, never an old activity time. It's
        // no earlier than entering idle, so a seat idle for less than the threshold needs no read.
        const entered = diagnosis.activity.since && Number.isFinite(Date.parse(diagnosis.activity.since)) ? diagnosis.activity.since : null;
        if (entered && now.getTime() - Date.parse(entered) < thresholdMinutes * 60_000) continue;
        const lastNotice = deps.lastNoticeAt(seat);
        // A work change no later than both entering idle and the last notice changes nothing below: not the episode's start,
        // not whether a durable change came after the notice, and not the notice's id (the recorded activity then decides).
        // So after a notice, only changes since that floor are read.
        const floor = lastNotice && entered ? (Date.parse(entered) < Date.parse(lastNotice) ? entered : lastNotice) : null;
        const lastWork = deps.lastWorkChangeAt(seat, floor);
        const idleSince = later(entered, lastWork);
        if (!idleSince || now.getTime() - Date.parse(idleSince) < thresholdMinutes * 60_000) continue;
        // One notice per episode. Only a durable change after the seat's last notice (work, or recorded activity) starts
        // another: a daemon restart (which resets the live idle time) or the lead closing the notice doesn't.
        const lastDurableChange = later(lastWork, deps.lastActiveAt(seat));
        if (lastNotice && (!lastDurableChange || Date.parse(lastDurableChange) <= Date.parse(lastNotice))) continue;
        const lead = deps.leadOf(seat);
        if (!lead.owner) { noLead.push({ seat: seat.sessionName, reason: lead.reason }); continue; }
        const qitemId = idleLeadNoticeId(seat.sessionName, lastDurableChange, deps.hostId?.() ?? null);
        const sent = await deps.notify({ qitemId, seat: seat.sessionName, lead: lead.owner, idleSince, thresholdMinutes });
        if (sent.ok) noticed.push({ seat: seat.sessionName, lead: lead.owner, qitemId: sent.qitemId, idleSince });
        else failed.push({ seat: seat.sessionName, lead: lead.owner, error: sent.error });
      }
      if (noticed.length || failed.length) {
        return { action: "skip", reason: failed.length ? "idle_lead_notice_failed" : "idle_lead_noticed",
          notes: { noticed, ...(failed.length ? { failed } : {}), ...(noLead.length ? { noLead } : {}) } };
      }
      if (noLead.length) return { action: "skip", reason: IDLE_LEAD_NO_LEAD, notes: { noLead } };
      return { action: "skip", reason: IDLE_LEAD_NOTHING_NEW };
    },
  };
}

/** The notice's words: what the seat is doing (nothing), since when, and what the lead can do. It asks nothing. */
export function idleLeadNoticeText(notice: IdleLeadNotice): { summary: string; body: string } {
  const summary = `${notice.seat} has been idle with no work since ${notice.idleSince}`;
  const body = `${notice.seat} has been idle at its prompt with no open or held queue work since ${notice.idleSince}`
    + ` (this notice comes after ${notice.thresholdMinutes} min). OpenRig hasn't started, stopped or assigned anything.\n\n`
    + `If it should be working, give it a task (rig queue create --destination ${notice.seat} ...). If it's meant to wait,`
    + ` close this row (for example: intentional standby). Either way you hear about this seat again only after its work or`
    + ` activity changes and it sits idle again.`;
  return { summary, body };
}
