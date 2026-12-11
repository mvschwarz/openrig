import type { Migration } from "../migrate.js";

/** Additive only: existing questions and their single-question waits are unchanged. */
export const queueAnswerConversationsSchema: Migration = {
  name: "225_queue_answer_conversations.sql",
  sql: `
    CREATE TABLE queue_answer_conversations (
      conversation_key TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      principal TEXT NOT NULL,
      caller TEXT NOT NULL,
      stopped INTEGER NOT NULL DEFAULT 0 CHECK (stopped IN (0, 1))
    );
    CREATE TABLE queue_answer_questions (
      question_id TEXT PRIMARY KEY REFERENCES queue_items(qitem_id) ON DELETE CASCADE,
      conversation_key TEXT NOT NULL REFERENCES queue_answer_conversations(conversation_key) ON DELETE CASCADE,
      position INTEGER NOT NULL CHECK (position >= 0),
      offered_answer_id TEXT,
      confirmed_answer_id TEXT,
      UNIQUE (conversation_key, position)
    );
  `,
};
