import type { Context } from "hono";
import type Database from "better-sqlite3";
import { RigRepository } from "../domain/rig-repository.js";
import { SeatStatusService } from "../domain/seat-status-service.js";
import { localSeatAddress } from "./require-sender-identity.js";

/**
 * The seat a request names, for the routes that take a seat from a person or another machine: seat status, the native command,
 * the runtime switch and the other seat verbs, a move of a seat's work, the provider switch and precheck, the hook bridge, and a
 * broadcast's named seats. It's read as send and capture read it (localSeatAddress), so a status read and the operation after it
 * reach the same seat. When a seat's attached tmux session keeps a name that is another seat's address at this machine's
 * location, that name is the other seat's.
 *
 * When the shorter name names no seat here, by seat status's own match, the name is kept as given, and each route reads it as it
 * did before: a name that reached a seat still reaches it (a seat whose own tmux name ends in this machine's id, running or with
 * its binding kept after its session detached). Only a name localSeatAddress changed is looked up. Only the edge reads names
 * this way: an internal caller that hands a resolver a seat's physical session name keeps that seat.
 */
export function requestedSeat(c: Context, seat: string): string {
  const rigRepo = c.get("rigRepo" as never) as RigRepository | undefined;
  const db = rigRepo?.db ?? (c.get("db" as never) as Database.Database | undefined);
  const local = localSeatAddress(seat, db);
  if (local === seat) return seat;
  const repo = rigRepo ?? (db ? new RigRepository(db) : undefined);
  if (!repo) return local;
  try {
    return new SeatStatusService({ rigRepo: repo }).namesSeat(local) ? local : seat;
  } catch {
    return local; // a read model the match can't read keeps the shorter name, as send reads it
  }
}
