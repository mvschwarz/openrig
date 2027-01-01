// @ts-check
// The network through Core's binding (modules/network/core.mjs): the words a person reads about who a request comes from and which
// network this Studio's team is on. sentAs and fromLead are fixed wording.

/** The host's why when the hub can't be read (modules/network/core.mjs WHY.unreachable; test/network-outage.test.mjs pins they match). */
export const NET_UNREACHABLE = "The network isn't reachable right now.";
export const NWORDS = Object.freeze({
  /** The head's link to this agent's page on openrig.ai. */
  onOpenrig: "Open on openrig.ai ↗",
  /** Under the message box, before sending: Core records a Studio send as the team's lead agent's. */
  sentAs: (/** @type {string} */ agent, /** @type {string} */ lead) => `${agent} sees this from ${lead}, your team's lead agent.`,
  /** The same, on a machine whose binding's agent isn't a lead (no kernel, so no lead): who it comes from, no title. */
  sentAsPlain: (/** @type {string} */ agent, /** @type {string} */ from) => `${agent} sees this from ${from}.`,
  /** The same when it's this computer's own Operator or Advisor that sends: by that name, never "your team's lead agent". */
  sentAsKernel: (/** @type {string} */ agent, /** @type {string} */ member) => `${agent} sees this from your ${member}.`,
  // The team's lead is called something else on the network (another agent there had its name first): the name the person knows, then the
  // network's once.
  sentAsRenamed: (/** @type {string} */ agent, /** @type {string} */ here, /** @type {string} */ there, /** @type {string} */ network) =>
    `${agent} sees this from your team's lead agent, ${here}, which is called ${there} on ${!network ? "the network" : /^your network$/i.test(network.trim()) ? "your network" : network}.`,
  /** A sent row's label. */
  fromLead: (/** @type {string} */ lead, /** @type {string} */ at = "") => `From ${lead}${at ? ` · ${at}` : ""}`,
  /** Sending to an agent the roster says is disconnected: the hub keeps the request until it reconnects (the page never
   *  said why it waited). The hub's own sentence when it gives one, else this. */
  waitsForReconnect: (/** @type {string} */ agent) => `${agent} isn't connected now. A request waits until it reconnects.`,
  /** A read that failed after a good one: the last view, as of then. */
  // The composer when the network can't be reached: "Not sent" with its reason.
  notSentUnreachable: (/** @type {string} */ network) => `Not sent. ${network || "The network"} can't be reached right now. Your message is still here, so try again.`,
  // The hub out of reach (fixed wording): at the top of each surface that shows network facts
  // (network agents, Sent, a network agent's page, People's network part), never in the header. Any other why keeps its own words.
  outage: (/** @type {string} */ at) => (at ? `Can't reach the network right now. Showing it as of ${at}.` : "Can't reach the network right now."),
  asOf: (/** @type {string} */ why, /** @type {string} */ at) => (why === NET_UNREACHABLE ? NWORDS.outage(at) : at ? `${why} Showing the list as of ${at}.` : why),
});
