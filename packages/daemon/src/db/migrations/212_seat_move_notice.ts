import type { Migration } from "../migrate.js";

// #4420: the id of the queue row a seat move made to tell the destination about the in-progress rows it moved, so a
// retry of the move reports that row and makes no other. Its own migration, so a database that already ran 210 gets it.
export const seatMoveNoticeSchema: Migration = {
  name: "212_seat_move_notice.sql",
  sql: `
    ALTER TABLE seat_move_attempts ADD COLUMN notice_qitem_id TEXT;
  `,
};
