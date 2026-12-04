import type { Migration } from "../migrate.js";

// #1933 follow-up (OPR.0.7.29.1): a person's deliberate clear of a held row's own park-generated timer. One row per
// clear, keyed on the clear's own same-state transition, beside the append-only history like queue_transition_wakes:
// the arm and fire records stay as they were, and every reader of the row's current wake treats an arm with a later
// retirement as ended (current-park-arm.ts). job_effect records what the clear did to the timer's job: stopped (only
// this row held it), detached (another row's attachment keeps it running) or already_ended (it had fired or stopped).
export const queueParkWakeRetirementsSchema: Migration = {
  name: "208_queue_park_wake_retirements.sql",
  sql: `
    CREATE TABLE queue_park_wake_retirements (
      transition_id        INTEGER PRIMARY KEY,
      qitem_id             TEXT NOT NULL,
      armed_transition_id  INTEGER NOT NULL,
      wake_ref             TEXT NOT NULL,
      job_effect           TEXT NOT NULL CHECK (job_effect IN ('stopped', 'detached', 'already_ended'))
    );
    CREATE INDEX idx_queue_park_wake_retirements_qitem
      ON queue_park_wake_retirements (qitem_id, transition_id);
  `,
};
