// @ts-check
// A paired machine's agent's Terminal (through Core's relay). Home's Core relays that machine's terminal socket, so
// the agent's page draws the same Terminal as a local agent's (index.mjs terminal()), at that machine's address. The tab shows only where it
// can work (the contract): the machine's entry in home's registry says terminal: true AND this Studio has its terminal socket on.
// The server's check is server/places/machines.mjs terminalSeat; the socket is server/host.mjs terminalUpgrade.

/** Core's relay closes (its close codes), plus the target's own 1011. */
export const RELAY_CLOSE = Object.freeze({ unavailable: 4503, refused: 4403, credential: 4401, sshOnly: 4409, unknownHost: 4404, invalidEntry: 4400, notRunning: 1011,
  stopped: 1001, notFound: 1008 });
// The target's own closes, told apart by Core's reasons (read from Core's source): 1011 'terminal attach
// failed' and 1001 'tmux session terminated' (the seat stopped under an open view) and a fresh attach's 1008 'session not found' mean the
// agent isn't running. 1011 'terminal broker unavailable' does NOT: the broker went away (a viewer left while another attached, Core's race)
// and a fresh connect works.
const REASON = Object.freeze({ attachFailed: /^terminal attach failed/i, broker: /^terminal broker unavailable/i, tmuxEnded: /^tmux session terminated/i, notFound: /^session not found/i });

// Studio's words for a paired terminal. Only 'unavailable' offers a retry (the contract: retry fits 4503 only).
export const MTWORDS = Object.freeze({
  unavailable: (/** @type {string} */ machine) => `${machine} isn't answering.`,
  refused: (/** @type {string} */ machine) => `${machine} didn't let this Studio in.`,
  credential: (/** @type {string} */ machine) => `This Studio has lost its key for ${machine}. Pair ${machine} again to open its terminal here.`,
  sshOnly: (/** @type {string} */ machine) => `${machine} is only reachable over ssh, so Studio can't open its terminal.`,
  unknownHost: (/** @type {string} */ machine) => `${machine} isn't connected to this Studio any more.`,
  // 4400 invalid-entry. A re-pairing remedy always ends "Pair <machine> again to
  // open its terminal here."; no codes or registry words.
  invalidEntry: (/** @type {string} */ machine) => `This Studio's saved details for ${machine} don't work. Pair ${machine} again to open its terminal here.`,
  notRunning: (/** @type {string} */ agent) => `${agent} isn't running.`,
  // What Studio knows (the terminal closed) and the one action that helps. Standing rule: terminal close lines say only
  // what Studio knows and give the one helpful action (Reconnect, pair again, or none).
  closed: (/** @type {string} */ agent) => `${agent}'s terminal closed. Reconnect to open it again.`,
  terminal: "Terminal", about: "About",
  // No terminal from this Studio: the reason, on the agent's About, in a "Terminal" row (no tab; a missing tab alone looks broken).
  whyNot: Object.freeze({
    "ssh-only": (/** @type {string} */ machine) => `Not from this Studio: ${machine} only opens its terminal over SSH.`,
    // The same fact as the 4403 close line (two wordings for one refusal read as two problems).
    refused: (/** @type {string} */ machine) => `Not from this Studio: ${machine} didn't let this Studio in.`,
    credential: (/** @type {string} */ machine) => `Not from this Studio yet: pair ${machine} again to open it here.`,
    unavailable: () => "Not available right now.",
    "invalid-entry": (/** @type {string} */ machine) => `Not from this Studio yet: pair ${machine} again to open it here.`,
  }),
  // The page's line under About: once the Terminal opens here, only the conversation is still on that machine.
  reach: (/** @type {string} */ machine) => `Its conversation opens on ${machine} itself for now.`,
});

/** The words for a relay close, whether Reconnect is offered, whether to try once quietly first (quiet: the broker race, which a fresh
 *  connect fixes), and whether Core said the agent's session is gone (stopped: the page then reads it as Stopped); null for any other close
 *  (Studio's own handling stays). */
export function relayClose(/** @type {number} */ code, /** @type {{ machine: string, agent: string, reason?: string }} */ { machine, agent, reason = "" }) {
  const c = RELAY_CLOSE;
  if (code === c.unavailable) return { words: MTWORDS.unavailable(machine), retry: true };
  if (code === c.refused) return { words: MTWORDS.refused(machine), retry: false };
  if (code === c.credential) return { words: MTWORDS.credential(machine), retry: false };
  if (code === c.sshOnly) return { words: MTWORDS.sshOnly(machine), retry: false };
  if (code === c.unknownHost) return { words: MTWORDS.unknownHost(machine), retry: false };
  if (code === c.invalidEntry) return { words: MTWORDS.invalidEntry(machine), retry: false };
  const why = String(reason ?? "");
  if (code === c.notRunning) {
    if (REASON.attachFailed.test(why)) return { words: MTWORDS.notRunning(agent), retry: true, stopped: true };
    if (REASON.broker.test(why)) return { words: MTWORDS.closed(agent), retry: true, quiet: true };
    return { words: MTWORDS.closed(agent), retry: true };   // a 1011 Studio can't read: it knows only that the terminal closed
  }
  // A stopped agent offers Reconnect too: Studio can't see it start again on its machine, and a fresh connect is the
  // one action that helps once it has; Reconnect re-reads the roster first.
  if ((code === c.stopped && REASON.tmuxEnded.test(why)) || (code === c.notFound && REASON.notFound.test(why))) return { words: MTWORDS.notRunning(agent), retry: true, stopped: true };
  return null;
}

/** The tab rule: its machine says terminal: true (an older Core says nothing: no tab) and this Studio's terminal socket is on. */
export const pairedTerminal = (/** @type {any} */ machine, /** @type {any} */ ctx) => machine?.terminal === true && typeof ctx?.has === "function" && ctx.has("terminalWs");

/** The paired agent's terminal info, which names its socket. */
export const pairedTermInfo = (/** @type {string} */ machineId, /** @type {string} */ seat) => `/api/studio/machines/${encodeURIComponent(machineId)}/agents/${encodeURIComponent(seat)}/terminal`;
/** Whether this Studio types into a paired agent now ("on" | "off" | "unknown"), for a Terminal tab open in Type (server/places/machinetalk.mjs). */
export const pairedTypingAt = (/** @type {string} */ machineId, /** @type {string} */ seat) => `/api/places/machinetalk/${encodeURIComponent(machineId)}/${encodeURIComponent(seat)}/talk?only=typing`;

/** The About's "Terminal" row when there's no tab: Core's reason in Studio's words; none when Core gave no reason (an older Core). */
export function terminalWhyNot(/** @type {any} */ machine, /** @type {string} */ name) {
  const f = machine && machine.terminal !== true ? MTWORDS.whyNot[/** @type {keyof typeof MTWORDS.whyNot} */ (machine.terminalReason)] : null;
  return typeof f === "function" ? f(name) : "";
}
