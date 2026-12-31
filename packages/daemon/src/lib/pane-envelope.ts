// V0.3.1 slice 23 founder-walk-queue-handoff-envelope.
//
// Daemon-side renderer for the email-style envelope the recipient's
// tmux pane shows when a peer sends them a message (`rig send`) or
// when a queue handoff/create nudges them. Wrapping the body with
// From / To / --- / body / --- / ↩ Reply gives both a sender
// identity and a copy-pasteable reply hint.
//
// PARITY CONTRACT with CLI:
// `packages/cli/src/commands/send.ts :: wrapSendBody` must produce
// BYTE-IDENTICAL output for the same inputs. The two implementations
// live in separate packages because cli + daemon don't cross-import
// today; the contract is enforced via:
//   1. Identical function body (visual diff)
//   2. `packages/daemon/test/pane-envelope.test.ts` mirroring the
//      assertions in `packages/cli/test/send-header.test.ts`
//   3. Live integration parity (HG-5): a queue handoff nudge and a
//      rig send to the same destination render byte-identical
//      output except for the body content
// If you update this function, update wrapSendBody in lockstep.

import { isHumanSeatSessionRef } from "../domain/session-name.js";

const SENDER_FALLBACK = "<unknown sender>";

/** OpenRig's own sender: the daemon (`daemon@kernel`, the scheduler's existing name) or a subsystem actor (`system:health`).
 *  No seat answers at these addresses, so their envelope doesn't offer a reply. (`…@system` isn't matched: a rig may be named
 *  `system`, and its seats are real senders.) */
export const OPENRIG_SENDER = "daemon@kernel";
export const isOpenRigSender = (sender: string): boolean => sender === OPENRIG_SENDER || sender.startsWith("system:");

/** Send/broadcast header envelope metadata (ruling 03c35295). The ENVELOPE carries the machine truth;
 *  the rendered header is a PROJECTION of it. Both twins (this + cli wrapSendBody) share this shape. */
export interface EnvelopeScope {
  /** dm = a single recipient; multi = a named recipient set; rig-broadcast/topology = scaled broadcasts. */
  kind: "dm" | "multi" | "rig-broadcast" | "topology";
  /** multi: the full recipient list (WHO got it). */
  recipients?: string[];
  /** rig-broadcast: the rig + seat count (the anti-storm scale). */
  rig?: string;
  seats?: number;
}
/** Who asked for a network request, in words: "Maya, a person on mac-mini", or "a person on mac-mini" with no name. The
 *  location is the machine the request came from on the network. Never an address, so nobody reads it as one to reply to. */
export function requestedByWords(name: string | null, location: string): string {
  return `${name ? `${name}, a person` : "a person"} on ${location}`.replace(/[\r\n]/g, " ");
}

export interface EnvelopeMeta {
  /** Display-only hub attribution. The From line still names the recorded local sender. */
  networkRequester?: string;
  /** Display-only: who asked, in words (requestedByWords), when the hub requester carried a person's request. Never an address. */
  networkRequestedBy?: string;
  /** ISO-8601, stamped ONCE at the transport layer at send-time. Render READS it; never re-derives
   *  (the 51-02 wall-clock-in-projection forbids computing it at read). */
  stampISO?: string;
  scope?: EnvelopeScope;
  /** GHOST-STAGE (g): the SENDER's atom-B occupant generation-uuid, resolved ONCE at the transport
   *  layer at send-time (same seam as stampISO). Lets a recipient attribute a delayed lifecycle
   *  message to the composing generation rather than inheriting it as the current occupant's.
   *  ABSENT ⇒ UNKNOWN (cross-host --from relay whose sender isn't local, or pre-tenure daemon) —
   *  the render omits it, never forges a generation. Render is a PROJECTION of this machine truth. */
  genUuid?: string;
  /** The row this message delivers. For a person's message (an @external sender) the reply hint
   *  names it with --reply-to, so the answer joins the Slack thread the message came from (#822
   *  records that thread on the row). ABSENT ⇒ the hint stays the plain new-conversation form. */
  replyToQitem?: string;
  /** #2895 (a): false when the caller looked the sender up and `rig send` can't reach it (no session here). The reply
   *  line then names no command, since the one it would name is known to fail. ABSENT or true ⇒ today's hint. */
  senderReachable?: boolean;
  /** #3268: false when the caller looked an @external sender up and the queue would refuse it as a destination (not a
   *  registered person or shared channel). The reply line then names no command. ABSENT or true ⇒ today's hint. */
  senderRegistered?: boolean;
  /** True when the existing issued-return-route lookup records this sender as a person's conversation.
   *  Absent means unknown: keep the existing reply line rather than infer from the address's spelling. */
  senderIssuedConversation?: boolean;
  /** For a sender with no session, from the caller's read of the person registry: the default person's address, or
   *  "none-registered" when nobody is. ABSENT ⇒ unknown, and the line only points to the list. It helps a reader find a
   *  recipient; it never says the sender is that person. */
  personDiscovery?: PersonDiscovery;
  /** Twin of send.ts's field: a plain-shell send (no sender) names this machine's default person (`<id>@external`) as its
   *  default return route in the reply line. Never the sender: From keeps the unknown marker. Ignored with a sender. */
  defaultReturnRoute?: string;
  /** Twin of send.ts's field: a plain-shell send with no default return route, and why (the receiving daemon's own
   *  reason, or why its lookup failed). The reply line says so and how one is chosen. Ignored with a sender or a route. */
  noReturnRoute?: string;
}

export type PersonDiscovery = { defaultAddress: string } | "none-registered";

/** Twin of send.ts's noReturnRouteLine (byte-identity contract): a plain-shell send with no default return route. */
export function noReturnRouteLine(reason: string): string {
  return `↩ Sent from a plain shell, so there's no sender to reply to. No return route is attached: ${reason.replace(/\s+/g, " ").trim().replace(/\.$/, "")}. `
    + "rig gateway human list --json lists who's registered; rig gateway human add registers a person, and rig gateway default <id> chooses the default.";
}

/** The no-session reply line. A person-looking sender may be nobody registered, so it first points to the registry,
 *  names the default person only when there is one, and never suggests inventing a person for this address. */
export function noSessionReplyLine(senderLabel: string, discovery?: PersonDiscovery): string {
  const head = `↩ No reply by rig send: ${senderLabel} has no session.`;
  if (discovery === "none-registered") {
    return `${head} If a person sent it, rig gateway human list --json shows nobody registered here yet, so there's no reply route. `
      + `Registering a person is the operator's setup step (rig gateway human add <id> --display-name "<name>" --delivery-class <A|B|C|D> --default), not a way to reach ${senderLabel}.`;
  }
  if (discovery) {
    return `${head} If a person sent it, reply to their registered address (rig gateway human list --json lists who's registered, with their addresses; `
      + `the default person is ${discovery.defaultAddress}, which finds a recipient but doesn't prove ${senderLabel} is them).`;
  }
  return `${head} If a person sent it, reply to their registered address (rig gateway human list --json lists who's registered, with their addresses).`;
}

/** The To-line projection + anti-storm scale (header-alone distinguishability, ruling pin 2). */
export function renderToLine(recipient: string, scope?: EnvelopeScope): string {
  if (!scope || scope.kind === "dm") return `To: ${recipient}`;
  if (scope.kind === "multi") return `To: ${(scope.recipients ?? [recipient]).join(", ")}`;
  if (scope.kind === "rig-broadcast") return `To: broadcast to ${scope.rig} (${scope.seats} seats)`;
  return "To: broadcast to topology";
}

/** Short glanceable stamp MM-DD HH:MMZ (12 chars) from the transport ISO (ruling pin 3). */
export function renderShortStamp(stampISO: string): string {
  return `${stampISO.slice(5, 7)}-${stampISO.slice(8, 10)} ${stampISO.slice(11, 16)}Z`;
}

/** GHOST-STAGE (h): a delivery is FLAGGED as delayed only once its compose→write gap crosses this
 *  threshold. 10s is clearly beyond idle-wait jitter — unambiguously "this waited" — so sub-threshold
 *  gaps render nothing (measured-telemetry: a flag, not sub-second noise). ONE named constant. */
export const DELIVERED_LATENCY_FLAG_MS = 10_000;

/** GHOST-STAGE (h): append the relative delivered-latency segment to the Sent: line at the WRITE
 *  moment (daemon-side only — the CLI composes, it never delivers to a pane, so there is no compose
 *  twin for this). `deltaMs` is (write-time − the Sent: stampISO): how long the message waited since
 *  it was composed. Only a genuinely delayed delivery (deltaMs ≥ DELIVERED_LATENCY_FLAG_MS) renders a
 *  segment; whole seconds, in the g gen-suffix style (' · delivered +12s'). sent-ISO + this delta
 *  gives absolute delivered time for free. CONTAINMENT (the ' · delivered ' twin of g's ' · gen '):
 *  the segment is appended ONLY to the Sent: line WITHIN the header block (before the first "\n---\n"),
 *  so a body line that itself contains ' · delivered …' can never be mistaken for the real stamp. No
 *  Sent: line (unenveloped / meta-less send) ⇒ returned unchanged. */
export function appendDeliveredSegment(envelope: string, deltaMs: number): string {
  if (!Number.isFinite(deltaMs) || deltaMs < DELIVERED_LATENCY_FLAG_MS) return envelope;
  const marker = "\n---\n";
  const idx = envelope.indexOf(marker);
  const headerBlock = idx === -1 ? envelope : envelope.slice(0, idx);
  const rest = idx === -1 ? "" : envelope.slice(idx);
  const lines = headerBlock.split("\n");
  const sentIdx = lines.findIndex((l) => l.startsWith("Sent: "));
  if (sentIdx === -1) return envelope;
  lines[sentIdx] = `${lines[sentIdx]} · delivered +${Math.floor(deltaMs / 1000)}s`;
  return lines.join("\n") + rest;
}

/** The address OpenRig records an answer typed at this machine under (the daemon's UNATTRIBUTED_ACTOR). It names nobody,
 *  and a row there asks no one (it waits on Steering and in the Feed, and OpenRig reports it as undeliverable), so a reply hint never points at it. */
const UNATTRIBUTED_PERSON = "human@host";

/** Wrap a tmux-pane body with the canonical From/To envelope. The
 *  recipient pane sees both the sender's identity and a reply hint.
 *  Cross-host nudges should NOT double-wrap: the remote rig wraps
 *  when it processes the same command (matches `wrapSendBody`'s
 *  cross-host carve-out).
 *  `meta` (ruling 03c35295) projects the recipient scale + a transport-stamped timestamp; ABSENT ⇒
 *  today's exact DM envelope (backward-compat until every sender surface threads it). */
export function wrapPaneEnvelope(
  sender: string | undefined,
  recipient: string,
  body: string,
  meta?: EnvelopeMeta,
): string {
  // FOUNDER ROOT INVARIANT (2026-08-27, supersedes 51-09 incr 3 / ruling cb19867f Q2
  // always-suffix): the sender renders EXACTLY AS RECEIVED. A local sender is the bare
  // member@rig (the reply hint is copy-paste-usable locally); a cross-host arrival already
  // carries its origin triple from the forwarding boundary and rides verbatim — the wrapper
  // never appends this host's id to anything.
  const senderLabel = sender && sender.trim().length > 0 ? sender : SENDER_FALLBACK;
  // Only reply classification uses the bare address; From and the destination retain the origin host.
  const senderParts = senderLabel.split("@");
  const personAddress = senderParts.length === 3 && senderParts[2] ? senderParts.slice(0, 2).join("@") : senderLabel;
  const header = [`From: ${senderLabel}`, renderToLine(recipient, meta?.scope)];
  if (meta?.networkRequester) header.push(`Requester: ${meta.networkRequester.replace(/[\r\n]/g, " ")} (via network hub)`);
  if (meta?.networkRequestedBy) header.push(`Requested by: ${meta.networkRequestedBy.replace(/[\r\n]/g, " ")}`);
  if (meta?.stampISO) {
    // GHOST-STAGE (g): the sender's occupant generation rides the Sent: line as a short suffix
    // (first8 of the uuid — discriminates at per-node scale; the ledger keeps the full uuid for
    // exact joins). ABSENT gen ⇒ OMIT the suffix entirely — never "gen unknown", never a forged
    // value. The suffix is positionally bound to the Sent: header line (a body line, always after
    // the first "---", can contain " · gen …" but cannot inject a Sent: line — containment).
    const genSuffix = meta.genUuid && meta.genUuid.length > 0 ? ` · gen ${meta.genUuid.slice(0, 8)}` : "";
    header.push(`Sent: ${renderShortStamp(meta.stampISO)}${genSuffix}`);
  }
  const reply = senderLabel.endsWith("@external")
    ? meta?.senderRegistered === false
      ? `↩ No reply route: ${senderLabel} isn't a registered person (rig gateway human list lists who's registered).`
      : meta?.replyToQitem
        ? `↩ Reply if needed (to ask them to decide instead: --human-intent decision, no --reply-to, saying which message it follows): rig queue create --destination ${senderLabel} --human-intent update --reply-to ${meta.replyToQitem} --summary "<one line>" --body "..." --verify`
        : `↩ Reply if needed: rig queue create --destination ${senderLabel} --summary "<one line>" --body "..." --verify`
    : meta?.senderIssuedConversation === true
      ? `↩ Reply if needed (the person's conversation reads it when it next looks): rig queue create --destination ${senderLabel} --summary "<one line>" --body "..." --verify`
    : senderLabel === SENDER_FALLBACK && meta?.defaultReturnRoute
      ? `↩ Sent from a plain shell, so there's no sender to reply to. Its default return route is ${meta.defaultReturnRoute}, this machine's default person. To ask them, which grants no approval: rig queue create --destination ${meta.defaultReturnRoute} --human-intent decision --summary "<one line>" --body "..." --verify (it shows in their Needs you, and their answer comes back to you).`
    : senderLabel === SENDER_FALLBACK && meta?.noReturnRoute
      ? noReturnRouteLine(meta.noReturnRoute)
    : personAddress === UNATTRIBUTED_PERSON
      ? `↩ ${senderLabel} names no person: a reply there asks no one. It waits on Steering and in the Feed, and OpenRig reports it as undeliverable. To ask the person back, use their registered address (rig gateway human list lists who's registered).`
    : isHumanSeatSessionRef(personAddress)
      ? `↩ Reply if needed (to ask them to decide instead: --human-intent decision): rig queue create --destination ${senderLabel} --human-intent update --summary "<one line>" --evidence-ref "<path>" --body "..." --verify`
      : isOpenRigSender(senderLabel)
        ? "↩ Sent by OpenRig itself, not by a seat. Act on the row it names."
        : meta?.senderReachable === false
          ? noSessionReplyLine(senderLabel, meta.personDiscovery)
          : `↩ Reply: rig send ${senderLabel} "..."`;
  return [...header, "---", body, "---", reply].join("\n");
}
