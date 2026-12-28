// OpenRig UI kit: one agent view (1.21.0). Studio's agent page is the standard, and the network shows the same page at reduced capability:
// the same header (breadcrumb, mark, name, state chip, one line under it), the same tabs in the same order, and the same About table, so
// an agent reads the same wherever a person opens it. What differs between entrances is only which tabs and actions exist there.
// Pure data and words: each side renders it its own way (Studio with lit-html, the network with React), from what it read, as topology.mjs.
// A fact a side doesn't have reads "Not known", or "Not shared" where the network doesn't give it; nothing is guessed.

/** The words (one set for both entrances). */
export const AWORDS = Object.freeze({
  tabs: Object.freeze({ conv: "Conversation", terminal: "Terminal", work: "Work", knows: "What it knows", about: "About" }),
  notKnown: "Not known",
  notShared: "Not shared",
  about: Object.freeze({
    app: "App", kind: "Kind", whose: "Whose", network: "Network", connected: "Connected since", lastCheckIn: "Last check-in",
    picksUp: "Picks up work", model: "Model", hereYouCan: "Here you can",
  }),
  /** Under the About table. */
  aboutNote: (/** @type {string} */ name) => `What OpenRig knows about ${name}. Anything it doesn't know reads "Not known"; anything the network doesn't share reads "Not shared". Its items are in Work.`,
  /** What a network agent can do from here: it runs in someone's app, so there's no terminal. */
  hereYouCanNetwork: "Message it and follow what you've sent it in Work. It has no terminal here.",
  /** The header line when nothing about it is known. */
  networkAgent: "Network agent",
  /** A network never named (its placeholder, "Your network"). */
  onYourNetwork: "on your network",
});

/** The tabs each entrance shows, in Studio's order. A network agent runs in someone else's app: Conversation, Work and About. */
export const TABS = Object.freeze({
  local: Object.freeze(["conv", "terminal", "work", "knows", "about"]),
  network: Object.freeze(["conv", "work", "about"]),
});

/**
 * The line under the name: "<App> · <whose> · on the <network> network", leaving out what isn't known.
 * @param {{ app?: string, whose?: string, network?: string }} [o]
 */
export function headerLine({ app = "", whose = "", network = "" } = {}) {
  // "Your network" is the placeholder of a network never named, not a name: "on your network", never "on the Your network network". A name
  // that already ends in "network" (a default such as "Ada's network" or "OpenRig network") isn't followed by it again: "on Ada's network",
  // "on the OpenRig network"; any other name, "on the <name> network".
  const net = String(network ?? "").trim(), low = net.toLowerCase();
  const where = !net ? "" : low === "your network" ? AWORDS.onYourNetwork : /\bnetwork(?: \d+)?$/.test(low) ? (/['’]s network(?: \d+)?$/.test(low) ? `on ${net}` : `on the ${net}`) : `on the ${net} network`;
  return [app, whose, where].filter(Boolean).join(" · ") || AWORDS.networkAgent;
}

/** One word for what kind of agent an app is, the same on both entrances (they had said "Coding agent" and "Terminal agent" for one app). An
 *  app with no entry reads "Not shared" (About's missing word): Hermes has none, by design. An OpenRig seat whose harness the network doesn't
 *  know is "Agent" (1.22.0: "OpenRig agent" went; a lead is a role, labelled "lead" on its row, not a kind). */
export const KINDS = Object.freeze({ chatgpt: "Chat agent", claude: "Chat agent", gemini: "Chat agent", mistral: "Chat agent", grok: "Chat agent", "claude-code": "Coding agent",
  codex: "Coding agent", pi: "Coding agent", openrig: "Agent" });
/** @param {string | null | undefined} app @returns {string} the kind's word, or "" when the kit has none for it */
export const kindOf = (app) => (app && Object.hasOwn(KINDS, app) ? KINDS[/** @type {keyof typeof KINDS} */ (app)] : "");

/** Which missing-word each About row takes: what the network doesn't give reads "Not shared"; what isn't known reads "Not known". */
const MISSING = Object.freeze({ app: "notShared", kind: "notShared", whose: "notKnown", network: "notKnown", connected: "notShared",
  lastCheckIn: "notKnown", picksUp: "notKnown", model: "notShared", hereYouCan: "notKnown" });
/** About's rows, in this order on both entrances. */
export const ABOUT_KEYS = Object.freeze(["app", "kind", "whose", "network", "connected", "lastCheckIn", "picksUp", "model", "hereYouCan"]);

/**
 * A network agent's About rows, from what the page read, already in words. A value left out (or "") reads its missing word.
 * `sub` is a small line under a value (Studio's "as the network records it"). Each side renders the rows as its own table.
 * @param {Partial<Record<(typeof ABOUT_KEYS)[number], string | null | undefined>>} facts
 * @param {Partial<Record<(typeof ABOUT_KEYS)[number], string>>} [subs]
 * @returns {{ key: string, label: string, value: string, sub: string, missing: boolean }[]}
 */
export function aboutRows(facts = {}, subs = {}) {
  return ABOUT_KEYS.map((key) => {
    const v = typeof facts[key] === "string" ? String(facts[key]).trim() : "";
    return { key, label: AWORDS.about[key], value: v || AWORDS[MISSING[key]], sub: v ? String(subs[key] ?? "") : "", missing: !v };
  });
}
