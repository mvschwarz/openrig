// OPR.0.5.6.14 — THE one destination-classification seam.
//
// Every nudge/dispatch destination is classified exactly once, here:
//   pane-bound        → terminal transport (unchanged semantics)
//   gateway-routable  → the gateway subsystem owns delivery (the queue row is
//                       its input; its ledger is the delivery record; tmux is
//                       never consulted — it can never hold these addresses)
//   hosted            → a hosted member (an outside tool on the team) whose
//                       authored roster entry declares a trigger: the wake rings it
//   unroutable        → an honest structured teaching refusal; tmux is never
//                       consulted for an address it can never hold
//
// D3 forward-design (Q-e), as settled on #192: the channel map does not change
// who owns transport, so it is not a class here. Its one resolver is
// slack/channel-map.ts, shared by every channel decision (outbound posting,
// `rig slack verify` and human delivery readiness); inbound channel routing
// belongs in slack/thread-routing.ts, in front of thread → seat, through that
// same module. Neither may become a third resolver beside this function — this
// is deliberately the single classification site the wake path consults.
//
// Class membership, in order:
//   1. `@external` addresses (registered entities AND literal-scheme one-offs)
//      are gateway-routable — the folded gateway-owned wake contract.
//      Registration/admission refusals stay at their existing admission layer;
//      classification here is about WHO OWNS TRANSPORT, not who is admitted.
//   2. A topology seat with an explicit tmux binding is pane-bound — terminal
//      transport, including a registered human seat with a real pane and its
//      honest not-found outcomes when down. A paneless/external_cli binding is
//      NOT terminal evidence merely because the seat exists in topology.
//   3. Any remaining address the human registry resolves to a registered human
//      (canonical-form aliases like human-founder@kernel — the live 4-row
//      specimen class) is gateway-routable: a PANELLESS virtual identity whose
//      delivery rides the gateway, exactly like its @external address.
//   4. A hosted member whose roster entry declares a trigger is hosted. One with no
//      trigger stays unroutable, so its person is told; its teaching says it picks up its
//      work when its person asks it to or on a schedule they set, not to fix the address.
//   5. An address OpenRig issued to a person's own conversation (#3964's issued return route) stays unroutable: nothing
//      pushes work to it. Its teaching says the work waits for the conversation's own read, as a hosted member's does.
//   6. A seat joined with `rig attach` as an external CLI stays unroutable too: it runs in someone else's program, so
//      OpenRig can't type into it. Its teaching says the work waits for that program's own read, never to fix the address.
//   7. A stopped topology seat stays queued with its recorded stop reason; an old stop never promises pickup.
//   8. A conversation that handed its work over here naming itself as the return route (basis `caller`), as a front-door
//      conversation under the name its person gave it does, stays unroutable: nothing pushes work to it. Its teaching
//      says the work waits for the conversation's own read, as an issued address's does. Checked after the stopped seat.
//   9. Anything else is unroutable, with teaching that names BOTH checks.
import { parseSessionName } from "../session-name.js";
import { describeCheckIn, type MemberCheckIn } from "../connection-contract.js";
import type { RosterWake } from "../rosters.js";
import { resolveRegisteredHumanAddress, type HumanFragment } from "./human-registry.js";
import type { PersonDiscovery } from "../../lib/pane-envelope.js";

export type DestinationClass =
  | { class: "pane-bound" }
  | { class: "gateway-routable"; resolvedHuman: string | null; via: "external-address" | "registry-alias";
      /** The registered person's primary binding, which carries their delivery: Slack, or a relay to its bridge. */
      primary?: { kind: string; connectorRef: string } }
  | { class: "hosted"; wake: RosterWake }
  | { class: "unroutable"; teaching: string; stopped?: true };

export interface ClassifyDeps {
  /** Registered human entities (null/empty when the registry is absent/unreadable —
   *  classification degrades to external-address + topology checks only). */
  entities: readonly HumanFragment[] | null;
  /** Does this daemon have an explicit terminal transport for the destination? */
  hasTerminalTransport: (destination: string) => boolean;
  /** The trigger a hosted member's roster entry declares, when it declares one. */
  hostedWake?: (destination: string) => RosterWake | null;
  /** Whether a roster lists the destination as a hosted member, trigger or not. */
  isHostedMember?: (destination: string) => boolean;
  /** The existing roster/inbox check-in reading used by the team view. */
  hostedCheckIn?: (destination: string) => MemberCheckIn;
  /** Whether OpenRig issued this address to a person's own conversation (return-route.ts). */
  isIssuedConversation?: (destination: string) => boolean;
  /** Whether the address is a seat joined with `rig attach` as an external CLI, in an active rig. */
  isExternalCliSeat?: (destination: string) => boolean;
  /** A confirmed stop of the latest topology session, and a wake attempt attributed to that exact stop, if recorded. */
  stoppedSeat?: (destination: string) => { reason: string | null; wakeOutcome: string | null } | null;
  /** Whether this address handed work over here naming itself as the return route (issued-conversation-address.ts). */
  isSelfRoutedConversation?: (destination: string) => boolean;
  /** For the general unroutable teaching only: the default person's address, or "none-registered" when nobody is.
   *  Undefined when unknown. It names who the registry offers; it never reroutes the work or registers anyone. */
  personDiscovery?: () => PersonDiscovery | undefined;
}

/** The general unroutable teaching. A person-looking address may name nobody registered, so it first points to the
 *  registry, names the default person only when there is one (a way to find the recipient, not proof the address means
 *  them), and never suggests making up a person for this address. */
export function unroutableTeaching(destination: string, discovery?: PersonDiscovery): string {
  const checked = `unroutable: '${destination}' has no terminal transport on this daemon and names no registered human — ` +
    `no transport can hold this address (checked: tmux bindings + the human registry). `;
  if (discovery === "none-registered") {
    return checked + "If it's meant for a person, `rig gateway human list --json` shows nobody registered here yet. Registering one is " +
      "the operator's setup step (`rig gateway human add <id> --display-name \"<name>\" --delivery-class <A|B|C|D> --default`; " +
      "Studio does it for the person who installs it), not a new name to make up for this address. Otherwise fix the address.";
  }
  if (discovery) {
    return checked + "If it's meant for a person, `rig gateway human list --json` lists who's registered, with their addresses; the default person is " +
      `${discovery.defaultAddress}, which finds a recipient but doesn't prove '${destination}' means them. Otherwise fix the address.`;
  }
  return checked + "If it's meant for a person, `rig gateway human list --json` lists who's registered, with their addresses; use the one you mean. " +
    "Otherwise fix the address.";
}

/** Whether a recorded wake result says no transport could take the wake: an address nothing holds (`unroutable:`), or a
 *  hosted member with no wake trigger or a conversation address OpenRig issued, whose work waits until it reads its queue
 *  (`awaiting-pickup:`). Every reader of a recorded no-route result reads both the same way. */
export function recordsNoWakeRoute(recorded: string | null | undefined): boolean {
  return !!recorded && (recorded.startsWith("unroutable:") || recorded.startsWith("awaiting-pickup:"));
}

/** What a sender is told about an address OpenRig issued to a person's own conversation: the address is right, and the
 *  work waits there for that conversation to read it. Shared with the queue's destination status, so a create, a handoff
 *  or a send to that address never reads it as a missing seat. */
export function issuedConversationTeaching(destination: string): string {
  return `awaiting-pickup: '${destination}' is an address OpenRig issued to a person's own conversation ` +
    "(Claude Code or Codex, not a seat), so no wake is sent. The work waits there until that conversation reads it, through the " +
    "openrig plugin's hooks or its own check; its claim is the only sign it was picked up.";
}

/** What a sender is told about a conversation that named itself as its work's return route, such as a front-door
 *  conversation under the name its person gave it: the address is right, and the work waits there for that conversation
 *  to read it. Shared with the queue's destination status, as the issued address's teaching is. */
export function selfRoutedConversationTeaching(destination: string): string {
  return `awaiting-pickup: '${destination}' is a conversation that named itself as its work's return route ` +
    "(a person's own conversation under the name its person gave it, such as rig mcp serve --front-door; not a seat), so no " +
    "wake is sent. The work waits there until that conversation reads its own queue; its claim is the only sign it was picked up.";
}

export function classifyDestination(destination: string, deps: ClassifyDeps): DestinationClass {
  // The resolved person's primary binding, from the same registry read (it names what carries the delivery).
  const primaryOf = (address: string | null) => {
    const binding = address ? deps.entities?.find((e) => e.address === address)?.connectorBindings.find((b) => b.role === "primary") : undefined;
    return binding ? { primary: { kind: binding.kind, connectorRef: binding.connectorRef } } : {};
  };
  const parsed = parseSessionName(destination);
  if (parsed.kind === "external") {
    const resolved = deps.entities ? resolveRegisteredHumanAddress(destination, deps.entities) : null;
    return { class: "gateway-routable", resolvedHuman: resolved, via: "external-address", ...primaryOf(resolved) };
  }
  if (deps.hasTerminalTransport(destination)) {
    return { class: "pane-bound" };
  }
  const aliasResolved = deps.entities ? resolveRegisteredHumanAddress(destination, deps.entities) : null;
  if (aliasResolved) {
    return { class: "gateway-routable", resolvedHuman: aliasResolved, via: "registry-alias", ...primaryOf(aliasResolved) };
  }
  const wake = deps.hostedWake?.(destination) ?? null;
  if (wake) return { class: "hosted", wake };
  if (deps.isHostedMember?.(destination)) {
    // The member reads this teaching too: the address is right, and it isn't a person to register. A requester's
    // assistant repeats it, so it says the work waits, not that it can't be delivered.
    const checkIn = deps.hostedCheckIn?.(destination);
    if (checkIn && (checkIn.expectedMinutes !== null || checkIn.onRequest)) {
      const cadence = checkIn.status === "checking-in"
        ? `has been checking in about every ${checkIn.expectedMinutes} min`
        : `reports ${describeCheckIn(checkIn)}`;
      return { class: "unroutable", teaching: `awaiting-pickup: '${destination}' is a hosted member that ${cadence}. ` +
        "No wake is sent; this request waits in its queue for its next inbox read." };
    }
    return {
      class: "unroutable",
      teaching: `awaiting-pickup: '${destination}' is a hosted member with no wake trigger, so no wake is sent. The work waits ` +
        `in its queue until the member reads it: when its person asks it to, on a schedule they set, or through a local seat connected to it.`,
    };
  }
  if (deps.isIssuedConversation?.(destination)) {
    // The seat that sent the work reads this, and repeats it to the person: the address is right, and OpenRig can't see the
    // conversation's reads, so it says the work waits there, never that it was delivered or that it can't be.
    return { class: "unroutable", teaching: issuedConversationTeaching(destination) };
  }
  if (deps.isExternalCliSeat?.(destination)) {
    // The address is right: the seat runs in someone else's program, which reads its own queue.
    return { class: "unroutable", teaching: `awaiting-pickup: '${destination}' is a seat attached from an outside program ` +
      "(rig attach, an external CLI), so OpenRig can't type into it and no wake is sent. The work waits in its queue until that " +
      "program reads it; its claim is the only sign it was picked up." };
  }
  const stopped = deps.stoppedSeat?.(destination);
  if (stopped) {
    return { class: "unroutable", stopped: true,
      teaching: `awaiting-pickup: '${destination}' is a stopped seat (recorded reason: ${stopped.reason ?? "unknown"}). ` +
        "The work waits in its queue. " + (stopped.wakeOutcome
          ? `Last recorded wake attempt for this stop: ${stopped.wakeOutcome}. Pickup is not confirmed or promised.`
          : "Whether anything will start it is unknown; pickup is not promised.") };
  }
  if (deps.isSelfRoutedConversation?.(destination)) {
    // The seat that sent the work reads this: the address is right, so it's never told to fix it or register a person.
    return { class: "unroutable", teaching: selfRoutedConversationTeaching(destination) };
  }
  return { class: "unroutable", teaching: unroutableTeaching(destination, deps.personDiscovery?.()) };
}
