// OPR.0.5.6.1 (R2/R1 BLOCKING repair) — the PRODUCTION operator delivery port
// and the deferral-fire payload builder. Both reviews proved the live paths
// unreachable: the fire dispatched an unadvertised op, and the real wake-ladder
// composition never received the engine port the tests injected. This module is
// the one production implementation of both seams, testable through the REAL
// dispatcher and the REAL tick.

import type { QueueItem, QueueRepository } from "../queue-repository.js";
import { RELAY_OWNER_NOTIFICATION_ACCEPTED_PREFIX } from "../queue-transition-log.js";
import { DispatchBuffer } from "./dispatch-buffer.js";
import { lastMeaningfulTransition } from "../queue-waiting.js";
import type { DispatchResult } from "./dispatcher.js";
import type { HumanFragment, LoadResult } from "./human-registry.js";
import { loadHumanRegistry } from "./human-registry.js";
import { resolveDefaultPerson } from "./participants.js";
import { readConfig } from "./slack/config.js";
import { resolveSecret } from "./slack/secrets.js";
import { resolveHumanDeliveryReadiness } from "./human-readiness.js";
import { quietHoldFor } from "./human-quiet-windows.js";
import { OUTBOUND_OP } from "./slack/outbound-driver.js";
import {
  decideDelivery,
  resolveAvailability,
  type DeliveryDecision,
} from "./delivery-rules-engine.js";
import {
  RELAY_CLAIMED_PREFIX, RELAY_FOR_PREFIX, RELAY_KEY_PREFIX, RELAY_TAG, RETURN_ROUTE_NOTE_PREFIX,
  isEpisodeRelay, relayTaskId, resolveEscalationReturnRoute, routeOnThisHost,
} from "../return-route.js";
import { shellQuote } from "../../adapters/shell-quote.js";
import { OPENRIG_SENDER } from "../../lib/pane-envelope.js";
import { permissionPromptOccupants } from "../queue-wake-ladder.js";

export interface OperatorDeliveryEngine {
  /** Read durable pre-marker custody without dispatching or rechecking readiness. */
  hasAcceptedEscalation?: (row: QueueItem) => boolean;
  dispatchEscalation: (
    row: QueueItem,
    reason: string,
    /** Fresh admission for the originating work, checked after readiness and before a new dispatch. */
    deliveryDeferred?: () => boolean,
    /** One occurrence within the row's episode (a new prompt on an open prompt alert): its own delivery, and its own relay
     *  task at the route the caller resolved from the seat's current work, keyed `<episode key>|<key>`. A repeat of the same
     *  occurrence reuses that delivery. */
    occurrence?: { key: string; route: string; anchors: string[] },
  ) => Promise<{ decision: string; resolved: boolean; notificationKey?: string; dispatched?: boolean; decisionId?: string }>;
}

/** The T+30 fire payload: the ADVERTISED op's shape, the EPISODE key carried
 *  through so the Slice 14 receipt lands current-episode-exact, and the
 *  consult bypass so the already-made decision can never re-defer (AM-F3).
 *  #5234: a person's permission-alert delay posts what the operator rung would have posted at once: to that person, under
 *  the rung's title, marked so its loudness is the person's own decision at post time. */
export function buildDeferralFirePayload(row: QueueItem, notificationKey: string,
  opts?: { permissionAlertDelay?: { person: string } }): Record<string, unknown> {
  const person = opts?.permissionAlertDelay?.person;
  return {
    qitemId: row.qitemId,
    notificationKey,
    summary: person && person !== row.destinationSession ? escalationSummary(row) : row.summary ?? null,
    body: row.body ?? null,
    destinationSession: person ?? row.destinationSession ?? null,
    sourceSession: row.sourceSession ?? null,
    ownerNotificationLevel: "ALERT",
    ownerNotificationKind: "human-required",
    tags: [...new Set([...(row.tags ?? []), "escalation"])],
    deliveryDeferralFire: true,
    ...(person ? { permissionAlertDelay: true } : {}),
  };
}

/** The title an escalation posts under: the person sees which seat the work waits on. */
function escalationSummary(row: QueueItem): string {
  return `Waiting on ${row.destinationSession}: ${row.summary ?? `wake-ladder escalation: ${row.qitemId}`}`;
}

function describeDecision(d: DeliveryDecision): string {
  return d.deferMinutes !== undefined ? `${d.outcome}-deferred-${d.deferMinutes}m` : d.outcome;
}

/** The seat a prompt alert is about, or the escalated row's own seat. */
function escalatedSeat(row: QueueItem): string {
  const tag = row.tags?.find(t => t.startsWith("prompt-destination:") || t.startsWith("consumed-prompt-destination:"));
  return tag ? tag.slice(tag.indexOf(":") + 1) : row.destinationSession;
}

/** The relay task's words: what the agent at the route does with it, for a seat's prompt or any other escalation. */
function relayBody(row: QueueItem, route: string, relayId: string, notificationKey: string, anchors: string[], reason: string): string {
  const seat = escalatedSeat(row);
  const work = anchors.length ? ` (${anchors.join(", ")})` : "";
  // Every value is quoted for the shell. The person's answer goes in a file, which no shell reads, and their words in a send's
  // reason go in single quotes, so nothing in a name or in their words is run or changed. A seat kept across an upgrade can still
  // run a rig from before --resolution-file, and this task's words don't change on a retry, so the record names the
  // single-quoted form for that rig.
  const queue = `OPENRIG_SESSION_NAME=${shellQuote(route)} rig queue`;
  const literal = `Keep their words in single quotes, writing each ' in them as '\\'', so the shell runs and changes nothing in them.`;
  const pickup = `Claim it when you pick it up (${queue} claim ${shellQuote(relayId)}). That tells OpenRig it reached you; it isn't the ` +
    `person's answer or approval, and closing or canceling this task doesn't clear anything at the seat.`;
  const record = `Record only what they tell you: write their words to a file exactly as they gave them (not through a shell), then run ` +
    `${queue} update ${shellQuote(relayId)} --state done --closure-reason no-follow-on --resolution-file <that file>. ` +
    `The file is read as written, so nothing in their words is run or changed. If that rig has no --resolution-file, use ` +
    `--resolution with their words in single quotes instead, writing each ' in them as '\\''.`;
  const ref = `(OpenRig escalation ${row.qitemId}, notification ${notificationKey})`;
  if (row.tags?.includes("wake-prompt-refusal")) {
    return `${seat} is stopped at a prompt in the work you handed over${work}, and it can't go on until someone answers.\n\n` +
      `${pickup}\n\n` +
      `Bring it to the person. Capture it first: rig capture ${shellQuote(seat)} shows the prompt's own words and the choices it offers. ` +
      `Show them the seat, the exact action and the choices. ${record}\n\n` +
      `No other agent passes this answer on. Once you've recorded it, send their choice yourself, as the rigs skill says for a ` +
      `seat's prompt: capture the seat again first (a changed prompt needs a new answer), then ` +
      `rig send ${shellQuote(seat)} "<key>" --dangerously-interact --reason 'task ${relayId}: <their words>'. ${literal} ` +
      `A no stays a no, never pick a ` +
      `"don't ask again" choice they didn't pick, and never send again while the effect is unknown. If the prompt has gone when ` +
      `you look, tell them it isn't waiting any more and send nothing. OpenRig retires its alert when the seat's prompt reads ` +
      `clear.\n\n${ref}`;
  }
  return `The work you handed over${work} is stuck at ${seat}: ${reason}.\n\n${pickup}\n\n` +
    `Tell the person in your own words, with what you can see (rig ps --nodes shows the team's seats), and ask what they want ` +
    `done. ${record}\n\n${ref}`;
}

/** The production port for the operator rung (A1.2: this engine IS the rung's
 *  delivery leg). It decides via the one engine, dispatches the escalation
 *  through the REAL gateway on the advertised op, and returns resolved=false so
 *  the ladder exhausts only on the episode's own receipt/termination evidence
 *  (the AM-F3 resolution pass). Before acceptance, missing/unavailable routing
 *  remains unresolved. The ladder may re-resolve it; accepted delivery stays
 *  with the gateway until its receipt or explicit termination. */
export function makeOperatorDeliveryEngine(deps: {
  home: string;
  queueRepo: QueueRepository;
  dispatch: (op: string, entityBindingRef: string, payload: unknown, opts?: { decisionId?: string }) => DispatchResult;
  registry?: { loadHumanRegistry: () => LoadResult };
  gatewayState?: () => string;
  readiness?: (human: HumanFragment) => Promise<{ ready: boolean; reason: string }>;
}): OperatorDeliveryEngine {
  const notificationKeyFor = (row: QueueItem): string => {
    const owner = deps.queueRepo.transitionLog.latestOwnerNotificationForQitem(row.qitemId);
    if (owner) return `${row.qitemId}:${owner.transitionId}`;
    const legacy = `${row.qitemId}:operator-rung`;
    // Aggregates have one episode; keep any current legacy custody across an upgrade too.
    if (row.tags?.includes("wake-prompt-refusal") || resolvedFor(row, legacy)
      || new DispatchBuffer(deps.home).pending().some(d => d.decisionId === `operator:${legacy}`)) return legacy;
    const episode = lastMeaningfulTransition(deps.queueRepo.db, row.qitemId)?.id ?? 0;
    return `${legacy}:${episode}`;
  };
  const resolvedFor = (row: QueueItem, key: string): string | null => {
    const transitions = deps.queueRepo.listTransitions(row.qitemId);
    // Prompt aggregates keep one episode across claims. Ordinary fixed-key rows can progress into another.
    const after = transitions.length && key === `${row.qitemId}:operator-rung` && !row.tags?.includes("wake-prompt-refusal")
      ? lastMeaningfulTransition(deps.queueRepo.db, row.qitemId)?.id ?? 0 : 0;
    let resolved: string | null = null;
    for (const t of transitions) {
      if (t.transitionId <= after) continue;
      const note = t.transitionNote ?? "";
      // Match the ladder: a receipt before the latest dispatch cannot resolve that dispatch.
      if (note.startsWith("escalation-rung: operator dispatched-to-engine")) resolved = null;
      if (note.split(/\s+/).includes(`notification_key=${key}`)) {
        if (note.startsWith("slack-owner-notification-posted ")) resolved = "posted";
        if (note.startsWith(`${RELAY_OWNER_NOTIFICATION_ACCEPTED_PREFIX} `)) resolved = "accepted";
        if (note.startsWith("delivery-termination:")) resolved = "terminated";
        if (note.startsWith(`${RELAY_CLAIMED_PREFIX} `)) resolved = "picked-up";
      }
    }
    return resolved;
  };
  return {
    hasAcceptedEscalation: row => {
      const key = notificationKeyFor(row);
      // This episode's relay task at the return route holds the episode, as an accepted gateway decision does.
      return resolvedFor(row, key) !== null || isEpisodeRelay(deps.queueRepo.getById(relayTaskId(key)), row.qitemId, key, OPENRIG_SENDER)
        || new DispatchBuffer(deps.home).pending().some(d => d.decisionId === `operator:${key}`);
    },
    async dispatchEscalation(row: QueueItem, reason: string, deliveryDeferred?: () => boolean,
      occurrence?: { key: string; route: string; anchors: string[] }) {
      // The episode identity the receipt must carry (Slice 14's ledger accepts
      // the current qitemId:transitionId key; an ordinary row without an owner
      // transition uses its meaningful-progress episode in the synthetic key).
      const notificationKey = occurrence ? `${notificationKeyFor(row)}|${occurrence.key}` : notificationKeyFor(row);

      const decisionId = `operator:${notificationKey}`;
      const accepted = () => new DispatchBuffer(deps.home).pending().some(d => d.decisionId === decisionId);
      const deferred = () => deliveryDeferred?.() ? accepted()
        ? { decision: "accepted-pending", resolved: false, dispatched: true, notificationKey, decisionId }
        : { decision: "deferred:rig_delivery_drain", resolved: false, dispatched: false }
        : null;
      const resolved = resolvedFor(row, notificationKey);
      if (resolved) return { decision: resolved, resolved: true, dispatched: true, notificationKey, decisionId };
      // An accepted decision belongs to the gateway even if registry access or
      // routing changes before the ladder records its dispatch marker.
      if (accepted()) return { decision: "accepted-pending", resolved: false, dispatched: true, notificationKey, decisionId };
      // This episode's relay task, already made (its dispatch marker may not be recorded yet), keeps the episode at the
      // destination it was made for, whatever the work's routes now say, as accepted gateway custody does above.
      const relayId = relayTaskId(notificationKey);
      const existing = deps.queueRepo.getById(relayId);
      const retained = (): QueueItem | null => {
        const found = deps.queueRepo.getById(relayId);
        return isEpisodeRelay(found, row.qitemId, notificationKey, OPENRIG_SENDER) ? found : null;
      };
      if (isEpisodeRelay(existing, row.qitemId, notificationKey, OPENRIG_SENDER)) {
        return { decision: `return-route:${existing!.destinationSession}`, resolved: false, dispatched: true, notificationKey };
      }
      const noteOnce = (note: string) => {
        if (deps.queueRepo.listTransitions(row.qitemId).some(t => t.transitionNote === note)) return;
        deps.queueRepo.transitionLog.append({ qitemId: row.qitemId, state: row.state, actorSession: "wake-ladder@system", transitionNote: note,
          closureTarget: row.state === "in-progress" ? deps.queueRepo.retainedClaimBlocker(row.qitemId) : undefined });
      };
      // A goal handed over with a return route takes its new escalations to that conversation as one relay task per episode,
      // ahead of the registry and any connector (return-route.ts). An episode the gateway already accepted stays with it (above).
      // An occurrence carries the route its caller resolved from the seat's current work: an alert that already went out
      // keeps the record of work that has since left it, and that record isn't where this prompt's person is.
      const routed = occurrence ? { kind: "route" as const, route: occurrence.route, anchors: occurrence.anchors }
        : resolveEscalationReturnRoute(deps.queueRepo.db, row);
      const local = routed.kind === "route" ? routeOnThisHost(routed.route) : null;
      if (routed.kind === "route" && local && existing) {
        // Another row holds the relay's id. It isn't this episode's relay: it's left as it is, and the existing route is used.
        noteOnce(`${RETURN_ROUTE_NOTE_PREFIX}relay-id-taken relay=${relayId} notification_key=${notificationKey}: another row holds this episode's relay id, so no relay was made; the existing route is used`);
      } else if (routed.kind === "route" && local) {
        const held = deferred();
        if (held) return held;
        let made = true;
        try {
          await deps.queueRepo.create({
            qitemId: relayId, sourceSession: OPENRIG_SENDER, destinationSession: local, wakeTrigger: "openrig",
            body: relayBody(row, local, relayId, notificationKey, routed.anchors, reason),
            summary: row.tags?.includes("wake-prompt-refusal")
              ? `${escalatedSeat(row)} is stopped at a prompt in the work you handed over`
              : `The work you handed over is stuck at ${escalatedSeat(row)}`,
            tags: [RELAY_TAG, `${RELAY_FOR_PREFIX}${row.qitemId}`, `${RELAY_KEY_PREFIX}${notificationKey}`],
            // A conversation's address has no pane to wake: its agent reads the task on the person's next turn, and its claim
            // is the delivery evidence.
            nudge: false,
          });
        } catch (error) {
          // The relay may have been written before the failure surfaced: keep it if it's there. Otherwise say so on the row and
          // take the existing route, and the rest of the ladder goes on.
          const kept = retained();
          if (kept) return { decision: `return-route:${kept.destinationSession}`, resolved: false, dispatched: true, notificationKey };
          const code = (error as { code?: unknown })?.code;
          noteOnce(`${RETURN_ROUTE_NOTE_PREFIX}relay-not-made relay=${relayId} notification_key=${notificationKey}${typeof code === "string" ? ` code=${code}` : ""}: the relay task couldn't be made; the existing route is used`);
          made = false;
        }
        if (made) return { decision: `return-route:${local}`, resolved: false, dispatched: true, notificationKey };
      }
      // A route this daemon can't deliver to, or two that disagree, is said on the row; the episode takes the existing route.
      if (routed.kind === "conflict") {
        noteOnce(`${RETURN_ROUTE_NOTE_PREFIX}conflict routes=${routed.routes.join(",")} notification_key=${notificationKey}: this work carries more than one return route, so neither was chosen; the existing route is used`);
      } else if (routed.kind === "route" && !local) {
        noteOnce(`${RETURN_ROUTE_NOTE_PREFIX}on-another-host route=${routed.route} notification_key=${notificationKey}: this daemon doesn't deliver to another host's conversation; the existing route is used`);
      }
      let reg: LoadResult;
      try {
        reg = deps.registry ? deps.registry.loadHumanRegistry() : loadHumanRegistry(deps.home);
      } catch {
        return { decision: "unavailable:human-registry", resolved: false, dispatched: false };
      }
      // Nobody registered yet is its own refusal (noHumans), not a broken registry: say so, as the empty list below does.
      if (!reg.ok) return { decision: reg.noHumans ? "undeliverable:no-registered-human" : "unavailable:human-registry", resolved: false, dispatched: false };
      // The escalation goes to the default person, never simply the first file: with several people and none chosen,
      // it's undeliverable and says so.
      const human = resolveDefaultPerson(reg.entities, deps.home).person;
      if (!human) {
        return { decision: reg.entities.length ? "undeliverable:no-default-person" : "undeliverable:no-registered-human", resolved: false, dispatched: false };
      }
      const { cfg, problem } = readConfig(deps.home);
      // A local carrier remains visible; no new gateway decision belongs to a channel that cannot post.
      // Already-accepted decisions returned above retain gateway custody, even if readiness later changes.
      try {
        const readiness = await (deps.readiness?.(human) ?? resolveHumanDeliveryReadiness({
          human,
          config: cfg,
          configProblem: problem,
          gatewayState: deps.gatewayState?.() ?? "unavailable",
          botToken: resolveSecret("SLACK_BOT_TOKEN", { envFile: cfg.secretsEnvFile ?? undefined }),
          home: deps.home,
        }, { entities: reg.entities }));
        if (!readiness.ready) return deferred() ?? { decision: `unavailable:human-delivery:${readiness.reason}`, resolved: false, dispatched: false };
      } catch {
        return deferred() ?? { decision: "unavailable:human-delivery:readiness-unavailable", resolved: false, dispatched: false };
      }
      const decision = decideDelivery({
        level: "ALERT",
        escalation: true,
        human: {
          entityId: human.entityId,
          deliveryClass: human.prefs.deliveryClass,
          availability: resolveAvailability(human.prefs),
        },
        dials: {
          minimumLevelThatPosts: cfg.minimumLevelThatPosts,
          minimumLevelThatInterrupts: cfg.minimumLevelThatInterrupts,
        },
        // An escalation is never held, so quiet can't change this rung's decision: a failed quiet read is ignored here
        // rather than blocking the escalation.
        quiet: (() => { try { return quietHoldFor(deps.queueRepo.db, human.entityId, new Date()); } catch { return null; } })(),
        // #5234: the person's delay for a permission-prompt alert, so the rung's marker says the post waits. The gateway
        // makes the same decision when it delivers.
        ...(human.prefs.permissionAlertDelayMinutes !== undefined && permissionPromptOccupants(row.tags).length > 0
          ? { permissionAlertDelayMinutes: human.prefs.permissionAlertDelayMinutes } : {}),
      });

      const payload = {
        qitemId: row.qitemId,
        notificationKey,
        // The person sees which seat the work is waiting on. The sender stays the row's own, so a reply in the thread
        // still goes where the row's posts go.
        summary: escalationSummary(row),
        body: row.body ?? null,
        destinationSession: human.address,
        sourceSession: row.sourceSession ?? null,
        ownerNotificationLevel: "ALERT",
        ownerNotificationKind: "human-required",
        tags: [...new Set([...(row.tags ?? []), "escalation"])],
      };
      // Readiness can yield. An already accepted decision still belongs to the gateway;
      // a new dispatch must recheck the original destination as well as its carrier.
      const held = deferred();
      if (held) return held;
      let res: DispatchResult;
      try {
        res = deps.dispatch(OUTBOUND_OP, human.address, payload, { decisionId });
      } catch (error) {
        // A transport throw after durable enqueue is not a routing refusal.
        if (accepted()) return { decision: "accepted-pending", resolved: false, dispatched: true, notificationKey, decisionId };
        throw error;
      }
      if (!res.ok) {
        return { decision: `dispatch-refused:${res.error ?? "unknown"}`, resolved: false, dispatched: false, notificationKey };
      }
      return { decision: describeDecision(decision), resolved: false, dispatched: true, notificationKey, decisionId: res.decisionId };
    },
  };
}
