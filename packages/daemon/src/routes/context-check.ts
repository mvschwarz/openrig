// `rig context check` over HTTP, so the CLI and Studio give the same answer from the machine the seats run on.
//   GET  /api/context/seat?seat=&rig=       -> what a seat was told, in order, with sources (seat-context.ts)
//   POST /api/context/check                 { rig?: <rig id or name>, seat?: <session name or logical id> } -> { rig, seats, counts }
//   GET  /api/context/repairs/:id           -> a kept repair (the change, the file, the finding it fixes)
//   POST /api/context/repairs/:id/propose   { person } -> a Needs you card asking that person to accept it; their Accept applies it
//   POST /api/context/repairs/:id/apply     -> a person applies it from their own terminal; checks the seat again
//   POST /api/context/repairs/:id/undo      -> a person puts an applied repair's line back; checks the seat again
// The check reads only; it keeps each repair it finds. Applying is the one write: see context-check-service.ts.
import { Hono, type Context, type MiddlewareHandler } from "hono";
import type Database from "better-sqlite3";
import type { ContextPackLibraryService } from "../domain/context-packs/context-pack-library-service.js";
import { constantTimeEqual } from "../middleware/auth-bearer-token.js";
import { getSelfHostId } from "../domain/hosts/fanout-contract.js";
import { applyRepair, checkRig, checkSeat, daemonCheckDeps, proposeRepair, readRepair, undoRepair, type CheckDeps, type RepairVia } from "../domain/context-check-service.js";
import type { QueueRepository } from "../domain/queue-repository.js";
import { ORIGIN_UNKNOWN_HEADER, fromLocalClient, transportSenderSession } from "./require-sender-identity.js";
import type { RigRepository } from "../domain/rig-repository.js";
import { readSeatContext } from "../domain/seat-context.js";
import { deriveCanonicalSessionName } from "../domain/session-name.js";
import { seatReleasedAddress } from "../domain/session-registry.js";

function depsOf(c: { get(key: never): unknown }): CheckDeps {
  const rigRepo = c.get("rigRepo" as never) as RigRepository;
  return daemonCheckDeps(rigRepo.db as Database.Database, (c.get("contextPackLibrary" as never) as ContextPackLibraryService | undefined) ?? null);
}

// A name means the live team: `rig up` on a stopped team archives the old rig row and makes a new one with the same name, so an
// archived row is reachable only by its id, and of the unarchived ones the newest wins.
function rigIdOf(db: Database.Database, rig: string): string | null {
  const row = db.prepare(
    "SELECT id FROM rigs WHERE id = ? OR (name = ? AND archived_at IS NULL) ORDER BY (id = ?) DESC, created_at DESC, rowid DESC LIMIT 1",
  ).get(rig, rig, rig) as { id: string } | undefined;
  return row?.id ?? null;
}

function liveRigIdByName(db: Database.Database, name: string): string | null {
  const row = db.prepare(
    "SELECT id FROM rigs WHERE name = ? AND archived_at IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 1",
  ).get(name) as { id: string } | undefined;
  return row?.id ?? null;
}

function isMissingSessionsTable(err: unknown): boolean {
  return err instanceof Error && /no such table:\s*sessions\b/i.test(err.message);
}

function storedSessionInRig(db: Database.Database, seat: string, rigId: string): { rigId: string; logicalId: string } | null {
  try {
    const stored = (db.prepare(`SELECT n.id AS nodeId, n.rig_id AS rigId, n.logical_id AS logicalId
      FROM sessions s JOIN nodes n ON n.id = s.node_id
      WHERE s.session_name = ? AND n.rig_id = ?
      ORDER BY s.rowid DESC`).all(seat, rigId) as Array<{ nodeId: string; rigId: string; logicalId: string }>)
      .find(row => !seatReleasedAddress(db, row.nodeId, seat));
    return stored ? { rigId: stored.rigId, logicalId: stored.logicalId } : null;
  } catch (err) {
    if (isMissingSessionsTable(err)) return null; /* a database without sessions: the names below */
    throw err;
  }
}

function derivedSeatInRig(db: Database.Database, seat: string, rigId: string): { rigId: string; logicalId: string } | null {
  const nodes = db.prepare("SELECT logical_id FROM nodes WHERE rig_id = ?").all(rigId) as Array<{ logical_id: string }>;
  const name = (db.prepare("SELECT name FROM rigs WHERE id = ?").get(rigId) as { name: string }).name;
  const hit = nodes.find((n) => n.logical_id === seat) ?? nodes.find((n) => canonical(n.logical_id, name) === seat || canonical(n.logical_id, name) === `${seat}@${name}`);
  return hit ? { rigId, logicalId: hit.logical_id } : null;
}

/** A seat named by its session name (dev1-impl@acme), or by its logical id within a named rig. */
export function resolveSeatRef(db: Database.Database, seat: string, rig?: string | null): { rigId: string; logicalId: string } | null {
  // A rig named but not on this daemon finds nothing (IyK-i): never read as "any rig", so a same-named seat elsewhere isn't taken for it.
  if (rig) {
    const rigId = rigIdOf(db, rig);
    if (!rigId) return null;
    return storedSessionInRig(db, seat, rigId) ?? derivedSeatInRig(db, seat, rigId);
  }
  // Nothing after `@` (`missing@`) names no rig (I1LoC).
  const at = seat.lastIndexOf("@");
  const rigSuffix = at > 0 && at < seat.length - 1 ? seat.slice(at + 1) : null;
  const suffixRigId = rigSuffix ? liveRigIdByName(db, rigSuffix) : null;
  // Exact stored session names win before derived matches (adopted seats keep their original name, #5439): search all live rigs,
  // including the newest live generation of `@<rig>` and excluding only its older shadowed generations, newest registration first.
  const excludedRigName = suffixRigId ? rigSuffix : null;
  try {
    const stored = (db.prepare(`SELECT n.id AS nodeId, n.rig_id AS rigId, n.logical_id AS logicalId
      FROM sessions s JOIN nodes n ON n.id = s.node_id JOIN rigs r ON r.id = n.rig_id
      WHERE s.session_name = ? AND r.archived_at IS NULL AND (? IS NULL OR r.name != ? OR r.id = ?)
      ORDER BY s.rowid DESC`).all(seat, excludedRigName, excludedRigName, suffixRigId) as Array<{ nodeId: string; rigId: string; logicalId: string }>)
      .find(row => !seatReleasedAddress(db, row.nodeId, seat));
    if (stored) return { rigId: stored.rigId, logicalId: stored.logicalId };
  } catch (err) {
    if (!isMissingSessionsTable(err)) throw err; /* a database without sessions */
  }
  return suffixRigId ? derivedSeatInRig(db, seat, suffixRigId) : null;
}
function canonical(logicalId: string, rigName: string): string {
  const dot = logicalId.indexOf(".");
  return dot > 0 ? deriveCanonicalSessionName(logicalId.slice(0, dot), logicalId.slice(dot + 1), rigName) : `${logicalId}@${rigName}`;
}

export function contextCheckRoutes(opts: { operatorToken?: string | null } = {}): Hono {
  const router = new Hono();
  // Proposing, applying and undoing a repair file a card or change a file. With an operator bearer configured, they take a seat on this
  // machine the way its queue writes do (a client here that names its seat, naming no other host), or a caller presenting the operator
  // bearer; anything else is refused. With none configured, as before (#5439). Seats never hold the bearer: an agent's own repair is
  // taken as that seat, and recorded as it.
  // How the caller's name came, for the record's attribution (A1): the same tests the gate runs, never a new refusal.
  const viaOf = (c: Context): RepairVia => {
    const token = opts.operatorToken ?? null;
    if (!token) return "unverified";
    const presented = /^Bearer\s+(\S+)\s*$/i.exec(c.req.header("Authorization") ?? "")?.[1];
    return presented && constantTimeEqual(presented, token) ? "operator-token" : "local-client";
  };
  const seatOrOperator: MiddlewareHandler = async (c, next) => {
    const token = opts.operatorToken ?? null;
    if (!token) return next();
    const presented = /^Bearer\s+(\S+)\s*$/i.exec(c.req.header("Authorization") ?? "")?.[1];
    if (presented && constantTimeEqual(presented, token)) return next();
    const seat = transportSenderSession(c);
    const namedHost = seat?.split("@")[2];
    // A request its own client marked origin-unknown couldn't show it's on this machine, so it isn't a seat here (as for the queue).
    const originUnknown = c.req.header(ORIGIN_UNKNOWN_HEADER) === "true";
    if (seat && !originUnknown && fromLocalClient(c) && !(namedHost && namedHost !== getSelfHostId())) return next();
    return c.json({ error: "unauthorized", message: "Proposing, applying or undoing a repair takes a seat on this machine or the operator's token: run it from a seat here (rig context repair ...), or with OPENRIG_AUTH_BEARER_TOKEN set." }, 401);
  };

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

  router.post("/repairs/:id/propose", seatOrOperator, async (c) => {
    const body = await c.req.json().catch(() => ({})) as { person?: unknown };
    const person = typeof body.person === "string" ? body.person.trim() : "";
    if (!/^[^\s,]{1,200}$/.test(person)) return c.json({ error: "person_required", message: "Say who decides: { \"person\": \"<their id>\" }." }, 400);
    const queue = c.get("queueRepo" as never) as QueueRepository | undefined;
    if (!queue) return c.json({ error: "queue_unavailable", message: "The queue isn't available on this daemon." }, 503);
    try {
      const db = (c.get("rigRepo" as never) as RigRepository).db as Database.Database;
      // One open card per repair: asking again returns it.
      const findOpenByTag = (tag: string) => (db.prepare(`SELECT qitem_id AS qitemId, destination_session AS destinationSession FROM queue_items WHERE state IN ('pending', 'in-progress', 'blocked')
        AND tags IS NOT NULL AND json_valid(tags) AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?) ORDER BY ts_created DESC LIMIT 1`).get(tag) as { qitemId: string; destinationSession: string } | undefined) ?? null;
      const result = await proposeRepair({}, { create: (input: never) => queue.create(input), findOpenByTag }, c.req.param("id"), person, transportSenderSession(c) ?? null);
      return result.ok ? c.json(result, result.existing ? 200 : 201) : c.json({ error: "repair_not_proposable", message: result.message }, 404);
    } catch (e) {
      // The queue couldn't take the card: the daemon's failure, not the request's.
      return c.json({ error: "card_not_filed", message: (e as Error).message }, 500);
    }
  });

  // Apply and undo are recorded with whoever asked (`by`: the calling seat, or none for a person's own terminal); neither is refused
  // for being an agent's call. The session header names a caller; it isn't authentication (Build's read of #5439, C3).
  router.post("/repairs/:id/undo", seatOrOperator, (c) => {
    const result = undoRepair(depsOf(c), c.req.param("id"), transportSenderSession(c) ?? null, viaOf(c));
    if (result.ok) return c.json(result);
    const status = result.code === "not_found" ? 404 : result.code === "write_failed" ? 500 : 409;
    return c.json({ error: result.code, message: result.message, ...(result.repair ? { repair: result.repair } : {}) }, status);
  });

  router.post("/repairs/:id/apply", seatOrOperator, (c) => {
    // A person applies a repair from their own terminal or by accepting its card (the daemon applies that itself); the usual way for an
    // agent is to propose it to a person (rig context repair propose).
    const result = applyRepair(depsOf(c), c.req.param("id"), transportSenderSession(c) ?? null, viaOf(c));
    if (result.ok) return c.json(result);
    const status = result.code === "not_found" ? 404 : result.code === "write_failed" || result.code === "not_recorded" ? 500 : 409;
    return c.json({ error: result.code, message: result.message, ...(result.repair ? { repair: result.repair } : {}) }, status);
  });

  return router;
}
