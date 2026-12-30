// OpenRig UI kit: the one topology tree (1.20.0; reached machines through their primary, 1.20.1; no pod level, 1.25.0). The network's pages and every Studio build their Agents tree from this one model, so a
// person meets the same machines, rigs and seats, with the same names, order and counts, wherever they look. What differs between
// entrances is what can be done from there, and each node says that in place: an action this entrance can't do becomes a link to the
// machine's own Studio, or a plain line when no address for it is known. Pure and dependency-free: the page hands it what it read.
//
// Order, never "where you are first": your machines by name (each machine a primary reaches nested under it), then your own agents by where
// they run (Chat agents, Coding agents, Personal agents, Other computers, Other agents, each only when it has one), then other people by name, then Shared. Inside a machine,
// rigs, then each rig's seats, all by name. No pod level (location, rig, agent): a seat's name is pod-member (its session name), so seats of one pod sit together by name. (No daemon record keeps a spec's
// declared member order: seats are created in launch order. A name order is one both entrances can match.)

/** The words (one set for both entrances). */
export const TWORDS = Object.freeze({
  chatApps: "Chat agents", codingApps: "Coding agents", personal: "Personal agents", internet: "Other agents", elsewhere: "Other computers", shared: "Shared", service: "Service", here: "you're here",
  lead: "lead",
  /** A chat assistant's card line: "Claude · in your browser", "ChatGPT · in Maya's browser". */
  inBrowser: (/** @type {string} */ app, /** @type {string | null} */ person) => `${app} · in ${person ? `${person}'s` : "your"} browser`,
  /** An action this entrance can't do, on a machine whose Studio address is known: a link. */
  inStudio: (/** @type {string} */ action, /** @type {string} */ machine) => `${action} · in ${machine}'s Studio ↗`,
  inStudioHint: (/** @type {string} */ machine) => `Opens ${machine}'s Studio on this agent. It asks you to sign in only if that Studio has its own sign-in.`,
  /** The same, with no address known: no link, and never a guessed address. */
  openThere: (/** @type {string} */ action, /** @type {string} */ machine) => `${action} is in ${machine}'s own Studio. Open it there.`,
  notShared: "Its rigs aren't shared with openrig.ai.",
  checked: (/** @type {string} */ t) => `Checked ${t}`, asOf: (/** @type {string} */ t) => `as of ${t}`,
  couldntRead: (/** @type {string} */ name, /** @type {string} */ t) => `Couldn't read ${name} at the last check. Showing what it had at ${t}.`,
  notReadYet: "Not read yet",
  /** The group at the end of the tree that folds what isn't working with the team: machines with no agents, and agents disconnected
   *  for more than a week. Still listed, so nothing goes missing. */
  notConnected: "Not connected",
});

/** The harness a seat runs, as a person reads it. */
export const HARNESS = Object.freeze({ "claude-code": "Claude Code", codex: "Codex", pi: "Pi", terminal: "Terminal" });
/** The chat apps by their recorded app id. */
export const APPS = Object.freeze({ claude: "Claude", chatgpt: "ChatGPT", gemini: "Gemini", mistral: "Mistral", grok: "Grok" });
/** Where the viewer's own network agents run, by their recorded app id only (never a name): a chat app, a coding app connected straight from
 *  the app with no rig, or on the internet (anything else, an app the network doesn't name included). */
export const CODING = new Set(["claude-code", "codex", "gemini-cli", "pi", "cursor", "vscode", "windsurf", "zed", "copilot", "opencode", "t3"]);
/** Personal agents: an assistant a person runs for themself (Hermes, OpenClaw), by their recorded app id. */
export const PERSONAL = new Set(["hermes", "openclaw"]);
/** An agent OpenRig runs (app "openrig": a rig's seat or a Hosted machine's), shown where its machine isn't (a collaborator never gets a
 *  person's own computer): it runs on a computer on the network, never "on the internet". */
export const placeOf = (/** @type {string | null | undefined} */ app) => (app && app in APPS ? "chat" : app && CODING.has(app) ? "coding" : app && PERSONAL.has(app) ? "personal"
  : app === "openrig" ? "elsewhere" : "internet");
/** The five groups an agent of the network can sit in. */
export const GROUPS = Object.freeze(["chat", "coding", "personal", "elsewhere", "internet"]);
/** An agent's group: the one its network names for it (a session in a vendor's coding project comes through its chat app's door, yet it's a
 *  coding agent), else its app's by placeOf. @param {{ app?: string | null, group?: string | null } | null | undefined} a */
export const groupOf = (a) => (typeof a?.group === "string" && GROUPS.includes(a.group) ? a.group : placeOf(a?.app));
/** What a person can do with a seat. Open works anywhere the seat is shown. Work and Ask need the machine's own Studio or the network
 *  (a seat that is on it); Talk, Terminal and Files need the machine's own Studio. */
export const ACTIONS = Object.freeze(["Open", "Work", "Ask", "Talk", "Terminal", "Files"]);
const ON_MACHINE = new Set(["Talk", "Terminal", "Files"]), VIA_NETWORK = new Set(["Work", "Ask"]);

/** @typedef {{ url: string, kind: "tailnet" | "lan" | "localhost" }} Address */
/** @typedef {{ node: string, seat?: string | null, logicalId: string, pod?: string | null, kind?: string, runtime?: string | null,
 *   participant?: { network: string, name: string } | null, lead?: boolean, state?: any }} Seat */
/** @typedef {{ id: string, name: string, seats: Seat[] }} Rig */
/** @typedef {{ id: string, name: string, through?: string | null, read?: string, complete?: boolean, live?: boolean, asOf?: string | null,
 *   shared?: boolean, addresses?: Address[] | null, studioUrl?: string | null, hostId?: string | null, rigs?: Rig[] | null, agents?: Agent[] | null,
 *   line?: string }} Machine
 *  addresses: the machine's own Studio as it reported them (a page picks one with reach.mjs); studioUrl: a Studio with one known public
 *  address (a machine OpenRig hosts). Either makes a machine-bound action a link. hostId: the machine's Core host id, for reaching its
 *  seats through the Studio of a machine that reaches it. */
/** @typedef {{ id: string, name: string, app?: string | null, machine?: string | null, joinName?: string | null, goneSince?: string | null, state?: any }} Agent
 *  goneSince: when it disconnected (ISO), while it is; a week later it folds into Not connected.
 *  machine + joinName (else name): the network name a seat's participant carries on that machine, when this agent is that seat. */
/** @typedef {{ mode: "here" } | { mode: "link", machine: string, words: string, hint: string, hostId?: string } | { mode: "elsewhere", words: string }} Reach
 *  link.machine: the machine whose Studio the link opens (the seat's own, or the one that reaches it); link.hostId: set when that Studio is
 *  the reaching machine's, the seat's machine's Core host id there (its paired seat page is /agents/m:<hostId>:<session>). */
/** @typedef {{ kind: "machine" | "rig" | "pod" | "seat" | "apps" | "person" | "shared" | "app" | "agent" | "dormant", id: string, name: string,
 *   line?: string, state?: any, goneSince?: string, alias?: string, note?: string, detail?: string, here?: true, service?: true, lead?: true, actions?: Record<string, Reach>,
 *   machine?: Machine, children?: TNode[] }} TNode */

const compareNames = new Intl.Collator(undefined, { sensitivity: "base", numeric: true }).compare;
const byName = (/** @type {{ name: string, id: string }} */ a, /** @type {{ name: string, id: string }} */ b) =>
  compareNames(a.name, b.name) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** A pod member's id: a pod member's logical id is always `<pod>.<member>`; a seat in no pod is its logical id. @param {Seat} s */
export function memberOf(s) {
  const id = String(s?.logicalId ?? ""), pod = s?.pod ? String(s.pod) : "";
  return pod && id.startsWith(`${pod}.`) ? id.slice(pod.length + 1) : id;
}
/** A seat's one name: its session name before the @ (the rig is already its parent row), else pod-member (one dash, the naming
 *  convention's), never a dotted id when the pod is known. @param {Seat} s */
export function seatName(s) {
  const session = typeof s?.seat === "string" ? s.seat.split("@")[0] : "";
  const member = memberOf(s), pod = s?.pod ? String(s.pod) : "";
  return session || (pod && member && member !== String(s?.logicalId ?? "") ? `${pod}-${member}` : member) || String(s?.node ?? "");
}
/** Whether a rig's seats say which pod they're in (the daemon's record), as opposed to an older publisher's seats with no pod field. */
export const hasPods = (/** @type {Rig} */ rig) => (rig?.seats ?? []).some((s) => s && Object.prototype.hasOwnProperty.call(s, "pod"));

/** The tab of a Studio's agent page each action opens on (Open: the agent page itself). */
export const STUDIO_TAB = Object.freeze({ Open: "", Work: "work", Ask: "work", Talk: "conv", Terminal: "term", Files: "" });
/** Where in a machine's own Studio a seat's action opens: that Studio's agent page for the seat (its session name, Studio's own id for a
 *  seat on its machine) on the action's tab, so moving between entrances keeps the selected seat. Joined to the address reach.mjs picked.
 *  @param {string} session the seat's session name ("dev-build@kernel") @param {string} action */
export function studioPath(session, action, hostId = "") {
  const tab = STUDIO_TAB[/** @type {keyof typeof STUDIO_TAB} */ (action)] ?? "";
  // On the reaching machine's Studio, a seat of a machine it reaches is its paired seat page: m:<hostId>:<session>.
  const id = hostId ? `m:${hostId}:${String(session ?? "")}` : String(session ?? "");
  return `/agents/${encodeURIComponent(id)}${tab ? `?tab=${tab}` : ""}`;
}

const hasEntrance = (/** @type {Machine | null | undefined} */ m) => !!m && ((Array.isArray(m.addresses) && m.addresses.length > 0) || !!m.studioUrl);
/** What each action does from this entrance, for a seat on `m`. onNetwork: the seat is on this network (its participant), so the network
 *  reaches it for Work and Ask. via: the machines that reach `m`, nearest first. A machine with no Studio of its own that one of them reaches
 *  is opened through the nearest one that has an entrance (its seats live in that Studio as paired seats), never named as having "its own
 *  Studio". @param {Machine} m @param {Set<string>} operable @param {boolean} [onNetwork] @param {Machine[]} [via] */
export function actionsFor(m, operable, onNetwork = false, via = []) {
  const through = hasEntrance(m) ? null : via.find((x) => hasEntrance(x) || operable.has(x.id)) ?? via[0] ?? null;
  /** @type {Record<string, Reach>} */
  const out = {};
  for (const a of ACTIONS) {
    if (a === "Open" || operable.has(m.id) || (VIA_NETWORK.has(a) && onNetwork)) out[a] = { mode: "here" };
    else if (hasEntrance(m)) out[a] = { mode: "link", machine: m.id, words: TWORDS.inStudio(a, m.name), hint: TWORDS.inStudioHint(m.name) };
    else if (through && operable.has(through.id)) out[a] = { mode: "here" };
    else if (through && hasEntrance(through) && m.hostId) out[a] = { mode: "link", machine: through.id, hostId: m.hostId, words: TWORDS.inStudio(a, through.name), hint: TWORDS.inStudioHint(through.name) };
    else out[a] = { mode: "elsewhere", words: TWORDS.openThere(a, through ? through.name : m.name) };
  }
  return out;
}

/**
 * The whole tree.
 * @param {{ machines?: Machine[], apps?: Agent[],
 *   people?: { id: string, name: string, agents?: Agent[] }[], shared?: Agent[], here?: string | null, operable?: string[],
 *   time?: (iso: string) => string, now?: number }} o
 *   now: this page's clock (ms), for the Not connected fold; 0 (the default) folds no agent, only machines with nothing on them.
 *   here: the machine this Studio runs on (marked, never moved); null on the network. operable: machines whose seats this entrance can
 *   type into, see files of and talk to (defaults to `here`). time: how this page writes a time ("22:41"); the ISO text by default.
 * @returns {{ nodes: TNode[], count: { agents: number, services: number } }}
 */
export function buildTopology({ machines = [], apps = [], people = [], shared = [], here = null, operable, time = (iso) => iso, now = 0 }) {
  const can = new Set(operable ?? (here ? [here] : []));
  let agents = 0, services = 0;
  const list = (Array.isArray(machines) ? machines : []).filter((m) => m && typeof m.id === "string");
  const ids = new Set(list.map((m) => m.id));
  const byId = new Map(list.map((m) => [m.id, m]));
  /** The machines that reach `m`, nearest first (its `through` chain; a loop stops). @param {Machine} m */
  const viaOf = (m) => { const out = []; const seen = new Set([m.id]); let t = m.through ? byId.get(m.through) : undefined;
    while (t && !seen.has(t.id)) { out.push(t); seen.add(t.id); t = t.through ? byId.get(t.through) : undefined; } return out; };
  // The network agents that ARE seats (a seat's participant on its machine): one row, the seat's, never a second.
  const joined = new Set();
  /** @param {Machine} m @returns {TNode} */
  const machineNode = (m) => {
    /** @type {TNode} */
    const node = { kind: "machine", id: m.id, name: String(m.name || m.id), machine: m, children: [] };
    if (m.id === here) node.here = true;
    if (m.line) node.line = m.line;
    const stale = m.read !== undefined && (m.read !== "ok" || m.complete === false);
    // The row's short note (a tree row says only "as of <time>" while stale); `detail` is the whole sentence, for its page and hover.
    if (m.shared === false) node.note = node.detail = TWORDS.notShared;
    // "Not read yet" only while nothing on it reports (m.live: an agent of it is active, as the page judges): an active seat beside "Not read
    // yet" read as a contradiction.
    else if (!m.asOf && stale && !m.live) node.note = node.detail = TWORDS.notReadYet;
    else if (stale && m.asOf) { node.note = TWORDS.asOf(time(m.asOf)); node.detail = TWORDS.couldntRead(node.name, time(m.asOf)); }
    for (const rig of [...(m.rigs ?? [])].map((r) => ({ ...r, name: String(r.name || r.id) })).sort(byName)) {
      /** @type {TNode} */
      const rn = { kind: "rig", id: `${m.id}/${rig.id}`, name: rig.name, children: [] };
      /** @param {Seat} s @returns {TNode} */
      const seatNode = (s) => {
        const service = s.kind === "service";
        if (service) services++; else agents++;
        if (s.participant?.name) joined.add(`${m.id}\n${s.participant.name}`);
        const name = seatName(s);
        /** @type {TNode} */
        const sn = { kind: "seat", id: `${m.id}/${s.node}`, name, state: s.state,
          line: service ? TWORDS.service : [HARNESS[/** @type {keyof HARNESS} */ (String(s.runtime))] ?? String(s.runtime || ""), rig.name, node.name].filter(Boolean).join(" · "),
          actions: actionsFor(m, can, !!s.participant?.name, viaOf(m)) };
        if (service) sn.service = true;
        // Lead-first ordering can't match across entrances; the lead is labelled wherever the data knows it.
        if (s.lead === true) sn.lead = true;
        if (s.participant?.name && s.participant.name !== name) sn.alias = s.participant.name;
        return sn;
      };
      // Each rig's seats by name, straight under it (no pod level, 1.25.0).
      const seats = (rig.seats ?? []).filter((s) => s && typeof s.node === "string");
      rn.children?.push(...seats.map(seatNode).sort(byName));
      node.children?.push(rn);
    }
    // Network agents known to run on this machine with no seat to join (its rigs aren't read here): after its rigs, by name.
    node.children?.push(...(m.agents ?? []).map((a) => agentNode(a, null)).filter((x) => !!x).sort(byName));
    return node;
  };
  /** @param {Agent} a @param {string | null} person @returns {TNode | null} */
  const agentNode = (a, person, kind = /** @type {"app" | "agent"} */ ("agent")) => {
    if (!a || typeof a.id !== "string") return null;
    if (a.machine && joined.has(`${a.machine}\n${a.joinName ?? a.name}`)) return null;
    agents++;
    const app = a.app ? APPS[/** @type {keyof APPS} */ (a.app)] : undefined;
    return { kind, id: `net:${a.id}`, name: String(a.name || a.id), state: a.state,
      ...(app ? { line: TWORDS.inBrowser(app, person) } : {}), ...(typeof a.goneSince === "string" && a.goneSince ? { goneSince: a.goneSince } : {}) };
  };
  const nodes = /** @type {TNode[]} */ ([]);
  const built = new Map(list.map((m) => [m.id, machineNode(m)]));
  // Reached machines nest under the machine that reaches them, by id; one whose primary isn't listed stands on its own.
  for (const m of [...list].sort((a, b) => byName({ name: String(a.name || a.id), id: a.id }, { name: String(b.name || b.id), id: b.id }))) {
    const n = /** @type {TNode} */ (built.get(m.id));
    const parent = m.through && m.through !== m.id && ids.has(m.through) ? built.get(m.through) : null;
    (parent ? /** @type {TNode[]} */ (parent.children) : nodes).push(n);
  }
  // The viewer's own network agents, by where they run; another person's are among that person's agents.
  for (const [place, name] of /** @type {const} */ ([["chat", TWORDS.chatApps], ["coding", TWORDS.codingApps], ["personal", TWORDS.personal], ["elsewhere", TWORDS.elsewhere], ["internet", TWORDS.internet]])) {
    const own = (Array.isArray(apps) ? apps : []).filter((a) => groupOf(a) === place).map((a) => agentNode(a, null, "app")).filter((x) => !!x);
    if (own.length) nodes.push({ kind: "apps", id: `apps:${place}`, name, children: /** @type {TNode[]} */ (own).sort(byName) });
  }
  for (const p of [...(Array.isArray(people) ? people : [])].filter((p) => p && typeof p.id === "string").map((p) => ({ ...p, name: String(p.name || p.id) })).sort(byName)) {
    const kids = (p.agents ?? []).map((a) => agentNode(a, p.name)).filter((x) => !!x);
    nodes.push({ kind: "person", id: `person:${p.id}`, name: p.name, children: /** @type {TNode[]} */ (kids).sort(byName) });
  }
  const sh = (Array.isArray(shared) ? shared : []).map((a) => agentNode(a, null)).filter((x) => !!x);
  if (sh.length) nodes.push({ kind: "shared", id: "shared", name: TWORDS.shared, children: /** @type {TNode[]} */ (sh).sort(byName) });
  return { nodes: foldNotConnected(nodes, now), count: { agents, services } };
}

/** A week: an agent disconnected longer than this folds into Not connected. */
export const NOT_CONNECTED_AFTER_MS = 7 * 24 * 3600 * 1000;
/**
 * One "Not connected" group, so leftovers (empty machines, agents gone for weeks) don't sit beside the working team:
 * at the end of the tree, still listed, holding the machines with nothing on them (read, with no rigs or agents; never one not read yet or
 * not shared, or whose rigs aren't given, which is unknown, not empty; never this Studio's own) and the agents disconnected for more than a week. An app group or a
 * machine left empty by the fold stays where it was only if it still holds something.
 * @param {TNode[]} nodes @param {number} now @returns {TNode[]}
 */
function foldNotConnected(nodes, now) {
  /** @type {TNode[]} */ const folded = [];
  const gone = (/** @type {TNode} */ n) => (n.kind === "agent" || n.kind === "app") && !!n.goneSince && now > 0 && now - Date.parse(n.goneSince) > NOT_CONNECTED_AFTER_MS;
  // Empty only when known to be: read ("ok", complete) with its rigs listed and nothing in them. Rigs not given (null), not read yet or not
  // shared is unknown, never empty.
  const empty = (/** @type {TNode} */ n) => n.kind === "machine" && !n.here && !n.note && !(n.children ?? []).length
    && n.machine?.read === "ok" && n.machine?.complete !== false && Array.isArray(n.machine?.rigs);
  /** @param {TNode[]} list @returns {TNode[]} */
  const prune = (list) => list.flatMap((n) => {
    if (gone(n)) { folded.push(n); return []; }
    const kids = n.children ? prune(n.children) : undefined;
    const next = kids ? { ...n, children: kids } : n;
    if (kids && !kids.length && n.kind === "apps") return [];
    if (empty(next)) { folded.push(next); return []; }
    return [next];
  });
  const kept = prune(nodes);
  return folded.length ? [...kept, { kind: "dormant", id: "dormant", name: TWORDS.notConnected, children: folded.sort(byName) }] : kept;
}

/** Every node, depth first, with its path of ancestors' ids (search, flat lists, keeping the selection across entrances).
 * @param {TNode[]} nodes @returns {Generator<{ node: TNode, path: string[] }>} */
export function* walkTopology(nodes, path = /** @type {string[]} */ ([])) {
  for (const n of nodes) { yield { node: n, path }; if (n.children) yield* walkTopology(n.children, [...path, n.id]); }
}
