import { statSync } from "node:fs";
import type { Policy, PolicyEvaluation, PolicyJob } from "./types.js";
import type { CompactionCondition } from "../compaction-observations.js";

export interface ContextUsageConditionSource {
  measure(job: PolicyJob): number;
}

const transcriptByteSource: ContextUsageConditionSource = {
  measure: (job) => statSync(job.watchedFilePath ?? "").size,
};

/**
 * Issue #1180 — the threshold unit a job is gated by. Exactly one is set at
 * registration: transcript bytes (legacy), sampled tokens, or percent of the
 * seat's own reported context window.
 */
type ThresholdUnit = "bytes" | "tokens" | "percent" | "compactions" | "floor";

function thresholdUnit(job: PolicyJob): ThresholdUnit {
  if (job.thresholdCompactions != null) return "compactions";
  if (job.thresholdFloorTokens != null) return "floor";
  if (job.thresholdTokens != null) return "tokens";
  if (job.thresholdPercent != null) return "percent";
  return "bytes";
}

/** Why a count or floor reading is unknown, in the words of the notice that says so. */
export const UNREADABLE_DETAIL: Record<string, string> = {
  codex_signal_not_confirmed: "Codex's compactions are not observed yet",
  runtime_not_integrated: "this runtime does not report compactions",
  pi_usage_facts_not_reported: "this Pi seat reports no usage facts, so its compactions are unknown",
  record_unavailable: "the compaction record can't be read",
  no_live_occupant: "the seat has no live occupant on record",
  no_recorded_launch: "OpenRig has no launch of this seat on record",
  compaction_record_unavailable: "no compaction reading was available for this seat",
};

/** What a notice for an unknown count or floor reading promises, by what could recover the reason. "next": a new reading can
 *  (a Pi seat starts reporting, a seat gets an occupant). "when": mixed (a missing table is an upgrade matter, a transient
 *  failure recovers). "ifever": nothing in sight brings a reading (Codex's signal and a runtime that doesn't report compactions
 *  have no reader), so it says only that the watch acts if one ever exists. A reason not listed promises nothing it can't keep. */
export const RECOVERY: Record<string, "next" | "when" | "ifever"> = {
  codex_signal_not_confirmed: "ifever",
  runtime_not_integrated: "ifever",
  record_unavailable: "when",
  pi_usage_facts_not_reported: "next",
  no_live_occupant: "next",
  compaction_record_unavailable: "next",
};

/** What a count or floor notice says about how fresh and how complete its reading is. */
function compactionFacts(job: PolicyJob, floor: boolean, cond: Extract<CompactionCondition, { status: "known" }>): string {
  const parts = [
    `Observed own compactions of this occupant since its launch: ${cond.count}`
      + (cond.unresolvedCount > 0 ? ` (a lower bound: ${cond.unresolvedCount} more could not be attributed to this seat)` : "")
      + (cond.foreignCount > 0 ? `; ${cond.foreignCount} from another seat's session not counted` : ""),
    cond.asOfSeq === null ? "as of this scan" : `as of event ${cond.asOfSeq}`,
    cond.lastReportAt ? `last report at ${cond.lastReportAt}` : "no own report yet",
  ];
  if (cond.lowerBound) parts.push(cond.lowerBound);
  if (floor && cond.floor.status === "known") {
    parts.push(`floor: the first context reading after the compaction at ${cond.floor.compactionAt}` +
      (cond.floor.afterAt ? `, taken at ${cond.floor.afterAt}` : "") + `, in absolute tokens; may include restore work`);
  }
  const selfRegistered = job.registeredBySession === job.target.session
    ? " This watch was registered by the watched seat itself, so it ends at that seat's handover; register it from the owner or orchestrator seat to keep it across handovers."
    : "";
  return `\n\n(${parts.join("; ")}.${selfRegistered})`;
}

export function makeContextUsageThresholdPolicy(
  source: ContextUsageConditionSource = transcriptByteSource,
): Policy {
  return {
    name: "context-usage-threshold",
    async evaluate(job: PolicyJob): Promise<PolicyEvaluation> {
      const unit = thresholdUnit(job);
      const threshold = unit === "tokens"
        ? job.thresholdTokens
        : unit === "percent"
          ? job.thresholdPercent
          : unit === "compactions"
            ? job.thresholdCompactions
            : unit === "floor"
              ? job.thresholdFloorTokens
              : job.thresholdBytes;
      const compactionUnit = unit === "compactions" || unit === "floor";
      if (threshold == null) {
        return { action: "terminal", reason: "threshold_invalid" };
      }
      // A name that names no single seat right now (an archived generation of it restored for a moment, say)
      // has no generation to measure. Skip and say so; the watch stays active and is measured again once
      // the name resolves, never from another node's numbers. A name nothing carries any more is a seat
      // that's gone (its rig or node removed): the watch ends.
      if (!job.occupantGeneration) {
        return {
          action: job.occupantGenerationAmbiguous ? "skip" : "terminal",
          reason: "occupant_generation_unresolved",
          notes: { targetSession: job.target.session },
        };
      }
      // Count and floor conditions act once per occupant LAUNCH: the receipt names the launch, so a no-launch adoption (which
      // changes the newest generation) does not rearm them and a real handover does. Their reading is on the job.
      const launchKey = job.compactionCondition?.launchKey ?? null;
      const compactionReceipt = `${unit}:${launchKey}`;
      // A count or floor job that has told its seat for a launch stays quiet for it whatever later readings are: a reading that
      // is unknown, or has no launch key (no such seat on record), must not send a notice whose receipt would replace the fire's.
      const firedBefore = compactionUnit && job.lastFiredCondition?.startsWith(`${unit}:`) === true;
      if (compactionUnit ? (launchKey !== null ? job.lastFiredCondition === compactionReceipt : firedBefore)
        : job.lastFiredGeneration === job.occupantGeneration) {
        // Keep one post-fire receipt observation in history, then make the
        // stable once-per-generation no-op quiet so a long-lived job does not
        // append a row on every scheduler interval.
        return {
          action: "skip",
          reason: job.lastEvaluationAt === job.lastFireAt
            ? "threshold_already_fired"
            : "threshold_receipt_stable",
          notes: {
            occupantGeneration: job.occupantGeneration,
            watchedFilePath: job.watchedFilePath,
          },
        };
      }
      if (unit === "bytes" && job.currentGenerationTranscriptPending) {
        return {
          action: "skip",
          reason: "current_generation_transcript_pending",
          notes: {
            targetSession: job.target.session,
            occupantGeneration: job.occupantGeneration,
          },
        };
      }

      let observed: { value: number; notes: Record<string, unknown> };
      if (unit === "bytes") {
        let observedBytes: number;
        try {
          observedBytes = source.measure(job);
        } catch (error) {
          if (job.followsContinuityTranscript && error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
            return {
              action: "skip",
              reason: "current_generation_transcript_pending",
              notes: { targetSession: job.target.session, occupantGeneration: job.occupantGeneration },
            };
          }
          return {
            action: "terminal",
            reason: "watched_file_unresolved",
            notes: {
              watchedFilePath: job.watchedFilePath,
              error: error instanceof Error ? error.message : String(error),
            },
          };
        }
        observed = {
          value: observedBytes,
          notes: { observedBytes, watchedFilePath: job.watchedFilePath },
        };
      } else {
        // Token/percent jobs trigger on the seat's SAMPLED context use, not a
        // transcript-byte proxy (issue #1180). A seat only samples on a turn,
        // so a missing or stale sample never fires — frozen telemetry must not
        // hand a context over. The watch tells its target once per occupant and
        // reason that it can't read the sample, then stays quiet while nothing
        // changes; that notice is not the threshold, so a later fresh sample
        // still fires.
        const unreadable = (reason: string, detail: string, notes: Record<string, unknown>): PolicyEvaluation => {
          // The receipt names every reason already told to this occupant, so alternating reasons don't repeat. A count or
          // floor condition names its occupant by launch, as its fire receipt does.
          const prefix = `unreadable:${compactionUnit ? (launchKey ?? job.occupantGeneration) : job.occupantGeneration}:`;
          const told = job.lastFiredCondition?.startsWith(prefix) ? job.lastFiredCondition.slice(prefix.length).split(",") : [];
          if (told.includes(reason)) {
            return { action: "skip", reason: "context_sample_unreadable_notified", notes: { ...notes, unreadable: reason } };
          }
          const level = unit === "percent" ? `${threshold}%` : unit === "compactions" ? `${threshold}-compaction`
            : unit === "floor" ? `${threshold}-token floor` : `${threshold}-token`;
          // A seat with no recorded OpenRig launch is not waiting on a reading: nothing it reports can become a count, so the
          // notice says what is missing and does not promise a next reading.
          const recovery = compactionUnit ? RECOVERY[reason] ?? "when" : "next";
          const promise = !compactionUnit ? "It acts on the next fresh sample."
            : recovery === "next" ? "It acts on the next reading."
            : recovery === "when" ? "It acts when a usable compaction reading exists."
            : "It acts only if a usable compaction reading ever exists for this seat.";
          const noLaunch = compactionUnit && reason === "no_recorded_launch";
          return {
            action: "send",
            target: job.target,
            message: noLaunch
              ? `Context watch ${job.jobId} will not act on ${job.target.session}: count and floor watches need a recorded OpenRig launch of the seat, ` +
                `and it has none (it was adopted or attached, not launched by OpenRig), so the ${level} threshold can't be checked. A token or percent watch reads its context use instead. This watch won't repeat this notice for this occupant.`
              : `Context watch ${job.jobId} can't read ${job.target.session}'s ${compactionUnit ? "compactions" : "context use"} (${detail}), so it can't tell ` +
              `whether the ${level} threshold is reached. ${promise} This watch won't repeat this notice for this occupant.`,
            notes: { ...notes, unreadable: reason },
            conditionReceipt: prefix + [...told, reason].sort().join(","),
            notice: true,
          };
        };
        const sample = job.contextUsageSample;
        const seat = { targetSession: job.target.session, occupantGeneration: job.occupantGeneration };
        if (compactionUnit) {
          const cond = job.compactionCondition;
          if (!cond || cond.status === "unknown") {
            const reason = cond?.reason ?? "compaction_record_unavailable";
            return unreadable(reason, UNREADABLE_DETAIL[reason] ?? `the compaction record says: ${reason}`, seat);
          }
          const asOf = {
            asOfSeq: cond.asOfSeq, lastReportAt: cond.lastReportAt, unresolvedCount: cond.unresolvedCount, foreignCount: cond.foreignCount,
            ...(cond.lowerBound ? { lowerBound: cond.lowerBound } : {}), occupantLaunchKey: cond.launchKey,
          };
          if (unit === "compactions") {
            observed = { value: cond.count, notes: { observedCompactions: cond.count, ...asOf } };
          } else if (cond.floor.status === "unknown") {
            // No own compaction yet, the latest one's first reading after it has not come, or a newer compaction is
            // unresolved: nothing to compare, and an older compaction's floor is never used instead. Not a fault, so no
            // notice; it is read again next scan.
            return { action: "skip", reason: cond.floor.reason === "newer_unresolved" ? "compaction_floor_newer_unresolved" : "compaction_floor_not_known", notes: { ...seat, floorUnknown: cond.floor.reason, ...asOf } };
          } else {
            observed = {
              value: cond.floor.tokens,
              notes: { observedFloorTokens: cond.floor.tokens, compactionAt: cond.floor.compactionAt, afterAt: cond.floor.afterAt, afterBasis: cond.floor.afterBasis, ...asOf },
            };
          }
        } else {
        if (!sample || (sample.usedPercentage == null && sample.usedTokens == null)) {
          return unreadable("context_sample_unavailable", "no sample for this occupant yet", seat);
        }
        if (!sample.fresh) {
          return unreadable("context_sample_stale", `its last sample, at ${sample.sampledAt}, is 10 or more minutes old`,
            { ...seat, sampledAt: sample.sampledAt });
        }
        if (unit === "percent") {
          if (sample.usedPercentage == null) {
            return unreadable("context_sample_unavailable", "the sample has no percentage", seat);
          }
          observed = {
            value: sample.usedPercentage,
            notes: {
              observedPercent: sample.usedPercentage,
              contextWindowSize: sample.contextWindowSize,
            },
          };
        } else {
          if (sample.usedTokens == null) {
            // compact-plan's fallback is percent; here the operator asked for a
            // token count, so an unknown window is honest insufficiency.
            return unreadable("context_window_unknown", "the sample has no token count or window size",
              { ...seat, usedPercentage: sample.usedPercentage });
          }
          observed = {
            value: sample.usedTokens,
            notes: {
              observedTokens: sample.usedTokens,
              contextWindowSize: sample.contextWindowSize,
            },
          };
        }
        }
      }
      if (observed.value < threshold) {
        return {
          action: "skip",
          reason: "context_usage_below_threshold",
          notes: {
            ...observed.notes,
            ...(unit === "bytes"
              ? { thresholdBytes: threshold }
              : { threshold, unit }),
          },
        };
      }
      if (job.requiresJobId && !job.requiredReceiptSatisfied) {
        return {
          action: "skip",
          reason: job.requiredReceiptDeferred
            ? "required_watchdog_receipt_not_yet_eligible"
            : "required_watchdog_receipt_missing",
          notes: {
            requiresJobId: job.requiresJobId,
            occupantGeneration: job.occupantGeneration,
          },
        };
      }

      const observedLabel = unit === "bytes"
        ? `${observed.value} transcript bytes`
        : unit === "tokens"
          ? `${observed.value} sampled context tokens`
          : unit === "compactions"
            ? `${observed.value} observed own compactions since this occupant's launch`
            : unit === "floor"
              ? `${observed.value} tokens in the first context reading after the latest compaction`
              : `${observed.value}% of the seat's context window`;
      const reason =
        `${observedLabel} crossed the ${threshold}-${unit === "bytes" ? "byte" : unit === "compactions" ? "compaction" : unit === "floor" ? "token floor" : unit} threshold ` +
        `for occupant ${job.occupantGeneration}.`;
      const cond = compactionUnit && job.compactionCondition?.status === "known" ? job.compactionCondition : null;
      return {
        action: "send",
        target: job.target,
        message: (job.message ?? `Context usage threshold crossed for ${job.target.session}. ${reason}`) +
          (cond ? compactionFacts(job, unit === "floor", cond) : ""),
        notes: {
          reason,
          ...observed.notes,
          ...(unit === "bytes"
            ? { thresholdBytes: threshold }
            : compactionUnit
              ? { threshold, unit }
              : { threshold, unit, sampledAt: job.contextUsageSample?.sampledAt ?? null }),
          occupantGeneration: job.occupantGeneration,
        },
        // Once per occupant launch: banked only after the delivery, like the unreadable notice's receipt.
        ...(compactionUnit && cond ? { conditionReceipt: compactionReceipt } : {}),
      };
    },
  };
}

export const contextUsageThresholdPolicy = makeContextUsageThresholdPolicy();
