// Live's one log: everything Live shows is the event log applied up to a moment, so
// live, catch-up, pause and replay are the same code at different speeds, and a reload puts every card back where it was.
// - stepOf(event, { isPerson }) turns one daemon event into one of the page's steps, or null:
//     ask (a request created), need (a request created for a person: Needs you), claim, back (unclaimed or sent back to waiting),
//     pass (handed off: this request ends, its successor is its own ask), done (closed, with how), answer (a person's answer recorded),
//     route (rerouted to another agent: its holder from then on), reopen (a closed request opened again), title (its summary changed).
//   A step from an update carries the request's title as the update stored it.
//   An opening snapshot's steps (opening: true) are today's rows standing in for events older than the log: they say a request was open,
//   never who held it, which gate it had or where it was filed at a moment before now (today's tags, dated at its creation), so a request
//   known only from them has an unknown holder (known: false) and place (placed: false) until a dated filing places it.
// - applyLog(steps, upTo) gives the state at that moment: each request (state, since when, who, mission and slice, how many times it went
//   back) and its lane in its mission's row. Lanes are dealt in log order, first free lane first, and freed when a request leaves, so the
//   same log always gives the same lanes; a card only ever moves sideways.
// Pure: no DOM, no clock. Times are ms.

import { kernelNameOf } from "./places/agents/kernel-team.mjs";
const ms = (s) => { if (typeof s !== "string") return NaN; const iso = /Z|[+-]\d\d:?\d\d$/.test(s) ? s : `${s.replace(" ", "T")}Z`; return Date.parse(iso); };
// Core's closed states. handed-off is closed too, and drawn as a hand-off (pass): an update to it (rig queue update --state handed-off,
// a workflow's step) carries no queue.handed_off event of its own.
const DONE_STATES = new Set(["done", "canceled", "cancelled", "failed", "expired", "denied"]);
const closed = (/** @type {unknown} */ st) => DONE_STATES.has(String(st)) || st === "handed-off";

/** One daemon event (a PersistedEvent) as a Live step, or null when Live doesn't draw it. isPerson(address) says a destination is a
 *  person, so the request is a Needs you item.
 *  @param {any} e @param {{ isPerson?: (address: string) => boolean }} [options] */
export function stepOf(e, { isPerson = () => false } = {}) {
  if (!e || typeof e.type !== "string") return null;
  const base = { seq: Number(e.seq) || 0, t: ms(e.createdAt), id: e.qitemId };
  if (e.type === "chat.message") return { ...base, k: "message", from: e.sender, team: e.rigId };
  if (e.type === "agent.activity") return { ...base, k: "activity", by: e.sessionName, activity: e.activity };
  if (!base.id) return null;
  // OpenRig's own team notice to each new seat ("Team seats and edges recorded (information only)", Core's roster-ready-notice.ts) is
  // information, not work: it is never asked, open or finished here. Core marks it by its id.
  if (ROSTER_NOTICE.test(String(base.id))) return null;
  switch (e.type) {
    case "queue.created":
      return { ...base, k: isPerson(e.destinationSession) ? "need" : "ask", from: e.sourceSession, to: e.destinationSession, title: e.summary ?? null,
        mission: e.mission ?? null, slice: e.slice ?? null, ...(e.project !== undefined ? { project: e.project } : {}),
        // Where it was asked: known when the event carries all three place fields (null is "none"; the daemon always sends them now).
        // An older daemon's event lacks them, so its place then isn't known (placeKnown: false), and a snapshot may lend today's.
        placeKnown: e.project !== undefined && e.mission !== undefined && e.slice !== undefined,
        // Every mission it's in (a service's row has both homes; mission is the newest, for one-home readers). Absent: an older daemon's.
        ...(Array.isArray(e.missions) ? { missions: e.missions.filter((m) => typeof m === "string") } : {}),
        // The gates it was asked with (the daemon's queue.created gates, its gate:<x> tags at creation): a review or QA dated by the event.
        // Absent: an older daemon's event (the field is always sent now), so the gates then aren't known (null), never "none".
        gates: Array.isArray(e.gates) ? e.gates.filter((g) => typeof g === "string") : null, ...(e.opening ? { opening: true } : {}),
        // Placed at creation by the default (the work its agent was on), kept apart from asked-in-place and from a later filing.
        ...(e.scopeInherited ? { inherited: { from: Array.isArray(e.scopeInherited.from) ? e.scopeInherited.from : [], basis: e.scopeInherited.basis ?? null } } : {}) };
    case "queue.claimed": return { ...base, k: "claim", to: e.destinationSession, ...(e.opening ? { opening: true } : {}) };
    // Rerouted: who has it now, and whether that's a person (a request to a person, as its ask was classed), so a request moved from a
    // person to an agent stops waiting on a person, and the other way round.
    case "qitem.fallback_routed": return { ...base, k: "route", to: e.rerouteDestination ?? null, ...(e.rerouteDestination ? { need: isPerson(e.rerouteDestination) } : {}) };
    case "queue.unclaimed": return { ...base, k: "back", to: e.destinationSession, by: e.actorSession ?? e.destinationSession ?? null };
    case "queue.handed_off": return { ...base, k: "pass", from: e.fromSession, to: e.toSession };
    case "queue.answer_recorded": return e.complete ? { ...base, k: "answer", by: e.actorSession } : null;
    case "queue.updated": {
      // Every update carries the request's summary as stored by it, so a retitle (rig queue update --summary) names the request from then on.
      const title = typeof e.summary === "string" && e.summary.trim() ? { title: e.summary } : {};
      // Handed off by an update: a hand-off to the closure's target, as a queue.handed_off event draws one.
      if (e.toState === "handed-off" && !closed(e.fromState)) return { ...base, k: "pass", from: e.actorSession ?? null, to: e.closureTarget ?? null, ...title };
      // Core closes a withdrawn ask as state done with closureReason canceled (rig queue drop): canceled, never finished.
      if (DONE_STATES.has(e.toState)) return { ...base, k: "done", how: e.toState === "done" && e.closureReason === "canceled" ? "canceled" : e.toState, by: e.actorSession ?? null, ...title };
      // Opened again after it closed: open from this moment, waiting, claimed or on hold.
      if (closed(e.fromState) && !closed(e.toState)) return { ...base, k: "reopen", st: e.toState === "in-progress" ? "claim" : "wait", hold: e.toState === "blocked", by: e.actorSession ?? null, ...title };
      if (e.toState === "pending" && e.fromState === "in-progress") return { ...base, k: "back", to: null, by: e.actorSession ?? null, ...title };
      // Picked up by an update (rig queue update --state in-progress) rather than a claim: claimed from this moment, by whoever it's for.
      if (e.toState === "in-progress" && e.fromState === "pending") return { ...base, k: "claim", to: null, ...title };
      // Blocked on something else: on hold, and back when it leaves blocked.
      if (e.toState === "blocked" && e.fromState !== "blocked") return { ...base, k: "hold", by: e.actorSession ?? null, ...title };
      if (e.fromState === "blocked" && e.toState !== "blocked") return { ...base, k: "unhold", st: e.toState === "in-progress" ? "claim" : "wait", by: e.actorSession ?? null, ...title };
      // Filed: tags placed it in a mission or slice (rig queue tag); its state is unchanged.
      // Each place field as the event says it: null is known-none, absent isn't said (it keeps what was known). Placed only when all three are said.
      if (e.fromState === e.toState && (e.project || e.mission || e.slice)) return { ...base, k: "file", mission: e.mission, slice: e.slice, project: e.project, by: e.actorSession ?? null,
        placeKnown: e.project !== undefined && e.mission !== undefined && e.slice !== undefined,
        ...(Array.isArray(e.missions) ? { missions: e.missions.filter((m) => typeof m === "string") } : {}),
        from: { mission: e.filedFrom?.mission ?? null, slice: e.filedFrom?.slice ?? null, ...(e.filedFrom?.project ? { project: e.filedFrom.project } : {}) }, ...(Array.isArray(e.gates) ? { gates: e.gates } : {}), ...title };
      // A gate added after it was asked (a tag-add's gates): its gates from this moment.
      if (e.fromState === e.toState && Array.isArray(e.gates)) return { ...base, k: "gate", gates: e.gates.filter((g) => typeof g === "string"), ...title };
      // Nothing else changed, so only its title may have: a summary edit, or a note, which carries the summary unchanged (mergeSteps keeps
      // only a title that differs from the one the request has).
      if (e.fromState === e.toState && title.title) return { ...base, k: "title", ...title };
      return null;
    }
    default: return null;
  }
}

/**
 * The state at `upTo` (ms; default: the whole log). steps: in log order. Returns { requests: Map(id -> request), rows: Map(mission -> lanes),
 * at }. A request: { id, title, from, to, known, placed, gates, mission, slice, st: "wait" | "claim" | "done", need, asked, since, backs, how, lane }.
 * known: whether `to` is established by the log at this moment (an event, not an opening snapshot's row of today); placed: the same for
 * its project, mission and slice (an event's tags, or a dated filing).
 * rows: per mission ("" when untagged), the lane array: lanes[i] is the id in lane i, or null when free.
 */
export function applyLog(steps, upTo = Infinity, { doneHoldMs = 0 } = {}) {
  const requests = new Map(), rows = new Map();
  const releasing = new Map();
  const laneOf = (mission) => rows.get(mission) ?? rows.set(mission, []).get(mission);
  const take = (r) => { const lanes = laneOf(r.mission ?? ""); let i = lanes.indexOf(null); if (i < 0) i = lanes.push(null) - 1; lanes[i] = r.id; r.lane = i; };
  const free = (r) => { const lanes = laneOf(r.mission ?? ""); if (r.lane != null && lanes[r.lane] === r.id) lanes[r.lane] = null; };
  let at = -Infinity;
  // A close the log never read (an unseen done, dated when Live opened): when it really closed isn't known, so at every moment the request
  // is marked closedUnseen, and a reader doesn't place it as open then.
  const unseen = new Set(steps.filter((s) => s.k === "done" && s.how === "unseen").map((s) => s.id));
  for (const s of steps) {
    if (!(s.t <= upTo)) break;
    for (const [id, at] of releasing) if (at <= s.t) { free(requests.get(id)); releasing.delete(id); }
    at = s.t;
    if (!s.id) continue;
    let r = requests.get(s.id);
    if (s.k === "ask" || s.k === "need") {
      if (r) continue;   // a replayed ask never deals a second lane
      r = { id: s.id, title: s.title, from: s.from, to: s.to, known: !s.opening, placed: !s.opening && s.placeKnown !== false, gates: s.opening ? null : s.gates, mission: s.mission, slice: s.slice, ...(s.project !== undefined ? { project: s.project } : {}), missions: s.missions ?? (s.mission ? [s.mission] : []), inherited: s.inherited ?? null, filed: null, ...(unseen.has(s.id) ? { closedUnseen: true } : {}), st: "wait", need: s.k === "need", asked: s.t, since: s.t, backs: 0, how: null, lane: null };
      requests.set(s.id, r); take(r); continue;
    }
    if (r && typeof s.title === "string") r.title = s.title;   // renamed: its title from this moment, open or closed
    if (s.k === "title") continue;
    if (r && r.st === "done" && s.k === "reopen") {   // closed, then opened again: open from now, in a lane again, on hold if it reopened blocked
      releasing.delete(r.id); free(r); r.st = s.st ?? "wait"; r.since = s.t; r.how = null; r.hold = s.hold === true; delete r.doneAt; r.movedAt = s.t; take(r); continue;
    }
    if (!r || r.st === "done") continue;   // a step about a request whose ask is outside the log, or after it ended
    // When the log last saw it change hands or state (claimed, sent back, held, let go, rerouted; an event, not today's snapshot): a
    // judgement made of it before then (Core's stuck reading) no longer describes it.
    if (!s.opening && ["claim", "back", "hold", "unhold", "route"].includes(s.k)) r.movedAt = s.t;
    if (s.k === "route") { if (s.to) { r.to = s.to; r.known = true; if (typeof s.need === "boolean") r.need = s.need; } continue; }
    if (s.k === "gate") { r.gates = s.gates; continue; }
    if (s.k === "file") {   // filed: it moves into its mission's row (a new lane there), keeping its state
      free(r); if (s.project !== undefined) r.project = s.project; if (s.mission !== undefined) r.mission = s.mission; if (s.slice !== undefined) r.slice = s.slice; if (s.placeKnown) r.placed = true;
      if (s.missions) r.missions = s.missions; else if (s.mission !== undefined) r.missions = s.mission ? [s.mission] : []; r.filed = { at: s.t, by: s.by ?? null, from: s.from ?? null }; if (s.gates) r.gates = s.gates; take(r); continue;
    }
    if (s.k === "hold") { r.hold = true; continue; }
    if (s.k === "unhold") { r.hold = false; r.st = s.st ?? r.st; r.since = s.t; continue; }
    // Picked up: the first claim's time (how long it waited); finished: the close's time (how long it took).
    if (s.k === "claim") { r.st = "claim"; r.since = s.t; r.hold = false; if (s.to) { r.to = s.to; if (!s.opening) r.known = true; } r.claimedAt ??= s.t; }
    else if (s.k === "back") { r.st = "wait"; r.since = s.t; r.backs++; }
    else if (s.k === "done" || s.k === "pass" || s.k === "answer") {
      r.st = "done"; r.since = s.t; r.doneAt = s.t; r.how = s.k === "done" ? s.how : s.k === "pass" ? "handed_off" : "answered";
      releasing.set(r.id, s.t + doneHoldMs);
    }
  }
  for (const [id, at] of releasing) if (at <= upTo) free(requests.get(id));
  return { requests, rows, at };
}

/** An address in parts, as Core reads one: seat, the member before the first "@"; team, everything after it (parseSessionName's rig: the
 *  rig for a seat here, pod-seat@rig; rig@location for one on another machine, pod-seat@rig@location: a rig belongs to one machine, so two
 *  machines' rigs of the same name are two teams); and that team's rig and location. Only an agent has a team, by Core's own rule
 *  (live-usual.ts isAgentActor): not a person (human or human-<name> at kernel or host, <name>@external with Core's name characters), not
 *  OpenRig's own (system:…, or anything at system, kernel or host), and not a name Core can't parse. @param {unknown} a */
export function addressParts(a) {
  const s = String(a ?? ""), at = s.indexOf("@"), seat = at > 0 ? s.slice(0, at) : s;
  const agent = !!s && !CORE_PERSON.test(s) && !CORE_EXTERNAL.test(s) && !s.startsWith("system:") && !CORE_OWN.test(s) && at > 0 && at < s.length - 1;
  if (!agent) return { seat, team: "", rig: "", location: "" };
  const team = s.slice(at + 1), at2 = team.indexOf("@");
  return { seat, team, rig: at2 < 0 ? team : team.slice(0, at2), location: at2 < 0 ? "" : team.slice(at2 + 1) };
}
// Core's patterns (session-name.ts HUMAN_SEAT_SESSION_REF_PATTERN, VIRTUAL_DOMAIN_SESSION_REF_PATTERN; live-usual.ts isAgentActor).
const CORE_PERSON = /^human(?:-[A-Za-z0-9._-]+)?@(kernel|host)$/, CORE_EXTERNAL = /^[A-Za-z0-9._:-]+@external$/, CORE_OWN = /@(system|kernel|host)$/;
/** A team in words: "the website team", and the machine when it's on another one ("the website team on mac-mini"). @param {string} team */
export const teamWords = (team) => { const at = String(team).indexOf("@"); return at < 0 ? `the ${team} team` : `the ${team.slice(0, at)} team on ${team.slice(at + 1)}`; };

/** Every mission a request (or a step) is in: its missions, else its one mission. A row a service carries out has both homes, and a
 *  re-file leaves both tags, so it's in each, as Work's own mission lists read it (tag=mission:<id>); counts over requests stay unique.
 *  @param {any} q @returns {string[]} */
export const missionsOf = (q) => (Array.isArray(q?.missions) && q.missions.length ? q.missions.map(String) : q?.mission ? [String(q.mission)] : []);
/** Whether a request is in any of these missions. @param {any} q @param {Set<string>} set */
export const inMissions = (q, set) => missionsOf(q).some((m) => set.has(m));

/** Merge opening snapshots, history and live/catch-up overlap without inventing a second event. A persisted event's seq is its
 * identity; a snapshot is only a fallback when that request's corresponding event is outside the history window. */
export function mergeSteps(...logs) {
  const all = logs.flat(), real = new Map(), fallback = new Map();
  for (const s of all) {
    if (s.seq > 0) real.set(s.seq, s);
    else fallback.set(`${s.id}:${s.k}`, s);
  }
  for (const s of real.values()) if (s.id) {
    // An older daemon's ask doesn't say where it was asked (placeKnown false): the open snapshot lends today's place, still unplaced. An ask
    // that says (null included) keeps what it says: today's place is never backfilled into it.
    const kept = fallback.get(`${s.id}:${s.k}`);
    if (s.placeKnown === false && kept) real.set(s.seq, { ...s, project: s.project ?? kept.project, mission: s.mission ?? kept.mission ?? null, slice: s.slice ?? kept.slice ?? null, ...(kept.missions ? { missions: kept.missions } : {}) });
    fallback.delete(`${s.id}:${s.k}`);
  }
  // Every title step stays in the log: it's evidence of the order, so a rename back (A, then B, then A again while disconnected) still
  // wins when its pages arrive out of order. One that doesn't rename at its place in the log (a note carries the summary unchanged, or its
  // ask isn't in the log) is marked quiet, worked out again on each merge: it's no news for a feed. applyLog applies every one.
  const named = new Map();
  return [...fallback.values(), ...real.values()].sort((a, b) => a.t - b.t || a.seq - b.seq).map((s) => {
    if (!s.id) return s;
    if (s.k === "title") { s.quiet = !named.has(s.id) || named.get(s.id) === s.title; if (!s.quiet) named.set(s.id, s.title); return s; }
    if ((s.k === "ask" || s.k === "need") && !named.has(s.id)) named.set(s.id, s.title ?? null);
    else if (typeof s.title === "string" && named.has(s.id)) named.set(s.id, s.title);
    return s;
  });
}

// ---- agents' names in one reading (the drawer, the feeds)
// Core's roster-ready notice ids (roster-ready-notice.ts rosterReadyNoticeId / isRosterReadyNotice).
const ROSTER_NOTICE = /^qitem-roster-ready-[a-f0-9]{20}$/;
/** An agent's short name: the kernel's members by their names ("Advisor", "Operator": kernel-team.mjs, as the roster names them), anyone
 *  else by the pod-seat of its address. @param {unknown} a */
// OpenRig's own sender (daemon@kernel) is "OpenRig", never "daemon".
export const shortName = (a) => (String(a ?? "") === "daemon@kernel" ? "OpenRig" : kernelNameOf(a) || String(a ?? "").split("@")[0] || "someone");
/** Names for the agents in one reading: short, with the rig added when two of them share a short name ("qa · website"), and the machine
 *  too when they share the rig's name as well, on two machines ("qa · website · mac-mini"). @param {unknown[]} addresses @returns {(a: unknown) => string} */
export function namesOf(addresses) {
  /** @type {Map<string, Set<string>>} */ const by = new Map(), byRig = new Map();
  for (const a of addresses) { const n = shortName(a), { rig } = addressParts(a); by.set(n, (by.get(n) ?? new Set()).add(String(a ?? ""))); byRig.set(`${n}@${rig}`, (byRig.get(`${n}@${rig}`) ?? new Set()).add(String(a ?? ""))); }
  return (a) => {
    const n = shortName(a), { rig, location } = addressParts(a);
    if ((by.get(n)?.size ?? 0) < 2) return n;
    // Two computers' kernel members read apart by their computer ("Advisor · mac-mini"); this computer's own has no location.
    if (kernelNameOf(a)) return location ? `${n} · ${location}` : n;
    if (!rig) return n;
    return location && (byRig.get(`${n}@${rig}`)?.size ?? 0) > 1 ? `${n} · ${rig} · ${location}` : `${n} · ${rig}`;
  };
}
