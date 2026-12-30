// S10 — deterministic thread ROUTING over the thread↔seat map. The four enumerated classes
// (proof contract), each a pure lookup — zero inference:
//   1. NEW conversation      — a fresh root posts un-threaded, then the map opens (thread_ts =
//                              the posted root's ts). A person's top-level message also opens
//                              one, its own ts as the root (inbound.ts), so the reply and later
//                              updates land under it.
//   2. EXISTING thread       — reply carries thread_ts, map hit (open) → EXACTLY the mapped seat.
//   3. CLOSED thread         — map hit (closed) → STILL exactly the mapped seat (closure is
//                              conversation state, never a routing black hole).
//   4. UNMAPPED / human-initiated — thread_ts with no mapping, or a top-level channel message
//                              (no thread_ts): the ORCHESTRATOR's unrouted-signal row — the
//                              configured inbound destination with the unrouted-signal tag.
//                              Never dropped, never guessed at a seat. A top-level message in a
//                              channel the channel map routes (an `inbound` seat or a rig's
//                              representative) goes there instead, tagged channel-routed.

import type { SlackEvent } from "./inbound.js";
import type { ThreadSeatMap } from "./thread-seat-map.js";
import { isOpenRigSender } from "../../../lib/pane-envelope.js";
import { isDirectMessageChannel } from "./direct-messages.js";
import { slackMicros } from "./state-store.js";

/** The daemon's own `…@system` actors, by exact name. Not the suffix: a rig may be named `system`, and its seats
 *  (`worker@system`) are real readers of their own threads. */
const OPENRIG_SYSTEM_ACTORS: ReadonlySet<string> = new Set([
  "daemon@system", "watchdog@system", "stuck-sweep@system", "wake-ladder@system", "queue@system",
  "claim@system", "outbox@system", "model-monitor@system", "slack-gateway@system",
]);

/** OpenRig's own machinery (the daemon, a subsystem actor such as `system:health`, or one of its `@system` actors): it
 *  posts, such as a wake escalation's or a health finding's alert, but no seat behind it reads a reply. */
function isOpenRigMachinery(seat: string): boolean {
  return isOpenRigSender(seat) || OPENRIG_SYSTEM_ACTORS.has(seat);
}

/** Who reads a person's reply in a thread recorded for `seat` in `channel`. A thread OpenRig's machinery posted goes where
 *  a person's top-level message in its channel goes (the channel's inbound seat or its rig's representative, else the
 *  orchestrator slot); every other thread is exactly its seat's. Inbound routing and a reply-to update's thread choice
 *  share this, so the seat a reply reaches can answer in the same thread. */
export function makeThreadReader(opts: {
  unroutedDestination: string;
  resolveChannelDestination?: (channel: string | undefined) => string | null;
}): (seat: string, channel: string | undefined) => string {
  return (seat, channel) =>
    isOpenRigMachinery(seat) ? opts.resolveChannelDestination?.(channel) ?? opts.unroutedDestination : seat;
}

export interface InboundRoute {
  destination: string;
  tags: string[];
  /** Exact human-gate qitem this thread was opened for. Absent on unmapped traffic. */
  correlationQitemId?: string;
  /** The thread a reply arrived in when its superseded root no longer correlates to the gate, when it's in a thread
   *  with more than one open question, or when it's an unknown thread in a person's DM. */
  arrivalThread?: { threadTs: string; channel: string };
  /** #871: the open questions a typed reply in this thread could answer, when there's more than one: the reply answers
   *  none of them, and reaches the agent with them named. */
  openQuestions?: string[];
  /** The routing class that fired — receipts per class ride the row tags + logs. `thread-question`: a question posted into
   *  this thread is the one open question here, so the reply is its answer. */
  routeClass: "existing-thread" | "closed-thread" | "unmapped-thread" | "human-initiated" | "thread-question";
}

const BASE_TAGS = ["founder-slack", "inbound"];

export function makeThreadRouteResolver(opts: {
  map: ThreadSeatMap;
  /** The orchestrator slot for unrouted signals (first-class config: inboundDestination). */
  unroutedDestination: string;
  /** Where a person's top-level message in this channel goes, or null for the orchestrator slot
   *  (channel-map.ts resolveInboundChannelDestination). Absent: every such message goes there. */
  resolveChannelDestination?: (channel: string | undefined) => string | null;
  /** #871: whether an item is a question still waiting on a person (a decision to them, or an item parked on them). Absent:
   *  replies bind to the thread's root only, as before. */
  openAsk?: (qitemId: string) => boolean;
  log?: (msg: string) => void;
}): (ev: SlackEvent & { thread_ts?: string }) => InboundRoute {
  const log = opts.log ?? (() => {});
  const readerOf = makeThreadReader(opts);
  // #871: a click on a message inside a thread (`block_actions`, `ts` = the clicked message) belongs to that message's own
  // item, which a question posted into a thread a person chose isn't the thread's: never the root's item, and never the
  // newest question there. It answers only while that message is in the item's current thread (as only the newest root
  // answers a gate, #96). A message OpenRig has no record of answers nothing.
  const clickedMessage = (ev: SlackEvent): InboundRoute => {
    const channel = ev.channel ?? "";
    const part = ev.ts ? opts.map.partOf(ev.ts, channel) : null;
    if (!part) {
      log(`inbound click on ts=${ev.ts} in thread ${ev.thread_ts}: not a message OpenRig recorded, so it answers nothing`);
      return { destination: opts.unroutedDestination, tags: [...BASE_TAGS, "unrouted-signal"], routeClass: "unmapped-thread" };
    }
    const where = opts.map.currentThreadOf(part.conversationId);
    const current = !where || (where.threadTs === part.threadTs && where.channel === channel);
    const destination = readerOf(part.seat, channel);
    log(`inbound click on ts=${ev.ts} (posted for ${part.conversationId}) -> ${destination}${current ? "" : ", not its current thread: no answer"}`);
    return { destination, tags: [...BASE_TAGS, "thread", `reply-to:${part.conversationId}`],
      ...(current ? { correlationQitemId: part.conversationId } : {}), routeClass: "existing-thread" };
  };
  // #871: a typed reply in a thread where OpenRig posted another item's question (a question in the thread a person chose).
  // Those questions and the root's own, still open and posted before the reply, are what it could answer. Exactly one, and
  // it's one of those questions: the reply answers it, as a reply in its own thread would. More than one: it answers none,
  // and reaches the agent with them named and its thread recorded (so the agent's answer comes back here). Null: none of
  // those questions is open, so the root decides, as before.
  // A thread with no root (in a person's DM) has no `conversationId`.
  const threadQuestion = (ev: SlackEvent, threadTs: string, mapping: { channel: string; conversationId?: string }, rootAnswers: boolean, rootDestination: string): InboundRoute | null => {
    const replied = slackMicros(ev.ts);
    if (!opts.openAsk || replied === null) return null;
    const root = mapping.conversationId;
    const asks = opts.map.othersPostedInThread(threadTs, mapping.channel, root ?? "").filter((a) => {
      const posted = slackMicros(a.firstMessageTs);
      if (posted === null || posted >= replied) return false; // written before the question posted: not its answer
      const where = opts.map.currentThreadOf(a.conversationId);
      return where?.threadTs === threadTs && where.channel === mapping.channel && opts.openAsk!(a.conversationId);
    });
    if (asks.length === 0) return null;
    const rootOpen = rootAnswers && root !== undefined && opts.openAsk(root);
    if (asks.length === 1 && !rootOpen) {
      const ask = asks[0]!;
      const destination = readerOf(ask.seat, mapping.channel);
      log(`inbound routed thread_ts=${threadTs} -> ${destination} (the one open question here: ${ask.conversationId})`);
      return { destination, tags: [...BASE_TAGS, "thread", `reply-to:${ask.conversationId}`], correlationQitemId: ask.conversationId, routeClass: "thread-question" };
    }
    const openQuestions = [...(rootOpen && root ? [root] : []), ...asks.map((a) => a.conversationId)];
    const seats = new Set([...(rootOpen ? [rootDestination] : []), ...asks.map((a) => readerOf(a.seat, mapping.channel))]);
    const destination = seats.size === 1 ? [...seats][0]! : rootDestination;
    log(`inbound thread_ts=${threadTs} -> ${destination}: ${openQuestions.length} open questions here (${openQuestions.join(", ")}), so it answers none`);
    return { destination, tags: [...BASE_TAGS, "thread", ...(root ? [`reply-to:${root}`] : []), "open-questions"],
      arrivalThread: { threadTs, channel: mapping.channel }, openQuestions, routeClass: "existing-thread" };
  };
  return (ev) => {
    if (ev.type === "block_actions") return clickedMessage(ev);
    const threadTs = (ev as { thread_ts?: string }).thread_ts;
    if (threadTs) {
      // A root is its channel's: a ts is unique only within a channel.
      const mapping = opts.map.resolveByThread(threadTs, ev.channel);
      // #899 — a reaction names its message by channel and timestamp, and a timestamp is unique only
      // within a channel, so a reaction on another channel's message is not on this ask. A root minted
      // from a person's own message is no ask OpenRig posted, so a reaction on it isn't one either.
      const sameMessage = ev.type !== "reaction_added" || (mapping !== null && mapping.channel === ev.channel && mapping.origin !== "person");
      if (ev.type === "reaction_added" && !(mapping && sameMessage)) {
        // #899 — a reaction on a message OpenRig posted into a thread for an ask (a long ask's reply
        // part, a later notification, an ask posted into another thread) reaches that ask's own seat.
        // A person's reply in the thread was not posted by OpenRig, so a reaction on it stays ignored.
        const part = opts.map.partOf(threadTs, ev.channel ?? "");
        if (part) {
          const destination = readerOf(part.seat, ev.channel);
          log(`inbound reaction on ts=${threadTs} (posted for ${part.conversationId}) -> ${destination}`);
          return {
            destination,
            tags: [...BASE_TAGS, "thread", `reply-to:${part.conversationId}`],
            correlationQitemId: part.conversationId,
            routeClass: "existing-thread",
          };
        }
      }
      if (mapping && sameMessage) {
        // FOUNDER ROOT INVARIANT (2026-08-27): the map stores the bare local seat because the
        // queue row's source_session is bare inside one instance — the seat routes as stored.
        // (The interim self-host localizer from the L2 first pass was deleted with the root
        // stamping; historical triple rows are the operator adoption's one-time cleanup.)
        const routeClass = mapping.state === "closed" ? "closed-thread" : "existing-thread";
        // #96: once an update shares a root, its owner's next decision posts a fresh root. A reply
        // still arriving in the OLDER root lands on the seat as a message but answers nothing:
        // only the conversation's newest root correlates to its current human gate.
        const newest = opts.map.resolveByConversation(mapping.conversationId);
        const current = !newest || (newest.threadTs === threadTs && newest.channel === mapping.channel);
        const destination = readerOf(mapping.seat, mapping.channel);
        if (ev.type !== "reaction_added") {
          const bound = threadQuestion(ev, threadTs, mapping, current, destination);
          if (bound) return bound;
        }
        const via = destination === mapping.seat ? "" : `, posted by ${mapping.seat}: its channel's reader`;
        log(`inbound routed thread_ts=${threadTs} -> ${destination} (${routeClass}${via}${current ? "" : ", superseded root: no gate correlation"})`);
        return {
          destination,
          tags: [...BASE_TAGS, "thread", `reply-to:${mapping.conversationId}`],
          ...(current ? { correlationQitemId: mapping.conversationId } : { arrivalThread: { threadTs, channel: mapping.channel } }),
          routeClass,
        };
      }
      // #871: in a person's DM, a typed reply here can answer a question OpenRig posted into this thread, as under a root.
      const dm = ev.type !== "reaction_added" && ev.channel && isDirectMessageChannel(ev.channel) ? ev.channel : null;
      if (dm) {
        const bound = threadQuestion(ev, threadTs, { channel: dm }, false, opts.unroutedDestination);
        if (bound) return bound;
      }
      // #899 — a reaction on a message that isn't an ask is ignored by its caller, not sent here.
      if (ev.type !== "reaction_added") log(`inbound UNMAPPED thread_ts=${threadTs} -> unrouted-signal to ${opts.unroutedDestination} (never dropped, never guessed)`);
      // #871: in a person's DM, the thread is still recorded with the item, so an answer to it goes back to that DM.
      const dmArrival = dm ? { arrivalThread: { threadTs, channel: dm } } : {};
      return { destination: opts.unroutedDestination, tags: [...BASE_TAGS, "unrouted-signal"], ...dmArrival, routeClass: "unmapped-thread" };
    }
    const channelDestination = opts.resolveChannelDestination?.(ev.channel) ?? null;
    if (channelDestination) {
      log(`inbound human-initiated in channel ${ev.channel} -> channel-routed to ${channelDestination}`);
      return { destination: channelDestination, tags: [...BASE_TAGS, "channel-routed"], routeClass: "human-initiated" };
    }
    log(`inbound human-initiated (no thread_ts) -> unrouted-signal to ${opts.unroutedDestination}`);
    return { destination: opts.unroutedDestination, tags: [...BASE_TAGS, "unrouted-signal"], routeClass: "human-initiated" };
  };
}
