import type { Migration } from "../migrate.js";

/** One row for each time OpenRig decided whether to start an agent's turn on its own (wake-decision.ts): what decided
 *  it, about what, the verdict, and, once the route answered, what the route said happened. Before this, each wake path
 *  kept its own partial memory (a row's last nudge result, ladder markers, watchdog history, a prunable delivery
 *  event), so every pass re-decided without knowing it had already tried.
 *
 *  `attempt_key` is the idempotency key: the same decider, subject and evidence give the same key, so the newest row
 *  for a key is what the decision reads (idx_wake_attempts_key). `enforced` records whether the verdict acted or was
 *  only recorded beside the decider's own checks. `seen_at` is the agent's own later action (its claim), kept apart from the
 *  route's receipt: an accepted wake never reads as seen. Nothing writes `seen_at` yet: it is reserved for the agent's claim.
 *  `outbox_id` is indexed for the hook bridge's settlement of a deposit by its entry. `hub_connection_id` names the same agent to a network hub, for
 *  a seat bound to one. `transport_attempt_id` is the transport's own attempt id on its delivery evidence, joining the two
 *  records of one send. `route` is the route that carried the attempt (AttemptRoute in wake-records.ts). */
export const wakeAttemptsSchema: Migration = {
  name: "233_wake_attempts.sql",
  sql: `
    CREATE TABLE IF NOT EXISTS wake_attempts (
      attempt_id TEXT PRIMARY KEY,
      attempt_key TEXT NOT NULL,
      node_id TEXT NOT NULL,
      generation TEXT,
      session_name TEXT NOT NULL,
      hub_connection_id TEXT,
      decider TEXT NOT NULL,
      subject TEXT NOT NULL,
      kind TEXT NOT NULL,
      policy_version TEXT NOT NULL,
      route TEXT,
      verdict TEXT NOT NULL CHECK (verdict IN ('deliver', 'hold', 'defer', 'skip')),
      reason TEXT NOT NULL,
      hold_id TEXT,
      enforced INTEGER NOT NULL DEFAULT 0 CHECK (enforced IN (0, 1)),
      fact TEXT,
      reporter TEXT,
      render_verified INTEGER,
      outbox_id TEXT,
      transport_attempt_id TEXT,
      decided_at TEXT NOT NULL,
      completed_at TEXT,
      seen_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_wake_attempts_key ON wake_attempts(attempt_key, decided_at DESC);
    CREATE INDEX IF NOT EXISTS idx_wake_attempts_node ON wake_attempts(node_id, decided_at DESC);
    CREATE INDEX IF NOT EXISTS idx_wake_attempts_decided ON wake_attempts(decided_at);
    CREATE INDEX IF NOT EXISTS idx_wake_attempts_outbox ON wake_attempts(outbox_id) WHERE outbox_id IS NOT NULL;
  `,
};
