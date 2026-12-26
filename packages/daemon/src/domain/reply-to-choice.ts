// #96 — the durable record of where a --reply-to update posts. It is written on the row
// ONCE, before the first post, so every retry, reconcile scan and --verify read the same
// choice instead of re-deriving it after the referenced item or its root may have changed.
//
// #2990 — a reply arriving in a superseded Slack root records that thread separately
// from gate correlation. An update answering the reply returns there, while only the
// conversation's newest root can answer its human gate. The same actor/provenance rule
// as the reply-to choice protects this in-process record.

const REPLY_TO_CHOICE_PREFIX = "slack-reply-to-choice";
export const SLACK_ARRIVAL_THREAD_PREFIX = "slack-arrival-thread";

/** The only actor whose choice note is trusted: an agent can append any transition note, so
 *  a note from anyone else must never steer where the update posts. */
export const REPLY_TO_CHOICE_ACTOR = "daemon@kernel";

/** How far a reply-to chain is followed back to the item that owns a root when the choice is made. */
export const REPLY_TO_CHAIN_LIMIT = 32;

/** Fallbacks named by the queue item that blocked threading. */
export type ReplyToQitemFallbackReason =
  | "root-missing" // the referenced conversation never posted a root
  | "reference-has-live-gate" // a reply in that thread could still answer a human decision
  | "chain-too-long"; // the walk back through earlier threaded updates hit its bound

/** Fallbacks named by the Slack root that could not be reused. */
export type ReplyToRootFallbackReason =
  | "root-closed"
  | "root-other-human" // the root was addressed to a different human
  | "root-other-seat" // the root belongs to another agent seat: a reply there would reach that seat
  | "root-other-channel" // the root lives in a channel other than the one this update posts to
  | "direct-message"; // #871: a reply to a top-level message in the person's DM posts top level there, not in a thread

export type ReplyToFallback =
  | { kind: "fallback"; reason: ReplyToQitemFallbackReason; qitemId: string }
  | { kind: "fallback"; reason: ReplyToRootFallbackReason; threadTs: string };

/** `channel` (#192): the channel the choice was made for, recorded only when a channel map is
 *  configured. Every retry posts there; a record without it resolves the channel as before. */
export type ReplyToChoice = ({ kind: "thread"; threadTs: string } | ReplyToFallback) & { channel?: string };

const QITEM_REASONS: readonly string[] = ["root-missing", "reference-has-live-gate", "chain-too-long"] satisfies ReplyToQitemFallbackReason[];
const ROOT_REASONS: readonly string[] = ["root-closed", "root-other-human", "root-other-seat", "root-other-channel", "direct-message"] satisfies ReplyToRootFallbackReason[];

export function formatReplyToChoice(choice: ReplyToChoice): string {
  const channel = choice.channel ? ` channel=${choice.channel}` : "";
  if (choice.kind === "thread") return `${REPLY_TO_CHOICE_PREFIX} kind=thread thread_ts=${choice.threadTs}${channel}`;
  return "qitemId" in choice
    ? `${REPLY_TO_CHOICE_PREFIX} kind=fallback reason=${choice.reason} qitem=${choice.qitemId}${channel}`
    : `${REPLY_TO_CHOICE_PREFIX} kind=fallback reason=${choice.reason} thread_ts=${choice.threadTs}${channel}`;
}

/** Parse a choice note (null when the note is not one). Callers check the actor. */
export function parseReplyToChoice(note: string): ReplyToChoice | null {
  if (!note.startsWith(REPLY_TO_CHOICE_PREFIX + " ")) return null;
  const fields = new Map<string, string>();
  for (const token of note.slice(REPLY_TO_CHOICE_PREFIX.length + 1).split(/\s+/)) {
    const eq = token.indexOf("=");
    if (eq > 0) fields.set(token.slice(0, eq), token.slice(eq + 1));
  }
  const kind = fields.get("kind");
  const reason = fields.get("reason") ?? "";
  const threadTs = fields.get("thread_ts");
  const qitemId = fields.get("qitem");
  const channel = fields.get("channel");
  const at = channel ? { channel } : {};
  if (kind === "thread" && threadTs) return { kind: "thread", threadTs, ...at };
  if (kind === "fallback" && qitemId && QITEM_REASONS.includes(reason)) {
    return { kind: "fallback", reason: reason as ReplyToQitemFallbackReason, qitemId, ...at };
  }
  if (kind === "fallback" && threadTs && ROOT_REASONS.includes(reason)) {
    return { kind: "fallback", reason: reason as ReplyToRootFallbackReason, threadTs, ...at };
  }
  return null;
}

export function formatArrivalThread(arrival: { threadTs: string; channel: string }): string {
  return `${SLACK_ARRIVAL_THREAD_PREFIX} thread_ts=${arrival.threadTs} channel=${arrival.channel}`;
}

/** Parse an arrival-thread note (null when the note is not one). Callers check the actor. */
export function parseArrivalThread(note: string): { threadTs: string; channel: string } | null {
  if (!note.startsWith(SLACK_ARRIVAL_THREAD_PREFIX + " ")) return null;
  const fields = new Map<string, string>();
  for (const token of note.slice(SLACK_ARRIVAL_THREAD_PREFIX.length + 1).split(/\s+/)) {
    const eq = token.indexOf("=");
    if (eq > 0) fields.set(token.slice(0, eq), token.slice(eq + 1));
  }
  const threadTs = fields.get("thread_ts");
  const channel = fields.get("channel");
  return threadTs && channel ? { threadTs, channel } : null;
}

/** #2234: where Slack actually put a --reply-to update that its choice threaded. The thread's root was gone, so Slack posted
 *  the update as a new top-level message. Recorded after the post by the same actor, and read only for the receipt: retries and
 *  reconciliation keep the recorded choice. */
const REPLY_TO_PLACEMENT_PREFIX = "slack-reply-to-placement";

export function formatReplyToThreadMissing(threadTs: string): string {
  return `${REPLY_TO_PLACEMENT_PREFIX} reason=thread-missing thread_ts=${threadTs}`;
}

/** The missing thread a placement note names, or null when the note is not one. Callers check the actor. */
export function parseReplyToThreadMissing(note: string): string | null {
  const match = new RegExp(`^${REPLY_TO_PLACEMENT_PREFIX} reason=thread-missing thread_ts=(\\S+)$`).exec(note);
  return match ? match[1]! : null;
}

/** The human-readable fallback line the verify result carries. */
export function describeReplyToFallback(choice: ReplyToFallback): string {
  if ("threadTs" in choice && choice.reason === "direct-message") {
    return `direct-message (in the person's DM, answering its top-level message ${choice.threadTs} in the main conversation)`;
  }
  return "qitemId" in choice ? `${choice.reason} (qitem ${choice.qitemId})` : `${choice.reason} (thread ${choice.threadTs})`;
}
