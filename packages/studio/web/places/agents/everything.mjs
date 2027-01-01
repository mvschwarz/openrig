// @ts-check
// Everything at real scale.
// Every agent in this Studio, on every machine: find one in seconds (search, state filters with counts, grouping), and act (Terminal ↗,
// Talk, Answer). Kept light on the daemons (Studio stays light): no polling here; one roster read, each machine's agents as they
// arrive (the cached reads), and one read of Needs you (served from the host's cache) for 'Asked you'. A slow or offline machine
// never holds the page: its group says so.
import { html, render, nothing, mount } from "../../shell/tpl.mjs";
import { otherMachinesAgents, MWORDS, hereName, hhmm } from "./machines.mjs";
import { isNotSignedInBanner } from "./signin-banner.mjs";
import { sleepCard } from "../../kit/agent-state.mjs";   // an agent asleep: its words

export const EWORDS = {
  subtitle: (/** @type {number} */ a, /** @type {number} */ m) => `${a} agent${a === 1 ? "" : "s"} on ${m} machine${m === 1 ? "" : "s"}`,
  find: "Find an agent, rig or machine",
  filters: { all: "All", working: "Working now", needs: "Needs you", stuck: "Stuck", idle: "Idle", stopped: "Stopped", offline: "Offline" },
  group: "Group:", by: { machine: "Machine", rig: "Rig" },
  look: "Needs a look", lookMeta: (/** @type {number} */ n) => `${n} · shown first, whatever machine`,
  groupMeta: (/** @type {string} */ rigs, /** @type {number} */ n) => `${rigs ? `${rigs} · ` : ""}${n} agent${n === 1 ? "" : "s"}`,
  rigMeta: (/** @type {number} */ m, /** @type {number} */ n) => `${m} machine${m === 1 ? "" : "s"} · ${n} agent${n === 1 ? "" : "s"}`,
  expand: "Expand ▾", collapse: "Collapse ▴",
  workingNow: "Working · now", workingFor: (/** @type {number} */ n) => `Working · ${n} min`,
  idleSince: (/** @type {string} */ t) => `Idle since ${t}`, idle: "Idle", notKnown: "Not known", running: "Running",   // Core has no activity for it
  prompt: (/** @type {number} */ n) => `Waiting at a prompt · ${n} min`, promptNow: "Waiting at a prompt",
  asked: (/** @type {string} */ age) => `Asked you · ${age}`,
  offline: "Offline",
  // Its session runs but the agent doesn't (Core saw a shell in front): nothing in it will pick up a message.
  notRunning: "Stopped",
  terminal: "Terminal ↗", talk: "Talk", answer: "Answer",
  none: "No agent matches.",
  // After the person signs Claude in on Accounts, 'Now:' can still read Claude Code's own
  // 'Not logged in · Please run /login' until the agent's next turn. Claude Code takes the new sign-in on that turn, so no restart is
  // needed; these words say so instead of asking a person to run /login. Once Claude is signed in, Studio starts or wakes the agent itself
  // (views.mjs askSignin, the host's after-sign-in), so the line asks nothing of the person.
  signinWait: "Waiting for Claude to be signed in. Once it is, this clears by itself.",
};

/** The words for a seat that isn't running, or that Studio can't check, on every view. "Offline" is only for a computer that can't be reached. */
export const SEAT_WORDS = Object.freeze({ stopped: "Stopped", lost: "Stopped unexpectedly", unreadable: "Status unknown", released: "Status unknown",
  unreadableWhy: "Studio can't reach this computer's terminals to check." });
/** Which of those a seat's state is (server/places/machines.mjs nodeState); none for a seat that runs.
 *  @type {Record<string, "stopped" | "lost" | "unreadable" | "released" | undefined>} */
export const SEAT_KIND = Object.freeze({ stopped: "stopped", exited: "stopped", detached: "lost", unreadable: "unreadable", released: "released" });
const FILTERS = /** @type {const} */ (["all", "working", "needs", "stuck", "idle", "stopped", "offline"]);
// What it's saying: on-screen rows only, at most SAY_MAX per read (the host's LATEST_MAX), every SAY_MS while visible (the Wall's 3 s is
// for live tiles; a list line can be slower), and SAY_SETTLE_MS after scrolling settles.
export const SAY_MS = 15_000, SAY_MAX = 24, SAY_SETTLE_MS = 400, MACHINES_MS = 15_000;
/** One line of what an agent said: its first non-empty line, markdown marks dropped, up to 160 characters (the cell clips it further).
 *  A link reads as its words, and a path on the machine as its file's name ("Open it: [Plan](/files/…)" → "Open it: Plan";
 *  "/home/hosted/work/project/seed-labels/index.html" → "index.html"): a header or card line is words, never Markdown or a server path. */
export const sayOf = (/** @type {string} */ text) => {
  const line = String(text ?? "").split("\n").map((x) => x.trim()).find(Boolean) ?? "";
  const plain = line.replace(/!?\[([^\]\n]{0,200})\]\([^)\s]{0,2000}\)/g, "$1")
    .replace(/(^|[\s(`'"])(?:~|\/(?:home|Users|tmp|opt|var|srv|root|workspace))(?:\/[^\s)`'",;]+)*\/([^\s/)`'",;]+)/g, "$1$2")
    .replace(/^#{1,6}\s+|^[-*>]\s+|[*_`]{1,3}/g, "")
    // A seat on a Hosted box's generic rig by its name ("ada-lead@hosted" → "ada-lead"; the rig is a name the buyer never chose),
    // and Markdown's hard line break (a trailing backslash) isn't a character: "the lead of the \" read as cut off.
    .replace(/\b([A-Za-z0-9][\w-]{0,80})@hosted\b(?![\w-]|\.[\w-])/g, "$1").replace(/\\$/, "")
    .replace(/\s+/g, " ").trim();
  if (isNotSignedInBanner(plain)) return EWORDS.signinWait;
  return plain.length > 160 ? `${plain.slice(0, 159)}…` : plain;
};
const UP_STATES = new Set(["running", "working", "waiting", "idle"]);
const mins = (/** @type {string | null | undefined} */ iso, now = Date.now()) => { const t = Date.parse(iso ?? ""); return Number.isFinite(t) ? Math.max(0, Math.round((now - t) / 60000)) : null; };
const ageWords = (/** @type {string | null | undefined} */ iso) => { const m = mins(iso); return m === null ? "" : m < 1 ? "now" : m < 60 ? `${m} min` : m < 1440 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} d`; };

/** One row's facts, from Core's own reports only: its activity (working, idle, needs-input), its session state and when it last moved; an
 *  open ask to this person from it ('Asked you'); a machine that couldn't be reached (offline, as of its last read).
 *  @param {any} a @param {{ machine: string, machineId: string | null, seen?: string, asks: Map<string, string> }} where */
export function rowOf(a, where) {
  const activity = a.about?.activity ?? a.activity ?? null, last = a.about?.lastActivity ?? a.lastActivity ?? null;
  const ask = where.asks.get(where.machineId ? `${where.machineId}/${a.seat ?? a.id}` : a.id) ?? null;
  // A session whose agent Core didn't find in front (a shell is: Core's agentLiveness): nothing will pick up a message, so offline, never Idle.
  // A seat that ended, or can't be read, says that instead.
  const gone = !where.seen && !SEAT_KIND[a.state] && a.about?.agentGone === true;
  const seat = where.seen || gone ? "offline" : SEAT_KIND[a.state];
  // Asleep: Core stopped it while idle and new work wakes it, or its wake is under way (kit agent-state.mjs, Core's own fields only). It
  // reads as asleep ahead of a stopped seat, never Offline and not a problem; only a failed wake is (stuck). A machine Studio can't reach
  // says last seen, as before.
  const sleep = where.seen ? null : a.about?.sleep ?? a.sleep ?? null;
  // Only Core's own 'idle' is idle; an activity Core doesn't know (or didn't send) is 'not known', never counted as Idle.
  const kind = sleep ? (sleep.state === "wake_failed" ? "wake_failed" : "asleep") : seat ? seat : activity === "needs-input" ? "prompt" : activity === "working" ? "working" : ask ? "asked" : activity === "idle" ? "idle" : "unknown";
  return { a, id: a.id, name: a.name, rig: a.rig ?? "", pod: a.pod ?? "", app: a.app, machine: where.machine, machineId: where.machineId, seen: where.seen ?? null,
    // A prompt Core still reports while tmux can't be read waits on the person all the same.
    kind, last, ask, needsMe: kind === "prompt" || (kind === "unreadable" && activity === "needs-input") || !!ask, stuck: kind === "wake_failed", sleep, gone };   // stuck: a failed wake; a restart loop isn't a field yet, never guessed
}

/** The words for a row's state, as a person reads it. @param {ReturnType<typeof rowOf>} r */
export function stateLine(r) {
  // A machine that couldn't be reached shows its agents as last seen: never claimed offline, which isn't known.
  if (r.seen) { const t = hhmm(r.seen); return t ? MWORDS.lastSeenAt(t) : EWORDS.offline; }
  if (r.sleep) return sleepCard(r.sleep)?.words ?? EWORDS.notKnown;
  if (r.kind === "stopped" || r.kind === "lost" || r.kind === "unreadable" || r.kind === "released") return SEAT_WORDS[r.kind];
  if (r.kind === "offline" && r.gone) return EWORDS.notRunning;
  if (r.kind === "prompt") { const m = mins(r.last); return m === null ? EWORDS.promptNow : EWORDS.prompt(m); }
  if (r.kind === "working") { const m = mins(r.last); return m === null || m < 1 ? EWORDS.workingNow : EWORDS.workingFor(m); }
  if (r.kind === "asked") return EWORDS.asked(ageWords(r.ask));
  // Say what Core does know: up (a session Core reports running) but its activity unknown is 'Running', the agent
  // page chip's word; 'Not known' only when Core knows nothing about it. Either way it counts under All only.
  if (r.kind === "unknown") return UP_STATES.has(r.a?.state) ? EWORDS.running : EWORDS.notKnown;
  const t = r.last ? hhmm(r.last) : ""; return t ? EWORDS.idleSince(t) : EWORDS.idle;
}

/** Which filter chips a row counts in (a rowOf row, or the v2 Agents page's row: locations.mjs). @param {{ kind: string, needsMe: boolean, stuck: boolean }} r */
export const inFilter = (r, /** @type {typeof FILTERS[number]} */ f) => f === "all" || (f === "working" && r.kind === "working") || (f === "needs" && r.needsMe)
  || (f === "stuck" && r.stuck) || (f === "idle" && r.kind === "idle")
  || (f === "stopped" && (r.kind === "stopped" || r.kind === "lost")) || (f === "offline" && r.kind === "offline");

/** Groups for the chosen grouping, with 'Needs a look' first (waiting at a prompt, stuck, or on a machine that can't be reached).
 *  @param {ReturnType<typeof rowOf>[]} rows @param {"machine" | "rig"} by */
export function groupsOf(rows, by) {
  const look = rows.filter((r) => r.kind === "prompt" || r.stuck || r.kind === "lost" || r.kind === "offline");
  const rest = rows.filter((r) => !look.includes(r)), out = [];
  if (look.length) out.push({ key: "look", name: EWORDS.look, meta: EWORDS.lookMeta(look.length), rows: look, look: true });
  const keyOf = (/** @type {ReturnType<typeof rowOf>} */ r) => (by === "rig" ? r.rig || "—" : r.machineId ?? "");   // a machine by its id: two unnamed ones stay two
  const order = [...new Set(rows.map(keyOf))];
  for (const k of order) {
    const rs = rest.filter((r) => keyOf(r) === k), all = rows.filter((r) => keyOf(r) === k);
    if (!rs.length) continue;
    const meta = by === "rig" ? EWORDS.rigMeta(new Set(all.map((r) => r.machineId ?? "")).size, all.length) : EWORDS.groupMeta([...new Set(all.map((r) => r.rig).filter(Boolean))].join(", "), all.length);
    // Herdr opens only this machine's terminals: the whole machine for its group, a rig for a rig group with agents here.
    const here = all.some((r) => !r.machineId);
    out.push({ key: `${by}:${k}`, name: by === "machine" ? all[0]?.machine ?? k : k, meta, rows: rs, machineId: by === "machine" ? all[0]?.machineId ?? null : null,
      herdr: !here ? null : by === "machine" ? { all: true } : k !== "—" ? { rig: k } : null });
  }
  return out;
}
