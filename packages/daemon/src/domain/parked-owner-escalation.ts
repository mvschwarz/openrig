import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { isHandoffKeptState, isTerminalState, type QueueRepository } from "./queue-repository.js";
import { resolveSessionNodeId } from "./queue-owner.js";
import { resolveEscalationOwner } from "./escalation-owner.js";
import { resolveDefaultReceiver } from "./default-receiver.js";
import { workflowHumanDestination } from "./workflow-human-destination.js";
import { physicalSessionName } from "./session-registry.js";
import { isTerminalSeat } from "./terminal-seat.js";
import { shellQuote } from "../adapters/shell-quote.js";
import { queueCreatorAddress } from "./seat-address-identity.js";

export const PARKED_UNCLAIMED_TAG = "parked-owner-escalation";
const EPISODE_TAG = "parked-owner-episode:";
const SOURCE_TAG = "parked-owner-source:";

/** Who hears that a delivered reminder's row is still unclaimed: the row's creator when that is a local seat, else the
 *  parked seat's escalation owner, else the default receiver, else the registered person. Skip known terminal seats and the parked seat itself,
 *  under any of its addresses (its physical session or its derived sender address). */
export function unclaimedReminderRecipient(db: Database.Database, queue: QueueRepository, seat: string, creator: string | null, qitemId?: string): string {
  creator = creator === null ? null : queueCreatorAddress(db, creator, qitemId);
  const usable = (candidate: string | null | undefined): candidate is string => !!candidate && candidate !== seat
    && physicalSessionName(db, candidate) !== physicalSessionName(db, seat) && queue.acceptsDestination(candidate)
    && !isTerminalSeat(db, physicalSessionName(db, candidate));
  if (usable(creator) && resolveSessionNodeId(db, creator)) return creator;
  const owner = resolveEscalationOwner(db, seat, (destination) => queue.acceptsDestination(destination)).owner;
  if (usable(owner)) return owner;
  const receiver = resolveDefaultReceiver(db).session;
  if (usable(receiver)) return receiver;
  return workflowHumanDestination();
}

/** One informational row per recipient for a delivered reminder whose rows stayed unclaimed. Its id comes from the
 *  episode and the recipient, so a retry finds the same row. It holds and refuses nothing. */
export async function escalateUnclaimedReminder(db: Database.Database, queue: QueueRepository,
  input: { seat: string; qitemIds: string[]; deliveredAt: string; episodeKey: string; nextReminderAt?: string }): Promise<string[]> {
  const byRecipient = new Map<string, string[]>();
  for (const qitemId of input.qitemIds) {
    const row = queue.getById(qitemId);
    // A notice like this one is never escalated in turn, so two idle seats can't pass notices back and forth.
    if (row?.tags?.includes(PARKED_UNCLAIMED_TAG)) continue;
    const recipient = unclaimedReminderRecipient(db, queue, input.seat, row?.sourceSession ?? null, row?.qitemId);
    byRecipient.set(recipient, [...(byRecipient.get(recipient) ?? []), qitemId]);
  }
  const seat = shellQuote(input.seat);
  for (const [recipient, ids] of byRecipient) {
    const qitemId = `qitem-parked-unclaimed-${createHash("sha256").update(`${input.episodeKey}\n${recipient}`).digest("hex").slice(0, 20)}`;
    if (queue.getById(qitemId)) continue;
    const rows = ids.join(", ");
    const one = ids.length === 1;
    await queue.create({
      qitemId, sourceSession: input.seat, destinationSession: recipient, wakeTrigger: "openrig",
      tags: [PARKED_UNCLAIMED_TAG, `${EPISODE_TAG}${input.episodeKey}`, ...ids.map(id => `${SOURCE_TAG}${id}`)],
      summary: `${input.seat} was reminded of ${rows} at ${input.deliveredAt}; ${one ? "it is" : "they are"} still unclaimed`,
      body: `${rows} ${one ? "was" : "were"} named in a parked-owner reminder delivered to ${input.seat} at ${input.deliveredAt}, and ${one ? "is" : "are"} still pending and unclaimed. ${input.nextReminderAt
        ? `The seat reads idle, and its minimum reminder interval holds its next reminder until ${input.nextReminderAt}.`
        : "The seat reads idle with nothing changed since, so the reminder won't repeat."} Check the seat (rig capture ${seat}) and the ${one ? "row" : "rows"} (rig queue show <id>), then pick the work up, reassign it, or close it. This notice holds and refuses nothing, and it isn't sent again for this reminder.`,
    });
  }
  return [...byRecipient.keys()];
}

/** Only the producer's original informational row has this id and recorded sources.
 * Source tags are notice metadata, not successor lineage. A handoff's new row is independent work. */
export function retireUnclaimedReminder(queue: QueueRepository, qitemId: string): void {
  if (!qitemId.startsWith("qitem-parked-unclaimed-")) return;
  const notice = queue.getById(qitemId, { waiting: false });
  if (!notice || !["pending", "in-progress", "blocked"].includes(notice.state)
    || !notice.tags?.includes(PARKED_UNCLAIMED_TAG)) return;
  const episode = notice.tags.find(tag => tag.startsWith(EPISODE_TAG))?.slice(EPISODE_TAG.length);
  const sources = notice.tags.filter(tag => tag.startsWith(SOURCE_TAG)).map(tag => tag.slice(SOURCE_TAG.length));
  if (!episode || sources.length === 0 || sources.some(id => !id.trim() || id === qitemId)) return;
  // These reads and the repository closure are synchronous: no other task runs between them.
  if (!sources.every(id => {
    const source = queue.getById(id, { waiting: false });
    return source && (isTerminalState(source.state) || isHandoffKeptState(source.state));
  })) return;
  queue.update({ qitemId, actorSession: "watchdog@system", expectState: notice.state, state: "done", closureReason: "no-follow-on",
    transitionNote: `Parked-owner reminder episode ${episode} ended: all represented sources are terminal: ${sources.join(", ")}.` });
}
