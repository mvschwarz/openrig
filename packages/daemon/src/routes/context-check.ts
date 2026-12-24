// `rig context check` over HTTP, so the CLI and Studio give the same answer from the machine the seats run on.
//   GET  /api/context/seat?seat=&rig=       -> what a seat was told, in order, with sources (seat-context.ts)
//   POST /api/context/check                 { rig?: <rig id or name>, seat?: <session name or logical id> } -> { rig, seats, counts }
//   GET  /api/context/repairs/:id           -> a kept repair (the change, the file, the finding it fixes)
//   POST /api/context/repairs/:id/propose   { person } -> a Needs you card asking that person to accept it; their Accept applies it
//   POST /api/context/repairs/:id/apply     -> a person applies it from their own terminal; checks the seat again
//   POST /api/context/repairs/:id/undo      -> a person puts an applied repair's line back; checks the seat again
// The check reads only; it keeps each repair it finds. Applying is the one write: see context-check-service.ts.
import { Hono, type Context } from "hono";
import type Database from "better-sqlite3";
import type { ContextPackLibraryService } from "../domain/context-packs/context-pack-library-service.js";
import { applyRepair, checkRig, checkSeat, daemonCheckDeps, proposeRepair, readRepair, undoRepair, type CheckDeps } from "../domain/context-check-service.js";
import type { QueueRepository } from "../domain/queue-repository.js";
import { transportSenderSession } from "./require-sender-identity.js";
import type { RigRepository } from "../domain/rig-repository.js";
import { readSeatContext } from "../domain/seat-context.js";
import { deriveCanonicalSessionName } from "../domain/session-name.js";

function depsOf(c: { get(key: never): unknown }): CheckDeps {
  const rigRepo = c.get("rigRepo" as never) as RigRepository;
  return daemonCheckDeps(rigRepo.db as Database.Database, (c.get("contextPackLibrary" as never) as ContextPackLibraryService | undefined) ?? null);
}

function rigIdOf(db: Database.Database, rig: string): string | null {
  const row = db.prepare("SELECT id FROM rigs WHERE id = ? OR name = ? ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END LIMIT 1").get(rig, rig, rig) as { id: string } | undefined;
  return row?.id ?? null;
}

/** A seat named by its session name (dev1-impl@acme), or by its logical id within a named rig. */
export function resolveSeatRef(db: Database.Database, seat: string, rig?: string | null): { rigId: string; logicalId: string } | null {
  if (rig) {
    const rigId = rigIdOf(db, rig);
    if (!rigId) return null;
    const nodes = db.prepare("SELECT logical_id FROM nodes WHERE rig_id = ?").all(rigId) as Array<{ logical_id: string }>;
    const name = (db.prepare("SELECT name FROM rigs WHERE id = ?").get(rigId) as { name: string }).name;
    const hit = nodes.find((n) => n.logical_id === seat) ?? nodes.find((n) => canonical(n.logical_id, name) === seat || canonical(n.logical_id, name) === `${seat}@${name}`);
    return hit ? { rigId, logicalId: hit.logical_id } : null;
  }
  const at = seat.lastIndexOf("@");
  if (at <= 0) return null;
  return resolveSeatRef(db, seat, seat.slice(at + 1));
}
function canonical(logicalId: string, rigName: string): string {
  const dot = logicalId.indexOf(".");
  return dot > 0 ? deriveCanonicalSessionName(logicalId.slice(0, dot), logicalId.slice(dot + 1), rigName) : `${logicalId}@${rigName}`;
}

export function contextCheckRoutes(): Hono {
  const router = new Hono();

  // GET /api/context/seat?seat=<session name | logical id>[&rig=<rig>] — what the seat was told (seat-context.ts).
  router.get("/seat", (c) => {
    const seat = c.req.query("seat");
    if (!seat) return c.json({ error: "seat_required", message: "Say which seat: ?seat=<session name>, or ?seat=<logical id>&rig=<rig>." }, 400);
    const deps = depsOf(c);
    const ref = resolveSeatRef(deps.db, seat, c.req.query("rig") ?? null);
    if (!ref) return c.json({ error: "seat_not_found", message: `Seat "${seat}" isn't on this daemon. Check seats with: rig ps --nodes` }, 404);
    return c.json(readSeatContext(deps.db, ref.rigId, ref.logicalId));
  });

  router.post("/check", async (c) => {
    let body: { rig?: unknown; seat?: unknown } = {};
    try { body = await c.req.json(); } catch { return c.json({ error: "invalid_body", message: "The body must be JSON: { rig, seat? }." }, 400); }
    const deps = depsOf(c);
    const seatName = typeof body.seat === "string" && body.seat ? body.seat : null;
    const rigName = typeof body.rig === "string" && body.rig ? body.rig : null;
    if (!seatName && !rigName) return c.json({ error: "rig_required", message: "Say what to check: { rig } for every seat, or { seat } (a session name)." }, 400);
    const started = Date.now();
    let seats;
    let rigId: string | null;
    if (seatName) {
      const ref = resolveSeatRef(deps.db, seatName, rigName);
      if (!ref) return c.json({ error: "seat_not_found", message: `Seat "${seatName}" isn't on this daemon${rigName ? ` in rig "${rigName}"` : ""}. Check seats with: rig ps --nodes` }, 404);
      rigId = ref.rigId;
      seats = [checkSeat(deps, ref.rigId, ref.logicalId)!];
    } else {
      rigId = rigIdOf(deps.db, rigName!);
      if (!rigId) return c.json({ error: "rig_not_found", message: `Rig "${rigName}" isn't on this daemon. List rigs with: rig ps` }, 404);
      seats = checkRig(deps, rigId);
    }
    const counts = seats.reduce((n, s) => ({ gaps: n.gaps + s.counts.gaps, notes: n.notes + s.counts.notes, repairs: n.repairs + s.counts.repairs }), { gaps: 0, notes: 0, repairs: 0 });
    return c.json({ rig: { id: rigId, name: (deps.db.prepare("SELECT name FROM rigs WHERE id = ?").get(rigId) as { name: string }).name }, seats, counts, ms: Date.now() - started });
  });

  router.get("/repairs/:id", (c) => {
    const repair = readRepair({}, c.req.param("id"));
    if (!repair) return c.json({ error: "repair_not_found", message: "That repair isn't kept on this machine. Run the check again for a current one." }, 404);
    return c.json(repair);
  });

  router.post("/repairs/:id/propose", async (c) => {
    const body = await c.req.json().catch(() => ({})) as { person?: unknown };
    const person = typeof body.person === "string" ? body.person.trim() : "";
    if (!/^[^\s,]{1,200}$/.test(person)) return c.json({ error: "person_required", message: "Say who decides: { \"person\": \"<their id>\" }." }, 400);
    const queue = c.get("queueRepo" as never) as QueueRepository | undefined;
    if (!queue) return c.json({ error: "queue_unavailable", message: "The queue isn't available on this daemon." }, 503);
    try {
      const db = (c.get("rigRepo" as never) as RigRepository).db as Database.Database;
      // One open card per repair: asking again returns it.
      const findOpenByTag = (tag: string) => (db.prepare(`SELECT qitem_id AS qitemId FROM queue_items WHERE state IN ('pending', 'in-progress', 'blocked')
        AND tags IS NOT NULL AND json_valid(tags) AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?) ORDER BY ts_created DESC LIMIT 1`).get(tag) as { qitemId: string } | undefined) ?? null;
      const result = await proposeRepair({}, { create: (input: never) => queue.create(input), findOpenByTag }, c.req.param("id"), person, transportSenderSession(c) ?? null);
      return result.ok ? c.json(result, result.existing ? 200 : 201) : c.json({ error: "repair_not_proposable", message: result.message }, 404);
    } catch (e) {
      return c.json({ error: "card_not_filed", message: (e as Error).message }, 400);
    }
  });

  // An agent doesn't change context unasked: a call naming a seat is refused, whatever it asks (apply or undo).
  const agentRefusal = (c: Context, verb: "apply" | "undo") => {
    const sender = transportSenderSession(c) ?? null;
    if (!sender || /@(external|host)$/.test(sender)) return null;
    return c.json({ error: "proposal_required", message: verb === "apply"
      ? `${sender} is an agent, and an agent doesn't apply a repair: a person does. Put it in front of one: rig context repair propose ${c.req.param("id")} --to <person>.`
      : `${sender} is an agent, and an agent doesn't undo a repair: a person does, from their own terminal (rig context repair undo ${c.req.param("id")}).` }, 403);
  };

  router.post("/repairs/:id/undo", (c) => {
    const refused = agentRefusal(c, "undo");
    if (refused) return refused;
    const result = undoRepair(depsOf(c), c.req.param("id"), transportSenderSession(c) ?? null);
    if (result.ok) return c.json(result);
    const status = result.code === "not_found" ? 404 : result.code === "write_failed" ? 500 : 409;
    return c.json({ error: result.code, message: result.message, ...(result.repair ? { repair: result.repair } : {}) }, status);
  });

  router.post("/repairs/:id/apply", (c) => {
    // A person applies a repair: from their own terminal (no seat behind the call), or by accepting its card (the daemon applies that
    // itself). An agent proposes it; it never changes its own or another agent's context unasked.
    const refused = agentRefusal(c, "apply");
    if (refused) return refused;
    const result = applyRepair(depsOf(c), c.req.param("id"), transportSenderSession(c) ?? null);
    if (result.ok) return c.json(result);
    const status = result.code === "not_found" ? 404 : result.code === "write_failed" ? 500 : 409;
    return c.json({ error: result.code, message: result.message, ...(result.repair ? { repair: result.repair } : {}) }, status);
  });

  return router;
}
