// Machines: the place server for the other machines this Studio steers (/api/places/machines/*).
// One account's Studio shows all of the account's machines.
//
// Home's Core keeps the list: its host registry (GET /api/hosts), one entry per machine it paired (a hosted machine) or was given by
// address (the person's own computer on their tailnet). A machine's agents come through Core's read-through: GET /api/ps?host=<id> and
// /api/rigs/<rigId>/nodes?host=<id>. Core forwards only allowlisted GET reads (domain/hosts/read-through.ts), with the bearer kept
// daemon-side; this server adds two rules of its own:
//   - the host id is checked against home's own registry before any read, and is never passed through raw;
//   - only an id, a name (from the entry's notes when one was written, else the id), whether Core can reach the machine (and relay its
//     terminal), and its own page (an https origin parsed from the entry's notes) leave this server. No address, bearer pointer or other note does.
// Reads only. Work for another machine's agent goes through the lead for now (Core's queue create forwards with hostId); Studio itself
// makes no new write.
//   GET /            { machines: [{ id, name, reach, terminal?: true, terminalReason? }] }   (or { machines: [], why })
//   GET /<id>/agents { machine: { id, name, page?, ssh?, terminal? }, agents: [...], services?: [...], unreadRigs?, readAt?, why? }
import { readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import path from "node:path";
import { pairedNameOf } from "../../web/places/agents/names.mjs";   // one name per machine, as the Agents tree shows it
import { promptCommandOf, promptProgramOf } from "./lib/prompt-command.mjs";
const HOST_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SEAT = /^[^\s@]{1,120}@[^\s@]{1,120}$/;
// The machine's own page (an added machine has its own page, with Accounts, behind the same OpenRig sign-in), as
// it's written into home's host entry notes ('page https://<host>'). An https origin only; anything else is no page.
const PAGE = /(?:^|; )page (https:\/\/[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?(?::\d{1,5})?)(?=$|[;\s])/;
export const pageOf = (notes) => { const m = PAGE.exec(String(notes ?? "")); return m ? m[1] : null; };
// How a person reaches the machine's shell: the operator's own connection command, as written into the same notes ('ssh …' up to the next
// ';', options included, e.g. 'ssh -p 2222 ubuntu@box-02'). It's shown as text for the person to run, never run here. The first half of the
// exact step a page prints where this Studio can't do it yet; the seat's attach command is the second. Core's registry holds only the
// daemon's address, so without the note the page names the machine and nothing is derived from that address or a name.
// An operator's real command runs long (several -o options run to a few hundred characters), so up to 600.
const SSH = /(?:^|; )(ssh [^;\x00-\x1f\x7f]{1,600}?)\s*(?=$|;)/;
export const sshOf = (notes) => { const m = SSH.exec(String(notes ?? "")); return m ? stepText(m[1], 600) : null; };
/** A command a page prints for a person to paste: no control or invisible format characters (\p{Cf}: zero-width and direction marks), so
 *  what's shown is what pastes. @param {unknown} v @param {number} max */
export const stepText = (v, max = 300) => { if (typeof v !== "string") return null; const t = v.replace(/[\x00-\x1f\x7f]|\p{Cf}/gu, "").trim(); return t && t.length <= max ? t : null; };   // never cut: a cut command pastes wrong
// The machine's person-facing name, as written into the same notes ('name <label>': the label its
// machine page shows). Core's host entry has no name field, so without it the id is the name. Plain text only, up to 60 characters; it's
// drawn as text, never markup.
const NAME = /(?:^|; )name ([^;\x00-\x1f\x7f]{1,60})(?=$|;)/;
// A machine with no name note reads "Unnamed machine" (one name per thing): never its raw id, which stays the key and
// shows only as its own detail ('ID').
export const UNNAMED_MACHINE = "Unnamed machine";
export const nameOf = (notes) => { const m = NAME.exec(String(notes ?? "")); const n = m ? m[1].trim() : ""; return n || null; };
// The directory's Hosted records and every network Core holds a directory for, kept on the list's value under symbols (JSON never sends them).
const HOSTED = Symbol("hosted directory records"), NETS = Symbol("directory networks");
/** The network's Hosted machines by name. When Core holds directories for several networks and the one this Studio shows is among them,
 *  only that network's (a Mac in network A, with a Hosted machine, and B, without, named A's on B too); otherwise all of them.
 *  @param {{ net: string | null, name: string }[]} recs @param {Set<string>} nets @param {string | null} desk */
export const hostedNames = (recs, nets, desk) => {
  const pick = desk && nets.size > 1 && nets.has(desk) ? recs.filter((x) => x.net === desk) : recs;
  return [...new Set(pick.map((x) => x.name))].slice(0, 10);
};
export const LIST_MS = 15_000;          // home's list is reused this long (Core probes each machine on every list read)
export const AGENTS_MS = 15_000;        // a machine's agents are reused this long (5 s missed on every tab switch; the list is 15 s too)
export const NAME_RETRY_MS = 60_000;   // names(): a background read of an unnamed machine's agents is tried again after this
// A slow machine is read again at most this often, doubling while it stays slow (no reads piling onto a struggling machine).
export const SLOW_FIRST_MS = 30_000, SLOW_MAX_MS = 5 * 60_000;
export const KEEP_MS = 10 * 60_000;     // a machine that can't be read shows its last good agents this long, marked with when
export const SAVE_AT_MS = 5 * 60_000;   // the same agents read again: their saved time is written at most this often
const MAX_MACHINES = 20, MAX_RIGS = 50, MAX_AGENTS = 300, AT_ONCE = 4;
export const WORDS = {
  list: "Your other machines couldn't be listed just now. Check again in a moment.",
  unknown: "That machine isn't connected to your Studio.",
  unreachable: (name) => `${name} couldn't be reached just now.`,
  lastSeen: (name) => `${name} couldn't be reached just now. These are its agents as last seen.`,
  // A machine that answered too slowly (Core reached it, or hasn't said it can't): slow, never unreachable.
  slow: (name) => `${name} is slow right now.`,
  slowLastSeen: (name) => `${name} is slow right now. These are its agents as last seen.`,
  // A paired machine's Terminal: the host's plain refusals before it opens anything.
  noTerminal: (name) => `${name}'s terminals can't be opened from this Studio.`,
  notNow: (name) => `That agent isn't on ${name} now.`,
};
// A paired machine's Terminal (Core's relay): GET /api/hosts says per machine whether Core can relay its terminal
// (terminal: true) or why not (terminalReason, in the same words as the relay's close codes). Only these words pass; an older Core has no
// field at all, which reads as no terminal.
export const TERMINAL_REASONS = Object.freeze(["ssh-only", "refused", "credential", "unavailable", "invalid-entry"]);   // + invalid-entry
const terminalOf = (h) => (h.terminal === true ? { terminal: true } : TERMINAL_REASONS.includes(h.terminalReason) ? { terminalReason: h.terminalReason } : {});
const enc = encodeURIComponent;
const str = (v, max = 200) => (typeof v === "string" && v ? v.slice(0, max) : null);

/** A Core node's state in the words the Agents place uses (its stateWord). Anything else is unknown, never guessed. */
export function nodeState(n) {
  if (n?.intentionallyStopped === true) return "stopped";
  const s = n?.sessionStatus;
  return s === "running" || s === "detached" || s === "starting" ? s : s === "exited" || s === "failed" ? "exited" : "unknown";
}

// A lead whose Claude wasn't signed in read "Idle", since only the session and the activity were read.
// Core holds a seat whose startup waits on a person (a sign-in, a trust or approval prompt) as startupStatus 'attention_required', with
// its reason in latestError ('Startup requires attention: <reason>', node-inventory getLatestError), while its activity can still read
// idle. Such a seat is waiting at a prompt (the Agents place's needs-input), never Idle. A fresh hosted lead can also have finished
// startup while Core reports needsAttention + provider_auth_error; that is sign-in evidence too.
// It's a sign-in only in Core's own words for one: Codex's login prompt ('Codex needs you to sign in …', as host.mjs aboutOf reads it),
// Claude's ('… cannot continue until the user logs in.'), and Codex's refused token ('… must sign in again …'). Never Claude's own wording.
const CORE_SIGNIN = { codex: /Codex needs you to sign in|must sign in again/i, "claude-code": /cannot continue until the user logs in/i };
const SIGNIN_APP = { "claude-code": "claude", codex: "codex" };   // web/places/agents/signin-banner.mjs SIGNIN_HINT's keys
// A provider_auth_error also occurs on a never-signed-in machine. It proves a sign-in is needed, not that one existed. The local host
// combines coreAuthError with the Sign in app's account evidence. Codex's refused-token words themselves prove an earlier credential.
const SIGNIN_LOST = { codex: /must sign in again/i };
export function startupOf(n) {
  forgetAnsweredIfClear(n);
  if (n?.needsAttention === true && n.agentActivity?.reason === "provider_auth_error") {
    answered.delete(answeredKey(n));   // signed out again: an earlier answer no longer holds
    const app = SIGNIN_APP[n.runtime] ?? null;
    // When Core saw it (the StopFailure's eventAt; sampledAt is only when it was read): a sign-in made after it can't have stopped working
    // (the error lasts until the agent's next turn, past a first sign-in).
    const at = typeof n.agentActivity.eventAt === "string" && !Number.isNaN(Date.parse(n.agentActivity.eventAt)) ? n.agentActivity.eventAt : null;
    return { needsInput: app ? "sign_in" : "startup", signinNeeded: app, coreAuthError: !!app, ...(app && at ? { signinErrorAt: at } : {}) };
  }
  if (n?.startupStatus !== "attention_required") return null;
  const err = String(n.latestError ?? ""), app = CORE_SIGNIN[n.runtime]?.test(err) ? SIGNIN_APP[n.runtime] ?? null : null;
  // A startup sign-in the agent has since answered isn't a sign-in any more (contextPendingOf says what's left).
  if (app && answeredSince(n)) return null;
  return { needsInput: app ? "sign_in" : "startup", signinNeeded: app, signinLost: !!app && !!SIGNIN_LOST[n.runtime]?.test(err) };
}
/** A seat its provider stopped for usage: Core's arbitrated typed usage limit (activityState.usageLimit: a limit ended its last turn and no
 *  newer turn started), with the reset Core read, or null when Core stated none: { resetsAt }. An older Core with no arbitrated state
 *  (activityState absent) is read from its latest activity's usage_limit reason; a present activityState without one is no limit.
 *  null when nothing says so. A stopped seat has no limit to report. @param {any} n */
export function usageLimitOf(n) {
  if (!n || typeof n !== "object") return null;
  const st = nodeState(n); if (st === "stopped" || st === "exited" || st === "detached") return null;
  const at = (/** @type {unknown} */ v) => (typeof v === "string" && v && !Number.isNaN(Date.parse(v)) ? v : null);
  if (n.activityState && typeof n.activityState === "object") {
    const u = n.activityState.usageLimit;
    return u && typeof u === "object" ? { resetsAt: at(u.resetsAt) } : null;
  }
  if (n.activityState === undefined && n.agentActivity?.reason === "usage_limit") return { resetsAt: at(n.agentActivity.resetsAt) };
  return null;
}
/** A seat that started without its setup notes. Its startup was held at Claude's or Codex's sign-in (Core's own words), the person signed in,
 *  and it has answered since (answeredSince). But Core doesn't deliver the startup context it held back, so it stays
 *  attention_required and the seat works without it. So it isn't signed out, and it isn't fine: { continuable, why? }, where
 *  continuable is Core's own startupContinuable (its continue delivers the held startup to the same conversation). null otherwise. Retire
 *  with the sign-in rule once Core delivers the context itself after the sign-in. @param {any} n */
export function contextPendingOf(n) {
  if (n?.startupStatus !== "attention_required") return null;
  const app = CORE_SIGNIN[n.runtime]?.test(String(n.latestError ?? "")) ? SIGNIN_APP[n.runtime] ?? null : null;
  if (!app || !answeredSince(n)) return null;
  const why = typeof n.startupContinuableReason === "string" ? n.startupContinuableReason.replace(/[\x00-\x1f]/g, " ").trim().slice(0, 200) : "";
  // Core's own startupContinuable where it reports it; a Core without the field (0.7.29) offers the continue in its error text only when the
  // held startup is the one to continue ("rig seat continue"; a staged paste names a fresh launch instead, which isn't this).
  const continuable = "startupContinuable" in n ? n.startupContinuable === true : /\brig seat continue\b/.test(String(n.latestError ?? ""));
  return { continuable, ...(why ? { why } : {}) };
}
// Once answered, a startup sign-in stays answered. Core ages a hook record out after 5 minutes (AGENT_ACTIVITY_FRESHNESS_MS): it's then
// served stale (state unknown, reason stale_runtime_hook, its rawEvent and eventAt kept) or replaced by a pane or motion reading, so the
// completed turn isn't visible again until the agent's next one. What Studio saw is remembered per seat and startup attention (its error
// text, and its session start where Core reports one). A new auth failure (needsAttention + provider_auth_error, startupOf's first
// rule) wins whatever is remembered, and the memory goes when Core's startup attention clears.
const ANSWERED_MAX = 500;
const answered = new Map();   // `${nodeId}\n${rigId}\n${seat}\n${latestError}\n${sessionStartedAt}` -> when it was seen answered
// Scoped to the node itself (Core's nodeId and rigId, unique per machine): two machines' seats of one name (two Hosted boxes'
// workshop-lead@hosted on one network) never share an answer or forget each other's.
const nodeScope = (/** @type {any} */ n) => `${String(n?.nodeId ?? "")}\n${String(n?.rigId ?? "")}\n${String(n?.canonicalSessionName ?? n?.sessionName ?? "")}\n`;
const answeredKey = (/** @type {any} */ n) => `${nodeScope(n)}${String(n?.latestError ?? "")}\n${String(n?.sessionStartedAt ?? "")}`;
/** Tests: forget what was seen. */
export const _forgetAnswered = () => answered.clear();
/** Whether this seat's startup sign-in is answered: Core's own hook record shows a completed turn in this session (a Stop or
 *  PostToolBatch from the runtime hook, not a provider auth failure, newer than the session's start where Core reports it, fresh or aged out
 *  by time alone, never another occupant's), or Studio saw one earlier for this same startup attention. @param {any} n */
export function answeredSince(n) {
  const a = n?.agentActivity, key = answeredKey(n), seat = !!(n?.canonicalSessionName ?? n?.sessionName);
  if (a?.reason === "provider_auth_error") { answered.delete(key); return false; }
  const aged = a?.stale === true && a.reason === "stale_runtime_hook";   // only time made it stale; never a generation mismatch
  const turn = !!a && a.evidenceSource === "runtime_hook" && (a.stale !== true || aged) && (a.rawEvent === "Stop" || a.rawEvent === "PostToolBatch");
  const at = Date.parse(String(a?.eventAt ?? "")), start = Date.parse(String(n?.sessionStartedAt ?? ""));
  if (turn && Number.isFinite(at) && (!Number.isFinite(start) || at > start)) {
    if (seat) { answered.delete(key); answered.set(key, Date.now()); if (answered.size > ANSWERED_MAX) answered.delete(answered.keys().next().value); }
    return true;
  }
  return seat && answered.has(key);
}
/** A seat whose startup attention is over: what Studio remembered of its answer goes. @param {any} n */
export function forgetAnsweredIfClear(n) { if (n?.startupStatus !== "attention_required") { const p = nodeScope(n); for (const k of answered.keys()) if (k.startsWith(p)) answered.delete(k); } }

/** One service of another machine (a terminal or infrastructure node, Core's nodeKind 'infrastructure'): shown in the Agents tree as a
 *  service, never counted, listed or asked, so the tree matches the network's (the kit's kind service). @param {any} n @param {string} machineId */
export function serviceOf(n, machineId) {
  if (!n || typeof n !== "object" || n.nodeKind !== "infrastructure") return null;
  const seat = str(n.canonicalSessionName, 241); if (!seat || !SEAT.test(seat)) return null;
  const [name, rig] = seat.split("@");
  return { id: `m:${machineId}:${seat}`, seat, name, rig: str(n.rigName) ?? rig,
    pod: Object.prototype.hasOwnProperty.call(n, "podNamespace") ? str(n.podNamespace, 80) ?? "" : (str(n.logicalId) ?? "").split(".")[0], state: nodeState(n) };
}

/** One agent of another machine, from its Core node (NodeInventoryEntry). Infrastructure nodes (serviceOf) and nodes with no session aren't agents. */
/** One Core's address, for telling one machine added twice from two machines: scheme, host and port, lowercased. @param {unknown} url */
export function addressKey(url) {
  if (typeof url !== "string" || !url) return null;
  try { const u = new URL(url); return `${u.protocol}//${u.host}`.toLowerCase(); } catch { return null; }
}

export function agentOf(n, machineId) {
  if (!n || typeof n !== "object" || n.nodeKind === "infrastructure") return null;
  const seat = str(n.canonicalSessionName, 241); if (!seat || !SEAT.test(seat)) return null;
  const [name, rig] = seat.split("@");
  // A seat whose session isn't running there (stopped, exited, detached) keeps Core's last startup state (a sign-in it waited on, say), but
  // nothing waits on it now: no sign-in or startup prompt is reported for it, so Sign-ins and Needs you don't count it.
  const st = nodeState(n), startup = st === "stopped" || st === "exited" || st === "detached" ? null : startupOf(n);
  return { id: `m:${machineId}:${seat}`, seat, name, rig: str(n.rigName) ?? rig, app: str(n.runtime, 40), pod: Object.prototype.hasOwnProperty.call(n, "podNamespace") ? str(n.podNamespace, 80) ?? "" : (str(n.logicalId) ?? "").split(".")[0],
    state: st, model: str(n.model, 80), role: str(n.role, 80),
    // The seat's own attach command on its machine, as Core gives it (rig ps): the exact step a page prints where Studio can't do it yet.
    attach: stepText(n.tmuxAttachCommand, 300),
    // Core's own activity and when it last moved, for Everything's states (working, idle, needs-input; 'Idle since …').
    // Core's ARBITRATED activity (activityState.display), as home's own roster reads it (host aboutOf), never the raw agentActivity sample,
    // which goes 'unknown' when its hook is stale (seen: display idle, agentActivity unknown/stale_runtime_hook).
    activity: startup ? "needs-input" : ["working", "idle", "needs-input", "unknown"].includes(n.activityState?.display) ? n.activityState.display : null,
    needsInput: startup ? startup.needsInput : typeof n.activityState?.needsInput?.reason === "string" ? n.activityState.needsInput.reason.slice(0, 40) : null,
    promptCommand: startup ? null : promptCommandOf(n),   // what a Codex approval asks to run (prompt-command.mjs), for Needs you's card
    promptProgram: startup ? null : promptProgramOf(n),   // the program a Claude prompt names (its arguments hidden)
    signinNeeded: startup?.signinNeeded ?? null, signinLost: startup?.signinLost === true, ...(startup?.signinErrorAt ? { signinErrorAt: startup.signinErrorAt } : {}),
    ...((cp) => (cp ? { contextPending: cp } : {}))(contextPendingOf(n)),
    ...((u) => (u && !startup ? { usageLimit: u } : {}))(usageLimitOf(n)),   // out of usage on its plan: why it stopped, and when it resumes
    lastActivity: [n.lastActivityAt, n.lastActivity].find((v) => typeof v === "string" && !Number.isNaN(Date.parse(v))) ?? null };
}

/** The mark on a machine list whose read went wrong (a symbol, so it never reaches a page's JSON). */
const LIST_FAILED = Symbol("list read failed");
/** The mark on a list read that Forget made old while it was out (never published, never read on). */
const LIST_OLD = Symbol("list read made old");

export function createMachines({ now = Date.now, keepFile = null } = {}) {
  // listGen: Forget (drop) makes every list read still out old: its answer is never published (the list, a machine's reach), and an agents
  // read waiting on it stops there rather than read or save a machine Forget dropped.
  let list = null, listFlight = null, listGen = 0;
  const byMachine = new Map(), flights = new Map(), nameTried = new Map();   // nameTried: when names() last started a background read
  // A part read's answer while a whole one stays kept (byMachine): reused for AGENTS_MS like a whole one, never saved or shown as last seen.
  const partOf = new Map();
  // slowness: a machine whose last agents read was only slow, and when it may be read again ({ wait, until }); gone once it answers or can't be reached.
  const slowness = new Map();
  // The reach Core's latest /api/hosts check gave each machine (a list read or an agents request), so a read that started before it
  // changed still answers to it.
  const reachNow = new Map();
  // Each machine's link generation: Forget or a new link (drop) moves it on, so a read that began before never writes back what it found.
  const linkGen = new Map();
  // busy: a slow machine's load as Core reports it (GET /api/ps/resources, read once per slow spell, in the background), so the page can say
  // why it's slow: { load: the last minute's load per CPU, cpu: percent busy } when either is high; gone once it answers.
  const busyOf = new Map();

  // One machine, one name. A name the person gave always wins, in every state: a machine linked without Tailscale
  // is linked under the name they typed (its entry id). Where nobody typed one, the rule (Core's name or the entry note's, else its one
  // rig, else the id) is taken once, the first time it gives more than the id, and kept, so a machine's name never changes because its
  // link is down. Kept in <dataDir>/machine-names.json across restarts; Forget drops it.
  const given = new Set();
  // A name Core or the entry note gave is kept for good; a fallback (its one rig) is kept only until such a name arrives, so
  // two machines running one 'kernel' rig don't share a name once Core names them.
  const fallback = new Set();
  let keepPath = keepFile, kept = /** @type {Map<string, string> | null} */ (null);
  const keptNames = () => {
    if (kept) return kept;
    kept = new Map();
    try {
      const j = keepPath ? JSON.parse(readFileSync(keepPath, "utf8")) : null;
      for (const [k, v] of Object.entries(j?.names ?? {})) if (HOST_ID.test(k) && typeof v === "string" && v.trim()) kept.set(k, v.trim().slice(0, 60));
      for (const k of Array.isArray(j?.fallback) ? j.fallback : []) if (kept.has(k)) fallback.add(k);
    } catch { /* none kept yet */ }
    return kept;
  };
  const saveKept = () => {
    if (!keepPath || !kept) return;
    try {
      mkdirSync(path.dirname(keepPath), { recursive: true });
      const tmp = `${keepPath}.tmp`;
      writeFileSync(tmp, `${JSON.stringify({ names: Object.fromEntries(kept), ...(fallback.size ? { fallback: [...fallback] } : {}) }, null, 1)}\n`, { mode: 0o600 });
      renameSync(tmp, keepPath);
    } catch { /* kept for this run only */ }
  };
  // Each machine's last good agents, kept in <dataDir>/machine-agents.json across restarts, so after a restart a machine that's slow or out
  // of reach shows its agents as last seen, with when, never none while it can't be read. The file is written when any machine's agents
  // change, and when a machine's latest good read is SAVE_AT_MS or more past the time saved for it (each machine its own clock: savedAt),
  // so a restart dates each machine from a recent good read, and KEEP_MS counts from it, without a write on every read.
  let agentsPath = /** @type {string | null} */ (null), agentsLoaded = false, agentsSaved = "";
  const savedAt = new Map();   // each machine's read time as the file has it
  const loadAgents = () => {
    if (agentsLoaded || !agentsPath) return;
    agentsLoaded = true;
    try {
      const j = JSON.parse(readFileSync(agentsPath, "utf8"));
      for (const [id, v] of Object.entries(j?.machines ?? {})) {
        const e = /** @type {any} */ (v);
        // restored: shown as last seen, never taken as this run's fresh read (a seat admitted to a terminal, or Needs you's cards).
        if (HOST_ID.test(id) && !byMachine.has(id) && Number.isFinite(e?.at) && Array.isArray(e?.value?.agents)) byMachine.set(id, { at: e.at, value: e.value, restored: true });
      }
      // What saveAgents compares (each machine's agents, not when they were read): an unchanged list after a restart writes nothing.
      agentsSaved = JSON.stringify(Object.fromEntries([...byMachine].map(([id, v]) => [id, v.value])));
      for (const [id, v] of byMachine) savedAt.set(id, v.at);
    } catch { /* none kept yet */ }
  };
  const saveAgents = () => {
    if (!agentsPath) return;
    const machinesNow = Object.fromEntries([...byMachine].map(([id, v]) => [id, { at: v.at, value: v.value }]));
    const values = JSON.stringify(Object.fromEntries([...byMachine].map(([id, v]) => [id, v.value])));
    // The same agents, and every machine's saved time recent enough: nothing written.
    if (values === agentsSaved && [...byMachine].every(([id, v]) => v.at - (savedAt.get(id) ?? -Infinity) < SAVE_AT_MS)) return;
    try {
      mkdirSync(path.dirname(agentsPath), { recursive: true });
      const tmp = `${agentsPath}.tmp`;
      writeFileSync(tmp, `${JSON.stringify({ machines: machinesNow })}\n`, { mode: 0o600 });
      renameSync(tmp, agentsPath); agentsSaved = values;
      savedAt.clear(); for (const [id, v] of byMachine) savedAt.set(id, v.at);
    } catch { /* kept for this run only */ }
  };
  /** This Studio's data directory: the kept names and each machine's last good agents live there. Set at the host's start, and on each
   *  read of the place. @param {string | null | undefined} dir */
  const useDataDir = (dir) => {
    if (!dir) return;
    useKeepFile(path.join(dir, "machine-names.json"));
    const f = path.join(dir, "machine-agents.json");
    if (f !== agentsPath) { agentsPath = f; agentsLoaded = false; }
    loadAgents();
  };
  const useKeepFile = (/** @type {string | null} */ f) => {
    if (!f || f === keepPath) return;
    const mem = kept; keepPath = f; kept = null;
    if (mem?.size) { const k = keptNames(); let added = false; for (const [id, n] of mem) if (!k.has(id)) { k.set(id, n); added = true; } if (added) saveKept(); }
  };
  /** The machine's one name. keep: this read may fix it (a name Core or the entry note gave, or a fresh read of its agents). */
  const nameFor = (/** @type {{ id: string, name?: string, unnamed?: boolean }} */ m, /** @type {any[] | undefined} */ agentList, keep = false) => {
    if (given.has(m.id)) return m.id;
    const k = keptNames().get(m.id), core = !m.unnamed && m.name ? m.name : null;
    // A name from Core (or the entry note) wins, and is kept: a machine renamed on its own Core shows its new name. The kept
    // name stands only while Core gives none (its link is down, or it reports no name).
    if (core) { if (keep && (k !== core || fallback.has(m.id))) { keptNames().set(m.id, core); fallback.delete(m.id); saveKept(); } return core; }
    if (k) return k;
    const live = pairedNameOf(null, m.id, agentList);
    if (keep && live !== m.id) { keptNames().set(m.id, live); fallback.add(m.id); saveKept(); }
    return live;
  };

  async function machines(daemon) {
    if (list && now() - list.at < LIST_MS) return list.value;
    if (listFlight) return listFlight;
    const gen = listGen;
    const flight = (async () => {
      const r = await daemon("/api/hosts").catch(() => ({ status: 0, body: null }));
      // Old: agents() stops on it (LIST_OLD), and for team recovery it's a list read that went wrong (LIST_FAILED), never a sure empty list.
      if (gen !== listGen) return { machines: [], why: WORDS.list, [LIST_OLD]: true, [LIST_FAILED]: true };
      // A failed read isn't kept: the next one asks again. The machines last listed still answer their own agents' reads (below). LIST_FAILED
      // (never sent to a page): the read went wrong (anything but a Core with no list, 404), so a count built on it isn't a sure one.
      if (r.status !== 200 || !Array.isArray(r.body?.hosts)) return { machines: [], why: WORDS.list, ...(r.status === 404 ? {} : { [LIST_FAILED]: true }) };
      // Only http entries and machines that dial in: Core's read-through refuses an SSH-declared host. 'local' is Core's own name for this machine,
      // and an entry Core marks self: true is this machine too (a registry entry that names its own daemon): it's listed once, as this machine.
      const seen = new Set(), seenAt = new Set(), out = [];
      for (const h of r.body.hosts) {
        // A machine that dials this home in (transport: reverse) reads through the same routes, over its channel.
        if (!h || (h.transport !== "http" && h.transport !== "reverse") || typeof h.id !== "string" || !HOST_ID.test(h.id) || h.id === "local" || h.self === true || seen.has(h.id)) continue;
        const page = pageOf(h.notes);
        // Core's own name for the machine (hosts[].name, its configured name, else its hostname, else its rig; null when unknown),
        // first; then the entry note; then the tree's fallback (names.mjs pairedNameOf) where a page needs one. Two Cores on one box
        // share a hostname: they're told apart below.
        // machine-name.js (host.name, then hostname, then a single rig, then null) never falls back to the entry's id, so a
        // Core-reported name equal to it is a real name (#5104) - reported, not necessarily Core's own: the network directory
        // can fill the name in too. On that collision the entry note still wins when one is written - an explicit display name
        // beats a name that only mirrors the id; with no note the Core-reported name itself shows (named, below).
        const coreName = typeof h.name === "string" ? h.name.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 60) : "";
        const name = coreName && coreName !== h.id ? coreName : nameOf(h.notes) ?? (coreName || null);
        // The same Core added twice (one address under two entries) is one machine: listed once, under its first entry.
        const at = h.transport === "http" ? addressKey(h.url) : null;
        if (at && seenAt.has(at)) continue;
        if (at) seenAt.add(at);
        const link = h.transport === "reverse" && ["connected", "down", "refused", "never-connected"].includes(h.link?.state) ? { link: h.link.state } : {};
        if (h.transport === "reverse") given.add(h.id); else given.delete(h.id);
        const shown = nameFor({ id: h.id, name: name ?? undefined, unnamed: !name }, byMachine.get(h.id)?.value.agents, !!name);
        const named = given.has(h.id) || !!name || shown !== h.id;
        const ssh = sshOf(h.notes);
        seen.add(h.id); out.push({ id: h.id, name: named ? shown : UNNAMED_MACHINE, ...(named ? {} : { unnamed: true }), reach: h.status === "reachable" || h.status === "unreachable" ? h.status : "unknown", ...(page ? { page } : {}), ...(ssh ? { ssh } : {}), ...terminalOf(h), ...link,
          // The machine's own id as its network's directory names it (Core's machineId: the id it declared, learned or reports over its
          // link), so the network's entry for the same computer joins this one and it's listed once (web locations.mjs).
          ...(typeof h.machineId === "string" && HOST_ID.test(h.machineId) ? { machineId: h.machineId } : {}) });
        reachNow.set(h.id, out[out.length - 1].reach);   // the fresh reach, for a read already in flight (agents() below)
        if (out.length >= MAX_MACHINES) break;
      }
      // Two machines that would read alike (two Cores on one box, both named by its hostname) are told apart by their entry ids.
      const count = new Map();
      for (const m of out) if (!m.unnamed) count.set(m.name.toLowerCase(), (count.get(m.name.toLowerCase()) ?? 0) + 1);
      for (const m of out) if (!m.unnamed && (count.get(m.name.toLowerCase()) ?? 0) > 1 && m.name !== m.id) m.name = `${m.name} (${m.id})`;
      // The network's Hosted machines, as Core's machine directory lists them on /api/hosts (directory records of kind "hosted"; Core keeps
      // no route addresses, so names only): a self-hosted Studio's add page points to the Hosted route with them.
      const dirs = r.body.hosts.flatMap((h) => (Array.isArray(h?.directory) ? h.directory.filter((d) => d && typeof d === "object").map((d) => ({ h, d })) : []));
      const nets = new Set(dirs.map(({ d }) => d.networkId).filter((n) => typeof n === "string" && n));
      const recs = dirs.filter(({ d }) => d.kind === "hosted").map(({ h, d }) => ({ net: typeof d.networkId === "string" ? d.networkId : null, name: String(d.displayName || h.name || "").trim() })).filter((x) => x.name);
      const hostedInNetwork = hostedNames(recs, nets, null);
      const value = { machines: out, ...(hostedInNetwork.length ? { hostedInNetwork } : {}), [HOSTED]: recs, [NETS]: nets };
      list = { at: now(), value };
      return value;
    })().finally(() => { if (listFlight === flight) listFlight = null; });
    listFlight = flight;
    return flight;
  }

  /** One machine's agents and services from its rigs' node lists (null: a rig that couldn't be read), within the bounds; what the bounds
   *  left out is counted (truncated), so a page can say there are more rather than look complete. @param {(any[] | null)[]} groups
   *  @param {string[]} unreadRigs @param {any} m @param {number} rigsLeft rigs past MAX_RIGS, never read */
  function agentsFrom(groups, unreadRigs, m, rigsLeft) {
    // Left-out agents and services are counted apart, so a page never says more agents were left out than were.
    const agents = [], services = [], ids = new Set(); let agentsLeft = 0, servicesLeft = 0;
    for (const nodes of groups) for (const n of nodes ?? []) {
      const s = serviceOf(n, m.id);
      if (s) { if (ids.has(s.id)) continue; if (services.length < MAX_AGENTS) { ids.add(s.id); services.push(s); } else servicesLeft++; continue; }
      const a = agentOf(n, m.id); if (!a || ids.has(a.id)) continue;
      if (agents.length >= MAX_AGENTS) { agentsLeft++; continue; }
      ids.add(a.id); agents.push(a);
    }
    return { agents, ...(services.length ? { services } : {}), ...(unreadRigs.length ? { unreadRigs } : {}),
      ...(rigsLeft || agentsLeft || servicesLeft ? { truncated: { rigs: rigsLeft, agents: agentsLeft, services: servicesLeft } } : {}) };
  }

  async function readAgents(daemon, m) {
    const q = `host=${enc(m.id)}`;
    // One trip first: every rig's nodes at once (Core's GET /api/rigs/nodes, the same nodes as each rig's own read). An older Core (404), a
    // home that doesn't forward it (403), or a failed batch (it fails whole when one rig can't be read): the per-rig read, which names that
    // rig. A slow batch too: the whole machine's nodes in one answer can take longer than Core's read-through waits on a loaded machine
    // with many rigs, while each rig's own answer is small and still comes in time. Only a machine slow on those as well reads slow. The
    // back-off and one read in flight per machine still bound how often it's asked.
    // model=false: without each seat's model observation, which nothing here reads (agentOf takes the configured model) and which on a
    // loaded machine is nearly all of the read's time (a loaded Mac: 6.7 s with it, 0.2 s without). Each rig's own read asks the same.
    const all = await daemon(`/api/rigs/nodes?${q}&model=false`).catch(() => ({ status: 0, body: null }));
    const byRig = all.status === 200 && all.body && typeof all.body.rigs === "object" && all.body.rigs && !Array.isArray(all.body.rigs) ? all.body.rigs : null;
    if (byRig) {
      const lists = Object.values(byRig);
      return agentsFrom(lists.slice(0, MAX_RIGS).map((n) => (Array.isArray(n) ? n : [])), [], m, Math.max(0, lists.length - MAX_RIGS));
    }
    const ps = await daemon(`/api/ps?${q}`).catch(() => ({ status: 0, body: null }));
    // Classified by the fallback's own answer: a refused list after a slow batch is couldn't be reached, never slow.
    if (ps.status !== 200 || !Array.isArray(ps.body)) return slowAnswer(ps, m) ? { slow: true } : null;
    const listed = ps.body.filter((e) => e && typeof e.rigId === "string" && e.rigId), rigs = listed.slice(0, MAX_RIGS);
    const groups = new Array(rigs.length); let next = 0, slowRigs = 0;
    await Promise.all(Array.from({ length: Math.min(AT_ONCE, rigs.length) }, async () => {
      while (next < rigs.length) {
        const i = next++;
        const r = await daemon(`/api/rigs/${enc(rigs[i].rigId)}/nodes?${q}&model=false`).catch(() => ({ status: 0, body: null }));
        groups[i] = r.status === 200 && Array.isArray(r.body) ? r.body : null;
        if (groups[i] === null && slowAnswer(r, m)) slowRigs++;
      }
    }));
    // Any rig's own read only slow (a timeout, by each read's own answer): the machine reads slow, and its last good agents stay whole and
    // dated, with its back-off. A part read on time never stands in for the whole, nor is a timed-out read taken as the machine recovered.
    // Only rigs that failed for another reason are named as unread, after a slow batch too (a refused rig read isn't a slow machine).
    if (slowRigs) return { slow: true };
    // None of its listed rigs reached (each failed, none timed out): couldn't be reached, never a good read with no agents, so the dated
    // last agents stay under KEEP_MS and aren't overwritten. A machine that lists no rigs at all is a good empty read.
    if (rigs.length && groups.every((g) => g === null)) return null;
    const unreadRigs = rigs.filter((_, i) => groups[i] === null).map((e) => str(e.rigName) ?? str(e.name) ?? e.rigId.slice(0, 80));
    return agentsFrom(groups, unreadRigs, m, listed.length - rigs.length);
  }


  /** A failed agents read that was only slow: this Studio's wait ran out (the host's daemon() answers 503 with no body, marked timedOut), or Core's read of
   *  the machine timed out (its read-through: failureClass "unreachable" with "timed out" in its detail). Never when Core's own check of
   *  the machine says it's unreachable, nor for any other failure: those read as couldn't be reached. @param {any} r @param {any} m */
  function slowAnswer(r, m) {
    if (m?.reach === "unreachable") return false;
    // This Studio's own wait ran out (the host's daemon() marks a timeout): slow. A refused connection or a DNS failure isn't.
    if ((r?.status === 503 || r?.status === 0) && (r.body === null || r.body === undefined)) return r.timedOut === true;
    return r?.status === 502 && r.body?.error === "remote_read_failed" && /\btimed out\b/.test(String(r.body?.detail ?? ""));
  }

  /** A slow machine's load (Core's GET /api/ps/resources through home's read-through), asked with each slow read until known: kept as busy when the last minute's load is
   *  at least 1.5 per CPU or the CPU is at least 85% busy. Memory isn't judged here (macOS counts its reclaimable cache as used). A read that
   *  fails, or a machine that isn't busy, leaves nothing. @param {any} daemon @param {any} m */
  async function readBusy(daemon, m) {
    const r = await Promise.resolve().then(() => daemon(`/api/ps/resources?host=${enc(m.id)}`)).catch(() => null);
    const load = Number(r?.body?.loadPerCpu?.[0]), cpu = Number(r?.body?.cpu?.busyPercent);
    if (r?.status !== 200 || !slowness.has(m.id)) return;
    const high = (Number.isFinite(load) && load >= 1.5) || (Number.isFinite(cpu) && cpu >= 85);
    if (high) busyOf.set(m.id, { ...(Number.isFinite(load) ? { load: Math.round(load * 10) / 10 } : {}), ...(Number.isFinite(cpu) ? { cpu: Math.round(cpu) } : {}) });
  }

  async function agents(daemon, id) {
    const listing = await machines(daemon), { machines: ms, why } = listing;
    // Forget dropped the list while this read waited on it: nothing from that listing is read or kept.
    if (listing?.[LIST_OLD]) return { status: 404, body: { ok: false, why: WORDS.unknown } };
    const m = ms.find((x) => x.id === id);
    if (!m) return { status: why ? 503 : 404, body: { ok: false, why: why ?? WORDS.unknown } };
    const kept = byMachine.get(id);
    // A machine Core names nowhere gets the Agents tree's own fallback (names.mjs pairedNameOf: its one rig, else its id), so its page,
    // its outage line and its terminal's words name it as the tree does, never "Unnamed machine" or "That machine".
    // Its shell connection too (ssh, from the entry's notes): the agent page's exact step reads this machine object, never the list's.
    const machineOf = (/** @type {any[] | undefined} */ list, keep = false) => ({ id: m.id, name: nameFor(m, list, keep), ...(m.page ? { page: m.page } : {}), ...(m.ssh ? { ssh: m.ssh } : {}), ...terminalOf(m), ...(m.link ? { link: m.link } : {}) });
    if (kept && !kept.restored && now() - kept.at < AGENTS_MS) return { status: 200, body: { machine: machineOf(kept.value.agents), ...kept.value } };
    const part = partOf.get(id);
    if (part && now() - part.at < AGENTS_MS) return { status: 200, body: { machine: machineOf(part.value.agents), ...part.value } };
    // One read in flight per machine. What it found is kept as it lands: good agents (and the machine isn't slow), slow (read again only
    // after a wait that doubles while it stays slow), or can't be reached.
    const start = () => {
      let f = flights.get(id);
      if (!f) {
        const gen = linkGen.get(id) ?? 0;
        f = readAgents(daemon, m).catch(() => null).then((/** @type {any} */ r) => {
          // Forgotten (or linked again) while it was read: what it found belongs to the link it read, so nothing is kept or saved.
          if ((linkGen.get(id) ?? 0) !== gen) return null;
          // A read that began while the machine was reachable and ended slow after Core's check turned it unreachable: the fresh reach
          // decides, so slow isn't put back (it reads as couldn't be reached).
          if (r?.slow && reachNow.get(id) === "unreachable") r = null;
          // A part read (rigs it couldn't read, not a timeout) is this read's answer, but a whole one kept stays the last good agents a slow
          // read shows: a subset never replaces it, here or on disk.
          const part = Array.isArray(r?.unreadRigs) && r.unreadRigs.length > 0, whole = byMachine.get(id);
          const keepWhole = part && whole && !(Array.isArray(whole.value?.unreadRigs) && whole.value.unreadRigs.length > 0);
          if (r && !r.slow) { if (keepWhole) partOf.set(id, { at: now(), value: r }); else { byMachine.set(id, { at: now(), value: r }); partOf.delete(id); saveAgents(); } slowness.delete(id); }
          else if (r?.slow) {
            const first = !slowness.has(id), wait = Math.min(first ? SLOW_FIRST_MS : slowness.get(id).wait * 2, SLOW_MAX_MS); slowness.set(id, { wait, until: now() + wait });
            // Its load, with this read and never on its own: asked again on each later slow read until it's known, since on a loaded
            // machine the load read can time out too.
            if (!busyOf.has(id)) void readBusy(daemon, m);
          } else slowness.delete(id);
          if (!r?.slow) busyOf.delete(id);
          return r;
        }).finally(() => { if (flights.get(id) === f) flights.delete(id); });
        flights.set(id, f);
      }
      return f;
    };
    const busy = () => (busyOf.has(id) ? { busy: busyOf.get(id) } : {});
    const lastSeen = (/** @type {(name: string) => string} */ words, slow = false) => { const machine = machineOf(kept.value.agents);
      return { status: 200, body: { machine, ...kept.value, readAt: new Date(kept.at).toISOString(), why: words(machine.name), ...(slow ? { slow: true, ...busy() } : {}) } }; };
    // Core's own check now says it can't reach the machine: that wins over an earlier slow spell (slowAnswer's unreachable rule), so the
    // read below says couldn't be reached, with its dated last agents while they're kept.
    reachNow.set(id, m.reach);
    if (m.reach === "unreachable" && slowness.has(id)) { slowness.delete(id); busyOf.delete(id); }
    // A slow machine: its last good agents at once, however old, never waiting on it; a read again only once its wait is over, in the
    // background. With none kept, it says it's slow, and isn't read again until its wait is over either.
    const was = slowness.get(id);
    // With none kept (or an empty list), a due read is waited for below.
    if (was && kept?.value?.agents?.length) { if (now() >= was.until) void start(); return lastSeen(WORDS.slowLastSeen, true); }
    if (was && now() < was.until) return { status: 200, body: { machine: machineOf([]), agents: [], why: WORDS.slow(machineOf([]).name), slow: true, ...busy() } };
    const got = await start();
    if (got && !got.slow) return { status: 200, body: { machine: machineOf(got.agents, true), ...got } };
    // Slow (above) reads as slow, with its last good agents however old; only a machine Core can't reach reads as couldn't be reached.
    const slow = got?.slow === true;
    if (kept && slow) return lastSeen(WORDS.slowLastSeen, true);
    if (kept && now() - kept.at < KEEP_MS) { const machine = machineOf(kept.value.agents); return { status: 200, body: { machine, ...kept.value, readAt: new Date(kept.at).toISOString(), why: (slow ? WORDS.slowLastSeen : WORDS.lastSeen)(machine.name), ...(slow ? { slow: true } : {}) } }; }
    const machine = machineOf([]);
    return { status: 200, body: { machine, agents: [], why: (slow ? WORDS.slow : WORDS.unreachable)(machine.name), ...(slow ? { slow: true, ...busy() } : {}) } };
  }

  async function handle(req, res, { path: p, json, daemon, cfg, deskNetwork }) {
    const get = typeof daemon === "function" ? daemon : (x) => daemon.get(x);
    const sub = String(p ?? "/").replace(/^\/+/, "");
    const am = /^([^/]{1,64})\/agents$/.exec(sub);
    if (sub !== "" && !am) return false;
    if (req.method !== "GET") return json(405, { ok: false, why: "Machines are read-only here." }), true;
    useDataDir(cfg?.dataDir);
    if (sub === "") {
      const v = await machines(get);
      // The Hosted names of the network this Studio shows (host.mjs: its network binding's id; unknown is null, and then every network's).
      const desk = typeof deskNetwork === "function" && v?.[NETS]?.size > 1 ? await Promise.resolve().then(deskNetwork).catch(() => null) : null;
      if (!desk || !v?.[HOSTED]) return json(200, v), true;
      const { hostedInNetwork: _all, ...rest } = v, names = hostedNames(v[HOSTED], v[NETS], typeof desk === "string" ? desk : null);
      return json(200, { ...rest, ...(names.length ? { hostedInNetwork: names } : {}) }), true;
    }
    if (!HOST_ID.test(am[1])) return json(404, { ok: false, why: WORDS.unknown }), true;
    const r = await agents(get, am[1]);
    return json(r.status, r.body), true;
  }
  handle.machines = machines;
  // Machines' names for Needs you WITHOUT waiting. Home's list read probes every machine (a down one costs Core's whole wait),
  // so this answers from the last good list at once and refreshes it in the background when it's stale; with none yet, ids stand in.
  handle.names = (daemon) => {
    if (!list || now() - list.at >= LIST_MS) machines(daemon).catch(() => {});
    // A machine with no name whose agents haven't been read since Studio started (a card would
    // read "on Unnamed machine" until someone opened Agents): read them now in the background, a few at a time, so the next answer names it by its rig.
    let kicked = 0;
    // A try that didn't answer (the machine is down) waits NAME_RETRY_MS before the next, so a down machine isn't re-read on every call
    // (each one waits on Core's whole timeout).
    for (const m of list?.value.machines ?? []) {
      if (!m.unnamed || byMachine.has(m.id) || flights.has(m.id) || now() - (nameTried.get(m.id) ?? -Infinity) < NAME_RETRY_MS || kicked++ >= 4) continue;
      nameTried.set(m.id, now()); agents(daemon, m.id).catch(() => {});
    }
    // Every machine by the name its pages use (names.mjs pairedNameOf: Core's or the note's, else its one rig as last read, else its id),
    // so Needs you's "on <machine>" matches the tree. The card's rule applies here too (#5104): a machine the card names - a
    // Core-reported name equal to the entry's id among them - is named, never "Unnamed machine" beside its named card.
    // The bare id isn't a name to show here (a notice says "One of your machines…" instead), so a machine with neither a name nor one known
    // rig is left out, as before.
    return new Map((list?.value.machines ?? []).map((m) => [m, nameFor(m, byMachine.get(m.id)?.value.agents)])
      .filter(([m, n]) => n !== m.id || given.has(m.id) || !m.unnamed).map(([m, n]) => [m.id, n]));
  };
  handle.agents = agents;
  // A paired machine's Terminal (host.mjs: its info route and terminalUpgrade): the machine as home's registry lists it now, with Core's
  // terminal: true, and the seat as that machine lists it now (never a last-seen list), as machineask.mjs checks an Ask. Never a raw id.
  handle.terminalSeat = async (daemon, id, seat) => {
    if (!HOST_ID.test(String(id ?? ""))) return { ok: false, status: 404, why: WORDS.unknown };
    const { machines: ms, why } = await machines(daemon);
    const m = ms.find((x) => x.id === id);
    if (!m) return { ok: false, status: why ? 503 : 404, why: why ?? WORDS.unknown };
    // Its name as the page shows it (agents() above): Core's, else the tree's fallback from the agents last read there.
    let name = nameFor(m, byMachine.get(m.id)?.value.agents);
    if (m.terminal !== true) return { ok: false, status: 409, why: WORDS.noTerminal(name) };
    const r = SEAT.test(String(seat ?? "")) ? await agents(daemon, m.id).catch(() => null) : null;
    if (r?.body?.machine?.name) name = String(r.body.machine.name);
    // The tab may remain visible from a last-seen list, but no socket opens until the roster is current. Let its info read offer the
    // same bounded, manual retry as Core's unavailable close, without treating an absent current seat as an outage.
    if (SEAT.test(String(seat ?? "")) && (!r || r.status !== 200 || r.body?.readAt || r.body?.why)) return { ok: false, status: 409, why: WORDS.notNow(name), code: 4503 };
    if (!(r?.body?.agents ?? []).some((a) => a?.seat === seat)) return { ok: false, status: 409, why: WORDS.notNow(name) };
    return { ok: true, machine: { id: m.id, name }, seat };
  };
  // A machine left (Forget) or joined (a link approved): the next list read asks Core, and a forgotten machine's last agents aren't kept
  // (the 15 s list kept a forgotten machine in Locations after Forget, even across a reload).
  handle.drop = (/** @type {string | undefined} */ id) => {
    list = null; listFlight = null; listGen++;
    if (id) {
      const had = byMachine.delete(id); partOf.delete(id); flights.delete(id); nameTried.delete(id); given.delete(id); fallback.delete(id);
      // Its slow spell, load and reach go too, and a read still in flight is the old link's (linkGen): a machine linked again under the
      // same id starts fresh.
      slowness.delete(id); busyOf.delete(id); reachNow.delete(id); linkGen.set(id, (linkGen.get(id) ?? 0) + 1);
      if (keptNames().delete(id)) saveKept(); if (had) saveAgents();
    }
  };
  handle.useKeepFile = useKeepFile;
  // Needs you's conditions (team recovery, host.mjs recoveryFor) read the same kept list and agents, never a second read path.
  handle.machinesOf = machines; handle.agentsOf = agents; handle.useDataDir = useDataDir;
  /** Whether a list machinesOf answered came from a read that went wrong (team recovery's unread), not a Core with no list. @param {any} v */
  handle.listFailed = (v) => v?.[LIST_FAILED] === true;
  return handle;
}

export default createMachines();
