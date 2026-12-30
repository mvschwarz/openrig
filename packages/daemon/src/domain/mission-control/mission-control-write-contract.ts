// PL-005 Phase A: Mission Control write-contract — atomic 7-verb actions.
//
// LOAD-BEARING. Per PRD § Acceptance Criteria + slice IMPL § Guard
// Checkpoint Focus item 2: each of 7 verbs is one atomic transaction.
// The 4-step `handoff` shape (source-update + destination-create +
// opt-in best-effort notify + audit-record append) is the canonical
// proof case; other 6 verbs follow the same atomic-update + audit
// shape with verb-specific metadata.
//
// Composition (one db.transaction per verb call):
//   1. Verify the target qitem exists and isn't already terminal.
//   2. Compute the verb-specific queue mutation via Phase D's
//      QueueRepository.updateWithinTransaction (preserves Phase A
//      hot-potato closure validation; emits queue.updated event).
//   3. For handoff: also call QueueRepository.createWithinTransaction
//      to make the destination packet (the same outer txn).
//   4. Append the mission_control_actions audit record with before +
//      after state snapshots.
//   5. Persist the mission_control.action_executed event.
//
// Post-commit (outside the transaction): the event envelope drains to
// subscribers, then opt-in best-effort transport notify runs. Notify failure
// does NOT roll back durable mutations (PRD invariant: "notify failure does
// NOT roll back durable mutations").
//
// Verb mappings:
//   approve   → state="done",        closure_reason="no-follow-on"
//   deny      → state="done",        closure_reason="denied"
//   route     → state="done",        closure_reason="handed_off_to",
//                closure_target+handed_off_to=<route target>;
//                creates new qitem at the route target (1-hop)
//   annotate  → no queue mutation; audit record only (annotation field
//                attached to mission_control_actions)
//   hold      → state="blocked",     closure_reason="blocked_on",
//                closure_target+blocked_on=<reason text>
//   drop      → state="done",        closure_reason="canceled",
//                closure_target=<reason>
//   handoff   → state="handed-off",  closure_reason="handed_off_to",
//                closure_target+handed_off_to=<destination>;
//                creates new qitem at destination (4-step canonical)

import { ulid } from "ulid";
import type { NotifyRegister } from "../event-bus.js";
import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import type { EventBus } from "../event-bus.js";
import { humanAnswerId, isStepQuestion, isBlockerLive, isTypedGateBlocker, mcOperationTag, UNATTRIBUTED_ACTOR, QueueRepositoryError, type QueueRepository, type QueueItem } from "../queue-repository.js";
import { askBackRoute, terminalAnswerMeaning } from "../receiver-context.js";
import type { PersistedEvent } from "../types.js";
import {
  MissionControlActionLog,
  MissionControlActionLogError,
  type MissionControlVerb,
} from "./mission-control-action-log.js";
import { isHumanSeatSessionRef } from "../session-name.js";
import { humanAnswerText, formatHumanAnswers, unansweredQuestions, type HumanAnswers, type HumanQuestion } from "@openrig/work-rules/human-questions";
import { nativeAnswerReach, nativeAskPastWindow, nativePermissionHook, nativeWordsQitemId, plainYesOrNo, runnerPermissionOrigin, WORDS_PASSED_NOTE } from "../runner-permissions.js";
import { isHostPairingAsk } from "../hosts/pairing-ask.js";
import { loadDialHomeConfig } from "../hosts/home-dialer.js";

/** The terminal's act, which names no responder: the generic human seat the web UI also records, read as explicitly
 *  unattributed, never a person. */
export const UNNAMED_PRIMARY_USER = UNATTRIBUTED_ACTOR;
/** Verbs that settle what a person was asked. */
const SETTLING_VERBS = new Set<MissionControlVerb>(["approve", "deny", "resolve", "answer"]);
/** The route a network member's agent answers by (rig_question_answer's audit notes): such a request is admitted again at
 *  commit (admitMember). */
const NETWORK_MEMBER_ROUTE = "network-member";
/** The route a linked computer's home forwards an admitted person's act by (its audit notes: person { name, id }, home, and
 *  actedBy when a visitor acts for them): admitted by the link itself (admitHomePerson), with no local person record. */
const LINKED_HOME_ROUTE = "linked-home";
/** The person a linked computer's home vouches for, as the record names them: "<name> on <home>", and "by <actedBy> for <name>"
 *  when an admitted visitor acted for them. */
export interface HomeVouch { name: string; home: string; actedBy?: string }
/** One line of a name, at most 120 characters, or null. */
const shortLine = (v: unknown): string | null => {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t && t.length <= 120 && !/[\u0000-\u001f\u007f]|\p{Cf}/u.test(t) ? t : null;
};
/** "<name> on <home>, as <home> reported", or "<visitor> for <name> on <home>, as …" when an admitted visitor acted for them: the
 *  computer records the home's word, which it can't check itself. */
export const vouchedWords = (v: HomeVouch): string => `${v.actedBy ? `${v.actedBy} for ${v.name}` : v.name} on ${v.home}, as ${v.home} reported`;
/** An act that came through this computer's home, once its answer is recorded: its audit notes name the question it took and the
 *  transition it wrote, vouched or not, so the home's words for an answer are read from the record of the act that wrote it alone
 *  (QueueRepository.answerContributors): never another act's, and never an older vouch over a registered person's ordinary answer. */
const answeredQuestion = (input: MissionControlActionInput, recorded: { questionId?: string; transitionId?: number }): MissionControlActionInput =>
  input.auditNotes?.route === LINKED_HOME_ROUTE && recorded.questionId && recorded.transitionId !== undefined
    ? { ...input, auditNotes: { ...input.auditNotes, answered: recorded.questionId, answeredIn: recorded.transitionId } } : input;
/** The verbs a home person's act may be: what the home's Studio sends: answer, resolve, annotate. Anything else is refused. */
const LINKED_HOME_VERBS = new Set<MissionControlVerb>(["answer", "resolve", "annotate"]);
/** A person's address as a home forwards it: <entity>@external, never a seat, a shared channel or the unnamed terminal user. */
const EXTERNAL_PERSON = /^[a-z0-9][a-z0-9._-]{0,120}@external$/i;

/** The binding a network member's request was admitted by, as its route's audit notes name it (`binding`): its id, and
 *  the enrollment it was made through or, for one made with a hub URL, that URL. Null when the notes name one that can't
 *  be read. */
function admittedBinding(value: unknown): { id: string; enrollment?: string; hubUrl?: string } | null {
  const { id, enrollment, hubUrl } = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  if (typeof id !== "string" || id === "" || (typeof enrollment !== "string" && typeof hubUrl !== "string")) return null;
  return { id, ...(typeof enrollment === "string" ? { enrollment } : { hubUrl: hubUrl as string }) };
}

export class MissionControlWriteContractError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "MissionControlWriteContractError";
  }
}

export interface MissionControlActionInput {
  verb: MissionControlVerb;
  qitemId: string;
  actorSession: string;
  /** P21 era-stamp: how actorSession was established. The route passes `transport:v1` (derived from
   *  the transport chokepoint); omitted/null ⇒ claimed-era, never re-labeled. Recorded on the audit row. */
  identityProvenance?: string | null;
  writerRuntime?: string;
  /** Required for `route` and `handoff`. */
  destinationSession?: string;
  /** Body for the new packet on `route`/`handoff`; defaults to source body. */
  body?: string;
  /** Required for `annotate`. */
  annotation?: string;
  /** Required for `hold` and `drop`; optional advisory text otherwise. */
  reason?: string;
  /** OPR.0.4.4.19 FR-7 — required for `resolve`: the human's non-empty
   *  decision text. Lands durably in queue_transitions.transition_note. */
  decision?: string;
  /** For `resolve` of a decision parked on the person it asked, from Slack: their typed words, also stored as its answer in
   *  the same transaction as the resume. Set in process only; the route never passes it. */
  answerText?: string;
  /** For `answer`: the question and option the person chose. Without an option, `decision` is their typed answer: to
   *  `questionId` when given, else to the first unanswered question. On an ask with several questions it answers only that
   *  question, and the ask stays open until every question has an answer (#3556). */
  questionId?: string;
  optionId?: string;
  /** For `answer` with `decision`: close the whole ask with these words now, even with questions unanswered (the words go
   *  under the first unanswered one, as before). */
  closeAsk?: boolean;
  /** Operator-supplied audit context. */
  auditNotes?: Record<string, unknown>;
  /** The daemon that forwarded this request (its X-OpenRig-Relay stamp), or null. A linked computer admits a person its home
   *  vouches for only when this is the home it linked to (admitHomePerson). */
  relayedFrom?: string | null;
  /** Whether the request came over this machine's own link to its home (the reverse-channel dialer's per-boot mark, home-link-mark.ts),
   *  set by the route from that mark alone. A home person is admitted only with it. */
  viaHomeLink?: boolean;
  /** Set in process only, by admitHomePerson: the person this linked computer's home vouches for, named for the record. The
   *  route never passes it. */
  vouched?: HomeVouch;
  /** Set in process only, by asActor: a person registered here whose act came through this computer's home, by that home's name, so
   *  the record says the hop. The route never passes it. */
  viaHome?: string;
  /** `primary-user`: the person at the terminal acts (the TUI), whoever was asked. The terminal's claimed actor is the
   *  Feed's recipient-derived value, not who typed, so the act is recorded as human@host, explicitly unattributed, never
   *  the default person or the claim; the audit notes say whose ask it was. Only a request with no transport identity
   *  carries it. A surface that knows its person sends them without it. */
  authority?: "primary-user";
  /** #2446, opt-in: the `decisionRevision` the caller read. A settling act then runs only on that decision; omitted, the
   *  act and its result are exactly as before. An `operationId` in `auditNotes` lets a retry be answered from the record. */
  expectedRevision?: string;
  /** In-process app submission composition, including reconciliation across later actions. Never accepted from legacy
   * route input. Hooks run synchronously inside the owning mutation transaction; the immutable audit retains the receipt. */
  appSubmission?: {
    checkpoint: (item: QueueItem) => void;
    verify: () => void;
    finalize: (result: MissionControlActionResult) => Record<string, unknown>;
  };
  /**
   * For handoff: opt-in best-effort wake. Default true (PL-004 Phase A R1
   * pattern: durable + waking by default; operators opt out for cold queues).
   * notify failure does NOT roll back durable state.
   */
  notify?: boolean;
}

export interface MissionControlActionResult {
  actionId: string;
  verb: MissionControlVerb;
  qitemId: string;
  closedQitem: QueueItem | null;
  createdQitemId: string | null;
  notifyAttempted: boolean;
  notifyResult: string | null;
  auditedAt: string;
  /** For `answer`: recorded with questions still open, or answered (returned to the asker, and the ask closed). */
  /** unplaced: the person's words went back to the asker without going under a question, and no answer changed (#3556). */
  /** judging: the person's own words on a seat's permission prompt went to their conversation's agent to judge; they allowed
   *  or denied nothing themselves. */
  answer?: { outcome: "recorded" | "answered"; unanswered: string[]; message?: string; unplaced?: true; judging?: true; notNotified?: true;
    /** kept: the asker's rig isn't known here, so the unplaced words are kept on the ask, not delivered. */
    kept?: true };
  /** With expectedRevision only: the decision's revision as saved. */
  decisionRevision?: string;
  /** With expectedRevision only: this retry is the caller's own committed operation, answered from its record. */
  reconciled?: true;
  /** With expectedRevision on a verb that doesn't settle a decision: it wasn't checked, and the act ran as without it. */
  revisionNote?: string;
}

interface WriteContractDeps {
  db: Database.Database;
  eventBus: EventBus;
  queueRepo: QueueRepository;
  actionLog: MissionControlActionLog;
  now?: () => Date;
  /** The home this computer linked to (dial-home.json's homeHostId), or null when it isn't linked. Unset: read from the file. */
  homeHostId?: () => string | null;
}

/** Why typed words couldn't go under a question; such words go back to the asker unplaced (#3556). */
const UNPLACED_WORDS = new Set(["unknown-question", "no-questions", "no-unanswered-question", "set-complete"]);

export class MissionControlWriteContract {
  private readonly db: Database.Database;
  private readonly eventBus: EventBus;
  private readonly queueRepo: QueueRepository;
  private readonly actionLog: MissionControlActionLog;
  private readonly now: () => Date;
  private readonly homeHostId: () => string | null;

  constructor(deps: WriteContractDeps) {
    this.db = deps.db;
    this.eventBus = deps.eventBus;
    this.queueRepo = deps.queueRepo;
    this.actionLog = deps.actionLog;
    this.now = deps.now ?? (() => new Date());
    this.homeHostId = deps.homeHostId ?? (() => loadDialHomeConfig()?.homeHostId ?? null);
  }

  /**
   * Execute one verb. Atomic at the durable layer: queue mutation +
   * audit record + event persistence in one transaction. Post-commit:
   * notify subscribers + opt-in transport wake (handoff only).
   */
  async act(input: MissionControlActionInput): Promise<MissionControlActionResult> {
    if (input.expectedRevision === undefined) return this.actOn(input);
    // Only the settling verbs compare it. Another verb acts as today, and says the revision wasn't checked.
    if (!SETTLING_VERBS.has(input.verb)) {
      return { ...await this.actOn(input), revisionNote: `expectedRevision isn't checked for ${input.verb}; only answer, resolve, approve and deny compare it.` };
    }
    // #2446: the act runs only on the decision its caller read. No await separates this check from the act's first
    // write, so no other request in this daemon changes the decision in between. The one path whose first write follows
    // an await, a typed answer to a runner's permission ask, compares again before it (answerAsk).
    const operation = typeof input.auditNotes?.operationId === "string" ? operationFingerprint(input) : null;
    const item = this.queueRepo.getById(input.qitemId);
    const current = item ? this.queueRepo.decisionRevision(item) : null;
    if (item && current !== input.expectedRevision) {
      // Stable app submissions own historical receipts. Legacy callers reconcile only the latest action: a later
      // person's answer must still invalidate an old partial submission, even when its operation remains in history.
      const last = input.appSubmission && operation
        ? this.actionLog.findOperation(input.qitemId, operation)
        : this.actionLog.listForQitem(input.qitemId, 1)[0];
      // The caller's own committed operation retried after an uncertain result: answered from its record, nothing written.
      if (operation && last?.auditNotes?.operation === operation) {
        // The person's own words on a seat's permission prompt, passed to their conversation's agent to judge: the retry says so
        // again (judging), so it never reads as a decision.
        // Its receipt is the first answer's, from what Core recorded: the words' row, and whether its agent was notified.
        const judging = input.verb === "answer" && nativePermissionHook(item) !== null
          && this.queueRepo.closingTransition(item.qitemId, item.state)?.transitionNote?.startsWith(WORDS_PASSED_NOTE) === true;
        const delivered = judging ? nativeWordsQitemId(item.qitemId) : null;
        return { actionId: last.actionId, verb: input.verb, qitemId: input.qitemId, closedQitem: item, createdQitemId: null,
          notifyAttempted: false, notifyResult: null, auditedAt: last.actedAt, reconciled: true, decisionRevision: current!,
          ...(delivered ? { answer: wordsPassedAnswer(delivered, this.queueRepo.wakeNotRetained(delivered)) } : {}) };
      }
      const withoutOwnReply =
        operation && input.verb === "answer"
          ? this.queueRepo.decisionRevision(item, { excludeOperationReply: operation })
          : current;
      if (withoutOwnReply !== input.expectedRevision) {
        // A conversation question answered meanwhile, in the conversation or here: say where and when.
        const already = input.verb === "answer" ? this.alreadyAnswered(item) : null;
        if (already) throw already;
        throw this.revisionChanged(item, current!);
      }
    }
    const result = await this.actOn(operation ? { ...input, auditNotes: { ...input.auditNotes, operation } } : input);
    const saved = this.queueRepo.getById(input.qitemId);
    return saved ? { ...result, decisionRevision: this.queueRepo.decisionRevision(saved) } : result;
  }

  /** A guarded act's decision changed since its revision was read: nothing was written, and the caller gets what's saved. */
  private revisionChanged(item: QueueItem, current: string): MissionControlWriteContractError {
    const last = this.actionLog.listForQitem(item.qitemId, 1)[0];
    return new MissionControlWriteContractError("decision_revision_changed",
      `qitem ${item.qitemId} changed since this revision was read, so nothing was written. Read it again for the current decision.`,
      { qitemId: item.qitemId, currentRevision: current, state: item.state, humanAnswers: item.humanAnswers ?? null,
        lastAction: last ? { actionId: last.actionId, verb: last.actionVerb, actorSession: last.actorSession, actedAt: last.actedAt, auditNotes: last.auditNotes } : null });
  }

  private async actOn(input: MissionControlActionInput): Promise<MissionControlActionResult> {
    if (input.verb === "annotate") {
      return this.annotateOnly(input);
    }
    if (input.verb === "resolve") {
      return this.resolveParked(input);
    }
    if (input.verb === "answer") {
      return this.answerAsk(input);
    }

    const source = this.requireMutableQitem(input.qitemId);
    // Dismiss closes only an open update: a failed, denied or canceled one is already closed, and stays as it is.
    if (input.verb === "dismiss" && !isBlockerLive(source.state)) {
      throw new MissionControlWriteContractError("qitem_already_terminal",
        `qitem ${input.qitemId} is already closed (state=${source.state}), so it can't be dismissed; nothing was written.`,
        { qitemId: input.qitemId, state: source.state });
    }
    // Dismiss closes only an informational update addressed to a person; a request is answered, never dismissed.
    if (input.verb === "dismiss" && (source.humanIntent !== "update" || !isHumanSeatSessionRef(source.destinationSession))) {
      throw new MissionControlWriteContractError("not_an_update",
        `qitem ${input.qitemId} isn't an informational update addressed to a person, so it can't be dismissed; nothing was written.`,
        { qitemId: input.qitemId, state: source.state });
    }
    // Whose ask this settles: the person a row is parked on, else a person it's addressed to. A dismissed update is
    // always its recipient's, whoever it's parked on.
    const parkedOn = source.state === "blocked" && source.blockedOn && isHumanSeatSessionRef(source.blockedOn) ? source.blockedOn : null;
    const asked = input.verb === "dismiss" ? source.destinationSession
      : parkedOn ?? (this.queueRepo.isPersonAddress(source.destinationSession) ? source.destinationSession : null);
    const acting = this.asActor(input, runnerPermissionOrigin(source) && this.queueRepo.answersAsk(source, input.actorSession) ? null : asked, source);
    input = acting.input;

    // A runner's permission ask approved or denied from the Feed or Steering is the person's answer, as a click on its
    // options is: a yes or a no that goes the same way, to the receiving agent to decide, or straight to the request
    // where no agent can.
    if ((input.verb === "approve" || input.verb === "deny") && source.state === "pending" && runnerPermissionOrigin(source)) {
      const verb = input.verb;
      return this.recordAnswer(input, snapshotQitem(source), verb === "approve" ? "yes" : "no", { outcome: "answered", unanswered: [] }, null, {
        primaryUser: input.authority === "primary-user",
        allowAlreadyDone: false,
        onUnclosed: () => new MissionControlWriteContractError("answer_not_closed",
          `The ${verb} on ${input.qitemId} wasn't recorded as an answer: it changed meanwhile, or couldn't be passed on. Read it again.`, { qitemId: input.qitemId }),
      });
    }

    if ((input.verb === "route" || input.verb === "handoff") && !input.destinationSession) {
      throw new MissionControlWriteContractError(
        "destination_required",
        `verb=${input.verb} requires destinationSession`,
        { verb: input.verb },
      );
    }

    const evaluatedAt = this.now().toISOString();
    const closure = verbToClosure(input);
    const beforeSnapshot = snapshotQitem(source);
    let createdQitemId: string | null = null;
    let createdDestination: string | undefined;
    let createdNudge: boolean | undefined;
    let actionEntry: ReturnType<MissionControlActionLog["record"]> | null = null;
    let dropNotice: ReturnType<QueueRepository["returnDropToAsker"]> | null = null;
    try {
      this.eventBus.withNotifyEnvelope((register) => {
        // 1. Close/transition the source via Phase A's queue closure primitive.
        const closeResult = this.queueRepo.updateWithinTransaction({
          qitemId: input.qitemId,
          actorSession: input.actorSession,
          writerRuntime: input.writerRuntime,
          state: closure.state,
          closureReason: closure.closureReason,
          closureTarget: closure.closureTarget ?? undefined,
          handedOffTo: closure.handedOffTo,
          blockedOn: closure.blockedOn,
          transitionNote: `mission-control:${input.verb}${input.reason ? ` (${input.reason})` : ""}${acting.note}`,
        });
        register(closeResult.persistedEvent);

        // A drop tells the asker it was canceled, and why, in this same transaction (returnDropToAsker); its wake goes after the commit.
        if (input.verb === "drop") dropNotice = this.queueRepo.returnDropToAsker({ dropped: source, actorSession: input.actorSession,
          reason: input.reason ?? "no reason given", identityProvenance: input.identityProvenance ?? null });

        // 2. For route/handoff: create the destination packet in same txn.
        if ((input.verb === "route" || input.verb === "handoff") && input.destinationSession) {
          // A runner's permission ask passed to a colleague: the colleague decides, so a person gets the agent's options
          // (found back along the handoffs when it came through an agent seat), and the row records what it was handed
          // from, as the queue's own handoff does, so the request follows it exactly.
          const permission = runnerPermissionOrigin(source) !== null;
          const questions = permission && this.queueRepo.isPersonAddress(input.destinationSession) ? this.queueRepo.permissionQuestionsFor(source) : null;
          const created = this.queueRepo.createWithinTransaction({
            sourceSession: input.actorSession,
            writerRuntime: input.writerRuntime,
            destinationSession: input.destinationSession,
            body: input.body ?? source.body,
            priority: source.priority,
            tier: source.tier ?? undefined,
            summary: source.summary,
            evidenceRef: source.evidenceRef,
            evidenceRefRoots: source.evidenceRefRoots,
            tags: source.tags
              ? [...source.tags, `mission-control:${input.verb}`]
              : [`mission-control:${input.verb}`],
            chainOfRecord: [...(source.chainOfRecord ?? []), input.qitemId],
            ...(permission ? { handedOffFrom: input.qitemId } : {}),
            ...(questions ? { humanIntent: "decision" as const, humanAlert: true, humanQuestions: questions } : {}),
            // Default nudge handled post-commit per Phase D pattern.
            nudge: input.notify,
          });
          createdQitemId = created.qitemId;
          createdDestination = created.destinationSession;
          createdNudge = created.nudge;
          register(created.persistedEvent);
          // P34: stage the successor's WAKE INTENT inside this transaction, so the
          // close and the durable wake commit as ONE act or NONE. The pane write
          // itself stays post-commit (reversed-never).
          this.queueRepo.stageHandoffWake(
            created.qitemId,
            input.actorSession,
            created.destinationSession,
            input.identityProvenance ?? null,
            created.nudge,
          );
        }

        // 3. Append the audit record. Snapshot the closed qitem state.
        const closedQitem = this.queueRepo.getById(input.qitemId);
        const afterSnapshot = closedQitem ? snapshotQitem(closedQitem) : null;
        actionEntry = this.actionLog.record({
          actionVerb: input.verb,
          qitemId: input.qitemId,
          actorSession: input.actorSession,
          actedAt: evaluatedAt,
          beforeState: beforeSnapshot,
          afterState: afterSnapshot,
          reason: input.reason ?? null,
          annotation: input.annotation ?? null,
          notifyAttempted: false,
          notifyResult: null,
          auditNotes: input.auditNotes ?? null,
          identityProvenance: input.identityProvenance ?? null, // P21 era-stamp on the audit row
        });

        // 4. Persist the mission_control.action_executed event in same txn.
        register(
          this.eventBus.persistWithinTransaction({
            type: "mission_control.action_executed",
            actionId: actionEntry.actionId,
            actionVerb: input.verb,
            qitemId: input.qitemId,
            actorSession: input.actorSession,
          }),
        );

        // P34: the W1 seam, run as the LAST statement of this transaction. If this
        // act terminally closed the source AND created a successor, the successor's
        // wake intent must be durable in the SAME transaction — otherwise the whole
        // act rolls back here rather than committing an executed-but-unwoken item.
        // A non-terminal transition (the `hold` park) returns early inside the
        // primitive itself (queue-repository.ts, isTerminalState), so park callers
        // are untouched by construction; a terminal close with NO successor has
        // nothing to wake and is not paired here.
        if (createdQitemId && createdDestination) {
          this.queueRepo.assertTerminalClosureHasIntent(input.qitemId, createdQitemId, createdNudge);
        }
      });
    } catch (err) {
      if (err instanceof MissionControlActionLogError) {
        throw new MissionControlWriteContractError(err.code, err.message, err.details);
      }
      throw err;
    }

    // Post-commit best-effort notify on handoff/route. Default true per
    // PL-004 R1 pattern; failure does NOT roll back durable mutations.
    let notifyAttempted = false;
    let notifyResult: string | null = null;
    if (createdQitemId && createdDestination && (input.verb === "route" || input.verb === "handoff")) {
      try {
        // V0.3.1 slice 23: thread actorSession as the source so the
        // nudge envelope shows where the route/handoff came from.
        // P34: deliver through the SHARED staged-intent path, not maybeNudge —
        // it claims and finalizes the intent row this txn staged, so the startup
        // recovery sweep cannot send the same wake a second time. With no intent
        // store attached it falls back to the pre-W1 best-effort nudge.
        await this.queueRepo.deliverWakeForSuccessor(
          createdQitemId,
          createdDestination,
          createdNudge,
          input.actorSession,
        );
        notifyAttempted = createdNudge !== false;
        notifyResult = notifyAttempted ? "attempted-best-effort" : "skipped";
      } catch (err) {
        notifyAttempted = true;
        notifyResult = `failed:${err instanceof Error ? err.message : String(err)}`;
      }
    }

    // A drop's notice to the asker: written with its wake staged (delivery follows the commit) or held by the asker's guard, written
    // but its wake not staged, not written (each miss is on the dropped row), or not owed (the asker dropped it). Never "told":
    // staging isn't delivery.
    // Set inside the transaction's callback, which TypeScript's narrowing doesn't follow.
    const notice = dropNotice as ReturnType<QueueRepository["returnDropToAsker"]> | null;
    if (notice && "noticeId" in notice) {
      notifyAttempted = true;
      notifyResult = notice.wake === "not-staged" ? `asker-notice-not-woken:${notice.noticeId}: ${notice.why}`
        : `asker-notice-${notice.wake}:${notice.noticeId}`;
    }
    else if (notice && "failed" in notice) { notifyAttempted = true; notifyResult = `failed:${notice.failed}`; }
    return {
      actionId: actionEntry!.actionId,
      verb: input.verb,
      qitemId: input.qitemId,
      closedQitem: this.queueRepo.getById(input.qitemId),
      createdQitemId,
      notifyAttempted,
      notifyResult,
      auditedAt: evaluatedAt,
    };
  }

  /**
   * Annotate has no queue mutation — only an audit record + event.
   * Still wrapped in a transaction so the audit + event are atomic.
   */
  private async annotateOnly(input: MissionControlActionInput): Promise<MissionControlActionResult> {
    if (!input.annotation) {
      throw new MissionControlWriteContractError(
        "annotation_required",
        `verb=annotate requires annotation`,
        { verb: input.verb },
      );
    }
    const source = this.requireMutableQitem(input.qitemId);
    // The same actor rule as every other verb: a channel never annotates, and the terminal's authority names the primary
    // user. An annotation settles no ask.
    input = this.asActor(input, null, source).input;
    const snapshot = snapshotQitem(source);
    const evaluatedAt = this.now().toISOString();
    let actionEntry: ReturnType<MissionControlActionLog["record"]> | null = null;
    const persistedEvents: PersistedEvent[] = [];

    const txn = this.db.transaction(() => {
      actionEntry = this.actionLog.record({
        actionVerb: "annotate",
        qitemId: input.qitemId,
        actorSession: input.actorSession,
        actedAt: evaluatedAt,
        beforeState: snapshot,
        afterState: snapshot,
        annotation: input.annotation!,
        auditNotes: input.auditNotes ?? null,
        identityProvenance: input.identityProvenance ?? null, // P21 era-stamp on the audit row
      });
      persistedEvents.push(
        this.eventBus.persistWithinTransaction({
          type: "mission_control.action_executed",
          actionId: actionEntry.actionId,
          actionVerb: "annotate",
          qitemId: input.qitemId,
          actorSession: input.actorSession,
        }),
      );
    });
    txn();
    for (const e of persistedEvents) this.eventBus.notifySubscribers(e);

    return {
      actionId: actionEntry!.actionId,
      verb: "annotate",
      qitemId: input.qitemId,
      closedQitem: this.queueRepo.getById(input.qitemId),
      createdQitemId: null,
      notifyAttempted: false,
      notifyResult: null,
      auditedAt: evaluatedAt,
    };
  }

  /**
   * OPR.0.4.4.19 FR-7 — resolve + unpark (all six arch rails encoded):
   *
   *   1. A verb in the mission-control family (this method), NOT an overload
   *      of annotate/route.
   *   2. The decision text lands durably + queryably in
   *      queue_transitions.transition_note with actor_session = the
   *      resolving session (the composer reads it there forever).
   *   3. Unpark = blocked → in-progress via the Phase-A enum-validated
   *      update (no state-machine change) + the existing nudge machinery.
   *   4. Resolution routes BACK to the parked owner — the qitem keeps its
   *      destination; no new potato owner is ever created here.
   *   5. Human parks required summary + evidence_ref; human and typed-gate
   *      resolution requires NON-EMPTY decision/evidence text, daemon-enforced.
   *   6. The human acts on the surface/feed card; this is the ONE write
   *      path (POST /api/mission-control/action verb=resolve) — the CLI
   *      wrapper is a thin client of the same endpoint.
   *
   * NON-CLOSURE by contract: verbToClosure has NO resolve mapping — a
   * resolved qitem is state=in-progress with closure_reason still null.
   * One transaction: transition + decision note + audit row + events.
   * The owner nudge (carrying the decision text) is post-commit
   * best-effort — the unpark is never lost to a transport failure (BR-8).
   */
  private async resolveParked(input: MissionControlActionInput): Promise<MissionControlActionResult> {
    const decision = input.decision?.trim();
    if (!decision) {
      throw new MissionControlWriteContractError(
        "decision_required",
        "verb=resolve requires non-empty decision text — a park without a recorded decision is exactly what this primitive exists to kill",
        { verb: input.verb },
      );
    }
    const source = this.queueRepo.getById(input.qitemId);
    if (!source) {
      throw new MissionControlWriteContractError(
        "qitem_not_found",
        `qitem ${input.qitemId} not found`,
        { qitemId: input.qitemId },
      );
    }
    const humanPark = source.blockedOn !== null && this.queueRepo.isPersonAddress(source.blockedOn);
    if (source.state !== "blocked" || (!humanPark && !isTypedGateBlocker(source.blockedOn))) {
      throw new MissionControlWriteContractError(
        "qitem_not_leg1_parked",
        `verb=resolve requires state=blocked on a human seat or a well-formed external:, fold:, auth: or host: gate; ` +
          `qitem ${input.qitemId} is state=${source.state}, blocked_on=${source.blockedOn ?? "null"}. ` +
          `Re-resolving an already-resolved item is a no-op error, not a double transition.`,
        { qitemId: input.qitemId, state: source.state, blockedOn: source.blockedOn },
      );
    }
    // Only a person was asked; a typed gate has no asked person. Another registered person settles it as themselves, and
    // the record names the person asked. A network member's request is admitted again here (asActor), by the seat that
    // parked the row: no await separates that check from the resume below.
    const acting = this.asActor(input, humanPark ? source.blockedOn : null, source);
    input = acting.input;

    const evaluatedAt = this.now().toISOString();
    const beforeSnapshot = snapshotQitem(source);
    let actionEntry: ReturnType<MissionControlActionLog["record"]> | null = null;
    try {
      this.eventBus.withNotifyEnvelope((register) => {
        // Rail 2+3: blocked → in-progress; decision text = transition_note;
        // actor_session = the resolving session. Only a human park records a
        // human-decision ceremony; typed gates record satisfaction evidence. Emits
        // queue.updated (the P2 refresh-after-action contract). The repository
        // clears blocked_on on exit; the audit's beforeState retains the park.
        // A typed answer commits with the resume, so neither can land without the other.
        if (humanPark && input.answerText !== undefined) this.queueRepo.recordParkedTypedReply(input.qitemId, input.answerText);
        const updateResult = this.queueRepo.updateWithinTransaction({
          qitemId: input.qitemId,
          actorSession: input.actorSession,
          writerRuntime: input.writerRuntime,
          state: "in-progress",
          transitionNote: humanPark ? `${decision}${acting.note}` : `Blocker ${source.blockedOn} resolved: ${decision}`,
          ownerNotificationKind: humanPark ? "human-decision-resolved" : undefined,
        });
        register(updateResult.persistedEvent);

        const resolvedQitem = this.queueRepo.getById(input.qitemId);
        actionEntry = this.actionLog.record({
          actionVerb: "resolve",
          qitemId: input.qitemId,
          actorSession: input.actorSession,
          actedAt: evaluatedAt,
          beforeState: beforeSnapshot,
          afterState: resolvedQitem ? snapshotQitem(resolvedQitem) : null,
          reason: decision,
          auditNotes: input.auditNotes ?? null,
          identityProvenance: input.identityProvenance ?? null, // P21 era-stamp on the audit row
        });

        register(
          this.eventBus.persistWithinTransaction({
            type: "mission_control.action_executed",
            actionId: actionEntry.actionId,
            actionVerb: "resolve",
            qitemId: input.qitemId,
            actorSession: input.actorSession,
          }),
        );
      });
    } catch (err) {
      if (err instanceof MissionControlActionLogError) {
        throw new MissionControlWriteContractError(err.code, err.message, err.details);
      }
      throw err;
    }

    // Rail 3 + BR-8: best-effort nudge to the PARKED OWNER carrying the
    // decision text, after the commit — nudge outcome recorded via the
    // existing last_nudge_* mechanics; a failed nudge never unwinds the
    // unpark.
    let notifyAttempted = false;
    let notifyResult: string | null = null;
    if (input.notify !== false) {
      try {
        await this.queueRepo.maybeNudge(
          input.qitemId,
          source.destinationSession,
          input.notify,
          input.actorSession,
          `${humanPark ? "Decision" : "Blocker"} resolved on ${input.qitemId}: ${decision} — unparked (blocked → in-progress); you still own it.${humanPark ? " Read the recorded decision before continuing: a response is not approval. Resolve records attribution, not consent or authority; a denial, question, condition, changed decision or authorized override keeps its meaning." : ""} Check your queue.`,
          "agent", { explicit: true },
        );
        notifyAttempted = true;
        notifyResult = "attempted-best-effort";
      } catch (err) {
        notifyAttempted = true;
        notifyResult = `failed:${err instanceof Error ? err.message : String(err)}`;
      }
    }

    return {
      actionId: actionEntry!.actionId,
      verb: "resolve",
      qitemId: input.qitemId,
      closedQitem: this.queueRepo.getById(input.qitemId),
      createdQitemId: null,
      notifyAttempted,
      notifyResult,
      auditedAt: evaluatedAt,
    };
  }

  /**
   * The person's answer to an ask addressed to them, with the meaning Slack's answers have: a choice (`questionId` +
   * `optionId`) through recordHumanAnswer, which keeps a partial set pending and a complete one final, or their words
   * (`decision`) through resolveDirectHumanReply, placed under the first unanswered question. Once it's answered, the
   * asking seat gets one reply row and then the ask closes once, the order of Slack's own continuation, so a retry never
   * leaves an ask closed with its answer not returned; the reply row's id comes from the ask, so a retry finds the same
   * row, including a return from Slack before the shared ID existed. A committed return wins over a later attempt's
   * words: finish its close and tell the person where their original answer went. No second reply or wake is created.
   */
  private async answerAsk(input: MissionControlActionInput): Promise<MissionControlActionResult> {
    const ask = this.queueRepo.getById(input.qitemId);
    if (!ask) {
      throw new MissionControlWriteContractError("qitem_not_found", `qitem ${input.qitemId} not found`, { qitemId: input.qitemId });
    }
    if (this.queueRepo.isConversationQuestion(ask)) return this.answerConversationQuestion(input, ask);
    const primaryUser = input.authority === "primary-user";
    // Any registered person answers any ask, recorded as themselves; a runner's request keeps its own notes.
    input = this.asActor(input, runnerPermissionOrigin(ask) && this.queueRepo.answersAsk(ask, input.actorSession) ? null : ask.destinationSession, ask).input;
    // The asked person or another registered person answers, or the person at the terminal does on anyone's ask.
    if ((!this.queueRepo.answersAsk(ask, input.actorSession) && !primaryUser && !input.vouched) || ask.humanIntent === "update" || !this.queueRepo.isPersonAddress(ask.destinationSession)) {
      throw new MissionControlWriteContractError("answer_not_recorded",
        `qitem ${input.qitemId} isn't an ask to ${input.actorSession}, so ${input.actorSession} can't answer it.`, { qitemId: input.qitemId });
    }
    // A decision its asker also parked on a person (`--blocked-on human`, the person's own address, or a person seat) still
    // waits on a person's answer, as Slack already takes it (QueueRepository.answersPark). It's answered as that park, as
    // Slack answers one: what this answer finds and writes is keyed to the park's own question (currentParkKey), so an
    // earlier park's answer is never this one's, and the park closes only with the answer that completes it, in that close's
    // transaction. A refused or partial answer leaves the park as it is. A park on anything else (another row, a typed gate,
    // any other gate name) isn't a person's to answer, and is refused below as it was.
    const park = ask.state === "blocked" && ask.blockedOn && this.parkedOnAPerson(ask)
      ? { key: this.queueRepo.currentParkKey(ask.qitemId) ?? `${ask.qitemId}:0`, blockedOn: ask.blockedOn } : undefined;
    const before = snapshotQitem(ask);
    if (ask.relayedAnswers) {
      const afterCommit: Array<() => void> = [];
      let result;
      try {
        result = this.eventBus.withNotifyEnvelope(this.db.transaction((register: NotifyRegister) => {
          // The relayed path answers only a pending ask, so a parked one that carries relayed answers reopens first, in this
          // answer's own transaction: a refused answer leaves it parked.
          if (park) {
            this.queueRepo.update({ qitemId: ask.qitemId, actorSession: input.actorSession, state: "pending", expectState: "blocked",
              transitionNote: `Reopened to take ${input.actorSession}'s answer: this decision was parked on a person (${park.blockedOn}), and a decision already waits on a person's answer.` });
          }
          input.appSubmission?.verify();
          const receipt = this.queueRepo.writeRelayedAnswer({ qitemId: ask.qitemId, actorSession: input.actorSession,
            identityProvenance: input.identityProvenance ?? undefined, nudge: input.notify,
            direct: { questionId: input.questionId, optionId: input.optionId, text: input.decision, primaryUser,
              ...(input.vouched ? { vouched: true, vouchedBy: vouchedWords(input.vouched) } : {}),
              ...(input.closeAsk ? { closeAsk: true } : {}) } },
          { register, afterCommit: wake => { afterCommit.push(wake); } });
          input.appSubmission?.checkpoint(receipt.item);
          return this.recordAnswer(input, before, input.decision ?? input.optionId ?? "", {
            outcome: receipt.historyOnly || receipt.unplaced || receipt.unanswered.length ? "recorded" : "answered",
            ...(receipt.unplaced && !receipt.historyOnly ? { unplaced: true as const } : {}),
            unanswered: (ask.humanQuestions ?? []).filter(q => receipt.unanswered.includes(q.id)).map(q => q.question),
            ...(receipt.historyOnly ? { message: "Answer retained in transfer history; no reply was sent." }
              : receipt.unplaced ? { message: `Reply returned to ${ask.sourceSession} as ${receipt.replyQitemId} without changing any answer.` }
              : receipt.corrected ? { message: `Direct correction returned to ${ask.sourceSession} as ${receipt.replyQitemId}. The relay remains in history.` } : {}),
          }, receipt.replyQitemId, undefined, register);
        }));
      } catch (err) {
        if (err instanceof QueueRepositoryError && err.code === "relayed_answer_refused") {
          throw new MissionControlWriteContractError("answer_not_recorded", err.message);
        }
        throw err;
      }
      for (const wake of afterCommit) wake();
      return result;
    }
    const questions = ask.humanQuestions ?? [];
    // This person's answer already returned: to the ask, or for a park, to that park's question only. A closed ask answered in
    // more than one park says the last one, its own close's (listHumanAnswers).
    const latest = ask.state === "done" ? this.queueRepo.listHumanAnswers(input.qitemId, input.actorSession).at(-1) : undefined;
    const existing = park ? this.queueRepo.currentEpisodeAnswer(input.qitemId, input.actorSession, park.key)
      : latest ? this.queueRepo.getById(latest.qitemId) : this.queueRepo.getHumanAnswer(input.qitemId, input.actorSession, { primaryUser, vouched: input.vouched !== undefined });
    if (existing && (ask.state === "pending" || ask.state === "done" || park)) {
      const decision = questions.length && unansweredQuestions(questions, ask.humanAnswers ?? {}).length === 0
        ? formatHumanAnswers(questions, ask.humanAnswers ?? {}).join("; ") : humanAnswerText(existing.body);
      return this.recordAnswer(
        input,
        before,
        decision,
        {
          outcome: "answered",
          unanswered: [],
          message: `Already answered; the original answer went to ${existing.destinationSession} as ${existing.qitemId}. No new reply was sent.`,
        },
        existing.qitemId,
        ask.state === "pending" || park
          ? {
              primaryUser,
              ...(park ? { park } : {}),
              allowAlreadyDone: false,
              onUnclosed: () =>
                new MissionControlWriteContractError(
                  "answer_not_closed",
                  `The answer is already in ${existing.qitemId}, but ${input.qitemId} didn't close.`,
                  { qitemId: input.qitemId },
                ),
            }
          : undefined,
      );
    }
    // One answer per ask: another person's committed return is the answer. Before anything of this person's is recorded,
    // finish settling the ask with it and say who answered; nothing of theirs is recorded or sent.
    const other = this.queueRepo.committedAnswerFromAnother(input.qitemId, input.actorSession, park?.key);
    if (other) this.answeredByAnother(input, other, primaryUser, park);
    if (ask.state !== "pending" && !park) {
      // A seat's own native prompt that ended: say how, in the words its record keeps (answered in the terminal, moved on, or too
      // late), with the same prompt_ended a conversation's prompt gets, so Studio sends the person to the terminal.
      const ended = nativePermissionHook(ask) && ask.state === "canceled"
        ? this.queueRepo.listTransitions(ask.qitemId).map((t) => t.transitionNote ?? "").reverse()
          .find((note) => note.startsWith("runner-permission-withdrawn") || note.startsWith("runner-permission-stale")) : undefined;
      if (ended) throw new MissionControlWriteContractError("prompt_ended",
        `Too late: ${ended.replace(/^runner-permission-(?:withdrawn|stale) reason=[^:]*: /, "")} Nothing was recorded or sent.`,
        { qitemId: input.qitemId, state: ask.state });
      throw new MissionControlWriteContractError("qitem_already_terminal",
        ask.state === "blocked"
          ? `qitem ${input.qitemId} is blocked on ${ask.blockedOn ?? "an unnamed blocker"}, not on a person's answer, so nothing was recorded or sent.`
          : `qitem ${input.qitemId} is ${ask.state}, not waiting on an answer (it may already be answered), so nothing was recorded or sent.`,
        { qitemId: input.qitemId, state: ask.state, ...(ask.state === "blocked" ? { blockedOn: ask.blockedOn } : {}) });
    }
    const words = input.decision?.trim() ?? "";
    // Typed words that answer one question rather than close the ask: words for a named question, or, on an ask with
    // several questions and some unanswered, words with none named (they take the first unanswered one), unless the person
    // closes the whole ask. Words naming a question always take this path, a one-question ask's too (its answer completes the
    // set, so the ask returns and closes, with an answer_recorded event). A one-question ask's words with no question named
    // close it on the words path as before, and a runner's permission request keeps its own path for words (they go to its
    // receiving agent to judge). Words naming a question on an ask with no questions take this path too: no question can
    // take them, so they go back unplaced and the ask stays open, as main left it open by refusing them.
    const typed = input.optionId === undefined && words !== "" && input.closeAsk !== true && !runnerPermissionOrigin(ask)
      && (input.questionId !== undefined || (questions.length > 1 && unansweredQuestions(questions, ask.humanAnswers ?? {}).length > 0));
    // Words that close the whole ask (closeAsk, a one-question or permission ask) take the words path below, even when the
    // caller named the question.
    const chose = input.optionId !== undefined || typed || (input.questionId !== undefined && !words);
    const pick = { qitemId: input.qitemId, actorSession: input.actorSession, questionId: input.questionId ?? "",
      optionId: input.optionId ?? "", ...(typed ? { text: words } : {}), primaryUser, ...(input.vouched ? { vouched: vouchedWords(input.vouched) } : {}), ...(input.viaHome ? { viaHome: input.viaHome } : {}), ...(park ? { park } : {}) };
    // A complete set whose return didn't finish (it failed, or the process stopped): sending again returns exactly those
    // recorded answers, never a bare close. A park's complete set may be an earlier park's, so a park's retry sends its choice.
    const resume = !park && !chose && !words && questions.length > 0 && unansweredQuestions(questions, ask.humanAnswers ?? {}).length === 0;
    // A set more than one person answered names who gave each answer, the home's words for a person it vouched for: never the
    // final caller's vouch over another person's answer.
    const byWhom = () => {
      const who = this.queueRepo.answerContributors(input.qitemId);
      const named = questions.filter((q) => who.has(q.id)).map((q) => { const w = who.get(q.id)!;
        return { q, actor: w.actor, name: w.actor === input.actorSession && input.vouched ? vouchedWords(input.vouched) : w.vouchedBy ?? w.actor }; });
      return new Set(named.map((x) => x.actor)).size > 1 ? `\nWho answered: ${named.map((x) => `${JSON.stringify(x.q.question)}: ${x.name}`).join("; ")}` : "";
    };
    const answersReply = (answers: HumanAnswers) => `${formatHumanAnswers(questions, answers).join("\n")}${byWhom()}\n\n---\nAnswers (question id → option id): ${JSON.stringify(answers)}\nIn reply to: ${input.qitemId} (its humanAnswers field holds the same)`;
    // A park's kept answer is its own (keptAnswer's park): an earlier park's stays in history and doesn't answer this one.
    const keptBefore = this.queueRepo.keptAnswer(input.qitemId, park?.key);
    let reply: string;
    let wrote = false; // whether this call changed the ask before the return below awaits
    if (keptBefore) {
      // An interrupted close already committed this answer. Do not record a later choice or send replacement words.
      if (keptBefore.actorSession !== input.actorSession) this.keptByAnother(input, keptBefore.actorSession, primaryUser, park);
      reply = keptBefore.words;
    } else if (chose) {
      // A partial app choice, or partial typed words, has no asynchronous return seam: the answer + immutable receipt + audit
      // + events commit under the same envelope. An injected audit failure rolls back the answer too, so a retry of typed
      // words with no question named can't land them on the next question.
      const target = typed && input.questionId === undefined ? unansweredQuestions(questions, ask.humanAnswers ?? {})[0]?.id ?? "" : input.questionId ?? "";
      if ((input.appSubmission || typed) && unansweredQuestions(questions, { ...(ask.humanAnswers ?? {}), [target]: input.optionId ?? "" }).length > 0) {
        return this.withWakesAfterCommit((register, afterCommit) => {
          input.appSubmission?.verify();
          const recorded = this.queueRepo.recordHumanAnswer(pick);
          if (recorded.status !== "recorded") {
            if (typed && UNPLACED_WORDS.has(recorded.reason)) return this.returnUnplacedWords(input, before, ask, words, recorded.reason, register, afterCommit);
            throw new MissionControlWriteContractError("answer_not_recorded", `The answer wasn't recorded: ${recorded.reason}.`,
              { qitemId: input.qitemId, reason: recorded.reason });
          }
          input = answeredQuestion(input, recorded);
          const [just] = formatHumanAnswers(recorded.questions.filter(q => q.id === recorded.questionId), recorded.answers);
          const progress = this.stepProgress(input, recorded, { register, afterCommit });
          return this.recordAnswer(input, before, just ?? `answered ${recorded.questionId}`, {
            outcome: "recorded", unanswered: unansweredQuestions(recorded.questions, recorded.answers).map(q => q.question),
          }, progress, undefined, register);
        });
      }
      // Only an app submission verifies, checkpoints and commits under one transaction and envelope; the ordinary
      // path (a click, or words that complete the set) records directly, so the queue notifies after its own commit, as before.
      const recorded = input.appSubmission
        ? this.eventBus.withNotifyEnvelope(this.db.transaction(() => {
          input.appSubmission!.verify();
          const result = this.queueRepo.recordHumanAnswer(pick);
          if (result.status === "recorded") input.appSubmission!.checkpoint(this.queueRepo.getById(input.qitemId)!);
          return result;
        }))
        : this.queueRepo.recordHumanAnswer(pick);
      if (recorded.status !== "recorded" && typed && UNPLACED_WORDS.has(recorded.reason)) {
        const reason = recorded.reason;
        return this.withWakesAfterCommit((register, afterCommit) => this.returnUnplacedWords(input, before, ask, words, reason, register, afterCommit));
      }
      if (recorded.status !== "recorded") {
        throw new MissionControlWriteContractError("answer_not_recorded", `The answer wasn't recorded: ${recorded.reason}.`,
          { qitemId: input.qitemId, reason: recorded.reason });
      }
      // An already-complete set (an interrupted return) comes back without a write.
      wrote = JSON.stringify(recorded.answers) !== JSON.stringify(ask.humanAnswers ?? {});
      input = answeredQuestion(input, recorded);
      const [just] = formatHumanAnswers(recorded.questions.filter((q) => q.id === recorded.questionId), recorded.answers);
      if (!recorded.complete) {
        // A step marked done with others still open: the asker hears now (stepProgress); any other partial answer waits for the set.
        const progress = wrote ? this.stepProgress(input, recorded) : null;
        return this.recordAnswer(input, before, just ?? `answered ${recorded.questionId}`, {
          outcome: "recorded", unanswered: unansweredQuestions(recorded.questions, recorded.answers).map((q) => q.question) }, progress);
      }
      reply = answersReply(recorded.answers);
    } else if (resume) {
      reply = answersReply(ask.humanAnswers ?? {});
    } else {
      if (!words) {
        throw new MissionControlWriteContractError("decision_required",
          "verb=answer needs a choice (questionId and optionId) or the person's words (decision)", { verb: input.verb });
      }
      const earlier = formatHumanAnswers(questions, ask.humanAnswers ?? {});
      reply = `${words}\n\n---\n${earlier.length ? `Earlier answers: ${earlier.join("; ")}\n` : ""}In reply to: ${input.qitemId}${unansweredQuestions(questions, ask.humanAnswers ?? {}).length ? " (its humanAnswers field holds these words under its first unanswered question)" : ""}`;
    }
    // The asker reads who answered, and whose ask it was: never the asked person when someone else answered.
    const forAsked = ask.destinationSession !== input.actorSession ? ask.destinationSession : null;
    const unattributed = primaryUser && input.actorSession === UNNAMED_PRIMARY_USER;
    const answeredBy = input.vouched ? `Answered by ${vouchedWords(input.vouched)}${forAsked ? `, on ${forAsked}'s ask` : ""}`
      : !forAsked ? `Answered by ${input.actorSession}`
      : unattributed ? `Answered at the terminal by someone OpenRig can't name (${UNNAMED_PRIMARY_USER}), unattributed, on ${forAsked}'s ask`
      : this.queueRepo.isNetworkMember(input.actorSession) ? `Answered by ${input.actorSession}, a network member's agent${typeof input.auditNotes?.association === "string" ? ` associated with ${input.auditNotes.association}` : ""}, on ${forAsked}'s ask`
      : `Answered by ${input.actorSession}, ${primaryUser ? "the primary user at the terminal" : "a registered person"}, on ${forAsked}'s ask`;
    const operation =
      typeof input.auditNotes?.operation === "string" && input.auditNotes.operation.length > 0
        ? input.auditNotes.operation
        : null;
    let returned: QueueItem;
    try {
      returned = await this.queueRepo.createHumanAnswer({
        sourceSession: input.actorSession, destinationSession: ask.sourceSession,
        body: `${reply}\n${answeredBy} in OpenRig.${unattributed ? `\n${terminalAnswerMeaning(UNNAMED_PRIMARY_USER)} ${askBackRoute(this.queueRepo.reachablePerson(forAsked), UNNAMED_PRIMARY_USER, input.qitemId)}` : ""}`,
        summary: `${forAsked && unattributed ? `Unattributed (${UNNAMED_PRIMARY_USER})` : input.vouched ? vouchedWords(input.vouched) : input.actorSession} answered${forAsked ? ` ${forAsked}'s ask` : ""}: ${ask.summary ?? input.qitemId}`,
        tags: [
          "human-answer",
          ...(ask.tags ?? []).filter((t) => /^(project|mission|slice):/.test(t)),
          ...(operation ? [mcOperationTag(operation)] : []),
        ],
        ...(input.appSubmission ? { verifyBeforeCreate: () => input.appSubmission!.verify() } : {}),
        // The reply's linked-home tag is the repository's to add, from this in-process flag: never one of the tags passed in.
        ...(input.vouched ? { vouched: true as const, vouchedBy: vouchedWords(input.vouched) } : {}),
        inboundReplyTo: input.qitemId, ...(input.notify === false ? { nudge: false } : {}),
        // A park's answer is that park's (its ID carries the park), as Slack's is.
        ...(park ? { episodeKey: park.key } : {}),
      });
    } catch (error) {
      throw new MissionControlWriteContractError("answer_not_closed",
        `Returning the answer to ${ask.sourceSession} failed (${(error as Error).message}), so ${input.qitemId} wasn't closed. `
        + (chose || resume ? "Its recorded answers stay on the row; open it again to send them." : "Nothing was recorded; answer again once that's fixed."),
        { qitemId: input.qitemId });
    }
    const replyId = returned.qitemId;
    // An ask whose source's rig isn't known here keeps its first answer on itself (createHumanAnswer): whose it is, and the
    // words. Say where it went.
    const kept = replyId === input.qitemId ? this.queueRepo.keptAnswer(input.qitemId, park?.key) : null;
    input.appSubmission?.verify();
    // Two people answering at once: one answer returns (or is kept), and the other is told whose it was.
    if (kept && kept.actorSession !== input.actorSession) this.keptByAnother(input, kept.actorSession, primaryUser, park);
    if (replyId !== input.qitemId && returned.sourceSession !== input.actorSession) this.answeredByAnother(input, returned, primaryUser);
    // A runner's permission ask is its own answer record (no reply row comes back), so typed words are the person's own.
    // A kept answer is this person's first one, as their returned row would be.
    const decision = kept ? kept.words : chose || resume
      ? formatHumanAnswers(questions, this.queueRepo.getById(input.qitemId)?.humanAnswers ?? {}).join("; ")
      : returned.qitemId === input.qitemId ? words : humanAnswerText(returned.body);
    // Their earlier answer is the one kept, so different words now weren't recorded: they're told so.
    const superseded = kept !== null && ((chose && keptBefore !== null) || (!chose && !resume && words !== kept.words));
    // #2446: on a runner's permission ask (no reply row), a call that changed nothing before the await above (typed words,
    // or a choice whose set was already complete) still has its first write ahead, and the await let other requests in, so
    // a guarded answer compares its revision again here, with no await before the close. A call that wrote was compared
    // before that write.
    if (input.expectedRevision !== undefined && replyId === input.qitemId && !wrote) {
      const now = this.queueRepo.getById(input.qitemId);
      const revision = now ? this.queueRepo.decisionRevision(now) : null;
      if (now && revision !== input.expectedRevision) throw this.revisionChanged(now, revision!);
    }
    return this.recordAnswer(
      input,
      before,
      decision,
      { outcome: "answered", unanswered: [],
        ...(kept ? { message: `${superseded ? `Your earlier answer is kept on ${input.qitemId}, so this one wasn't recorded.` : `Your answer is kept on ${input.qitemId}.`} It couldn't go back to ${ask.sourceSession}: this OpenRig doesn't know that seat's rig, and the ask's history says so.` } : {}) },
      replyId,
      {
        primaryUser,
        ...(park ? { park } : {}),
        allowAlreadyDone: true,
        onUnclosed: () =>
          new MissionControlWriteContractError(
            "answer_not_closed",
            runnerPermissionOrigin(ask)
              ? `Your answer is kept on ${input.qitemId}, but it couldn't be passed to its receiving agent just now, and nothing ran. Answer again, or decide directly: rig seat decide-permission ${input.qitemId} --option <id>.`
              : kept ? `${superseded ? "Your earlier answer" : "Your answer"} is kept on ${input.qitemId}, but it didn't close: it changed meanwhile.${superseded ? " This one wasn't recorded." : ""}`
              : `The answer went back to ${ask.sourceSession} as ${replyId}, but qitem ${input.qitemId} didn't close: it changed meanwhile.`,
            { qitemId: input.qitemId, replyQitemId: replyId },
          ),
      },
    );
  }

  /**
   * The person's answer, from Needs you, to a question a team asked them in their own conversation. Their words, exactly
   * as given, or their answers to its parts once every part has one, settle it once, as the conversation's own close
   * would (settleConversationQuestion): the question closes with them, and the seat that asked gets them back. Whichever
   * place answers first wins, and a second answer is refused with where and when the first was given. A seat's own
   * permission prompt sent there takes the person's pick or plain yes or no here as their own answer
   * (answerNativeConversationPrompt); a runner's request sent there is decided in the conversation.
   */
  private answerConversationQuestion(input: MissionControlActionInput, ask: QueueItem): MissionControlActionResult {
    const primaryUser = input.authority === "primary-user";
    input = this.asActor(input, null, ask).input;
    if (runnerPermissionOrigin(ask) && !nativePermissionHook(ask)) {
      throw new MissionControlWriteContractError("answer_not_recorded",
        `${input.qitemId} is ${ask.sourceSession}'s permission request, sent to your conversation with the team: answer it there. Nothing was recorded or sent.`,
        { qitemId: input.qitemId, askedIn: "conversation" });
    }
    if (!primaryUser && !input.vouched && !this.queueRepo.answersAsk(ask, input.actorSession)) {
      throw new MissionControlWriteContractError("answer_not_recorded",
        `qitem ${input.qitemId} is a question for the person in their own conversation, and ${input.actorSession} isn't a person here, so it can't answer it.`,
        { qitemId: input.qitemId });
    }
    if (runnerPermissionOrigin(ask)) return this.answerNativeConversationPrompt(input, ask);
    const already = this.alreadyAnswered(ask);
    if (already) throw already;
    if (!this.queueRepo.isOpenConversationQuestion(ask)) {
      throw new MissionControlWriteContractError("qitem_already_terminal",
        `qitem ${input.qitemId} is ${ask.state}, not waiting on an answer, so nothing was recorded or sent.`, { qitemId: input.qitemId, state: ask.state });
    }
    const questions = ask.humanQuestions ?? [];
    // One part of a question with parts (Studio answers each part in its own call), taken as a person's ask with questions
    // takes it: recorded on the row, which stays open until every part has an answer; the last part settles it with the
    // whole set. Words with no part named, or a close of the whole ask, settle it at once.
    const part = questions.length > 0 && input.questionId !== undefined && input.closeAsk !== true;
    const option = part || input.optionId === undefined ? undefined
      : questions.find((q) => input.questionId === undefined || q.id === input.questionId)?.options.find((o) => o.id === input.optionId);
    if (!part && input.optionId !== undefined && !option) {
      throw new MissionControlWriteContractError("answer_not_recorded", "The answer wasn't recorded: unknown-option.",
        { qitemId: input.qitemId, reason: "unknown-option" });
    }
    const given = input.decision?.trim() || option?.label || "";
    if (!given && !(part && input.optionId !== undefined)) {
      throw new MissionControlWriteContractError("decision_required",
        "verb=answer on a question in the person's conversation needs their words (decision) or one of its options", { verb: input.verb });
    }
    const before = snapshotQitem(ask);
    try {
      return this.eventBus.withNotifyEnvelope((register) => {
        let words = given;
        if (part) {
          const recorded = this.queueRepo.recordHumanAnswer({ qitemId: ask.qitemId, actorSession: input.actorSession, questionId: input.questionId!,
            optionId: input.optionId ?? "", ...(input.optionId === undefined ? { text: given } : {}), primaryUser, ...(input.vouched ? { vouched: vouchedWords(input.vouched) } : {}), ...(input.viaHome ? { viaHome: input.viaHome } : {}),
            identityProvenance: input.identityProvenance ?? undefined });
          if (recorded.status !== "recorded") {
            const now = this.queueRepo.getById(ask.qitemId);
            throw (now && this.alreadyAnswered(now)) ?? new MissionControlWriteContractError("answer_not_recorded",
              `The answer wasn't recorded: ${recorded.reason}.`, { qitemId: input.qitemId, reason: recorded.reason });
          }
          input = answeredQuestion(input, recorded);
          if (!recorded.complete) {
            const [just] = formatHumanAnswers(recorded.questions.filter((q) => q.id === recorded.questionId), recorded.answers);
            return this.recordAnswer(input, before, just ?? `answered ${recorded.questionId}`, { outcome: "recorded",
              unanswered: unansweredQuestions(recorded.questions, recorded.answers).map((q) => q.question) }, null, undefined, register);
          }
          words = formatHumanAnswers(recorded.questions, recorded.answers).join("\n");
        }
        this.queueRepo.settleConversationQuestion({ qitemId: ask.qitemId, actorSession: input.actorSession, words, expectState: ask.state,
          identityProvenance: input.identityProvenance ?? null, ...(input.vouched ? { vouchedBy: vouchedWords(input.vouched) } : {}) });
        // No reply row when the asker's own work was parked on the question: its release is the return.
        const reply = this.queueRepo.getById(humanAnswerId(ask.qitemId));
        const replyId = reply?.replyTo === ask.qitemId ? reply.qitemId : null;
        return this.recordAnswer(input, before, words, { outcome: "answered", unanswered: [],
          message: `${replyId ? `Your answer went to ${ask.sourceSession} as ${replyId}` : `Your answer is on ${ask.qitemId}, where ${ask.sourceSession} reads it`}, and ${this.queueRepo.isPersonAddress(input.actorSession) ? "your" : "the person's"} conversation shows it answered.` },
        replyId, undefined, register);
      });
    } catch (err) {
      // The conversation answered meanwhile: say where and when, as for any second answer.
      if (err instanceof QueueRepositoryError && (err.code === "qitem_already_terminal" || err.code === "qitem_state_changed")) {
        const now = this.queueRepo.getById(ask.qitemId);
        throw (now && this.alreadyAnswered(now))
          ?? new MissionControlWriteContractError("qitem_already_terminal", `${err.message} Nothing was recorded or sent.`, { qitemId: ask.qitemId });
      }
      throw err;
    }
  }

  /**
   * The person's own answer, from Needs you, to a seat's own permission prompt sent to their conversation: one of the offered
   * options, or a plain yes or no in words, recorded as theirs (as a chosen person's own answer is), so the seat's permission
   * hook takes it. Other words aren't decided here: they're recorded as the person's answer and go to the conversation's
   * agent as their message (passNativeWords), which judges whether the exact action meets them; they never allow or deny it. A
   * prompt that ended (answered or ended in the seat's terminal, or past its window, or its seat restarted) is refused with
   * `prompt_ended`, so the person can be sent to the terminal; one already answered says where and when.
   */
  private answerNativeConversationPrompt(input: MissionControlActionInput, ask: QueueItem): MissionControlActionResult {
    const ended = (why: string) => new MissionControlWriteContractError("prompt_ended",
      `Too late: ${why} Nothing was recorded or sent.`, { qitemId: input.qitemId, askedIn: "conversation" });
    if (ask.state === "canceled") {
      const note = this.queueRepo.listTransitions(ask.qitemId).map((t) => t.transitionNote ?? "").reverse()
        .find((n) => n.startsWith("runner-permission-withdrawn") || n.startsWith("runner-permission-stale"));
      throw ended(note ? note.replace(/^runner-permission-(?:withdrawn|stale)(?: reason=[^:]*)?: /, "") : `${ask.sourceSession}'s prompt ended.`);
    }
    const already = this.alreadyAnswered(ask);
    if (already) throw already;
    if (!this.queueRepo.isOpenConversationQuestion(ask)) {
      throw new MissionControlWriteContractError("qitem_already_terminal",
        `qitem ${input.qitemId} is ${ask.state}, not waiting on an answer, so nothing was recorded or sent.`, { qitemId: input.qitemId, state: ask.state });
    }
    if (nativeAskPastWindow(ask)) {
      throw ended(`${ask.sourceSession}'s permission hook stopped taking an answer here when its window ended. If its prompt is still open, answer it in the seat's terminal.`);
    }
    const question = (ask.humanQuestions ?? [])[0];
    if (!question || (input.questionId !== undefined && input.questionId !== question.id)) {
      throw new MissionControlWriteContractError("answer_not_recorded", "The answer wasn't recorded: unknown-question.",
        { qitemId: input.qitemId, reason: "unknown-question" });
    }
    const words = input.decision?.trim() ?? "";
    let choice: { optionId: string } | { text: string };
    let shown: string;
    if (input.optionId !== undefined) {
      if (!question.options.some((o) => o.id === input.optionId)) {
        throw new MissionControlWriteContractError("answer_not_recorded", "The answer wasn't recorded: unknown-option.",
          { qitemId: input.qitemId, reason: "unknown-option" });
      }
      choice = { optionId: input.optionId };
      shown = formatHumanAnswers([question], { [question.id]: input.optionId }).join("\n");
    } else if (words) {
      if (!plainYesOrNo(words)) return this.passNativeWords(input, ask, words);
      choice = { text: words };
      shown = words;
    } else {
      throw new MissionControlWriteContractError("decision_required",
        "verb=answer on a seat's prompt in the person's conversation needs one of its options (optionId) or a plain yes or no (decision)", { verb: input.verb });
    }
    const before = snapshotQitem(ask);
    try {
      return this.eventBus.withNotifyEnvelope((register) => {
        const answered = this.queueRepo.answerNativeConversationAsk({ qitemId: ask.qitemId, actorSession: input.actorSession, questionId: question.id,
          ...choice, words: shown, expectState: ask.state, identityProvenance: input.identityProvenance ?? null,
          ...(input.vouched ? { vouchedBy: vouchedWords(input.vouched) } : {}) });
        const notice = runnerAnswerNotice(answered, this.db);
        return this.recordAnswer(input, before, shown, { outcome: "answered", unanswered: [], ...(notice ? { message: notice } : {}) },
          null, undefined, register);
      });
    } catch (err) {
      // The conversation or the seat's terminal answered meanwhile: say where and when, or that the prompt ended.
      if (err instanceof QueueRepositoryError && (err.code === "qitem_already_terminal" || err.code === "qitem_state_changed")) {
        const now = this.queueRepo.getById(ask.qitemId);
        if (now?.state === "canceled") return this.answerNativeConversationPrompt(input, now);
        throw (now && this.alreadyAnswered(now))
          ?? new MissionControlWriteContractError("qitem_already_terminal", `${err.message} Nothing was recorded or sent.`, { qitemId: ask.qitemId });
      }
      throw err;
    }
  }

  /** The person's own words on a seat's permission prompt in their conversation, neither one of its options nor a plain yes or
   *  no: recorded as their answer, and delivered to the conversation's agent as their message to judge and decide on, or to ask
   *  them back about. Nothing is allowed or denied by the words themselves: the seat's hook keeps waiting for that decision. */
  private passNativeWords(input: MissionControlActionInput, ask: QueueItem, words: string): MissionControlActionResult {
    const before = snapshotQitem(ask);
    try {
      return this.withWakesAfterCommit((register, afterCommit) => {
        const passed = this.queueRepo.passNativeWordsToConversation({ qitemId: ask.qitemId, actorSession: input.actorSession, words,
          expectState: ask.state, identityProvenance: input.identityProvenance ?? null, nudge: input.notify,
          ...(input.vouched ? { vouchedBy: vouchedWords(input.vouched) } : {}) }, { register, afterCommit });
        // Queued either way; when the agent's wake couldn't be kept (its held messages are full), it wasn't notified, and the
        // receipt says that rather than that the agent has the words.
        return this.recordAnswer(input, before, words, wordsPassedAnswer(passed.deliveredQitemId, passed.wakeNotRetained),
          passed.deliveredQitemId, undefined, register);
      });
    } catch (err) {
      // The conversation or the seat's terminal answered meanwhile: say where and when, or that the prompt ended.
      if (err instanceof QueueRepositoryError && (err.code === "qitem_already_terminal" || err.code === "qitem_state_changed")) {
        const now = this.queueRepo.getById(ask.qitemId);
        if (now?.state === "canceled") return this.answerNativeConversationPrompt(input, now);
        throw (now && this.alreadyAnswered(now))
          ?? new MissionControlWriteContractError("qitem_already_terminal", `${err.message} Nothing was recorded or sent.`, { qitemId: ask.qitemId });
      }
      if (err instanceof QueueRepositoryError && err.code === "answer_not_placed") {
        throw new MissionControlWriteContractError("answer_not_recorded", `${err.message} Nothing was sent.`, { qitemId: ask.qitemId, reason: "answer_not_placed" });
      }
      throw err;
    }
  }

  /** A conversation question already answered, in one place or the other: the refusal a second answer gets, saying where,
   *  when and with what words. Null while it's open. */
  private alreadyAnswered(ask: QueueItem): MissionControlWriteContractError | null {
    const answer = this.queueRepo.conversationAnswer(ask);
    const text = this.queueRepo.alreadyAnsweredText(ask);
    if (!answer || !text) return null;
    return new MissionControlWriteContractError("qitem_already_terminal", `${text} Nothing was recorded or sent.`,
      { qitemId: ask.qitemId, answeredIn: answer.place, answeredBy: answer.by, answeredAt: answer.at, words: answer.words });
  }

  /** Another person's answer is already kept on the ask (its source's rig isn't known here): settle the ask with it if it's
   *  still pending (the repository closes it as theirs), then tell this person who answered and that theirs wasn't recorded. */
  private keptByAnother(input: MissionControlActionInput, answeredBy: string, primaryUser: boolean,
    park?: { key: string; blockedOn: string }): never {
    const ask = this.queueRepo.getById(input.qitemId);
    if (ask?.state === "pending" || (park && ask?.state === "blocked")) {
      this.queueRepo.resolveDirectHumanReply({ qitemId: input.qitemId, actorSession: input.actorSession, decision: "", primaryUser, ...(input.vouched ? { vouched: vouchedWords(input.vouched) } : {}), ...(input.viaHome ? { viaHome: input.viaHome } : {}), ...(park ? { park } : {}) });
    }
    throw new MissionControlWriteContractError("qitem_already_terminal",
      `${answeredBy} already answered qitem ${input.qitemId}; their answer is kept on it, since this OpenRig doesn't know its source's rig. ${input.actorSession}'s answer wasn't recorded or sent.`,
      { qitemId: input.qitemId, answeredBy });
  }

  /** Another person's committed return already answers the ask: settle the ask with it if it's still pending (the
   *  repository closes it as theirs), then tell this person who answered and where it went. */
  private answeredByAnother(input: MissionControlActionInput, other: QueueItem, primaryUser: boolean,
    park?: { key: string; blockedOn: string }): never {
    const ask = this.queueRepo.getById(input.qitemId);
    if (ask?.state === "pending" || (park && ask?.state === "blocked")) {
      this.queueRepo.resolveDirectHumanReply({ qitemId: input.qitemId, actorSession: input.actorSession, decision: "", primaryUser, ...(input.vouched ? { vouched: vouchedWords(input.vouched) } : {}), ...(input.viaHome ? { viaHome: input.viaHome } : {}), ...(park ? { park } : {}) });
    }
    throw new MissionControlWriteContractError("qitem_already_terminal",
      `${other.sourceSession} already answered qitem ${input.qitemId}; their answer went to ${other.destinationSession} as ${other.qitemId}. ${input.actorSession}'s answer wasn't recorded or sent.`,
      { qitemId: input.qitemId, answeredBy: other.sourceSession, replyQitemId: other.qitemId });
  }

  /** Run a write under one notify envelope, then the wakes it staged for after the commit. */
  private withWakesAfterCommit<T>(write: (register: NotifyRegister, afterCommit: (wake: () => void) => void) => T): T {
    const wakes: Array<() => void> = [];
    const result = this.eventBus.withNotifyEnvelope(register => write(register, wake => { wakes.push(wake); }));
    for (const wake of wakes) wake();
    return result;
  }

  /**
   * Typed words no question of the ask can take (#3556) go back to the asker whole, as an unplaced reply that changes no
   * answer, with the audit under the same envelope. The person is told they weren't placed, and why.
   */
  /** A step (a question offering "done") just answered done, others still open: one progress reply to the asker, which wakes it; the
   *  ask stays open. Its row id, or null when this answer isn't a step's done or nothing new went (a retry). */
  private stepProgress(input: MissionControlActionInput, recorded: { questionId?: string; questions: HumanQuestion[]; answers: HumanAnswers },
    envelope?: { register: NotifyRegister; afterCommit: (wake: () => void) => void }): string | null {
    const id = recorded.questionId, q = id ? recorded.questions.find((x) => x.id === id) : undefined;
    if (!id || !q || !isStepQuestion(q) || recorded.answers[id] !== "done" || input.optionId !== "done") return null;
    const sent = this.queueRepo.returnStepProgress({ qitemId: input.qitemId, actorSession: input.actorSession, questionId: id,
      nudge: input.notify, identityProvenance: input.identityProvenance ?? undefined }, envelope);
    return sent.created ? sent.qitemId : null;
  }

  private returnUnplacedWords(input: MissionControlActionInput, before: Record<string, unknown>, ask: QueueItem, words: string,
    reason: string, register: NotifyRegister, afterCommit: (wake: () => void) => void): MissionControlActionResult {
    const why = reason === "unknown-question" || reason === "no-questions" ? `The ask has no question ${JSON.stringify(input.questionId)}.`
      : reason === "set-complete" ? "Every question already has an answer, not yet returned, and these words differ from it."
      : "No question was left unanswered to take them.";
    const returned = this.queueRepo.returnUnplacedReply({ qitemId: input.qitemId, actorSession: input.actorSession,
      questionId: input.questionId ?? null, text: words, why, nudge: input.notify,
      identityProvenance: input.identityProvenance ?? undefined, ...(input.vouched ? { vouchedBy: vouchedWords(input.vouched) } : {}) }, { register, afterCommit });
    const after = this.queueRepo.getById(input.qitemId);
    return this.recordAnswer(input, before, words, {
      outcome: "recorded",
      unplaced: true,
      ...(returned.kept ? { kept: true as const } : {}),
      unanswered: after?.state === "pending" ? unansweredQuestions(after.humanQuestions ?? [], after.humanAnswers ?? {}).map(q => q.question) : [],
      message: returned.kept
        ? `Not placed on a question: ${why} ${ask.sourceSession} names a rig this daemon doesn't know, so your words weren't delivered; they're kept on ${ask.qitemId}, and no answer changed.`
        : `Not placed on a question: ${why} Your words went to ${ask.sourceSession} as ${returned.qitemId} without changing any answer.`,
    }, returned.kept ? null : returned.qitemId, undefined, register);
  }

  /** A decision to a person that its asker parked on a person: a person address (a registered person's, or a person seat),
   *  or the bare word `human` an asker may write (`--blocked-on human`), which on a decision to a person can only mean them. */
  private parkedOnAPerson(ask: QueueItem): boolean {
    const blocker = ask.blockedOn?.trim();
    if (!blocker || ask.humanIntent === "update" || !this.queueRepo.isPersonAddress(ask.destinationSession)) return false;
    return blocker === "human" || this.queueRepo.isPersonAddress(blocker);
  }

  /** Close a pending ask (when requested) and record its audit row and event in one atomic transaction. */
  private recordAnswer(
    input: MissionControlActionInput,
    before: Record<string, unknown>,
    reason: string,
    answer: NonNullable<MissionControlActionResult["answer"]>,
    createdQitemId: string | null = null,
    closePending?: {
      primaryUser: boolean;
      /** A decision parked on a person: the answer closes that park (resolveDirectHumanReply's `park`). */
      park?: { key: string; blockedOn: string };
      allowAlreadyDone: boolean;
      onUnclosed: () => MissionControlWriteContractError;
    },
    outerRegister?: NotifyRegister,
  ): MissionControlActionResult {
    const evaluatedAt = this.now().toISOString();
    // A runner's permission ask approved or denied from the Feed or Steering goes through the answer path, and the
    // audit keeps what the person did: their verb, and their reason when they gave one.
    const actionVerb: MissionControlVerb = input.verb === "approve" || input.verb === "deny" ? input.verb : "answer";
    const auditReason = actionVerb !== "answer" && input.reason ? input.reason : reason;
    let after: QueueItem | null = null;
    let actionEntry: ReturnType<MissionControlActionLog["record"]> | null = null;
    let appResult: MissionControlActionResult | null = null;
    // The owner's final answer and message, computed once before the receipt is finalized: the immutable app receipt and the
    // ordinary return carry the same words, handoff or kept alike.
    let finalAnswer = answer;
    try {
      const persist = (register: NotifyRegister) => {
        if (!outerRegister) input.appSubmission?.verify();
        if (closePending) {
          const closed = this.queueRepo.resolveDirectHumanReply({
            qitemId: input.qitemId,
            actorSession: input.actorSession,
            decision: reason,
            primaryUser: closePending.primaryUser,
            ...(input.vouched ? { vouched: vouchedWords(input.vouched) } : {}), ...(input.viaHome ? { viaHome: input.viaHome } : {}),
            ...(closePending.park ? { park: closePending.park } : {}),
          });
          if (!closed && (!closePending.allowAlreadyDone || this.queueRepo.getById(input.qitemId)?.state !== "done")) {
            throw closePending.onUnclosed();
          }
        }
        after = this.queueRepo.getById(input.qitemId);
        // A runner's permission request isn't closed by an answer: it's handed to the receiving agent, or kept. Say which.
        const runnerNotice = !answer.message && after && runnerPermissionOrigin(after) ? runnerAnswerNotice(after, this.db) : undefined;
        if (runnerNotice) finalAnswer = { ...answer, message: runnerNotice };
        const actionId = ulid();
        appResult = {
          actionId, verb: actionVerb, qitemId: input.qitemId, closedQitem: after, createdQitemId,
          notifyAttempted: false, notifyResult: null, auditedAt: evaluatedAt, answer: finalAnswer,
          ...(input.expectedRevision && after ? { decisionRevision: this.queueRepo.decisionRevision(after) } : {}),
        };
        const appReceipt = input.appSubmission?.finalize(appResult);
        actionEntry = this.actionLog.record({
          actionId,
          actionVerb,
          qitemId: input.qitemId,
          actorSession: input.actorSession,
          actedAt: evaluatedAt,
          beforeState: before,
          afterState: after ? snapshotQitem(after) : null,
          reason: auditReason,
          auditNotes: appReceipt ? { ...input.auditNotes, appReceipt } : input.auditNotes ?? null,
          identityProvenance: input.identityProvenance ?? null,
        });
        register(
          this.eventBus.persistWithinTransaction({
            type: "mission_control.action_executed",
            actionId: actionEntry.actionId,
            actionVerb,
            qitemId: input.qitemId,
            actorSession: input.actorSession,
          }),
        );
      };
      if (outerRegister) persist(outerRegister); else this.eventBus.withNotifyEnvelope(persist);
    } catch (err) {
      if (err instanceof MissionControlActionLogError) {
        throw new MissionControlWriteContractError(err.code, err.message, err.details);
      }
      throw err;
    }
    return {
      actionId: actionEntry!.actionId,
      verb: actionVerb,
      qitemId: input.qitemId,
      closedQitem: after,
      createdQitemId,
      notifyAttempted: false,
      notifyResult: null,
      auditedAt: evaluatedAt,
      answer: finalAnswer,
    };
  }

  /**
   * Who acts, and on whose ask. One trusted workspace, equal authority: any registered person settles an ask that went to
   * another, recorded as themselves, and the transition and audit notes name the person asked. With primary-user
   * authority the terminal names no responder (its claimed actor is the Feed's recipient-derived value), so the act is
   * human@host, explicitly unattributed, never the default person or the claim, whether or not anyone is registered. A
   * shared channel never acts on a row, for any verb: its
   * messages are correspondence, so the asking seat or the person at the terminal acts on a channel's row. A network
   * member's request is admitted again by its room as it is now (admitMember), whatever its seat's binding is.
   */
  private asActor(input: MissionControlActionInput, asked: string | null, item: QueueItem): { input: MissionControlActionInput; note: string } {
    // The home's words for a person, and the question an answer of theirs took, are OpenRig's own notes: the admission below writes
    // the words, and the answer path writes the question once it's recorded. A request's own notes never supply either.
    if (input.auditNotes && ("vouchedBy" in input.auditNotes || "answered" in input.auditNotes || "answeredIn" in input.auditNotes)) {
      const { vouchedBy: _words, answered: _question, answeredIn: _act, ...own } = input.auditNotes;
      input = { ...input, auditNotes: own };
    }
    if (input.auditNotes?.route === NETWORK_MEMBER_ROUTE) this.admitMember(input, item);
    // A person this computer's home vouches for acts as themselves, named as the home names them, with no local person record.
    if (input.auditNotes?.route === LINKED_HOME_ROUTE) {
      const vouched = this.admitHomePerson(input, item);
      // A person registered here answers as themselves on the ordinary path: no vouch, the home's words aside.
      if (vouched) {
        const forAsked = asked && asked !== input.actorSession ? asked : null;
        return { input: { ...input, vouched, auditNotes: { ...input.auditNotes, asked: forAsked, vouchedBy: vouchedWords(vouched) } },
          note: `; by ${vouchedWords(vouched)}${forAsked ? `, on ${forAsked}'s ask` : ""}` };
      }
      // The record stays true about the hop: it came through the home this computer is linked to.
      const via = shortLine(input.auditNotes?.home);
      if (via) {
        const ordinary = this.asRegisteredOrOwn({ ...input, viaHome: via }, asked, item);
        return { ...ordinary, note: `${ordinary.note}; through ${via}, the home this computer is linked to` };
      }
    }
    return this.asRegisteredOrOwn(input, asked, item);
  }

  /** asActor's ordinary path: the person asked, a registered person, a shared channel's refusal, or the person at the terminal. */
  private asRegisteredOrOwn(input: MissionControlActionInput, asked: string | null, item: QueueItem): { input: MissionControlActionInput; note: string } {
    const channel = this.queueRepo.isSharedChannel(input.actorSession);
    if (input.authority !== "primary-user") {
      if (channel) {
        throw new MissionControlWriteContractError("answer_not_recorded",
          `${input.actorSession} is a shared channel, and a channel never acts on a row: its messages are correspondence. Nothing was recorded on qitem ${input.qitemId}; the asking seat or the person at the terminal acts on it.`,
          { qitemId: input.qitemId, channel: input.actorSession });
      }
      // A network member's agent acts as itself: the actor stays its seat, and the record names whose ask it was and the
      // person it's associated with, if any (the route's `association`), never presenting the act as that person's.
      if (this.queueRepo.isNetworkMember(input.actorSession)) {
        const association = typeof input.auditNotes?.association === "string" ? input.auditNotes.association : null;
        const forAsked = asked && asked !== input.actorSession ? asked : null;
        return { input: { ...input, auditNotes: { ...input.auditNotes, asked: forAsked, association } },
          note: forAsked ? `; by ${input.actorSession}, a network member's agent${association ? ` associated with ${association}` : ""}, on ${forAsked}'s ask` : "" };
      }
      const someoneElse = SETTLING_VERBS.has(input.verb) ? this.queueRepo.askedSomeoneElse(input.actorSession, asked) : null;
      if (!someoneElse) return { input, note: "" };
      return { input: { ...input, auditNotes: { ...input.auditNotes, asked: someoneElse } },
        note: `; by ${input.actorSession}, a registered person, on ${someoneElse}'s ask` };
    }
    // The terminal names no responder, whatever it claims and whoever is registered: the act is unattributed.
    const actor = UNNAMED_PRIMARY_USER;
    const auditNotes = { ...input.auditNotes, authority: "primary-user", asked };
    const row = input.verb === "dismiss" ? "update" : "ask";
    const note = !asked || asked === actor ? ""
      : actor === UNNAMED_PRIMARY_USER ? `; by someone at the terminal OpenRig can't name (${UNNAMED_PRIMARY_USER}), unattributed, on ${asked}'s ${row}`
      : `; by ${actor}, the primary user at the terminal, on ${asked}'s ${row}`;
    return { input: { ...input, actorSession: actor, writerRuntime: undefined, auditNotes }, note };
  }

  /**
   * A person a linked computer's home vouches for (the home's forward, route `linked-home`): the link is the door. The request came
   * over this computer's own link to its home (the reverse-channel dialer's per-boot mark), and, once this computer has learned its
   * home's id (dial-home.json's homeHostId), its relay stamp is that home. The home has admitted the person; its audit notes name them
   * (`person`: name and id, the id being the act's actor) and the home (`home`), and `actedBy` an admitted visitor who acts for them.
   * Anything else records nothing. A host pairing request is this computer's own door, which no forwarded person settles.
   */
  private admitHomePerson(input: MissionControlActionInput, row: QueueItem): HomeVouch | null {
    const refuse = (why: string): never => {
      throw new MissionControlWriteContractError("answer_not_recorded", `${why} Nothing was recorded on qitem ${row.qitemId}.`, { qitemId: row.qitemId });
    };
    if (input.authority === "primary-user") refuse("A person from this computer's home isn't the person at its terminal.");
    if (!LINKED_HOME_VERBS.has(input.verb)) refuse(`A person from this computer's home answers, resolves or annotates; ${input.verb} isn't one of those.`);
    // The link itself: the dialer's per-boot mark, which only this boot's own dial to its home sets on what that home sends (no caller,
    // with a token or without, can: a default install links with a link token and has no operator token at all).
    if (input.viaHomeLink !== true) refuse("This request didn't come over this computer's link to a home, so the person it names isn't admitted here.");
    // Right after a first link the home's id may not be learned yet (the dialer reads it from the home's /healthz once the channel
    // opens): the mark alone is the proof then. Once it's known, the home's own relay stamp must name it.
    const home = this.homeHostId();
    if (home && !input.relayedFrom) refuse("This request came over this computer's link but carries no forwarding home's stamp, so the person it names isn't admitted here.");
    if (home && input.relayedFrom !== home) refuse("This request came over this computer's link, but its stamp names another forwarding home than the one this computer linked to, so the person it names isn't admitted here.");
    const notes = input.auditNotes ?? {};
    const person = notes.person && typeof notes.person === "object" && !Array.isArray(notes.person) ? notes.person as Record<string, unknown> : {};
    const name = shortLine(person.name), id = person.id, homeName = shortLine(notes.home);
    if (!name || !homeName) refuse("The home's request doesn't name the person and the home it comes from, so it isn't admitted.");
    if (id !== input.actorSession) refuse("The home's request names a person other than the one acting, so it isn't admitted.");
    if (typeof id !== "string" || !EXTERNAL_PERSON.test(id) || id === UNATTRIBUTED_ACTOR || this.queueRepo.isSharedChannel(id)) {
      refuse("The home's request names someone who isn't a person's address (<entity>@external), so it isn't admitted.");
    }
    if (isHostPairingAsk(row)) refuse(`${row.qitemId} is this computer's own pairing request, which a person from its home doesn't settle.`);
    // Someone registered on this computer answers as themselves: the ordinary path, never a vouch.
    if (this.queueRepo.isRegisteredPerson(String(id))) return null;
    const actedBy = shortLine(notes.actedBy);
    return { name: name!, home: homeName!, ...(actedBy && actedBy !== name ? { actedBy } : {}) };
  }

  /**
   * A network member's request (its MCP answer route, `network-member`) acts only as its room is now, checked here at
   * commit: its MCP preflight read the room earlier, and a binding can end or move in between. Its seat still holds an
   * active network binding, to the participant the request was admitted as (its `connection`, when the route names it;
   * `hubSeat` is its address then, for the words) and, when
   * the route names the binding it was admitted by (`binding`: its id, and its enrollment or hub URL), that same binding:
   * one ended and made again under the same spelling, through another enrollment or to another hub, is another network's
   * participant. The row is its room's question (an ask a seat in that room sent, or a row a seat in that room holds parked
   * on a person); and it isn't a person's own decision (a runner's permission request or a host pairing request). Anything
   * else records nothing, and a request whose binding ended is never taken as an ordinary local seat's. Attribution is
   * separate: an answer the agent recorded while bound stays its own.
   */
  private admitMember(input: MissionControlActionInput, row: QueueItem): void {
    const refuse = (why: string): never => {
      throw new MissionControlWriteContractError("answer_not_recorded", `${why} Nothing was recorded on qitem ${row.qitemId}.`, { qitemId: row.qitemId });
    };
    const actor = input.actorSession;
    if (!this.queueRepo.isNetworkMember(actor)) refuse(`${actor} has no active network binding now, so it doesn't act in a network's room.`);
    const admittedAs = input.auditNotes?.connection;
    const shownAs = typeof input.auditNotes?.hubSeat === "string" ? input.auditNotes.hubSeat : admittedAs;
    // A participant named by its address alone can't be checked: the binding it's admitted by is known by its connection.
    if (typeof input.auditNotes?.hubSeat === "string" && typeof admittedAs !== "string") {
      refuse(`This request names its participant ${input.auditNotes.hubSeat} without its connection, which this version of OpenRig admits a network member by, so it isn't admitted.`);
    }
    // A request from before the binding was named carries the participant alone, which is checked as it was.
    const admittedBy = input.auditNotes?.binding === undefined ? undefined : admittedBinding(input.auditNotes?.binding);
    if (admittedBy === null) return refuse("The binding this request names can't be read, so it isn't admitted.");
    if (typeof admittedAs === "string" && !this.queueRepo.holdsNetworkBinding(actor, admittedAs, admittedBy)) {
      refuse(admittedBy
        ? `${actor} doesn't hold binding ${admittedBy.id} to ${shownAs} ${admittedBy.enrollment !== undefined ? `through enrollment ${admittedBy.enrollment}` : "with the same hub URL"} now, the binding this request was admitted by.`
        : `${actor} isn't bound to ${shownAs} now, the participant this request was admitted as.`);
    }
    if (runnerPermissionOrigin(row) || isHostPairingAsk(row)) refuse(`${row.qitemId} is a person's own decision, which a network member's agent doesn't settle.`);
    const parked = row.state === "blocked";
    if (parked && !(row.blockedOn && this.queueRepo.isPersonAddress(row.blockedOn))) refuse(`${row.qitemId} isn't parked on a person.`);
    const owner = parked ? row.destinationSession : row.sourceSession;
    if (!this.queueRepo.sharesNetworkRoom(actor, owner)) refuse(`${owner} isn't in ${actor}'s network room now, so this isn't its room's question.`);
  }

  private requireMutableQitem(qitemId: string): QueueItem {
    const source = this.queueRepo.getById(qitemId);
    if (!source) {
      throw new MissionControlWriteContractError(
        "qitem_not_found",
        `qitem ${qitemId} not found`,
        { qitemId },
      );
    }
    if (source.state === "done" || source.state === "handed-off") {
      throw new MissionControlWriteContractError(
        "qitem_already_terminal",
        `qitem ${qitemId} is already terminal (state=${source.state}); Mission Control cannot mutate terminal items`,
        { qitemId, state: source.state },
      );
    }
    return source;
  }
}

interface ClosureMapping {
  state: "handed-off" | "blocked" | "done";
  closureReason: string;
  closureTarget: string | null;
  handedOffTo?: string;
  blockedOn?: string;
}

/** One logical operation (#2446): the caller's operationId with the verb, who sent it and what it carries, so a retry
 *  matches only itself, never another verb or payload sent under the same ID. */
export function operationFingerprint(input: MissionControlActionInput): string {
  const sent = [input.auditNotes?.operationId, input.verb, input.actorSession, input.authority ?? null, input.questionId ?? null,
    input.optionId ?? null, input.decision ?? null, input.reason ?? null, input.destinationSession ?? null, input.body ?? null, input.annotation ?? null,
    // Appended only when set, so every earlier operation keeps its fingerprint.
    ...(input.closeAsk ? [{ closeAsk: true }] : [])];
  return createHash("sha256").update(JSON.stringify(sent)).digest("hex").slice(0, 24);
}

function verbToClosure(input: MissionControlActionInput): ClosureMapping {
  switch (input.verb) {
    case "approve":
      return {
        state: "done",
        closureReason: "no-follow-on",
        closureTarget: input.reason ?? null,
      };
    case "deny":
      return {
        state: "done",
        closureReason: "denied",
        closureTarget: input.reason ?? "operator denied",
      };
    case "route":
      return {
        state: "handed-off",
        closureReason: "handed_off_to",
        closureTarget: input.destinationSession!,
        handedOffTo: input.destinationSession!,
      };
    case "hold":
      return {
        state: "blocked",
        closureReason: "blocked_on",
        closureTarget: input.reason!,
        blockedOn: input.reason!,
      };
    case "dismiss":
      return {
        state: "done",
        closureReason: "no-follow-on",
        closureTarget: input.reason ?? "dismissed",
      };
    case "drop":
      return {
        state: "done",
        closureReason: "canceled",
        closureTarget: input.reason!,
      };
    case "handoff":
      return {
        state: "handed-off",
        closureReason: "handed_off_to",
        closureTarget: input.destinationSession!,
        handedOffTo: input.destinationSession!,
      };
    case "annotate":
      // Should never reach here — annotate is handled by annotateOnly().
      throw new MissionControlWriteContractError(
        "internal_invariant",
        "annotate verb should have been routed to annotateOnly",
      );
    case "resolve":
      // OPR.0.4.4.19 FR-7 — resolve deliberately has NO closure mapping
      // (a resolved qitem is state=in-progress, closure_reason null).
      // Handled by resolveParked(); reaching here is a contract violation.
      throw new MissionControlWriteContractError(
        "internal_invariant",
        "resolve verb is non-closure and should have been routed to resolveParked",
      );
    case "answer":
      throw new MissionControlWriteContractError(
        "internal_invariant",
        "answer verb should have been routed to answerAsk",
      );
  }
}

/** The answer for the person's own words on a seat's permission prompt, passed to their conversation's agent to judge (queued as
 *  `deliveredQitemId`): the first answer and a retry Core reconciles from its record say the same, including when that agent's wake
 *  couldn't be kept (its held messages were full), so it wasn't notified. */
function wordsPassedAnswer(deliveredQitemId: string, wakeNotRetained: boolean): NonNullable<MissionControlActionResult["answer"]> {
  return { outcome: "answered", unanswered: [], judging: true, ...(wakeNotRetained ? { notNotified: true as const } : {}),
    message: wakeNotRetained
      ? `Your words were recorded and queued for your conversation with the team as ${deliveredQitemId}, but its agent wasn't notified: too many messages are already waiting for it. Your words alone allowed or denied nothing.`
      : `Your words went to your conversation with the team as ${deliveredQitemId}. Its agent judges whether this exact action meets them, then allows or denies it, or asks you back. Your words alone allowed or denied nothing.` };
}

/** What became of a person's answer on a runner's permission request: handed to the receiving agent, or kept (the
 *  person's own receipt says why). Undefined for a request the answer closed (no agent wired here). */
function runnerAnswerNotice(ask: QueueItem, db: Database.Database): string | undefined {
  // A seat's own native prompt, answered with a choice or a plain yes or no: the person's own answer, sent as they gave it.
  // When the seat's hook isn't reading the ask (killed outright, say), the answer is still theirs, but it hasn't reached the prompt.
  if (ask.state === "done" && nativePermissionHook(ask)) {
    const { notReached } = nativeAnswerReach(db, ask);
    if (notReached) return `Your answer on ${ask.qitemId} is recorded as yours. ${notReached}`;
    return `Your answer on ${ask.qitemId} is recorded as yours, and goes to ${ask.sourceSession}'s own prompt as soon as its permission hook reads it. The prompt is also open in the seat's terminal, and the first answer counts; the request's record says when the hook took yours.`;
  }
  if (ask.state === "handed-off" && ask.handedOffTo) {
    // A seat's own prompt, answered in words: the record keeps them as theirs, and the decision as the agent's judgment.
    if (nativePermissionHook(ask)) return `Your words on ${ask.qitemId} went to ${ask.handedOffTo}, the receiving agent, which judges whether this exact action meets them. Its decision is recorded as its judgment, not your own answer, with your words as you gave them. ${ask.sourceSession}'s prompt waits until then, and is also open in the seat's terminal.`;
    return `Your answer on ${ask.qitemId} went to ${ask.handedOffTo}, the receiving agent, which decides. The runner waits until then; nothing has run. A note to you says the agent's recorded state.`;
  }
  if (ask.state === "pending" || ask.state === "in-progress" || ask.state === "blocked") {
    return `Your answer is kept on ${ask.qitemId}, and the request is still waiting: the tool hasn't run, and nothing was permitted or refused. A note to you says why it wasn't passed to a receiving agent. To decide directly: rig seat decide-permission ${ask.qitemId} --option <id>.`;
  }
  return undefined;
}

function snapshotQitem(q: QueueItem): Record<string, unknown> {
  return {
    qitemId: q.qitemId,
    state: q.state,
    sourceSession: q.sourceSession,
    destinationSession: q.destinationSession,
    priority: q.priority,
    tier: q.tier,
    closureReason: q.closureReason,
    closureTarget: q.closureTarget,
    handedOffTo: q.handedOffTo,
    blockedOn: q.blockedOn,
    tsUpdated: q.tsUpdated,
  };
}
