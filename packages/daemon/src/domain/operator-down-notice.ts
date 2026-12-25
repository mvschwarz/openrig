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
/** Said in place of the reason when the failed start recorded none. */
export const OPERATOR_DOWN_NO_REASON = "the reason wasn't recorded";
/** The next step when the start stopped at a sign-in: the person's own terminal has the sign-in the seats need. */
export const OPERATOR_DOWN_SIGN_IN_STEP = "Run `rig setup` and `rig daemon start` in your own terminal.";
/** The next step for any other reason: where to look. It doesn't promise a fix. */
export const OPERATOR_DOWN_LOOK_STEP = "To see its state, run `rig ps --nodes --rig kernel` in your own terminal.";
/** The readiness and resume codes that mean the runtime needs its sign-in (runtime-adapter.ts, native-resume-probe.ts). */
const SIGN_IN_CODES = new Set(["login_required", "codex_auth_refusal"]);

/** What an Operator start that ended needing attention recorded, read when its `node.startup_failed` event is delivered. */
export interface OperatorDown {
  /** One per down period: the Operator's node and the seq of its newest `node.startup_ready` before this failure (0 for
   *  none). A repeat of the same failed start, or another failed start before the Operator was ready again, keeps the key;
   *  a failure after it was ready again gets a new one. */
  episode: string;
  /** `<stage>: <error>` as the failed start recorded them, or OPERATOR_DOWN_NO_REASON. */
  reason: string;
  signIn: boolean;
}

export type OperatorDownOutcome =
  | { outcome: "raised"; qitemId: string; to: string }
  | { outcome: "already-raised"; qitemId: string }
  | { outcome: "no-person" | "failed"; qitemId: string; why: string };

/** The notice's id: one per episode, so a repeat finds the row an earlier one created. */
export const operatorDownNoticeId = (episode: string): string =>
  `qitem-operator-down-${createHash("sha256").update(episode).digest("hex").slice(0, 16)}`;

/** The facts of the kernel Operator's start that ended `attention_required`, or null for any other event, seat or outcome
 *  (a plain `failed` start, or any other seat, raises nothing new). The session's own startup status says which: the
 *  startup orchestrator and restore record it just before the event. */
export function operatorDownOf(db: Database.Database, event: PersistedEvent): OperatorDown | null {
  if (event.type !== "node.startup_failed" || !event.sessionId) return null;
  const seat = db.prepare("SELECT n.logical_id AS logicalId, r.name AS rig FROM nodes n JOIN rigs r ON r.id = n.rig_id WHERE n.id = ?")
    .get(event.nodeId) as { logicalId: string; rig: string } | undefined;
  if (!seat || seat.rig !== KERNEL_RIG || seat.logicalId !== OPERATOR_SEAT) return null;
  const start = db.prepare("SELECT startup_status AS status FROM sessions WHERE id = ? AND node_id = ?")
    .get(event.sessionId, event.nodeId) as { status: string | null } | undefined;
  if (start?.status !== "attention_required") return null;
  const ready = db.prepare("SELECT MAX(seq) AS seq FROM events WHERE node_id = ? AND type = 'node.startup_ready' AND seq < ?")
    .get(event.nodeId, event.seq) as { seq: number | null } | undefined;
  const error = typeof event.error === "string" ? event.error.trim() : "";
  const stage = event.stage ? event.stage.replace(/_/g, " ") : "";
  return {
    episode: `${event.nodeId}:${ready?.seq ?? 0}`,
    reason: error ? (stage ? `${stage}: ${error}` : error) : OPERATOR_DOWN_NO_REASON,
    signIn: SIGN_IN_CODES.has(event.readinessCode ?? "") || SIGN_IN_CODES.has(event.probe?.code ?? ""),
  };
}

/** The notice's words: what happened, the recorded reason, and the next step. */
export function operatorDownBody(down: Pick<OperatorDown, "reason" | "signIn">): string {
  const reason = /[.!?…]$/.test(down.reason) ? down.reason : `${down.reason}.`;
  return `${OPERATOR_DOWN_SUMMARY}: ${reason} ${down.signIn ? OPERATOR_DOWN_SIGN_IN_STEP : OPERATOR_DOWN_LOOK_STEP}`;
}

export interface OperatorDownDeps {
  db: Database.Database;
  queue: Pick<QueueRepository, "create" | "getById">;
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
 *  address. Nothing here retries the start, stops anything or waits on it. */
export async function noticeOperatorDown(deps: OperatorDownDeps, down: OperatorDown): Promise<OperatorDownOutcome> {
  const qitemId = operatorDownNoticeId(down.episode);
  try {
    if (deps.queue.getById(qitemId)) return { outcome: "already-raised", qitemId };
    const person = personToTell(deps);
    if (!("address" in person)) return { outcome: "no-person", qitemId, why: person.why };
    await deps.queue.create({
      qitemId,
      sourceSession: OPENRIG_SENDER,
      destinationSession: person.address,
      humanIntent: "update",
      summary: OPERATOR_DOWN_SUMMARY,
      body: operatorDownBody(down),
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

/** Watches for the kernel Operator's start ending `attention_required` and raises its notice. The facts are read as the
 *  event is delivered; the row is written after, never inside the event's delivery. */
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
    // One at a time, in event order, so a repeat finds the row the first one wrote.
    pending = pending.then(() => noticeOperatorDown(deps, found)).then((outcome) => { deps.onOutcome?.(outcome); }, () => {});
  });
  return { stop, settled: () => pending };
}
