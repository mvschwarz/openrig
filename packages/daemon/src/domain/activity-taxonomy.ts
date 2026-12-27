// OPR.0.5.5.19 — THE FORMAL ACTIVITY TAXONOMY: the declared state language every surface
// renders from (TUI, `rig ps`, node-inventory). Three orthogonal axes plus derived
// diagnoses, ratified at product/from-openrig.dev/taxonomy-agent-state-ADDENDUM-2026-08-26.md
// (founder ruling 22:00Z); reconciliation vs herdr/omnigent lives in
// docs/reference/agent-state-taxonomy.md — the doc CITES the addendum, never forks it.
//
// BINDING EXCLUSIONS (SPEC mini-req 1, adversarially held — verdict 1229a4b7):
//  - attention and needs-input are NEVER values of the activity enum. needs-input rides
//    as a count + short reason phrase (the omnigent pending_elicitations_count +
//    blocked_on shape); attention stays in its own machinery (attentionCount).
//  - UNKNOWN is a first-class honest value — the oracle saying "cannot tell", never an
//    error and never a guess. Unknown beats a confident wrong answer.
//  - Derived diagnoses (PARKED, HELD-is-not-parked, DONE-UNSEEN) are computed at read
//    time from the axes + the queue's obligation face; they are never stored as states.
//
// The addendum's human-facing activity list shows four values (working / idle /
// needs-input / unknown). The typed enum carries THREE: needs-input is derived for
// display from the count+reason fields via `deriveDisplayActivity` — the one bridge —
// so no store or transition ever holds "needs-input" as a state. That reconciliation
// is documented in the reference doc's addendum-mapping section.
import { communityHarnessOf } from "./built-in-runtimes.js";

/** Activity axis — what a present agent is doing. */
export type ActivityValue = "working" | "idle-at-prompt" | "unknown";
export const ACTIVITY_VALUES: ReadonlySet<string> = new Set<ActivityValue>([
  "working",
  "idle-at-prompt",
  "unknown",
]);

/** Session axis — does a process exist. */
export type SessionPresenceValue = "present" | "detached" | "exited" | "absent";
export const SESSION_PRESENCE_VALUES: ReadonlySet<string> = new Set<SessionPresenceValue>([
  "present",
  "detached",
  "exited",
  "absent",
]);

/** Resumability axis — orthogonal to both: revival optimism is never blended into
 *  reachability (the omnigent strict-liveness split). */
export type ResumabilityValue = "live" | "resumable" | "context-walled";
export const RESUMABILITY_VALUES: ReadonlySet<string> = new Set<ResumabilityValue>([
  "live",
  "resumable",
  "context-walled",
]);

/** needs-input as COUNT + short reason phrase — never a status value. count=0 means
 *  none; reason is the short human phrase ("permission prompt", "usage limit",
 *  "classifier hold") naming WHY nothing is moving. */
export interface NeedsInput {
  count: number;
  reason: string | null;
}

/** The addendum's human-facing display value: the four-value list human surfaces show. */
export type DisplayActivityValue = "working" | "idle" | "needs-input" | "unknown";

/** THE one bridge from the typed axes to the addendum's human-facing value. needs-input
 *  renders whenever the count is positive — visible needs-input evidence outranks a
 *  working self-report for THIS signal (herdr's arbitration cut) — without "needs-input"
 *  ever existing as a stored state. A non-taxonomy activity value refuses loudly: the
 *  surface-local vocabularies this slice retires must not leak back in through display. */
export function deriveDisplayActivity(activity: string, needsInput: NeedsInput): DisplayActivityValue {
  if (!ACTIVITY_VALUES.has(activity)) {
    throw new Error(
      `"${activity}" is not a taxonomy activity value (working | idle-at-prompt | unknown) — ` +
      `surface-local vocabulary must be mapped at its adapter, never rendered`,
    );
  }
  if (needsInput.count > 0) return "needs-input";
  if (activity === "idle-at-prompt") return "idle";
  return activity as "working" | "unknown";
}

// ── The evidence ladder + adapter contract (SPEC mini-reqs 2, 5, 7; AM-1/AM-2) ──

/** The named rungs, in ARBITRATION RANK order for the working/idle decision (top first).
 *  needs-input-chrome is special-cased: it outranks self-report for the needs-input
 *  signal ONLY, never for working/idle. window-sampling is the fallback floor. */
export type EvidenceRungId = "self-report" | "lifecycle-hooks" | "needs-input-chrome" | "window-sampling";
export const EVIDENCE_RUNG_RANK: readonly EvidenceRungId[] = [
  "self-report",
  "lifecycle-hooks",
  "window-sampling",
];

/** AM-2 symmetric admission: a rung EARNS authority the way lower rungs retire.
 *  authoritative — consulted for state; trial — admitted by fixture pass, measured for
 *  agreement, NOT consulted; identity-only — usable for identity/resume refs only
 *  (partial-coverage honesty, and the AM-1 degradation target); positive-only — consulted
 *  only when it reports working, so its silence is unknown, never idle; absent — not staffed. */
export type RungTrust = "authoritative" | "trial" | "identity-only" | "positive-only" | "absent";

export interface RungDeclaration {
  rung: EvidenceRungId;
  /** herdr's cut: only full lifecycle coverage can ever be authoritative. */
  lifecycleCoverage: "full" | "partial" | "none";
  /** The trust the rung STARTS with on this adapter (promotion may raise trial). */
  initialTrust: RungTrust;
  /** Hooks only: the source sees every turn boundary in order, so its last idle or attention boundary holds until the
   *  next instead of expiring with the hook window. A working boundary still expires: a turn whose end was lost must not
   *  read working forever. Its posts are taken in the source's own order. A runner that reads its child's whole event
   *  stream declares it, as do OMP's in-process seat extension and a community preset whose declared hooks include a
   *  turn start. */
  durableBoundaries?: true;
}

/** What an adapter declares about itself — arbitration ranks what each source can
 *  actually observe. Re-declared at every occupant swap (AM-1 corollary): a successor
 *  never inherits its predecessor's rung authority. */
export interface AdapterRungInventory {
  adapterId: string;
  runtime: "claude-code" | "codex" | "pi" | "omp" | "omp-tui" | "tmux-generic" | "community-harness" | "community-runner";
  rungs: RungDeclaration[];
  /** A plain community preset's recorded `activity_hooks`, sorted: the hook events its own script posts. Part of the
   *  inventory's identity, so a seat re-declares when its recorded declaration changes. */
  activityHooks?: readonly string[];
}

/** One piece of evidence an adapter reports into the oracle. Every rung's evidence is
 *  SELF-DATED except historically the hook rung — which is exactly why hook authority is
 *  time-bounded (AM-1): observedAt here is the ingest clock for hooks. */
export interface ActivityEvidence {
  seatNodeId: string;
  sessionName: string;
  rung: EvidenceRungId;
  /** Stable source id, e.g. "claude:pid-json", "codex:hooks", "tmux:window-activity". */
  sourceId: string;
  /** Monotonic per source — stale or reordered reports are dropped. */
  seq: number;
  observedAt: string;
  /** The emitter's own order (a runner's per-post sequence), which orders posts that share an observedAt. */
  sourceSequence?: number;
  /** How often the source promises to report while idle. A durable idle boundary holds for two of these, then lapses to
   *  unknown: a runner that died without saying so stops reading idle. Absent: the boundary holds until the next. */
  livenessSeconds?: number;
  /** A counted working beat from a runner (the runner contract §4): how long it counts as working, 5-60 s, in place of
   *  the hook window a bare working post has. */
  workingLivenessSeconds?: number;
  activity?: ActivityValue;
  /** The turn is over but a background shell lives (Claude Code's self-report status `shell`). Orthogonal to
   *  `activity`, never an ActivityValue: the seat still reads idle-at-prompt. */
  backgroundWork?: boolean;
  /** A typed provider usage limit ended the turn (Claude's StopFailure/rate_limit), with the reset it stated, or null. */
  usageLimit?: { resetsAt: string | null };
  needsInput?: NeedsInput;
  permissionRequest?: { id: string; hookAgentId?: string | null };
  permissionResolved?: boolean;
  /** The file a self-report was read from. A report from another file starts the source again: its timestamps don't
   *  continue the earlier file's, so that file's reports stop deciding the seat. */
  sourceFile?: string;
  /** Which relay route posted hook evidence, when it said. One event can arrive by more than one route (a Codex seat's
   *  plugin hook and its managed hook), so promotion counts agreements per route. Absent for an untagged post. */
  route?: EvidenceRoute;
}

/** The bounded set of relay routes. "unrecognised" stands for any other label, so a post can never add a new key. */
export type EvidenceRoute = "plugin" | "managed" | "unrecognised";

/** A visible rung-health transition (AM-1): arbitration can never make a silently-dead
 *  source authoritative, and the degradation itself must be observable. */
export interface RungHealthEvent {
  seatNodeId: string;
  rung: EvidenceRungId;
  sourceId: string;
  from: RungTrust;
  to: RungTrust;
  reason: string;
  at: string;
}

/** The arbitrated, seat-keyed answer every surface renders from. */
export interface ArbitratedSeatState {
  seatNodeId: string;
  activity: ActivityValue;
  needsInput: NeedsInput;
  /** The authoritative needs-input evidence that supplied `needsInput`: its rung and when it
   *  was observed. Null when no rung answered and `needsInput` is only the default zero — a
   *  declared rung that never reported is not an observation that the seat is clear. */
  needsInputEvidence: { rung: EvidenceRungId; observedAt: string } | null;
  /** A background shell outlives the turn (self-report `shell`) while `activity` is idle-at-prompt: the rung and
   *  when the shell was first seen (the anchor of any grace a consumer gives it). Null or absent otherwise. */
  backgroundWork?: { rung: EvidenceRungId; observedAt: string } | null;
  /** A typed usage limit ended the seat's last turn and no newer turn has started, so `activity` is unknown, never
   *  working or idle: the rung, when the limit was seen, and the reset it stated (null when it stated none). */
  usageLimit?: { rung: EvidenceRungId; observedAt: string; resetsAt: string | null } | null;
  /** Which rung decided `activity` — confidence made visible. */
  decidedBy: EvidenceRungId | null;
  /** When the evidence that decided `activity` was observed, in that evidence's own time (for the self-report, the time
   *  Claude Code gave its status). Null when no rung decided. A reader compares it with the rung's `lastEvidenceAt` to
   *  tell whether that rung said anything newer that `activity` doesn't carry, such as a waiting status. */
  decidedAt?: string | null;
  /** Monotonic arbitrated-state sequence (wait-after-seq consumes it). */
  seq: number;
  changedAt: string;
  rungs: Array<{ rung: EvidenceRungId; sourceId: string; trust: RungTrust; lastEvidenceAt: string | null }>;
  /** The occupant swap is its OWN visible event, never an activity transition. */
  lastSwap: { generation: string; at: string } | null;
}

// ── Per-runtime rung inventories (SPEC mini-reqs 4, 5, 7) — ONE data source; the
// adapters and the ingest auto-declaration both read these, never redefine them. ──

/** Claude Code: pid.json self-report ABOVE hooks for working/idle (r3 standing), the
 *  Stop/StopFailure hook pair (r2 standing), visible chrome (r4 standing), sampling
 *  floor (r1). All full-lifecycle → authoritative (the named CURRENT rungs). */
export const CLAUDE_ACTIVITY_RUNG_INVENTORY: AdapterRungInventory = {
  adapterId: "claude-code-adapter",
  runtime: "claude-code",
  rungs: [
    { rung: "self-report", lifecycleCoverage: "full", initialTrust: "authoritative" },
    { rung: "lifecycle-hooks", lifecycleCoverage: "full", initialTrust: "authoritative" },
    { rung: "needs-input-chrome", lifecycleCoverage: "full", initialTrust: "authoritative" },
    { rung: "window-sampling", lifecycleCoverage: "full", initialTrust: "authoritative" },
  ],
};

/** Codex 0.147: the four-event hook rung covers the turn lifecycle — a REAL authority
 *  CANDIDATE (AM-2: enters at TRIAL; production agreement promotes). NO pid.json analog
 *  (verified on-box) — its ladder tops out at hooks; sampling stays the floor. */
export const CODEX_ACTIVITY_RUNG_INVENTORY: AdapterRungInventory = {
  adapterId: "codex-runtime-adapter",
  runtime: "codex",
  rungs: [
    { rung: "lifecycle-hooks", lifecycleCoverage: "full", initialTrust: "trial" },
    { rung: "needs-input-chrome", lifecycleCoverage: "full", initialTrust: "authoritative" },
    { rung: "window-sampling", lifecycleCoverage: "full", initialTrust: "authoritative" },
  ],
};

/** The generic tmux floor: sampling only — exactly what an undeclared seat gets. */
export const TMUX_GENERIC_RUNG_INVENTORY: AdapterRungInventory = {
  adapterId: "tmux-generic",
  runtime: "tmux-generic",
  rungs: [{ rung: "window-sampling", lifecycleCoverage: "full", initialTrust: "authoritative" }],
};

/** A community harness that declares no activity signal. A changing screen reads working, decided by window
 *  sampling; a quiet screen reads unknown, never idle, since an app can sit quietly at a prompt or an approval. */
export const COMMUNITY_HARNESS_RUNG_INVENTORY: AdapterRungInventory = {
  adapterId: "community-harness",
  runtime: "community-harness",
  rungs: [{ rung: "window-sampling", lifecycleCoverage: "partial", initialTrust: "positive-only" }],
};

/** Pi and RPC OMP run under OpenRig's runner, which reads the child's RPC event stream; omp-tui runs natively with OpenRig's seat
 *  extension loaded into it, which reads the same lifecycle events in process. Either way every turn boundary is seen
 *  in order and posted as a hook (agent_start, turn_start, tool calls, agent_end; attention; process exit). Those hooks
 *  decide, and a boundary holds until the next one. A quiet pane can be mid-turn, so window sampling stays
 *  positive-only. */
const RUNNER_ACTIVITY_RUNGS: RungDeclaration[] = [
  { rung: "lifecycle-hooks", lifecycleCoverage: "full", initialTrust: "authoritative", durableBoundaries: true },
  { rung: "window-sampling", lifecycleCoverage: "partial", initialTrust: "positive-only" },
];

export const PI_ACTIVITY_RUNG_INVENTORY: AdapterRungInventory = {
  adapterId: "pi-runtime-adapter",
  runtime: "pi",
  rungs: RUNNER_ACTIVITY_RUNGS,
};

export const OMP_ACTIVITY_RUNG_INVENTORY: AdapterRungInventory = {
  adapterId: "omp-runtime-adapter",
  runtime: "omp",
  rungs: RUNNER_ACTIVITY_RUNGS,
};

/** A community app whose preset declared `runner: true` at its launch: its runner posts turn boundaries as Pi's does,
 *  so those hooks decide. Only a session recorded as launched for a runner gets it; any other community seat keeps
 *  the sampling-only inventory above. */
export const COMMUNITY_RUNNER_RUNG_INVENTORY: AdapterRungInventory = {
  adapterId: "community-runner",
  runtime: "community-runner",
  rungs: RUNNER_ACTIVITY_RUNGS,
};

/** A plain community preset whose own hook script posts the events its launch recorded (`activity_hooks`): those hooks
 *  decide, and its posts are taken in their own order (time, then sequence) as a runner's are. Only a declared turn start
 *  (`UserPromptSubmit` or `active`) makes its boundaries durable: without one, an idle `Stop` lasts the hook window, since
 *  nothing would report the next turn starting. A dialog the screen shows raises needs-input while that frame is fresh
 *  and newer than the latest hook. A quiet pane reads unknown, never idle. The trust rests on the installed preset's own
 *  declaration, and nothing demotes it automatically. */
export function communityHooksRungInventory(activityHooks: readonly string[]): AdapterRungInventory {
  const turnStart = activityHooks.includes("UserPromptSubmit") || activityHooks.includes("active");
  return {
    adapterId: "community-hooks",
    runtime: "community-harness",
    activityHooks: [...new Set(activityHooks)].sort(),
    rungs: [
      { rung: "lifecycle-hooks", lifecycleCoverage: turnStart ? "full" : "partial", initialTrust: "authoritative",
        ...(turnStart ? { durableBoundaries: true as const } : {}) },
      { rung: "needs-input-chrome", lifecycleCoverage: "partial", initialTrust: "authoritative" },
      { rung: "window-sampling", lifecycleCoverage: "partial", initialTrust: "positive-only" },
    ],
  };
}

/** Resolve a runtime string to its rung inventory (the ingest auto-declaration path).
 *  Unknown runtimes get the generic floor — partial-coverage honesty by default. A seat launched for a community
 *  community harness (its session's recorded selection, still the node's runtime) gets that app's inventory: a runner's,
 *  the declared-hooks one when its launch recorded `activity_hooks`, else the screen-only one. */
export function runtimeRungInventory(runtime: string | null, communityHarness?: string | null, communityRunner?: boolean,
  activityHooks?: readonly string[] | null): AdapterRungInventory {
  if (runtime === "claude-code") return CLAUDE_ACTIVITY_RUNG_INVENTORY;
  if (runtime === "codex") return CODEX_ACTIVITY_RUNG_INVENTORY;
  if (runtime === "pi") return PI_ACTIVITY_RUNG_INVENTORY;
  if (runtime === "omp") return OMP_ACTIVITY_RUNG_INVENTORY;
  if (runtime === "omp-tui") return { ...OMP_ACTIVITY_RUNG_INVENTORY, runtime, adapterId: "omp-tui-runtime-adapter" };
  // A runner reports for itself, so its recorded hook declaration is ignored.
  if (communityHarnessOf(communityHarness, runtime)) {
    if (communityRunner === true) return COMMUNITY_RUNNER_RUNG_INVENTORY;
    return activityHooks?.length ? communityHooksRungInventory(activityHooks) : COMMUNITY_HARNESS_RUNG_INVENTORY;
  }
  return TMUX_GENERIC_RUNG_INVENTORY;
}
