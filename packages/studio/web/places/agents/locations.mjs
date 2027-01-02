// @ts-check
// Agents: the one model behind the sidebar tree, the Cards, Table and Graph views and a location's own page.
// Pure: no DOM and no reads. The driver (views.mjs) hands it what this Studio already reads: its own roster (/api/studio/agents), its other
// machines' agents (/api/places/machines/), the network's agents (/api/studio/network) and Needs you's items.
//
// Locations: this machine, each other machine, then the
// network locations "Chat agents", "Coding agents", "Personal agents", "Other computers" and "Other agents", each only when it has agents. Under a machine: rig, then pod, then
// seat. Every state word is Core's own report (everything.mjs rowOf), worded by stateOf below; stuck is never guessed.
import { rowOf, sayOf, inFilter as rowFilter, SEAT_WORDS, SEAT_KIND } from "./everything.mjs";
import { machineRoute, isMachineAgent, hhmm, MWORDS, restartThere } from "./machines.mjs";
import { splitRosterName, pairedNameOf } from "./names.mjs";
import { kernelNameOf } from "./kernel-team.mjs";   // a kernel row's name is Studio's own, never parsed
import { shownAddress } from "./address.mjs";   // a network agent's address, its card's line
import { signinLine, checkingLine, NOTES_WORDS, limitLine } from "./recovery.mjs";   // "stopped working" vs "isn't signed in"
import { agoWords } from "../../shell/times.mjs";   // "just now", "2 minutes ago": the network side's age words
import { NWORDS } from "./network-words.mjs";   // the network read's words
import { buildTopology, placeOf as kitPlaceOf, groupOf, APPS as KIT_APPS, CODING as KIT_CODING } from "../../kit/topology.mjs";   // the one tree the network's pages draw too, and its one rule for where an agent runs
import { foldEntries, isOpenRigNotice, isOpenRigGuidance, isGuidanceNotice, NEWS } from "./fold.mjs";   // the Conversation's fold: upkeep never becomes the card line
import { sleepCard, lastWoke } from "../../kit/agent-state.mjs";   // an agent asleep: its words and when it last woke

/** A chat agent is Active when it called the network within this long. */
export const ACTIVE_MS = 10 * 60_000;

/** The rig OpenRig runs itself (its advisor, operator and queue worker): Core names it "kernel". */
export const KERNEL_RIG = "kernel";
/** Core's launch teams (daemon/specs/rigs/launch) by the names a person reads. */
const LAUNCH_TEAMS = /** @type {Record<string, string>} */ (Object.freeze({ starter: "Starter team", "first-project": "First project team", "first-project-claude": "First project team", "first-project-mixed": "First project team" }));
export const LWORDS = Object.freeze({
  allAgents: "All agents", pinned: "Pinned", locations: "Locations", find: "Find an agent, rig or location", addLocation: "Add a location",
  hosted: "OpenRig hosts", yourComputer: "your computer", ownersComputer: "the owner's computer", chatApps: "Chat agents", codingApps: "Coding agents", personal: "Personal agents", internet: "Other agents", elsewhereNet: "Other computers", anotherComputer: "another computer", slow: "Slow right now", notReachable: "not reachable", stillReading: "still reading",
  // A machine read last time but not now.
  staleNote: (/** @type {string} */ name, /** @type {string} */ t) => `Couldn't read ${name} at the last check. Showing what it had at ${t}.`,
  // A machine that answered too slowly: slow, never unreadable, with what it had.
  slowNote: (/** @type {string} */ name, /** @type {string} */ t, /** @type {any} */ busy = null) => `${name} is slow right now. Showing its agents as of ${t}.${
    Number.isFinite(busy?.load) ? ` It's busy: load ${busy.load} per CPU.` : Number.isFinite(busy?.cpu) ? ` It's busy: its CPU is ${busy.cpu}% busy.` : ""}`,
  // A machine its primary reaches, "<name> · through <primary>", and "as of <time>" when it's stale.
  through: (/** @type {string} */ primary) => `through ${primary}`, asOf: (/** @type {string} */ t) => `as of ${t}`,
  location: "Location", rig: "rig", pod: "pod", noMatch: "No agent, rig or location matches.",
  // An agent the network lists on a machine this Studio isn't connected to: its last known state, as the network's seat cards say it
  // (never "not connected", which reads as an error); the one way in is its machine's own Studio; the hover says where the row comes from.
  invState: (/** @type {string} */ act, /** @type {string} */ state) => (act === "working" || act === "busy" ? "Working" : act === "idle" ? "Idle" : state === "stopped" ? "Stopped" : ""),
  seenThrough: "Seen through your network",
  openInStudio: (/** @type {string} */ machine) => `Open in ${machine}'s Studio ↗`,
  /** "104 agents in 5 locations · 79 working now" */
  allSub: (/** @type {number} */ n, /** @type {number} */ l, /** @type {number} */ w) => `${n} agent${n === 1 ? "" : "s"} in ${l} location${l === 1 ? "" : "s"} · ${w} working now`,
  needsLook: (/** @type {number} */ n) => `Needs a look · ${n}`, always: "always first, whatever location",
  // The quiet group at the end.
  // The kernel is the person's own team: its rig's name, "Kernel (Manager)", and the one
  // teaching line, open on this browser's first look and folded after.
  kernelGroup: "Kernel (Manager)",
  /** A team's name for a rig: the kernel's, Core's launch teams by their names (never the spec's rig id: "Starter team", not "starter"), or a
   *  team a person named as it is. @param {string} rig */
  team: (rig) => (rig === KERNEL_RIG ? "Kernel (Manager)" : Object.hasOwn(LAUNCH_TEAMS, rig) ? LAUNCH_TEAMS[rig] : rig),
  /** The kernel members folded off the first view (the Queue worker). @param {string[]} names */
  kernelMore: (names) => `Also in your team: ${names.join(", ")}`,
  kernelTeachSummary: "What are they?",
  kernelTeach: "They come with OpenRig. Add more agents, or whole teams, any time.",
  // All agents' one first action: the lead of the team with the most recent activity, or adding a team.
  // A local rig by the product's word for it, as the sidebar shows it ("the starter rig's lead"); a Hosted team by its own name.
  talkTo: (/** @type {string} */ name, /** @type {string} */ team, rig = false) => team === KERNEL_RIG ? `Talk to ${name} →` : rig ? (/\bteam$/i.test(team) ? `Talk to ${name}, the ${team}'s lead →` : `Talk to ${name}, the ${team} rig's lead →`)
    // A team named with its own "Your" ("Your Design team") isn't given a second one: "your Design team's lead".
    : ((t) => `Talk to ${name}, your ${/\bteam$/i.test(t) ? `${t}'s` : `${t} team's`} lead →`)(team.replace(/^\s*your\s+/i, "")),
  addFirstTeam: "Add a team to get started →",
  stoppedGroup: (/** @type {number} */ n) => `Stopped · ${n}`,
  offlineGroup: (/** @type {number} */ n) => `Offline · ${n}`, offlineSub: "Disconnected for more than a day.",
  showAll: (/** @type {number} */ n) => `Show all ${n}`, openPage: "Open its page",
  working: (/** @type {number} */ n) => `${n} working`,
  agents: (/** @type {number} */ n) => `${n} agent${n === 1 ? "" : "s"}`,
  seats: (/** @type {number} */ n) => `${n} seat${n === 1 ? "" : "s"}`,
  pods: (/** @type {number} */ n) => `${n} pod${n === 1 ? "" : "s"}`,
  needYou: (/** @type {number} */ n) => `${n} need${n === 1 ? "s" : ""} you`,
  stuck: (/** @type {number} */ n) => `${n} stuck`, offline: (/** @type {number} */ n) => `${n} offline`, stopped: (/** @type {number} */ n) => `${n} stopped`,
  lost: (/** @type {number} */ n) => `${n} stopped unexpectedly`, idle: (/** @type {number} */ n) => `${n} idle`,
  more: (/** @type {number} */ n) => `+ ${n} more`,
  // A Location row whose own Studio answers elsewhere (another machine OpenRig hosts): its agents are on its own Studio.
  elsewhere: (/** @type {string} */ name) => `${name}'s agents are on its own Studio.`, openIt: "Open its Studio",
  // What a read couldn't say, as the old sidebar said it (kept words).
  netCant: "Network agents can't be loaded right now.", netMissing: "Some agents on the network may be missing: their list couldn't be read just now.",
  // A machine whose agents couldn't be read and were never read never "No agents" unless a read returned none.
  agentsUnread: (/** @type {string} */ name) => `Couldn't read ${name}'s agents. Try again.`,
  // Before the lead's first sign-in its team hasn't started (Core starts it then): what's true, and the one step, not "couldn't be read".
  leadNotUp: "Your team starts once its lead is signed in.", openSignins: "Go to Sign-ins",
  netBounded: "Showing the first of more agents.",
  ownUnlisted: "This machine's own agents aren't listed here: conversations aren't set up on it. Meanwhile: run rig ps on it to see them.", rigsUnread: (/** @type {string[]} */ rigs) => `Agents in ${rigs.join(", ")} couldn't be read just now. They show as last seen.`,
});
export const FILTERS = Object.freeze(/** @type {const} */ (["all", "working", "needs", "stuck", "idle", "asleep", "stopped", "offline", "other"]));
export const FILTER_WORDS = Object.freeze({ all: "All", working: "Working now", needs: "Needs you", stuck: "Stuck", idle: "Idle", asleep: "Asleep", stopped: "Stopped", offline: "Offline", other: "Other" });
/** What Other holds, said on its chip's hover: the states Studio can't honestly call working or idle (they count under All only, as before). */
export const OTHER_TITLE = "Running with no activity reported, connected without a call yet, active in a chat app, status unknown, or last seen on a machine Studio can't reach";

/** A place name a person reads as a computer's name: not a machine-made id (our host-, ws-, n-, con-; a provider's vps- or ip-; a run of six
 *  or more digits, or of hex with a digit) and not a host name's form (a ".local" name, or a dotted name like "box-02.lan"), which isn't
 *  the name its person gave it either. A readable OS hostname ("Rowans-MacBook-Pro") is how its person knows that machine, so it stays.
 *  @param {string} v */
const readablePlace = (v) => !!v && !/^(host|ws|n|con|vps|ip)-/i.test(v) && !/\d{6,}/.test(v) && !(v.match(/[0-9a-f]{6,}/gi) ?? []).some((r) => /\d/.test(r))
  && !/\.local\.?$/i.test(v) && !/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+\.?$/.test(v);
/** Where another computer's agent runs, in words: the name its person gave that computer (the network's place), else its address's
 *  location, each only when it's readable (readablePlace), else "another computer": never a machine-made id or a host name's form, never
 *  the app's name. @param {{ place?: string | null, address?: string | null }} a */
export function otherPlaceOf(a) {
  const named = typeof a?.place === "string" ? a.place.trim() : "", where = String(a?.address ?? "").split("@")[2] ?? "";
  return readablePlace(named) ? named : readablePlace(where) ? where : LWORDS.anotherComputer;
}
/** A network agent's group, from its recorded app only (never its name), by the kit's one rule (placeOf): Chat agents, Coding agents,
 *  Personal agents (Hermes, OpenClaw), Other computers (an OpenRig team on a computer this Studio doesn't reach), and Other agents (an app
 *  nobody recorded). */
export const CHAT_APPS = new Set(Object.keys(KIT_APPS)), CODING_APPS = KIT_CODING;
export const networkLocationOf = (/** @type {string | null | undefined} */ app) => kitPlaceOf(app);
export const NET_LOC = Object.freeze({ chat: LWORDS.chatApps, coding: LWORDS.codingApps, personal: LWORDS.personal, elsewhere: LWORDS.elsewhereNet, internet: LWORDS.internet });

/** When something last happened, as the boards say it: a time today, "yesterday", else the date. "" when unknown. */
/** A date as written everywhere: day first, "3 Dec" (never "Dec 3"). @param {Date} d */
export const dayMonth = (d) => `${d.getDate()} ${d.toLocaleDateString("en-GB", { month: "short" })}`;
/** An idle agent's words (the same on the network side): under an hour "Idle for 40 min"; today
 *  "Idle since 09:20" (the viewer's clock); before today "Idle since 3 Dec". "Idle" when the time is unknown. */
export function idleWords(/** @type {string | null | undefined} */ iso, now = new Date()) {
  const d = new Date(iso ?? ""); if (Number.isNaN(d.getTime())) return "Idle";
  const mins = Math.floor((now.getTime() - d.getTime()) / 60_000);
  if (mins >= 0 && mins < 1) return "Idle"; // a team started seconds ago reads "Idle", not "Idle for 1 min" on every agent
  if (mins >= 1 && mins < 60) return `Idle for ${mins} min`;
  if (d.toDateString() === now.toDateString()) return `Idle since ${hhmm(iso)}`;
  return `Idle since ${dayMonth(d)}`;
}
export function sinceWords(/** @type {string | null | undefined} */ iso, now = new Date()) {
  const d = new Date(iso ?? ""); if (Number.isNaN(d.getTime())) return "";
  // Both sides, Studio and the network: relative when recent ("40 min ago"), a clock time past an hour.
  const mins = Math.floor((now.getTime() - d.getTime()) / 60_000);
  if (mins >= 0 && mins < 60) return mins < 1 ? "just now" : `${mins} min ago`;
  if (d.toDateString() === now.toDateString()) return hhmm(iso);
  const y = new Date(now); y.setDate(now.getDate() - 1);
  return d.toDateString() === y.toDateString() ? "yesterday" : dayMonth(d);
}
/** When a network agent disconnected, with the time whenever it wasn't in the last hour ("disconnected 26 min ago", "disconnected 4:30 PM",
 *  "disconnected yesterday 4:30 PM", "disconnected 3 Dec 4:30 PM"), so removed machines' leads read apart. */
export function disconnectedWhen(/** @type {string | null | undefined} */ iso, now = new Date()) {
  const d = new Date(iso ?? ""); if (Number.isNaN(d.getTime())) return "disconnected";
  const mins = Math.floor((now.getTime() - d.getTime()) / 60_000);
  if (mins >= 0 && mins < 60) return `disconnected ${mins < 1 ? "just now" : `${mins} min ago`}`;
  if (d.toDateString() === now.toDateString()) return `disconnected ${hhmm(iso)}`;
  const y = new Date(now); y.setDate(now.getDate() - 1);
  return `disconnected ${d.toDateString() === y.toDateString() ? "yesterday" : dayMonth(d)} ${hhmm(iso)}`;
}
/** How long ago, short: "now", "3 min", "2 h", "4 d". "" when unknown. */
export function agoShort(/** @type {string | null | undefined} */ iso, now = Date.now()) {
  const t = Date.parse(iso ?? ""); if (!Number.isFinite(t)) return "";
  const m = Math.max(0, Math.round((now - t) / 60000));
  return m < 1 ? "now" : m < 60 ? `${m} min` : m < 1440 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} d`;
}
// A local agent with a shell in front of it: its terminal is open, the agent isn't in it.
export const GONE_WORDS = Object.freeze({ words: "Stopped", detail: "Stopped: its terminal is open, but the agent isn't running in it" });
/**
 * THE state words for an agent on the Agents pages (one set): "Working · <time>", "Needs you · <time>" or "Waiting at a
 * prompt · <time>", "Idle since <time>" (or "Idle"), "Stopped", "Stopped unexpectedly", "Status unknown", "Disconnected", "Running" (no activity reported). Every view (cards, table, tree dots, graph)
 * takes cls and words from here (and note, the muted line under them). A word says only what Studio knows: switched on with no reported activity is
 * "Running" (All only, never Idle or Working; with room for it, "Running · activity isn't reported"); a connected network agent with no call yet
 * is "Connected"; an agent on a machine Studio can't reach is "Last seen <time>", greyed, never Offline or green.
 * Pi agents get the same words.
 * An agent asleep (Core's idle stop; kit agent-state.mjs) is "Asleep · wakes for new work", never Offline; page: true adds when it last woke.
 * A local agent whose session runs but whose agent doesn't (Core saw a shell in front: `gone`) is "Stopped", never Idle.
 * @param {{ kind: string, last?: string | null, checkedIn?: string | null, askAt?: string | null, seen?: boolean, seenAt?: string | null, net?: boolean, connection?: string | null, app?: string | null, sleep?: any, page?: boolean, gone?: boolean }} s
 * @returns {{ kind: "working" | "prompt" | "asked" | "idle" | "stopped" | "lost" | "unreadable" | "offline" | "disconnected" | "unknown" | "stale" | "active" | "asleep" | "wake_failed", cls: string, line: string, words: string, detail?: string, note?: string }}
 */
export function stateOf(s, now = Date.now()) {
  const at = (/** @type {string} */ w, /** @type {any} */ iso) => { const a = agoShort(iso, now); return a ? `${w} · ${a}` : w; };
  const seen = (/** @type {any} */ iso) => { const t = sinceWords(iso, new Date(now)); return t ? `Last seen ${t}` : "Last seen"; };
  // A machine Studio can't reach: what it had at the last read, greyed, never green, and not counted Offline. Said by the kept read's clock
  // time, the same time the page's line gives ("Showing its agents as of 2:20 AM"): "Last seen just now" beside it read as a contradiction.
  if (s.seen) { const t = hhmm(s.seenAt); return { kind: "stale", cls: "unknown", line: "", words: t ? `Last seen ${t}` : "Last seen" }; }
  if (s.net && (s.connection === "disconnected" || s.connection === "removed")) return { kind: "disconnected", cls: "offline", line: "stuck", words: "Disconnected" };
  // A connected chat agent: its calls to the network are its reported activity, worded as the network side words them (Active within 10 minutes).
  // Active counts under All only; quieter is Idle; no call read is "Connected" (connected, no call yet: never "On", which reads as the
  // network chip).
  if (s.net) {
    // last is the agent's own last call; checkedIn its machine's check-in, which says it's connected, not that it's doing anything. So a
    // recent check-in with no call is "Checked in <ago>", never Active: a seat read "Active · just now" here while its own machine said
    // "Idle for 1 min" at the same moment.
    const t = Date.parse(s.last || s.checkedIn || "");
    if (!Number.isFinite(t)) return { kind: "unknown", cls: "unknown", line: "", words: "Connected" };
    if (now - t <= ACTIVE_MS) return s.last ? { kind: "active", cls: "working", line: "", words: `Active · ${agoWords(t, now)}` }
      : { kind: "unknown", cls: "unknown", line: "", words: `Checked in ${agoWords(t, now)}` };
    // An agent OpenRig runs (app openrig: a rig's or a Hosted machine's) checks in on its own while it runs, so silence isn't idling: "Last
    // seen <time>", greyed and grouped as a disconnect (Needs a look for a day, then Offline), as openrig.ai's account page says it (two agents used to read "Idle since 2:12 AM" hours after their machine was gone). Chat apps call only when used.
    // Its age, in the same words as About's Last check-in and openrig.ai's "Last seen 2 hours ago": "Last seen yesterday" beside "Last check-in
    // 2 hours ago" read as two answers to one question (an evening check-in seen after midnight).
    if (s.app === "openrig") return { kind: "disconnected", cls: "offline", line: "", words: `Last seen ${agoWords(t, now)}` };
    return { kind: "idle", cls: "idle", line: "", words: idleWords(new Date(t).toISOString(), new Date(now)) };
  }
  // Asleep (rowOf's sleep, Core's own fields; kit agent-state.mjs): its own dot, never Offline; a failed wake is stuck. When it last woke goes
  // on the agent's own page (page: true), not the card, where it would crowd the line on a phone.
  if (s.sleep) {
    const c = sleepCard(s.sleep), lw = s.page ? lastWoke(s.sleep.lastWokeAt, now) : "";
    // The header and About draw detail in place of words, so when it last woke goes beside the state, never in its place (CodeRabbit on #5747).
    if (c) return { kind: /** @type {any} */ (c.kind), cls: c.cls, line: c.kind === "wake_failed" ? "stuck" : "", words: c.words, ...(lw ? { detail: `${c.words} · ${lw}` } : {}) };
  }
  if (s.kind === "stopped") return { kind: "stopped", cls: "offline", line: "", words: SEAT_WORDS.stopped };
  // The one of these where something went wrong: the warning colour, and an icon in the dot's place (state-chip.mjs stateMark).
  if (s.kind === "lost") return { kind: "lost", cls: "lost", line: "waiting", words: SEAT_WORDS.lost };
  // A released session isn't tmux's fault, so it has no line saying so.
  if (s.kind === "unreadable" || s.kind === "released") return { kind: "unreadable", cls: "unknown", line: "", words: SEAT_WORDS.unreadable, ...(s.kind === "unreadable" ? { note: SEAT_WORDS.unreadableWhy } : {}) };
  // Its session runs but the agent doesn't (Core saw a shell in front, rowOf's gone): nothing will pick up a message.
  if (s.kind === "offline" && s.gone) return { kind: "offline", cls: "offline", line: "", words: GONE_WORDS.words, detail: GONE_WORDS.detail };
  if (s.kind === "prompt") return { kind: "prompt", cls: "waiting", line: "", words: at("Waiting at a prompt", s.last) };
  if (s.kind === "asked") return { kind: "asked", cls: "waiting", line: "", words: at("Needs you", s.askAt) };
  if (s.kind === "working") return { kind: "working", cls: "working", line: "", words: at("Working", s.last) };
  // "Idle since" only when Core reports the agent idle; running with no reported activity (a Pi seat may be working) is "Running", counted
  // under All only; where there's room (a card, the agent page) its detail says why it says no more.
  if (s.kind === "idle") return { kind: "idle", cls: "idle", line: "", words: idleWords(s.last, new Date(now)) };
  return { kind: "unknown", cls: "unknown", line: "", words: "Running", detail: "Running · activity isn't reported" };
}

/**
 * @typedef {{ id: string, name: string, app: string, rig: string, pod: string, loc: string, cls: string, kind: string, words: string, detail?: string, note?: string, restart?: string,
 *   whatFor?: string, needsMe: boolean, stuck: boolean, gone?: boolean, line: string, says: string, log: { at: string, text: string }[], ask: string, askText: string, terminal: boolean, conversation: boolean,
 *   net: boolean, address?: string, whose: string, whoseId?: string, last: string | null, goneSince?: string | null, place?: string, viewOnly?: boolean, machine?: string, seat?: string,
 *   studio?: { page?: string, reachId?: string, hostId?: string, name: string } | null,
 *   rigLabel?: string, notes?: { continuable: boolean, here: boolean, why?: string } }} Row  note: a muted line under the state. restart: where a stopped
 *   seat's Restart is ("here", or its own Studio's address). viewOnly: an agent the network lists on a machine this Studio
 *   isn't connected to (its own Studio holds its conversation): shown, never opened here. studio: where its machine's own Studio is (a Hosted
 *   machine's page, a rig's reach check, or the primary that reaches it, by hostId), for the row's one way in. notes: started without its
 *   setup notes (Core never delivered its held startup)
 * @typedef {{ key: string, name: string, sub: string, kind: "here" | "machine" | "hosted" | "rig" | "chat" | "coding" | "personal" | "elsewhere" | "internet",
 *   rows: Row[], why: string, page: string, reach: null | { id: string, addresses: any }, readAt: string | null, slow?: boolean, busy?: { load?: number, cpu?: number }, truncated?: { rigs: number, agents: number, services: number }, reached?: Far[], via?: string, link?: string, services?: Svc[], team?: string,
 *   theirs?: boolean, machineId?: string }} Loc  team: a Hosted machine's team (its rig's name)  via: a paired machine's primary (this machine), which it nests under
 *   machineId: a paired machine's own id (Core's), which the network's entry for the same computer joins
 *   theirs: a computer of the network's owner, on a network the viewer is a member of (never "your computer")
 * @typedef {{ id: string, name: string, via: string, stale: boolean, asOf: number | null }} Far  A machine its primary reaches, view only
 */

/** "<rig>|<pod>" style keys stay readable in a URL: a scope is "all", "pinned", "loc:<key>", "rig:<loc>|<rig>" or "pod:<loc>|<rig>|<pod>". */
export function parseScope(/** @type {string} */ s) {
  const v = String(s ?? "");
  if (v === "pinned") return { kind: "pinned" };
  let m = /^loc:([^|]{1,200})$/.exec(v); if (m) return { kind: "loc", loc: m[1] };
  m = /^rig:([^|]{1,200})\|([^|]{0,200})$/.exec(v); if (m) return { kind: "rig", loc: m[1], rig: m[2] };
  m = /^pod:([^|]{1,200})\|([^|]{0,200})\|([^|]{0,200})$/.exec(v); if (m) return { kind: "pod", loc: m[1], rig: m[2], pod: m[3] };
  return { kind: "all" };
}
export const scopeKey = {
  loc: (/** @type {string} */ loc) => `loc:${loc}`,
  rig: (/** @type {string} */ loc, /** @type {string} */ rig) => `rig:${loc}|${rig}`,
  pod: (/** @type {string} */ loc, /** @type {string} */ rig, /** @type {string} */ pod) => `pod:${loc}|${rig}|${pod}`,
};
/** The Agents page's own address for a scope, a view and a card size (each left out at its default). The tree, the views and an agent's
 *  breadcrumb all link with it. */
export function agentsLink({ scope = "all", view = "", size = "" } = {}) {
  const q = new URLSearchParams();
  if (scope && scope !== "all") q.set("in", scope);
  if (view) q.set("view", view);
  if (size) q.set("size", size);
  const s = q.toString();
  return `/agents${s ? `?${s}` : ""}`;
}
/** Needs you's items, as each agent's open ask to this person: seat (or "<machine>/<seat>") -> { at, id, ref, title, body }: its age, the
 *  item's id (Answer opens it), its reference when Needs you has given it one, and its question and first line (the ask on the
 *  card). The current layer only (Later and Withdrawn aren't waiting); the newest per seat, the question it asks now. */
export function asksFrom(/** @type {any} */ needs) {
  const out = new Map();
  for (const it of Array.isArray(needs?.items) ? needs.items : []) {
    if (it?.layer && it.layer !== "current") continue;
    const seat = it?.from?.kind === "agent" ? it.from.address : it?.from?.address, key = it?.machine ? `${it.machine}/${seat}` : seat;
    const at = it.updatedAt ?? it.createdAt ?? null;
    const q = Array.isArray(it.ask?.questions) ? it.ask.questions.find((/** @type {any} */ x) => (it.ask.answers ?? {})[x?.id] === undefined) : null;
    const title = oneLine(q?.question ?? it.title), body = oneLine(it.ask?.detail || it.body);
    if (typeof seat === "string" && seat && (!out.has(key) || String(at ?? "") > String(out.get(key).at ?? ""))) out.set(key, { at, id: String(it.id ?? ""), ref: String(it.reference?.ref ?? ""), title, body: body === title ? "" : body });
  }
  return out;
}
/** A paired machine's name: names.mjs pairedNameOf, the one rule the server's agent reads use too. @param {{ id: string, name?: string }} m
 *  @param {any[] | undefined} agents */
export const pairedName = (m, agents) => pairedNameOf(m?.name, m?.id, agents);
/** The ask on an agent's card, as a person reads it: its question and first line with Markdown links as their text and machine paths
 *  as the file name (sayOf, as the Now line), not "[Sign in to Claude on General team](https://…)" raw. @param {any} ask */
export const askLine = (ask) => [ask?.title, ask?.body].filter(Boolean).map((t) => sayOf(t)).filter(Boolean).join(" ");
/** A text's first non-empty line, trimmed. */
const oneLine = (/** @type {unknown} */ t) => String(t ?? "").split("\n").map((x) => x.trim()).find(Boolean) ?? "";
/** What this machine is, beside its name: nothing (a person's own machine goes by its own name alone; a server must never read
 *  "your computer"). @param {any} _ctx */
export function hereSubOf(_ctx) { return ""; }
/** This machine's location name (a location is a machine): its name. @param {any} _ctx @param {string} name */
export function hereLocationOf(_ctx, name) { return name; }

/** The last thing an agent said, and its last few lines with their times (Larger's "Last activity"), from a latest read's messages. */
export function saysOf(/** @type {any[] | null | undefined} */ messages) {
  const ms = Array.isArray(messages) ? messages.filter((m) => m && typeof m.text === "string" && m.text.trim()) : [];
  // What the agent is doing for the person, in its words, or nothing: never its upkeep. Skipped: what the Conversation folds (OpenRig's
  // notices, guidance updates and the turns that only answer them, checks on stuck work), a turn straight after an OpenRig notice that's
  // short and only about it ("Skill list updated. I'll read the current instructions…"; never news: a failure, money, a deadline, a
  // number, the Conversation fold's NEWS), and queue bookkeeping ("I closed that reminder
  // row (qitem-…"). The Conversation still shows every one of those turns; only the card line passes over them.
  const folded = new Set(foldEntries(ms, ms.map((_, i) => String(i))).flatMap((/** @type {any} */ e) => [...(e.guidance ?? []), ...(e.replies ?? []), ...(e.run ?? []), ...(e.stuck ?? [])]));
  const notice = (/** @type {any} */ m) => !!m && (isOpenRigNotice(m) || isOpenRigGuidance(m) || isGuidanceNotice(m));
  // Its startup greeting: the agent's own first turn here, opening with who it is ("I'm advisor.lead, the advisor for your kernel rig…"), is
  // it introducing itself, not doing anything for the person. It counts whoever wrote before it: on the
  // VPS an OpenRig notice came first, and the greeting answered it.
  const firstOwn = ms.findIndex((m) => m.from === "agent");
  // A link makes it a real reply. A question does too, unless nobody but OpenRig wrote before it: "I'm advisor.lead, the advisor seat in
  // your kernel rig … What would you like to work on?" is still its greeting (it was the Advisor's card line).
  // Core's start-up identity check ("I've confirmed my identity: I'm `advisor.lead`…") is a greeting the same way.
  const alone = (/** @type {number} */ i) => { const s = starter(i); return !s || notice(s) || (s.from === "other" && s.sender === "OpenRig" && !s.handoff); };
  // The identity check only in the start-up window: nobody (the person, or a colleague's handoff) has written yet, nobody started this
  // turn, and it carries no news. "I've confirmed my identity: builder@team. The deployment failed…" in answer to someone is a reply
  // (it hid a later failure behind an older success).
  const startup = (/** @type {number} */ i) => !ms.slice(0, i).some((x) => x.from === "me" || x.handoff);
  const opening = (/** @type {any} */ m, /** @type {number} */ i) => { const t = String(m.text); return m.from === "agent" && !/\]\(|https?:\/\//.test(t) && (
    (i === firstOwn && OPENS_AS_SELF.test(t) && (!/\?/.test(t) || alone(i)))
    || (IDENTITY_CHECK.test(t) && alone(i) && startup(i) && !/\?/.test(t) && !TOOL_NEWS.test(t) && !NEWS.test(t))); };
  // Its own run: a turn OpenRig started (its startup, a watch's or a wake's notice), not the person or a delivery from someone. A turn with
  // nothing before it in this read (a window that opens mid-turn) has an unknown start, so it stays. Its lines are the agent's own work log ("Batch A is back. I'll load the filing skill…", an organizer at its pool), which the
  // Conversation shows; the card takes them only when one is for the person after all: a question, a link, or a failure.
  const starter = (/** @type {number} */ i) => { for (let j = i - 1; j >= 0; j--) if (ms[j].from !== "agent") return ms[j]; return null; };
  // After a notice Core marked (m.notice), the Conversation's fold decides: only a reply it folded is upkeep here, so a mixed or meaningful
  // reply it keeps ("I read the row. Your site is ready; please approve…") stays on the card too.
  const marked = (/** @type {any} */ m) => !!m?.notice;
  const ownRun = (/** @type {any} */ m, /** @type {number} */ i) => { const s = starter(i); return m.from === "agent" && !!s && (notice(s) || folded.has(s) || (s.from === "other" && s.sender === "OpenRig" && !s.handoff))
    && (!marked(s) || folded.has(m)) && !/\?|\]\(|https?:\/\//.test(String(m.text)) && !TOOL_NEWS.test(String(m.text)); };
  const upkeep = (/** @type {any} */ m, /** @type {number} */ i) => folded.has(m) || notice(m) || isUpkeepLine(m.text) || opening(m, i) || ownRun(m, i)
    || (m.from === "agent" && notice(ms[i - 1]) && (!marked(ms[i - 1]) || folded.has(m)) && String(m.text).length <= 300 && !/\?|\]\(|https?:\/\//.test(String(m.text)) && !NEWS.test(String(m.text)));
  const shown = ms.filter((m, i) => !upkeep(m, i));
  const last = shown.filter((m) => m.from === "agent").at(-1);
  return { says: last ? sayOf(last.text) : "", log: shown.slice(-3).reverse().map((m) => ({ at: String(m.at ?? ""), text: sayOf(m.text) })) };
}
/** Queue bookkeeping in an agent's words: a queue id is never what it's doing for the person. */
const BOOKKEEPING = /\bqitem-[A-Za-z0-9-]{6,}/;
/** A sentence that's exactly a bare row action and nothing else: an optional "I"/"I've", what was done ("closed", "sent", "recorded"…), an
 *  optional short object ("that reminder row"), the queue id, then at most "done", "as <state>", "to <recipient>" or "for <recipient>", and
 *  a final mark. "I closed that reminder row (qitem-…).", "Sent qitem-… to the lead.", "Recorded qitem-… as done;" are bare; any other
 *  words, a second clause, a question or a link ("I closed qitem-…, but the server crashed.", "Closed qitem-…: the site is live.") aren't. */
const BARE_ROW_ACTION = new RegExp("^\\s*(?:(?:I|I've|I have|I'll|I will|I just)\\s+)?(?:closed|close|recorded|record|updated|update|marked|mark|resolved|resolve|parked|park|filed|file|acknowledged|acknowledge|noted|note|read|reopened|reopen|claimed|claim|picked up|handed(?: off)?|moved|dismissed|cleared|sent|send|created|create|returned|return|assigned|assign|queued|queue)"
  + "\\s+(?:(?:that|the|this|its|my)\\s+(?:[A-Za-z-]+\\s+){0,2})?\\(?qitem-[A-Za-z0-9-]{6,}\\)?"
  + "(?:\\s+(?:done|as\\s+[A-Za-z-]+|(?:to|for)\\s+(?:the\\s+)?[A-Za-z0-9@._-]+))?\\s*[.!;]?\\s*$", "i");
const QITEM_G = /\bqitem-[A-Za-z0-9-]{6,}/g;
/** A bare row action that says nothing more: with its queue ids set aside, no words to the person, no failure word (TOOL_NEWS) and nothing
 *  the Conversation fold reads as news (NEWS: deadline words, a number). "Marked qitem-… as failed." or "Created qitem-… for you." show. */
const rowActionOnly = (/** @type {string} */ x) => { const rest = x.replace(QITEM_G, " ");
  return BARE_ROW_ACTION.test(x) && !/\b(?:you|your|please)\b/i.test(rest) && !TOOL_NEWS.test(rest) && !NEWS.test(rest); };
/** A bare acknowledgement after a row action ("Done.", "Noted.", "All set."). */
const ACK = /^\s*(?:done|noted|thanks|thank you|ok(?:ay)?|all set|got it|that's done)[.!]?\s*$/i;
/** A turn that's only queue bookkeeping: it names a queue id, and every sentence is recognisably a row action with nothing more in it, or a
 *  bare acknowledgement. When it can't tell, the turn shows: news, an unrecognised sentence that names an id, or anything else keeps it.
 *  @param {string} s */
const bookkeepingOnly = (s) => BOOKKEEPING.test(s) && s.split(/(?<=[.!?;])\s+|\n+/).map((x) => x.trim()).filter(Boolean).every((x) => rowActionOnly(x) || ACK.test(x));
/** The one line OpenRig's upkeep notices ask an agent to answer with ("Got it: <skill>.", the guidance adopter's closing), exactly. */
export const GOT_IT = /^\s*Got it: [A-Za-z0-9][\w.-]{0,79}\.\s*$/;
/** An agent introducing itself by its seat address ("I'm workshop-lead@hosted, the lead of …", its startup self-introduction): who it is,
 *  not work for the person. A typographic apostrophe ("I’m") and "Hello!" open it too. */
export const SELF_INTRO = /^\s*(?:(?:Hi|Hello|Hey)[,!]?\s+)?(?:I['’]m|I am)\s+[A-Za-z0-9][\w-]{0,80}@[A-Za-z0-9][\w.-]{0,80}\b/;
/** Core's start-up identity check, said to nobody in particular ("I've confirmed my identity: I'm `advisor.lead` on the kernel rig…"). */
export const IDENTITY_CHECK = /^\s*I['’]ve (?:confirmed|checked|verified) (?:my|its) identity\b/i;
/** A turn that opens with the agent's seat name ("I'm advisor.lead…", "Hi, I'm builder@team…"): with nobody having written first and no
 *  link or question in it, that's its startup greeting (saysOf). "I'm on it" or "I'm building…" name no seat, so they stay. */
export const OPENS_AS_SELF = /^\s*(?:(?:Hi|Hello|Hey)[,!]?\s+)?(?:I['’]m|I am)\s+(?:[A-Za-z0-9]+[.@-][\w.@-]+|(?:the|your)\s+[A-Z][\w-]*)/;
/** A line that's upkeep, never what the agent is doing for the person: the notice answer, its self-introduction, or queue bookkeeping.
 *  Tool talk counts only when every sentence is narrated tooling (TOOL_TALK) or a bare acknowledgement beside it: a sentence of
 *  anything else, or words to the person (you, your, please), makes the turn theirs.
 *  @param {unknown} t */
export const isUpkeepLine = (t) => { const s = String(t ?? ""); return GOT_IT.test(s) || introOnly(s) || bookkeepingOnly(s) || (toolTalkOnly(s) && !TOOL_NEWS.test(s) && !/\b(?:you|your|please)\b/i.test(s)); };
/** Every sentence of the turn is narrated tooling or a bare acknowledgement ("Done."), and at least one is narrated tooling. A sentence is
 *  tooling by how it's said (TOOL_TALK), never because it names a command or a watchdog in passing: "Done: `npm test` passes." is news.
 *  @param {string} s */
const toolTalkOnly = (s) => { const parts = s.split(/(?<=[.!?;])\s+|\n+/).map((x) => x.trim()).filter(Boolean);
  return parts.some((x) => TOOL_TALK.test(x)) && parts.every((x) => TOOL_TALK.test(x) || ACK.test(x)); };
/** Words that make a command's line news the person needs ("git push failed…", "npm test: 2 failures…"); digits alone don't, since a
 *  command's arguments carry them. */
const TOOL_NEWS = /\b(?:fail(?:ed|s|ing|ures?)?|errors?|broke(?:n)?|expired?|blocked|can't|cannot|couldn't|denied|refused|missing|down)\b/i;
/** An agent narrating its tooling, by how a sentence is said ("rig stream list --limit 20 returned []…"): it opens with a command and an
 *  argument, reports a raw empty result, "Let me check …", or setup with an internal key. Never a command or a watchdog merely named in a
 *  sentence, so a sentence of news that mentions `npm test` isn't tooling. */
export const TOOL_TALK = new RegExp([
  /^\s*`?(?:rig|git|gh|npm|npx|pnpm|yarn|node|python3?|pip|curl|ls|cat|grep|tmux)\s+-{0,2}[\w./-]+/.source,
  /\breturned\s+(?:\[\s*\]|\{\s*\}|null|nothing)\B/.source,
  /^\s*Let me (?:check|run|look at|read|verify|confirm)\b/.source,
  /^\s*(?:Checking|Registering|Registered|Scheduling|Scheduled|Setting up|Set up)\b[^.]*\b[a-z]+-[a-z]+-[a-z]+\b/.source,
].join("|"));
/** A message that's only the self-introduction: one sentence, nothing after it, no link or question. "I'm workshop-lead@hosted. I've built your
 *  Run Log app: [Run Log](…)" is a real reply that opens with it, so it stays (as GOT_IT is anchored at both ends). */
const introOnly = (/** @type {string} */ s) => {
  const t = s.trim(); if (!SELF_INTRO.test(t) || /\]\(|https?:\/\/|\?/.test(t)) return false;
  // A greeting ("Hello! I'm …") isn't a sentence of its own here.
  const [first, ...rest] = t.replace(/^(?:Hi|Hello|Hey)[,!]?\s+/, "").split(/(?<=[.!])\s+/);
  return !!first && rest.join("").trim() === "";
};

/** A row's team as a person reads it: its spec's own name where Core reports one (rigLabel, "Build and check"), else its team's name
 *  (LWORDS.team: the kernel's, Core's launch teams, or the rig as it is). The kernel always reads by its own name. @param {any} r */
export const teamOf = (r) => (r?.rig !== KERNEL_RIG && typeof r?.rigLabel === "string" && r.rigLabel) || (r?.rig ? LWORDS.team(String(r.rig)) : "");
/** The teams these rows are in, each once, as a location's line names them ("2 agents · Build and check"); the kernel has its own heading. */
export const teamsOf = (/** @type {any[]} */ rows) => [...new Set(rows.filter((r) => r?.rig && r.rig !== KERNEL_RIG).map(teamOf))];
/** A note under the locations: its words, or words with one step (a link). @typedef {string | { words: string, href: string, go: string }} Note */
/**
 * The whole model.
 * @param {{ hereName: string, hereLocation?: string, hereSub?: string, agents?: any[], others?: any[], othersPending?: boolean, net?: any,
 *   asks?: Map<string, { at: string, id: string, title?: string, body?: string }>, says?: Map<string, { says: string, log: any[] }>, roster?: any }} o
 * @returns {{ locations: Loc[], rows: Row[], notes: Note[] }}
 */
export function buildModel({ hereName, hereLocation = "", hereSub = "", agents = [], others = [], othersPending = false, net = null, asks = new Map(), says = new Map(), roster = null }) {
  const askAt = new Map([...asks].map(([k, v]) => [k, v.at]));
  /** Where a stopped seat's Restart is: "here" (its page, the confirm open) or its own Studio's address; "" where neither can.
   *  @param {string} kind @param {any} a @param {any} where */
  const restartOf = (kind, a, where) => (kind !== "stopped" && kind !== "lost" ? "" : where.machineId ? restartThere(where.page, a.seat) : roster?.canSend === true ? "here" : "");
  /** @returns {Row} */
  const local = (/** @type {any} */ a, /** @type {string} */ loc, /** @type {any} */ where, /** @type {string} */ id) => {
    const r = rowOf(a, { ...where, asks: askAt });
    const said = says.get(id), st = stateOf({ kind: r.kind, last: r.last, askAt: r.ask, seen: !!r.seen, seenAt: r.seen, sleep: r.sleep, gone: r.gone });
    const signin = a.signinNeeded ?? a.about?.signinNeeded, setup = a.contextPending ?? a.about?.contextPending ?? null;
    // An agent that needs sign-in or waits at a terminal prompt keeps the sign-in hint and the terminal's Answer; its open
    // ask replaces them only when it is that same question. Nothing ties a prompt to a Needs you item, so an ask counts as the same only when
    // it came up at or after the agent stopped (its last activity); an older ask, or a stop whose time isn't known, is another question.
    const open = asks.get(where.machineId ? `${where.machineId}/${a.seat ?? a.id}` : a.id);
    // The kernel's background members (its Operator and Queue worker) talk to themselves while they work: their card shows what they're
    // for and what they're doing, never their latest raw reply ("…close the row"). The Advisor's line is its conversation with the person.
    const background = String(a.rig ?? "") === KERNEL_RIG && String(a.pod ?? "") !== "advisor";
    const held = signin === "claude" || signin === "codex" || st.kind === "prompt";
    const ask = held && !(open && r.last && Date.parse(String(open.at ?? "")) >= Date.parse(r.last)) ? undefined : open;
    return { id, name: String(a.name ?? a.seat ?? id), app: String(a.app ?? ""), rig: String(a.rig ?? ""), pod: String(a.pod ?? ""), loc, kind: st.kind,
      // Its team's own name where its rig's spec gives one (Core's node rigLabel, which the host passes on): Agents names the team by it.
      ...(typeof a.rigLabel === "string" && a.rigLabel.trim() ? { rigLabel: a.rigLabel.trim() } : {}),
      cls: st.cls, words: st.words, ...(st.detail ? { detail: st.detail } : {}), ...(st.note ? { note: st.note } : {}), line: st.line, needsMe: r.needsMe,
      ...((href) => (href ? { restart: href } : {}))(signin ? "" : restartOf(st.kind, a, where)), stuck: r.stuck, ...(r.gone ? { gone: true } : {}),
      // Core's current sign-in requirement takes precedence over an older conversation line, for home and paired agents alike.
      says: signin === "claude" || signin === "codex" ? ((a.signinChecking ?? a.about?.signinChecking) === true ? checkingLine(signin, where.machine) : signinLine(signin, (a.signinLost ?? a.about?.signinLost) === true))
        // Out of usage on its plan: why it stopped and when it resumes, over its last words (the kernel's background members too).
        : limitLine(a) || (setup ? NOTES_WORDS.line(String(a.name ?? a.seat ?? id)) : background ? "" : said?.says ?? ""), log: background ? [] : said?.log ?? [],
      // Started without its setup notes (Core's held startup, never delivered after the sign-in): the card's line, and on this machine its action.
      ...(setup ? { notes: { continuable: setup.continuable === true, here: !where.machineId, ...(typeof setup.why === "string" ? { why: setup.why } : {}) } } : {}),
      ask: ask?.id ?? "", askText: askLine(ask), terminal: !!a.capabilities?.terminal,
      conversation: !!a.capabilities?.conversation, net: false, whose: "", last: r.last ?? null,
      // What it's for, as its bundle says it (Core's agentSummary): shown under its name. Absent when Core doesn't report it, never guessed.
      ...(typeof a.about?.whatFor === "string" && a.about.whatFor ? { whatFor: a.about.whatFor } : {}) };
  };
  /** @type {Loc[]} */
  const locations = [];
  // A location named apart from its team keeps the team's name too.
  const place = hereLocation && hereLocation !== hereName ? hereLocation : hereName;
  locations.push({ key: "here", name: place, sub: hereSub, kind: "here", why: "", page: "", reach: null, readAt: null, ...(place !== hereName ? { team: hereName } : {}),
    rows: agents.map((a) => local(a, "here", { machine: hereName, machineId: null }, a.id)) });
  // A machine this one's Core paired (its host registry) is reached through this machine (a paired machine): it
  // nests under this machine as "<name> · through <this machine>", never "· your computer" (only this machine is) and never "Unnamed machine".
  for (const o of Array.isArray(others) ? others : []) {
    const m = o?.machine; if (!m?.id) continue;
    const key = `m:${m.id}`, name = pairedName(m, o.agents);
    // A machine that dials this Studio in when its link is refused or it has never connected, that's the reason shown, with
    // what to do, not "couldn't read it".
    const linkWhy = m.link === "refused" ? MWORDS.dialRefused(name) : m.link === "never-connected" ? MWORDS.dialWaiting(name) : "";
    // Its rigs that couldn't be read (the server's unreadRigs for that machine), named as the old sidebar did, never "0 agents" alone
    // (a machine whose rigs all failed read "Running · 0 agents").
    const rigsWhy = Array.isArray(o.unreadRigs) && o.unreadRigs.length ? LWORDS.rigsUnread(o.unreadRigs.map((/** @type {any} */ u) => String(u?.rig ?? u))) : "";
    locations.push({ key, name, ...(typeof m.machineId === "string" && m.machineId ? { machineId: m.machineId } : {}), sub: o.pending ? LWORDS.stillReading : linkWhy ? LWORDS.notReachable : o.slow === true ? LWORDS.slow : o.lastSeen || o.why ? LWORDS.notReachable : hereName ? LWORDS.through(hereName) : "", kind: "machine", why: linkWhy || String(o.why ?? o.listWhy ?? "") || rigsWhy, page: m.page ?? "", reach: null,
      readAt: linkWhy ? null : o.lastSeen ?? null, ...(!linkWhy && o.slow === true ? { slow: true, ...(o.busy ? { busy: o.busy } : {}) } : {}),
      // The read's bounds cut its list: the Location page says how much it shows, as the machine's group does.
      ...(o.truncated ? { truncated: o.truncated } : {}), ...(hereName ? { via: hereName } : {}), ...(typeof m.link === "string" ? { link: m.link } : {}),
      rows: (o.agents ?? []).map((/** @type {any} */ x) => local(x, key, { machine: name, machineId: m.id, page: m.page, seen: o.lastSeen ?? undefined },
        isMachineAgent(x.id) ? x.id : machineRoute(m.id, x.seat ?? x.id))),
      // Its services (terminal and infrastructure seats): in the tree as services, never in rows (counts, cards, Needs you, Ask).
      ...(Array.isArray(o.services) && o.services.length ? { services: o.services.map((/** @type {any} */ x) => ({ key: `${key}|${x.seat}`, name: String(x.name ?? x.seat),
        rig: String(x.rig ?? ""), pod: String(x.pod ?? ""), ...serviceState(x.state) })) } : {}) });
  }
  // The network's agents, by where they run.
  const netRows = { chat: /** @type {Row[]} */ ([]), coding: /** @type {Row[]} */ ([]), personal: /** @type {Row[]} */ ([]), elsewhere: /** @type {Row[]} */ ([]), internet: /** @type {Row[]} */ ([]) };
  const netAgents = net && net.ok !== false && Array.isArray(net.agents) ? net.agents : [];
  // A stale list: the network module's last good read, served when the hub can't be read (core.mjs lastGood), as of its time.
  const stale = net && net.stale === true && typeof net.asOf === "string" && Number.isFinite(Date.parse(net.asOf)) ? net.asOf : null;
  // Same-named network agents stay apart by when a disconnected one went, else the module's short id.
  // A kernel row's name ("<Name> · <its machine>", the network module's kernelNetName) carries another person's machine name: kept whole and
  // never read for whose it is or a label's parts. Its whose comes from the network's label, as for every agent (CodeRabbit on #5330).
  const splitOf = (/** @type {any} */ a) => (kernelNameOf(String(a?.address ?? "")) ? { name: String(a?.name ?? ""), whose: splitRosterName(a?.label ?? "").whose ?? null, app: null } : splitRosterName(a?.name ?? ""));
  const nameCount = new Map(); for (const a of netAgents) { const k = splitOf(a).name || String(a?.name ?? ""); nameCount.set(k, (nameCount.get(k) ?? 0) + 1); }
  for (const a of netAgents) {
    const split = splitOf(a);
    const app = (a.app && String(a.app)) || split.app?.id || splitRosterName(a?.label ?? "").app?.id || "";
    const where = groupOf({ app, group: a.group }), last = a.lastCallAt || a.checkedInAt || null;
    // The last good read's agents (the hub couldn't be read since): greyed, "Last seen <that read>", never live words.
    const st = stale ? stateOf({ kind: "", seen: true, seenAt: stale }) : stateOf({ kind: "", last: a.lastCallAt || null, checkedIn: a.checkedInAt || null, net: true, connection: a.connection ?? null, app });
    const labelWhose = (split.whose ?? "").replace(/'s$/, "");
    const whose = a.owner?.role === "shared" ? "shared" : a.owner?.role === "yours" ? "yours" : a.owner?.label ? String(a.owner.label) : labelWhose;
    const base = split.name || String(a.name ?? "");
    const tell = (nameCount.get(base) ?? 0) < 2 ? "" : a.connection === "disconnected" ? ` · ${disconnectedWhen(a.disconnectedAt ?? last)}`
      : typeof a.tellApart === "string" && a.tellApart ? ` · ${a.tellApart}` : "";
    // Keyed by its id (net:<id>, its connection's), with its address for the card to show under the name.
    const r = { id: `net:${a.id}`, ...(shownAddress(a.address) ? { address: a.address } : {}), ...(where === "elsewhere" ? { place: otherPlaceOf(a) } : {}), name: base + tell, app, rig: "", pod: "", loc: where, kind: st.kind,
      cls: st.cls, words: st.words, line: st.line, needsMe: false, stuck: false, says: "", log: [], ask: "", askText: "", terminal: false, conversation: true, net: true, whose, last,
      // While it's disconnected, since when (the kit folds it into Not connected a week later).
      ...(a.connection === "disconnected" || a.connection === "removed" ? { goneSince: typeof (a.disconnectedAt ?? last) === "string" ? (a.disconnectedAt ?? last) : null } : {}),
      ...(typeof a.owner?.id === "string" && a.owner.id && whose !== "yours" && whose !== "shared" ? { whoseId: a.owner.id } : {}),
      // What it's for, as its network keeps it (anyone admitted sets it there): the card's line, as a machine agent's whatFor is.
      ...(typeof a.purpose === "string" && a.purpose ? { whatFor: a.purpose } : {}) };
    netRows[where].push(r);
  }
  // Where those greyed agents are, "<name> · not reachable · as of <time>".
  const staleSub = stale ? `${LWORDS.notReachable} · ${LWORDS.asOf(hhmm(stale))}` : "";
  // Still two of one name (two disconnected in the same minute, two live leads on machines the menu doesn't list): each also carries its
  // opaque id's first characters, so no two rows read alike (otherwise several removed leads read alike).
  const netAll = Object.values(netRows).flat();
  const seenNames = new Map(); for (const r of netAll) seenNames.set(r.name, (seenNames.get(r.name) ?? 0) + 1);
  for (const r of netAll) if ((seenNames.get(r.name) ?? 0) > 1) r.name = `${r.name} · #${r.id.slice(4, 8)}`;
  for (const k of /** @type {const} */ (["chat", "coding", "personal", "elsewhere", "internet"])) if (netRows[k].length)
    locations.push({ key: k, name: NET_LOC[k], sub: staleSub, kind: k, why: "", page: "", reach: null, readAt: stale, rows: netRows[k] });
  // What couldn't be read is said, never left out: this machine's roster, the network's list (a 404 is a Studio with no network module).
  // A primary with no lead of its own (its agents on paired machines): the host's noLead says the roster's why is only that there's no lead, and
  // a network connection that ended is the lead's; neither is said there. A network never joined is no note already (notSetUp).
  // While this Studio's machines aren't known yet, a no-lead roster's why isn't said either (it would flash before they answer).
  const primaryOnly = roster?.noLead === true && (othersPending || others.some((/** @type {any} */ o) => !!o?.machine?.id));
  // Its own seats, where its Core runs rigs but conversations aren't set up here: said with the step, never an empty machine.
  const notes = [primaryOnly ? (roster?.ownRigs === true ? LWORDS.ownUnlisted : "") : roster?.leadNotUp === true ? { words: LWORDS.leadNotUp, href: "/accounts", go: LWORDS.openSignins } : roster?.why, Array.isArray(roster?.unreadRigs) && roster.unreadRigs.length ? LWORDS.rigsUnread(roster.unreadRigs.map((/** @type {any} */ u) => u.rig ?? u)) : "",
    net && net.ok === false && net.status !== 404 ? LWORDS.netCant : "", net && net.ok !== false && net.why && !net.notSetUp && !(primaryOnly && net.ended) ? NWORDS.asOf(String(net.why), stale ? hhmm(stale) : "") : "",   // "Showing the list as of" only when it shows one
    // The machine list itself failed (otherMachinesAgents' listWhy): said, never this machine alone as if there were no others.
    typeof (/** @type {any} */ (others))?.listWhy === "string" ? /** @type {any} */ (others).listWhy : "",
    net?.membersIncomplete ? LWORDS.netMissing : "", net?.bounded ? LWORDS.netBounded : ""].filter((x) => (typeof x === "string" && x) || (!!x && typeof x === "object"));
  return { locations, rows: locations.flatMap((l) => l.rows), notes };
}

/** A service on a paired machine (a terminal or infrastructure seat), as the tree shows it: its name, where it sits, its session state.
 *  @typedef {{ key: string, name: string, rig: string, pod: string, words: string, cls: string, kind: string }} Svc */
/** A service's state (machines.mjs nodeState), in an agent's words when it isn't running. @param {unknown} state */
function serviceState(state) {
  const kind = SEAT_KIND[String(state)];
  if (kind) { const s = stateOf({ kind }); return { words: s.words, cls: s.cls, kind: s.kind }; }
  return state === "running" ? { words: "Running", cls: "idle", kind: "idle" } : state === "starting" ? { words: "Starting", cls: "idle", kind: "idle" }
    : { words: "State not reported", cls: "offline", kind: "unknown" };
}
/** The machine-kind locations, as opposed to the network's own groups. */
const MACHINE_KINDS = new Set(["here", "machine", "hosted", "rig"]);
/**
 * The sidebar tree, from the kit's one model (kit/topology.mjs): the same order, names and counts as the network's Agents page. Each machine
 * location is a machine (a paired one under this machine, the machines a primary reaches under it); its seats are grouped by rig and pod as
 * Core records them; network agents placed on a machine sit under it. The network's own agents go by whose they are: the viewer's in Chat
 * agents, Coding agents, Personal agents, Other computers and Other agents, another person's under that person, shared ones under Shared. Each seat or agent node carries its Row
 * as `state`; `byId` maps a machine node back to its Location (or its Far, for a reached machine).
 * @param {{ locations: Loc[] }} model @param {{ lead?: string | null, here?: string | null }} [o]
 */
export function topologyOf(model, { lead = null } = {}) {
  /** @type {Map<string, { loc?: Loc, far?: Far }>} */
  const byId = new Map();
  /** @type {any[]} */ const machines = [], apps = [], shared = [];
  /** @type {Map<string, { name: string, agents: any[] }>} */ const people = new Map();
  for (const l of model.locations) {
    if (MACHINE_KINDS.has(l.kind)) {
      /** @type {Map<string, any>} */ const rigs = new Map();
      for (const r of l.rows.filter((x) => !x.net)) {
        if (!rigs.has(r.rig)) rigs.set(r.rig, { id: r.rig, name: r.rig || "—", seats: [] });
        rigs.get(r.rig).seats.push({ node: r.id, seat: r.name, logicalId: r.id, pod: r.pod || null, kind: "agent", runtime: r.app, ...(lead && r.id === lead ? { lead: true } : {}), state: r });
      }
      // Services sit with their rig and pod, shown and not counted (the kit's kind service). Their state carries no row id, so rowsUnder and
      // the rig and pod counts never take them.
      for (const s of l.services ?? []) {
        if (!rigs.has(s.rig)) rigs.set(s.rig, { id: s.rig, name: s.rig || "—", seats: [] });
        rigs.get(s.rig).seats.push({ node: s.key, seat: s.name, logicalId: s.key, pod: s.pod || null, kind: "service", state: { svc: s } });
      }
      byId.set(l.key, { loc: l });
      // A computer of the person's whose agents Studio knows (its roster join): read, so one with nothing on it folds into Not connected.
      // Hosted machines never do (one being set up has no agents yet), nor this Studio's own.
      machines.push({ id: l.key, name: l.name, through: l.via ? "here" : null, rigs: [...rigs.values()], ...(l.kind === "rig" ? { read: "ok", complete: true } : {}),
        agents: l.rows.filter((x) => x.net).map((r) => ({ id: r.id, name: r.name, app: r.app, goneSince: r.goneSince ?? null, state: r })) });
      for (const x of l.reached ?? []) { byId.set(`x:${x.id}`, { far: x }); machines.push({ id: `x:${x.id}`, name: x.name, through: l.key, rigs: null }); }
    } else for (const r of l.rows) {
      const a = { id: r.id, name: r.name, app: r.app, group: r.loc, goneSince: r.goneSince ?? null, state: r };
      if (r.whose === "shared") shared.push(a);
      // A person by their id where the network gives one, else by name: two members with the same name stay two people.
      else if (r.whose && r.whose !== "yours") { const k = r.whoseId ? `id:${r.whoseId}` : r.whose; if (!people.has(k)) people.set(k, { name: r.whose, agents: [] }); people.get(k)?.agents.push(a); }
      else apps.push(a);
    }
  }
  const t = buildTopology({ machines, apps, people: [...people].map(([id, p]) => ({ id, name: p.name, agents: p.agents })), shared, here: "here", now: Date.now() });
  return { ...t, byId };
}

/** A location's rigs, then each rig's pods, by name (the kit tree's order on both entrances; the lead is labelled, never moved first); a seat
 *  with no pod sits under its rig, after its pods. Each pod's seats by name.
 *  @param {Row[]} rows @param {string | null} [_lead] kept for callers; it no longer changes the order */
export function rigsOf(rows, _lead = null) {
  /** @type {Map<string, Row[]>} */ const by = new Map();
  for (const r of rows) { if (!by.has(r.rig)) by.set(r.rig, []); by.get(r.rig)?.push(r); }
  return [...by.entries()].sort(([x], [y]) => x.localeCompare(y, undefined, { sensitivity: "base", numeric: true })).map(([rig, list]) => ({ rig, rows: list, pods: podsOf(list) }));
}
/** @param {Row[]} rows @param {string | null} [_lead] */
export function podsOf(rows, _lead = null) {
  const name = (/** @type {string} */ x, /** @type {string} */ y) => x.localeCompare(y, undefined, { sensitivity: "base", numeric: true });
  /** @type {Map<string, Row[]>} */ const by = new Map();
  for (const r of rows) { if (!by.has(r.pod)) by.set(r.pod, []); by.get(r.pod)?.push(r); }
  return [...by.entries()].sort(([x], [y]) => (x === "" ? 1 : y === "" ? -1 : name(x, y)))
    .map(([pod, list]) => ({ pod, rows: [...list].sort((a, b) => name(a.name, b.name)) }));
}

/** Which chips a row counts in: everything.mjs inFilter (the one rule; a Row carries stateOf's kind, needsMe and stuck), with a
 *  disconnected chat agent counted under Offline. @param {Row} r @param {string} f */
export const inFilter = (r, f) => (f === "offline" ? r.kind === "disconnected" || r.kind === "offline" : f === "asleep" ? r.kind === "asleep"
  // Other: every agent no other chip counts, so the chips add up to All ("Working 0 · Idle 0" against "All 10" says nothing).
  : f === "other" ? !["working", "needs", "stuck", "idle", "asleep", "stopped", "offline"].some((x) => inFilter(r, x)) : rowFilter(r, /** @type {any} */ (f)));
/** A lost connection, or a seat that stopped unexpectedly, counts as news for a day; after that a connection is simply offline. */
export const LOST_RECENT_MS = 24 * 60 * 60 * 1000;
/** Needs a look: waiting at a prompt, asked you, stuck (however old), a local agent whose session runs but whose agent doesn't (a shell in
 *  front: everything sent to it goes unanswered, however long; it leaves once Core sees the agent again or the agent is stopped), or, in the
 *  last day, a network agent disconnected or a seat that stopped unexpectedly; shown first whatever the location. A disconnection with no
 *  readable last time isn't recent; an unexpected stop with none stays, since Core clears the time once it confirms the session is gone. A
 *  seat stopped on purpose and an older disconnection go to the quiet groups at the end instead (on a busy Studio they buried the one agent
 *  that needed attention). @param {Row} r @param {number} [now] */
export const needsLook = (r, now = Date.now()) => {
  if (r.needsMe || r.stuck || r.gone) return true;
  if (r.kind !== "disconnected" && r.kind !== "lost") return false;
  const t = Date.parse(r.last ?? "");
  return Number.isFinite(t) ? now - t <= LOST_RECENT_MS : r.kind === "lost";
};
/** The quiet Offline group: disconnected, and not in Needs a look ("Last seen" machines Studio can't reach stay where they are). */
export const quietOffline = (/** @type {Row} */ r, now = Date.now()) => r.kind === "disconnected" && !needsLook(r, now);
/** The quiet Stopped group: stopped on purpose, with nothing waiting on the person. */
export const quietStopped = (/** @type {Row} */ r) => r.kind === "stopped" && !needsLook(r);
/** The worst state among rows, as a dot class, or "" (a rig's dot in the tree: needs you, then stuck). @param {Row[]} rows */
export const worstOf = (rows) => (rows.some((r) => r.needsMe) ? "waiting" : rows.some((r) => r.stuck) ? "stuck" : "");
/** "3 working · 1 needs you · 1 stuck · 1 offline": only the parts that aren't zero, working always. @param {Row[]} rows */
export function stateCounts(rows) {
  const w = rows.filter((r) => r.kind === "working").length, n = rows.filter((r) => r.needsMe).length, s = rows.filter((r) => r.stuck).length,
    o = rows.filter((r) => inFilter(r, "offline")).length, i = rows.filter((r) => r.kind === "idle").length,
    x = rows.filter((r) => inFilter(r, "other")).length, z = rows.filter((r) => r.kind === "asleep").length;
  return { working: w, needs: n, stuck: s, offline: o, stopped: rows.filter((r) => r.kind === "stopped").length, lost: rows.filter((r) => r.kind === "lost").length, idle: i, asleep: z, other: x };
}

/** The rows a scope shows. @param {{ locations: Loc[], rows: Row[] }} model @param {ReturnType<typeof parseScope>} scope @param {string[]} pins */
export function rowsIn(model, scope, pins = []) {
  if (scope.kind === "pinned") return pins.map((id) => model.rows.find((r) => r.id === id)).filter((r) => !!r);
  if (scope.kind === "all") return model.rows;
  const loc = model.locations.find((l) => l.key === scope.loc); if (!loc) return [];
  if (scope.kind === "loc") return loc.rows;
  if (scope.kind === "rig") return loc.rows.filter((r) => r.rig === scope.rig);
  return loc.rows.filter((r) => r.rig === scope.rig && r.pod === scope.pod);
}

/** What a tree search finds: locations, rigs and seats whose name (or a seat's id) holds the words. @param {{ locations: Loc[] }} model @param {string} q */
export function search(model, q) {
  const w = String(q ?? "").trim().toLowerCase(); if (!w) return null;
  const hit = (/** @type {string} */ s) => s.toLowerCase().includes(w);
  const out = [];
  for (const l of model.locations) {
    if (hit(`${l.name} ${l.sub}`)) out.push({ type: "loc", loc: l });
    // A team by the name the tree shows (the kernel's "Kernel (Manager)", else its rows' rigLabel) or by its rig; the result keeps the
    // rig for its key and link.
    for (const g of rigsOf(l.rows)) if (g.rig && hit(`${g.rig} ${(g.rig !== KERNEL_RIG && g.rows.find((r) => r.rigLabel)?.rigLabel) || LWORDS.team(g.rig)}`)) out.push({ type: "rig", loc: l, rig: g.rig, rows: g.rows });
    for (const r of l.rows) if (hit(`${r.name} ${r.id}`)) out.push({ type: "seat", loc: l, row: r });
  }
  return out;
}
