import type { Migration } from "../migrate.js";

export const queueTransitionWriterRuntimeSchema: Migration = {
  name: "205_queue_transition_writer_runtime.sql",
  sql: `
    ALTER TABLE queue_transitions ADD COLUMN writer_runtime TEXT;
    ALTER TABLE queue_transitions_archive ADD COLUMN writer_runtime TEXT;
  `,
};
