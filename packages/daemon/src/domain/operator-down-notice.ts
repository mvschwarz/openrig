import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import type { EventBus } from "./event-bus.js";
import type { PersistedEvent } from "./types.js";
import type { QueueRepository } from "./queue-repository.js";
import { loadHumanRegistry, type LoadResult } from "./gateway/human-registry.js";
import { resolveDefaultPerson } from "./gateway/participants.js";
import { OPENRIG_SENDER } from "../lib/pane-envelope.js";

/** The kernel's Operator: pod operator, member agent, in the rig named kernel. On a new install it's the person's one agent. */
const KERNEL_RIG = "kernel";
const OPERATOR_SEAT = "operator.agent";

export const OPERATOR_DOWN_TAG = "operator-down";
export const OPERATOR_DOWN_SUMMARY = "Your Operator stopped and couldn't start again";
/** A new Claude Operator whose first start stopped at Claude's sign-in: OpenRig finishes its start once it's signed in. */
export const OPERATOR_SIGN_IN_SUMMARY = "Your Operator is waiting for you to sign in";
/** Said in place of the reason when the failed start recorded none. */
export const OPERATOR_DOWN_NO_REASON = "the reason wasn't recorded";
/** Claude's own refusal says to run /login in that Claude, and the sign-in retry waits for that same seat to be ready. */
export const OPERATOR_DOWN_CLAUDE_SIGN_IN_STEP = "Open your Operator's terminal and type /login there: `rig terminal open seat:kernel/operator.agent` opens it.";
/** Codex's sign-in prompt is in the seat's own terminal. */
export const OPERATOR_DOWN_CODEX_SIGN_IN_STEP = "Open your Operator's terminal and finish Codex's sign-in there: `rig terminal open seat:kernel/operator.agent` opens it.";
/** Said only when the failed start recorded OpenRig's own retry after sign-in. The retry types the start's context only when the
 *  seat reads ready, idle and with nothing typed (seat-lifecycle-service's checkAutomaticInput), so the sentence names that; when
 *  a check fails, the start's failure is recorded again with the step to finish it, and the item takes those words. */
export const OPERATOR_DOWN_RETRY_STEP = "Once it's signed in, OpenRig finishes its start when its terminal is idle with nothing typed in it.";
/** The next step for any other reason: where to look. It doesn't promise a fix. */
export const OPERATOR_DOWN_LOOK_STEP = "To see its state, run `rig ps --nodes --rig kernel` in your own terminal.";
/** A start that ended either way leaves the Operator down. */
const DOWN_STARTS = new Set(["attention_required", "failed"]);
const OPEN_STATES = new Set(["pending", "in-progress", "blocked"]);

/** What an Operator start that failed or ended needing attention recorded, read when its `node.startup_failed` event is
 *  delivered. */
export interface OperatorDown {
  /** One per down period: the Operator's node and the seq of its newest recovery before this failure (0 for none): a
   *  `node.startup_ready`, or a `seat.attention_cleared` that cleared a failed or attention-required start. A repeat of the
   *  same failed start, or another failed start before the Operator recovered, keeps the key; a failure after a recovery gets
   *  a new one. Clearing only a waiting hook isn't a recovery from the start. */
  episode: string;
  /** `<stage>: <error>` as the failed start recorded them, or OPERATOR_DOWN_NO_REASON. */
  reason: string;
  /** The runtime whose sign-in stopped the start (its readiness or resume code login_required), or null. */
  signIn: "claude" | "codex" | null;
  /** The failed start recorded OpenRig's retry once the seat is signed in (`signinContinuation`). */
  retriesAfterSignIn: boolean;
}

export type OperatorDownOutcome =
  | { outcome: "raised"; qitemId: string; to: string }
  | { outcome: "updated"; qitemId: string }
  | { outcome: "already-raised"; qitemId: string }
  | { outcome: "no-person" | "failed"; qitemId: string; why: string };

/** The notice's id: one per episode, so a repeat finds the row an earlier one created. */
export const operatorDownNoticeId = (episode: string): string =>
  `qitem-operator-down-${createHash("sha256").update(episode).digest("hex").slice(0, 16)}`;

/** The facts of the kernel Operator's start that failed or ended `attention_required`, or null for any other event or seat
 *  (any other seat raises nothing new). The session's own startup status says which: the startup orchestrator and restore
 *  record it just before the event. */
export function operatorDownOf(db: Database.Database, event: PersistedEvent): OperatorDown | null {
  if (event.type !== "node.startup_failed" || !event.sessionId) return null;
  const seat = db.prepare("SELECT n.logical_id AS logicalId, n.runtime AS runtime, r.name AS rig FROM nodes n JOIN rigs r ON r.id = n.rig_id WHERE n.id = ?")
    .get(event.nodeId) as { logicalId: string; runtime: string | null; rig: string } | undefined;
  if (!seat || seat.rig !== KERNEL_RIG || seat.logicalId !== OPERATOR_SEAT) return null;
  const start = db.prepare("SELECT startup_status AS status FROM sessions WHERE id = ? AND node_id = ?")
    .get(event.sessionId, event.nodeId) as { status: string | null } | undefined;
  if (!DOWN_STARTS.has(start?.status ?? "")) return null;
  // `rig seat clear-attention` records the start ready without a node.startup_ready (seat-attention-reconciler), so its clear of
  // the start counts too; its `from` names what it cleared. Neither event type is ever pruned (queue-retention).
  const ready = db.prepare(`SELECT MAX(seq) AS seq FROM events WHERE node_id = ? AND seq < ? AND (type = 'node.startup_ready'
      OR (type = 'seat.attention_cleared' AND json_extract(payload, '$.from') IN ('attention_required', 'failed')))`)
    .get(event.nodeId, event.seq) as { seq: number | null } | undefined;
  const error = typeof event.error === "string" ? event.error.trim() : "";
  const stage = event.stage ? event.stage.replace(/_/g, " ") : "";
  const login = event.readinessCode === "login_required" || event.probe?.code === "login_required";
  const signIn = !login ? null : seat.runtime === "claude-code" ? "claude" : seat.runtime === "codex" ? "codex" : null;
  return {
    episode: `${event.nodeId}:${ready?.seq ?? 0}`,
    reason: error ? (stage ? `${stage}: ${error}` : error) : OPERATOR_DOWN_NO_REASON,
    signIn,
    // The retry Claude's sign-in stop records (startup-orchestrator fail()); a retry that stopped for another reason isn't waiting on a sign-in.
    retriesAfterSignIn: signIn === "claude" && !!event.signinContinuation,
  };
}

/** The notice's title and words: what happened, the recorded reason, and the next step. A start OpenRig retries after
 *  sign-in is waiting, not stopped. */
export function operatorDownText(down: OperatorDown): { summary: string; body: string } {
  const reason = /[.!?…]$/.test(down.reason) ? down.reason : `${down.reason}.`;
  const summary = down.retriesAfterSignIn ? OPERATOR_SIGN_IN_SUMMARY : OPERATOR_DOWN_SUMMARY;
  const step = down.signIn === "claude" ? OPERATOR_DOWN_CLAUDE_SIGN_IN_STEP
    : down.signIn === "codex" ? OPERATOR_DOWN_CODEX_SIGN_IN_STEP : OPERATOR_DOWN_LOOK_STEP;
  return { summary, body: `${summary}: ${reason} ${step}${down.retriesAfterSignIn ? ` ${OPERATOR_DOWN_RETRY_STEP}` : ""}` };
}

export interface OperatorDownDeps {
  db: Database.Database;
  queue: Pick<QueueRepository, "create" | "getById" | "updateWithinTransaction" | "notifyCommitted">;
  /** The registered people; the person registry under OpenRig's home unless a caller supplies it. */
  registry?: () => LoadResult;
  /** OpenRig's home, for the default person's side file. */
  home?: string;
}

/** The person to tell: the default person (the chosen one, else the only one registered), as for any notice that names no
 *  one. With none, why. */
function personToTell(deps: OperatorDownDeps): { address: string } | { why: string } {
  let loaded: LoadResult;
  try { loaded = (deps.registry ?? (() => loadHumanRegistry(deps.home)))(); }
  catch (error) { return { why: `the registered people can't be read: ${error instanceof Error ? error.message : String(error)}` }; }
  if (!loaded.ok) return { why: loaded.noHumans ? "no person is registered" : `the registered people can't be read: ${loaded.error}` };
  const chosen = resolveDefaultPerson(loaded.entities, deps.home);
  return chosen.person ? { address: chosen.person.address } : { why: chosen.reason };
}

/** Tells the person once per episode, in Needs you, that their Operator is down: an update from OpenRig at their own
 *  address. A later failed start in the same episode updates that item's words while it's open, with no new item and no
 *  wake; a closed one (done, as mission control's dismiss closes it) is left as it is. Studio's FYI Hide is the viewer's own
 *  record and closes nothing, so an item hidden there is still updated and stays hidden. Nothing here retries the start,
 *  stops anything or waits on it. */
export async function noticeOperatorDown(deps: OperatorDownDeps, down: OperatorDown): Promise<OperatorDownOutcome> {
  const qitemId = operatorDownNoticeId(down.episode);
  const text = operatorDownText(down);
  try {
    const existing = deps.queue.getById(qitemId);
    if (existing) {
      if (!OPEN_STATES.has(existing.state) || (existing.summary === text.summary && existing.body === text.body)) return { outcome: "already-raised", qitemId };
      // Changed evidence updates the same open item without another wake. Its words are written only while it's still open and
      // as it was read (the stuck sweep's backlog notice rewrites its words this way), and the change is noted on its history
      // through the queue's own update, as the compaction notices note theirs. Both in one transaction, as the stuck sweep marks
      // and closes a finding: a note that can't be written leaves the words as they were, and the failure is reported. Its
      // subscribers hear of the change only once that transaction commits, as the missed-duty notice tells them.
      const written = deps.db.transaction(() => {
        const changed = deps.db.prepare("UPDATE queue_items SET summary = ?, body = ? WHERE qitem_id = ? AND body = ? AND summary IS ? AND state IN ('pending', 'in-progress', 'blocked')")
          .run(text.summary, text.body, qitemId, existing.body, existing.summary).changes === 1;
        return changed ? deps.queue.updateWithinTransaction({ qitemId, actorSession: OPENRIG_SENDER, expectState: existing.state,
          transitionNote: `Updated with the newest start's reason: ${down.reason}` }).persistedEvents : null;
      })();
      if (written) deps.queue.notifyCommitted(written);
      return written ? { outcome: "updated", qitemId } : { outcome: "already-raised", qitemId };
    }
    const person = personToTell(deps);
    if (!("address" in person)) return { outcome: "no-person", qitemId, why: person.why };
    await deps.queue.create({
      qitemId,
      sourceSession: OPENRIG_SENDER,
      destinationSession: person.address,
      humanIntent: "update",
      summary: text.summary,
      body: text.body,
      tags: [OPERATOR_DOWN_TAG],
      wakeTrigger: "openrig",
    });
    return { outcome: "raised", qitemId, to: person.address };
  } catch (error) {
    return { outcome: "failed", qitemId, why: error instanceof Error ? error.message : String(error) };
  }
}

export interface OperatorDownWatch {
  stop: () => void;
  /** Settles once every notice this watch has started has settled (for a caller that waits on them, such as a test). */
  settled: () => Promise<void>;
}

/** Watches for the kernel Operator's start failing or ending `attention_required` and raises its notice. The facts are read
 *  as the event is delivered; the row is written after, never inside the event's delivery. */
export function watchOperatorDown(deps: OperatorDownDeps & {
  eventBus: Pick<EventBus, "subscribe">;
  onOutcome?: (outcome: OperatorDownOutcome) => void;
}): OperatorDownWatch {
  let pending: Promise<void> = Promise.resolve();
  const stop = deps.eventBus.subscribe((event) => {
    let down: OperatorDown | null;
    try { down = operatorDownOf(deps.db, event); } catch { return; }
    if (!down) return;
    const found = down;
    // One at a time, in event order, so a repeat finds the row the first one wrote. A report that throws doesn't break the
    // chain: the notice is written by then, and the next event's must still run.
    pending = pending.then(() => noticeOperatorDown(deps, found)).then((outcome) => {
      try { deps.onOutcome?.(outcome); } catch { /* only the report failed */ }
    }, () => {});
  });
  return { stop, settled: () => pending };
}
