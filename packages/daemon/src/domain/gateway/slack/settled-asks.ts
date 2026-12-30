// Edit the posted primary, never re-render an old ask from its mutable queue body.
// Queue receipts are the durable backlog; successful edits alone get an edited receipt.
import { humanAnswerId, type QueueRepository } from "../../queue-repository.js";
import type { QueueTransition } from "../../queue-transition-log.js";
import { keptHandoffRecordOf } from "../../queue-erasure.js";
import { createHash } from "node:crypto";
import { resolveRegisteredHumanAddress } from "../human-registry.js";
import { callWebApi, type FetchImpl, type WebApiResult } from "./slack-api.js";
import { budgetLeft, HISTORY, REPLIES, MethodBackoff, newRecoveryBudget } from "./recovery-budget.js";
import { parsePostedStamp } from "./thread-seat-map.js";
import { TYPED_REPLY_HINT, CHANNEL_REPLY_HINT, HUMAN_REQUIRED_REPLY_HINT, QUESTION_BLOCK_PREFIX, SLACK_SECTION_CAP, SLACK_TEXT_CAP, recommendationLabel, escapeSlackText, redactSecrets } from "./message.js";
import { chosenAnswers, type HumanAnswers, type HumanQuestion } from "@openrig/work-rules/human-questions";
import { askedAgainUnanswered } from "./queue-access.js";

const UPDATE = "chat.update";
const EDITED = "slack-ask-settled";
const RATE_LIMIT = "slack-ask-edit-rate-limit";
/** The posted message itself is gone or can never be edited by us: recorded, so a restart doesn't ask Slack again. */
const UNAVAILABLE = "slack-ask-settle-unavailable";
// cant_update_message means our token didn't author the message, which a token change can repair, so it isn't here.
const goneErrors = new Set(["message_not_found", "thread_not_found", "original message unavailable"]);
const STATUS_BLOCK = "or-settled";
const permanentErrors = new Set(["missing_scope", "not_in_channel", "channel_not_found", "is_archived",
  "cant_update_message", "invalid_blocks", "msg_too_long", "message_not_found", "thread_not_found", "original message unavailable"]);
const hints = new Set([TYPED_REPLY_HINT, CHANNEL_REPLY_HINT, HUMAN_REQUIRED_REPLY_HINT]);
const terminal = new Set(["done", "canceled", "denied", "failed", "handed-off"]);
const field = (note: string, key: string) => note.split(/\s+/).find((part) => part.startsWith(`${key}=`))?.slice(key.length + 1);
type Block = { type?: string; block_id?: string; elements?: Array<{ text?: string }>; [key: string]: unknown };

/** Remove only our answer controls, retaining authored content and reconciliation identity. */
function handledMessage(message: { text: string; blocks: Block[] }, status: string) {
  let text = message.text;
  const previousStatus = message.blocks.find((b) => b.block_id === STATUS_BLOCK)?.elements?.[0]?.text;
  if (previousStatus && text.startsWith(previousStatus + "\n")) text = text.slice(previousStatus.length + 1);
  const blocks = message.blocks.flatMap((block): Block[] => {
    if (block.block_id === STATUS_BLOCK) return [];
    if (block.type === "actions" && block.block_id?.startsWith(QUESTION_BLOCK_PREFIX)) {
      // The labels remain history after their controls disappear, as in the resolved-notice render.
      const buttons = block.elements as unknown as Array<{ text?: { text?: string }; style?: string }>;
      return [{ type: "section", text: { type: "plain_text", text: buttons.map((b) => `• ${recommendationLabel(b.text?.text ?? "", b.style === "primary")}`).join("\n") } }];
    }
    const hint = block.type === "context" && block.elements?.length === 1 ? block.elements[0]?.text : undefined;
    if (!hint || !hints.has(hint)) return [block];
    // This generated hint's last occurrence, never a matching sentence earlier in the brief.
    const at = text.lastIndexOf("\n" + hint);
    if (at >= 0) text = text.slice(0, at) + text.slice(at + hint.length + 1);
    return [];
  });
  // The status and the original fallback each fit alone; together they can exceed what Slack accepts (msg_too_long).
  // The status stays whole and the original is shortened, never inside a code point, an escaped entity or a <link>.
  if (status.length + 1 + text.length > SLACK_TEXT_CAP) {
    let kept = "";
    for (const character of text) {
      if (status.length + 1 + kept.length + character.length >= SLACK_TEXT_CAP) break;
      kept += character;
    }
    text = kept.replace(/&[^&;\s]*$/, "").replace(/<[^<>]*$/, "") + "…";
  }
  // plain_text, as the settled labels below are: a chosen label's `*`, `_` or `~` shows as written, not as styling.
  return { text: status + "\n" + text,
    blocks: [{ type: "context", block_id: STATUS_BLOCK, elements: [{ type: "plain_text", text: status }] }, ...blocks] };
}

/** What an episode's card may name (C8). The answers are the item's, and a re-park's click writes over an earlier park's,
 *  so only the latest episode names anything. After an earlier episode, an answer counts only when this one recorded it:
 *  a click by its human-answer-recorded note, as recordHumanAnswer reads "this park". Typed words carry no note, and
 *  they're stored only under a question with no answer yet, so they count only while no earlier episode was answered. */
function episodeChoices(questions: readonly HumanQuestion[], answers: HumanAnswers, episode: QueueTransition,
  transitions: QueueTransition[]): Array<string | null> {
  const episodes = transitions.filter((t) => t.ownerNotificationKind === "human-required");
  if (episodes.at(-1)?.transitionId !== episode.transitionId) return [];
  if (episodes.length === 1) return chosenAnswers(questions, answers);
  const answeredBefore = transitions.some((t) => t.transitionId < episode.transitionId && t.ownerNotificationKind === "human-decision-resolved");
  const recorded = new Set(transitions.filter((t) => t.transitionId > episode.transitionId).map((t) => t.transitionNote));
  return chosenAnswers(questions, Object.fromEntries(Object.entries(answers).filter(([questionId, answer]) => typeof answer === "string"
    ? recorded.has(`human-answer-recorded: ${JSON.stringify({ questionId, optionId: answer })}`) : !answeredBefore)));
}

/** An answered card names what was chosen (C8); a typed reply's words stay in the thread, so the card says only that.
 *  Each label is redacted as the question card's inert() redacts it; statusLine escapes the whole line. */
function answeredLine(chosen: ReadonlyArray<string | null>): string {
  if (!chosen.length) return "Answered";
  return chosen.every((c) => c === null) ? "Answered with a typed reply"
    : `Answered: ${chosen.map((c) => c === null ? "a typed reply" : redactSecrets(c)).join("; ")}`;
}

/** resolution: the row's recorded resolution, shown once it has closed (redacted and folded like the note). */
function statusLine(t: QueueTransition, label?: string, chosen: ReadonlyArray<string | null> = [], resolution?: string | null): string {
  const what = label ?? (t.closureReason === "denied" ? "Denied"
    : t.ownerNotificationKind === "human-decision-resolved" ? answeredLine(chosen) : t.state === "done" ? "Done"
    : t.state === "canceled" ? "Canceled" : terminal.has(t.state) ? t.state : "Handled");
  const note = redactSecrets((t.transitionNote ?? "").replace(/\s+/g, " ")).slice(0, 1000);
  const said = resolution ? redactSecrets(resolution.replace(/\s+/g, " ").trim()).slice(0, 1000) : "";
  const text = [what, t.ts, `by ${t.actorSession}`, note, said && said !== note ? `Resolution: ${said}` : ""].filter(Boolean).join(" · ");
  const escaped = escapeSlackText(text);
  if (escaped.length <= SLACK_SECTION_CAP) return escaped;
  // The context text object has the same limit. Keep escaped entities and
  // Unicode code points intact when budgeting the final wire string.
  let prefix = "";
  for (const character of text) {
    const piece = escapeSlackText(character);
    if (prefix.length + piece.length >= SLACK_SECTION_CAP) break;
    prefix += piece;
  }
  return prefix + "…";
}

export class SlackAskSettlement {
  private readonly pending = new Map<string, number>();
  private readonly failures = new Map<string, number>();
  private readonly unavailable = new Set<string>();
  private readonly backoff = new MethodBackoff();
  private budget = newRecoveryBudget(Date.now());
  private readonly controller = new AbortController();
  private unsubscribe?: () => void;
  private timer?: ReturnType<typeof setTimeout>;
  private running = false;
  private stopped = true;
  private lastFailure: string | null = null;

  constructor(private readonly opts: { queue: QueueRepository; token: string; fetchImpl?: FetchImpl; log: (message: string) => void }) {}

  start(): void {
    this.stopped = false;
    this.unsubscribe = this.opts.queue.subscribeChanges((id) => this.enqueue(id));
    for (const id of this.opts.queue.transitionLog.postedHumanAskIds()) {
      for (const transition of this.opts.queue.transitionLog.listForQitem(id)) {
        const note = transition.transitionNote ?? "";
        if (!note.startsWith(RATE_LIMIT + " ")) continue;
        const method = field(note, "method");
        const until = Number(field(note, "retry_at"));
        if (method && Number.isFinite(until)) this.backoff.hold(method, until);
      }
      this.enqueue(id);
    }
  }

  stop(): void {
    this.stopped = true;
    this.unsubscribe?.();
    if (this.timer) clearTimeout(this.timer);
    this.controller.abort();
  }

  status() { return { pending: this.pending.size, lastFailure: this.lastFailure }; }

  private enqueue(id: string): void {
    if (this.stopped) return;
    if (!this.pending.has(id)) this.pending.set(id, 0);
    if (!this.running && !this.timer) this.schedule(0);
  }

  private schedule(ms: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => { this.timer = undefined; void this.pump(); }, Math.max(0, ms));
    this.timer.unref?.();
  }

  private async pump(): Promise<void> {
    this.running = true;
    try {
      while (!this.stopped && this.pending.size) {
        const now = Date.now();
        if (now >= this.budget.deadline) this.budget = newRecoveryBudget(now);
        if (!budgetLeft(this.budget, now)) { this.schedule(this.budget.deadline - now); return; }
        const next = [...this.pending].find(([, at]) => at <= now);
        if (!next) { this.schedule(Math.min(...this.pending.values()) - now); return; }
        const id = next[0];
        const wait = await this.settleOne(id);
        if (wait === null) this.pending.delete(id);
        else { this.pending.delete(id); this.pending.set(id, Date.now() + wait); }
      }
    } catch (error) {
      this.lastFailure = `settlement retained: ${(error as Error).message}`;
      this.opts.log(this.lastFailure);
      this.schedule(30_000);
    } finally { this.running = false; }
  }

  private async api(method: string, body: Record<string, unknown>): Promise<WebApiResult> {
    this.budget.calls++;
    const fetchImpl: FetchImpl = (url, init) => (this.opts.fetchImpl ?? fetch)(url, { ...init,
      signal: init?.signal ? AbortSignal.any([init.signal, this.controller.signal]) : this.controller.signal });
    return callWebApi(method, this.opts.token, body, fetchImpl, Math.max(1, this.budget.deadline - Date.now()),
      method === HISTORY || method === REPLIES ? "get-query" : "json-post");
  }

  private failed(id: string, key: string, method: string, result: WebApiResult): number {
    this.lastFailure = `${id}: ${method} not done (${result.error ?? result.status})`;
    this.opts.log(`slack ask settlement retained: ${this.lastFailure}`);
    if (permanentErrors.has(result.error ?? "")) {
      this.unavailable.add(key);
      // Scope, membership, the token or a rendering fault can be fixed, so those are asked again after a restart; a gone message can't.
      if (goneErrors.has(result.error ?? "")) {
        try {
          this.opts.queue.update({ qitemId: id, actorSession: "daemon@kernel",
            transitionNote: `${UNAVAILABLE}${key.slice(EDITED.length)} error=${(result.error ?? "").replace(/\s+/g, "_")}` });
        } catch (error) {
          this.opts.log(`slack ask settlement: couldn't record ${id} as unavailable (${(error as Error).message}); skipped until restart`);
        }
      }
      return 0;
    }
    const count = (this.failures.get(key) ?? 0) + 1;
    this.failures.set(key, count);
    const wait = Math.max(Math.min(30_000 * 2 ** Math.min(count - 1, 7), 3_600_000), (result.retryAfterSeconds ?? 0) * 1000);
    if (result.status === 429) {
      const until = Date.now() + wait;
      this.backoff.hold(method, until);
      this.opts.queue.update({ qitemId: id, actorSession: "daemon@kernel",
        transitionNote: `${RATE_LIMIT} method=${method} retry_at=${until}` });
    }
    return wait;
  }

  private desired(id: string, episode: QueueTransition, recipient: string, transitions: QueueTransition[]) {
    const item = this.opts.queue.getById(id);
    if (!item) return undefined;
    // A cross-host handoff's delivery record is the daemon's note on the row, not the closer's decision: it never names who settled the ask.
    const after = transitions.filter((t) => t.transitionId > episode.transitionId && !keptHandoffRecordOf(t) && ![
      "slack-posted ", "slack-owner-notification-posted ", EDITED + " ", RATE_LIMIT + " ", UNAVAILABLE + " ",
    ].some((prefix) => (t.transitionNote ?? "").startsWith(prefix)));
    const chosen = episodeChoices(item.humanQuestions ?? [], item.humanAnswers ?? {}, episode, transitions);
    // Resolution belongs to the current terminal-state run, including notes while it stays closed.
    // An earlier card must not borrow a later episode's answer.
    let currentStateEntry: QueueTransition | undefined;
    for (const t of after) {
      if (t.state !== item.state) currentStateEntry = undefined;
      else currentStateEntry ??= t;
    }
    const make = (t: QueueTransition, label?: string) => {
      // A closed row's recorded resolution shows on its card. The revision leaves it out, so a card settled before the
      // resolution was shown isn't edited again (settlement revisits every posted ask at start).
      const resolution = terminal.has(t.state) && terminal.has(item.state) && currentStateEntry !== undefined && t.transitionId >= currentStateEntry.transitionId ? item.resolution : null;
      const status = statusLine(t, label, chosen, resolution);
      return { status, revision: createHash("sha256").update(statusLine(t, label, chosen)).digest("hex").slice(0, 24) };
    };
    const registry = this.opts.queue.humanRegistry();
    const samePerson = (address: string | null) => address === recipient || (registry.ok &&
      resolveRegisteredHumanAddress(recipient, registry.entities) !== null &&
      resolveRegisteredHumanAddress(address, registry.entities) === resolveRegisteredHumanAddress(recipient, registry.entities));
    const exit = after.find((t) => terminal.has(t.state) || t.ownerNotificationKind === "human-decision-resolved"
      || (episode.state === "blocked" && t.state !== "blocked"));
    const replacement = after.find((t) => t.ownerNotificationKind === "human-required");
    // A park on the same person that asks again what this episode asked, unanswered, is the same ask asked again, not
    // handled (#4400), judged as the reminder judges it. A resume with no wake can carry an answer from elsewhere (the
    // pane), so it stays "Handled"; a close or an answer still names what happened; a park on someone else still says the
    // work moved on.
    const index = (t: QueueTransition) => transitions.findIndex((x) => x.transitionId === t.transitionId);
    if (replacement) {
      // A resume can precede a recorded answer or close. That ends the earlier episode even if the row is
      // subsequently reopened and parked again; the first non-blocked transition alone cannot decide this.
      const settled = after.find((t) => t.transitionId < replacement.transitionId
        && (terminal.has(t.state) || t.ownerNotificationKind === "human-decision-resolved"));
      if (settled) return make(settled);
      // A returned typed answer is its own row, even if the later close or resume was interrupted.
      // Name its recorded person and time; the resume is not the answer.
      const typedAnswer = this.opts.queue.getById(episode.state === "blocked"
        ? humanAnswerId(id, id + ":" + episode.transitionId) : humanAnswerId(id));
      if (typedAnswer) return make({ ...replacement, ts: typedAnswer.tsCreated,
        actorSession: typedAnswer.sourceSession, transitionNote: null }, "Answered with a typed reply");
      const sameRecipient = samePerson(replacement.closureTarget ?? null);
      const askedAgain = sameRecipient && askedAgainUnanswered(id, transitions, index(episode), index(replacement), {
        isPerson: (actor) => registry.ok && resolveRegisteredHumanAddress(actor, registry.entities) !== null,
        hasAnswerRow: (answerId) => Boolean(this.opts.queue.getById(answerId)) });
      return exit && exit.transitionId < replacement.transitionId && !askedAgain ? make(exit)
        : make(replacement, sameRecipient ? "Asked again" : "Handled");
    }
    // A row parked on this person and moved by any reroute that leaves it parked at an agent's seat (a seat move, a
    // network binding's carry, a manual fallback, a node removal or a pod shrink) still asks them the same question, and
    // their answer still resumes it there: that move settles nothing, and what ends the park does (below). A reroute
    // while the row wasn't parked, or one that left it with a person, moved the work on.
    // A person as the queue reads one: a reserved human seat (human@kernel) as well as a registered person.
    const toAgent = !this.opts.queue.isPersonAddress(item.destinationSession);
    const rerouted = after.find((t) => (t.transitionNote ?? "").startsWith("fallback-routed:")
      && !(episode.state === "blocked" && t.state === "blocked" && toAgent));
    if (rerouted) return make(rerouted, "Handled");
    if (terminal.has(item.state)) {
      const latest = after.filter((t) => t.state === item.state).at(-1);
      return latest ? make(latest) : undefined;
    }
    if (episode.state === "pending" && samePerson(item.destinationSession)) {
      const reopened = after.filter((t) => (t.transitionNote ?? "").startsWith("reopen acknowledged:")).at(-1);
      if (reopened) {
        const answered = this.opts.queue.getHumanAnswer(id, recipient) ?? this.opts.queue.committedAnswerFromAnother(id, recipient);
        return make(reopened, answered ? "Open again · Earlier answer retained" : "Open again · Reply in this thread to answer");
      }
    }
    // A reopened work row does not reopen the older park it already left. A new human park has its own episode above.
    if (exit) return make(exit);
    if (episode.state === "blocked" && item.state === "blocked" && registry.ok && !samePerson(item.blockedOn)) {
      const moved = after.at(-1);
      if (moved) return make(moved, "Handled");
    }
    return undefined;
  }

  /** null = no remaining edits; 0 = next primary; positive = retained retry. */
  private async settleOne(id: string): Promise<number | null> {
    if (!this.opts.queue.db.prepare("SELECT 1 FROM queue_items WHERE qitem_id = ?").get(id)) return null;
    const transitions = this.opts.queue.transitionLog.listForQitem(id);
    for (const receipt of transitions) {
      const note = receipt.transitionNote ?? "";
      if (!note.startsWith("slack-owner-notification-posted ") || field(note, "kind") !== "human-required" || field(note, "digest")) continue;
      const key = field(note, "notification_key");
      const episode = transitions.find((t) => `${id}:${t.transitionId}` === key);
      if (!episode) continue;
      const messageTs = field(note, "message_ts");
      const stamp = transitions.filter((t) => t.transitionId < receipt.transitionId)
        .map((t) => parsePostedStamp(t.transitionNote ?? ""))
        .filter((s) => s !== null && s.messageTs === messageTs && s.origin === "posted").at(-1);
      if (!stamp) continue; // No authoritative channel/timestamp: never guess a replacement post.
      const edited = `${EDITED} notification_key=${key} channel=${stamp.channel} message_ts=${messageTs}`;
      if (this.unavailable.has(edited)) continue;
      // Recorded as gone for this exact message; a new post of the episode has its own message_ts and is tried.
      const gone = `${UNAVAILABLE} notification_key=${key} channel=${stamp.channel} message_ts=${messageTs} `;
      if (transitions.some((t) => t.transitionNote?.startsWith(gone))) continue;
      const desired = this.desired(id, episode, stamp.human, transitions);
      if (!desired) continue;
      const lastAck = transitions.filter((t) => t.transitionNote === edited || t.transitionNote?.startsWith(edited + " ")).at(-1);
      if (lastAck && field(lastAck.transitionNote!, "revision") === desired.revision) continue;
      if (this.budget.calls + 2 > 4) return Math.max(1, this.budget.deadline - Date.now());
      const method = stamp.messageTs === stamp.threadTs ? HISTORY : REPLIES;
      const held = Math.max(this.backoff.waitMs(method, Date.now()), this.backoff.waitMs(UPDATE, Date.now()));
      if (held) return held;
      // Exact original message, including on an upgrade with only the old posted stamps.
      const read = await this.api(method, { channel: stamp.channel, limit: 1, inclusive: true,
        ...(method === HISTORY ? { latest: messageTs } : { ts: stamp.threadTs, oldest: messageTs }) });
      if (this.stopped) return null;
      if (!read.ok) return this.failed(id, edited, method, read);
      this.budget.entries++;
      const message = (Array.isArray(read.json.messages) ? read.json.messages : []).find((m) => m?.ts === messageTs);
      if (!message || typeof message.text !== "string" || !Array.isArray(message.blocks)) {
        return this.failed(id, edited, method, { ...read, error: "original message unavailable" });
      }
      if (!budgetLeft(this.budget, Date.now())) return 0;
      // A queue change during the read may add information; derive again before writing.
      const current = this.desired(id, episode, stamp.human, this.opts.queue.transitionLog.listForQitem(id));
      if (!current || this.stopped) return null;
      const update = await this.api(UPDATE, { channel: stamp.channel, ts: messageTs, ...handledMessage(message, current.status) });
      if (this.stopped) return null;
      if (!update.ok) return this.failed(id, edited, UPDATE, update);
      if (update.json.ts !== messageTs || update.json.channel !== stamp.channel) {
        return this.failed(id, edited, UPDATE, { ...update, error: "update acknowledgement did not name the requested message" });
      }
      const afterUpdate = this.desired(id, episode, stamp.human, this.opts.queue.transitionLog.listForQitem(id));
      if (afterUpdate?.revision !== current.revision) return 0; // The write landed for an obsolete state; reconcile it again.
      this.failures.delete(edited);
      this.opts.queue.update({ qitemId: id, actorSession: "daemon@kernel", transitionNote: `${edited} revision=${current.revision}` });
      return 0;
    }
    return null;
  }
}
