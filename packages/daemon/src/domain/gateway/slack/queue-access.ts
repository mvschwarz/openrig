// S10 — the IN-PROCESS queue port for the gateway subsystem. Successor to the retired CLI
// queue-bridge (which shelled out to `rig queue` from the relay's separate process): in-daemon
// there is no process boundary, so fleet access is a direct QueueRepository read/write. The
// SELECTION SEMANTICS consume the single structured OWNER classification written with the
// queue transition. Tags and destination spellings are not a second alert classifier.
//   - reads are unbounded (the B5 lesson: a default limit silently truncates a large backlog).

import { createHash } from "node:crypto";
import { ANSWER_NOT_RETURNED_PREFIX, humanAnswerId, isTerminalState, type QueueRepository, type QueueItem as RepoQueueItem } from "../../queue-repository.js";
import { loadHumanRegistry, registeredPeople, resolveRegisteredHumanAddress, type LoadResult, type HumanFragment } from "../human-registry.js";
import { sharedChannelAddresses } from "../participants.js";
import { SLACK_ANSWER_LINE_PREFIX, SLACK_ATTACHMENTS_HEADINGS, SLACK_ATTACHMENTS_TAG_PREFIX } from "./inbound.js";
import type { HumanAnswers, HumanQuestion } from "@openrig/work-rules/human-questions";
import type { RelayAnswerWrite, RelayJournal, RelayedAnswerReceipt } from "../../relayed-answers.js";
import { ownerNotificationLevelAtLeast, type OwnerNotificationLevel, type QueueTransition } from "../../queue-transition-log.js";

/** The narrow projection the slack path consumes (shape-compatible with the retired bridge's
 *  QueueItem so message construction and tests carry over). */
export interface QueueItem {
  qitemId: string;
  destinationSession?: string | null;
  sourceSession?: string | null;
  tags?: string[] | null;
  state?: string | null;
  tier?: string | null;
  humanIntent?: "decision" | "update" | null;
  humanDetail?: string | null;
  replyTo?: string | null;
  humanQuestions?: HumanQuestion[] | null;
  humanAnswers?: HumanAnswers | null;
  relayedAnswers?: RelayJournal;
  /** Posted into a registered shared channel (0.7.3): nobody there can answer, so its questions show as text. */
  sharedChannel?: boolean;
  summary?: string | null;
  body?: string | null;
  evidenceRef?: string | null;
  /** The shared roots evidenceRef's writer may read, recorded with it; absent for a writer with no root grant. */
  evidenceRefRoots?: string[];
  notificationKey?: string | null;
  ownerNotificationKind?: string | null;
  ownerNotificationLevel?: OwnerNotificationLevel | null;
  /** #4401: owed to its person although its sender closed it first (message.ts QitemLike.closedNotice). */
  closedNotice?: { by: string; at: string; resolution: string | null } | null;
  /** #4400: the same unanswered question asked again of the same person (message.ts QitemLike.reminder). */
  reminder?: { askedAt: string } | null;
}

/** How far back a sender's close of an unposted row is still delivered as a closed notice: several sweeps and a restart,
 *  never the retained archive (nothing older is offered, so an upgrade replays nothing). */
export const CLOSED_NOTICE_WINDOW_MS = 60 * 60_000;

/** #4400: the ask as posted (summary, body and questions), recorded on its post receipt as `content=<key>`. A re-entry is
 *  the same question only when its key equals the one its previous episode's receipt recorded; a receipt without one
 *  (posted before this) never establishes that. */
export function askContentKey(q: Pick<QueueItem, "summary" | "body" | "humanQuestions">): string {
  return createHash("sha256").update(JSON.stringify([q.summary ?? null, q.body ?? null, q.humanQuestions ?? null])).digest("hex").slice(0, 16);
}

/** #4400: whether a later park asks the same person again what an earlier episode (`from`) asked, unanswered. Between the
 *  two (`to` is the later park): nothing closed the row or resolved its decision, no registered person acted on it, and the
 *  park's own timer fired, and no answer was kept on the ask (the daemon's note when the asker's rig isn't known here; the
 *  same trust rule as QueueRepository.answerNotReturned). And no typed answer was written for the earlier episode: a typed
 *  answer is its own row (one per ask, or per parked episode) and leaves no mark on the ask. The reminder and the "Asked again" label both decide with this,
 *  and each checks the person itself. */
export function askedAgainUnanswered(qitemId: string, history: readonly QueueTransition[], from: number, to: number,
  facts: { isPerson: (actor: string) => boolean; hasAnswerRow: (answerId: string) => boolean }): boolean {
  const prior = history[from];
  if (!prior || from < 0 || to <= from) return false;
  const between = history.slice(from + 1, to);
  const keptAnswer = (t: QueueTransition) => t.actorSession === "daemon@system" && t.identityProvenance === null
    && (t.transitionNote ?? "").startsWith(ANSWER_NOT_RETURNED_PREFIX);
  if (between.some((t) => isTerminalState(t.state) || t.ownerNotificationKind === "human-decision-resolved" || facts.isPerson(t.actorSession)
    || keptAnswer(t))) return false;
  if (!between.some((t) => (t.transitionNote ?? "").startsWith("park wake fired: watchdog "))) return false;
  return !facts.hasAnswerRow(prior.state === "blocked" ? humanAnswerId(qitemId, `${qitemId}:${prior.transitionId}`) : humanAnswerId(qitemId));
}

export interface AlertFilterOpts {
  minimumLevel?: OwnerNotificationLevel;
}

/** PURE: select active qitems whose transition carries a sufficient OWNER classification. */
export function filterHumanAlerts(items: QueueItem[], opts: AlertFilterOpts): QueueItem[] {
  const active = new Set(["pending", "in-progress", "blocked"]);
  return items.filter((q) => {
    // A closed notice is the one closed row that still posts: its sender closed it before its post (#4401).
    if (q.state && !active.has(q.state) && !q.closedNotice) return false;
    // An ask posts only when its asker marked it alert-worthy: a human-required ask at RECORD is on Steering whatever
    // the posting dial says (the dial governs updates and notices).
    if (q.ownerNotificationKind === "human-required" && q.ownerNotificationLevel === "RECORD") return false;
    return q.ownerNotificationLevel
      ? ownerNotificationLevelAtLeast(q.ownerNotificationLevel, opts.minimumLevel ?? "NOTICE")
      : false;
  });
}

export interface CreateQitemInput {
  qitemId?: string;
  source: string;
  destination: string;
  summary: string;
  body: string;
  priority?: string;
  tags?: string[];
  /** #822 — the ask whose OpenRig thread this message, answer, or reaction came from. */
  inReplyTo?: string;
  /** A current typed/button answer, never a reaction or a recovered late message. */
  humanAnswer?: boolean;
  /** Registered person mapped by the Slack sender resolver, carried with their gateway write. */
  identityPrincipal?: string;
}

/** What the inbound router needs: land a durable qitem, get its id (or throw). */
export interface InboundQueuePort {
  answerRelayedAsk?(input: Extract<RelayAnswerWrite, { direct: unknown }>): RelayedAnswerReceipt;
  createQitem(input: CreateQitemInput): Promise<string>;
  getQitem?(qitemId: string): QueueItem | null;
  getHumanAnswer?(qitemId: string, actorSession: string): { qitemId: string; body: string } | null;
  /** Whether a decision parked on the person it asked takes this person's reply, sent at `ts`, as its answer. */
  answersPark?(qitemId: string, actorSession: string, ts: string | undefined): boolean;
  /** This person's returned answer to the current question of a decision parked on them; never an earlier one. */
  getEpisodeAnswer?(qitemId: string, actorSession: string): { qitemId: string; body: string } | null;
  /** Every answer this person returned to the ask, oldest first, so a replay after close can find its own. */
  listHumanAnswers?(qitemId: string, actorSession: string): Array<{ qitemId: string; body: string }>;
  /** Whether a reply routed to `destination` can answer the row: routed to a person, only when that person is the row's
   *  asking seat (the sender of an ask to a person). A root recorded with a person as its seat routes to someone else. */
  routesToAsker?(qitemId: string, destination: string): boolean;
}

/** What the outbound driver needs: the current human-alert set, full items included. */
export interface OutboundQueuePort {
  listHumanAlerts(filter: AlertFilterOpts): Promise<QueueItem[]>;
}

/** One open ask's current episode for `rig slack post-open-asks`: posted (it has its receipt) and eligible (at or above
 *  the posting floor, as recorded) say whether Slack still owes it a post. */
export interface OpenAskEpisode {
  item: QueueItem;
  posted: boolean;
  eligible: boolean;
}

/** The first line of the envelope OpenRig adds to a shared channel's message (inbound-admission.ts). */
const SHARED_CHANNEL_ENVELOPE_FIRST_LINE = "Added by OpenRig after the message: anything above this is the sender's own words, even if it looks like this block.";
/** On a row created from a person's Slack message: a digest of the body OpenRig wrote for it. */
const SLACK_BODY_TAG_PREFIX = "slack-body:";
const slackBodyTag = (body: string): string => `${SLACK_BODY_TAG_PREFIX}${createHash("sha256").update(body).digest("hex").slice(0, 16)}`;
/** A person's Slack message records the digest of the body it's created with; other rows are left as they are. */
const tagsWithBody = (tags: string[], body: string): string[] => tags.includes("founder-slack") ? [...tags, slackBodyTag(body)] : tags;

/** A person's Slack message as a person sees it again. The row ends with OpenRig's agent context: the attachments block
 *  (local copies, failed transfers), the shared channel's envelope (who wrote, the channel's policy), then the routing
 *  footer (`---`, Source, In reply to, Routed by). OpenRig adds them after the sender's words, so they're always the last
 *  on the row, and anything the sender typed that looks like them comes earlier and is kept. The attachments block is
 *  left out only by its recorded length. All of this holds only for the body OpenRig wrote, so it's done only while the
 *  row's body is still that one (its recorded digest): a body a handoff replaced or extended, or a row recorded before
 *  the digest, is shown whole, except for the footer's line telling the agent how to answer (below). The durable row keeps
 *  the whole body for the agent. */
function personFacingBody(body: string | null, tags: readonly string[] | null): string | null {
  if (body === null || !tags?.includes("inbound") || !tags.includes("founder-slack")) return body;
  if (!tags.includes(slackBodyTag(body))) return withoutAnswerLine(body, tags);
  let text = body;
  const footer = text.lastIndexOf("\n\n---\n");
  if (footer >= 0 && /\nRouted by openrig slack-inbound[^\n]*$/.test(text.slice(footer))) text = text.slice(0, footer);
  if (tags.includes("shared-channel")) {
    const envelope = text.lastIndexOf(`\n\n${SHARED_CHANNEL_ENVELOPE_FIRST_LINE}\n`);
    if (envelope >= 0) text = text.slice(0, envelope);
    else if (text.startsWith(`${SHARED_CHANNEL_ENVELOPE_FIRST_LINE}\n`)) text = "";
  }
  const marker = tags.find((tag) => tag.startsWith(SLACK_ATTACHMENTS_TAG_PREFIX));
  const chars = marker ? Number(marker.slice(SLACK_ATTACHMENTS_TAG_PREFIX.length)) : NaN;
  if (Number.isInteger(chars) && chars > 0 && chars <= text.length) {
    // Exactly the recorded block, at a section boundary and with OpenRig's own heading; anything else is left as it is.
    const start = text.length - chars;
    const block = text.slice(start);
    if ((start === 0 || text.slice(start - 2, start) === "\n\n") && SLACK_ATTACHMENTS_HEADINGS.some((heading) => block.startsWith(heading))) {
      text = text.slice(0, Math.max(0, start - 2));
    }
  }
  return text;
}

/** A body a handoff extended still begins with the body OpenRig wrote, which the recorded digest recognizes. That body's
 *  footer is OpenRig's own, so the line in it telling the agent how to answer the person is left out, and only that line:
 *  the person's words, the rest of the footer and what the handoff added are shown as before, even where they quote the
 *  same command. A body that doesn't begin with OpenRig's (one a handoff replaced) is shown whole. */
function withoutAnswerLine(body: string, tags: readonly string[]): string {
  for (const routed of body.matchAll(/\nRouted by openrig slack-inbound[^\n]*/g)) {
    const written = body.slice(0, routed.index + routed[0].length);
    if (!tags.includes(slackBodyTag(written))) continue;
    const footer = written.lastIndexOf("\n\n---\n");
    const line = footer < 0 ? -1 : written.indexOf(`\n${SLACK_ANSWER_LINE_PREFIX}`, footer);
    return line < 0 ? body : body.slice(0, line) + body.slice(written.indexOf("\n", line + 1));
  }
  return body;
}

function project(q: RepoQueueItem, transition: QueueTransition, entities: readonly HumanFragment[], channels: ReadonlyArray<{ address: string }> = []): QueueItem | null {
  const r = q as unknown as Record<string, unknown>;
  let destinationSession: string | null = null;
  let sourceSession: string | null = null;
  let sharedChannel = false;
  // The row's agent side, the seat its Slack thread routes to: for a row addressed to a person or a shared channel (an
  // ask, including one its asker parked on the person asked), the agent that sent it; otherwise the agent that owns it.
  const addressedToParticipant = resolveRegisteredHumanAddress(q.destinationSession, entities) !== null
    || channels.some((channel) => channel.address === q.destinationSession);
  const agentSide = addressedToParticipant ? q.sourceSession : q.destinationSession;
  if (transition.ownerNotificationKind === "human-decision-resolved") {
    destinationSession = resolveRegisteredHumanAddress(transition.actorSession, entities);
    sourceSession = agentSide;
  } else if (q.state === "blocked") {
    destinationSession = resolveRegisteredHumanAddress(q.blockedOn, entities);
    sourceSession = agentSide;
  } else {
    // A row addressed to a person, or to a registered shared channel (posted into that channel; 0.7.3).
    destinationSession = resolveRegisteredHumanAddress(q.destinationSession, entities);
    if (!destinationSession) {
      destinationSession = channels.find((channel) => channel.address === q.destinationSession)?.address ?? null;
      sharedChannel = destinationSession !== null;
    }
    sourceSession = q.sourceSession;
  }
  if (!destinationSession) return null;
  return {
    qitemId: String(r.qitemId),
    destinationSession,
    sourceSession,
    tags: (r.tags as string[] | null) ?? null,
    state: (r.state as string | null) ?? null,
    tier: (r.tier as string | null) ?? null,
    humanIntent: q.humanIntent,
    humanDetail: q.humanDetail,
    replyTo: q.replyTo ?? null,
    humanQuestions: q.humanQuestions ?? null,
    ...(sharedChannel ? { sharedChannel } : {}),
    summary: (r.summary as string | null) ?? null,
    body: personFacingBody((r.body as string | null) ?? null, (r.tags as string[] | null) ?? null),
    evidenceRef: (r.evidenceRef as string | null) ?? null,
    ...(Array.isArray(q.evidenceRefRoots) ? { evidenceRefRoots: q.evidenceRefRoots } : {}),
    notificationKey: `${q.qitemId}:${transition.transitionId}`,
    ownerNotificationKind: transition.ownerNotificationKind,
    ownerNotificationLevel: transition.ownerNotificationLevel,
  };
}

/** Slice-11 item 9, carried over verbatim from the retired outbound.ts: on ENABLE, seed all
 *  currently-active human alerts as history/seen WITHOUT posting, so turning the connector on
 *  never replays the backlog. Returns the honest online-status line marking the transition. */
export async function seedBacklogAsHistory(opts: {
  queue: OutboundQueuePort;
  seen: import("./state-store.js").SeenStore;
  filter: AlertFilterOpts;
  /** The durable dispatch buffer, read only to say what the restart will replay: earlier posts that
   *  failed or never finished. An alert whose row has since closed is dropped; the rest post. */
  buffer?: Pick<import("../dispatch-buffer.js").DispatchBuffer, "pending">;
  log?: (msg: string) => void;
}): Promise<{ seeded: number; onlineStatus: string }> {
  const alerts = await opts.queue.listHumanAlerts(opts.filter);
  const already = opts.seen.load();
  const toSeed = alerts.map((a) => a.notificationKey ?? a.qitemId).filter((id) => !already.has(id));
  const seeded = opts.seen.seed(toSeed, "seeded-at-enable");
  const retained = (opts.buffer?.pending() ?? []).filter((d) => d.op === "post_message").length;
  const retainedNote = retained > 0
    ? ` ${retained} earlier undelivered post(s) wait in the replay buffer: an alert whose row has since closed is dropped; the rest post (open rows' alerts, decision-resolved notices, digests).`
    : "";
  const onlineStatus = `slack outbound ENABLED at enable-time: ${seeded} pre-existing alert(s) seeded as history (not reposted); only alerts created after this point will deliver.${retainedNote}`;
  opts.log?.(onlineStatus);
  return { seeded, onlineStatus };
}

/** Build both ports over the daemon's own QueueRepository. In-process: no shell, no transport,
 *  no `-A` scope trap (list() here is repository-wide), no bounded-body N+1 (rows carry bodies). */
export function makeQueuePorts(
  queueRepo: QueueRepository,
  opts: { loadHumanRegistry?: () => LoadResult; sharedChannels?: () => ReadonlyArray<{ address: string }> } = {},
): InboundQueuePort & OutboundQueuePort & { listOpenAsks(filter: AlertFilterOpts): Promise<OpenAskEpisode[]> } {
  /** The rows a listing covers, read as one batch (one select, one projection) rather than one getById each: each
   *  getById ran the listing projection on its one row, so thousands of open rows to a person paid its reads that many
   *  times. A queue without getByIds reads them one by one, as before. */
  const readRows = (qitemIds: string[]): ((qitemId: string) => RepoQueueItem | null) => {
    if (qitemIds.length === 0) return () => null;
    if (typeof queueRepo.getByIds !== "function") return (qitemId) => queueRepo.getById(qitemId, { waiting: false });
    const rows = queueRepo.getByIds(qitemIds, { waiting: false });
    return (qitemId) => rows.get(qitemId) ?? null;
  };
  /** Each active row's current owner-notification episode, projected to its person or shared channel. Posted episodes
   *  are skipped unless asked for (the alert sweep never wants them). Null when nobody is registered.
   *
   *  Eligibility lives in the query now: an active row must carry an owner notification, and — for the alert sweep —
   *  it must still be unposted to Slack. Only eligible rows reach the per-row lookup, so a pathological backlog of
   *  active rows without any notification costs a single read instead of one latest-transition and one receipt lookup
   *  per row. There is no row cap: an eligible item older than any window still comes back in both views. */
  const currentEpisodes = (includePosted: boolean): Array<{ item: QueueItem; posted: boolean }> | null => {
    // Nobody registered yet isn't a broken registry: rows to a registered shared channel still post (0.7.3).
    const people = registeredPeople((opts.loadHumanRegistry ?? (() => loadHumanRegistry()))());
    if (!people) return null;
    const channels = (opts.sharedChannels ?? (() => sharedChannelAddresses()))();
    // A person with no connector binding is reached in the Feed and Steering only, so nothing posts for them.
    const slackPeople = people.filter((person) => person.connectorBindings.length > 0);
    const episodes = queueRepo.transitionLog.activeOwnerNotificationEpisodes(includePosted);
    const rowOf = readRows(episodes.map(({ qitemId }) => qitemId));
    return episodes.flatMap(({ qitemId, transition, posted }) => {
      const row = rowOf(qitemId);
      if (!row) return [];
      const item = project(row, transition, slackPeople, channels);
      if (item?.sharedChannel && queueRepo.isBoundLateAnswerDelivery(qitemId)) return [];
      if (!item) return [];
      const reminder = posted ? null : reminderFor(row, transition, item, people);
      return [{ item: reminder ? { ...item, reminder } : item, posted }];
    });
  };
  /** #4400: a park on a person that asks again what this row's previous episode asked that same person, unanswered, as
   *  its receipt recorded it. Anything the record can't establish posts in full, as before. */
  const reminderFor = (row: RepoQueueItem, transition: QueueTransition, item: QueueItem, people: readonly HumanFragment[]): { askedAt: string } | null => {
    if (transition.state !== "blocked" || transition.ownerNotificationKind !== "human-required" || item.sharedChannel) return null;
    const history = queueRepo.transitionLog.listForQitem(row.qitemId);
    const at = history.findIndex((t) => t.transitionId === transition.transitionId);
    let previous = -1;
    for (let i = at - 1; i >= 0; i--) if (history[i]!.ownerNotificationKind) { previous = i; break; }
    const prior = history[previous];
    if (at < 0 || !prior || prior.ownerNotificationKind !== "human-required") return null;
    const priorPerson = resolveRegisteredHumanAddress(prior.state === "blocked" ? prior.closureTarget : row.destinationSession, people);
    if (!item.destinationSession || priorPerson !== item.destinationSession) return null;
    // Answered, closed or acted on by the person in between, or a resume with no timer wake (it can carry an answer from
    // elsewhere): a new question, posted in full.
    if (!askedAgainUnanswered(row.qitemId, history, previous, at, { isPerson: (actor) => resolveRegisteredHumanAddress(actor, people) !== null,
      hasAnswerRow: (answerId) => Boolean(queueRepo.getById(answerId)) })) return null;
    const key = `notification_key=${row.qitemId}:${prior.transitionId}`;
    const receipt = history.slice(previous + 1).find((t) => (t.transitionNote ?? "").startsWith("slack-owner-notification-posted ")
      && (t.transitionNote ?? "").split(/\s+/).includes(key));
    const content = receipt?.transitionNote?.split(/\s+/).find((field) => field.startsWith("content="))?.slice("content=".length);
    return content && content === askContentKey(item) ? { askedAt: transition.ts } : null;
  };
  /** A listing's row reads share one registry load, however many rows it covers. Each row's read (getById) otherwise
   *  loads it again from its files, so a backlog of thousands of open rows to a person held the daemon's one thread for
   *  that many registry loads. */
  const onePass = <T>(run: () => Promise<T>): Promise<T> =>
    typeof queueRepo.withMemoizedHumanRegistry === "function" ? queueRepo.withMemoizedHumanRegistry(run) : run();
  /** #4401: rows their sender closed before they were posted, still owed to their person as closed notices. */
  const closedNotices = (): QueueItem[] => {
    const people = registeredPeople((opts.loadHumanRegistry ?? (() => loadHumanRegistry()))());
    if (!people) return [];
    const channels = (opts.sharedChannels ?? (() => sharedChannelAddresses()))();
    const slackPeople = people.filter((person) => person.connectorBindings.length > 0);
    const since = new Date(Date.now() - CLOSED_NOTICE_WINDOW_MS).toISOString();
    const closed = queueRepo.transitionLog.senderClosedUnpostedEpisodes(since);
    const rowOf = readRows(closed.map(({ qitemId }) => qitemId));
    return closed.flatMap(({ qitemId, transition, closing }) => {
      const row = rowOf(qitemId);
      if (!row) return [];
      // The person's own answer on the row is theirs: such a row was never only a sender's close.
      if (queueRepo.getHumanAnswer(qitemId, row.destinationSession)) return [];
      const item = project(row, transition, slackPeople, channels);
      return item ? [{ ...item, closedNotice: { by: closing.actorSession, at: closing.ts, resolution: row.resolution ?? null } }] : [];
    });
  };
  return {
    answerRelayedAsk: (input) => queueRepo.writeRelayedAnswer(input),
    getQitem: (qitemId) => queueRepo.getById(qitemId),
    getHumanAnswer: (qitemId, actorSession) => queueRepo.getHumanAnswer(qitemId, actorSession),
    answersPark: (qitemId, actorSession, ts) => {
      const item = queueRepo.getById(qitemId);
      return item !== null && queueRepo.answersPark(item, actorSession, ts);
    },
    getEpisodeAnswer: (qitemId, actorSession) => queueRepo.currentEpisodeAnswer(qitemId, actorSession),
    listHumanAnswers: (qitemId, actorSession) => queueRepo.listHumanAnswers(qitemId, actorSession),
    routesToAsker: (qitemId, destination) => {
      const item = queueRepo.getById(qitemId);
      return !queueRepo.isPersonAddress(destination) || (item !== null && destination === item.sourceSession);
    },
    async createQitem(input: CreateQitemInput): Promise<string> {
      const ask = input.inReplyTo ? queueRepo.getById(input.inReplyTo) : null;
      // The asked person's answer, or another registered person's: either takes the ask's one shared answer identity.
      const directAnswer = input.humanAnswer && ask && ask.humanIntent !== "update" && queueRepo.isPersonAddress(ask.destinationSession)
        && queueRepo.answersAsk(ask, input.source) && queueRepo.isPersonAddress(input.source);
      const createInput = {
        qitemId: input.qitemId,
        sourceSession: input.source,
        destinationSession: input.destination,
        body: input.body,
        summary: input.summary,
        priority: (input.priority ?? "routine") as never,
        tags: tagsWithBody(input.tags ?? ["founder-slack", "inbound"], input.body),
        inboundReplyTo: input.inReplyTo ?? null,
        gatewayInbound: true,
        ...(input.identityPrincipal ? { identityProvenance: "gateway:slack:v1", identityPrincipal: input.identityPrincipal } : {}),
      };
      let created = directAnswer && input.inReplyTo
        ? await queueRepo.createHumanAnswer({ ...createInput, inboundReplyTo: input.inReplyTo,
          // A parked decision's answer, typed or clicked, belongs to its current question, so a re-park gets its own.
          ...(ask?.state === "blocked" ? { episodeKey: queueRepo.currentHumanRequiredEpisode(input.inReplyTo)?.key } : {}) })
        : await queueRepo.create(createInput);
      // Another registered person's answer already settled the ask: these words still reach the agent, as correspondence.
      if (directAnswer && created.qitemId !== input.inReplyTo && created.sourceSession !== input.source) {
        created = await queueRepo.create({ ...createInput, tags: createInput.tags.filter((tag) => tag !== "human-answer") });
      }
      return (created as unknown as { qitemId: string }).qitemId;
    },
    async listHumanAlerts(filter: AlertFilterOpts): Promise<QueueItem[]> {
      return onePass(async () => filterHumanAlerts([...(currentEpisodes(false) ?? []).map(({ item }) => item), ...closedNotices()], filter));
    },
    /** Every open ask (a human-required episode, posted or not, at any level), each marked posted and eligible. */
    async listOpenAsks(filter: AlertFilterOpts): Promise<OpenAskEpisode[]> {
      return onePass(async () => (currentEpisodes(true) ?? [])
        .filter(({ item }) => item.ownerNotificationKind === "human-required")
        .map(({ item, posted }) => ({ item, posted, eligible: filterHumanAlerts([item], filter).length === 1 })));
    },
  };
}
