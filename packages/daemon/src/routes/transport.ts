import { createHash } from "node:crypto";
import type { StandbySends } from "../domain/standby-send.js";
import { expectedActivity, expectedConversation, EXPECTED_ACTIVITY_SUPERSEDED, type ExpectedActivity, type ExpectedConversation } from "../domain/expected-conversation.js";
import { Hono, type Context } from "hono";
import { CAPTURE_INPUT_BOX_DEADLINE_MS, CAPTURE_READABLE_BUDGET_MS, type SessionTransport, type TargetSpec } from "../domain/session-transport.js";
import { authBearerTokenMiddleware } from "../middleware/auth-bearer-token.js";
import { localSeatAddress, requireSenderIdentity, resolveRecordedIdentity, transportSenderSession } from "./require-sender-identity.js";
import { OCCUPANT_GENERATION_HEADER, runtimeSwitchCustodyRefusal } from "./runtime-switch-custody.js";
import { runtimeSwitchCommittedSince, runtimeSwitchSummary } from "../domain/seat-runtime-switch-service.js";
import type Database from "better-sqlite3";
import type { OutboxHandler } from "../domain/outbox-handler.js";
import type { EventBus } from "../domain/event-bus.js";
import { recordRefusal } from "../domain/refusal-trace.js";
import type { QueueRepository, QueueDestinationAdvisory } from "../domain/queue-repository.js";
import { wrapPaneEnvelope } from "../lib/pane-envelope.js";
import { isBoundTerminalSeat } from "../domain/terminal-seat.js";
import { physicalSessionName } from "../domain/session-registry.js";
import { isIssuedConversationAddress } from "../domain/issued-conversation-address.js";
import { getSelfHostId, resolvesToLocalHost } from "../domain/hosts/fanout-contract.js";
import { broadcastToRemoteHost, captureRemoteSeat, sendToRemoteSeat, UNKNOWN_SENDER_RELAYED_NOTICE, type TalkDeps } from "../domain/hosts/remote-talk.js";
import { broadcastTargetOf } from "../domain/hosts/typing-off.js";
import { loadHostRegistry, type HostRegistryLoadResult } from "../domain/hosts/hosts-registry-reader.js";
import { loadLearnedHostBindings, type LearnedHostBindingsFile } from "../domain/hosts/learned-host-bindings.js";
import { correctReplyRouteHint } from "../domain/hosts/reply-route-hint.js";
import { loadDialHomeConfig, type DialHomeConfig } from "../domain/hosts/home-dialer.js";
import { writeCheckAdvisoryMiddleware, writeCheckGate } from "./write-check-gate.js";

/** A registered machine a request names with `host`, other than this one; null for this machine or none. */
function remoteHost(value: unknown): string | null {
  const host = typeof value === "string" ? value.trim() : "";
  return host && !resolvesToLocalHost(host) ? host : null;
}

/** The registry and fetch a remote send or capture uses: the same context the mission-control forward reads, so tests and
 *  the daemon inject them in one place. */
function talkDeps(c: Context): TalkDeps {
  return {
    loadRegistry: c.get("hostRegistryLoader" as never) as TalkDeps["loadRegistry"],
    fetchImpl: c.get("remoteFetchImpl" as never) as typeof fetch | undefined,
  };
}

/** The wait checks each seat's send makes, made once before anything is sent: the send route and the broadcast route give
 *  the same 400 answer for a wait that can't be used, so a fan-out isn't a 200 with every seat failed. */
function waitForIdleRefusal(body: { waitForIdleMs?: unknown; force?: boolean }): { ok: false; reason: "invalid_wait_for_idle"; error: string } | null {
  if (body.waitForIdleMs === undefined) return null;
  if (body.force) return { ok: false, reason: "invalid_wait_for_idle", error: "--wait-for-idle cannot be combined with force. No text was sent." };
  if (typeof body.waitForIdleMs !== "number" || !Number.isFinite(body.waitForIdleMs) || body.waitForIdleMs <= 0) {
    return { ok: false, reason: "invalid_wait_for_idle", error: "waitForIdleMs must be a positive number. No text was sent." };
  }
  return null;
}

// S2 (OPR.0.5.4.3) — the sender-side half of two-ended honesty: appended to any
// unattributed delivery's success payload and surfaced by the CLI renderers.
// Held to the S1 truthfulness bar for a success payload: what happened, what the
// recipient cannot know, and the concrete fix (sign).
const UNKNOWN_SENDER_NOTICE =
  "Delivered without sender identity: this request carried no X-OpenRig-Session header, so your recipient has no way of knowing who sent it. Follow up and sign it: from a seat shell the header stamps automatically; from anywhere else, send it as a declared sender, `rig queue create --source <you>@external --destination <seat> --summary \"<one line>\" --body-file <file>` (recorded as declared; a registered human gets a reply route). The seat's answer comes back on that task, not on its screen: once the task is closed, `rig queue show <id> --full`, with the ID the create printed, gives who closed it and their whole note. Or join this shell to a seat, `eval \"$(rig attach --self --rig <rigId> --node <logicalId> --print-env)\"`, so its sends carry that seat's name (`rig attach --help` covers adding a new member).";


// A fan-out where every recipient holds the text hasn't delivered yet, but the text still arrives unsigned.
const UNKNOWN_SENDER_HELD_NOTICE = UNKNOWN_SENDER_NOTICE.replace(/^Delivered/, "Held for delivery");

// The kernel's rig: its operator may be sent a goal the person answers in that pane, which needs no route.
const KERNEL_RIG = "kernel";

/** An unsigned send to one agent seat on a team: how a person's own agent, with no address OpenRig issued it, hands its team
 *  the goal. A message creates no task and no return route, so the seat's questions can't come back to that conversation. From
 *  a plain shell with a default person, the message names that person as its default return route, and this notice says so.
 *  The queue create that carries one also signs the work, with the address it issues. Chosen from who sent it and where it
 *  went, never from the message's text; the transport's own result is reported as it is. */
function unroutedHandoverNotice(seat: string, fallback: { route?: string; noRoute?: string } = {}): string {
  const record = `record the same goal as a queue task, which also signs it: \`rig queue create --destination ${seat} --return-route auto --summary "<the goal in a sentence>" --body-file <file>\`. Say in the body that it's the goal you just sent, so ${seat} takes it as the same work, not a second assignment. OpenRig prints the address it issues this conversation: use it for this work from then on.`;
  // From a plain shell with a default person, the message names that person as its default return route (send.ts).
  if (fallback.route) {
    return `This message carries no sender identity, so ${seat} has no way of knowing who sent it, and it created no queue task. Its default return route is ${fallback.route}, the receiving daemon's default person: the message tells ${seat} to ask there, so ${seat}'s questions go to ${fallback.route}'s Needs you and the answers come back to ${seat}. The route only carries questions and answers; it approves nothing. To track this as work answered in this conversation instead, ${record}`;
  }
  const none = fallback.noRoute
    ? ` No return route is attached: ${fallback.noRoute.replace(/\.$/, "")}. To give sends from a plain shell one, register yourself, \`rig gateway human add <your id> --display-name "<your name>" --delivery-class <A|B|C|D>\`, or choose the default person, \`rig gateway default <id>\`.`
    : "";
  return `This message carries no sender identity, so ${seat} has no way of knowing who sent it, and it created no queue task and no return route, so ${seat} can't send its questions back to this conversation.${none} If you're handing ${seat} work, ${record}`;
}

/** The same send relayed from another host (`rig send --host`, MCP `rig_send` with a host). A queue task created from there
 *  can't bring the seat's questions back either: its return route names the caller's host, and this host delivers only to
 *  routes on its own (return-route.ts `routeOnThisHost`). So no queue create is offered: followed there, it would make the
 *  task on the caller's host, not this one. */
function crossHostUnroutedNotice(seat: string): string {
  return `This message carries no sender identity, so ${seat} has no way of knowing who sent it, and it created no queue task and no return route. It was sent from a different host than ${seat}'s, and a queue task created from there wouldn't bring ${seat}'s questions back to this conversation either: ${seat}'s host doesn't deliver to a return route on another host, so they'd take the usual path on ${seat}'s host. A send from a seat's shell is signed with that seat's name.`;
}

// The unknown-sender From: marker, DERIVED from the canonical envelope wrapper
// (pane-envelope.ts SENDER_FALLBACK is unexported and its literal is
// canonicity-guarded to exactly two twin sites) — deriving at module load keeps
// one source of truth with no third definition. wrapPaneEnvelope with an absent
// sender renders "From: <marker>" as its first line.
const UNKNOWN_SENDER_MARKER = wrapPaneEnvelope(undefined, "", "").split("\n")[0]!.replace(/^From: /, "");

/**
 * A line whose first non-whitespace character is `!` runs as a shell command when typed into a Claude Code prompt (bash
 * mode). The From/To envelope keeps an ordinary send's text off the start of the prompt; a send typed exactly as given
 * (`rig send --raw`, its --to/--pod/--rig fan-out, the MCP rig_send tool) has no envelope. Such a send still goes ahead,
 * and its result carries this warning. CR acts as Enter in the pane, so CR, LF and CRLF each start a line.
 */
export function rawShellLineWarning(text: string): string | null {
  if (!text.split(/\r\n|\r|\n/).some((line) => /^\s*!/.test(line))) return null;
  return "A line of this message starts with \"!\" and goes in exactly as given, with no From/To envelope: a Claude Code prompt may run it as a shell command in the target's environment. If that isn't what you meant, check the target's screen (rig capture) and reword the line. From the CLI, an ordinary message (without --raw) adds the envelope at an agent seat; a terminal seat gets the exact text either way. To answer a prompt on purpose from the CLI, use --dangerously-interact --reason \"<why>\".";
}

const joinWarnings = (...warnings: Array<string | null | undefined>): string | undefined =>
  warnings.filter((warning): warning is string => !!warning).join(" ") || undefined;

export function transportRoutes(opts?: { bearerToken?: string | null }): Hono {
  const router = new Hono();

  const terminalToken = opts?.bearerToken ?? null;
  router.use("*", authBearerTokenMiddleware({ expectedToken: terminalToken, diagnosticContext: "terminal" }));
  // The optional write check's fail-open advisories (queue.write_check), added to a send's or broadcast's answer. Nothing is
  // added when no check ran or every check allowed.
  for (const path of ["/send", "/send-expected", "/broadcast"]) router.use(path, writeCheckAdvisoryMiddleware);

  const send = async (c: Context) => {
    const transport = c.get("sessionTransport" as never) as SessionTransport;
    const body = await c.req.json<{
      session?: string;
      deliveryId?: string;
      expectedIdentity?: unknown;
      expectedActivity?: unknown;
      deliverNowOrNotAtAll?: boolean;
      text: string;
      verify?: boolean;
      force?: boolean;
      waitForIdleMs?: number;
      dangerouslyInteract?: boolean;
      typeWithoutChecking?: boolean;
      reason?: string;
      actorSession?: string | null;
      submitOnly?: boolean;
      expectedStagedText?: string;
      expectedStagedLineCount?: number;
      /** The unwrapped text; typed instead of `text` when the recipient is a terminal seat. */
      exactText?: string;
      urgent?: boolean;
      /** Set by `rig send --raw`: exact keystrokes, not a message, so a refused one is never kept as a queue row. */
      raw?: boolean;
      /** Set by a client that relayed this send from another host (`rig send --host`, MCP `rig_send` with a host): the
       *  caller's conversation isn't on this host. It changes only the unsigned-sender notice below. */
      fromAnotherHost?: boolean;
      /** Set by `rig send` from a plain shell on this machine: its default person (`<id>@external`), which the message names as
       *  its default return route (the envelope's reply line). Or, with none, why (noDefaultReturnRoute). Each changes only the
       *  unsigned-sender notice below; neither is a sender or a queue route, and neither approves anything. */
      defaultReturnRoute?: string;
      noDefaultReturnRoute?: string;
      /** A registered machine whose seat this send is for (Talk): this daemon sends it there as `rig send --host` would.
       *  Absent, or naming this machine, it's an ordinary local send. */
      host?: string;
      /** The sending client shows the sender this seat's conversation (Talk reads it back), so an answer there reaches
       *  them. Set by that client, carried with a host send, and read with fromAnotherHost by the receiving machine. */
      readsBack?: boolean;
    }>();

    let expectedIdentity: ExpectedConversation | undefined;
    if (c.req.path.endsWith("/send-expected") || body.expectedIdentity !== undefined) {
      try { expectedIdentity = expectedConversation(body.expectedIdentity); }
      catch (error) { return c.json({ ok: false, sent: false, reason: "invalid_expected_identity", error: (error as Error).message }, 400); }
    }
    let activity: ExpectedActivity | undefined;
    if (body.expectedActivity !== undefined) {
      if (!expectedIdentity) return c.json({ ok: false, sent: false, reason: "invalid_expected_activity",
        error: "An activity condition requires an expected conversation identity." }, 400);
      try { activity = expectedActivity(body.expectedActivity); }
      catch (error) { return c.json({ ok: false, sent: false, reason: "invalid_expected_activity", error: (error as Error).message }, 400); }
    }

    // submitOnly (mechanics-gate fix d9b3989a) sends NO text — the Enter-only retry for staged
    // content; every other send still requires text.
    if (!body.session || (!body.text && !body.submitOnly)) {
      return c.json({ error: "Missing required fields: session, text" }, 400);
    }
    // OPR.0.4.1.10 — the danger override and wait mode are contradictory; reject before transport.
    if (body.dangerouslyInteract && body.waitForIdleMs !== undefined) {
      return c.json({
        ok: false,
        reason: "invalid_dangerously_interact",
        error: "--dangerously-interact cannot be combined with --wait-for-idle. No text was sent.",
      }, 400);
    }
    // The override must carry a reason for the audit record.
    if (body.dangerouslyInteract && (!body.reason || body.reason.trim().length === 0)) {
      return c.json({
        ok: false,
        reason: "dangerously_interact_requires_reason",
        error: "--dangerously-interact requires --reason explaining why the prompt is being driven. No text was sent.",
      }, 400);
    }
    const badWait = waitForIdleRefusal(body);
    if (badWait) return c.json(badWait, 400);

    // P21 I4 + S2 (OPR.0.5.4.3): the actor (the --dangerously-interact override AUDIT actor) is
    // DERIVED from the transport header, never body.actorSession. A body claim that DIFFERS is
    // simply SUPERSEDED, never a refusal: the wire decides the actor and the body never does
    // (PM ruling (A), 2026-08-11 — see require-sender-identity.ts:16-22). An ABSENT header no
    // longer refuses (founder descope, S2): a spoofer defeats a refusal by adding a header, so
    // the 401 only ever stopped honest uncounted callers. Instead the send DELIVERS, the
    // already-nullable audit actor records null (projected "unknown"), and the response carries
    // the sign-it notice below.
    if (body.typeWithoutChecking && (!body.dangerouslyInteract || !body.reason?.trim())) return c.json({ ok: false, reason: "invalid_dangerously_interact",
      error: "--type-without-checking requires --dangerously-interact and --reason. No text was sent." }, 400);
    const derivedActor = transportSenderSession(c) ?? null;
    // The MCP adapter's caller, on a direct attributed send, for every outbox row this send writes (guarded, retained or the
    // audit record below); otherwise the stamp this route has always recorded.
    const attributed = derivedActor ? resolveRecordedIdentity(c, { provenance: "transport:v1" }) : null;
    const sendIdentity = attributed?.identityPrincipal
      ? { identityProvenance: "principal:v1", identityPrincipal: attributed.identityPrincipal }
      : derivedActor ? { identityProvenance: "transport:v1" } : {};
    // Slice 16: a runtime switch's own predecessor or not-yet-committed successor doesn't send as the seat.
    const db = c.get("db" as never) as Database.Database;
    const switchHeld = runtimeSwitchCustodyRefusal(db, derivedActor, c.req.header(OCCUPANT_GENERATION_HEADER));
    if (switchHeld) return c.json(switchHeld.body, switchHeld.status);

    // Talk: a seat on another registered machine. That machine's own route delivers it, so its guards and outcomes decide.
    // A delivery id and an expected conversation go with it, and that machine's outbox and identity check answer them, as
    // they answer a local checked send. The Enter-only retry and an activity condition stay this machine's own.
    const host = remoteHost(body.host);
    if (host) {
      if (body.submitOnly || activity) {
        return c.json({ ok: false, host, reason: "remote_send_unsupported_option",
          error: "A send to another machine's seat can't take submitOnly or an activity condition: they apply to this machine's seats only. No text was sent." }, 400);
      }
      // The optional write check (off unless queue.write_check is set): this daemon checks the bare message before it goes,
      // before sendToRemoteSeat wraps it in the envelope (daemon-written: the sender, the target and a timestamp); that machine
      // checks the wrapped text, with the bare message as exactText, if it is configured too.
      const hostCheck = await writeCheckGate(c, { op: "transport.send", route: "/api/transport/send",
        actor: { session: derivedActor, signed: !!derivedActor, provenance: derivedActor ? "transport:v1" : null },
        target: { session: body.session, host }, fields: { sender: derivedActor, session: body.session, host, text: body.text ?? "" } });
      if (hostCheck.kind === "refused") return hostCheck.response;
      if (hostCheck.kind === "checked") {
        const held = runtimeSwitchCustodyRefusal(db, derivedActor, c.req.header(OCCUPANT_GENERATION_HEADER));
        if (held) return c.json(held.body, held.status);
      }
      const reply = await sendToRemoteSeat({ host, session: body.session, text: body.text, sender: derivedActor,
        senderIssuedConversation: !!db && !!derivedActor && isIssuedConversationAddress(db, derivedActor), verify: body.verify,
        force: body.force, waitForIdleMs: body.waitForIdleMs, dangerouslyInteract: body.dangerouslyInteract,
        typeWithoutChecking: body.typeWithoutChecking, reason: body.reason, urgent: body.urgent === true, readsBack: body.readsBack === true,
        raw: body.raw === true, deliverNowOrNotAtAll: body.deliverNowOrNotAtAll === true, deliveryId: body.deliveryId, expectedIdentity,
        ...(hostCheck.forwardMarker ? { writeCheckRun: hostCheck.forwardMarker } : {}) }, talkDeps(c));
      return c.json(reply.body, reply.status);
    }

    // A seat at this machine's own location is this machine's. A sender that hasn't learned this
    // machine's id sends the address whole; one that has drops the location itself, and this matches it.
    if (body.session) body.session = localSeatAddress(body.session, db);
    const resolved = await transport.resolveSessions({ session: body.session });
    if (!resolved.ok) {
      // Status is best-effort teaching only after transport finds no receiver.
      // Resolved and ambiguous sends never read the roster or human registry.
      let destinationStatus: QueueDestinationAdvisory | undefined;
      if (resolved.code === "not_found") {
        try {
          // A send from another machine already chose this one: its status doesn't tell it to pass --host.
          destinationStatus = (c.get("queueRepo" as never) as QueueRepository | undefined)?.destinationAdvisory(body.session,
            { fromAnotherHost: body.fromAnotherHost === true }) ?? undefined;
        } catch {
          destinationStatus = { code: "destination_status", status: "unknown", destinationSession: body.session,
            availableDestinations: [], message: "Destination status unknown: registry lookup unavailable." };
        }
      }
      if (resolved.code === "not_found" && destinationStatus
        && ["missing", "archived", "hosted", "conversation", "unknown"].includes(destinationStatus.status ?? "")
        && !expectedIdentity && !body.submitOnly && !body.typeWithoutChecking) {
        // Preserve the ordinary message in the existing sender outbox. This is
        // a failed direct delivery audit, not guard-bound retention or a retry.
        let recordId: string | undefined;
        try {
          const outbox = c.get("outboxHandler" as never) as OutboxHandler | undefined;
          if (!outbox) throw new Error("outbox unavailable");
          const entry = outbox.record({ senderSession: derivedActor ?? "unknown", destinationSession: body.session,
            body: typeof body.exactText === "string" ? body.exactText : body.text, ...sendIdentity });
          recordId = entry.outboxId;
          outbox.markFailed(recordId);
          return c.json({ ok: true, outcome: "recorded", sent: false, verified: false, persisted: true,
            sessionName: body.session, destinationStatus, outboxIds: [recordId],
            warning: "Message recorded in the sender outbox, not delivered. No forwarding or automatic reassignment was performed." });
        } catch {
          // Only when no record was written is the refusal itself what the log keeps (#3728); a kept record is read from the outbox.
          if (!recordId) recordRefusal(c.get("eventBus" as never) as EventBus | undefined, { type: "transport.send_refused", senderSession: derivedActor,
            session: body.session, reason: "destination_not_found_unrecorded", status: 503 });
          return c.json({ ok: false, outcome: "unconfirmed", sent: false, persisted: null, destinationStatus,
            ...(recordId ? { outboxIds: [recordId] } : {}), error: "Message-record storage is unconfirmed; no delivery was attempted." }, 503);
        }
      }
      const status = resolved.code === "ambiguous" ? 409 : 404;
      // #3728: nothing was saved for this send (no outbox record), so the refusal itself is what the log keeps.
      recordRefusal(c.get("eventBus" as never) as EventBus | undefined, { type: "transport.send_refused", senderSession: derivedActor,
        session: body.session, reason: resolved.code === "ambiguous" ? "ambiguous_destination" : "destination_not_found", status });
      return c.json({ ok: false, error: resolved.error, ...(destinationStatus ? { destinationStatus } : {}) }, status);
    }

    const exactText = typeof body.exactText === "string" ? body.exactText : undefined;
    // A message from another machine: its reply line was rendered there. When this machine knows it has no route for
    // the command that line shows, only that line changes to say so (reply-route-hint.ts); the rest is delivered as sent.
    // Computed once, where it was always computed, unless the write check reads it first (a pure step).
    let correctedText: string | undefined;
    const corrected = (): string => correctedText ??= correctReplyRouteHint({
      text: body.text ?? "", exactText, sender: derivedActor, fromAnotherHost: body.fromAnotherHost, readsBack: body.readsBack === true, selfHostId: getSelfHostId(),
      loadRegistry: (c.get("hostRegistryLoader" as never) as (() => HostRegistryLoadResult) | undefined) ?? loadHostRegistry,
      loadBindings: (c.get("hostBindingsLoader" as never) as (() => LearnedHostBindingsFile) | undefined) ?? loadLearnedHostBindings,
      loadDialHome: (c.get("dialHomeLoader" as never) as (() => DialHomeConfig | null) | undefined) ?? (() => loadDialHomeConfig()),
    });
    // The optional write check (off unless queue.write_check is set): after custody and target resolution, before the hold,
    // the standby keep and the send. It sees the text this daemon will type, after the reply-line correction.
    const resolvedNames = resolved.sessions.map((s) => s.sessionName);
    const sendCheck = await writeCheckGate(c, { op: "transport.send", route: "/api/transport/send",
      actor: { session: derivedActor, signed: !!derivedActor, provenance: derivedActor ? "transport:v1" : null },
      target: { session: body.session, resolved: resolvedNames },
      fields: () => ({ sender: derivedActor, session: body.session, resolved: resolvedNames, text: corrected(),
        ...(exactText !== undefined ? { exactText } : {}) }) });
    if (sendCheck.kind === "refused") return sendCheck.response;
    if (sendCheck.kind === "checked") {
      // After the wait: custody again, the target resolved again and the text corrected again, each compared.
      const held = runtimeSwitchCustodyRefusal(db, derivedActor, c.req.header(OCCUPANT_GENERATION_HEADER));
      if (held) return c.json(held.body, held.status);
      const checkedText = corrected();
      const again = await transport.resolveSessions({ session: body.session });
      const namesNow = again.ok ? again.sessions.map((s) => s.sessionName) : [];
      correctedText = undefined;
      if (!again.ok || JSON.stringify(namesNow) !== JSON.stringify(resolvedNames) || corrected() !== checkedText) {
        return c.json({ ok: false, sent: false, error: "write_check_target_changed",
          message: "The send's target or text changed while the write check ran; nothing was sent." }, 409);
      }
    }
    // Slice 16: a seat that is switching runtime takes no input until its switch ends. Rather than wait behind the
    // switch's lease (its whole confirmation window), the send is held at once, like any held send, and says why.
    const target = resolved.sessions.length === 1 ? resolved.sessions[0]!.sessionName : null;
    const switching = target ? runtimeSwitchSummary(db, { session: target }) : null;
    if (target && switching && (switching.phase === "preparing" || switching.phase === "confirmed")) {
      if (expectedIdentity) return c.json({ ok: false, sessionName: target, sent: false, inputPhase: "not_reached",
        reason: "expected_identity_unavailable", error: "The seat is switching runtime. No input or expected-identity constraint was retained; retry the conditional endpoint with the original expectedIdentity.",
        runtimeSwitch: switching }, 409);
      return c.json({ ok: true, sessionName: target, outcome: "retained", sent: false, verified: false, reason: "runtime_switch_in_progress",
        runtimeSwitch: switching,
        warning: `${target} is switching runtime (${switching.from} -> ${switching.to}, switch ${switching.id}) until about ${switching.deadlineAt}. Send it again after the switch; it then reaches whoever holds the seat.` });
    }
    const sendStartedAt = new Date().toISOString();

    const text = corrected();

    // Wake on a send: a seat the idle reaper stopped (asleep, `standbyStopped`) can't take input yet. The message is kept for
    // it, its wake starts, and the answer comes now: kept, and waking (or why it can't be woken). Keys for a prompt, a bare
    // Enter, a conversation-conditioned send and a fan-out keep today's handling.
    const standbySends = c.get("standbySends" as never) as StandbySends | undefined;
    // A seat that's awake again but still has messages kept from its sleep takes a new message behind them, so they
    // arrive in the order they were sent.
    const keepable = target && standbySends && !expectedIdentity && !activity && !body.submitOnly && !body.dangerouslyInteract
      && !body.typeWithoutChecking;
    const asleep = keepable ? standbySends.standbyFor(target) : null;
    const behindKept = keepable && !asleep ? standbySends.keptFor(target) : null;
    if ((asleep || behindKept) && standbySends && target) {
      const kept = standbySends.keep({ sessionName: target, text, sender: derivedActor, deliveryId: body.deliveryId,
        // Anyone may mark a send urgent; who marked it is the transport-derived sender, as for any send.
        ...(body.urgent === true ? { urgent: true } : {}),
        ...(sendIdentity.identityProvenance ? { identityProvenance: sendIdentity.identityProvenance } : {}),
        ...("identityPrincipal" in sendIdentity && sendIdentity.identityPrincipal ? { identityPrincipal: sendIdentity.identityPrincipal } : {}) },
        asleep ?? { nodeId: behindKept!.nodeId });
      return c.json(kept, kept.ok ? 200 : 409);
    }

    const result = await transport.send(body.session, text, {
      deliveryId: body.deliveryId,
      expectedIdentity,
      ...(expectedIdentity && body.deliverNowOrNotAtAll === true ? { deliverNowOrNotAtAll: true } : {}),
      ...(activity ? { expectedActivity: activity } : {}),
      verify: body.verify,
      force: body.force,
      waitForIdleMs: body.waitForIdleMs,
      dangerouslyInteract: body.dangerouslyInteract,
      typeWithoutChecking: body.typeWithoutChecking,
      reason: body.reason,
      actorSession: derivedActor, // transport-derived, never the body claim
      ...sendIdentity,
      // Anyone may mark a send urgent; who marked it is the transport-derived sender, never a body claim.
      ...(body.urgent === true ? { urgent: { by: derivedActor ?? "unknown" } } : {}),
      // Mechanics-gate fix (d9b3989a): the walk retry's bare-Enter mode, guarded in the
      // transport by the expected-staged-text precheck.
      submitOnly: body.submitOnly,
      expectedStagedText: body.expectedStagedText,
      // A message is a sender's own new intent, recorded as explicit; raw keystrokes (interact, submit-only, unchecked
      // typing) are input to a terminal, not a wake, and aren't recorded.
      ...(body.dangerouslyInteract || body.submitOnly || body.typeWithoutChecking ? {} : {
        wake: { decider: "rig-send", kind: "message" as const, explicit: true, subject: derivedActor ?? "unknown",
          evidenceKey: body.deliveryId ?? createHash("sha256").update(text).digest("hex").slice(0, 32) },
      }),
      expectedStagedLineCount: body.expectedStagedLineCount,
      exactText,
      // The caller's request: if it goes away while the send still waits, nothing is typed later.
      signal: c.req.raw.signal,
    });

    // The seat's own agent typing into its own terminal is told apart where the sender is known: it's treated like any
    // agent's message, and recorded as its own.
    const self = !!derivedActor && resolved.sessions.length === 1 && resolved.sessions[0]!.sessionName === derivedActor;
    if (self) Object.assign(result, { fromDestinationSeat: true });
    // A send with no exactText is typed as given (raw, or MCP rig_send). Keys for a prompt and the bare Enter are exempt.
    const shellLine = exactText === undefined && !body.dangerouslyInteract && !body.submitOnly ? rawShellLineWarning(text) : null;
    if (shellLine && (result.ok || result.outcome === "retained")) result.warning = joinWarnings(result.warning, shellLine);
    if (result.outcome === "retained") return c.json(result);

    if (!result.ok) {
      // A plain message refused at an approval or question prompt before anything was typed isn't lost: it is kept as one
      // queue row to the same seat, whose normal wake delivers it at its next turn. Nothing answers the prompt, and a
      // refusal the sender or operator chose (draft_delivery refuse, an expected agent or activity, a wait, an override,
      // Enter alone) keeps its meaning. Being kept doesn't mean the message was typed or read.
      const keptPrompt = result.reason === "target_needs_input" && result.sent === false && result.inputPhase === "not_reached"
        && result.activity?.state === "needs_input" && result.activity.reason !== "prompt_draft" && !result.outboxIds?.length && !result.runnerReceipt;
      const plain = !expectedIdentity && !activity && !body.submitOnly && !body.dangerouslyInteract && !body.typeWithoutChecking
        && !body.force && !body.waitForIdleMs && !body.deliverNowOrNotAtAll && !body.deliveryId && !body.raw;
      const queueRepo = c.get("queueRepo" as never) as QueueRepository | undefined;
      if (keptPrompt && plain && queueRepo && target && derivedActor) {
        try {
          const item = await queueRepo.create({ sourceSession: derivedActor, destinationSession: target, body: exactText ?? text,
            ...(body.urgent === true ? { priority: "urgent" as const } : {}), ...sendIdentity });
          // The refusal's own words say which prompt it is and how to clear it. A row whose wake couldn't be kept (the seat's held
          // messages are full) is saved, but the seat wasn't told, so no next turn is promised.
          const notified = !queueRepo.wakeNotRetained(item.qitemId);
          return c.json({ ok: true, sessionName: target, outcome: "queued", sent: false, verified: false, qitemId: item.qitemId,
            reason: result.reason, activity: result.activity, ...(notified ? {} : { wakeNotRetained: true }),
            warning: `${result.error ?? `'${target}' is at an interactive prompt. No text was sent.`} Nothing answered the prompt. The message is kept as queue row ${item.qitemId}${notified
              ? ", which the queue delivers at the seat's next turn" : ", but the seat wasn't told: its held messages are full"}. Kept is not read.` });
        } catch (err) {
          console.warn(`[transport/send] keeping a refused send as a queue row failed: ${(err as Error).message}`);
        }
      }
      const statusMap: Record<string, number> = {
        expected_identity_mismatch: 409,
        expected_identity_unavailable: 409,
        [EXPECTED_ACTIVITY_SUPERSEDED]: 409,
        invalid_expected_identity: 400,
        typing_guard_enabled: 409,
        caller_cancelled: 409,
        guard_target_unknown: 409,
        guard_target_changed: 409,
        delivery_identity_conflict: 409,
        retained_quota_full: 409,
        delivery_already_attempted: 409,
        delivery_in_progress: 409,
        native_input_pending: 409,
        delivery_indeterminate: 409,
        override_input_present: 409,
        draft_input_busy: 409,
        draft_input_unknown: 409,
        draft_input_changed: 409,
        draft_held_behind_earlier: 409,
        draft_hold_expired: 409,
        draft_wake_superseded: 409,
        session_missing: 404,
        tmux_unavailable: 503,
        transport_unavailable: 409,
        mid_work: 409,
        invalid_wait_for_idle: 400,
        invalid_dangerously_interact: 400,
        dangerously_interact_requires_reason: 400,
        wait_for_idle_timeout: 409,
        target_needs_input: 409,
        target_activity_unknown: 409,
        target_runtime_conflict: 409,
        target_runtime_not_running: 409,
        target_runtime_unverified: 409,
        prompt_override_audit_unavailable: 500,
        submit_failed: 502,
        send_failed: 502,
        invalid_submit_only: 400,
        staged_mismatch: 409,
        pane_in_mode: 409,
      };
      const status = (statusMap[result.reason ?? ""] ?? 500) as 400 | 404 | 409 | 500 | 502 | 503;
      // A send that waited while its seat switched runtime: say so, and that it needs sending again.
      const moved = result.reason === "guard_target_changed" && result.sent === false && target ? runtimeSwitchCommittedSince(db, target, sendStartedAt) : null;
      if (moved) {
        Object.assign(result, { runtimeSwitch: moved,
          error: `${result.error ?? "The seat changed while this send waited."} ${target} moved to ${moved.to} (runtime switch ${moved.id}) while this send waited, so nothing was typed. Send it again to reach its new occupant.` });
      }
      return c.json(result, status);
    }

    // A3 (P22): auto-record the DISPATCHED send into the sender-side outbox, so a derived send cannot
    // accept-and-drop at the audit layer (the specimen-5 window: no outbox row, attribution survived only
    // via provider JSONL). STRICTLY DOWNSTREAM of the certified header-derivation (line 65): it consumes
    // the already-derived `derivedActor`, never re-derives or alters it. Records only a DERIVED send —
    // `derivedActor` present — with the era-stamp `transport:v1` (the sole mode this header-derived route
    // produces; a cross-host relay's header IS the origin triple, so the recorded sender is the ORIGIN,
    // never the relay). A null-actor send has no derived sender to attribute (no fabricated row). The
    // send is already committed, so a rare audit-write failure is LOGGED, never a false-negative on a
    // delivered send.
    if (derivedActor && !body.submitOnly && !result.outboxIds?.length) { // Deferred sends already own their original outbox rows.
      const outbox = c.get("outboxHandler" as never) as OutboxHandler | undefined;
      if (outbox) {
        try {
          const entry = outbox.record({
            senderSession: derivedActor,
            destinationSession: body.session,
            body: result.envelopeOmitted && exactText !== undefined ? exactText : text,
            ...sendIdentity,
          });
          // The input was dispatched successfully; mark its audit row as broadcast does.
          outbox.markDelivered(entry.outboxId);
        } catch (err) {
          console.warn(`[transport/send] outbox auto-record failed (send already delivered): ${(err as Error).message}`);
        }
      }
    }

    // S2 (OPR.0.5.4.3) sender-side honesty: an unattributed delivery tells the sender, on the
    // success payload the CLI renderers surface, that the recipient cannot know who sent it.
    // Composes with any existing transport warning; attributed sends see no change and no nag.
    // To one agent seat on a team, a message says instead that the send created no task or return route, and how to record
    // the same goal as routed work. The kernel's operator, a terminal seat (read from the destination as send() reads it:
    // a raw or MCP send carries no exactText, so the result can't say), keys for a prompt, the bare Enter that submits
    // staged text and a fan-out keep the sign-it notice. A send relayed from another host says no task from there would
    // bring the questions back, and offers no queue create, in either notice.
    if (!derivedActor) {
      const only = resolved.sessions.length === 1 ? resolved.sessions[0]! : null;
      const message = !body.dangerouslyInteract && !body.submitOnly;
      const terminal = (name: string) => {
        try { return isBoundTerminalSeat(db, name) || isBoundTerminalSeat(db, physicalSessionName(db, name)); } catch { return true; }
      };
      const relayed = body.fromAnotherHost === true;
      const notice = only && only.rigName !== KERNEL_RIG && message && !terminal(only.sessionName)
        ? relayed ? crossHostUnroutedNotice(only.sessionName) : unroutedHandoverNotice(only.sessionName, {
          ...(typeof body.defaultReturnRoute === "string" && body.defaultReturnRoute.trim() ? { route: body.defaultReturnRoute.trim() } : {}),
          ...(typeof body.noDefaultReturnRoute === "string" && body.noDefaultReturnRoute.trim() ? { noRoute: body.noDefaultReturnRoute.trim() } : {}) })
        : relayed ? UNKNOWN_SENDER_RELAYED_NOTICE : UNKNOWN_SENDER_NOTICE;
      result.warning = result.warning ? `${result.warning} ${notice}` : notice;
    }

    return c.json(result);
  };
  router.post("/send", send);
  // Separate capability path: an older daemon refuses with 404 instead of ignoring a new field.
  router.post("/send-expected", send);

  router.post("/capture", async (c) => {
    const transport = c.get("sessionTransport" as never) as SessionTransport;
    const body = await c.req.json<{
      session?: string;
      rig?: string;
      pod?: string;
      lines?: number;
      inputBox?: boolean;
      readable?: { width?: unknown; height?: unknown };
      /** A registered machine whose seat to capture (Talk's "screen now"): that machine's own route answers. */
      host?: string;
    }>();
    const host = remoteHost(body.host);
    if (host) {
      if (!body.session || body.rig || body.pod) {
        return c.json({ ok: false, host, error: "A capture on another machine takes one session (no rig or pod fan-out)." }, 400);
      }
      const { host: _host, ...forward } = body;
      const reply = await captureRemoteSeat(host, forward as Record<string, unknown>, talkDeps(c));
      return c.json(reply.body, reply.status);
    }
    // As for a send: a seat at this machine's own location is this machine's.
    if (body.session) body.session = localSeatAddress(body.session, c.get("db" as never) as Database.Database | undefined);
    // Read an agent seat's input box only when the request asks: `rig capture` and the MCP tool do; send --verify and
    // walk read only the pane text. The same readers learn when a pane is too small to show a prompt.
    const inputBox = body.inputBox === true;
    const promptPane = inputBox;
    // `rig capture --readable` / `--size WxH`: read a small seat at that size, then give its window back.
    const dimension = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 1000;
    if (body.readable !== undefined && !(dimension(body.readable?.width) && dimension(body.readable?.height))) {
      return c.json({ ok: false, error: "readable needs a width and height, whole numbers from 1 to 1000" }, 400);
    }
    const readable = body.readable ? { width: body.readable.width as number, height: body.readable.height as number } : undefined;

    // Multi-target: rig or pod
    if (body.rig || body.pod) {
      const target: TargetSpec = body.pod
        ? { pod: body.pod, rig: body.rig }
        : { rig: body.rig! };

      const resolved = await transport.resolveSessions(target);
      if (!resolved.ok) {
        return c.json({ ok: false, error: resolved.error }, 404);
      }

      // One budget for the whole fan-out's input-box reads, so slow tmux adds at most that to the request.
      const inputBoxBudget = { remainingMs: CAPTURE_INPUT_BOX_DEADLINE_MS };
      // And one for readable reads, so a fan-out of small seats returns inside the CLI's wait.
      const readableBudget = { remainingMs: CAPTURE_READABLE_BUDGET_MS };
      const results = [];
      for (const session of resolved.sessions) {
        const result = await transport.capture(session.sessionName, { lines: body.lines, inputBox, inputBoxBudget, promptPane,
          ...(readable ? { readable, readableBudget } : {}) });
        results.push(result);
      }
      return c.json({ results });
    }

    // Single target: session
    if (!body.session) {
      return c.json({ error: "Provide session, rig, or pod to capture" }, 400);
    }

    const result = await transport.capture(body.session, { lines: body.lines, inputBox, promptPane, ...(readable ? { readable } : {}) });
    if (!result.ok) {
      const statusMap: Record<string, number> = {
        session_missing: 404,
        tmux_unavailable: 503,
        transport_unavailable: 409,
        capture_failed: 502,
      };
      const status = (statusMap[result.reason ?? ""] ?? 404) as 404 | 409 | 502 | 503;
      return c.json(result, status);
    }
    return c.json(result);
  });

  router.post("/broadcast", async (c) => {
    const transport = c.get("sessionTransport" as never) as SessionTransport;
    const body = await c.req.json<{
      rig?: string;
      pod?: string;
      // OPR.0.4.3.30 — explicit multi-recipient list (`rig send --to a,b`).
      sessions?: string[];
      text: string;
      verify?: boolean;
      force?: boolean;
      // OPR.0.4.3.30 — plumbed through so `rig send` fan-out carries the same guard/wait
      // semantics as a single send. Each is applied PER recipient inside broadcast()'s loop
      // (the danger audit fires once per seat, not once per batch).
      waitForIdleMs?: number;
      dangerouslyInteract?: boolean;
      typeWithoutChecking?: boolean;
      reason?: string;
      actorSession?: string | null;
      urgent?: boolean;
      // OPR.0.4.3.30 — when set, the fan-out wraps each recipient in its own From/To envelope.
      // `rig broadcast` never sets it (raw-to-all, unchanged).
      envelopeSender?: string | null;
      /** A registered machine to broadcast on: that machine's own broadcast route resolves the target and sends. */
      host?: string;
    }>();

    if (!body.text) {
      return c.json({ error: "Missing required field: text" }, 400);
    }
    // Each seat refuses a wait it can't use, so the fan-out answers it once, as the send route does, before any seat is sent to.
    const badWait = waitForIdleRefusal(body);
    if (badWait) return c.json(badWait, 400);

    // P21 I4 + S2 (OPR.0.5.4.3): the --dangerously-interact override AUDIT actor is DERIVED from the
    // transport header (see /send). An absent header no longer refuses — the send proceeds and the
    // audit's already-nullable actor records null (projected "unknown"); the response carries the
    // sign-it notice below.
    if (body.typeWithoutChecking && (!body.dangerouslyInteract || !body.reason?.trim())) return c.json({ ok: false, reason: "invalid_dangerously_interact",
      error: "--type-without-checking requires --dangerously-interact and --reason. No text was sent." }, 400);
    const derivedActor = transportSenderSession(c) ?? null;
    // Slice 16: a runtime switch's own predecessor or not-yet-committed successor doesn't send as the seat.
    const switchHeld = runtimeSwitchCustodyRefusal(c.get("db" as never) as Database.Database, derivedActor, c.req.header(OCCUPANT_GENERATION_HEADER));
    if (switchHeld) return c.json(switchHeld.body, switchHeld.status);

    // P21 I4 (orch ruling from specimen 5 — the false "From: pm-lead" the incident acted upon): the
    // From: line rendered into every recipient's terminal MUST DERIVE from the transport identity, never
    // the body value. A present body.envelopeSender signals the ENVELOPED fan-out (rig send); its value
    // is IGNORED and the From: is the derived actor. A cross-host relay re-stamps X-OpenRig-Session from
    // ITS authenticated context (not a caller --from string). S2 (OPR.0.5.4.3): an unattributable
    // enveloped send now DELIVERS with the explicit unknown-sender marker as its From: — the specimen-5
    // rule is preserved unweakened: the body claim is STILL never rendered; the recipient sees honest
    // "unknown", never an unverified name. Raw `rig broadcast` = no envelope.
    let envelopeSender: string | undefined = undefined;
    if (body.envelopeSender !== undefined && body.envelopeSender !== null) {
      envelopeSender = derivedActor ?? UNKNOWN_SENDER_MARKER;
    }

    // Read as the relay's typing_off check reads a forwarded broadcast (one reading for both).
    const target: Exclude<TargetSpec, { session: string }> = broadcastTargetOf(body);

    // A broadcast naming another registered machine is that machine's to resolve and send, with this relay's typing_off
    // list held. It never falls through to a rig of the same name on this machine.
    const host = remoteHost(body.host);
    // The optional write check (off unless queue.write_check is set): on the sender and target this route derived above,
    // before the remote branch and the local fan-out.
    const broadcastCheck = await writeCheckGate(c, { op: "transport.broadcast", route: "/api/transport/broadcast",
      actor: { session: derivedActor, signed: !!derivedActor, provenance: derivedActor ? "transport:v1" : null },
      target: { ...target, ...(host ? { host } : {}) },
      fields: { sender: derivedActor, envelopeSender: envelopeSender ?? null, target, ...(host ? { host } : {}), text: body.text } });
    if (broadcastCheck.kind === "refused") return broadcastCheck.response;
    if (broadcastCheck.kind === "checked") {
      // After the wait: custody again. The target is the request's own spec, resolved to seats only by the fan-out below,
      // so there is nothing resolved before the check to compare.
      const held = runtimeSwitchCustodyRefusal(c.get("db" as never) as Database.Database, derivedActor, c.req.header(OCCUPANT_GENERATION_HEADER));
      if (held) return c.json(held.body, held.status);
    }
    if (host) {
      const reply = await broadcastToRemoteHost({ host, target, text: body.text, sender: derivedActor, enveloped: envelopeSender !== undefined,
        verify: body.verify, force: body.force, waitForIdleMs: body.waitForIdleMs, dangerouslyInteract: body.dangerouslyInteract,
        typeWithoutChecking: body.typeWithoutChecking, reason: body.reason, urgent: body.urgent === true,
        // As for the local fan-out below: with a wait, a caller that goes away stops it there too; without one, it runs on.
        ...(body.waitForIdleMs !== undefined ? { signal: c.req.raw.signal } : {}),
        ...(broadcastCheck.forwardMarker ? { writeCheckRun: broadcastCheck.forwardMarker } : {}) }, talkDeps(c));
      return c.json(reply.body, reply.status);
    }

    const result = await transport.broadcast(target, body.text, {
      verify: body.verify,
      force: body.force,
      waitForIdleMs: body.waitForIdleMs,
      dangerouslyInteract: body.dangerouslyInteract,
      typeWithoutChecking: body.typeWithoutChecking,
      reason: body.reason,
      actorSession: derivedActor, // transport-derived, never the body claim
      ...(body.urgent === true ? { urgent: { by: derivedActor ?? "unknown" } } : {}),
      envelopeSender, // the From: is the DERIVED identity (never the body value) — orch ruling (a)
      ...(derivedActor ? { identityProvenance: "transport:v1" } : {}),
      // Each recipient's message is recorded as a single send's is (explicit, the sender's own intent); raw keystrokes
      // (interact, unchecked typing) aren't a wake and aren't recorded. The seat is in each attempt's key, so one
      // evidence key names the message for every recipient.
      ...(body.dangerouslyInteract || body.typeWithoutChecking ? {} : {
        wake: { decider: "rig-send", kind: "message" as const, explicit: true, subject: derivedActor ?? "unknown",
          evidenceKey: createHash("sha256").update(body.text).digest("hex").slice(0, 32) },
      }),
      // With waitForIdleMs (a direct API caller; the CLI refuses --wait-for-idle on a fan-out), recipients not
      // yet started when the caller goes away are not written, as for a single send (#1513): a canceled wait
      // must not type later. Without it (every `rig broadcast` and `rig send --to/--pod/--rig`), the fan-out runs
      // to the end after the caller goes away, so a client deadline doesn't drop the recipients it hadn't reached
      // yet (#3726); each one's outcome is recorded below as usual.
      ...(body.waitForIdleMs !== undefined ? { signal: c.req.raw.signal } : {}),
    });

    // A3b (P22 follow-on, planner-ruled IN scope): auto-record the fan-out — N rows, ONE per RESOLVED
    // recipient. The schema is a per-recipient design (destination_session is typed + indexed; per-row
    // delivery_state), so a partial fan-out records the TRUTH per recipient, never a lossy aggregate.
    // STRICTLY DOWNSTREAM of the certified derivation (derivedActor above): each row's sender is the
    // already-derived actor; destination = the RESOLVED session, NEVER the TargetSpec (which would poison
    // the typed session column). Best-effort per row: the fan-out is already dispatched, so a rare
    // audit-write failure is logged, never a false-negative on delivery.
    if (derivedActor) {
      const outbox = c.get("outboxHandler" as never) as OutboxHandler | undefined;
      if (outbox) {
        for (const r of result.results) {
          if (!r.sessionName || r.outcome === "retained" || r.outboxIds?.length) continue;
          try {
            const entry = outbox.record({
              senderSession: derivedActor,
              destinationSession: r.sessionName,
              body: body.text,
              identityProvenance: "transport:v1",
            });
            if (r.ok) outbox.markDelivered(entry.outboxId);
            else if (r.inputPhase === "attempted" || r.inputPhase === "written" || r.sent === true) outbox.markIndeterminate(entry.outboxId);
            else outbox.markFailed(entry.outboxId);
          } catch (err) {
            console.warn(`[transport/broadcast] outbox auto-record failed for ${r.sessionName} (fan-out already dispatched): ${(err as Error).message}`);
          }
        }
      }
    }

    // S2 (OPR.0.5.4.3) sender-side honesty: an unattributed fan-out's response carries the
    // sign-it notice for the CLI renderers to surface. Attributed fan-outs are unchanged. A fan-out that reached nobody
    // (an unknown rig, every send refused) doesn't carry it, but a retained send is typed later and is still unsigned.
    // A fan-out without envelopeSender (`rig send --raw --to/--pod/--rig`) types the text as given: it carries the same
    // warning as a raw single send. `rig broadcast` always sets envelopeSender.
    const reached = result.sent + (result.retained ?? 0) > 0;
    const shellLine = reached && (body.envelopeSender === undefined || body.envelopeSender === null) && !body.dangerouslyInteract
      ? rawShellLineWarning(body.text) : null;
    const unsigned = !derivedActor && reached ? (result.sent > 0 ? UNKNOWN_SENDER_NOTICE : UNKNOWN_SENDER_HELD_NOTICE) : null;
    const warning = joinWarnings(shellLine, unsigned);
    return c.json(warning ? { ...result, warning } : result);
  });

  return router;
}
