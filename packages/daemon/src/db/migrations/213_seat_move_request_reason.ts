import type { Migration } from "../migrate.js";

// #4420: a seat move now records its reason only as a digest, so erasing the moved rows leaves no copy of it. A move
// recorded before that kept the reason as written in its request; this removes it there. A retry of such a move
// compares the rest of its request.
export const seatMoveRequestReasonSchema: Migration = {
  name: "213_seat_move_request_reason.sql",
  sql: `
    UPDATE seat_move_attempts SET request_json = json_remove(request_json, '$.reason')
     WHERE json_valid(request_json) AND json_type(request_json, '$.reason') IS NOT NULL;
  `,
};
