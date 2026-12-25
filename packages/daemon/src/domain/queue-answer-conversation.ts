import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { QueueRepositoryError, isBlockerLive, type QueueCreateInput, type QueueRepository } from "./queue-repository.js";
import type { PersistedEvent } from "./types.js";

export type AnswerConversation = { id: string; position: number };
export type AnswerConversationCaller = { id: string; principal: string; caller: string };
export type AnswerConversationFollowUp = { qitemId: string; followUp: "recorded" | "unconfirmed" };
type Question = { question_id: string; position: number; confirmed_answer_id: string | null;
  offered_attention_id: string | null; confirmed_attention_id: string | null };

function keyOf({ id, principal, caller }: AnswerConversationCaller): string {
  return createHash("sha256").update(JSON.stringify([principal, caller, id])).digest("hex");
}

function refused(message: string): never {
  throw new QueueRepositoryError("answer_conversation_refused", message);
}

function conversationId(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.trim() === "." || value.trim() === "..") {
    return refused("An answer conversation needs a non-blank, addressable id (not '.' or '..').");
  }
  return value.trim();
}

/** Validate at the HTTP/domain boundary, before the queue create can have an effect. */
export function parseAnswerConversation(value: unknown): AnswerConversation | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || !("id" in value) || typeof value.id !== "string" || !value.id.trim()
    || !("position" in value) || typeof value.position !== "number" || !Number.isSafeInteger(value.position) || value.position < 0) {
    return refused("answerConversation needs a non-blank id and a non-negative integer position.");
  }
  return { id: conversationId(value.id), position: value.position };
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
  const cursor = db.prepare<[string], { next_position: number }>("SELECT next_position FROM queue_answer_conversations WHERE conversation_key = ?").get(key);
  if (conversation.position !== cursor?.next_position) return refused("Append questions at positions 0, 1, 2, ...; an existing position keeps its question.");
  db.prepare("INSERT INTO queue_answer_questions (question_id, conversation_key, position) VALUES (?, ?, ?)").run(questionId, key, conversation.position);
  db.prepare("UPDATE queue_answer_conversations SET next_position = next_position + 1 WHERE conversation_key = ?").run(key);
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
    this.owner = { ...owner, id: conversationId(owner.id) };
    this.key = keyOf(this.owner);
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

  confirm(answerIds: readonly string[], attentionIds: readonly string[] = []): void {
    this.db.transaction(() => this.confirmWithinTransaction(answerIds, attentionIds))();
    if (answerIds.length || attentionIds.length) this.repo.notifyAnswerConversationChanged(this.key);
  }

  private confirmWithinTransaction(answerIds: readonly string[], attentionIds: readonly string[]): void {
    this.record();
    for (const answerId of answerIds) {
      const result = this.db.prepare(`UPDATE queue_answer_questions SET confirmed_answer_id = ?
        WHERE conversation_key = ? AND question_id IN (SELECT question_id FROM queue_answer_offers WHERE answer_id = ?)`)
        .run(answerId, this.key, answerId);
      if (!result.changes) refused("Confirm only an answerId previously returned by this conversation.");
    }
    this.confirmAttention(attentionIds);
  }

  private confirmAttention(attentionIds: readonly string[]): void {
    for (const attentionId of attentionIds) {
      const question = this.questions().find(row => row.offered_attention_id === attentionId || row.confirmed_attention_id === attentionId);
      if (question?.confirmed_attention_id === attentionId) continue;
      const item = question ? this.repo.getById(question.question_id) : null;
      const closing = item ? this.repo.closingTransition(item.qitemId, item.state) : null;
      if (!question || !item || isBlockerLive(item.state) || !closing
        || attentionId !== this.attentionId(item.qitemId, closing.transitionId)) refused("Acknowledge only a final non-answer returned by this conversation.");
      this.db.prepare("UPDATE queue_answer_questions SET confirmed_attention_id = ? WHERE question_id = ?")
        .run(attentionId, question.question_id);
    }
  }

  private attentionId(questionId: string, transitionId: number): string {
    return createHash("sha256").update(JSON.stringify(["attention", this.key, questionId, transitionId])).digest("hex");
  }

  acceptsEvent(event: PersistedEvent): boolean {
    if (event.type === "queue.answer_conversation_stopped" || event.type === "queue.answer_conversation_changed") return event.conversationKey === this.key;
    return "qitemId" in event && typeof event.qitemId === "string"
      && !!this.db.prepare("SELECT 1 FROM queue_answer_questions WHERE conversation_key = ? AND question_id = ?").get(this.key, event.qitemId);
  }

  next() {
    const conversationId = this.owner.id;
    if (this.record().stopped) return { conversationId, outcome: "stopped" as const };
    const question = this.questions().find(row => row.confirmed_answer_id === null && row.confirmed_attention_id === null);
    if (!question) return { conversationId, outcome: "empty" as const };
    const item = this.repo.getById(question.question_id);
    if (!item) return { conversationId, outcome: "attention" as const, qitemId: question.question_id };
    const closing = this.repo.closingTransition(item.qitemId, item.state);
    const resolution = closing ? this.repo.conversationAnswerResolution(item, closing) : null;
    if (item.state === "done" && item.closureReason === "no-follow-on" && resolution?.trim() && closing && !item.contentErasedAt) {
      const answerId = createHash("sha256").update(JSON.stringify([item.qitemId, closing.transitionId])).digest("hex");
      this.db.prepare("INSERT OR IGNORE INTO queue_answer_offers (answer_id, question_id) VALUES (?, ?)").run(answerId, item.qitemId);
      return { conversationId, outcome: "answer" as const, answerId, item: { ...item, resolution } };
    }
    if (!isBlockerLive(item.state) && closing) {
      const attentionId = this.attentionId(item.qitemId, closing.transitionId);
      this.db.prepare("UPDATE queue_answer_questions SET offered_attention_id = ? WHERE question_id = ?").run(attentionId, item.qitemId);
      return { conversationId, outcome: "attention" as const, attentionId, item };
    }
    return { conversationId, outcome: item.state === "pending" || item.state === "in-progress" ? "waiting" as const : "attention" as const, item };
  }

  stop(input: { recipient?: string; confirmedAnswerIds: readonly string[]; confirmedAttentionIds: readonly string[] }) {
    return this.repo.stopAnswerConversation(this.key, this.owner, input.recipient,
      () => this.confirmWithinTransaction(input.confirmedAnswerIds, input.confirmedAttentionIds));
  }
}
