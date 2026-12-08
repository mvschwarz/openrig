// A message from another machine carries a reply line its sending machine rendered (pane-envelope.ts wrapPaneEnvelope,
// or the CLI's byte-identical wrapSendBody) without knowing this machine's routes. When this machine knows it has no
// route for the command that line shows, the receiving route replaces only that line with one that says so and names
// the existing setup that adds the route. When the sending machine says it shows the sender this conversation (Talk's
// readsBack), the line says to answer here instead, with the route as a note, and so it does when a queue create would only
// be staged for a pull the other machine may never make. Everything else is delivered exactly as sent, and an unknown route keeps
// the original line: no network call, no credential read, no reachability claim.

import { wrapPaneEnvelope } from "../../lib/pane-envelope.js";
import { resolvesToLocalHost } from "./fanout-contract.js";
import type { HostRegistryLoadResult } from "./hosts-registry-reader.js";
import type { LearnedHostBindingsFile } from "./learned-host-bindings.js";
import { queueCreateRoute, sendRoute, type ReplyRoute } from "./queue-route.js";

const DIVIDER = "\n---\n";

type ReplyCommand = "queue-create" | "send";

/** The reply lines the renderer gives this sender that name a command: its ordinary line and its issued-conversation
 *  line, rendered by wrapPaneEnvelope itself so they're the exact bytes a sending machine on this version produces.
 *  The command is read from the line, never inferred from the address. Lines that name no command (a no-reply notice)
 *  aren't returned, so they're never touched. */
function commandReplyLines(sender: string): Array<{ line: string; command: ReplyCommand }> {
  const lines = new Set([{}, { senderIssuedConversation: true }].map((meta) => wrapPaneEnvelope(sender, "", "", meta).split("\n").pop()!));
  const out: Array<{ line: string; command: ReplyCommand }> = [];
  for (const line of lines) {
    if (line.includes(`: rig queue create --destination ${sender} `)) out.push({ line, command: "queue-create" });
    else if (line.startsWith(`↩ Reply: rig send ${sender} `)) out.push({ line, command: "send" });
  }
  return out;
}

/** The line for a message whose sending machine shows the sender this seat's conversation (Talk, `readsBack`): an answer
 *  here reaches them, so it says to answer here; the missing or staged-only route comes after, as a note. It names no
 *  setup: a machine that dials home has no address here for `rig host add` to use, and can't pull a staged row. */
function answerHereLine(command: ReplyCommand, sender: string, host: string, route: "none" | "staged"): string {
  const lead = `↩ Answer here, in this conversation: the machine this came from (${host}) shows it to ${sender}.`;
  if (route === "staged") {
    return `${lead} A queue create to ${sender} from here is only staged, for ${host} to pull, and reaches them only if it does; a route isn't needed to answer.`;
  }
  const unsent = command === "queue-create" ? `a queue create to ${sender}` : `rig send to ${sender}`;
  return `${lead} This machine has no reply route to ${host}, so ${unsent} can't be sent from here; a route isn't needed to answer.`;
}

function noRouteLine(command: ReplyCommand, sender: string, host: string): string {
  return command === "queue-create"
    ? `↩ No reply route from this machine yet: no http entry or pull receiver here resolves ${host}, so a queue create to ${sender} can't be sent from here. To add one: rig host add --id <alias> --transport http --url <that machine's daemon URL>, then rig host doctor <alias> to learn its id (or set hostId: ${host} on the entry in hosts.yaml).`
    : `↩ No reply route from this machine yet: no ssh or http entry here resolves ${host}, so rig send can't reach ${sender} from here. To add one: rig host add --id <alias> with --transport ssh or http, then rig host doctor <alias> to learn its id over http (or set hostId: ${host} on the entry in hosts.yaml).`;
}

export interface ReplyRouteHintInput {
  /** The envelope as delivered. */
  text: string;
  /** The message's own text; present only for an enveloped send (absent for a raw or danger send). */
  exactText: string | undefined;
  /** The transport-derived sender (the X-OpenRig-Session header), never a body claim. */
  sender: string | null | undefined;
  fromAnotherHost: boolean | undefined;
  /** The sending machine says its client shows the sender this seat's conversation (Talk). Only then does a missing or
   *  staged-only route become "answer here"; a sender address alone never promises that anyone reads this conversation. */
  readsBack?: boolean;
  /** This machine's self-id; null before boot reconciles it, which leaves every hint unchanged. */
  selfHostId: string | null;
  loadRegistry: () => HostRegistryLoadResult;
  loadBindings: () => LearnedHostBindingsFile;
}

/** The envelope to deliver: unchanged, or with only its final reply line replaced when this machine knows it has no
 *  route for the command that line shows. */
export function correctReplyRouteHint(input: ReplyRouteHintInput): string {
  const { text, exactText, sender } = input;
  if (input.fromAnotherHost !== true || exactText === undefined || !sender) return text;
  const [member, rig, host, ...extra] = sender.split("@");
  if (!member || !rig || !host || extra.length > 0) return text;
  if (!input.selfHostId || resolvesToLocalHost(host, input.selfHostId)) return text;
  // The envelope must be this sender's, around this exact message: its From line, the message, then the reply line.
  if (!text.startsWith(`From: ${sender}\n`)) return text;
  const match = commandReplyLines(sender).find(({ line }) => text.endsWith(`${DIVIDER}${exactText}${DIVIDER}${line}`));
  if (!match) return text;
  let route: ReplyRoute;
  try {
    const registry = input.loadRegistry();
    const learned = input.loadBindings();
    route = match.command === "send" ? sendRoute(host, registry, learned) : queueCreateRoute(host, registry, learned);
  } catch {
    route = "unknown";
  }
  // A queue create staged for a pull reaches the other machine only if it pulls, which isn't known here (a machine that
  // dials home can't), so a Talk message says to answer here. Without readsBack the staged line stays as sent.
  if (route === "staged" && input.readsBack === true) {
    return text.slice(0, text.length - match.line.length) + answerHereLine(match.command, sender, host, "staged");
  }
  if (route !== "none") return text;
  const line = input.readsBack === true ? answerHereLine(match.command, sender, host, "none") : noRouteLine(match.command, sender, host);
  return text.slice(0, text.length - match.line.length) + line;
}
