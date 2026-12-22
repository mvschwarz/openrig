import type { Context } from "hono";
import type Database from "better-sqlite3";
import { RigRepository } from "../domain/rig-repository.js";
import { SeatStatusService } from "../domain/seat-status-service.js";
import { localSeatAddress } from "./require-sender-identity.js";

/**
 * The seat a request names, for every route that takes a seat from a person or another machine: seat status, the native command,
 * the runtime switch and the other seat verbs, and a broadcast's named seats. It's read as send and capture read it
 * (localSeatAddress), so a status read and the operation after it reach the same seat. When a seat's attached tmux session keeps a
 * name that is another seat's address at this machine's location, that name is the other seat's.
 *
 * One exception keeps a name that worked: when the shorter name names no seat here and the name as given does (a seat whose own tmux
 * name ends in this machine's id), it's that seat. Both are judged by seat status's own match, so status and the verbs still agree.
 * Only a name localSeatAddress changed is looked up. Only the edge reads names this way: an internal caller that hands a resolver
 * a seat's physical session name keeps that seat.
 */
export function requestedSeat(c: Context, seat: string): string {
  const rigRepo = c.get("rigRepo" as never) as RigRepository | undefined;
  const db = rigRepo?.db ?? (c.get("db" as never) as Database.Database | undefined);
  const local = localSeatAddress(seat, db);
  if (local === seat) return seat;
  const repo = rigRepo ?? (db ? new RigRepository(db) : undefined);
  if (!repo) return local;
  try {
    const status = new SeatStatusService({ rigRepo: repo });
    return !status.namesSeat(local) && status.namesSeat(seat) ? seat : local;
  } catch {
    return local; // a read model the match can't read keeps the shorter name, as send reads it
  }
}
