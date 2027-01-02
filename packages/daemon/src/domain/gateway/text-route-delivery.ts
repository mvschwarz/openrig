// The existing human delivery-rules consult and retained-text check shared by replay and pull offering.
// Unknown reads report and use the original envelope. Only positive question/policy skips are permanent.
import type { QueueRepository } from "../queue-repository.js";
import { permissionPromptOccupants } from "../queue-wake-ladder.js";
import { HUMAN_ALERT_TAG, loadHumanRegistry } from "./human-registry.js";
import { quietHoldFor } from "./human-quiet-windows.js";
import { decideDelivery, isEscalationClass, resolveAvailability, type DeliveryDecision, type DeliveryDecisionInput } from "./delivery-rules-engine.js";
import { readConfig } from "./slack/config.js";
import type { OutboundPostPayload } from "./slack/outbound-driver.js";
import type { OutboundDecision } from "./protocol.js";
import { buildRelayExpectedReceipts, findPendingRelayReplyRef, type RelayPayloadCarry } from "./relay-outbound.js";
import { checkCurrentTextRoute } from "./text-routes.js";

type RuleReadOptions = {
  home: string;
  queueRepo: QueueRepository;
  dials: DeliveryDecisionInput["dials"];
  loadRegistry?: typeof loadHumanRegistry;
  pastUnreadableQuiet: boolean;
};

/** Original rule consult; callers retain their selected quiet-read behavior and connector dials. */
export function decideHumanPayload(p: OutboundPostPayload, opts: RuleReadOptions):
  (DeliveryDecision & { quietUnreadable?: string }) | null {
    const local = (p.destinationSession ?? "").split("@")[0] ?? "";
    if (!local) return null;
    const reg = (opts.loadRegistry ?? loadHumanRegistry)(opts.home);
    if (!reg.ok) return null;
    const human = reg.entities.find((e) => e.entityId === local);
    if (!human) return null;
    const escalation = p.humanIntent !== "update" && isEscalationClass(p.tags);
    // #5234: the person's own delay applies only to OpenRig's alert that a seat waits at a permission prompt.
    const permissionAlertDelayMinutes = human.prefs.permissionAlertDelayMinutes;
    const delayed = escalation && permissionAlertDelayMinutes !== undefined && permissionPromptOccupants(p.tags).length > 0;
    let quiet: ReturnType<typeof quietHoldFor>;
    let quietUnreadable: string | undefined;
    try {
      quiet = quietHoldFor(opts.queueRepo.db, human.entityId, new Date());
    } catch (error) {
      if (!opts.pastUnreadableQuiet) throw error;
      quiet = null;
      quietUnreadable = (error as Error).message;
    }
    const decision = decideDelivery({
      level: p.ownerNotificationLevel ?? null,
      escalation,
      alerted: p.humanIntent !== "update" && (p.tags ?? []).includes(HUMAN_ALERT_TAG),
      human: {
        entityId: human.entityId,
        deliveryClass: human.prefs.deliveryClass,
        availability: resolveAvailability(human.prefs),
      },
      dials: {
        minimumLevelThatPosts: opts.dials.minimumLevelThatPosts,
        minimumLevelThatInterrupts: opts.dials.minimumLevelThatInterrupts,
      },
      quiet,
      ...(delayed ? { permissionAlertDelayMinutes } : {}),
    });
    if (quietUnreadable === undefined || escalation || (decision.outcome !== "interrupt" && decision.outcome !== "notify")) return decision;
    return { ...decision, outcome: "notify", mention: false, quietUnreadable };
}

export type CurrentTextEligibility = { kind: "send" } | { kind: "skip"; reason: string; permanent: boolean };
const skipPrefix = (id: string) => `text-route-skipped delivery_id=${id} `;

/** The transition is an intentional skip, never a bridge custody receipt. Pending pull correlation remains intact. */
export function recordTextSkip(repo: QueueRepository, decision: OutboundDecision, p: RelayPayloadCarry, reason: string, retainForAck: boolean): void {
  const prefix = skipPrefix(decision.decisionId);
  const suffix = `reason=${reason} retain_for_ack=${retainForAck}`;
  if (repo.listTransitions(p.qitemId).some(t => (t.transitionNote ?? "").startsWith(prefix) && (t.transitionNote ?? "").endsWith(suffix))) return;
  repo.update({ qitemId: p.qitemId, actorSession: "daemon@kernel",
    transitionNote: `${prefix}notification_key=${p.notificationKey ?? p.qitemId} ${suffix}` });
}

export function checkCurrentTextEligibility(decision: OutboundDecision, p: RelayPayloadCarry, opts: {
  home: string;
  queueRepo: QueueRepository;
  kept: boolean;
  isLocallyAccepted: () => boolean;
  reportUnknown: (detail: string) => void;
  loadRegistry?: typeof loadHumanRegistry;
}): CurrentTextEligibility {
  const unknown = (detail: string): CurrentTextEligibility => { opts.reportUnknown(detail); return { kind: "send" }; };
  const text = p.textRoute;
  if (!text) return { kind: "send" };
  try {
    if (!p.relayConnectorRef || !p.relayEnvelope) return unknown("the frozen relay envelope is unavailable");
    const receipts = buildRelayExpectedReceipts(decision, p, p.relayConnectorRef, p.relayEnvelope);
    if (opts.isLocallyAccepted() || receipts.some(r => opts.queueRepo.hasRelayOwnerNotificationReceipt(r.qitemId, r.notificationKey))) {
      return { kind: "send" }; // The transport/ack path repairs already accepted delivery before new suppression.
    }
    // A positive question/policy skip stays skipped after quiet ends or a preference changes back. Route omission is reversible.
    const prior = opts.queueRepo.listTransitions(p.qitemId).map(t => t.transitionNote ?? "").find(note => {
      if (!note.startsWith(skipPrefix(decision.decisionId))) return false;
      const reason = /(?:^| )reason=(\S+)/.exec(note)?.[1];
      return !!reason && !reason.startsWith("route-");
    });
    if (prior) return { kind: "skip", reason: /(?:^| )reason=(\S+)/.exec(prior)![1]!, permanent: true };
    const route = checkCurrentTextRoute(opts.home, text);
    if (route.kind === "skip") return { ...route, permanent: false };
    if (route.kind === "unknown") opts.reportUnknown(route.detail);
    // Freshly minted texts (including a freshly fired away deferral) keep the primary decision's selected behavior.
    if (!opts.kept) return { kind: "send" };
    if (typeof text.baseNotificationKey !== "string" || !text.baseNotificationKey) return unknown("the original question key couldn't be read");
    const frozen = p.relayEnvelope.replyRef ? findPendingRelayReplyRef(opts.home, p.relayEnvelope.replyRef) : null;
    if (!frozen?.found || frozen.decisionId !== decision.decisionId || frozen.qitemId !== p.qitemId) return unknown("the frozen question identity couldn't be read");
    const row = opts.queueRepo.getById(p.qitemId);
    if (!row) return unknown("the current question couldn't be read");
    if (row.state !== "pending" && row.state !== "blocked") return { kind: "skip", reason: "question-not-active", permanent: true };
    const episode = opts.queueRepo.currentHumanRequiredEpisode(p.qitemId);
    if (!episode) return unknown("the current question episode couldn't be read");
    if (episode.key !== frozen.episodeKey || text.baseNotificationKey !== frozen.episodeKey
      || opts.queueRepo.decisionRevision(row) !== frozen.decisionRevision
      || (row.state === "blocked" ? "park" : "ask") !== frozen.mode) return { kind: "skip", reason: "question-changed", permanent: true };
    const config = readConfig(opts.home);
    if (config.problem) return unknown(config.problem.message);
    const current = decideHumanPayload(p, { home: opts.home, queueRepo: opts.queueRepo, dials: config.cfg,
      loadRegistry: opts.loadRegistry, pastUnreadableQuiet: false });
    if (!current) return unknown("the current delivery rules couldn't be read");
    // This interrupt already waited: inspect the underlying outcome, never arm a new deferMinutes.
    return current.outcome === "interrupt" ? { kind: "send" } : { kind: "skip", reason: `current-${current.outcome}`, permanent: true };
  } catch (error) { return unknown((error as Error).message); }
}
