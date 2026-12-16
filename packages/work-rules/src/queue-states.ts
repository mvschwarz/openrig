// A queue item's states, and the sets the rules read them through. Core's daemon re-exports these from its queue
// repository, so there is one list.

export const QUEUE_STATES = [
  "pending",
  "in-progress",
  "done",
  "blocked",
  "failed",
  "denied",
  "canceled",
  "handed-off",
] as const;
export type QueueState = (typeof QUEUE_STATES)[number];

/** OPR.0.4.6.FS-1 (W2 P1): the queue's terminal state set, named ONCE. The
 *  archiver (queue-retention.ts) AND the inline closure guards all consume
 *  THIS predicate, so a future terminal-state addition can never silently
 *  diverge the archiver from the queue (arch D3-REFINEMENT P1; widen-never-sibling).
 *  `['done','handed-off']` is the full terminal set — workflow step closures exit
 *  `handoff -> state=handed-off`, the highest-volume terminal class. The `satisfies`
 *  clause is the compile guard: removing a state from QUEUE_STATES fails here. */
export const TERMINAL_QUEUE_STATES = ["done", "handed-off"] as const satisfies readonly QueueState[];

export function isTerminalState(state: string): boolean {
  return (TERMINAL_QUEUE_STATES as readonly string[]).includes(state);
}

/** #4345: the states a cross-host handoff keeps when the source was set to one while the forward was out. */
export const HANDOFF_KEPT_STATES = ["canceled", "failed", "denied"] as const satisfies readonly QueueState[];
export function isHandoffKeptState(state: string): state is (typeof HANDOFF_KEPT_STATES)[number] {
  return (HANDOFF_KEPT_STATES as readonly string[]).includes(state);
}

/** 0.5.1-53 — the ACTIVE (still-progressing) states. A blocker is "live" iff active; any other
 *  state (done/handed-off/canceled/denied/failed) means the block will never lift. This is DISTINCT
 *  from the archiver's TERMINAL_QUEUE_STATES (done/handed-off) — a narrower concept — so it is named
 *  separately and derived from QUEUE_STATES (the `satisfies` guard fails if a state is removed). */
export const ACTIVE_QUEUE_STATES = ["pending", "in-progress", "blocked"] as const satisfies readonly QueueState[];
export function isBlockerLive(state: string): boolean {
  return (ACTIVE_QUEUE_STATES as readonly string[]).includes(state);
}

/** The closed states a change back to an open one must acknowledge as a reopen. */
export const REOPEN_GUARDED_STATES = ["done", "canceled", "handed-off"] as const satisfies readonly QueueState[];
