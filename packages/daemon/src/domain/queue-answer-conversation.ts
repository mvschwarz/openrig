import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { QueueRepositoryError, type QueueCreateInput, type QueueRepository } from "./queue-repository.js";

export type AnswerConversation = { id: string; position: number };
export type AnswerConversationCaller = { id: string; principal: string; caller: string };
export type AnswerConversationFollowUp = { qitemId: string; followUp: "recorded" | "unconfirmed" };
type Question = { question_id: string; position: number; offered_answer_id: string | null; confirmed_answer_id: string | null };

function keyOf({ id, principal, caller }: AnswerConversationCaller): string {
  return createHash("sha256").update(JSON.stringify([principal, caller, id])).digest("hex");
}

function refused(message: string): never {
  throw new QueueRepositoryError("answer_conversation_refused", message);
}

/** Validate at the HTTP/domain boundary, before the queue create can have an effect. */
export function parseAnswerConversation(value: unknown): AnswerConversation | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || !("id" in value) || typeof value.id !== "string" || !value.id.trim()
    || !("position" in value) || typeof value.position !== "number" || !Number.isSafeInteger(value.position) || value.position < 0) {
    return refused("answerConversation needs a non-blank id and a non-negative integer position.");
  }
  return { id: value.id, position: value.position };
}

/** Runs inside the queue create transaction: a question and its membership cannot separate. */
export function registerAnswerQuestion(db: Database.Database, questionId: string, input: QueueCreateInput): boolean {
  const conversation = parseAnswerConversation(input.answerConversation);
  if (!conversation) return false;
  if (input.identityProvenance !== "principal:v1" || !input.identityPrincipal) return refused("An authenticated local caller must own the conversation.");
  const owner = { id: conversation.id, principal: input.identityPrincipal, caller: input.sourceSession };
  const key = keyOf(owner);
  db.prepare(`INSERT OR IGNORE INTO queue_answer_conversations (conversation_key, conversation_id, principal, caller) VALUES (?, ?, ?, ?)`)
    .run(key, owner.id, owner.principal, owner.caller);
  const count = db.prepare<[string], { count: number }>("SELECT COUNT(*) AS count FROM queue_answer_questions WHERE conversation_key = ?").get(key)?.count ?? 0;
  if (conversation.position !== count) return refused("Append questions at positions 0, 1, 2, ...; an existing position keeps its question.");
  db.prepare("INSERT INTO queue_answer_questions (question_id, conversation_key, position) VALUES (?, ?, ?)").run(questionId, key, conversation.position);
  const stopped = db.prepare<[string], { stopped: number }>("SELECT stopped FROM queue_answer_conversations WHERE conversation_key = ?").get(key)?.stopped === 1;
  if (stopped) db.prepare("UPDATE queue_late_answers SET stopped = 1 WHERE question_id = ?").run(questionId);
  return stopped;
}

/** A create retry may neither move a question nor silently join an existing question to a new conversation. */
export function checkAnswerQuestionRetry(db: Database.Database, questionId: string, input: QueueCreateInput): void {
  if (!input.answerConversation) return;
  const conversation = parseAnswerConversation(input.answerConversation);
  if (!conversation || !input.identityPrincipal || input.identityProvenance !== "principal:v1") return refused("An authenticated local caller must own the conversation.");
  const key = keyOf({ id: conversation.id, principal: input.identityPrincipal, caller: input.sourceSession });
  if (!db.prepare("SELECT 1 FROM queue_answer_questions WHERE question_id = ? AND conversation_key = ? AND position = ?")
    .get(questionId, key, conversation.position)) return refused("An existing question keeps its original conversation and position.");
}

export function answerQuestionMembership(db: Database.Database, questionId: string): AnswerConversation | undefined {
  return db.prepare<[string], AnswerConversation>(`SELECT c.conversation_id AS id, q.position FROM queue_answer_questions q
    JOIN queue_answer_conversations c USING (conversation_key) WHERE q.question_id = ?`).get(questionId);
}

/** Durable membership and explicit receipts, shared by all HTTP requests for this principal and seat. */
export class QueueAnswerConversation {
  private readonly key: string;
  constructor(private readonly repo: QueueRepository, private readonly owner: AnswerConversationCaller) {
    this.key = keyOf(owner);
  }

  private get db() { return this.repo.db; }
  private record() {
    const row = this.db.prepare<[string], { stopped: number }>("SELECT stopped FROM queue_answer_conversations WHERE conversation_key = ?").get(this.key);
    if (!row) throw new QueueRepositoryError("qitem_not_found", "No answer conversation for this caller.");
    return row;
  }
  private questions() {
    return this.db.prepare<[string], Question>("SELECT * FROM queue_answer_questions WHERE conversation_key = ? ORDER BY position").all(this.key);
  }

  confirm(answerIds: readonly string[]): void {
    this.db.transaction(() => {
      this.record();
      for (const answerId of answerIds) {
        const result = this.db.prepare(`UPDATE queue_answer_questions SET confirmed_answer_id = ?
          WHERE conversation_key = ? AND offered_answer_id = ?`).run(answerId, this.key, answerId);
        if (!result.changes) refused("Confirm only an answerId previously returned by this conversation.");
      }
    })();
  }

  next() {
    const conversationId = this.owner.id;
    if (this.record().stopped) return { conversationId, outcome: "stopped" as const };
    const question = this.questions().find(row => row.confirmed_answer_id === null);
    if (!question) return { conversationId, outcome: "empty" as const };
    const item = this.repo.getById(question.question_id);
    if (!item) return { conversationId, outcome: "attention" as const, qitemId: question.question_id };
    const closing = this.repo.closingTransition(item.qitemId, item.state);
    const late = this.repo.lateAnswerStatus(item);
    if (item.state === "done" && item.closureReason === "no-follow-on" && item.resolution?.trim() && closing
      && !item.contentErasedAt && (!late || late.hasAnswer)) {
      const answerId = createHash("sha256").update(JSON.stringify([item.qitemId, closing.transitionId])).digest("hex");
      this.db.prepare("UPDATE queue_answer_questions SET offered_answer_id = ? WHERE question_id = ?").run(answerId, item.qitemId);
      return { conversationId, outcome: "answer" as const, answerId, item };
    }
    return { conversationId, outcome: item.state === "pending" || item.state === "in-progress" ? "waiting" as const : "attention" as const, item };
  }

  stop(recipient?: string) {
    // Record the whole stop intent before attempting any delivery. A concurrent create sees stopped=1 and is armed
    // in its own transaction too. An eventual answer uses the existing late-answer reconciliation and stable ids.
    const questions = this.db.transaction(() => {
      this.record();
      this.db.prepare("UPDATE queue_answer_conversations SET stopped = 1 WHERE conversation_key = ?").run(this.key);
      const remaining = this.questions().filter(row => row.confirmed_answer_id === null);
      for (const row of remaining) this.db.prepare(`UPDATE queue_late_answers SET stopped = 1
        WHERE question_id = ? AND principal = ? AND recipient = ?`).run(row.question_id, this.owner.principal, recipient ?? "");
      return remaining;
    })();
    return questions.flatMap<AnswerConversationFollowUp>(row => {
      const item = this.repo.getById(row.question_id);
      if (!item || !this.repo.lateAnswerStatus(item)) return [];
      try {
        this.repo.stopLateAnswerWait(row.question_id, this.owner.caller, this.owner.principal, recipient ?? "");
        return [{ qitemId: row.question_id, followUp: "recorded" as const }];
      } catch {
        return [{ qitemId: row.question_id, followUp: "unconfirmed" as const }];
      }
    });
  }
}
