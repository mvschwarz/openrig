import { performance } from "node:perf_hooks";
import type Database from "better-sqlite3";
import { describeDefaultReceiver, resolveDefaultReceiver } from "./default-receiver.js";
import { resolveEscalationOwnerOfNode } from "./escalation-owner.js";
import { handedOnRoutedRow, HANDED_ON_ROUTE_MINUTES, HANDED_ON_STATE_SQL, routeOnThisHost } from "./return-route.js";

interface Seat {
  id: string;
  address: string;
  status: string | null;
  intentionallyStopped: number | null;
}

export interface RoutingFinding {
  kind: "state" | "dependency";
  seat: string;
  message: string;
}

const MAX_SEATS = 1_024;
const MAX_RECENT_HOLDERS = 4_096;

export function readRoutingDiagnostics(db: Database.Database, rigId?: string, now = Date.now()): RoutingFinding[] {
  const deadline = performance.now() + 200;
  const checkBudget = () => {
    if (performance.now() >= deadline) throw new Error("Routing diagnostic budget expired");
  };
  const seats = db.prepare(`SELECT n.id,
    COALESCE(s.session_name, replace(n.logical_id, '.', '-') || '@' || r.name) AS address,
    s.status, (COALESCE(s.intentionally_stopped, 0) OR stopped.node_id IS NOT NULL) AS intentionallyStopped
    FROM nodes n JOIN rigs r ON r.id = n.rig_id
    LEFT JOIN seat_stops_before_start stopped ON stopped.node_id = n.id
    LEFT JOIN sessions s ON s.id = (SELECT id FROM sessions WHERE node_id = n.id ORDER BY created_at DESC, id DESC LIMIT 1)
    WHERE ${rigId === undefined ? "r.archived_at IS NULL" : "r.id = ?"}
    ORDER BY r.name, n.logical_id LIMIT ?`).all(...(rigId === undefined ? [] : [rigId]), MAX_SEATS + 1) as Seat[];
  if (seats.length > MAX_SEATS) throw new Error("Routing diagnostic seat limit exceeded");
  checkBudget();
  const affected = new Set(seats.filter(seat => rigId !== undefined || seat.intentionallyStopped ||
    seat.status === "exited" || seat.status === "superseded" || seat.status === "detached").map(seat => seat.address));
  const receiver = resolveDefaultReceiver(db);
  const findings: RoutingFinding[] = [];
  if (receiver.note && (rigId === undefined || (receiver.session !== null && affected.has(receiver.session)))) findings.push({
    kind: "dependency",
    seat: "Default receiver",
    message: describeDefaultReceiver({ ...receiver, note: "agents.operator_session could not be used; inspect the setting at its source" }),
  });
  const addressed = new Map<string, number>();
  const routed = new Map<string, number>();
  const recentRoutes = new Map<string, number>();
  if (affected.size > 0) {
    // Match destinations and routes across rigs. In particular, the holder of a
    // handed-on row may be on a different rig to the return address.
    const addresses = JSON.stringify([...affected]);
    db.function("diagnostic_local_route", (route: string | null) => route ? routeOnThisHost(route) : null);
    for (const [column, counts] of [
      ["destination_session", addressed], ["diagnostic_local_route(return_route)", routed],
    ] as const) {
      checkBudget();
      const rows = db.prepare(`SELECT ${column} AS address, COUNT(*) AS count FROM queue_items
        WHERE state IN ('pending','in-progress','blocked') AND ${column} IN (SELECT value FROM json_each(?))
        GROUP BY address`).all(addresses) as Array<{ address: string; count: number }>;
      for (const { address, count } of rows) counts.set(address, count);
    }
    checkBudget();
    const recentHolders = db.prepare(`SELECT DISTINCT destination_session AS holder FROM queue_items
      WHERE ${HANDED_ON_STATE_SQL} AND return_route IS NOT NULL AND ts_updated >= ?
        AND diagnostic_local_route(return_route) IN (SELECT value FROM json_each(?))
      LIMIT ?`).all(new Date(now - HANDED_ON_ROUTE_MINUTES * 60_000).toISOString(), addresses,
      MAX_RECENT_HOLDERS + 1) as Array<{ holder: string }>;
    if (recentHolders.length > MAX_RECENT_HOLDERS) throw new Error("Routing diagnostic holder limit exceeded");
    for (const { holder } of recentHolders) {
      checkBudget();
      // Check the holder's latest route and active work without the report's rig filter.
      const row = handedOnRoutedRow(db, holder, now);
      const address = row && routeOnThisHost(row.route);
      if (address && affected.has(address)) recentRoutes.set(address, (recentRoutes.get(address) ?? 0) + 1);
    }
  }
  const declaredEdge = db.prepare("SELECT 1 FROM edges WHERE source_id = ? AND kind = 'escalates_to'");

  for (const seat of seats) {
    checkBudget();
    const add = (kind: RoutingFinding["kind"], message: string) => findings.push({ kind, seat: seat.address, message });
    if (seat.intentionallyStopped) add("state", "Recorded as intentionally stopped.");
    const escalation = resolveEscalationOwnerOfNode(db, seat.id, seat.address);
    if (escalation.outcome === "none") {
      add("state", "Top-level seat: no escalation destination declared.");
    } else if (escalation.outcome !== "parent" && escalation.outcome !== "routed") {
      const remedy = escalation.outcome === "ambiguous" && !declaredEdge.get(seat.id)
        ? " Choose a destination with rig edge add <rig> <from> <to> --kind escalates_to."
        : " Review the declared escalation edge.";
      add("dependency", escalation.reason + "." + remedy);
    }

    if (!affected.has(seat.address)) continue;
    if (receiver.session === seat.address) {
      add("dependency", "This is the effective default receiver. Keep it running, or choose another with rig config set agents.operator_session <seat>. Changing it redirects approval and escalation traffic.");
    }
    const returning = routed.get(seat.address);
    const incoming = addressed.get(seat.address);
    if (returning) add("dependency", `${returning} open row(s) return here. Finish, hand off or cancel these rows, or keep the seat running.`);
    if (incoming) add("dependency", `${incoming} open row(s) are addressed here. Use rig queue fallback <id> --destination <seat> to redirect an affected row.`);
    const recent = recentRoutes.get(seat.address);
    if (recent) add("dependency", `${recent} recently handed-on row(s) return here. Permission asks from the seats that handed them on may still use the route for up to ${HANDED_ON_ROUTE_MINUTES} minutes.`);
  }
  checkBudget();
  return findings;
}
