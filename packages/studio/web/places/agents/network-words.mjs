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
  // A network agent the network holds offline (a person on the network disconnected it, so its computer's next connect doesn't bring it back
  // by itself): said in these words whatever the hub's own sentence is, with Reconnect where the host says it works (row.actions).
  held: (/** @type {string} */ agent) => `${agent} isn't connected now. Its conversation stays here.`,
  reconnect: "Reconnect", reconnecting: "Reconnecting…",
  reconnectFailed: (/** @type {string} */ why) => why || "Reconnect didn't go through. Try again in a moment.",
  /** After Reconnect: nothing holds it now, so its computer's next connect brings it back, with its history. The paste for that computer's agent. */
  bringBack: (/** @type {string} */ agent, /** @type {string} */ owner = "") => (owner
    ? `To bring ${agent} back with its history, ${owner} pastes this to their rig's agent:`
    : `To bring ${agent} back with its history, paste this to your rig's agent:`),
  /** After Reconnect, for a row with no network address to name the command by: what happens, with no paste. */
  comesBack: (/** @type {string} */ agent) => `${agent} comes back with its history the next time its computer connects to the network.`,
  bringBackPaste: (/** @type {string} */ agent, /** @type {string} */ seat) => `Reconnect ${agent} to my OpenRig network and keep its history. Run on this computer: rig network connect ${seat}`,
  // A network agent's own actions (the host lists each in row.actions only where it works): the head's chat link, and About's Name, What it's
  // for, Its chat, and its actions row (Disconnect for a computer's seat, Remove for a chat or a direct agent, "This is…" for a chat), each
  // confirming in place where it can't be undone. The words /account and the help already use.
  openChat: "Open its chat ↗",
  nameRow: "Name", purposeRow: "What it's for", chatRow: "Its chat",
  rename: "Rename", edit: "Edit", save: "Save", cancel: "Cancel", saving: "Saving…",
  namedOnComputer: (/** @type {string} */ computer) => (computer ? `Rename it on ${computer}.` : "Rename it on its computer."),
  purposeNone: "Not said yet",
  purposeHint: "One line on what it does for the team",
  addChat: "Add its chat's link", changeChat: "Change", chatHint: "The chat's address, as your browser shows it",
  disconnect: "Disconnect", remove: (/** @type {string} */ network) => (network ? `Remove from ${network}` : "Remove"), keep: "Keep it",
  disconnectTitle: (/** @type {string} */ agent) => `Disconnect ${agent}?`,
  disconnectBody: (/** @type {string} */ computer, /** @type {string} */ network) => `It stays on ${computer || "its computer"}, off ${network || "the network"} until you connect it again.`,
  removeTitle: (/** @type {string} */ agent, /** @type {string} */ network) => `Remove ${agent} from ${network || "the network"}?`,
  removeBody: "Its open requests close as not answered. Its finished work keeps its name. To come back, it joins again as a new agent.",
  takeOverLine: "Is this the same chat as an older one?", takeOver: "This is…",
  takeOverTitle: "Which agent was it?",
  takeOverBody: (/** @type {string} */ old, /** @type {string} */ agent) => `This chat takes over ${old}: its name, its requests and its history. The name ${agent} goes.`,
  takeOverGo: (/** @type {string} */ old) => `Take over ${old}`,
  /** After a press: what happened, in the page's words (the roster then says the rest). */
  done: Object.freeze({
    disconnected: (/** @type {string} */ agent) => `${agent} is disconnected.`,
    disconnecting: (/** @type {string} */ agent) => `${agent} is disconnecting. It stops everywhere within a minute.`,
    removed: (/** @type {string} */ agent) => `${agent} is removed.`,
    removing: (/** @type {string} */ agent) => `${agent} is removed. It leaves everywhere within a minute.`,
    takenOver: (/** @type {string} */ old) => `This chat is now ${old}.`,
    saved: "Saved.", savedPending: "Saved. The network catches up in a moment.",
  }),
  actionFailed: (/** @type {string} */ why) => why || "That didn't go through. Try again in a moment.",
  /** After a press, when the network couldn't be read again to show the change. */
  couldNotCheck: "Studio couldn't read the network just now to show it here. Look again in a moment.",
  /** A chat's link has to be its own address: an https chat, or a Codex thread's codex://threads/<id> (network-actions.mjs chatUrlOf). */
  chatNotHttps: "That isn't a chat's own address. Copy it from the chat as your browser shows it.",
  /** A read that failed after a good one: the last view, as of then. */
  // The composer when the network can't be reached: "Not sent" with its reason.
  notSentUnreachable: (/** @type {string} */ network) => `Not sent. ${network || "The network"} can't be reached right now. Your message is still here, so try again.`,
  // The hub out of reach (fixed wording): at the top of each surface that shows network facts
  // (network agents, Sent, a network agent's page, People's network part), never in the header. Any other why keeps its own words.
  outage: (/** @type {string} */ at) => (at ? `Can't reach the network right now. Showing it as of ${at}.` : "Can't reach the network right now."),
  asOf: (/** @type {string} */ why, /** @type {string} */ at) => (why === NET_UNREACHABLE ? NWORDS.outage(at) : at ? `${why} Showing the list as of ${at}.` : why),
});
