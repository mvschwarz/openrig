import { freshSeatLaunchCommand } from "./active-occupant.js";
import { communityHarnessResumes } from "./community-harness-presets.js";
/** What restore knows about one saved seat when it reads the seat's restore policy. */
export interface RestoreSeatFacts {
  /** The seat declaration takes precedence over old session rows; absent in older snapshots. */
  declaredRestorePolicy?: string | null;
  /** The runtime the snapshot saved the seat with. */
  savedRuntime: string | null | undefined;
  /** The runtime the seat has now (the live node's, else the saved one). */
  currentRuntime: string | null | undefined;
  /** Every session the snapshot recorded for the seat, whatever its status. */
  recordedSessions: ReadonlyArray<{ resumeToken?: string | null }>;
}

/** A terminal seat restore may relaunch without asking: the saved and the current runtime are both terminal and none
 *  of the seat's recorded sessions carries a resume token, by whichever route it was written. A seat with a
 *  recorded token has history, and a seat whose runtime changed has a saved identity that no longer matches its
 *  label: neither is ordinary, and both keep the stop-and-ask result. */
export function isOrdinaryTerminalSeat(seat: RestoreSeatFacts): boolean {
  return seat.savedRuntime === "terminal"
    && seat.currentRuntime === "terminal"
    && !seat.recordedSessions.some((session) => !!session.resumeToken?.trim());
}

/** Why a community harness's seat waits for a decision at restore: its preset is launch-only, so nothing resumes it (a
 *  conversation its launcher reported included), or the seat's token is a former runtime's. Apply returns this; the
 *  preview forecasts it. */
export function communityLaunchOnlyRestoreReason(runtime: string | null | undefined, logicalId: string, rigName: string): string {
  const why = communityHarnessResumes(runtime)
    ? "its saved conversation isn't one this harness's launcher reported (a former runtime's id), so it isn't passed to the launcher"
    : "its preset is launch-only";
  return `Resume is unsupported for community harness "${runtime}": ${why}. No session was started, and the earlier conversation is left as it is. Only if you want a new conversation, run: ${freshSeatLaunchCommand(logicalId, rigName)}.`;
}

/** The seat declaration governs restore. Legacy snapshots without one retain their session policy.
 *  An ordinary terminal has no conversation to resume, so its default resume policy means relaunch. */
export function effectiveRestorePolicy(seat: RestoreSeatFacts, policy: string | null | undefined): string {
  const saved = seat.declaredRestorePolicy ?? policy ?? "resume_if_possible";
  return saved === "resume_if_possible" && isOrdinaryTerminalSeat(seat) ? "relaunch_fresh" : saved;
}
