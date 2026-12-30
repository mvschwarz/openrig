import type { Migration } from "../migrate.js";

/** Slack ask settlement, at daemon start, lists the asks whose owner notification was posted or marked
 *  (`QueueTransitionLog.postedHumanAskIds`). Without an index that read scans every transition, live and archived,
 *  and matches each note's text: with hundreds of thousands of transitions it holds the event loop for seconds at
 *  every start. These indexes list only the transitions whose note is a Slack owner notification, so the read covers
 *  those alone. Keep the WHERE byte-identical to SLACK_OWNER_NOTICE_NOTE in queue-transition-log.ts. */
export const queueTransitionsSlackOwnerNoticeIndexSchema: Migration = {
  name: "239_queue_transitions_slack_owner_notice_index.sql",
  sql: `
    CREATE INDEX IF NOT EXISTS idx_queue_transitions_slack_owner_notice ON queue_transitions(qitem_id)
      WHERE transition_note LIKE 'slack-owner-notification-%';
    CREATE INDEX IF NOT EXISTS idx_queue_transitions_archive_slack_owner_notice ON queue_transitions_archive(qitem_id)
      WHERE transition_note LIKE 'slack-owner-notification-%';
  `,
};
