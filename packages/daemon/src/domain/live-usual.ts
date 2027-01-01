import type Database from "better-sqlite3";
import { isHumanSeatSessionRef, parseSessionName } from "./session-name.js";

// What's usual, for Live. Learned from the queue's own recent history, never invented:
// - per agent: the median time to pick a request up (asked to claimed) and to finish it (claimed to done), over each agent's newest
//   MEDIAN_CLAIMS claims in the last `days`, with how many each median rests on. The page shows no mark until there's enough (MIN_SAMPLES).
// - per team (the rig in an agent's address, with its location when it has one): its steps per hour of the day (UTC), averaged over the days, so "quieter than usual"
//   compares the same time of day.
// A step is a transition that changes a request's state (asked, claimed, finished, held, sent back), the same kinds Live counts as its
// steps now; a note, a delivery receipt or a tag-add on a row keeps its state and isn't a step. OpenRig's own actors (system, kernel, host
// and people) are no team. One bounded read when Live opens; the Studio host caches it. Nothing here runs while Live is closed.

export const USUAL_DAYS = 7, MIN_SAMPLES = 5, USUAL_ROW_CAP = 50_000, MEDIAN_CLAIMS = 200;

export interface AgentUsual { agent: string; pickupMs: number | null; pickupN: number; finishMs: number | null; finishN: number }
export interface TeamUsual { team: string; perHour: number[] }
/** truncated: the claims read hit its cap, so the medians rest on the newest rows only: a reader treats them as "not enough to say". */
export interface Usual { since: string; days: number; minSamples: number; agents: AgentUsual[]; teams: TeamUsual[]; truncated: boolean }

const median = (xs: number[]): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m]! : Math.round((s[m - 1]! + s[m]!) / 2);
};
/** Whether an address is an agent's: not a person, not OpenRig's own (system, kernel, host), not a system: ref. */
export const isAgentActor = (session: string): boolean => !!session && !isHumanSeatSessionRef(session) && !session.startsWith("system:")
  && !/@(system|kernel|host)$/.test(session);
/** The team of an agent's address, as Core parses it (parseSessionName's rig: everything after the first "@"): its rig for a seat here
 *  (pod-seat@rig), its rig with its location for one on another machine (pod-seat@rig@location). A rig belongs to one machine, so two
 *  machines' rigs of the same name are two teams. None for OpenRig's own actors or a person. */
export const teamOf = (session: string): string => { if (!isAgentActor(session)) return ""; const p = parseSessionName(session); return p.kind === "canonical" ? p.rig : ""; };

// A transition's state against the one before it for the same request: a state change is a step. The one before is read over the
// request's whole history (for the requests with a transition in the window), so a request claimed before the window and noted inside it
// has its note compared with that claim: no step, no pickup. Only a request's creation has nothing before it.
const STEPS = `SELECT * FROM (SELECT t.transition_id AS id, t.qitem_id AS q, t.ts AS ts, t.state AS state, t.actor_session AS actor,
    LAG(t.state) OVER (PARTITION BY t.qitem_id ORDER BY t.transition_id) AS prev
  FROM queue_transitions t WHERE t.qitem_id IN (SELECT qitem_id FROM queue_transitions WHERE ts >= @since)) WHERE ts >= @since`;

export function readUsual(db: Database.Database, { now = Date.now(), days = USUAL_DAYS, cap = USUAL_ROW_CAP } = {}): Usual {
  const since = new Date(now - days * 86_400_000).toISOString();
  // Each team's steps per hour of day, aggregated in SQL over the whole window (no row cap).
  const byHour = db.prepare(`SELECT actor, CAST(strftime('%H', ts) AS INTEGER) AS h, COUNT(*) AS n FROM (${STEPS})
    WHERE prev IS NULL OR prev != state GROUP BY actor, h`).all({ since }) as { actor: string; h: number; n: number }[];
  const hours = new Map<string, number[]>();
  for (const r of byHour) { const team = teamOf(r.actor); if (!team || !Number.isInteger(r.h)) continue; const h = hours.get(team) ?? Array(24).fill(0); h[r.h] += r.n; hours.set(team, h); }
  const perDay = (h: number[]) => h.map((n) => Math.round((n / days) * 10) / 10);
  // Claims (a request entering in-progress) and finishes (entering done), newest first, capped: the medians rest on the newest rows.
  const rows = db.prepare(`SELECT s.id, s.q, s.ts, s.state, s.actor, i.ts_created AS created FROM (${STEPS}) s JOIN queue_items i ON i.qitem_id = s.q
    WHERE s.state IN ('in-progress', 'done') AND (s.prev IS NULL OR s.prev != s.state) ORDER BY s.id DESC LIMIT @cap`)
    .all({ since, cap: cap + 1 }) as { id: number; q: string; ts: string; state: string; actor: string; created: string }[];
  const truncated = rows.length > cap;
  if (truncated) rows.length = cap;
  rows.reverse();   // oldest first, so each request's claim comes before its finish
  const claims = new Map<string, { at: number; actor: string }>(), done = new Set<string>();
  const pickups = new Map<string, number[]>(), finishes = new Map<string, number[]>();
  const push = (m: Map<string, number[]>, k: string, v: number) => { if (v >= 0 && isAgentActor(k)) (m.get(k) ?? m.set(k, []).get(k)!).push(v); };
  for (const r of rows) {
    const at = Date.parse(r.ts);
    if (!Number.isFinite(at)) continue;
    if (r.state === "in-progress" && !claims.has(r.q)) { claims.set(r.q, { at, actor: r.actor }); push(pickups, r.actor, at - Date.parse(r.created)); }
    else if (r.state === "done" && !done.has(r.q)) { done.add(r.q); const c = claims.get(r.q); if (c) push(finishes, c.actor, at - c.at); }
  }
  const newest = (xs: number[]) => xs.slice(-MEDIAN_CLAIMS);
  const names = new Set([...pickups.keys(), ...finishes.keys()]);
  const agents = [...names].sort().map((agent) => {
    const p = newest(pickups.get(agent) ?? []), f = newest(finishes.get(agent) ?? []);
    return { agent, pickupMs: p.length >= MIN_SAMPLES ? median(p) : null, pickupN: p.length, finishMs: f.length >= MIN_SAMPLES ? median(f) : null, finishN: f.length };
  });
  const teams = [...hours].sort(([a], [b]) => a.localeCompare(b)).map(([team, h]) => ({ team, perHour: perDay(h) }));
  return { since, days, minSamples: MIN_SAMPLES, agents, teams, truncated };
}
