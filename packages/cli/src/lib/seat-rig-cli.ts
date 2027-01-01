/** A running seat's `rig` command against the daemon's own, as the daemon serves it: `seatRig` on `rig ps --nodes` entries
 *  (from the seat's launch record) and each seat in `rig doctor`'s seat_rig_cli check (read live when there's no record).
 *  A seat's agent runs the first `rig` on its own PATH: a seat link its launch put there, or for a managed launch without
 *  one whatever the daemon's PATH found. A seat started before OpenRig was upgraded to an install in another folder keeps
 *  that `rig`: `stale` when it is another OpenRig CLI than the daemon's, `broken` when its seat link or the CLI behind it
 *  is gone.
 *  `unknown` is never a pass; `cause` says why (missing on an older daemon). */
export type SeatRigState =
  | { state: "current"; cli: string; version: string | null }
  | { state: "stale"; seatCli: string; seatVersion: string | null; daemonCli: string; daemonVersion: string | null; nextStep: string }
  | { state: "broken"; seatCli: string; why: string; daemonCli: string; daemonVersion: string | null; nextStep: string }
  | { state: "unknown"; why: string; cause?: SeatRigUnknownCause };

/** Why the daemon couldn't tell a seat's rig command. */
export type SeatRigUnknownCause = "not_recorded" | "no_rig_on_path" | "launcher" | "rig_gone" | "unreadable" | "no_daemon_cli";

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

/** How many seats read unknown for each cause, in plain words, for a summary line: "2 have no rig on their PATH". */
export function seatRigUnknownSummary(rigs: readonly SeatRigState[]): string[] {
  const counts = new Map<string, number>();
  for (const rig of rigs) {
    if (rig.state !== "unknown") continue;
    const cause = rig.cause === "no_rig_on_path" || rig.cause === "launcher" || rig.cause === "rig_gone" ? rig.cause : "other";
    counts.set(cause, (counts.get(cause) ?? 0) + 1);
  }
  const phrases: Array<[string, (n: number) => string]> = [
    ["no_rig_on_path", (n) => `${n} ${n === 1 ? "has" : "have"} no rig on ${n === 1 ? "its" : "their"} PATH`],
    ["launcher", (n) => `${n} ${n === 1 ? "runs" : "run"} rig through a launcher OpenRig can't follow (a wrapper script, for example), so its version can't be read`],
    ["rig_gone", (n) => `${n} ${n === 1 ? "has" : "have"} a rig on ${n === 1 ? "its" : "their"} PATH that no longer leads to a file it can run`],
    ["other", (n) => `${n} couldn't be read (each line below says why)`],
  ];
  return phrases.flatMap(([cause, phrase]) => counts.has(cause) ? [phrase(counts.get(cause)!)] : []);
}
