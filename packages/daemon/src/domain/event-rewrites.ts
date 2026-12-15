/** A count of in-place rewrites and removals of stored events (queue erasure rewrites a payload or removes a row by seq).
 *  Readers that reuse what they read from a node's newest events (AgentActivityStore's window memo) include it in their
 *  key: such a change can leave the window's row count and end seqs as they were. An append moves the window's newest
 *  end, so it needs no note; retention doesn't prune agent.activity (PRUNABLE_EVENT_TYPES). */
let rewrites = 0;

/** Called by every path that updates an event's payload or deletes an event inside the retained history. */
export function noteEventsRewritten(): void {
  rewrites += 1;
}

export function eventsRewriteCount(): number {
  return rewrites;
}
