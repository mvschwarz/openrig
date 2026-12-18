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
      stopped INTEGER NOT NULL DEFAULT 0 CHECK (stopped IN (0, 1)),
      next_position INTEGER NOT NULL DEFAULT 0 CHECK (next_position >= 0)
    );
    CREATE TABLE queue_answer_questions (
      question_id TEXT PRIMARY KEY REFERENCES queue_items(qitem_id) ON DELETE CASCADE,
      conversation_key TEXT NOT NULL REFERENCES queue_answer_conversations(conversation_key) ON DELETE CASCADE,
      position INTEGER NOT NULL CHECK (position >= 0),
      confirmed_answer_id TEXT,
      offered_attention_id TEXT,
      confirmed_attention_id TEXT,
      answer_transition_id INTEGER,
      answer_resolution_start INTEGER CHECK (answer_resolution_start >= 0),
      answer_resolution_end INTEGER CHECK (answer_resolution_end >= answer_resolution_start),
      CHECK ((answer_transition_id IS NULL) = (answer_resolution_start IS NULL)),
      CHECK ((answer_transition_id IS NULL) = (answer_resolution_end IS NULL)),
      UNIQUE (conversation_key, position)
    );
    CREATE TABLE queue_answer_offers (
      answer_id TEXT PRIMARY KEY,
      question_id TEXT NOT NULL REFERENCES queue_answer_questions(question_id) ON DELETE CASCADE
    );
  `,
};
