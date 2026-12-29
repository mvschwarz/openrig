// Slice-04 (OPR.0.5.0.4) — the ProviderService seam. The routes (seam B) are thin over this
// interface; the real implementation (collection from rig auth + seat registry + the three lanes,
// switch composition + action recording) is seams C/D. Keeping this an interface lets the routes
// register and honestly 503 until the production service is wired.

import type { FourBlockReadModel, PrecheckResult } from "./provider-types.js";
import type { UsageRefreshResult } from "./usage-windows.js";
import type { CodexRestartInPlaceResult } from "../seat-lifecycle-service.js";
import type { PeerReport } from "../seat-restart-in-place.js";
import type { ClaudeSeatTokenRef } from "../claude-seat-token.js";
import type { ClaudeTokenStepSessionRead } from "../seat-launch-environment.js";
import type { CredentialPrecedence } from "../claude-credential-precedence.js";
import type { LaunchEffortSelection } from "../seat-effort.js";
import type { AssignmentPlan } from "./assignment-plan.js";
import type { AccountRefProvider } from "./provider-account-refs.js";

/** #3625: a plan for moving one rig's seats of one provider to an account this daemon knows by label. */
export interface AssignmentPlanRequest {
  /** The rig's id, or a name only one active rig has. */
  rig: string;
  provider: AccountRefProvider;
  label: string;
  includeOverrides: boolean;
  accountHome?: string;
  /** Where it applies: this daemon's host id. */
  daemon: string;
}

export type AssignmentPlanResult =
  | { ok: true; plan: AssignmentPlan }
  | { ok: false; code: "unknown_account" | "unknown_rig" | "reference_unusable"; message: string }
  /** A name two active rigs share: nothing was done; `candidates` are their ids, one of which names the rig. */
  | { ok: false; code: "rig_ambiguous"; message: string; candidates: string[] };

/** #3625 slice 3: apply the plan whose digest the person saw. */
export interface AssignmentApplyRequest extends AssignmentPlanRequest {
  digest: string;
  requestedBy: string | null;
}

export type AssignmentApplyResult =
  | { ok: true; report: import("./assignment-apply.js").AssignmentApplyReport }
  | { ok: false; code: "unknown_account" | "unknown_rig" | "reference_unusable" | "plan_changed" | "apply_in_progress"; message: string; digest?: string }
  | { ok: false; code: "rig_ambiguous"; message: string; candidates: string[] };

/** What an apply borrows from the route for one call: the seat's restart, Claude's relaunch, and the account-home switch. */
export interface AssignmentApplyTools {
  seatRestart?: SeatRestart;
  claudeSeat?: ClaudeSeatRelaunch;
  successorCheck?: (seat: string, accountHome: string) => Promise<import("./assignment-plan.js").PlanCheck>;
  successor?: (seat: string, accountHome: string) => Promise<import("./assignment-apply.js").SuccessorResult>;
}

export interface ProviderPrecheckInput {
  seat: string;
  toAccount: string;
  /** A Claude seat's own subscription token file (absolute); null moves it back to its config dir's stored login. */
  tokenFile?: string | null;
  /** Claude API key read from this file at launch; never credential bytes. */
  apiKeyFile?: string;
}

export interface ProviderSwitchInput {
  seat: string;
  toAccount: string;
  forceUnsafe: boolean;
  /** As on the precheck. */
  tokenFile?: string | null;
  /** Claude API key read from this file at launch; never credential bytes. */
  apiKeyFile?: string;
  /** Who asked (the calling seat's session, when the request names one), for the record a saved reference leaves. */
  requestedBy?: string | null;
}

/**
 * A discriminated union that TYPE-ENFORCES BR-1 fail-visibility: `succeeded`/`rebind_in_progress`
 * carry NO reasons; `failed_safely` REQUIRES a non-empty reason tuple — a failed switch with no
 * explanation cannot compile. Reasons are string[] so seam D can surface OPERATIONAL failures
 * (auth-switch failure, action-record failure), not only PrecheckReason refusals.
 */
export type ProviderSwitchResult =
  | { outcome: "succeeded"; message?: string; seat?: SeatSwitchReport }
  | { outcome: "rebind_in_progress"; message?: string; seat?: SeatSwitchReport }
  | { outcome: "failed_safely"; reasons: [string, ...string[]]; message?: string; seat?: SeatSwitchReport }
  // The restart ran but its result wasn't confirmed: reported with its recovery command, never retried.
  | { outcome: "unknown"; reasons: [string, ...string[]]; message: string; seat: SeatSwitchReport };

/** The seat's in-place restart (`rig seat restart --keep-conversation`), lent by the route for one call. */
export interface SeatRestart {
  /** Every gate, read-only: nothing is stopped. */
  /** `nodeId`: the seat this was selected as; a name that resolves to another seat then restarts nothing. */
  plan(seat: string, nodeId?: string): Promise<CodexRestartInPlaceResult>;
  run(seat: string, reason: string, nodeId?: string): Promise<CodexRestartInPlaceResult>;
}

/** A Claude seat's relaunch on the same conversation, in its own pane, by restore's own resume path, lent by the route for
 *  one call. */
export interface ClaudeSeatRelaunch {
  /** The seat, when it's a managed Claude seat; null for any other runtime. `pane` is its bound tmux pane. `pristine`: a
   *  materialized seat that has never launched (no session yet), so its first launch starts its first conversation. */
  seat(seat: string): { nodeId: string; rigId: string; rigName: string; logicalId: string; running: boolean; pane: string | null; pristine?: true } | null;
  tokenRef(nodeId: string): ClaudeSeatTokenRef | null;
  setTokenRef(nodeId: string, ref: ClaudeSeatTokenRef | null): void;
  /** A never-launched seat's reference for its first launch, saved with an attributed record in the same write that checks
   *  it's still that Claude seat and still has no session, so a first launch that began meanwhile is never switched. */
  saveFirstLaunchTokenRef?(nodeId: string, ref: ClaudeSeatTokenRef | null, audit: { requestedBy: string | null }):
    { ok: true } | { ok: false; code: "seat_launched" | "seat_changed"; message: string };
  /** A snapshot taken now, and whether restoring this seat from it resumes its conversation. */
  snapshot(rigId: string, nodeId: string): { snapshotId: string; resumes: true; conversation: string | null } | { snapshotId: string; resumes: false; why: string };
  /** For a stopped seat: the snapshot a plain `rig launch <rig> <seat>` selects, read without taking a new one, and whether
   *  that launch resumes its conversation, as restore decides it. `via` says how it resumes:
   *  - `snapshot`: the snapshot's own conversation, so naming it (`--snapshot-id`) resumes the same one;
   *  - `periodic-carry`: restore's automatic periodic carry, which naming the snapshot turns off;
   *  - `current-conversation`: the seat's current conversation, which the snapshot predates. The plain launch follows it,
   *    and naming the snapshot would resume the snapshot's older one instead.
   *  A seat that belongs to no pod is restored only by `--snapshot-id` (its plain launch is a node launch, with no restore),
   *  so its forecast is always what naming the selected snapshot resumes: `snapshot`, or not resumable. `saveOnly`: such a
   *  seat whose conversation only the periodic carry would resume, which no launch of it uses; the reference is still saved
   *  for its next Claude start, as before, and no launch is promised. */
  nextLaunch(rigId: string, nodeId: string): { snapshotId: string; resumes: true; via: "snapshot" | "periodic-carry" | "current-conversation"; conversation: string | null } | { snapshotId: string | null; resumes: false; why: string; saveOnly?: true };
  /** Runs `fn` holding the seat's lifecycle lease (the one its stop, launch and restore take), so no other one runs on the
   *  seat in between. A wait for it ends with the seat as it is then. */
  exclusive<T>(nodeId: string, fn: () => Promise<T>): Promise<T>;
  /** The running Claude's `--effort` (null: launched without one) beside the effort its relaunch would launch with, and
   *  whether that one is the seat's own explicit choice (`rig seat set-effort`). null when the running process can't be read. */
  effortChange?(nodeId: string, pane: string): Promise<{ running: string | null; relaunch: string | null; relaunchIsSeatChoice: boolean } | null>;
  /** What one read of this running seat's tmux session found, before anything is touched, when it would leave a relaunch's
   *  token step out: no OpenRig identity, or another seat's. An observation at that read; the relaunch's launch checks again.
   *  Null when the session names the seat, and without a read when the relaunch takes the managed launch (its binding carries
   *  a Claude permission mode), which stages the step from the seat's binding; `unchecked` when it can't be read now. */
  tokenStepProblem?(seat: string, nodeId: string): Promise<ClaudeTokenStepSessionRead>;
  /** Relaunch only this seat from that snapshot in its own pane: its process ends in place, the pane and its scrollback stay,
   *  and restore resumes the conversation there. `effect: "none"` when it was refused before anything stopped. `effort`:
   *  launch with it in place of the seat's saved effort (the running process's own, kept by a switch), unless the seat
   *  has an explicit choice when restore's launch reads it; it isn't saved as the seat's choice. The result's `effort` is
   *  what that launch selected and why, on every relaunch that reached the selection. */
  relaunchInPane(rigId: string, logicalId: string, snapshotId: string, opts?: { effort?: string }): Promise<
    | { ok: true; status: "resumed"; warnings: string[]; effort?: LaunchEffortSelection }
    | { ok: false; effect: "none" | "unknown"; code: string; message: string; warnings?: string[]; effort?: LaunchEffortSelection }>;
}

/** What would outrank a Claude seat's own token at its next launch (`ClaudeManagedLaunch.credentialPrecedence`). */
export type ClaudeCredentialPrecedence = (nodeId: string, opts?: { storedLogin?: boolean; apiKey?: boolean }) => Promise<CredentialPrecedence>;

/** What a seat switch did: for a Codex seat, in the Codex home it runs on; for a Claude seat, to its token reference. */
export interface SeatSwitchReport {
  seat: string;
  /** Codex: the home whose active login changed. */
  home?: string;
  /** Codex: the login's saved name. Claude: the token's label, or `stored-login`. */
  account: string;
  /** Claude: the token file the launch reads (a path; never its contents). */
  tokenFile?: string;
  credentialKind?: "api-key";
  /** Claude: the conversation the relaunch resumes. */
  conversation?: string | null;
  /** Codex: whether the home's active login is now `account`. Claude: whether the seat's saved token reference is now
   *  `account`, the selection its launches use from now on. It isn't evidence the running Claude uses it: a relaunch's token
   *  step can fall back, and `tokenApplied` says what that relaunch's step did. */
  loginChanged: boolean;
  /** Codex: the outgoing login, saved in the same home first under a name of its own; null when the home had no active login
   *  of its own (none, or OpenRig's link to the person's sign-in: see keptLink). */
  savedBefore?: string | null;
  /** Codex: the home's active login was OpenRig's link to the person's own sign-in (OpenRig's own Codex home). The switch
   *  kept that link under this name, and `undo` puts it back. */
  keptLink?: string;
  /** The command that switches the home back. */
  undo: string | null;
  restart?: { outcome: string; message: string; recoveryCommand?: string; remainingStep?: string };
  /** Claude: what the relaunch reported, such as a token it couldn't apply. */
  warnings?: string[];
  /** Claude: which effort the relaunch used, and why, when that isn't simply the effort already running. */
  effort?: string;
  /** Claude: whether the relaunched seat started with its token, as its launch's token step recorded when Claude started.
   *  False when it started without it (on whatever credential it would otherwise receive); null when OpenRig couldn't tell,
   *  which never reads as applied. True says the token was given to Claude, not that it's valid or which account it is. */
  tokenApplied?: boolean | null;
  /** The other Codex seats. One on the same home shares its login: it keeps its current one only until its next token
   *  refresh, then stops until it's restarted, so `step` is that restart. */
  peers: Array<PeerReport & { step?: string }>;
  next?: string;
}

/** #2771: one rig's view of the read model, or why no single rig was picked. */
export type RigReadModelResult =
  | { ok: true; model: FourBlockReadModel }
  | { ok: false; code: "unknown_rig"; message: string }
  | { ok: false; code: "rig_ambiguous"; message: string; candidates: string[] };

export interface ProviderService {
  /** The ONE four-block read model; the filtered block routes are projections of this. */
  getReadModel(): Promise<FourBlockReadModel>;
  /** `rig` is an id or a unique active name. Optional so older or stub services answer 503. */
  getRigReadModel?(rig: string): Promise<RigReadModelResult>;
  /** Resolve the target/seat state at call time (validate-at-use) and return the safety verdict. */
  precheck(input: ProviderPrecheckInput, seatRestart?: SeatRestart, claudeSeat?: ClaudeSeatRelaunch): Promise<PrecheckResult>;
  /** Precheck-gated switch; returns an explicit business outcome (never a transport error). With the seat's restart it
   *  moves that seat to a login saved in the Codex home it runs on. */
  switchAccount(input: ProviderSwitchInput, seatRestart?: SeatRestart, claudeSeat?: ClaudeSeatRelaunch): Promise<ProviderSwitchResult>;
  /** #3625: the plan for an assignment; read only. Optional so older or stub services answer 503. */
  /** `successorCheck` is the account-home dry run for a seat moving to a prepared home as a fresh successor. */
  assignmentPlan?(input: AssignmentPlanRequest, seatRestart?: SeatRestart, claudeSeat?: ClaudeSeatRelaunch,
    successorCheck?: (seat: string, accountHome: string) => Promise<import("./assignment-plan.js").PlanCheck>): Promise<AssignmentPlanResult>;
  /** Carries out the plan if its digest still matches: one seat at a time, each result stored as it lands. */
  applyAssignment?(input: AssignmentApplyRequest, tools: AssignmentApplyTools): Promise<AssignmentApplyResult>;
  /** Slice 01: one bounded native read of the usage windows (coalesced); `disabled` while the switch is off. */
  refreshUsage?(provider: "codex" | "claude", token?: import("./claude-token-usage.js").ClaudeTokenSelection): Promise<UsageRefreshResult | { disabled: true } | { unavailable: true }>;
}
