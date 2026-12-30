import type { ReapEligibility } from "./seat-reaper-eligibility.js";
import type { StopSeatResult } from "./seat-lifecycle-service.js";

export type SeatReapedEvent = {
  readonly type: "seat.reaped";
  readonly phase: "decision" | "capture" | "effect" | "terminal";
  readonly passId: string;
  readonly timestampMs: number;
  readonly reason: "idle_reap" | "work_done";
  readonly operator: "daemon:seat-reaper";
  readonly rigId?: string;
  readonly rigName?: string;
  readonly nodeId?: string;
  readonly sessionName?: string;
  readonly decision?: string;
  readonly idleMinutes?: number;
  readonly thresholdMinutes?: number;
  /** An on_demand seat's sleep after its work (reason work_done): its quiet window, in seconds. */
  readonly onDemand?: true;
  readonly quietSeconds?: number;
  /** What the stop was checked against. `workspace: "not_checked"` for an on_demand seat (the workspace check doesn't apply);
   *  `optedIn` is whether its rig is in opt_in_rigs (an on_demand seat's needn't be). */
  readonly eligibility?: ReapEligibility["snapshot"] & { readonly workspace: "clean" | "not_checked"; readonly protectedRig: false; readonly optedIn: boolean; readonly deliveryLease: true };
  readonly sessionId?: string;
  readonly resumeToken?: string;
  readonly resumeType?: string;
  readonly result?: StopSeatResult;
  readonly stopPhase?: string;
  readonly budgetConsumed?: boolean;
  readonly attentionRequired?: boolean;
};
