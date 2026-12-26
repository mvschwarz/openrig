// @ts-check
// Agents. The sidebar is the kit's tree (.or-tree): search, All agents, Pinned, then Locations (machines and the
// network locations), then rig and seat (no pod level: the pod is part of the seat's name), 12px a level. The main area is "Cards | Table | Graph" (the kit's segmented switch), cards at
// Smaller / Default / Larger (the kit's agent card), the kit's table (a row opens its agent; no action menus), or Studio's own Graph. A
// location opens its own page (the kit's metric tiles). The data: one roster
// read, the kept machine reads, the shared network read, Needs you's items for "Needs you", and the latest read for what each agent
// says (this machine's agents only, 24 at a time, every 15 s while the page shows).
import { html, render, nothing, repeat, mount, trusted } from "../../shell/tpl.mjs";
import { waiting } from "../../kit/waiting.mjs";   // one way to say a view is waiting on a read
import { icon } from "../../kit/icons.mjs";
import { logoParts } from "../../kit/logos.mjs";
import { installTree } from "../../kit/tree.mjs";
import { installCopy } from "../../kit/copy.mjs";
import { installGraph } from "../../kit/graph.mjs";
import { layoutGraph, installCanvas } from "./graph-canvas.mjs";   // the Graph view: a diagram on a canvas you move and zoom
import { sparkline } from "../../kit/sparkline.mjs";
import { sinceWords, shortAsOf } from "../../shell/times.mjs";
import { HOSTED_RIG } from "./agent-page.mjs";
import { herdrAppHref } from "./agent-page.mjs";
import { EWORDS } from "./everything.mjs";
import { announceSignIn } from "./signin-banner.mjs";
import { dayMonth, KERNEL_RIG, LWORDS, FILTERS, FILTER_WORDS, buildModel, rigsOf, podsOf, inFilter, needsLook, quietOffline, worstOf, stateCounts, rowsIn, parseScope, scopeKey, search, saysOf, agentsLink, hereSubOf, hereLocationOf, asksFrom, topologyOf } from "./locations.mjs";
import { cardAddress } from "./address-view.mjs";   // a network agent's card: its address under the name
import { notesAction } from "./setup-notes.mjs";   // an agent that started without its setup notes: its card's one action
import { walkTopology, TWORDS, studioPath } from "../../kit/topology.mjs";
import { otherMachinesAgents, hereName, addMachineView, hhmm, forgetMachines, READ_TIME } from "./machines.mjs";
import { incomingLinks, forgetSlot } from "./link.mjs";   // a Studio asking to link this machine: its confirm; Forget a linked one
import { SIGNIN_CHANNEL, SIGNIN_KEY } from "./signin-banner.mjs";   // a sign-in anywhere reads the roster again
import { networkList, netRowKeeper, noNetwork, pinsOf, kept, distinctNames, HERDR_LABEL, HERDR_TIP, HERDR_APP_TIP, HERDR_DESKTOP_TIP, HERDR_OPENED, HERDR_OPENED_SOME, HERDR_DOWN, herdrFailed } from "./index.mjs";
import { reachState, shouldCheckQuietly, NOT_REACHABLE, notReachablePanel, ADDRESSES_LINE, BLOCKED, BLOCKED_PANEL, NOT_ALLOWED_PANEL, TRY_AGAIN, OPEN_TO_CHECK, OLDER_CORE } from "../../shell/reach.mjs";

// ---- words ("Location", never Machines, workspace or server) --------------------------------------
/** A zone as a person says it (Intl's long generic name: "Pacific Time"); UTC stays UTC; never the IANA string. */
export function zoneWords(/** @type {string} */ tz) {
  if (tz === "UTC") return "UTC";
  try { const w = new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "longGeneric" }).formatToParts(new Date()).find((p) => p.type === "timeZoneName")?.value;
    if (w && !/^GMT/.test(w)) return w; } catch { /* its name below */ }
  return tz.split("/").pop()?.replace(/_/g, " ") ?? tz;
}
/**
 * The team's daily schedule on this machine's own page: the saved zone, else UTC on a Hosted machine
 * (shown plainly, never guessed); "Change" is the owner's only and opens the machine's card on openrig.ai in this same frame.
 * A computer of the person's own with no saved zone says nothing: its schedule is its own clock. null when there is no line.
 * @param {{ zone: string | null, hosted: boolean, change: string }} o
 */
export function scheduleLine({ zone, hosted, change }) {
  if (!zone && !hosted) return null;
  return { text: `Your team's lead starts its front page at 07:00 ${zoneWords(zone || "UTC")} each morning.`, change: change || "" };
}
export const VWORDS = Object.freeze({
  // While the agents are read (the kit's waiting(): its words appear after a few seconds).
  reading: "Reading your agents…",
  views: "View", sizes: "Card size", show: "Show",
  cards: "Cards", table: "Table", graph: "Graph", smaller: "Smaller", default: "Default", larger: "Larger",
  terminal: "Terminal ↗", talk: "Talk", answer: "Answer", open: "Open",
  agent: "Agent", where: "Location", seat: "Seat", pod: "Pod", state: "State", doing: "What it's doing now",
  lastActivity: "Last activity", rigs: "Rigs", agentsHere: "Agents here", inRigs: (/** @type {number} */ n) => `in ${n} rig${n === 1 ? "" : "s"}`,
  cpu: "CPU", memory: "Memory", storage: "Storage", live: "live", notReported: "Not reported",
  running: "Running", notConnected: "Not connected", lastSeenAt: (/** @type {string} */ t) => `Last seen ${t}`,
  checking: "Checking whether this device can reach it…", openThere: (/** @type {string} */ rig) => `Open ${rig}'s Studio ↗`,
  pinnedNone: "Nothing pinned yet. Pin an agent from its page.", none: "No agents here yet.", noneMatch: "No agent matches.",
  // All agents with no agent anywhere: nothing is filtered, so it says what's true, by the location when there's one.
  noneYet: (/** @type {string} */ where) => (where ? `No agents on ${where} yet.` : "No agents yet."),
  legendLines: "a rig and its pods", selected: "Selected", zoom: "Zoom", zoomIn: "Zoom in", zoomOut: "Zoom out", fit: "Fit",
  nRigs: (/** @type {number} */ n) => `${n} rig${n === 1 ? "" : "s"}`, legendStates: "working · needs you · stuck · idle · not reported · offline", lead: "Lead", graphLabel: "Your agents as a diagram: each rig, its lead and its pods", graphHint: "Drag to move · ⌘ scroll to zoom",
  // Add a location: three ways, in this order. A way that opens openrig.ai ends in " ↗" where it's drawn.
  addTitle: "Add a location", addLede: "Where should your next agents run?",
  addComputer: "Connect a computer you run", addComputerWhat: "Your Mac or a server with OpenRig. Its agents join this list.",
  addChat: "Connect a chat app", addChatWhat: "Claude, ChatGPT, Gemini or Grok. Connect it once on openrig.ai.",
  addHosted: "Add a Hosted machine", addHostedWhat: "We run it for you, from $20 a month.",
  // This machine's OpenRig doesn't answer, so who may add can't be read: everyone reads the same line, with no claim about who may add.
  // Drawn "<notAnswering>, or <addFromSite as a link>", or "<notAnswering>." with no openrig.ai link to give.
  notAnswering: (/** @type {string} */ machine) => `${machine} isn't answering right now. Try again in a moment`, addFromSite: "add from openrig.ai ↗",
  // openrig.ai's pages need this Studio's network: without one, said instead of a broken link.
  addNoNetwork: "Connect this Studio to a network on openrig.ai first.",
  // Each card's action (the choices read as a placeholder list, and two of them did nothing).
  addHere: "Set it up here", addThere: "Continue on openrig.ai", addNeedsNetwork: "Needs a network", addChecking: "Checking this machine…",
  people: "People",
});
const APP_NAME = Object.freeze({ "claude-code": "Claude Code", codex: "Codex", claude: "Claude", chatgpt: "ChatGPT", pi: "Pi", gemini: "Gemini", hermes: "Hermes",
  grok: "Grok", openclaw: "OpenClaw", openrig: "OpenRig" });
const appName = (/** @type {string} */ a) => APP_NAME[/** @type {keyof typeof APP_NAME} */ (a)] ?? "";
const DOT_WORDS = Object.freeze({ working: "Working", waiting: "Needs you", idle: "Idle", unknown: "Not reported", stuck: "Stuck", offline: "Offline" });
export const VIEWS = /** @type {const} */ (["cards", "table", "graph"]);
export const SIZES = /** @type {const} */ (["smaller", "default", "larger"]);
const CAP = { smaller: 12, default: 8, larger: 6 };
/** A location with at most this many agents opens its pods in the tree by default (its seats fit on one screen). */
export const SMALL_TREE = 8;

// ---- links -------------------------------------------------------------------------------------------------------------------------------
export { agentsLink };   // locations.mjs: one address for the tree, the views and an agent's breadcrumb
const agentHref = (/** @type {any} */ ctx, /** @type {string} */ id, tab = "") => ctx.href({ agent: id, ...(tab ? { tab } : {}) });

// ---- the kit's marks and icons (trusted: the kit's own constant strings) -----------------------------------------------------------------
const markHtml = (/** @type {string} */ app, size = 14) => { const p = logoParts(app, { brand: true }); return p.html ? p.html : icon("agents", { size }); };
const cardMark = (/** @type {string} */ app) => trusted(`<span class="or-agent-card-mark" aria-hidden="true">${markHtml(app)}</span>`);
const treeMark = (/** @type {string} */ app) => trusted(`<span class="or-tree-icon" aria-hidden="true"><span class="v2-mark">${markHtml(app, 13)}</span></span>`);
const treeIcon = (/** @type {string} */ name) => trusted(`<span class="or-tree-icon" aria-hidden="true">${icon(name, { size: 14 })}</span>`);
// The kit's location icons (1.9.0): OpenRig hosts, a person's computer, Chat agents, Other agents; this machine by what it is.
const LOC_ICON = Object.freeze({ machine: "computer", hosted: "hosts", rig: "computer", chat: "chat", coding: "terminal", personal: "agents", elsewhere: "computer", internet: "internet" });
const locIconName = (/** @type {import("./locations.mjs").Loc} */ l) => (l.kind === "here" ? (l.sub === LWORDS.hosted ? "hosts" : "computer") : LOC_ICON[l.kind] ?? "computer");
const locIcon = (/** @type {import("./locations.mjs").Loc} */ l) => treeIcon(locIconName(l));
const graphIcon = (/** @type {string} */ name) => trusted(icon(name, { size: 14 }));
/** A machine its primary reaches, indented under the primary in Locations. The row is its name alone (the indent says "through
 *  <primary>"), greyed with a short "as of 4:59 AM" / "as of 3 Dec" when stale; the whole "<name> · through <primary> · as of …" is the hover
 *  title (that also ends the cut-off name). View only: never a link or a place to open (the kit's tree row has no non-link form yet, so it's a span; studio.css .v2-far).
 *  @param {number} level @param {import("./locations.mjs").Far} x */
export const farRow = (level, x, spacer = true) => {
  const iso = x.stale && x.asOf !== null ? new Date(x.asOf).toISOString() : "", t = iso ? sinceWords(iso) : "", short = iso ? shortAsOf(iso) : "", sub = LWORDS.through(x.via);
  return html`<div class=${`or-tree-row v2-far${x.stale ? " stale" : ""}`} data-level=${String(level)} data-key=${`x:${x.id}`}>${spacer ? html`<span class="or-tree-spacer"></span>` : nothing}<span class="or-tree-item" title=${[x.name, sub, t ? LWORDS.asOf(t) : ""].filter(Boolean).join(" · ")}>${
    treeIcon("computer")}<span class="or-tree-label">${x.name}</span>${short ? html`<span class="or-tree-meta">${LWORDS.asOf(short)}</span>` : nothing}</span></div>`;
};
const dotOf = (/** @type {string} */ cls) => (cls ? html`<span class="or-dot ${cls}" title=${DOT_WORDS[/** @type {keyof typeof DOT_WORDS} */ (cls)] ?? ""}></span>` : nothing);

// ---- reach: a person's own computer, at its own address -------------------------------------------------
/** @type {Map<string, import("../../shell/reach.mjs").Reach | { state: "checking" }>} */
const reached = new Map();
/** The row's right-hand words for its state (plain "your computer" before a check; "the owner's computer" for one on a network the viewer
 *  is a member of). */
export function reachWords(/** @type {any} */ r, theirs = false) {
  const whose = theirs ? LWORDS.ownersComputer : LWORDS.yourComputer;
  return !r ? whose : r.state === "unreachable" ? NOT_REACHABLE : r.state === "blocked" ? BLOCKED : r.state === "open-to-check" || r.state === "not-allowed" ? OPEN_TO_CHECK
    : whose;
}
/** A view-only row's one way in (an agent the network lists on a machine this Studio isn't connected to): its agent page in its machine's own
 *  Studio, "" while that Studio's address isn't known (a rig's reach check not yet proved). Never this Studio's own agent page.
 *  @param {import("./locations.mjs").Row} r */
export function viewOnlyHref(r) {
  const s = r?.studio; if (!r?.viewOnly || !s || !r.seat) return "";
  const proved = s.reachId ? reached.get(s.reachId) : null;
  const base = s.page || (proved && "url" in proved && proved.state === "reachable" ? proved.url : "");
  if (!base) return "";
  // Under the Studio's own path: a Studio served at https://host/studio/ keeps /studio/ (studioPath is absolute, "/agents/…").
  try {
    const b = new URL(base); if (b.protocol !== "https:" && b.protocol !== "http:") return "";
    const u = new URL(studioPath(r.seat, "Open", s.hostId || "").replace(/^\//, ""), b.origin + b.pathname.replace(/\/*$/, "/"));
    return u.href;
  } catch { return ""; }
}
/** Where a rig Location row opens: a reachable address in the same tab; otherwise its own page, where the check runs on the click. */
export const reachHref = (/** @type {import("./locations.mjs").Loc} */ l, /** @type {any} */ r) => (r?.state === "reachable" ? r.url : agentsLink({ scope: scopeKey.loc(l.key) }));
async function check(/** @type {import("./locations.mjs").Loc} */ l, deps = {}) {
  if (!l.reach) return null;
  reached.set(l.reach.id, { state: "checking" }); bumpAll();
  const r = await reachState(l.reach.addresses, { id: l.reach.id, ...deps }).catch(() => /** @type {const} */ ({ state: "unreachable" }));
  reached.set(l.reach.id, r); bumpAll();
  return r;
}
/** A person chose this computer: enter its proven Studio, or keep the failure panel.
 * Replace the intermediate check address so Back returns to the agent list.
 * @param {import("./locations.mjs").Loc} l
 * @param {{ signal?: AbortSignal, checkImpl?: typeof check, open?: (url: string) => void }} o
 */
export async function openComputer(l, { signal, checkImpl = check, open = (url) => globalThis.location?.replace(url) } = {}) {
  const result = await checkImpl(l);
  if (!signal?.aborted && result?.state === "reachable") open(result.url);
  return result;
}
/** Tests: forget the checks. */
export const _forgetReach = () => reached.clear();
/** Tests: a reach check's answer for a machine. @param {string} id @param {any} r */
export const _setReach = (id, r) => { reached.set(id, r); };

// ---- data: one set of reads per render, shared by the sidebar and the main area ---------------------------------------------------------
const shared = new WeakMap();
/** @type {Set<() => void>} */ const listeners = new Set();
const bumpAll = () => { for (const f of [...listeners]) f(); };
// A row's "isn't signed in" or "stopped working" came from one roster read per shell render, so it stayed after
// the person signed in until a reload. A sign-in announced from any tab (Accounts' announceSignIn), focus, or a return to the page reads
// the roster again (at most every ROSTER_AGAIN_MS) and redraws.
export const ROSTER_AGAIN_MS = 15_000;
// One re-read at a time: the newest render's (a Set kept every render's closure, never removed, so one sign-in sent
// N roster reads after N renders and kept every old render's data). Only the newest render's data is ever drawn.
/** @type {null | ((force: boolean) => void)} */ let rosterAgain = null;
const rereadAll = (/** @type {boolean} */ force) => { rosterAgain?.(force); };
/** Tests: how many re-reads are held (at most one). */
export const _rosterAgainHeld = () => (rosterAgain ? 1 : 0);
// Network outages: the shell's periodic info read says the network's state changed (it went away or came back), so the
// open page reads again without a reload.
if (globalThis.document) document.addEventListener("studio-network", () => rereadAll(true));
if (globalThis.window?.addEventListener) {
  try { if (typeof globalThis.BroadcastChannel === "function") new globalThis.BroadcastChannel(SIGNIN_CHANNEL).onmessage = () => rereadAll(true); } catch { /* the storage event still tells */ }
  globalThis.window.addEventListener("storage", (/** @type {any} */ e) => { if (e?.key === SIGNIN_KEY) rereadAll(true); });
  globalThis.window.addEventListener("focus", () => rereadAll(false));
  globalThis.document?.addEventListener?.("visibilitychange", () => { if (globalThis.document.visibilityState === "visible") rereadAll(false); });
}
/** How long a refresh of the other machines waits on any one read (the server bounds each by Core's own wait, well under this). */
export const OTHERS_READ_MS = 45_000;
/** How long a failed read keeps a machine's last good agents: as long as the server keeps them (server machines.mjs KEEP_MS). */
export const KEEP_GOOD_MS = 10 * 60_000;
/** Whether two entries are the same machine: a paired alias can be pointed at another machine, so where both know their directory id
 *  (machineId), it must match; where either doesn't, the alias is all there is to go by. @param {any} a @param {any} b */
const sameMachine = (a, b) => typeof a?.machineId !== "string" || typeof b?.machineId !== "string" || a.machineId === b.machineId;
/** A machine's fresh read, or the last good one kept: a refresh that failed (a why and no agents) over agents read before keeps those
 *  agents and services, with when they were read (lastSeen, so the page says "Showing what it had at"); a good read, empty or not, stands.
 *  Only the same machine's (sameMachine), and only for KEEP_GOOD_MS after they were read.
 *  @param {any} prev @param {any} o @param {string | undefined} goodAt */
export function keepGood(prev, o, goodAt) {
  if (!o?.why || o.unrouted || (Array.isArray(o.agents) && o.agents.length) || !Array.isArray(prev?.agents) || !prev.agents.length || prev.pending) return o;
  if (!sameMachine(prev.machine, o.machine)) return o;
  const at = typeof prev.lastSeen === "string" ? prev.lastSeen : goodAt;
  if (!at || !(Date.now() - Date.parse(at) <= KEEP_GOOD_MS)) return o;
  return { ...o, agents: prev.agents, ...(Array.isArray(prev.services) ? { services: prev.services } : {}), lastSeen: at };
}
/** When a good machine read was read: the server's read time (machines.mjs READ_TIME; a read served again from a cache keeps it), else now.
 *  @param {any} o */
export const goodTimeOf = (o) => typeof o?.[READ_TIME] === "string" ? o[READ_TIME] : new Date(Date.now()).toISOString();
/** What has answered so far (null: not yet), the latest-read words, and the reads in flight. @param {any} ctx */
function dataOf(ctx) {
  let d = shared.get(ctx.api);
  if (d) return d;
  d = { roster: null, others: null, net: null, needs: null, sent: null, rosterP: null };
  shared.set(ctx.api, d);
  d.rosterP = Promise.resolve(ctx.api("/api/studio/agents")).then((r) => { d.roster = r && typeof r === "object" ? r : { ok: false }; bumpAll(); return d.roster; }, () => { d.roster = { ok: false }; bumpAll(); return d.roster; });
  let againAt = Date.now();   // the first read above is the newest; a focus or tick within ROSTER_AGAIN_MS doesn't repeat it
  rosterAgain = (force) => {
    if (!force && Date.now() - againAt < ROSTER_AGAIN_MS) return;
    againAt = Date.now();
    // A failed read keeps the last good roster (never blanks the page).
    Promise.resolve(ctx.api("/api/studio/agents", { fresh: true })).then((r) => { if (r && typeof r === "object" && r.ok !== false) { d.roster = r; bumpAll(); } }, () => {});
    // A network list that was stale or couldn't be read is read again too (back without a reload, no all-clear). A failed
    // re-read keeps what's shown.
    // force: a sign-in or the shell's studio-network change (a fresh list read "live" while the chooser said
    // unreachable, because only a stale one was read again).
    if (!noNetwork(ctx) && (force || d.net?.ok === false || d.net?.stale === true || (d.net && d.net.why && !d.net.notSetUp)))
      Promise.resolve(networkList(ctx)).then((v) => { if (v && typeof v === "object" && v.ok !== false) { d.net = v; bumpAll(); } }, () => {});
    othersAgain();
  };
  // The other machines too, on the same visible-tab tick (any Studio shows the whole team, read live): an agent started or stopped on another
  // machine shows without a reload. The reads are the kept ones (machines.mjs KEEP_MS), so this asks each machine at most once per KEEP_MS.
  // Each machine is replaced as its read lands; a list that failed keeps the machines shown (never blanks them), and nothing that didn't change
  // redraws.
  // A refresh that fails for one machine keeps its last good agents (keepGood), said as of when they were read: goodAt is when each machine
  // last read well here.
  let othersFlight = /** @type {Promise<void> | null} */ (null);
  /** @type {Map<string, string>} */ const goodAt = new Map();
  const noteGood = (/** @type {any} */ o) => { if (o?.machine?.id && !o.why && !o.pending && !o.unrouted) goodAt.set(o.machine.id, goodTimeOf(o)); };
  const prevOf = (/** @type {string} */ id) => (Array.isArray(d.others) ? d.others.find((/** @type {any} */ x) => x?.machine?.id === id) : undefined);
  // How many refreshes have read the machine list well, whether or not it changed: once one has, its reads are newer than the first read's,
  // whose final answer then never replaces them.
  let listSets = 0;
  // The machines the first read started from the last page's read (below); a refresh's own read of one ends that.
  const seeded = new Set();
  const othersAgain = () => {
    if (othersFlight || !Array.isArray(d.others)) return;
    const put = (/** @type {any} */ fresh) => {
      if (!Array.isArray(d.others) || !fresh?.machine?.id) return;
      const i = d.others.findIndex((/** @type {any} */ x) => x?.machine?.id === fresh.machine.id);
      if (i < 0) return;
      const o = keepGood(d.others[i], fresh, goodAt.get(fresh.machine.id)); noteGood(fresh); seeded.delete(fresh.machine.id);
      if (JSON.stringify(d.others[i]) === JSON.stringify(o)) return;
      const next = Object.assign([...d.others], d.others.listWhy ? { listWhy: d.others.listWhy } : {}); next[i] = o; d.others = next; bumpAll();
    };
    // Bounded: a read Studio never answers ends after OTHERS_READ_MS (its machine keeps its last good agents), so the next tick reads again.
    // A list that read well is shown as soon as it lands: the machines it no longer lists go, and new ones come in as still reading, while
    // the machines' own reads are out (one stalled read never holds another network's machines on the page). A failed list changes nothing.
    const listed = (/** @type {any[]} */ ms, /** @type {string} */ why, /** @type {any[]} */ unrouted) => {
      if (why || !Array.isArray(d.others)) return;
      listSets++;
      const next = ms.filter((m) => typeof m?.id === "string").map((m) => {
        const p = prevOf(m.id);
        return p && !p.unrouted && sameMachine(p.machine, m) ? p : { machine: { id: m.id, name: m.name }, agents: [], pending: true };
      }).concat(unrouted);
      if (!d.others.listWhy && JSON.stringify(next) === JSON.stringify(d.others)) return;
      d.others = next; bumpAll();
    };
    const bound = new AbortController(), timer = setTimeout(() => bound.abort(), OTHERS_READ_MS);
    othersFlight = otherMachinesAgents(ctx, bound.signal, put, listed).then((got) => {
      if (!Array.isArray(got) || !Array.isArray(d.others)) return;
      // The list's failure (listWhy) is compared on its own: JSON leaves an array's own properties out, so "[]" failing and "[]" read
      // would look alike. A failed list keeps the machines shown and says so; a list read again clears it.
      const why = String(/** @type {any} */ (got).listWhy ?? ""), was = String(/** @type {any} */ (d.others).listWhy ?? "");
      if (why && d.others.length) { if (why !== was) { d.others = Object.assign([...d.others], { listWhy: why }); bumpAll(); } return; }
      const o = Object.assign(got.map((/** @type {any} */ x) => keepGood(prevOf(x?.machine?.id), x, goodAt.get(x?.machine?.id))), why ? { listWhy: why } : {});
      for (const x of got) noteGood(x);
      if (why !== was || JSON.stringify(o) !== JSON.stringify(d.others)) { d.others = o; listSets++; bumpAll(); }
    }, () => {}).finally(() => { clearTimeout(timer); othersFlight = null; });
  };
  // Each machine as its own read lands (one frozen machine held the whole page in Loading): the list first, each machine
  // "still reading" until it answers, then its agents. The final answer replaces them all.
  // A machine the last page already read starts from that read, never "still reading" again (every route change dropped
  // and rebuilt the other machines' rows while their reads were cached); its fresh answer replaces it when it lands.
  otherMachinesAgents(ctx, undefined, (o) => {
    if (!Array.isArray(d.others) || !o?.machine?.id) return;
    const i = d.others.findIndex((/** @type {any} */ x) => x?.machine?.id === o.machine.id);
    noteGood(o);
    // A failed first read over a machine seeded from the last page keeps those agents (keepGood), as of their read.
    if (i >= 0 && (d.others[i]?.pending || seeded.has(o.machine.id))) { seeded.delete(o.machine.id); const next = [...d.others]; next[i] = keepGood(d.others[i], o, goodAt.get(o.machine.id)); d.others = next; bumpAll(); }
  }, (ms, _why, unrouted = []) => {
    if (d.others !== null || !Array.isArray(ms) || (!ms.length && !unrouted.length)) return;
    const cached = new Map((Array.isArray(last.others) ? last.others : []).filter((/** @type {any} */ o) => typeof o?.machine?.id === "string").map((/** @type {any} */ o) => [o.machine.id, o]));
    d.others = ms.filter((m) => typeof m?.id === "string").map((m) => {
      // The same machine only (its alias may reach another now).
      const c = cached.get(m.id), was = c && sameMachine(c.machine, m) ? c : undefined;
      if (was) { seeded.add(m.id); if (!was.why && !was.pending && !goodAt.has(m.id)) goodAt.set(m.id, goodTimeOf(was)); return was; }
      return { machine: { id: m.id, name: m.name }, agents: [], pending: true };
    }).concat(unrouted); bumpAll();
  }).then((o) => {
    // A refresh read the list since: what it read is newer than this answer, whose machines have already come in one by one above.
    if (listSets) return;
    const kept = Object.assign(o.map((/** @type {any} */ x) => keepGood(prevOf(x?.machine?.id), x, goodAt.get(x?.machine?.id))), /** @type {any} */ (o).listWhy ? { listWhy: /** @type {any} */ (o).listWhy } : {});
    for (const x of o) noteGood(x); d.others = kept; bumpAll();
  }, () => { if (!listSets) { d.others = []; bumpAll(); } });
  if (!noNetwork(ctx)) Promise.resolve(networkList(ctx)).then((v) => { d.net = v; bumpAll(); }, () => { d.net = { ok: false }; bumpAll(); });
  Promise.resolve(ctx.api("/api/places/needs/items")).then((v) => { d.needs = v; bumpAll(); }, () => {});
  // No "<N> waiting for it" on Studio's chat-agent cards in v1: Studio can count only its own requests, and a number
  // lower than the truth is a wrong number. It comes back when Studio can read the network-wide count (the network's cards keep it).
  return d;
}
export { asksFrom };   // locations.mjs: one reading of Needs you's asks, for the cards and an agent's own page
/** What each of this machine's agents last said (kept across redraws: the latest read's cursors make the next read cheap). */
const said = new Map(), cursors = new Map();
/** The model now, from what has answered. @param {any} ctx @param {any} d */
export function modelOf(ctx, d) {
  // Until this render's reads answer, the last answers stand in (taps feel instant, and a redraw never empties the tree and rebuilds it).
  const roster = d.roster ?? last.roster, others = d.others ?? last.others, net = d.net ?? last.net;
  if (d.roster && d.roster.ok !== false) last.roster = d.roster;
  if (d.others && !d.others.some((/** @type {any} */ o) => o?.pending)) last.others = d.others;
  if (d.net && d.net.ok !== false) last.net = d.net;
  const agents = roster && roster.ok !== false ? distinctNames(roster.agents ?? []) : [];
  return buildModel({ hereName: hereName(ctx), hereLocation: hereLocationOf(ctx, hereName(ctx)), hereSub: hereSubOf(ctx), agents, others: others ?? [], othersPending: others == null, net,
    asks: asksFrom(d.needs), says: said, roster });
}
/** @type {{ roster: any, others: any, net: any }} */
const last = { roster: null, others: null, net: null };
/** Tests: forget the last answers, as a reload does. */
/** Tests: the machine list's failure as the page holds it now ("" when none). @param {any} ctx */
export const _othersListWhy = (ctx) => String(shared.get(ctx.api)?.others?.listWhy ?? "");
export const _forgetLast = () => { last.roster = last.others = last.net = null; };

// ---- the sidebar: the kit's tree ---------------------------------------------------------------------------------------------------------
/** @typedef {{ scope: string, agent: string }} Sel */
const keepOpen = (/** @type {any} */ ctx) => { const o = kept(ctx).get("tree.open", null); return o && typeof o === "object" ? o : {}; };
/**
 * The tree, as a template. open: the disclosures the person set (key → open); unset ones follow the defaults (a location open; a rig open when
 * it's its location's only one or on the way to what's selected; a pod open on the way to what's selected, or in a location of SMALL_TREE
 * agents or fewer). An open row's count and dot give way to the rows under it (studio.css).
 * @param {{ locations: import("./locations.mjs").Loc[], rows: import("./locations.mjs").Row[], notes?: import("./locations.mjs").Note[] }} model @param {Sel} sel @param {any} ctx
 * @param {{ open?: Record<string, boolean>, pins?: string[], query?: string, label?: string }} [o]
 */
export function treeTpl(model, sel, ctx, { open = {}, pins = [], query = "", label = "Agents" } = {}) {
  const scope = parseScope(sel.scope), selRow = model.rows.find((r) => r.id === sel.agent);
  const onPath = (/** @type {string} */ loc, /** @type {string | undefined} */ rig, /** @type {string | undefined} */ pod) =>
    (scope.kind !== "all" && scope.kind !== "pinned" && scope.loc === loc && (rig === undefined || scope.rig === rig) && (pod === undefined || scope.pod === pod))
    || (!!selRow && selRow.loc === loc && (rig === undefined || selRow.rig === rig) && (pod === undefined || selRow.pod === pod));
  let n = 0;
  const gid = () => `v2g${n++}`;
  const isOpen = (/** @type {string} */ key, /** @type {boolean} */ dflt) => (key in open ? !!open[key] : dflt);
  /** @param {number} level @param {any} r */
  const row = (level, r) => {
    const toggle = r.toggle === undefined ? nothing : r.toggle === null ? html`<span class="or-tree-spacer"></span>`
      : html`<button class="or-tree-toggle" type="button" data-key=${r.key} aria-expanded=${String(r.toggle)} aria-controls=${r.controls} aria-label=${r.text}></button>`;
    const inner = html`${r.ic}<span class="or-tree-label">${r.label}${
      r.sub ? html` <span class="or-tree-sub">· ${r.sub}</span>` : nothing}</span>${r.count !== undefined && r.count !== "" ? html`<span class="or-tree-count">${r.count}</span>` : nothing}${
      r.meta ? html`<span class="or-tree-meta">${r.meta}</span>` : nothing}${dotOf(r.dot ?? "")}`;
    // A view-only agent (no href) is plain text: nothing here opens it.
    return html`<div class="or-tree-row" data-level=${String(level)} data-key=${r.key}>${toggle}${r.href ? html`<a class="or-tree-item" href=${r.href} aria-current=${r.current ? "page" : nothing} title=${r.title ?? r.text}>${inner}</a>`
      : html`<span class="or-tree-item" data-view-only title=${r.title ?? r.text}>${inner}</span>`}</div>`;
  };
  const seatRow = (/** @type {number} */ level, /** @type {import("./locations.mjs").Row} */ r, meta = "", spacer = true) => row(level, { key: `a:${r.id}`, toggle: spacer ? null : undefined,
    ic: treeMark(r.app), label: r.name, text: r.name, meta: r.viewOnly ? r.words : meta, dot: r.cls, href: r.viewOnly ? "" : agentHref(ctx, r.id), current: sel.agent === r.id,
    // A network agent's tooltip is its name and its address.
    ...(r.viewOnly ? { title: LWORDS.seenThrough } : r.address ? { title: `${r.name} · ${r.address}` } : {}) });
  const found = search(model, query);
  if (found) return html`<nav class="or-tree" aria-label=${label}>${found.length ? found.map((f) => f.type === "seat" ? seatRow(0, f.row, f.loc.name, false)
    : f.type === "rig" ? row(0, { key: `s:${f.loc.key}|${f.rig}`, ic: treeIcon("rig"), label: rigName(f.rig, f.loc), text: rigName(f.rig, f.loc), meta: f.loc.name, count: f.rows.length, href: agentsLink({ scope: scopeKey.rig(f.loc.key, f.rig) }) })
    : row(0, { key: `s:${f.loc.key}`, ic: locIcon(f.loc), label: html`<b>${f.loc.name}</b>`, text: f.loc.name, sub: f.loc.sub, count: f.loc.rows.length || "", href: agentsLink({ scope: scopeKey.loc(f.loc.key) }) }))
    : html`<p class="v2-none">${LWORDS.noMatch}</p>`}</nav>`;
  const pinned = pins.map((id) => model.rows.find((r) => r.id === id)).filter((r) => !!r);
  // The Locations: the kit's one tree (locations.mjs topologyOf), the same order, names and counts as the network's Agents page. A machine
  // this one paired nests under this machine, and so do the machines it reaches; a seat sits under its rig and pod as Core records
  // them; the network's agents go by whose they are (yours by where they run, then each person's, then Shared). The marker says where you
  // are without moving it.
  const topo = topologyOf(model, { lead: typeof ctx.lead === "string" ? ctx.lead : null });
  /** Every Row under a node. @param {any} node @returns {import("./locations.mjs").Row[]} */
  const rowsUnder = (node) => [...walkTopology([node])].map(({ node: x }) => x.state).filter((x) => x && typeof x === "object" && "id" in x);
  /** @param {any} node @param {number} b @param {{ l?: import("./locations.mjs").Loc, rig?: string, rigs?: number }} at @returns {any} */
  const draw = (node, b, at = {}) => {
    // A service (a terminal or infrastructure seat): shown where it sits with its state, not counted, and not opened as an agent.
    if (node.kind === "seat" && node.service) return row(b, { key: `v:${node.state.svc.key}`, toggle: null, ic: treeIcon("terminal"), label: node.name, text: node.name, href: nothing,
      meta: TWORDS.service, dot: node.state.svc.cls, title: [node.name, TWORDS.service, node.state.svc.words].join(" · ") });
    if (node.kind === "seat") return seatRow(b, node.state, node.lead && node.state.rig !== KERNEL_RIG ? TWORDS.lead : "");
    // A network agent placed on a machine: whose it is, else its app (as the flat rows under a machine always said).
    if (node.kind === "agent" || node.kind === "app") return seatRow(b, node.state, node.state.whose || appName(node.state.app));
    if (node.kind === "machine") {
      const hit = topo.byId.get(node.id);
      if (hit?.far) return farRow(b, hit.far, b > 0);
      const l = /** @type {import("./locations.mjs").Loc} */ (hit?.loc);
      const kids = node.children ?? [], key = `l:${l.key}`, g = gid(), on = isOpen(key, true);
      const r = l.reach ? reached.get(l.reach.id) : null, through = l.via ? LWORDS.through(l.via) : "";
      // A location's row is its name and count, with a dot while it can't be reached (no words cut off beside the name); its words
      // ("your computer", "not reachable") are its hover, and once on its own page.
      const words = l.readAt && l.kind !== "machine" ? l.sub : l.kind === "rig" ? reachWords(r, l.theirs === true) : l.sub === through ? "" : l.sub;
      const away = l.kind === "rig" ? !!r && "state" in r && ["unreachable", "blocked", "open-to-check", "not-allowed"].includes(String(r.state)) : l.sub === LWORDS.notReachable;
      const head = row(b, { key, toggle: kids.length ? on : b ? null : undefined, controls: g, ic: locIcon(l), label: html`<b>${l.name}</b>`, text: l.name,
        count: l.rows.length || "", dot: away ? "offline" : "", href: l.kind === "rig" ? reachHref(l, r) : agentsLink({ scope: scopeKey.loc(l.key) }),
        current: scope.kind === "loc" && scope.loc === l.key, title: [l.name, through, words, l.rows.length ? LWORDS.agents(l.rows.length) : ""].filter(Boolean).join(" · ") });
      if (!kids.length) return head;
      const rigs = kids.filter((k) => k.kind === "rig").length;
      return html`${head}<div class="or-tree-group" id=${g} ?hidden=${!on}>${kids.map((k) => draw(k, b + 1, { l, rig: k.kind === "rig" ? (rowsUnder(k)[0]?.rig ?? (k.name === "—" ? "" : k.name)) : undefined, rigs }))}</div>`;
    }
    if (node.kind === "rig" && at.l) {
      const l = at.l, rig = at.rig ?? "", rows = rowsUnder(node), rk = `r:${l.key}|${rig}`, rgid = gid();
      const ron = isOpen(rk, at.rigs === 1 || onPath(l.key, rig, undefined));
      return html`${row(b, { key: rk, toggle: ron, controls: rgid, ic: treeIcon("rig"), label: rigName(rig, l) || "—", text: rigName(rig, l), count: rows.length, dot: worstOf(rows),
        href: agentsLink({ scope: scopeKey.rig(l.key, rig) }), current: scope.kind === "rig" && scope.loc === l.key && scope.rig === rig })}<div class="or-tree-group" id=${rgid} ?hidden=${!ron}>${
        (node.children ?? []).map((/** @type {any} */ k) => draw(k, b + 1, at))}</div>`;
    }
    if (node.kind === "pod" && at.l) {
      // A small location (a lead and a helper) shows its seats: its pods open unless the person closed them.
      const l = at.l, rig = at.rig ?? "", pod = node.name, rows = rowsUnder(node), pk = `p:${l.key}|${rig}|${pod}`, pgid = gid(), pon = isOpen(pk, l.rows.length <= SMALL_TREE || onPath(l.key, rig, pod));
      return html`${row(b, { key: pk, toggle: pon, controls: pgid, ic: treeIcon("pod"), label: pod, text: pod, count: rows.length, dot: worstOf(rows),
        href: agentsLink({ scope: scopeKey.pod(l.key, rig, pod) }), current: scope.kind === "pod" && scope.loc === l.key && scope.rig === rig && scope.pod === pod })}<div class="or-tree-group" id=${pgid} ?hidden=${!pon}>${
        (node.children ?? []).map((/** @type {any} */ k) => draw(k, b + 1, at))}</div>`;
    }
    // The network's groups: yours by where they run (Chat agents, Coding agents, Personal agents, Other computers, Other agents: their own location's page), each other
    // person, and Shared.
    const place = node.kind === "apps" ? String(node.id).replace(/^apps:/, "") : "";
    const l = place ? model.locations.find((x) => x.key === place) : undefined;
    // Not connected (the kit's last group): closed until opened; it holds machines (drawn as machines) and agents.
    const dormant = node.kind === "dormant";
    const key = place ? `l:${place}` : node.kind === "person" ? `l:${node.id}` : dormant ? "l:dormant" : "l:shared", g = gid(), on = isOpen(key, !dormant), kids = node.children ?? [];
    const ic = l ? locIcon(l) : treeIcon(node.kind === "person" ? "people" : "agents");
    const head = row(b, { key, toggle: kids.length ? on : undefined, controls: g, ic, label: html`<b>${node.name}</b>`, text: node.name, sub: l?.sub ?? "", count: kids.length || "",
      href: l ? agentsLink({ scope: scopeKey.loc(l.key) }) : node.kind === "person" ? "/people" : agentsLink(), current: !!l && scope.kind === "loc" && scope.loc === l.key });
    return html`${head}<div class="or-tree-group" id=${g} ?hidden=${!on}>${kids.map((/** @type {any} */ k) => k.kind === "machine" ? draw(k, b + 1) : seatRow(b + 1, k.state, node.kind === "apps" ? k.state.whose && k.state.whose !== "yours" ? k.state.whose : k.state.place ? k.state.place : appName(k.state.app) : appName(k.state.app)))}</div>`;
  };
  const locRows = topo.nodes.map((n) => draw(n, 0));
  return html`<nav class="or-tree" aria-label=${label}>${row(0, { key: "all", ic: treeIcon("agents"), label: html`<b>${LWORDS.allAgents}</b>`, text: LWORDS.allAgents, count: model.rows.length,
    href: agentsLink(), current: !sel.agent && scope.kind === "all" })}${
    html`<h4 class="or-tree-head"><a class="v2-headlink" href=${agentsLink({ scope: "pinned" })} aria-current=${scope.kind === "pinned" && !sel.agent ? "page" : nothing}>${LWORDS.pinned}</a></h4>`}${
    // A pinned seat's rig by rigName, so a Hosted box's generic "hosted" reads as its machine (not "workshop-lead hosted").
    pinned.map((r) => seatRow(0, r, (r.rig && rigName(r.rig, model.locations.find((/** @type {any} */ l) => l.key === r.loc))) || r.whose || appName(r.app), false))}${
    html`<h4 class="or-tree-head">${LWORDS.locations}</h4>`}${locRows}${(model.notes ?? []).map((/** @type {any} */ w) => typeof w === "string" ? html`<p class="v2-none" role="status">${w}</p>`
      : html`<p class="v2-none" role="status" data-agents-signin>${w.words} <a class="or-link" href=${w.href}>${w.go}</a></p>`)}${
    // An added machine's own page adds no location (it's added from the account's Studio).
    onMachinePage(ctx) ? nothing : row(0, { key: "add", ic: treeIcon("add"), label: LWORDS.addLocation, text: LWORDS.addLocation, href: agentHref(ctx, "add-machine"), current: sel.agent === "add-machine" })}</nav>`;
}

/** The sidebar: the search field (drawn once, so typing is never interrupted), then the tree, redrawn as reads answer. */
export async function agentsSidebar(/** @type {HTMLElement} */ el, /** @type {any} */ route, /** @type {any} */ ctx, /** @type {AbortSignal} */ signal) {
  const d = dataOf(ctx);
  if (!el.querySelector(".v2-side")) {
    // Drawn once and kept across sidebar redraws: its input always drives the newest draw (sideDraw), never the first one's.
    render(html`<div class="v2-side"><label class="or-search">${trusted(icon("search", { size: 14 }))}<input type="search" id="v2find" placeholder=${LWORDS.find} aria-label=${LWORDS.find} autocomplete="off" .value=${sideQuery} @input=${(/** @type {any} */ e) => { sideQuery = e.target.value; sideDraw(); }}><kbd class="or-key" aria-hidden="true">/</kbd></label><div class="v2-tree"></div></div>`, mount(el));
  }
  const tree = /** @type {HTMLElement} */ (el.querySelector(".v2-tree"));
  if (tree && !tree.dataset.wired && typeof tree.addEventListener === "function") {
    tree.dataset.wired = "1";
    installTree(tree);
    tree.addEventListener("or-tree-toggle", (/** @type {any} */ e) => { const k = e.target?.dataset?.key; if (!k) return; const o = keepOpen(ctx); o[k] = !!e.detail?.open; kept(ctx).set("tree.open", o); });
  }
  const sel = { scope: route.in ?? "", agent: route.agent ?? "" };
  const root = tree ? rootOf(tree) : null;
  // A network agent's page is opened by its address (net:<address>); its row is keyed by its id, which the latest list maps it to, kept
  // for this visit once this visit's list read finds it (a rename while the page is open keeps its row marked).
  const rowKey = netRowKeeper(sel.agent, ctx.api);
  const draw = () => { if (signal.aborted || !root) return; render(treeTpl(modelOf(ctx, d), { ...sel, agent: rowKey() }, ctx, { open: keepOpen(ctx), pins: pinsOf(ctx), query: sideQuery }), root); };
  sideDraw = draw;
  listeners.add(draw); signal.addEventListener("abort", () => listeners.delete(draw), { once: true });
  draw();
  await d.rosterP;
  // A person's own computers: checked quietly only when this site already has local network access; otherwise each row
  // stays plain and its check runs when it's clicked.
  const rigs = modelOf(ctx, d).locations.filter((l) => l.reach && !reached.has(l.reach.id));
  if (rigs.length && await shouldCheckQuietly(globalThis.navigator?.permissions ?? null).catch(() => false)) for (const l of rigs) check(l);
}
let sideQuery = "", sideDraw = () => {};
const roots = new WeakMap(), rootOf = (/** @type {any} */ el) => { let r = roots.get(el); if (!r || r.parentNode !== el) roots.set(el, (r = mount(el))); return r; };
// "/" takes you to the search (its .or-key hint): the shell's one installSearchKey; a terminal types into xterm's textarea, so
// the key stays there.

// ---- the main area: Cards | Table | Graph ------------------------------------------------------------------------------------------------
const segmented = (/** @type {string} */ label, /** @type {readonly string[]} */ keys, /** @type {string} */ cur, /** @type {(k: string) => string} */ link) =>
  html`<div class="or-tabs segmented" role="group" aria-label=${label}>${keys.map((k) => html`<a href=${link(k)} data-v2=${k} aria-current=${cur === k ? "page" : nothing}>${VWORDS[/** @type {keyof typeof VWORDS} */ (k)]}</a>`)}</div>`;
// The kit's breadcrumb. A phone item ("‹ Agents") shows only on a phone, where there's no sidebar to go back up with.
const crumbsTpl = (/** @type {{ label: string, href?: string, phone?: boolean }[]} */ cs, phoneOnly = false) => html`<nav class="or-crumbs${phoneOnly ? " v2-phone-only" : ""}" aria-label="Breadcrumb"><ol>${cs.map((c) =>
  html`<li class=${c.phone ? "v2-phone-only" : nothing}>${c.href ? html`<a href=${c.href}>${c.label}</a>` : html`<span aria-current="page">${c.label}</span>`}</li>`)}</ol></nav>`;
const UP = Object.freeze({ label: "Agents", href: "/agents", phone: true });
/**
 * The phone's drill-down: one level of collapsed rows, each opening the next level by its own address (so Back works). The
 * kit's tree rows, level 0, no disclosures. Shown only on a phone (CSS: openrig-shell[narrow]).
 * A machine a primary reaches (`far`) sits under it, view only (farRow).
 * @param {{ head?: string, far?: import("./locations.mjs").Far, key?: string, ic?: any, label?: any, sub?: string, count?: number | string, href?: string, current?: boolean, dot?: string, level?: number }[]} items
 */
export const drillTpl = (items) => html`<nav class="or-tree v2-drill" aria-label="Agents, one level">${items.map((x) => x.head ? html`<h4 class="or-tree-head">${x.head}</h4>` : x.far ? farRow(1, x.far, false)
  : html`<div class="or-tree-row" data-level=${String(x.level ?? 0)} data-key=${x.key ?? ""}><a class="or-tree-item" href=${x.href ?? "/agents"} aria-current=${x.current ? "page" : nothing}>${x.ic ?? nothing}<span class="or-tree-label">${x.label}${
    x.sub ? html` <span class="or-tree-sub">· ${x.sub}</span>` : nothing}</span>${x.count !== undefined && x.count !== "" ? html`<span class="or-tree-count">${x.count}</span>` : nothing}${dotOf(x.dot ?? "")}<span class="v2-chev" aria-hidden="true">${trusted(icon("next", { size: 14 }))}</span></a></div>`)}</nav>`;
/** The first screen on a phone: All agents, Pinned, then each Location, all collapsed. */
/** The Locations rows of the phone's top list, in the kit tree's order. @param {any} model @returns {any[]} */
function drillRows(model) {
  const topo = topologyOf(model);
  /** @param {any} l */
  // A machine nested under the one that reaches it sits one level in, as in the sidebar; its "through <that machine>" is then said by where
  // it sits, so the row keeps only its other words (at 390 px the long "through …" was cut).
  const locRow = (l, level = 0) => ({ key: `l:${l.key}`, level, ic: locIcon(l), label: html`<b>${l.name}</b>`,
    sub: l.kind === "rig" ? reachWords(l.reach ? reached.get(l.reach.id) : null, l.theirs === true) : level && l.via && l.sub === LWORDS.through(l.via) ? "" : l.sub,
    count: l.rows.length || "", dot: worstOf(l.rows), href: l.kind === "rig" ? reachHref(l, l.reach ? reached.get(l.reach.id) : null) : agentsLink({ scope: scopeKey.loc(l.key) }) });
  /** @param {any} node @returns {any[]} */
  const machine = (node, level = 0) => {
    const hit = topo.byId.get(node.id);
    if (hit?.far) return [{ far: hit.far }];
    if (!hit?.loc) return [];
    return [locRow(hit.loc, level), ...(node.children ?? []).filter((/** @type {any} */ k) => k.kind === "machine").flatMap((/** @type {any} */ k) => machine(k, level + 1))];
  };
  return topo.nodes.flatMap((node) => {
    if (node.kind === "machine") return machine(node, 0);
    const kids = node.children ?? [], rows = kids.map((/** @type {any} */ k) => k.state).filter(Boolean);
    const place = node.kind === "apps" ? String(node.id).replace(/^apps:/, "") : "", l = place ? model.locations.find((/** @type {any} */ x) => x.key === place) : null;
    return [{ key: place ? `l:${place}` : node.kind === "person" ? `l:${node.id}` : node.kind === "dormant" ? "l:dormant" : "l:shared", ic: l ? locIcon(l) : treeIcon(node.kind === "person" ? "people" : "agents"),
      label: html`<b>${node.name}</b>`, sub: l?.sub ?? "", count: kids.length || "", dot: worstOf(rows),
      href: l ? agentsLink({ scope: scopeKey.loc(l.key) }) : node.kind === "person" ? "/people" : agentsLink() }];
  });
}
/** A Hosted box's generic rig (agent-page.mjs HOSTED_RIG, "hosted") is never shown as a name: it reads as its machine's ("General team").
 *  @param {string} rig @param {any} l */
const rigName = (rig, l) => rig === KERNEL_RIG ? LWORDS.kernelGroup : (rig === HOSTED_RIG && (l?.team || l?.name) ? String(l.team || l.name) : rig);
/** An added machine's own page (the host's onMachinePage): it adds no location of its own. @param {any} ctx */
const onMachinePage = (ctx) => typeof ctx?.has === "function" && ctx.has("onMachinePage");
export function drillTop(/** @type {any} */ model, /** @type {string[]} */ pins, onMachine = false) {
  return [{ key: "all", ic: treeIcon("agents"), label: html`<b>${LWORDS.allAgents}</b>`, count: model.rows.length, href: agentsLink(), current: true },
    { key: "pinned", ic: treeIcon("pin"), label: LWORDS.pinned, count: pins.filter((id) => model.rows.some((/** @type {any} */ r) => r.id === id)).length, href: agentsLink({ scope: "pinned" }) },
    { head: LWORDS.locations },
    // The same tree as the sidebar (the kit's one model), as drill-down rows: each machine (with the machines nested under it right after
    // it), then yours by where they run, each person, Shared.
    ...drillRows(model),
    ...(onMachine ? [] : [{ key: "add", ic: treeIcon("add"), label: LWORDS.addLocation, href: "/agents/add-machine" }])];
}
const headTpl = (/** @type {{ crumbs?: any, kicker?: string, ic?: any, title: any, first?: any, sub?: any, right?: any }} */ h) => html`<header class="v2-head"><div class="v2-headtext">${h.crumbs ?? nothing}${
  h.kicker ? html`<p class="v2-kicker">${h.kicker}</p>` : nothing}<h1 class="v2-title">${h.ic ?? nothing}${h.title}</h1>${h.first ? html`<p class="v2-first" data-first-action>${h.first}</p>` : nothing}${h.sub ? html`<p class="v2-sub">${h.sub}</p>` : nothing}</div>${h.right ? html`<div class="v2-switches">${h.right}</div>` : nothing}</header>`;

/** All agents' one first action: talk to this machine's lead, or, with no lead, add a team. -> { kind: "talk", id, name, team, rig } |
 *  { kind: "add" }. rig: whether the lead's "team" is its rig (said as a rig, the sidebar's word). A network agent is never named here:
 *  its address (pod-seat@rig@location) doesn't say whether it's a team's lead. A Hosted machine's lead was known by its old network seat
 *  (ws-<id>-lead), which the network no longer has.
 *  @param {any} model @param {string | null | undefined} lead this machine's lead's id (ctx.lead) */
export function firstAction(model, lead) {
  /** @type {{ r: any, team: string, rig: boolean }[]} */ const leads = [];
  for (const l of model?.locations ?? []) for (const r of l.rows ?? []) {
    if (lead && r.id === lead && !r.net) leads.push({ r, team: String(r.rig || l.team || l.name || ""), rig: !!r.rig });
  }
  if (!leads.length) return { kind: "add" };
  const t = (/** @type {any} */ x) => { const v = Date.parse(x ?? ""); return Number.isFinite(v) ? v : -Infinity; };
  const best = leads.sort((a, b) => t(b.r.last) - t(a.r.last))[0];
  return { kind: "talk", id: best.r.id, name: String(best.r.name), team: best.team, rig: best.rig };
}

/** A card's meta line: "<App> · <rig> · <location>", or a network agent's "<App> · <whose> chat agent" / "· on the internet". */
export function cardMeta(/** @type {import("./locations.mjs").Row} */ r, /** @type {string} */ locName) {
  const app = appName(r.app);
  // A view-only agent: "<App> · <rig> · <its machine>" (a machine its primary reaches names that machine, not the primary).
  if (r.viewOnly) return [app, r.rig === KERNEL_RIG ? "" : r.rig, r.machine || locName].filter(Boolean).join(" · ");
  // A network agent placed under the machine it runs on: "<App> · <that machine>", never "on the internet" under a machine.
  if (r.net && /^[rh]:/.test(r.loc)) return [app, locName].filter(Boolean).join(" · ");
  if (r.net) {
    const whose = r.whose === "yours" ? "yours" : r.whose === "shared" ? "shared" : r.whose ? `${r.whose}'s` : "";
    const what = r.loc === "chat" ? `${whose ? `${whose} ` : "a "}chat agent` : r.loc === "coding" ? whose || "a coding agent" : r.loc === "personal" ? whose || "a personal agent" : r.loc === "elsewhere" ? (r.place && r.place !== LWORDS.anotherComputer ? `on ${r.place}` : "on another computer") : "";
    return [app, what].filter(Boolean).join(" · ");
  }
  // A Hosted box's generic rig ("hosted") is left out, and so is its pod: the location's name says which team (e.g. "Claude Code ·
  // hosted · General team" on the card while the header read "Claude Code · General team").
  return [app, r.rig === HOSTED_RIG || r.rig === KERNEL_RIG ? "" : r.rig || r.pod, locName].filter(Boolean).join(" · ");
}
/** A network location's section line (e.g. "Chat apps · 1 · <person>'s ChatGPT"): whose each agent is and its app, each pair once
 *  ("Rosa's ChatGPT", "your Claude", "shared ChatGPT"). Left out past three pairs, where a short line would leave some out. */
export function netWhoseApps(/** @type {import("./locations.mjs").Row[]} */ rows) {
  const pairs = [...new Set(rows.filter((r) => r.net).map((r) => [r.whose === "yours" ? "your" : r.whose === "shared" ? "shared" : r.whose ? `${r.whose}'s` : "", appName(r.app)].filter(Boolean).join(" ")).filter(Boolean))];
  return pairs.length <= 3 ? pairs.join(", ") : "";
}
/** One agent card (the kit's .or-agent-card; the size is on its grid). An open ask to you is the card's text (its question and first line)
 *  and Answer comes first, opening it in Needs you (e.g. "Answer · Terminal ↗ · Talk"); waiting at a prompt with no ask, Answer
 *  opens its terminal. @param {import("./locations.mjs").Row} r */
export function cardTpl(r, /** @type {any} */ ctx, /** @type {string} */ locName, /** @type {string} */ size) {
  // A view-only agent, as the network's seat cards: its name plain (nothing here opens it), its last known state (no dot when stale), and
  // the one way in, its machine's own Studio, when that Studio's address is known. Never Talk, Terminal or Answer.
  if (r.viewOnly) {
    const go = viewOnlyHref(r);
    return html`<article class="or-agent-card" data-agent=${r.id} data-view-only title=${LWORDS.seenThrough}><div class="or-agent-card-head">${cardMark(r.app)}<div class="or-agent-card-who"><span class="or-agent-card-name"><span class="or-cover-text">${r.name}</span></span><div class="or-agent-card-meta">${cardMeta(r, locName)}</div></div></div>${
      r.words ? html`<div class="or-agent-card-state ${r.cls}">${r.cls ? html`<span class="or-dot ${r.cls}"></span>` : nothing}${r.words}</div>` : nothing}${
      go ? html`<div class="or-agent-card-links"><a href=${go} target="_blank" rel="noopener" data-open-studio>${LWORDS.openInStudio(r.studio?.name || r.machine || "")}</a></div>` : nothing}</article>`;
  }
  const cls = r.needsMe ? "needs" : r.stuck ? "stuck" : "";
  const local = r.loc === "here";
  const answer = r.ask ? ctx.href({ needs: { open: r.ask } }) : r.kind === "prompt" ? agentHref(ctx, r.id, "term") : "";
  const text = r.askText || r.says;
  // Talk is the card's one clear action (Talk and Terminal weighed the same): first, and the accent
  // unless an ask to answer leads; Terminal follows, plain.
  const links = html`<div class="or-agent-card-links">${answer ? html`<a class="act" href=${answer}>${VWORDS.answer}</a>` : nothing}${
    r.conversation || r.net ? html`<a class=${answer ? nothing : "act"} href=${agentHref(ctx, r.id)}>${VWORDS.talk}</a>` : nothing}${
    local && r.terminal ? html`<a href=${agentHref(ctx, r.id, "term")} target="_blank" rel="noopener">${VWORDS.terminal}</a>` : nothing}${
    size === "larger" || !(local && r.terminal) && !(r.conversation || r.net) ? html`<a class="end" href=${agentHref(ctx, r.id)}>${VWORDS.open}</a>` : nothing}</div>`;
  const log = size === "larger" && r.log.length ? html`<div class="or-agent-card-log"><div class="or-agent-card-kicker">${VWORDS.lastActivity}</div>${r.log.map((x) => html`<div><time>${hhmm(x.at)}</time><span>${x.text}</span></div>`)}</div>` : nothing;
  // A network agent's card is keyed by its id (data-agent net:<id>) and shows its address under the name, muted, with no label; its link
  // carries the address (the place's href).
  return html`<article class="or-agent-card ${cls}" data-agent=${r.id}><div class="or-agent-card-head">${cardMark(r.app)}<div class="or-agent-card-who"><a class="or-agent-card-name" href=${agentHref(ctx, r.id)}><span class="or-cover-text">${r.name}</span></a>${cardAddress(r.address)}<div class="or-agent-card-meta">${cardMeta(r, locName)}</div>${
    r.whatFor ? html`<div class="or-agent-card-for" data-what-for>${r.whatFor}</div>` : nothing}</div></div>${
    html`<div class="or-agent-card-state ${r.line || r.cls}"><span class="or-dot ${r.cls}"></span>${r.detail || r.words}</div>`}${
    // Its open ask to you, else only what the agent really said last (the latest read); with neither, no line at all (never filler words).
    text ? html`<p class="or-agent-card-says" ?data-ask=${!!r.askText}>${text}${r.notes ? html` ${notesAction(r, ctx)}` : nothing}</p>` : nothing}${log}${links}</article>`;
}
const gridTpl = (/** @type {import("./locations.mjs").Row[]} */ rows, /** @type {any} */ ctx, /** @type {(r: any) => string} */ locName, /** @type {string} */ size) =>
  html`<div class="or-agent-cards ${size === "default" ? "" : size === "smaller" ? "small" : "large"}">${repeat(rows, (r) => r.id, (r) => cardTpl(r, ctx, locName(r), size))}</div>`;
// deskOnly: a link the phone leaves out (its drill rows above already open the location).
const secHead = (/** @type {any} */ name, /** @type {string} */ meta, /** @type {string} */ more = "", /** @type {string} */ moreHref = "", deskOnly = false) =>
  html`<div class="v2-sec"><h2 class="v2-sech">${name}</h2>${meta ? html`<span class="v2-secmeta">${meta}</span>` : nothing}${more ? html`<a class=${`v2-showall${deskOnly ? " v2-desk-only" : ""}`} href=${moreHref}>${more}</a>` : nothing}</div>`;
const locLabel = (/** @type {import("./locations.mjs").Loc} */ l) => html`<b>${l.name}</b>${l.sub ? html`<span class="v2-dim"> · ${l.sub}</span>` : nothing}`;

/** Cards: "Needs a look" first, whatever the location; then each location (All agents, Pinned) or each pod (a rig). `whole`: no filter
 *  chip narrows the rows (the "All" chip). */
export function cardsTpl(/** @type {any} */ model, /** @type {import("./locations.mjs").Row[]} */ rows, /** @type {ReturnType<typeof parseScope>} */ scope, /** @type {any} */ ctx, /** @type {string} */ size, whole = true) {
  const byKey = new Map(model.locations.map((/** @type {any} */ l) => [l.key, l]));
  // A Hosted box's card: "<App> · <team> · Hosted machine <n>", its team where a rig goes, as the network's seat line.
  const locName = (/** @type {any} */ r) => { const l = byKey.get(r.loc); return !l ? "" : r.rig === HOSTED_RIG && l.team ? `${l.team} · ${l.name}` : l.name; };
  if (!rows.length) return html`<p class="v2-none">${scope.kind === "pinned" ? VWORDS.pinnedNone : VWORDS.noneMatch}</p>`;
  const now = Date.now();
  const look = scope.kind === "pod" ? [] : rows.filter((r) => needsLook(r, now));
  // The All chip on a whole list (not a pod): offline agents outside Needs a look wait in one collapsed group at the end.
  const quiet = whole && scope.kind !== "pod" ? rows.filter((r) => quietOffline(r, now)) : [];
  const rest = rows.filter((r) => !look.includes(r) && !quiet.includes(r));
  const out = [];
  if (look.length) out.push(html`<section class="v2-section"><p class="v2-kicker v2-look">${LWORDS.needsLook(look.length)} <span>${LWORDS.always}</span></p>${gridTpl(look, ctx, locName, size)}</section>`);
  if (scope.kind === "all" || scope.kind === "pinned") {
    for (const l of model.locations) {
      const here = rest.filter((r) => r.loc === l.key); if (!here.length) continue;
      // On All agents, the kernel is the person's own team: "Kernel (Manager)" comes first in its location, open,
      // with one teaching line that folds after the first look. Pinned shows what the person pinned; a kernel agent that needs a look is
      // already up in "Needs a look".
      const kernel = scope.kind === "all" ? here.filter((r) => r.rig === KERNEL_RIG) : [];
      const mine = here.filter((r) => !kernel.includes(r));
      const cap = scope.kind === "all" ? CAP[/** @type {keyof typeof CAP} */ (size)] ?? 8 : Infinity;
      const machine = l.kind === "here" || l.kind === "machine", more = mine.length > cap;
      // The location's own count (its agents shown above under "Needs a look" too); a machine's rigs and how many work now; a
      // network location's whose and app ("Rosa's ChatGPT"), never "0 working" (a chat agent is Active, not Working); a machine's own page
      // ("Open its page") when its cards all show here. The location's own count only for All agents unfiltered; Pinned or a filter counts
      // the cards this section shows, and its rigs and working count with them (never "12 agents" above one card).
      const counted = scope.kind === "all" && whole ? l.rows : here, rigs = [...new Set(counted.map((/** @type {any} */ r) => r.rig).filter((r) => r && r !== KERNEL_RIG))];
      const meta = [more ? `${mine.length - cap} more` : LWORDS.agents(counted.length), machine ? rigs.join(", ") : netWhoseApps(counted), machine ? LWORDS.working(stateCounts(counted).working) : ""].filter(Boolean).join(" · ");
      const link = more ? LWORDS.showAll(l.rows.length) : machine && scope.kind === "all" ? LWORDS.openPage : "";
      const team = kernel.length ? html`<div class="v2-kernel" data-kernel-team=${kernel.length}><p class="v2-sub v2-kernel-head">${LWORDS.kernelGroup}</p>${teachKernel()}${gridTpl(kernel, ctx, locName, size)}</div>` : nothing;
      out.push(html`<section class="v2-section">${secHead(locLabel(l), meta, link, agentsLink({ scope: scopeKey.loc(l.key) }), !more)}${team}${mine.length ? gridTpl(mine.slice(0, cap), ctx, locName, size) : nothing}</section>`);
    }
  } else if (scope.kind === "rig") {
    for (const p of podsOf(rest, ctx.lead)) out.push(html`<section class="v2-section">${secHead(html`<b>${p.pod || "—"}</b>`, `${LWORDS.agents(p.rows.length)} · ${LWORDS.working(stateCounts(p.rows).working)}`)}${gridTpl(p.rows, ctx, locName, size)}</section>`);
  } else if (rest.length) out.push(html`<section class="v2-section">${gridTpl(rest, ctx, locName, size)}</section>`);
  if (quiet.length) out.push(html`<section class="v2-section v2-quiet"><details><summary class="v2-sec"><h2 class="v2-sech">${LWORDS.offlineGroup(quiet.length)}</h2></summary><p class="v2-sub">${LWORDS.offlineSub}</p>${gridTpl(quiet, ctx, locName, size)}</details></section>`);
  return out;
}

/** The kernel's one teaching line: open on this browser's first look at Agents, folded on later looks (Work's teaching pattern). */
const KERNEL_TAUGHT = "openrig.studio.agents.kernel-taught";
let kernelTeachOpen = null; // decided once per page load, so a background redraw never folds it while the person reads
export function kernelTeachFirst(storage = (() => { try { return localStorage; } catch { return null; } })()) {
  let seen = false; try { seen = storage?.getItem(KERNEL_TAUGHT) === "1"; } catch { seen = false; }
  if (!seen) { try { storage?.setItem(KERNEL_TAUGHT, "1"); } catch { /* private mode: it shows open again */ } }
  return !seen;
}
const teachKernel = () => {
  kernelTeachOpen ??= kernelTeachFirst();
  return html`<details class="v2-teach" data-kernel-teach ?open=${kernelTeachOpen}><summary>${LWORDS.kernelTeachSummary}</summary><p>${LWORDS.kernelTeach}</p></details>`;
};

/** Table: the kit's table, a row opens its agent (no action menus, no harness column: the mark says it). A rig's table groups by pod. */
export function tableTpl(/** @type {any} */ model, /** @type {import("./locations.mjs").Row[]} */ rows, /** @type {ReturnType<typeof parseScope>} */ scope, /** @type {any} */ ctx) {
  const byKey = new Map(model.locations.map((/** @type {any} */ l) => [l.key, l]));
  if (!rows.length) return html`<p class="v2-none">${scope.kind === "pinned" ? VWORDS.pinnedNone : VWORDS.noneMatch}</p>`;
  const state = (/** @type {any} */ r) => html`<span class="or-status v2-state ${r.line || r.cls}">${r.viewOnly && !r.cls ? nothing : html`<span class="or-dot ${r.cls}"></span>`}${r.words}</span>`;
  // A view-only agent's name is plain text (nothing here opens it), with where it's seen from on hover.
  const who = (/** @type {any} */ r) => html`<span class="v2-who">${cardMark(r.app)}${r.viewOnly ? html`<span data-view-only title=${LWORDS.seenThrough}>${r.name}</span>` : html`<a class="or-row-link" href=${agentHref(ctx, r.id)}>${r.name}</a>`}</span>`;
  const byPod = scope.kind === "rig" || scope.kind === "pod";
  const body = byPod ? podsOf(rows, ctx.lead).flatMap((p) => p.rows.map((r, i) => html`<tr data-agent=${r.id}><td class="v2-pod">${i === 0 ? html`${p.pod || "—"} <span class="v2-dim">${p.rows.length}</span>` : nothing}</td><td>${who(r)}</td><td>${state(r)}</td><td class="v2-doing">${r.says}</td></tr>`))
    : rows.map((r) => { const l = byKey.get(r.loc); return html`<tr data-agent=${r.id}><td>${who(r)}</td><td class="v2-where">${[r.rig === KERNEL_RIG ? "" : r.rig, r.viewOnly ? r.machine || l?.name : l?.name].filter(Boolean).join(" · ")}</td><td>${state(r)}</td><td class="v2-doing">${r.says}</td></tr>`; });
  return html`<div class="or-table-wrap"><table class="or-table dense v2-table"><thead><tr>${byPod ? html`<th class="v2-pod">${VWORDS.pod}</th><th>${VWORDS.seat}</th>` : html`<th>${VWORDS.agent}</th><th class="v2-where">${VWORDS.where}</th>`}<th>${VWORDS.state}</th><th class="v2-doing">${VWORDS.doing}</th></tr></thead><tbody>${body}</tbody></table></div>`;
}

/**
 * Graph: a network diagram on a canvas (graph-canvas.mjs). Each machine is a region; each rig a small diagram in it, its
 * lead on top and its pods as columns of agents, lines from the lead to each pod and down each pod. The network's locations are regions of
 * their own, their agents without lines. A location Studio doesn't read agents from says "Not reported" (only with no filter on). Drag to
 * move, ⌘ + scroll or the buttons to zoom, Fit; agentsMain installs the moves. Every node is its agent's link.
 */
export function graphTpl(/** @type {any} */ model, /** @type {import("./locations.mjs").Row[]} */ rows, /** @type {ReturnType<typeof parseScope>} */ scope, /** @type {any} */ ctx, empties = true) {
  const shown = new Set(rows.map((r) => r.id));
  const mine = (/** @type {any} */ l) => l.rows.filter((/** @type {any} */ r) => shown.has(r.id));
  const isMachine = (/** @type {any} */ l) => l.kind === "here" || l.kind === "machine";
  const machines = model.locations.filter((/** @type {any} */ l) => isMachine(l) && mine(l).length);
  const side = model.locations.filter((/** @type {any} */ l) => mine(l).length ? !isMachine(l) : empties && scope.kind === "all" && !l.rows.length);
  if (!machines.length && !side.length) return html`<p class="v2-none">${scope.kind === "pinned" ? VWORDS.pinnedNone : VWORDS.noneMatch}</p>`;
  const byKey = new Map(model.locations.map((/** @type {any} */ l) => [l.key, l]));
  const regions = [...machines.map((/** @type {any} */ l) => ({ key: l.key, title: l.name, sub: l.sub ?? "", rigs: rigsOf(mine(l), ctx.lead).map((g) => ({ key: `${l.key}|${g.rig}`, name: g.rig || "—", rows: g.rows })) })),
    ...side.map((/** @type {any} */ l) => ({ key: l.key, title: l.name, sub: l.sub ?? "", rigs: [], loose: mine(l) }))];
  const lay = layoutGraph(regions, ctx.lead);
  const px = (/** @type {{ x: number, y: number, w?: number, h?: number }} */ b) => `left:${Math.round(b.x)}px;top:${Math.round(b.y)}px${b.w ? `;width:${Math.round(b.w)}px` : ""}${b.h ? `;height:${Math.round(b.h)}px` : ""}`;
  const node = (/** @type {any} */ n, lead = false) => { const r = n.row, inner = html`<span class="gc-mark" aria-hidden="true">${trusted(markHtml(r.app, 14))}</span><span class="gc-name">${r.name}</span>${lead ? html`<span class="gc-leadtag">${VWORDS.lead}</span>` : nothing}${dotOf(r.cls)}`;
    const cls = `gc-node${lead ? " lead" : ""}${r.cls === "waiting" ? " needs" : r.cls === "stuck" ? " stuck" : ""}`;
    return r.viewOnly ? html`<span class=${cls} style=${px(n)} data-graph-node=${`a:${r.id}`} data-view-only title=${LWORDS.seenThrough}>${inner}</span>`
      : html`<a class=${cls} style=${px(n)} href=${agentHref(ctx, r.id)} data-graph-node=${`a:${r.id}`} title=${`${r.name} · ${r.words ?? ""}`}>${inner}</a>`; };
  const region = (/** @type {any} */ g) => { const l = byKey.get(g.key), list = l ? mine(l) : [], rigN = g.rigs.length;
    return html`<section class="gc-region" style=${px(g)} aria-label=${g.sub ? `${g.title} · ${g.sub}` : g.title} data-graph-node=${`loc:${g.key}`}><header class="gc-rhead"><span class="gc-icon">${l ? graphIcon(locIconName(l)) : nothing}</span><a href=${agentsLink({ scope: scopeKey.loc(g.key), view: "graph" })}><b>${g.title}</b></a>${
      g.sub ? html`<span class="gc-sub">· ${g.sub}</span>` : nothing}<span class="gc-meta">${list.length ? [LWORDS.agents(list.length), rigN ? VWORDS.nRigs(rigN) : ""].filter(Boolean).join(" · ") : html`<span class="gc-none">${VWORDS.notReported}</span>`}</span></header></section>`; };
  const rig = (/** @type {any} */ r) => { const [lk, rname] = [r.key.slice(0, r.key.indexOf("|")), r.key.slice(r.key.indexOf("|") + 1)];
    const selected = (scope.kind === "rig" || scope.kind === "pod") && scope.loc === lk && scope.rig === rname;
    return html`<div class=${`gc-rig${selected ? " selected" : ""}`} style=${px(r)} data-graph-node=${`rig:${r.key}`}><a class="gc-righead" href=${agentsLink({ scope: scopeKey.rig(lk, rname), view: "graph" })}><span class="gc-icon">${graphIcon("rig")}</span><b>${r.name}</b><span class="gc-meta">${
      r.pods.reduce((/** @type {number} */ n, /** @type {any} */ p) => n + p.nodes.length + p.more, r.lead ? 1 : 0)}</span>${selected ? html`<span class="gc-seltag">${VWORDS.selected}</span>` : nothing}</a></div>`; };
  const pods = (/** @type {any} */ r) => { const lk = r.key.slice(0, r.key.indexOf("|")), rname = r.key.slice(r.key.indexOf("|") + 1);
    return r.pods.map((/** @type {any} */ p) => html`${p.name ? html`<a class="gc-pod" style=${px({ x: p.x + 16, y: p.y })} href=${agentsLink({ scope: scopeKey.pod(lk, rname, p.name), view: "graph" })}>${p.name}</a>` : nothing}${
      p.nodes.map((/** @type {any} */ n) => node(n))}${p.more ? html`<a class="gc-more" style=${px({ x: p.x, y: p.nodes[p.nodes.length - 1].y + 38, w: p.w })} href=${agentsLink({ scope: p.name ? scopeKey.pod(lk, rname, p.name) : scopeKey.rig(lk, rname), view: "table" })}>${LWORDS.more(p.more)}</a>` : nothing}`); };
  return html`<div class="gc-canvas v2-graph" tabindex="0" role="group" aria-label=${VWORDS.graphLabel} data-graph><div class="gc-stage"><div class="gc-content" style=${`width:${Math.ceil(lay.w)}px;height:${Math.ceil(lay.h)}px`} data-w=${Math.ceil(lay.w)} data-h=${Math.ceil(lay.h)}>${
    // Painted in order: the regions, the rig boxes, the lines, then the pods' labels and the agents on top.
    lay.regions.map(region)}${lay.regions.map((/** @type {any} */ g) => g.rigs.map(rig))}<svg class="gc-edges" width=${Math.ceil(lay.w)} height=${Math.ceil(lay.h)} aria-hidden="true"><path d=${lay.edges.join("")}></path></svg>${
    lay.regions.map((/** @type {any} */ g) => html`${g.rigs.map((/** @type {any} */ r) => html`${r.lead ? node(r.lead, true) : nothing}${pods(r)}`)}${g.loose.map((/** @type {any} */ n) => node(n))}`)}</div></div>
    <div class="gc-ctl gc-zoom" role="group" aria-label=${VWORDS.zoom}><button type="button" data-gc-zoom="in" aria-label=${VWORDS.zoomIn}>${graphIcon("add")}</button><button type="button" data-gc-zoom="out" aria-label=${VWORDS.zoomOut}>${graphIcon("less")}</button><output data-gc-zoom-label>100%</output><button type="button" data-gc-zoom="fit">${VWORDS.fit}</button></div></div>
    <div class="gc-legend"><span><span class="gc-leadkey"></span>${VWORDS.lead}</span><span>${dotOf("working")}${dotOf("waiting")}${dotOf("stuck")}${dotOf("idle")}${dotOf("unknown")}${dotOf("offline")} ${VWORDS.legendStates}</span><span class="gc-hint">${VWORDS.graphHint}</span></div>`;
}

/** The view switch and, for Cards, the size switch, as links (the address says what's shown). */
function switches(/** @type {string} */ scope, /** @type {string} */ view, /** @type {string} */ size) {
  return html`${view === "cards" ? segmented(VWORDS.sizes, SIZES, size, (k) => agentsLink({ scope, view: "cards", size: k })) : nothing}${segmented(VWORDS.views, VIEWS, view, (k) => agentsLink({ scope, view: k, size: k === "cards" ? size : "" }))}`;
}
function chips(/** @type {import("./locations.mjs").Row[]} */ rows, /** @type {string} */ filter, /** @type {(f: string) => void} */ pick) {
  // The five always show, so the row keeps its shape and "0 working now" is said; a 0 chip is greyed and
  // can't be picked (unless it's the one already picked). Stuck shows only when something is stuck.
  const n = (/** @type {string} */ f) => rows.filter((r) => inFilter(r, f)).length;
  return html`<div class="or-chip-row v2-chips" role="group" aria-label=${VWORDS.show}>${FILTERS.filter((f) => (f !== "stuck" && f !== "other") || n(f) > 0 || filter === f).map((f) => {
    const zero = f !== "all" && n(f) === 0 && filter !== f;
    return html`<button class="or-chip ${zero ? "" : f === "needs" ? "warn" : f === "stuck" ? "bad" : ""}${zero ? " v2-chip-zero" : ""}" type="button" data-filter=${f} aria-pressed=${String(filter === f)} ?disabled=${zero} @click=${() => pick(f)}>${FILTER_WORDS[f]} <span class="or-chip-count">${n(f)}</span></button>`;
  })}</div>`;
}

// ---- a location's live CPU, memory and storage (Core's /api/ps/resources through /api/places/resources) ----
export const RWORDS = Object.freeze({
  reading: "Reading…", measuring: "Measuring…", notReported: "Not reported",
  notSince: (/** @type {string} */ t) => `Not reported since ${t}`,
  ofCpus: (/** @type {number} */ n) => `of ${n} CPU${n === 1 ? "" : "s"}`,
  inUse: (/** @type {string} */ total) => `of ${total} in use`, used: (/** @type {string} */ total) => `of ${total} used`,
  mac: "On a Mac this includes memory the system can free.",
  home: "OpenRig's home", database: "Database",
  older: "Not reported. Update OpenRig on this machine to see it.",
  whileOpen: "while this page was open",
});
/** Bytes as people read a disk or memory size: "11.2 GB", "16 GB", "512 GB", "1.8 TB" (1024-based, as the system's own tools). */
export function sizeWords(/** @type {number} */ b) {
  const gb = b / 1024 ** 3, tb = gb / 1024, one = (/** @type {number} */ v) => { const r = Math.round(v * 10) / 10; return Number.isInteger(r) ? String(r) : r.toFixed(1); };
  return tb >= 1 ? `${one(tb)} TB` : gb >= 100 ? `${Math.round(gb)} GB` : `${one(gb)} GB`;
}
/** A reading's time as the idle words write it: the clock today, else the date ("3 Dec"). */
const whenWords = (/** @type {string} */ iso) => { const d = new Date(iso); return d.toDateString() === new Date().toDateString() ? hhmm(iso) : dayMonth(d); };
const tile = (/** @type {string} */ label, /** @type {any} */ value, /** @type {any} */ sub = nothing, /** @type {any} */ extra = nothing, /** @type {string} */ span = VWORDS.live) =>
  html`<div class="or-metric plain" data-metric=${label}><div class="or-metric-head">${label}<span class="or-metric-span">${span}</span></div><div class="or-metric-figure"><span class="or-metric-value">${value}</span>${sub === nothing ? nothing : html`<span class="or-metric-sub">${sub}</span>`}</div>${extra}</div>`;
// No figure, so nothing is live: no "live" over "Not reported" (a kept read, a machine that didn't answer, one still reading).
const noFigure = (/** @type {string} */ label, /** @type {string} */ words, /** @type {string} */ span = "") =>
  html`<div class="or-metric unreported" data-metric=${label} data-reported="false"><div class="or-metric-head">${label}${span ? html`<span class="or-metric-span">${span}</span>` : nothing}</div><div class="or-metric-figure"><span class="or-metric-none">${words}</span></div></div>`;
/**
 * The three tiles for a machine location, from the page's read (undefined: reading; { ok: false }: it didn't answer; { ok, resources }).
 * Null is never shown as 0. samples: the CPU percents Studio kept while this page was open (the sparkline, only with two or more).
 * @param {any} st @param {number[]} [samples]
 */
export function resourceTiles(st, samples = []) {
  if (!st) return [VWORDS.cpu, VWORDS.memory, VWORDS.storage].map((l) => noFigure(l, RWORDS.reading));
  if (st.ok === false || !st.resources) return [VWORDS.cpu, VWORDS.memory, VWORDS.storage].map((l) => noFigure(l, RWORDS.notReported));
  const r = st.resources;
  if (!r.reported) return [html`<div class="or-metric unreported v2-older" data-metric="resources" data-reported="false"><div class="or-metric-head">${VWORDS.cpu}, ${VWORDS.memory.toLowerCase()} and ${VWORDS.storage.toLowerCase()}</div><div class="or-metric-figure"><span class="or-metric-none">${RWORDS.older}</span></div></div>`];
  const c = r.cpu, m = r.memory;
  const cpu = !c ? noFigure(VWORDS.cpu, RWORDS.notReported)
    : c.percent !== null && !c.why ? tile(VWORDS.cpu, `${Math.round(c.percent)}%`, r.cpuCount ? RWORDS.ofCpus(r.cpuCount) : nothing,
      samples.length >= 2 ? trusted(sparkline(samples, { label: `${VWORDS.cpu}, ${RWORDS.whileOpen}` })) : nothing, samples.length >= 2 ? RWORDS.whileOpen : VWORDS.live)
    : noFigure(VWORDS.cpu, c.why === "first-sample-pending" ? RWORDS.measuring : c.why === "stale" && c.to ? RWORDS.notSince(whenWords(c.to)) : RWORDS.notReported);
  const mem = !m || m.why ? noFigure(VWORDS.memory, RWORDS.notReported)
    : tile(VWORDS.memory, sizeWords(m.totalBytes - m.freeBytes), RWORDS.inUse(sizeWords(m.totalBytes)), m.mac ? html`<p class="v2-tileline">${RWORDS.mac}</p>` : nothing);
  // One tile per filesystem OpenRig keeps something on; labelled only when the home and the database are on different disks. A database
  // kept in memory isn't on a disk at all, so it isn't shown.
  const disks = (r.storage ?? []).filter((/** @type {any} */ s) => s.why !== "in-memory-database");
  const label = (/** @type {any} */ s) => (disks.length > 1 ? `${VWORDS.storage} · ${s.holds.includes("openrig-home") ? RWORDS.home : RWORDS.database}` : VWORDS.storage);
  const store = disks.length ? disks.map((/** @type {any} */ s) => (s.why ? noFigure(label(s), RWORDS.notReported) : tile(label(s), sizeWords(s.totalBytes - s.availableBytes), RWORDS.used(sizeWords(s.totalBytes)))))
    : [noFigure(VWORDS.storage, RWORDS.notReported)];
  return [cpu, mem, ...store];
}
/** The page's reads of one location's resources, kept per location while Studio is open; the samples only while its page is open. */
const resourceReads = new Map();
export const RESOURCES_MS = 15_000;
/** Read a machine location's resources now and every RESOURCES_MS while its page is open and visible. @returns {any} its state */
function watchResources(/** @type {any} */ l, /** @type {any} */ ctx, /** @type {AbortSignal} */ signal, /** @type {() => void} */ redraw) {
  const key = l.key, st = resourceReads.get(key) ?? { read: undefined, samples: /** @type {number[]} */ ([]) };
  st.samples = []; resourceReads.set(key, st);   // the sparkline is this visit's only
  const path = l.kind === "here" ? "/api/places/resources/" : `/api/places/resources/${encodeURIComponent(String(key).replace(/^m:/, ""))}`;
  const once = async () => {
    if (signal.aborted || (globalThis.document && document.visibilityState !== "visible")) return;
    const r = await ctx.api(path, { signal }).catch(() => null); if (signal.aborted) return;
    st.read = r && r.ok !== false ? r : { ok: false };
    const p = st.read?.resources?.cpu?.percent; if (typeof p === "number" && !st.read.resources.cpu.why) st.samples = [...st.samples, p].slice(-40);
    redraw();
  };
  once();
  const t = setInterval(once, RESOURCES_MS); signal.addEventListener("abort", () => clearInterval(t), { once: true });
  return st;
}

/** "Agents here": how many, in how many rigs, and their states. @param {import("./locations.mjs").Row[]} rows */
export function agentsTile(rows) {
  const c = stateCounts(rows), rigs = new Set(rows.map((r) => r.rig).filter(Boolean)).size;
  const parts = [c.working ? html`<span class="v2-state working">${LWORDS.working(c.working)}</span>` : nothing, c.needs ? html`<span class="v2-state waiting">${LWORDS.needYou(c.needs)}</span>` : nothing,
    c.stuck ? html`<span class="v2-state stuck">${LWORDS.stuck(c.stuck)}</span>` : nothing, c.offline ? html`<span>${LWORDS.offline(c.offline)}</span>` : nothing, c.idle ? html`<span>${LWORDS.idle(c.idle)}</span>` : nothing].filter((x) => x !== nothing);
  return html`<div class="or-metric plain" data-metric=${VWORDS.agentsHere}><div class="or-metric-head">${VWORDS.agentsHere}</div><div class="or-metric-figure"><span class="or-metric-value">${rows.length}</span>${rigs ? html`<span class="or-metric-sub">${VWORDS.inRigs(rigs)}</span>` : nothing}</div><p class="v2-tileline">${parts.map((p, i) => html`${i ? " · " : ""}${p}`)}</p></div>`;
}

/** A location's own page. @param {import("./locations.mjs").Loc} l */
export function locationTpl(/** @type {any} */ model, l, /** @type {any} */ ctx, /** @type {{ herdr?: any, reach?: any, onRetry?: () => void, resources?: any }} */ o = {}) {
  const up = crumbsTpl([UP, { label: l.name }], true);   // a phone's way back up
  const head = (/** @type {any} */ sub, /** @type {any} */ right = nothing) => headTpl({ crumbs: up, kicker: LWORDS.location, ic: locIcon(l), title: html`${l.name}${l.sub && l.kind !== "rig" ? html`<span class="v2-titlesub"> · ${l.sub}</span>` : nothing}`, sub, right });
  if (l.kind === "rig") {
    const r = o.reach ?? reached.get(l.reach?.id ?? "");
    const addresses = Array.isArray(l.reach?.addresses) ? l.reach.addresses : [];
    const panel = !r || r.state === "checking" ? html`<p class="v2-sub" role="status">${VWORDS.checking}</p>`
      : r.state === "reachable" ? html`<p><a class="or-btn" href=${r.url}>${VWORDS.openThere(l.name)}</a></p>`
      : r.state === "open-to-check" ? html`<p><a class="or-btn" href=${r.url} target="_blank" rel="noopener">${VWORDS.openThere(l.name)}</a></p>`
      : r.state === "blocked" ? html`<div class="or-notice warn band" role="status"><p>${BLOCKED_PANEL}</p><button class="or-btn small" type="button" data-reach-retry @click=${() => o.onRetry?.()}>${TRY_AGAIN}</button></div>`
      : r.state === "not-allowed" ? html`<div class="or-notice band" role="status"><p>${NOT_ALLOWED_PANEL}</p><button class="or-btn small" type="button" data-reach-retry @click=${() => o.onRetry?.()}>${TRY_AGAIN}</button></div>`
      : r.state === "older" ? html`<div class="or-notice band" role="status"><p>${OLDER_CORE}</p></div>`
      : html`<div class="or-notice band" role="status"><p>${notReachablePanel(l.name)}</p></div>${addresses.length ? html`<p class="v2-sub">${ADDRESSES_LINE} ${addresses.map((/** @type {any} */ a) => html`<button class="or-ref" type="button" data-copy=${a.url} aria-label=${`Copy ${a.url}`}>${a.url} ${trusted(icon("copy", { size: 11 }))}</button> `)}</p>` : nothing}`;
    return html`<div class="v2-page" data-location=${l.key}>${headTpl({ crumbs: up, kicker: LWORDS.location, ic: locIcon(l), title: html`${l.name}<span class="v2-titlesub"> · ${reachWords(r && r.state !== "reachable" ? r : null, l.theirs === true)}</span>` })}${panel}</div>`;
  }
  // A machine of the network this Studio can't read yet: what the network knows of its agents, said plainly, and its agents to talk to through
  // the network (never its terminals, resources or a count from a read that didn't happen).
  if (l.unrouted) return html`<div class="v2-page" data-location=${l.key} data-network-only>${head(html`<span class="or-status v2-state"><span class="or-dot unknown"></span>${LWORDS.seenThrough}</span>`)}<p class="v2-sub">${
    l.rows.length ? LWORDS.networkOnly(l.name) : LWORDS.networkOnlyNone(l.name)}</p>${l.rows.length ? html`<section class="v2-section">${secHead(html`<b>${VWORDS.agentsHere}</b>`, LWORDS.agents(l.rows.length))}${gridTpl(l.rows, ctx, () => l.name, "default")}</section>` : nothing}</div>`;
  const machine = l.kind === "here" || l.kind === "machine";
  const status = l.kind === "here" ? html`<span class="or-status v2-state working"><span class="or-dot working"></span>${VWORDS.running}</span> · ${LWORDS.agents(l.rows.length)}`
    : l.readAt ? html`<span class="or-status v2-state"><span class="or-dot unknown"></span>${VWORDS.lastSeenAt(hhmm(l.readAt))}</span>`
    // A machine that dials in and isn't connected (refused, or never connected) isn't "Running" (the header used to say both).
    : l.link === "refused" || l.link === "never-connected" || l.link === "down" ? html`<span class="or-status v2-state" data-link-state=${l.link}><span class="or-dot idle"></span>${VWORDS.notConnected}</span>`
    // Its read failed with nothing read before: not "Running · 0 agents" (a count from a failed read); the notice below says the rest.
    : l.unreachable ? html`<span class="or-status v2-state" data-unreachable><span class="or-dot unknown"></span>${LWORDS.notReachable}</span>` : machine ? html`<span class="or-status v2-state working"><span class="or-dot working"></span>${VWORDS.running}</span> · ${LWORDS.agents(l.rows.length)}` : LWORDS.agents(l.rows.length);
  const rigs = machine ? rigsOf(l.rows, ctx.lead) : [];
  const rigTable = rigs.length ? html`<section class="v2-panel v2-rigs"><h2 class="v2-panelh">${VWORDS.rigs}</h2><div class="or-table-wrap"><table class="or-table dense"><tbody>${rigs.map((g) => {
    const c = stateCounts(g.rows), lead = g.rows.find((r) => r.id === ctx.lead) ?? g.rows.find((r) => r.pod === "lead");
    return html`<tr><td><span class="v2-who">${treeIcon("rig")}<a class="or-row-link" href=${agentsLink({ scope: scopeKey.rig(l.key, g.rig) })}><b>${rigName(g.rig, l) || "—"}</b></a>${lead ? html`<span class="v2-dim">· ${lead.name}</span>` : nothing}</span></td><td class="v2-dim">${LWORDS.agents(g.rows.length)} · ${LWORDS.working(c.working)}</td><td>${c.needs ? html`<span class="v2-state waiting">${LWORDS.needYou(c.needs)}</span>` : c.stuck ? html`<span class="v2-state stuck">${LWORDS.stuck(c.stuck)}</span>` : nothing}</td></tr>`;
  })}</tbody></table></div></section>` : nothing;
  const byKey = new Map(model.locations.map((/** @type {any} */ x) => [x.key, x]));
  const sched = l.kind === "here" ? scheduleLine({ zone: ctx.teamZone ?? null, hosted: hereSubOf(ctx) === LWORDS.hosted, change: ctx.cloud?.addHosted ?? "" }) : null;
  return html`<div class="v2-page" data-location=${l.key}>${head(status, o.herdr ?? nothing)}${sched ? html`<p class="v2-sub" data-team-tz>${sched.text}${sched.change ? html` <a class="or-link" href=${sched.change}>Change</a>` : nothing}</p>` : nothing}${l.readAt ? html`<div class="or-notice stale band" role="status"><p>${LWORDS.staleNote(l.name, hhmm(l.readAt))}</p></div>` : l.why ? html`<div class="or-notice warn band" role="status"><p>${l.why}</p></div>` : nothing}${
    machine && !(l.unreachable && !l.readAt) ? html`<div class="or-metrics v2-metrics">${l.readAt ? [VWORDS.cpu, VWORDS.memory, VWORDS.storage].map((x) => noFigure(x, RWORDS.notReported)) : resourceTiles(o.resources?.read, o.resources?.samples)}${agentsTile(l.rows)}</div>` : nothing}${
    rigTable}${l.rows.length ? html`<section class="v2-section">${secHead(html`<b>${VWORDS.agentsHere}</b>`, LWORDS.agents(l.rows.length))}${gridTpl(l.rows, ctx, (r) => byKey.get(r.loc)?.name ?? "", "default")}</section>` : l.why ? nothing : html`<p class="v2-none">${VWORDS.none}</p>`}${
    // Forget (link.mjs forgetSlot): a linked machine only, filled once after the draw.
    l.kind === "machine" ? html`<div data-forget-machine></div>` : nothing}</div>`;
}

// ---- Herdr's "Open all terminals", for this machine's location and a rig on it --------------------------------------------------
async function herdrAt(/** @type {any} */ ctx, /** @type {AbortSignal} */ signal) {
  const h = await ctx.api("/api/studio/terminal/herdr", { signal }).catch(() => null);
  // The Herdr app on this Studio: the terminals open here, in Studio.
  if (h?.app === true) return "app";
  if (h?.herdr === "desktop") return "desktop";
  if (h?.herdr === "forwarded" && (await ctx.api("/api/studio/place", { signal }).catch(() => null))?.team === "/team/") return "forwarded";
  return null;
}
function herdrButton(/** @type {any} */ ctx, /** @type {string | null} */ at, /** @type {string} */ rig, /** @type {{ busy: boolean, said: string }} */ st, /** @type {() => void} */ redraw, /** @type {AbortSignal} */ signal) {
  if (!at) return nothing;
  if (at === "app") return html`<a class="or-btn small" href=${herdrAppHref(rig)} title=${HERDR_APP_TIP}>${HERDR_LABEL}</a>`;
  if (at === "forwarded") return rig ? nothing : html`<a class="or-btn small" href="/team/" target="_blank" rel="noopener" title=${HERDR_TIP}>${HERDR_LABEL} ↗</a>`;
  const where = ctx.workspace || "this computer";
  const go = async () => {
    st.busy = true; st.said = ""; redraw();
    const r = await ctx.api("/api/studio/terminal/open-all", { method: "POST", body: rig ? { rig } : {} }).catch(() => null);
    st.busy = false; if (signal.aborted) return;
    st.said = r?.ok ? (r.absent > 0 ? HERDR_OPENED_SOME(where) : HERDR_OPENED(where)) : r?.kind === "herdr_down" ? HERDR_DOWN(where) : herdrFailed(r?.why); redraw();
  };
  return html`${st.said ? html`<span class="v2-dim" role="status">${st.said}</span>` : nothing}<button class="or-btn small" type="button" title=${HERDR_DESKTOP_TIP(where)} ?disabled=${st.busy} aria-busy=${st.busy ? "true" : "false"} @click=${go}>${HERDR_LABEL} ↗</button>`;
}

// ---- what each agent says: the latest read (this machine's agents only), on screen first, every SAY_MS while the page shows --------------
export const SAY_MS = 15_000, SAY_MAX = 24;
/** How often the list asks again while an agent still shows Claude's login banner. */
export const SIGNIN_ASK_MS = 60_000;
/** Whether the list should ask the host to start or wake the agents still showing Claude's login banner (the same after-sign-in Sign-ins
 *  asks), so the line clears by itself once Claude is signed in, wherever the sign-in happened: only while a row says it, at most
 *  once a SIGNIN_ASK_MS, and never again on this page once the host refused (a viewer who doesn't sign this machine's agents in). The host
 *  does nothing until Claude is signed in, and starts or wakes each agent once per sign-in.
 *  @param {(string | undefined)[]} says @param {{ at: number, refused: boolean }} st */
export function signinAskDue(says, st, now = Date.now()) {
  return !st.refused && now - st.at >= SIGNIN_ASK_MS && says.some((s) => s === EWORDS.signinWait);
}
async function readLatest(/** @type {any} */ ctx, /** @type {AbortSignal} */ signal, /** @type {any} */ d, /** @type {string[]} */ ids) {
  if (!ids.length || signal.aborted) return false;
  const r = await ctx.api(`/api/studio/agents/latest?ids=${ids.map(encodeURIComponent).join(",")}&c=${ids.map((id) => encodeURIComponent(cursors.get(id) ?? "")).join(",")}`, { signal }).catch(() => null);
  if (signal.aborted || !r || !Array.isArray(r.agents)) return false;
  let moved = false;
  const agents = d.roster?.agents ?? [];
  for (const x of r.agents) {
    const a = agents.find((/** @type {any} */ y) => y.id === x.id); if (!a || x.gone) continue;
    for (const k of ["state", "activity", "lastActivity"]) {
      const v = x[k]; if (v === undefined) continue;
      if (k === "state" ? a.state !== v : a.about?.[k] !== v) { if (k === "state") a.state = v; else { a.about = { ...(a.about ?? {}), [k]: v }; } moved = true; }
    }
    const c = x.chat ?? {}; if (c.cursor) cursors.set(x.id, c.cursor);
    if (c.changed && Array.isArray(c.messages)) { const s = saysOf(c.messages), was = said.get(x.id); if (was?.says !== s.says || JSON.stringify(was?.log) !== JSON.stringify(s.log)) { said.set(x.id, s); moved = true; } }
  }
  return moved;
}

/** The Agents page's main area for every scope (All agents, Pinned, a location, a rig, a pod). */
export async function agentsMain(/** @type {HTMLElement} */ el, /** @type {any} */ route, /** @type {any} */ ctx, /** @type {AbortSignal} */ signal) {
  const d = dataOf(ctx), store = ctx.store ?? { get: (/** @type {any} */ _k, /** @type {any} */ v) => v, set() {} };
  const scopeS = String(route.in ?? ""), scope = parseScope(scopeS);
  // The view and the card size: the address's, else the last chosen here (Cards and Default first).
  const view = VIEWS.includes(route.view) ? route.view : VIEWS.includes(store.get("view", "")) ? store.get("view", "") : "cards";
  const size = SIZES.includes(route.size) ? route.size : SIZES.includes(store.get("size", "")) ? store.get("size", "") : "default";
  if (VIEWS.includes(route.view)) store.set("view", route.view);
  if (SIZES.includes(route.size)) store.set("size", route.size);
  let filter = FILTERS.includes(store.get("filter", "all")) ? store.get("filter", "all") : "all";
  const pick = (/** @type {string} */ f) => { filter = f; store.set("filter", f); draw(); };
  const herdr = { at: /** @type {string | null} */ (null), st: { busy: false, said: "" } };
  const root = mount(el);
  let enteredComputer = false;
  const watching = new Map();   // the locations whose resources this view reads
  ctx.live?.();   // this view keeps itself current (the latest read below); the shell never redraws it under the person
  const draw = () => {
    if (signal.aborted) return;
    const model = modelOf(ctx, d), pins = pinsOf(ctx);
    // Loading until this machine's roster AND the other machines' agents have answered: a primary machine runs no seats of its own, so its
    // roster answers first and empty, and the machines must never read as "0 agents" or "No agents yet" while its machines are still being read.
    // Once the machine list is in, each machine draws as it answers; the page stays Loading only while nothing at all is listed yet.
    const loading = !d.roster || d.others === null || (!model.rows.length && d.others.some((/** @type {any} */ o) => o?.pending));
    if (scope.kind === "loc") {
      const l = model.locations.find((x) => x.key === scope.loc);
      if (!l) { render(loading ? trusted(waiting(VWORDS.reading)) : html`<div class="v2-page"><p class="v2-none">${LWORDS.noMatch}</p><p><a class="or-link" href=${agentsLink()}>${LWORDS.allAgents}</a></p></div>`, root); return; }
      // Its live CPU, memory and storage: read while this page is open (a machine Studio reaches now; one only last seen isn't read, nor a
      // network-only one, which has no route and shows no tiles).
      if ((l.kind === "here" || l.kind === "machine") && !l.readAt && !l.unrouted && !watching.has(l.key)) watching.set(l.key, watchResources(l, ctx, signal, draw));
      render(locationTpl(model, l, ctx, { herdr: l.kind === "here" ? herdrButton(ctx, herdr.at, "", herdr.st, draw, signal) : nothing, onRetry: () => openComputer(l, { signal }), resources: watching.get(l.key) }), root);
      if (l.kind === "machine" && typeof el.querySelector === "function") forgetSlot(/** @type {HTMLElement | null} */ (el.querySelector("[data-forget-machine]")), l.key.replace(/^m:/, ""), l.name, ctx, signal, () => { forgetMachines(); setTimeout(() => { if (!signal.aborted) ctx.go(agentsLink()); }, 1500); }, typeof l.link === "string").catch(() => {});
      if (l.reach && !enteredComputer) {
        enteredComputer = true;
        openComputer(l, { signal });   // an explicit click may prompt, then opens only the computer that proved its identity
      }
      if (typeof el.querySelector === "function" && !el.dataset?.copyWired) { el.dataset.copyWired = "1"; installCopy(el); }
      return;
    }
    const all = rowsIn(model, scope, pins), rows = all.filter((r) => inFilter(r, filter));
    const loc = scope.kind === "rig" || scope.kind === "pod" ? model.locations.find((x) => x.key === scope.loc) : null;
    const c = stateCounts(all);
    const title = scope.kind === "all" ? LWORDS.allAgents : scope.kind === "pinned" ? LWORDS.pinned : scope.kind === "rig" ? rigName(scope.rig ?? "", loc) || "—" : scope.pod || "—";
    // Every location the sidebar lists counts, even one with no agents yet ("0 locations" beside a listed one).
    const sub = loading && !all.length ? "" : scope.kind === "all" ? LWORDS.allSub(all.length, model.locations.length, c.working)
      : scope.kind === "pinned" ? LWORDS.agents(all.length)
      : html`${scope.kind === "rig" ? `${LWORDS.pods(new Set(all.map((r) => r.pod)).size)} · ` : ""}${LWORDS.seats(all.length)} · ${LWORDS.working(c.working)}${c.needs ? html` · <span class="v2-state waiting">${LWORDS.needYou(c.needs)}</span>` : nothing}${c.stuck ? html` · <span class="v2-state stuck">${LWORDS.stuck(c.stuck)}</span>` : nothing}${c.offline ? ` · ${LWORDS.offline(c.offline)}` : ""}`;
    const crumbs = scope.kind === "pinned" ? crumbsTpl([UP, { label: LWORDS.pinned }], true) : loc ? crumbsTpl([UP, { label: `${loc.name}${loc.sub ? ` · ${loc.sub}` : ""}`, href: agentsLink({ scope: scopeKey.loc(loc.key) }) },
      ...(scope.kind === "pod" ? [{ label: rigName(scope.rig ?? "", loc) || "—", href: agentsLink({ scope: scopeKey.rig(scope.loc, scope.rig ?? "") }) }] : []), { label: scope.kind === "rig" ? LWORDS.rig : LWORDS.pod }]) : nothing;
    const content = loading && !all.length ? trusted(waiting(VWORDS.reading)) : scope.kind === "all" && !all.length ? html`<p class="v2-none">${VWORDS.noneYet(model.locations.length === 1 ? model.locations[0].name : "")}</p>` : view === "table" ? tableTpl(model, rows, scope, ctx) : view === "graph" ? graphTpl(model, rows, scope, ctx, filter === "all") : cardsTpl(model, rows, scope, ctx, size, filter === "all");
    const herdrHere = loc?.kind === "here" && scope.kind === "rig" ? herdrButton(ctx, herdr.at, scope.rig ?? "", herdr.st, draw, signal) : nothing;
    // A phone has no sidebar: one level of collapsed rows, then this level's cards. All agents: Pinned and the Locations;
    // a rig: its pods. Each row is an address, so Back goes up a level.
    const drill = scope.kind === "all" ? drillTpl(drillTop(model, pins, onMachinePage(ctx)))
      : scope.kind === "rig" && loc ? drillTpl(podsOf(all, ctx.lead).filter((p) => p.pod).map((p) => ({ key: `p:${p.pod}`, ic: treeIcon("pod"), label: html`<b>${p.pod}</b>`,
        count: p.rows.length, dot: worstOf(p.rows), href: agentsLink({ scope: scopeKey.pod(loc.key, scope.rig ?? "", p.pod) }) }))) : nothing;
    const fa = scope.kind === "all" && !(loading && !all.length) ? firstAction(model, typeof ctx.lead === "string" ? ctx.lead : null) : null;
    // The one first action sits with the page's controls as a button (under the title it read as a stray link, the top jumbled).
    const bare = (/** @type {string} */ w) => w.replace(/\s*→$/, "");
    const first = !fa ? nothing : fa.kind === "talk" ? html`<a class="or-btn small v2-firstbtn" data-first-action href=${agentHref(ctx, fa.id)}>${bare(LWORDS.talkTo(fa.name, fa.team, fa.rig))}</a>`
      : html`<a class="or-btn small v2-firstbtn" data-first-action href=${agentHref(ctx, "add-machine")}>${trusted(icon("add", { size: 14 }))}${bare(LWORDS.addFirstTeam).replace(/ to get started$/, "")}</a>`;
    render(html`<div class="v2-page" data-scope=${scopeS || "all"} data-view=${view}>${headTpl({ crumbs, ic: scope.kind === "rig" ? treeIcon("rig") : nothing, title, sub, right: html`${first}${herdrHere}${switches(scopeS, view, size)}` })}${
      drill}${all.length ? chips(all, filter, pick) : nothing}${content}</div>`, root);
    // The kit's graph: its zoom (and its lines, when there are any), once per canvas; a redraw keeps the canvas, a new view makes a new one.
    const g = /** @type {any} */ (el.querySelector?.(".or-graph") ?? null);
    if (g && !g.__orGraph) { const undo = installGraph(g); signal.addEventListener("abort", undo, { once: true }); }
    const gc = /** @type {any} */ (el.querySelector?.(".gc-canvas") ?? null);
    if (gc && !gc.__gc) { const undo = installCanvas(gc); signal.addEventListener("abort", undo, { once: true }); }
  };
  listeners.add(draw); signal.addEventListener("abort", () => listeners.delete(draw), { once: true });
  draw();
  await d.rosterP; if (signal.aborted) return;
  draw();
  herdrAt(ctx, signal).then((at) => { herdr.at = at; draw(); });
  // What they say: this machine's agents in view (needs-first, then the order shown), 24 at a time, now and every SAY_MS while visible.
  const ids = () => { const m = modelOf(ctx, d), r = rowsIn(m, scope, pinsOf(ctx)).filter((x) => x.loc === "here"); const now = Date.now(); return [...r.filter((x) => needsLook(x, now)), ...r.filter((x) => !needsLook(x, now))].slice(0, SAY_MAX).map((x) => x.id); };
  // The roster too, at most every ROSTER_AGAIN_MS: a team launched while the page was open shows within two ticks
  // (otherwise its agents would be missing until a reload). The host answers its kept copy at once and reads behind, so this costs Core
  // at most one roster read per tick.
  const ask = { at: 0, refused: false };
  const askSignin = async () => {
    if (!signinAskDue([...said.values()].map((s) => s?.says), ask)) return;
    ask.at = Date.now();
    const r = await Promise.resolve(ctx.api("/api/studio/agents/after-sign-in", { method: "POST", body: { provider: "claude" }, signal })).catch(() => null);
    if (signal.aborted || !r) return;
    if (r.ok === false) { ask.refused = true; return; }
    // Something was started or woken: every open tab re-reads, and this list reads its roster now.
    if ((Array.isArray(r.relaunched) && r.relaunched.length) || (Array.isArray(r.woke) && r.woke.some((/** @type {any} */ x) => x?.sent))) { announceSignIn("claude"); rereadAll(true); }
  };
  const tick = async () => { if (!globalThis.document || document.visibilityState === "visible") { rereadAll(false); if (await readLatest(ctx, signal, d, ids())) draw(); void askSignin(); } };
  await tick();
  let timer = /** @type {any} */ (null);
  const loop = () => { timer = setTimeout(async () => { await tick(); if (!signal.aborted) loop(); }, SAY_MS); };
  if (!signal.aborted) loop();
  signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
}

/** openrig.ai's way back to this page: &back=<this page's address>, only from an address openrig.ai can send the person back to, this
 *  Studio on loopback (http://127.0.0.1 or http://localhost) or a hosted https Studio; never a tailnet name (*.ts.net). "" otherwise.
 *  @param {string | undefined} at this page's address */
export function backParam(at) {
  let u; try { u = new URL(String(at ?? "")); } catch { return ""; }
  const loopback = u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost");
  const hosted = u.protocol === "https:" && !/(^|\.)ts\.net\.?$/i.test(u.hostname);
  return loopback || hosted ? `&back=${encodeURIComponent(`${u.origin}${u.pathname}${u.search}`)}` : "";
}
/** openrig.ai's three Add pages for this Studio's network (ctx.cloud's site and net), or null without either.
 *  @param {Record<string, string> | null | undefined} cloud @param {string | undefined} at this page's address */
export function addLinks(cloud, at) {
  const site = cloud?.site ?? "", net = cloud?.net ?? "";
  if (!site || !net) return null;
  const n = encodeURIComponent(net), back = backParam(at);
  return { rig: `${site}/account?n=${n}&connect=rig${back}`, chat: `${site}/account?n=${n}&connect=add${back}`, hosted: `${site}/account/add-machines?n=${n}${back}` };
}
/** What this Studio can do for anyone admitted: whether this machine's OpenRig answered the link place (its link requests, Core's), and so
 *  whether this Studio can connect a computer itself (self); otherwise Connect a computer opens openrig.ai's way.
 *  @param {any} ctx @param {any} who the link place's /requests answer @param {string | undefined} at this page's address */
export function addState(ctx, who, at) {
  // The link place answers ok:false when Core didn't give its link requests (or the read itself failed); a 4xx (an older Studio host with
  // no link place) isn't a machine that stopped answering.
  const notAnswering = !!who && who.ok === false && !(who.status >= 400 && who.status < 500);
  const answered = !!who && who.ok !== false;
  // An older Core can't link from Studio; its lead still adds a computer by address (rig host add).
  const self = answered && (who.older !== true || !!ctx?.lead);
  return { self, notAnswering, machine: hereName(ctx), links: addLinks(ctx?.cloud, at) };
}
/** Add a location's choices, as three cards (the list read as a placeholder and two rows looked like dead buttons). Each card is
 *  its icon, its name and one line, and says what a click does: "Set it up here →", "Continue on openrig.ai ↗", or, while this machine is
 *  still answering, a waiting mark. The whole card is the link. A way that needs a network this Studio isn't in looks unavailable, says so on
 *  the card, and the line under the cards says what to do.
 *  @param {ReturnType<typeof addState> | null} s null while this machine hasn't answered yet @param {string} computerHref this Studio's own step
 *  @param {{ links?: any } } [early] openrig.ai's links before this machine answers */
export function addChoicesTpl(s, computerHref, early = {}) {
  const l = s ? s.links : early.links ?? null;
  /** @type {{ key: string, ic: string, name: string, what: string, href: string, out: boolean, busy?: boolean }[]} */
  const rows = [];
  rows.push(!s ? { key: "computer", ic: "computer", name: VWORDS.addComputer, what: VWORDS.addComputerWhat, href: "", out: false, busy: true }
    : s.self ? { key: "computer", ic: "computer", name: VWORDS.addComputer, what: VWORDS.addComputerWhat, href: computerHref, out: false }
    : { key: "computer", ic: "computer", name: VWORDS.addComputer, what: VWORDS.addComputerWhat, href: l?.rig ?? "", out: true });
  rows.push({ key: "chat", ic: "chat", name: VWORDS.addChat, what: VWORDS.addChatWhat, href: l?.chat ?? "", out: true });
  rows.push({ key: "hosted", ic: "hosts", name: VWORDS.addHosted, what: VWORDS.addHostedWhat, href: l?.hosted ?? "", out: true });
  const act = (/** @type {typeof rows[number]} */ c) => (c.busy ? html`<span class="ad-act">${trusted(waiting(VWORDS.addChecking))}</span>`
    : c.href ? html`<span class="ad-act" aria-hidden="true">${c.out ? `${VWORDS.addThere} ↗` : `${VWORDS.addHere} →`}</span>`
    : html`<span class="ad-act ad-off">${VWORDS.addNeedsNetwork}</span>`);
  const card = (/** @type {typeof rows[number]} */ c) => html`<div class=${`ad-card${c.href ? "" : c.busy ? " ad-busy" : " ad-dis"}`} data-add-choice=${c.key} aria-disabled=${c.href || c.busy ? nothing : "true"}><span class="ad-ic" aria-hidden="true">${trusted(icon(c.ic, { size: 20 }))}</span>${
    c.href ? html`<a class="or-row-link" href=${c.href} target=${c.out ? "_blank" : nothing} rel=${c.out ? "noopener" : nothing}><b>${c.name}</b></a>` : html`<b>${c.name}</b>`}<span class="sub">${c.what}</span>${act(c)}</div>`;   // the ↗ is said once, on the action
  return html`<section class="ad-wrap" data-add-choices ?data-ready=${!!s}>${
    s?.notAnswering ? html`<p class="v2a-note" role="status" data-not-answering>${VWORDS.notAnswering(s.machine)}${
      l ? html`, or <a class="or-link" href=${l.rig} target="_blank" rel="noopener">${VWORDS.addFromSite}</a>` : "."}</p>` : nothing}<div class="ad-cards">${rows.map(card)}</div>${
    rows.some((c) => c.out && !c.href) ? html`<p class="v2a-note" role="status" data-add-no-network>${VWORDS.addNoNetwork}</p>` : nothing}</section>`;
}

/** "Add a location": where the next agents run. Connect a computer you run (this Studio's own flow, a step of its own, where it can do it;
 *  else openrig.ai's), Connect a chat app and Add a Hosted machine (openrig.ai). A Studio asking to link THIS machine shows its confirm first. */
export async function addLocationView(/** @type {HTMLElement} */ el, /** @type {any} */ route, /** @type {any} */ ctx, /** @type {AbortSignal} */ signal) {
  const root = mount(el);
  if (route.tab === "computer") {
    render(html`<div class="v2-page" data-add-location data-add-computer>${headTpl({ crumbs: crumbsTpl([{ label: VWORDS.addTitle, href: ctx.href({ agent: "add-machine" }) }, { label: VWORDS.addComputer }]),
      title: VWORDS.addComputer })}<div data-own-rig></div></div>`, root);
    const own = /** @type {HTMLElement | null} */ (el.querySelector?.("[data-own-rig]") ?? null);
    if (own) return addMachineView(own, route, ctx, signal);
    return;
  }
  /** @type {any} */ let who;
  const at = globalThis.location?.href;
  // openrig.ai's site and network come with the chooser's list, which may answer after this draws: drawn again then.
  const draw = () => { if (signal.aborted) return;
    // The cards draw at once; only Connect a computer waits on this machine's answer (it could take ~10 s, and the page stood blank).
    render(html`<div class="v2-page" data-add-location>${headTpl({ title: VWORDS.addTitle, sub: VWORDS.addLede })}<div data-link-incoming></div>${
      addChoicesTpl(who === undefined ? null : addState(ctx, who, at), ctx.href({ agent: "add-machine", tab: "computer" }), { links: addLinks(ctx?.cloud, at) })}</div>`, root); };
  listeners.add(draw); signal.addEventListener("abort", () => listeners.delete(draw), { once: true });
  draw();
  // A Studio asking to link THIS machine: its confirm first (link.mjs).
  const incoming = /** @type {HTMLElement | null} */ (el.querySelector?.("[data-link-incoming]") ?? null);
  if (incoming) incomingLinks(incoming, ctx, signal).catch(() => {});
  who = await Promise.resolve(ctx.api("/api/places/link/requests", { signal })).catch(() => ({ ok: false }));
  draw();
}
