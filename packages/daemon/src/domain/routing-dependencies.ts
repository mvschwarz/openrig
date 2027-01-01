// #5017: what still depends on a stopped seat, or on the seats `rig down` is about to stop. Report-only: it reads the
// receiving agent, the queue's open and handed-on rows and the escalation topology with the resolvers the daemon
// already routes by, and writes nothing. Nothing here repairs, reroutes or starts anything: a finding names a possible
// action for a person or an agent to choose.
//
// Every read has three outcomes: data (a genuine empty result included), unavailable, or ambiguous. Only a complete read
// supports a negative statement; a part that fails is named in `unavailable`, attributed to its source (a holder, a seat)
// where it can be, and the parts that did read still stand. Reads are bounded: row and seat caps, and a cooperative work
// budget checked between stages. In the daemon this runs in a disposable worker (routing-dependencies-process.ts) whose
// parent enforces the deadline; this module is the read itself.
import { performance } from "node:perf_hooks";
import type Database from "better-sqlite3";
import { resolveDefaultReceiver, type DefaultReceiver } from "./default-receiver.js";
import { resolveEscalationOwnerOfNode, type EscalationOwner } from "./escalation-owner.js";
import { getSelfHostId } from "./hosts/fanout-contract.js";
import { HANDED_ON_ROUTE_MINUTES, HANDED_ON_STATE_SQL, handedOnRoutedRowStrict, routeOnThisHost, splitRoute } from "./return-route.js";
import { resolveSeatKind, seatProcessOwner } from "./seat-kinds.js";

/** A state line describes a seat (informational, no action). A dependency line describes something that relies on a seat
 *  in scope, or a seat's escalation that has no single owner, with a possible action. The two are decided separately;
 *  neither suppresses the other. */
export type RoutingFindingKind = "state" | "dependency";
export type RoutingFindingCode =
  | "stopped-on-purpose" | "stopped" | "stopped-unverified" | "top-level"
  | "receiver" | "return-routes" | "addressed-rows" | "handed-on" | "escalation-target" | "escalation-outcome";

export interface RoutingFinding {
  kind: RoutingFindingKind;
  code: RoutingFindingCode;
  /** The seat the line is about (its address); for a line that groups seats, the first of `seats`. */
  seat: string;
  /** Every seat a grouped line names. */
  seats?: string[];
  message: string;
  /** A possible action, never applied here. Absent on state lines. */
  action?: string;
  /** The rows a line counts, most recently updated first, at most ROW_SAMPLE of them; `count` is all of them. */
  rows?: string[];
  count?: number;
}

export interface RoutingReport {
  /** `rig`: the seats of one rig, which `rig down` is about to stop. `host`: the seats stopped on this daemon, and any
   *  seat here whose escalation has no single owner. */
  scope: "rig" | "host";
  rigId?: string;
  findings: RoutingFinding[];
  /** Parts that couldn't be read. The rest of the report still stands; a missing part is not proof there's nothing there. */
  unavailable: string[];
}

export interface RoutingReportOptions {
  /** Report on this rig's seats, as `rig down` stops them; without it, on this host's stopped seats. */
  rigId?: string;
  /** With `rigId`: the rig is being deleted. An external-CLI seat's record is removed while its process stays running. */
  delete?: boolean;
  now?: number;
  /** The receiving agent's setting (tests); default: `agents.operator_session`, as resolveDefaultReceiver reads it. */
  configuredReceiver?: Parameters<typeof resolveDefaultReceiver>[1];
  /** The escalation resolver (tests inject a failing one); default: the one the queue routes with. */
  resolveEscalation?: typeof resolveEscalationOwnerOfNode;
  /** Work caps (tests); default ROUTING_LIMITS. */
  limits?: RoutingLimits;
  /** Throws when the work budget is spent (tests); default: ROUTING_WORK_BUDGET_MS from the start of the read. */
  budget?: () => void;
}

export interface RoutingLimits {
  /** Agent seats read; more than this and there is no report. */
  seats: number;
  /** Holders of recently handed-on rows; more and that section isn't counted. */
  holders: number;
  /** Open rows materialised; more and that section isn't counted. */
  openRows: number;
}

/** #5078's seat and holder limits, and a finite open-row cap. Over a cap the section is unavailable: a truncated count is
 *  never presented as exact. */
export const ROUTING_LIMITS: RoutingLimits = { seats: 1_024, holders: 4_096, openRows: 10_000 };
/** The cooperative work budget, checked between stages and iterations (#5078). It can't interrupt one long query; the
 *  worker's parent deadline is the backstop. */
export const ROUTING_WORK_BUDGET_MS = 200;
const BUDGET_LABEL = `time budget (${ROUTING_WORK_BUDGET_MS} ms) ran out`;

/** A section over its cap: named with the cap, not as a read failure. */
class Capped extends Error {
  constructor(readonly label: string) { super(label); }
}
/** Thrown through the per-source catches once the budget is spent, so a spent budget is never tagged to one holder or seat. */
const BUDGET_SPENT = Symbol("routing budget spent");

export const ROUTING_ROW_SAMPLE = 5;

/** Why agents.operator_session couldn't be used, as a fixed phrase. The setting's problem text carries the raw value and
 *  any error message, so it is classified, never repeated; text of an unknown shape gets the generic phrase. */
function settingReason(problem: string): string {
  if (/\bnot an agent's session\b|\bisn't an agent's session\b/.test(problem)) return "not an agent's session";
  if (/\bcouldn't be read\b/.test(problem)) return "the setting couldn't be read";
  return "the setting isn't usable";
}
const LIVE = new Set(["running", "idle", "unknown"]);
const NO_OWNER = new Set<EscalationOwner["outcome"]>(["ambiguous", "unavailable", "self", "cycle", "unknown"]);

interface Seat {
  nodeId: string;
  rigId: string;
  rigName: string;
  logicalId: string;
  address: string;
  session: string | null;
  status: string | null;
  intentional: boolean;
  /** A person's stop before the seat's first start is in force (seat_stops_before_start); null when that record couldn't
   *  be read, so whether the seat was held is unknown. */
  held: boolean | null;
  attachmentType: string | null;
  /** `claimed`: a session OpenRig didn't launch, which `rig down` releases as `rig unclaim` does and leaves running. */
  origin: string | null;
}

/** A name more than one seat answers to. */
interface Ambiguous { ambiguous: Seat[] }

function isAmbiguous(resolved: Seat | Ambiguous): resolved is Ambiguous {
  return "ambiguous" in resolved;
}

function isLive(seat: Seat): boolean {
  return LIVE.has(seat.status ?? "");
}

function isExternal(seat: Seat): boolean {
  return seatProcessOwner(resolveSeatKind(seat.attachmentType)) === "external";
}

function sample(ids: string[]): Pick<RoutingFinding, "rows" | "count"> {
  return { rows: ids.slice(0, ROUTING_ROW_SAMPLE), count: ids.length };
}

function count(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** Agent seats of the rigs that aren't archived, each with its newest session (by id, as the resolvers pick it). A terminal
 *  member isn't an agent: nothing routes to it. */
function readSeats(db: Database.Database, cap: number): Array<Omit<Seat, "held">> {
  const rows = db.prepare(`SELECT n.id AS nodeId, n.rig_id AS rigId, r.name AS rigName, n.logical_id AS logicalId,
      replace(n.logical_id, '.', '-') || '@' || r.name AS address, s.session_name AS session, s.status,
      s.intentionally_stopped AS intentional, b.attachment_type AS attachmentType, s.origin AS origin
    FROM nodes n JOIN rigs r ON r.id = n.rig_id
    LEFT JOIN sessions s ON s.id = (SELECT id FROM sessions WHERE node_id = n.id ORDER BY id DESC LIMIT 1)
    LEFT JOIN bindings b ON b.node_id = n.id
    WHERE r.archived_at IS NULL AND (n.runtime IS NULL OR n.runtime != 'terminal')
    ORDER BY r.name, n.logical_id, n.id LIMIT ?`).all(cap + 1) as Array<Omit<Seat, "intentional" | "held"> & { intentional: number | null }>;
  if (rows.length > cap) throw new Capped(`seats (more than ${cap}; not read)`);
  return rows.map((row) => ({ ...row, intentional: row.intentional === 1 }));
}

/** Seats whose stop before their first start is in force. A store without the table (an older schema) has none; that is
 *  checked apart from the read, so a failed read is unavailable rather than "not held". */
function readHolds(db: Database.Database): Set<string> {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'seat_stops_before_start'").get()) return new Set();
  return new Set((db.prepare("SELECT node_id FROM seat_stops_before_start").all() as Array<{ node_id: string }>).map((row) => row.node_id));
}

/** A whole read: the rig lookup, then the report. What the worker runs inside its read-only transaction. */
export type RoutingReadOutcome =
  | { kind: "report"; report: RoutingReport }
  | { kind: "not-found" }
  | { kind: "unavailable"; why: "rigs-unreadable" };

export function readRoutingRequest(db: Database.Database, options: RoutingReportOptions = {}): RoutingReadOutcome {
  const rigId = options.rigId;
  if (rigId !== undefined) {
    let rig: { archived_at: string | null } | undefined;
    try { rig = db.prepare("SELECT archived_at FROM rigs WHERE id = ?").get(rigId) as { archived_at: string | null } | undefined; }
    catch { return { kind: "unavailable", why: "rigs-unreadable" }; }
    if (!rig) return { kind: "not-found" };
    if (rig.archived_at) {
      return { kind: "report", report: { scope: "rig", rigId, findings: [], unavailable: [`rig ${rigId} is archived; this report covers active rigs only`] } };
    }
  }
  return { kind: "report", report: routingDependencies(db, options) };
}

export function routingDependencies(db: Database.Database, options: RoutingReportOptions = {}): RoutingReport {
  const scope: RoutingReport["scope"] = options.rigId ? "rig" : "host";
  const unavailable: string[] = [];
  const findings: RoutingFinding[] = [];
  const limits = options.limits ?? ROUTING_LIMITS;
  const resolveEscalation = options.resolveEscalation ?? resolveEscalationOwnerOfNode;
  // Labels are deduplicated and sorted, so the same failure reads the same every time.
  const report = (): RoutingReport => ({ scope, ...(options.rigId ? { rigId: options.rigId } : {}), findings,
    unavailable: [...new Set(unavailable)].sort() });

  const deadline = performance.now() + ROUTING_WORK_BUDGET_MS;
  const budget = options.budget ?? (() => { if (performance.now() >= deadline) throw new Error("budget"); });
  let spent = false;
  /** Between stages and iterations: once the budget is spent, every later part is unavailable. */
  const check = () => {
    if (spent) throw BUDGET_SPENT;
    try { budget(); } catch { spent = true; throw BUDGET_SPENT; }
  };
  /** Each part reads on its own: one that throws is named in `unavailable`, and the rest of the report still stands. */
  const part = <T>(name: string, read: () => T): T | null => {
    try {
      check();
      return read();
    } catch (error) {
      if (error === BUDGET_SPENT) unavailable.push(name, BUDGET_LABEL);
      else unavailable.push(error instanceof Capped ? error.label : name);
      return null;
    }
  };
  /** One source's failure inside a part: tagged to it, unless the budget is what ran out. */
  const tag = (error: unknown, label: string) => {
    if (error === BUDGET_SPENT) throw error;
    unavailable.push(label);
  };

  const seats = part("seats", () => {
    const read = readSeats(db, limits.seats);
    let holds: Set<string> | null;
    try { holds = readHolds(db); } catch { holds = null; unavailable.push("stops before first start"); }
    return read.map((seat): Seat => {
      const held = holds === null ? null : holds.has(seat.nodeId);
      return { ...seat, held, intentional: seat.intentional || held === true };
    });
  });
  if (!seats) return report();
  // The seats the report is about: the rig `rig down` stops, or the seats stopped on this host. External-CLI seats are
  // left running by an ordinary down; with --delete the seat record is removed while the process is still left running.
  const inScope = seats.filter((seat) => options.rigId
    ? seat.rigId === options.rigId && (options.delete === true || !isExternal(seat))
    : !isLive(seat));
  const scopeIds = new Set(inScope.map((seat) => seat.nodeId));
  const ambiguousRefs = new Set<string>();
  const noteAmbiguous = (name: string, matches: Seat[]) => {
    const label = `ambiguous seat reference "${name}" (${matches.length} seats match: ${matches.map((seat) => seat.nodeId).join(", ")})`;
    if (!ambiguousRefs.has(label)) {
      ambiguousRefs.add(label);
      unavailable.push(label);
    }
  };
  /** A route, destination or session resolves against all seats, exact session name before derived address. More than one
   *  match is unresolved: never attributed to a candidate or narrowed to the seats in scope. It is noted as unavailable
   *  when a candidate is in scope, since only then can it change what the report says about the scope. */
  const resolveSeat = (name: string | null | undefined): Seat | Ambiguous | undefined => {
    if (!name) return undefined;
    const local = routeOnThisHost(name);
    if (local === null) {
      // A route qualified with a host, when this daemon doesn't know its own host id: it may be local. Unproven, so it is
      // neither attributed nor taken as proof of a foreign route.
      if (splitRoute(name).host !== null && getSelfHostId() === null) {
        unavailable.push("locality of host-qualified routes (this daemon's host id isn't known)");
      }
      return undefined;
    }
    const exact = seats.filter((seat) => seat.session === name);
    const sameLocal = exact.length || name === local ? exact : seats.filter((seat) => seat.session === local);
    const matches = sameLocal.length ? sameLocal : seats.filter((seat) => seat.address === local);
    if (matches.length === 0) return undefined;
    if (matches.length === 1) return matches[0]!;
    if (matches.some((seat) => scopeIds.has(seat.nodeId))) noteAmbiguous(name, matches);
    return { ambiguous: matches };
  };
  /** The seat in scope a route, destination or session names (a route carried from another host names none here). */
  const inScopeSeat = (name: string | null | undefined): Seat | undefined => {
    const seat = resolveSeat(name);
    return seat && !isAmbiguous(seat) && scopeIds.has(seat.nodeId) ? seat : undefined;
  };
  /** A row's own seat, when its destination may be the seat its route names: a row routed to itself depends on nothing
   *  else. An ambiguous destination may be the route's seat only if that seat is one of its candidates. */
  const mayBeRouteSeat = (destination: Seat | Ambiguous | undefined, routeSeat: Seat) =>
    destination !== undefined && (isAmbiguous(destination) ? destination.ambiguous.includes(routeSeat) : destination === routeSeat);
  const externalSeatRemoved = (seat: Seat) => scope === "rig" && options.delete === true && isExternal(seat);
  // A live session OpenRig didn't launch is released by `rig down`, as `rig unclaim` does, and keeps running as its owner's.
  const claimedSeatReleased = (seat: Seat) => scope === "rig" && !isExternal(seat) && isLive(seat) && seat.origin === "claimed";
  const stops = (seat: Seat) => externalSeatRemoved(seat)
    ? `${seat.address}, whose seat this rig down removes while leaving its external CLI process running`
    : claimedSeatReleased(seat) ? `${seat.address}, which this rig down releases from its seat as \`rig unclaim\` does, leaving its session running`
    : scope === "rig" ? `${seat.address}, which this rig down stops` : `${seat.address}, which is stopped`;
  const waitFor = (seat: Seat) => externalSeatRemoved(seat) ? "while its seat is removed"
    : claimedSeatReleased(seat) ? "while it's released" : "while it's stopped";
  // Lines by the seat they're about (node id: two rigs may share a name).
  const lines = new Map<string, RoutingFinding[]>();
  const add = (seat: Seat, finding: Omit<RoutingFinding, "kind" | "seat">) => {
    lines.set(seat.nodeId, [...(lines.get(seat.nodeId) ?? []), { kind: "dependency", seat: seat.address, ...finding }]);
  };

  // The receiving agent, as the daemon resolves it: the setting, else the kernel operator's seat when this host has one.
  const receiver = part<DefaultReceiver>("receiver", () => resolveDefaultReceiver(db, options.configuredReceiver));
  // Receiver uncertainty is named whether or not the receiver is in scope: a setting that couldn't be used (its raw value
  // and error text are never repeated here), and a status that couldn't be read.
  if (receiver?.note) unavailable.push("receiver setting (agents.operator_session couldn't be used)");
  if (receiver && receiver.state === "unknown" && receiver.recorded === undefined) unavailable.push("receiver status");
  const receiverSeat = inScopeSeat(receiver?.session);
  if (receiver && receiverSeat) {
    // A setting that couldn't be used (not an agent's session, unreadable) is named as such, never as unset.
    const how = receiver.source === "setting" ? "chosen in agents.operator_session"
      : receiver.note ? `the kernel operator, since agents.operator_session couldn't be used: ${settingReason(receiver.note)}`
      : "the kernel operator, since agents.operator_session is unset";
    add(receiverSeat, {
      code: "receiver",
      message: `The receiving agent is ${stops(receiverSeat)} (${how}): what a person answers with nothing else reading it, `
        + `and the permission answers it settles, wait for it ${waitFor(receiverSeat)}.`,
      action: "Keep it running, or choose another receiving agent with `rig config set agents.operator_session <seat>`. That also "
        + "changes who settles permission answers and receives alerts, so it's your choice.",
    });
  }

  // Open rows: those whose return route names a seat in scope, and those addressed to one.
  part("open rows", () => {
    const open = db.prepare(`SELECT qitem_id, destination_session, return_route FROM queue_items
        WHERE state IN ('pending', 'in-progress', 'blocked') ORDER BY ts_updated DESC, rowid DESC LIMIT ?`)
      .all(limits.openRows + 1) as Array<{ qitem_id: string; destination_session: string; return_route: string | null }>;
    if (open.length > limits.openRows) throw new Capped(`open rows (more than ${limits.openRows}; not counted)`);
    const routed = new Map<Seat, string[]>();
    const addressed = new Map<Seat, string[]>();
    for (const [index, row] of open.entries()) {
      if (index % 256 === 0) check();
      const routeSeat = inScopeSeat(row.return_route);
      const destinationSeat = resolveSeat(row.destination_session);
      if (routeSeat && !mayBeRouteSeat(destinationSeat, routeSeat)) {
        routed.set(routeSeat, [...(routed.get(routeSeat) ?? []), row.qitem_id]);
      }
      if (destinationSeat && !isAmbiguous(destinationSeat) && scopeIds.has(destinationSeat.nodeId)) {
        addressed.set(destinationSeat, [...(addressed.get(destinationSeat) ?? []), row.qitem_id]);
      }
    }
    for (const [seat, ids] of routed) {
      add(seat, {
        code: "return-routes",
        message: `${count(ids.length, "open row")} carry a return route to ${stops(seat)}: their questions and their seats' prompts go there.`,
        action: "Finish, hand off or cancel these rows, or keep the seat running. No command changes a row's return route.",
        ...sample(ids),
      });
    }
    for (const [seat, ids] of addressed) {
      add(seat, {
        code: "addressed-rows",
        message: `${count(ids.length, "open row")} ${ids.length === 1 ? "is" : "are"} addressed to ${stops(seat)}.`,
        action: "Keep the seat running, or move a row to another seat with `rig queue fallback <id> --destination <seat>`.",
        ...sample(ids),
      });
    }
  });

  // Rows handed on within the hand-on window: the seat that handed one on still sends its prompts to that row's route.
  part("handed-on rows", () => {
    const now = options.now ?? Date.now();
    const since = new Date(now - HANDED_ON_ROUTE_MINUTES * 60_000).toISOString();
    const holders = db.prepare(`SELECT DISTINCT destination_session FROM queue_items WHERE ${HANDED_ON_STATE_SQL}
        AND return_route IS NOT NULL AND ts_updated >= ? ORDER BY destination_session LIMIT ?`)
      .all(since, limits.holders + 1) as Array<{ destination_session: string }>;
    if (holders.length > limits.holders) throw new Capped(`handed-on rows (more than ${limits.holders} holders; not counted)`);
    const byRoute = new Map<Seat, Array<{ id: string; at: number; rowid: number }>>();
    for (const { destination_session: holder } of holders) {
      check();
      const resolvedHolder = resolveSeat(holder);
      // The eligibility the native permission ask and the prompt relay use, so the report and delivery agree; read
      // strictly, so a failed read is unavailable for this holder rather than no route, and the other holders still count.
      let row: ReturnType<typeof handedOnRoutedRowStrict> = null;
      try { row = handedOnRoutedRowStrict(db, holder, now); } catch (error) { tag(error, `handed-on rows from ${holder}`); continue; }
      const routeSeat = row ? inScopeSeat(row.route) : undefined;
      if (row && routeSeat && !mayBeRouteSeat(resolvedHolder, routeSeat)) {
        byRoute.set(routeSeat, [...(byRoute.get(routeSeat) ?? []), { id: row.qitemId, at: Date.parse(row.tsUpdated), rowid: row.rowid }]);
      }
    }
    for (const [seat, rows] of byRoute) {
      // Newest first across holders, by each selected row's own update time, then rowid.
      const ids = rows.sort((a, b) => (b.at - a.at) || (b.rowid - a.rowid)).map((row) => row.id);
      add(seat, {
        code: "handed-on",
        message: `${count(ids.length, "row")} handed on in the last ${HANDED_ON_ROUTE_MINUTES} minutes carry a return route to `
          + `${stops(seat)}: permission asks from the seats that handed them on may still go there.`,
        action: `Keep the seat running until those seats take other work, or for up to ${HANDED_ON_ROUTE_MINUTES} minutes after each handoff.`,
        ...sample(ids),
      });
    }
  });

  // Escalation, by the resolver the queue routes with: each seat's own outcome, and seats outside the scope whose
  // escalations go to a seat in it.
  // Each seat is read on its own: one seat's failure is unavailable for that seat, and the others keep their results.
  const outcomes = part("escalation", () => {
    const read = new Map<string, EscalationOwner>();
    for (const seat of seats) {
      check();
      try { read.set(seat.nodeId, resolveEscalation(db, seat.nodeId, seat.session ?? seat.address)); }
      catch (error) { tag(error, `escalation for ${seat.address}`); }
    }
    return read;
  });
  const topLevel = new Set<string>();
  if (outcomes) {
    for (const seat of scope === "rig" ? inScope : seats) {
      const owner = outcomes.get(seat.nodeId);
      if (!owner) continue;
      if (owner.outcome === "none" && owner.reason === "no escalation destination declared") topLevel.add(seat.nodeId);
      else if (owner.outcome === "unavailable" && owner.reason.startsWith("escalates_to unavailable: destination is on another host")) {
        // A lead on another host is a declared choice, not a broken edge: the idle lead notice reaches it there.
        add(seat, {
          code: "escalation-outcome",
          message: `${seat.address}'s escalates_to lead is on another host. The idle lead notice reaches it there; this daemon's other escalations about the seat can't go to another host and take their usual fallback here.`,
          action: "Nothing to fix if that's intended.",
        });
      } else if (NO_OWNER.has(owner.outcome)) {
        const undeclared = owner.outcome === "ambiguous" && owner.reason.startsWith("delegates_to ambiguous");
        add(seat, {
          code: "escalation-outcome",
          message: `Escalations about ${seat.address} have no single owner (${owner.outcome}): ${owner.reason}.`,
          action: undeclared
            ? `Declare one with \`rig edge add ${seat.rigName} ${seat.logicalId} <seat> --kind escalates_to\` (a logical ID in ${seat.rigName}, or a seat address).`
            : "Its declared escalates_to edge doesn't resolve to one running seat; fixing or replacing that edge is your call.",
        });
      } else if (owner.outcome === "parent" && !owner.owner) {
        // The resolver keeps a declared parent even when it has no recorded session; then nothing can wake it.
        add(seat, {
          code: "escalation-outcome",
          message: `Escalations about ${seat.address} go to its delegation parent, which has no recorded session to receive them.`,
          action: `Start ${seat.address}'s delegation parent, or deliberately change its delegates_to edge.`,
        });
      }
    }
    // The seats a named owner no seat answers to could belong to: every seat that records a session of that name (any of its
    // sessions, not only the newest by id) and, for a delegation parent, the seats declared to delegate to this one (the
    // resolver names one of their sessions, by creation time). Only if one of them is in the scope can the owner change what
    // the report says about it. No candidate at all, or a read that fails, leaves that open, so the entry is kept.
    // A terminal member is not an agent seat (readSeats leaves it out, as nothing routes to it), so an owner that is one is
    // never in the scope and is not named here.
    const ownerMayBeInScope = (seat: Seat, ownerName: string, outcome: string): boolean => {
      try {
        const candidates = new Set((db.prepare("SELECT DISTINCT node_id AS id FROM sessions WHERE session_name = ?")
          .all(ownerName) as Array<{ id: string }>).map((row) => row.id));
        if (outcome === "parent") {
          for (const row of db.prepare("SELECT DISTINCT source_id AS id FROM edges WHERE target_id = ? AND kind = 'delegates_to'")
            .all(seat.nodeId) as Array<{ id: string }>) candidates.add(row.id);
        }
        return candidates.size === 0 || [...candidates].some((id) => scopeIds.has(id));
      } catch {
        return true;
      }
    };
    // A seat that is itself stopped (or stopping with the rig) depends on nothing live, so only the others count.
    for (const seat of seats) {
      if (scopeIds.has(seat.nodeId)) continue;
      const owner = outcomes.get(seat.nodeId);
      if (!owner) continue;
      const named = owner.outcome === "parent" || owner.outcome === "routed";
      const resolved = named ? resolveSeat(owner.owner) : undefined;
      // A named owner no seat answers to (the resolver picks a delegation parent's session by creation time, this report a
      // seat's by id, so the two can name different sessions) is uncertainty, not "nothing depends on it": a seat in scope
      // might be the one the escalation reaches. A seat outside the scope, or an ambiguous name, is handled as before.
      // The uncertainty is only about the scope, so it is named only when a seat the owner could be is in the scope: a
      // parent and child in an unrelated rig can disagree the same way without touching this report.
      if (named && owner.owner && resolved === undefined && routeOnThisHost(owner.owner) !== null
        && ownerMayBeInScope(seat, owner.owner, owner.outcome)) {
        unavailable.push(`escalation owner of ${seat.address} (${owner.owner}) matches no seat's current session`);
      }
      const target = resolved && !isAmbiguous(resolved) && scopeIds.has(resolved.nodeId) ? resolved : undefined;
      if (!target || target === seat) continue;
      add(target, {
        code: "escalation-target",
        message: `Escalations about ${seat.address} go to ${stops(target)} (${owner.outcome === "parent" ? "its delegation parent" : "its escalates_to edge"}).`,
        action: owner.outcome === "parent"
          ? `Keep ${target.address} running, or deliberately change ${seat.address}'s delegation parent (its delegates_to edge) so work escalates elsewhere; a declared delegation parent takes precedence over another owner.`
          : `Keep ${target.address} running, or remove or replace the existing escalates_to edge (for example, remove it and then \`rig edge add ${seat.rigName} ${seat.logicalId} <seat> --kind escalates_to\`), then check the seat declares exactly one escalates_to destination.`,
      });
    }
  }

  // Each seat in scope: its state lines, then its dependency lines. At host scope, stopped seats nothing depends on are
  // grouped into one line each, so a host with many stopped rigs stays readable.
  const quietOnPurpose: string[] = [];
  const quietStopped: string[] = [];
  const quietUnverified: string[] = [];
  for (const seat of inScope) {
    const deps = lines.get(seat.nodeId) ?? [];
    lines.delete(seat.nodeId);
    const state: RoutingFinding[] = [];
    if (!isLive(seat) && seat.held && !seat.status) {
      state.push({ kind: "state", code: "stopped-on-purpose", seat: seat.address,
        message: `${seat.address} ${scope === "rig" ? "was" : "is"} stopped before its first start, on purpose.` });
    } else if (!isLive(seat) && seat.intentional) {
      state.push({ kind: "state", code: "stopped-on-purpose", seat: seat.address,
        message: `${seat.address} ${scope === "rig" ? "was already stopped" : "is stopped"} on purpose.` });
    } else if (!isLive(seat) && seat.status && seat.held === null) {
      // Not deliberate by its session, but its stop record couldn't be read: it may have been held, so no negative claim.
      state.push({ kind: "state", code: "stopped-unverified", seat: seat.address,
        message: `${seat.address} ${scope === "rig" ? "was already" : "is"} recorded as ${seat.status}; whether it was stopped on purpose couldn't be checked (its stop record couldn't be read).` });
    } else if (!isLive(seat) && seat.status) {
      state.push({ kind: "state", code: "stopped", seat: seat.address,
        message: `${seat.address} ${scope === "rig" ? "was already" : "is"} recorded as ${seat.status}, not as a deliberate stop.` });
    }
    if (scope === "rig" && topLevel.has(seat.nodeId)) {
      state.push({ kind: "state", code: "top-level", seat: seat.address,
        message: `${seat.address} is a top-level seat: no delegation parent and no escalates_to edge, so escalations about it take this host's usual route.` });
    }
    if (scope === "host" && deps.length === 0) {
      if (seat.intentional) quietOnPurpose.push(seat.address);
      else if (seat.status && seat.held === null) quietUnverified.push(seat.address);
      else if (seat.status) quietStopped.push(seat.address);
      continue;
    }
    findings.push(...state, ...deps);
  }
  // Seats outside the scope have lines only for their own escalation (host scope: running seats with no single owner).
  for (const deps of lines.values()) findings.push(...deps);
  if (scope === "host") {
    const group = (code: RoutingFindingCode, names: string[], text: string) => {
      if (names.length) findings.push({ kind: "state", code, seat: names[0]!, seats: names, message: `${text}: ${names.join(", ")}.` });
    };
    // Only a complete report may say nothing depends on them; a partial one says what it could and couldn't read.
    const none = unavailable.length === 0 ? ", and nothing here depends on them"
      : "; no dependency on them was found in the parts that could be read";
    group("stopped-on-purpose", quietOnPurpose, `Stopped on purpose${none}`);
    group("stopped", quietStopped, `Stopped, not recorded as a deliberate stop${none}`);
    group("stopped-unverified", quietUnverified, `Stopped; whether on purpose couldn't be checked, since stop records couldn't be read${none}`);
    group("top-level", seats.filter((seat) => topLevel.has(seat.nodeId)).map((seat) => seat.address),
      "Top-level seats (no delegation parent and no escalates_to edge; escalations about them take this host's usual route)");
  }
  return report();
}
