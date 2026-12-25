import { OPENRIG_SENDER } from "../lib/pane-envelope.js";
import { isHandoffKeptState, isTerminalState, matchesRecordedHandoffTarget, type QueueItem, type QueueRepository } from "./queue-repository.js";
import { genuineRelayOf, RETURN_ROUTE_NOTE_PREFIX } from "./return-route.js";

/** What retiring a relay task reads and writes. */
export type RelayRetirementQueue = Pick<QueueRepository, "getById" | "listTransitions" | "update" | "transitionLog" | "retainedClaimBlocker">;

/** Puts down one of OpenRig's relay tasks once what it was raised for no longer needs the conversation's answer. One no
 *  agent has picked up is closed, so it leaves the conversation's list; one an agent holds keeps its custody and gets the
 *  note, recorded by `actor`. Each note is written once, and an earlier note never stops the close: one noted while
 *  claimed and put back unclaimed since is closed, with its state, reason and target and without the words again.
 *  Shared by a prompt's relays (the wake ladder's supersedeRelays) and an ordinary relay whose work ended
 *  (retireEndedRelay). Synchronous, so a sweep pass reads and writes it in one step. */
export function retireRelayTask(queue: RelayRetirementQueue, relay: QueueItem, note: string,
  closure: { closureReason: "canceled" | "no-follow-on"; closureTarget: string }, actor: string): void {
  const noted = queue.listTransitions(relay.qitemId).some((t) => t.transitionNote === note);
  if (relay.state === "pending") {
    queue.update({ qitemId: relay.qitemId, actorSession: relay.sourceSession, expectState: "pending", state: "done", ...closure,
      ...(noted ? {} : { transitionNote: note }) });
    return;
  }
  if (noted) return;
  queue.transitionLog.append({ qitemId: relay.qitemId, state: relay.state, actorSession: actor, transitionNote: note,
    // A note leaves a claim's original gate as it was; state writes change it.
    closureTarget: relay.state === "in-progress" ? queue.retainedClaimBlocker(relay.qitemId) : undefined });
}

/** #5310: OpenRig's ordinary relay to a person's conversation (the work it handed over is stuck at a seat) once that work
 *  has ended, done or handed on: the conversation has nothing left to answer, and the relay would otherwise wait there
 *  for good. Only OpenRig's own relay counts (genuineRelayOf). A prompt's relay keeps its own rule (supersedeRelays), and
 *  one whose work is still open, or can't be found, stays as it is. So does one whose work reads handed-off with no
 *  successor recorded (a generic update can write that state). A successor is recorded as the stuck sweep reads one: the
 *  next owner this closure names (matchesRecordedHandoffTarget), or a target the sweep's custody check confirms
 *  (`custodyVerified`: a custody-verified note on the work, which the cross-host close writes for a successor the other
 *  host kept under its own id). That note counts only from the work's current closure: one from before the work was last
 *  reopened confirmed an earlier close, not this one. */
export function retireEndedRelay(queue: RelayRetirementQueue, qitemId: string, actor: string,
  custodyVerified: (workId: string, target: string) => boolean): void {
  const relay = queue.getById(qitemId, { waiting: false });
  const raisedFor = relay && ["pending", "in-progress", "blocked"].includes(relay.state) ? genuineRelayOf(relay, OPENRIG_SENDER) : null;
  if (!relay || !raisedFor) return;
  const work = queue.getById(raisedFor.escalationId, { waiting: false });
  if (!work || work.tags?.includes("wake-prompt-refusal") || !(isTerminalState(work.state) || isHandoffKeptState(work.state))) return;
  if (work.state === "handed-off" && !matchesRecordedHandoffTarget(work.qitemId, work.handedOffTo, work.closureTarget)
    && !(work.closureTarget && custodyVerified(work.qitemId, work.closureTarget))) return;
  retireRelayTask(queue, relay, `${RETURN_ROUTE_NOTE_PREFIX}retired: the work it was raised for, ${work.qitemId}, has ended `
    + `(${work.state}), so there's nothing left to answer.`, { closureReason: "no-follow-on", closureTarget: "work-ended" }, actor);
}
