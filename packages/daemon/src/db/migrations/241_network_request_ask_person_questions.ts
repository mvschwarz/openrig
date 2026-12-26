import type { Migration } from "../migrate.js";

/** A network request that asks this seat's own person (askPerson: no destination; the hub routes it to that person): its
 *  questions with options (human_questions, JSON) and the tags its caller gave it (forward_tags, JSON), sent on its create and on every retry of
 *  that create. Both are kept as they were recorded; a retry that brings others is another request. NULL on every other
 *  request, and on rows written before these columns. */
export const networkRequestAskPersonQuestionsSchema: Migration = {
  name: "241_network_request_ask_person_questions.sql",
  sql: `
    ALTER TABLE network_requests ADD COLUMN human_questions TEXT;
    ALTER TABLE network_requests ADD COLUMN forward_tags TEXT;
  `,
};
