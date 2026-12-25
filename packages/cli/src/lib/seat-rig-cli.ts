/** A running seat's `rig` command against the daemon's own, as the daemon serves it: `seatRig` on `rig ps --nodes` entries
 *  (from the seat's launch record) and each seat in `rig doctor`'s seat_rig_cli check (read live when there's no record).
 *  A seat launched before OpenRig was upgraded to an install in another folder keeps its old rig link: `stale` when that
 *  link points to another CLI than the daemon's, `broken` when the link or its CLI is gone. `unknown` is never a pass. */
export type SeatRigState =
  | { state: "current"; cli: string; version: string | null }
  | { state: "stale"; seatCli: string; seatVersion: string | null; daemonCli: string; daemonVersion: string | null; nextStep: string }
  | { state: "broken"; seatCli: string; why: string; daemonCli: string; daemonVersion: string | null; nextStep: string }
  | { state: "unknown"; why: string };

const SEAT_RIG_STATES = new Set(["current", "stale", "broken", "unknown"]);

/** Whether a served value is a seat rig state this CLI can render; anything else is left unrendered. */
export function isSeatRigState(value: unknown): value is SeatRigState {
  return !!value && typeof value === "object" && SEAT_RIG_STATES.has((value as { state?: unknown }).state as string);
}

function rigVersion(version: string | null | undefined): string {
  return version ? `rig ${version}` : "rig (version unknown)";
}

/** One line for a seat whose rig command isn't the daemon's or couldn't be read, with the versions, paths and next step;
 *  null for a seat whose rig command is the daemon's. */
export function seatRigLine(seat: string, rig: SeatRigState): string | null {
  if (rig.state === "stale") {
    return `Rig command (${seat}): stale: it runs ${rigVersion(rig.seatVersion)} at ${rig.seatCli}, not the daemon's ${rigVersion(rig.daemonVersion)} at ${rig.daemonCli}. Next step: ${rig.nextStep}`;
  }
  if (rig.state === "broken") {
    return `Rig command (${seat}): broken: ${rig.why}; the daemon's is ${rigVersion(rig.daemonVersion)} at ${rig.daemonCli}. Next step: ${rig.nextStep}`;
  }
  if (rig.state === "unknown") return `Rig command (${seat}): unknown: ${rig.why}.`;
  return null;
}
