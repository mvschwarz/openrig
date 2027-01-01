import { deriveDisplayActivity, type ArbitratedSeatState } from "../activity-taxonomy.js";

/** Display metadata only, on the existing installation identities refresh. */
export const SEAT_STATE_REFRESH_MS = 60_000;
export interface ConnectedSeatObservation {
  stopped: boolean;
  activity: ArbitratedSeatState | null;
}
export interface SeatStateFacts {
  version: 1;
  observedAt: string;
  state: "unknown" | "stopped";
  activity: "working" | "idle" | "needs-input" | "unknown";
  prompt: { reason: "selection_prompt" | "permission_prompt" | "hook_trust_gate"; observedAt: string } | null;
  usageLimit: { observedAt: string; resetsAt: string | null } | null;
}
export type ConnectedSeatReport = SeatStateFacts & { connection: string; keyHash: string };
const timestamp = (value: unknown): string | null => typeof value === "string" && value.length <= 40
  && Number.isFinite(Date.parse(value)) && Date.parse(value) > 0 ? new Date(value).toISOString() : null;

/** Copy the canonical served state, never a pane, menu or provider error. Unknown evidence cannot clear a held fact. */
export function connectedSeatFacts(observation: ConnectedSeatObservation, now: Date): SeatStateFacts | null {
  const facts: SeatStateFacts = { version: 1, observedAt: now.toISOString(), state: observation.stopped ? "stopped" : "unknown",
    activity: "unknown", prompt: null, usageLimit: null };
  if (observation.stopped) return facts;
  const state = observation.activity;
  if (!state) return null;
  // A recognized prompt can coexist with an unread restored limit. It cannot turn unknown activity into a limit clear.
  if (state.activity === "unknown" && !state.usageLimit) return null;
  facts.activity = deriveDisplayActivity(state.activity, state.needsInput);
  if (state.usageLimit) {
    const observedAt = timestamp(state.usageLimit.observedAt), resetsAt = timestamp(state.usageLimit.resetsAt);
    if (!observedAt || (state.usageLimit.resetsAt !== null && !resetsAt)) return null;
    // Keep a held limit even after its stated reset. Only the canonical oracle can clear it.
    facts.usageLimit = { observedAt, resetsAt };
  }
  const reason = state.needsInput.reason, observedAt = timestamp(state.needsInputEvidence?.observedAt);
  // The oracle's default zero means unknown. A draft or unreadable frame is not an observed clear.
  if (!observedAt || (state.needsInput.count > 0
    && reason !== "selection_prompt" && reason !== "permission_prompt" && reason !== "hook_trust_gate")) return null;
  if (state.needsInput.count > 0
    && (reason === "selection_prompt" || reason === "permission_prompt" || reason === "hook_trust_gate")) {
    // The limit's own selection menu isn't a second question. Real permission/trust prompts still lead.
    if (!facts.usageLimit || reason !== "selection_prompt") facts.prompt = { reason, observedAt };
  }
  // A null prompt authorizes a clear: preserve its source ordering, even if activity was read later.
  // This may leave an old complete observation stale; a getter must never manufacture fresh recovery.
  if (!facts.prompt) {
    facts.observedAt = observedAt;
    // The complete wire report cannot contain a limit beyond its five-minute source skew bound.
    if (facts.usageLimit && Date.parse(facts.usageLimit.observedAt) > Date.parse(observedAt) + 300_000) return null;
  }
  if (facts.usageLimit && !facts.prompt) facts.activity = "unknown";
  if (!facts.usageLimit && facts.activity === "unknown") return null;
  return facts;
}
