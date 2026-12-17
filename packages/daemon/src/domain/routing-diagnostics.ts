import { performance } from "node:perf_hooks";
import type Database from "better-sqlite3";
import { resolveDefaultReceiver } from "./default-receiver.js";
import { resolveEscalationOwnerOfNode } from "./escalation-owner.js";
import { handedOnRoutedRow, HANDED_ON_ROUTE_MINUTES, HANDED_ON_STATE_SQL, routeOnThisHost } from "./return-route.js";
import { stopBeforeStart } from "./seat-stop-before-start.js";

interface Seat {
  id: string;
  address: string;
  status: string | null;
  intentionallyStopped: number | null;
}

interface Finding {
  kind: "state" | "dependency";
  seat: string;
  message: string;
}

export function readRoutingDiagnostics(db: Database.Database, rigId?: string, now = Date.now()): Finding[] {
  const deadline = performance.now() + 200;
  const checkBudget = () => {
    if (performance.now() >= deadline) throw new Error("Routing diagnostic budget expired");
  };
  const seats = db.prepare(`SELECT n.id,
    COALESCE(s.session_name, replace(n.logical_id, '.', '-') || '@' || r.name) AS address,
    s.status, s.intentionally_stopped AS intentionallyStopped
    FROM nodes n JOIN rigs r ON r.id = n.rig_id
    LEFT JOIN sessions s ON s.id = (SELECT id FROM sessions WHERE node_id = n.id ORDER BY created_at DESC, id DESC LIMIT 1)
    WHERE ${rigId === undefined ? "r.archived_at IS NULL" : "r.id = ?"}
    ORDER BY r.name, n.logical_id`).all(...(rigId === undefined ? [] : [rigId])) as Seat[];
  for (const seat of seats) {
    if (!seat.intentionallyStopped && stopBeforeStart(db, seat.id)) seat.intentionallyStopped = 1;
  }
  const affected = new Set(seats.filter(seat => rigId !== undefined || seat.intentionallyStopped ||
    seat.status === "exited" || seat.status === "superseded" || seat.status === "detached").map(seat => seat.address));
  const receiver = resolveDefaultReceiver(db);
  if (receiver.note) throw new Error(receiver.note);
  const findings: Finding[] = [];
  const openRows = db.prepare(`SELECT destination_session AS destination, return_route AS route, COUNT(*) AS count
    FROM queue_items WHERE state IN ('pending', 'in-progress', 'blocked')
    GROUP BY destination_session, return_route`).all() as Array<{ destination: string; route: string | null; count: number }>;
  const addressed = new Map<string, number>();
  const routed = new Map<string, number>();
  for (const row of openRows) {
    checkBudget();
    if (affected.has(row.destination)) addressed.set(row.destination, (addressed.get(row.destination) ?? 0) + row.count);
    const route = row.route && routeOnThisHost(row.route);
    if (route && affected.has(route)) routed.set(route, (routed.get(route) ?? 0) + row.count);
  }
  const recentHolders = db.prepare(`SELECT DISTINCT destination_session AS holder FROM queue_items
    WHERE ${HANDED_ON_STATE_SQL} AND return_route IS NOT NULL
      AND ts_updated >= ?`).all(new Date(now - HANDED_ON_ROUTE_MINUTES * 60_000).toISOString()) as Array<{ holder: string }>;
  const recentRoutes = new Map<string, number>();
  for (const { holder } of recentHolders) {
    checkBudget();
    const row = handedOnRoutedRow(db, holder, now);
    const address = row && routeOnThisHost(row.route);
    if (address && affected.has(address)) recentRoutes.set(address, (recentRoutes.get(address) ?? 0) + 1);
  }
  const declaredEdge = db.prepare("SELECT 1 FROM edges WHERE source_id = ? AND kind = 'escalates_to'");

  for (const seat of seats) {
    checkBudget();
    const add = (kind: Finding["kind"], message: string) => findings.push({ kind, seat: seat.address, message });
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
  return findings;
}
