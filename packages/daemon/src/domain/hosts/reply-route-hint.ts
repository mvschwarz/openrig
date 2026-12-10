// A message from another machine carries a reply line its sending machine rendered (pane-envelope.ts wrapPaneEnvelope,
// or the CLI's byte-identical wrapSendBody) without knowing this machine's routes. When this machine knows it has no
// route for the command that line shows, the receiving route replaces only that line with one that says so and names
// the existing setup that adds the route. When the sending machine says it shows the sender this conversation (Talk's
// readsBack), the line says to answer here instead, with the route as a note, and so it does when a queue create would only
// be staged for a pull the other machine may never make. Outside Talk, a person's reply to the home this machine dials (named by the
// home's self id that dial-home.json keeps) says the link doesn't collect it and, unless the home pulls over ssh (not visible
// here), nothing does, and names pairing with the home. Everything
// else is delivered exactly as sent, and an unknown route keeps the original line: no network call, no credential read, no
// reachability claim.

import { wrapPaneEnvelope } from "../../lib/pane-envelope.js";
import { resolvesToLocalHost } from "./fanout-contract.js";
import type { HostRegistryLoadResult } from "./hosts-registry-reader.js";
import { ineligibleBindingDetail, type LearnedHostBindingsFile } from "./learned-host-bindings.js";
import { pullReceiverId, queueCreateRoute, sendRoute, type ReplyRoute } from "./queue-route.js";
import type { DialHomeConfig } from "./home-dialer.js";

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

/** A path or URL as one shell word: as it is when it needs no quoting, else single-quoted. */
function shellWord(s: string): string {
  return /^[A-Za-z0-9_/.:@%+=,-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/** A person's reply (a queue create) to the home this machine dials, with no route here that delivers it. What this machine
 *  knows: the dial-home link itself doesn't collect a row staged here, and the home pulls one only through an ssh entry of its
 *  own with queue_pull, which this machine can't see; nothing here routes a create there otherwise. The line says that, names
 *  the route a native run proved (pair outward, the home's person approves; pairing learns the home's id), with the door pass
 *  the link uses, and the push for rows already staged, and keeps the reply's own command. A receiver that is an http entry
 *  set to receive by pull already has the home's address: it switches to push rather than being removed and paired again. */
function dialHomeLine(line: string, host: string, home: { homeUrl: string; headersFile?: string }, receiver: string | null,
  receiverHttp: boolean, paired: { alias: string; detail: string | null } | null): string {
  const then = line.replace(/^↩ Reply/, "Then reply");
  // Paired already (an http entry at the home's address) whose identity doesn't resolve the home: not doctored yet, or a
  // learned binding that disagrees or isn't used, which doctor reports with its fix.
  if (paired) {
    return paired.detail
      ? `↩ No reply route to ${host} yet: ${host} is the home this machine dials, and its entry here (${paired.alias}) doesn't resolve that id: ${paired.detail} ${then}`
      : `↩ No reply route to ${host} yet: ${host} is the home this machine dials, and its entry here (${paired.alias}) doesn't know that id. ` +
        `Run rig host doctor ${paired.alias} so ${host} resolves. ${then}`;
  }
  const pushStaged = receiver ? ` Rows already staged for ${receiver} then go with rig queue staged --push --for ${receiver}.` : "";
  if (receiver && receiverHttp) {
    return `↩ No reply route to ${host} yet: a queue create here is only staged for ${receiver}, which is set to receive by pull. ${host}, ` +
      `the home this machine dials, can't collect it over that link; unless ${host} pulls from this machine over ssh, nothing collects ` +
      `the row. To reply by queue without that, have ${receiver} receive by push: rig host edit ${receiver} --queue-delivery "", then ` +
      `rig host doctor ${receiver} to check that it reaches ${host}.${pushStaged} ${then}`;
  }
  const alias = receiver ?? "<alias>";
  const door = home.headersFile ? ` --headers-file ${shellWord(home.headersFile)}` : "";
  const why = receiver
    ? `a queue create here is only staged for ${receiver}. ${host}, the home this machine dials, can't collect it over that link; unless ${host} ` +
      `pulls from this machine over ssh, nothing collects the row. To reply by queue without that, pair with it: rig host remove ${receiver} ` +
      `(a pull receiver for ${host} keeps every create staged, even after pairing), then `
    : `${host} is the home this machine dials, and nothing here routes a queue create to it. To reply by queue, pair with it: `;
  return `↩ No reply route to ${host} yet: ${why}rig host pair ${shellWord(home.homeUrl)} --id ${alias}${door} (a person on ${host} approves; ` +
    `pairing gives this machine full access to ${host}'s API, not only replies, and learns its id; if it says it couldn't, run rig host doctor ${alias}).` +
    `${pushStaged} ${then}`;
}

/** The paired entry's own learned identity, when one is recorded but doesn't resolve the home: doctor reports it with its fix.
 *  Null when nothing is recorded for it (not doctored yet). Another alias's binding isn't this entry's state, so it isn't named. */
function pairedBindingDetail(registry: HostRegistryLoadResult, learned: LearnedHostBindingsFile | null, alias: string, host: string): string | null {
  if (!registry.ok || !learned) return null;
  const binding = learned.bindings[alias];
  if (!binding) return null;
  if (binding.hostId !== host) {
    return `it has learned another host id ('${binding.hostId}'). rig host doctor ${alias} reports the conflict and how to resolve it.`;
  }
  return ineligibleBindingDetail(registry.registry, { ...learned, bindings: { [alias]: binding } }, host);
}

/** The http entry this machine already has at its home's address, or null: one at the home's base URL, or at its origin alone,
 *  as `rig host pair` writes it. Another path at the same origin is another daemon (behind a path-routing proxy, say). An
 *  entry whose URL doesn't parse is skipped, so it can't hide the one that matches. */
function entryAtHome(registry: HostRegistryLoadResult, homeUrl: string): string | null {
  if (!registry.ok) return null;
  const base = (u: URL) => `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
  let home: URL;
  try { home = new URL(homeUrl); } catch { return null; }
  const wanted = new Set([base(home), home.origin]);
  const found = registry.registry.hosts.find((h) => {
    if (h.transport !== "http") return false;
    try { return wanted.has(base(new URL(h.url))); } catch { return false; }
  });
  return found ? found.id : null;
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
  /** This machine's dial-home link (dial-home.json: the home's URL, the door pass file the link uses, and, once learned, the
   *  home's self id); null when it has none. */
  loadDialHome?: () => Pick<DialHomeConfig, "homeUrl" | "homeHostId" | "headersFile"> | null;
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
  let receiver: string | null = null;
  let registry: HostRegistryLoadResult | null = null;
  let learned: LearnedHostBindingsFile | null = null;
  try {
    registry = input.loadRegistry();
    learned = input.loadBindings();
    route = match.command === "send" ? sendRoute(host, registry, learned) : queueCreateRoute(host, registry, learned);
    if (route === "staged" && registry.ok) receiver = pullReceiverId(registry.registry, host, learned);
  } catch {
    route = "unknown";
  }
  const keep = text.slice(0, text.length - match.line.length);
  // A queue create staged for a pull reaches the other machine only if it pulls, which isn't known here (a machine that
  // dials home can't), so a Talk message says to answer here.
  if (route === "staged" && input.readsBack === true) return keep + answerHereLine(match.command, sender, host, "staged");
  // A person's reply to the home this machine dials, outside Talk: the link itself doesn't collect a staged row, and nothing here
  // routes to the home otherwise, so the line says that much (the home's own ssh pull, if any, isn't visible here) and names
  // pairing. Any other staged line stays as sent: whether another receiver pulls isn't known here.
  if (match.command === "queue-create" && input.readsBack !== true && (route === "staged" || route === "none")) {
    let home: ReturnType<NonNullable<ReplyRouteHintInput["loadDialHome"]>> = null;
    try { home = input.loadDialHome?.() ?? null; } catch { home = null; }
    if (home?.homeHostId && home.homeHostId === host) {
      const pairedAlias = route === "none" && registry ? entryAtHome(registry, home.homeUrl) : null;
      const paired = pairedAlias && registry ? { alias: pairedAlias, detail: pairedBindingDetail(registry, learned, pairedAlias, host) } : null;
      const receiverHttp = receiver !== null && registry?.ok === true && registry.registry.hosts.some((h) => h.id === receiver && h.transport === "http");
      return keep + dialHomeLine(match.line, host, home, receiver, receiverHttp, paired);
    }
  }
  if (route !== "none") return text;
  const line = input.readsBack === true ? answerHereLine(match.command, sender, host, "none") : noRouteLine(match.command, sender, host);
  return keep + line;
}
