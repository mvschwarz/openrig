/**
 * #3766 fleet form: restart this daemon's Claude Code seats in place, one at a time, from one reviewed plan.
 *
 * Built around the single-seat restart (`SeatLifecycleService.restartInPlace`): each seat's row is that seat's own plan,
 * each restart is that seat's own restart, pinned to its node and passed its plan's fingerprint, under its lifecycle
 * lease. This module adds only the parts a fleet needs: choosing seats in bulk, one digest over the plan, scheduling
 * (a queue of runs, one active per daemon), the optional idle-only wait, cancel, and the per-seat report.
 *
 * What lives where (maintainer, #3766 comment 7384015342, answer 6): a restarted seat's result is its restart journal
 * (`seat.restart_in_place_*` events, marked with the run's handle). The run itself, and the results of seats that
 * weren't restarted (plan refusals, idle-wait skips, cancellations, seats not reached), live in this daemon's memory
 * only: they don't survive a daemon restart, and no run resumes or retries by itself.
 */
import { createHash, randomBytes } from "node:crypto";
import type Database from "better-sqlite3";
import { getNodeInventory } from "./node-inventory.js";
import type { ClaudeSiblingReads, FleetIdleCheck } from "./claude-restart-in-place.js";
import type { FleetRestartOptions, RestartInPlaceResult, VerifyRestartInPlaceResult } from "./seat-lifecycle-service.js";

export const FLEET_RUNTIME = "claude-code";
/** The whole-run idle wait the plan suggests (answer 4): a choice, never imposed. */
export const SUGGESTED_WAIT_FOR_IDLE_S = 1800;
/** How long one readiness observation may take. */
const OBSERVATION_MS = 5_000;
/** Between passes over the seats still waiting for idle. */
const PASS_INTERVAL_MS = 5_000;
/** Ended runs kept for the run view. */
const ENDED_KEPT = 20;

export type FleetVerdict = "would_restart" | "nothing_to_change" | "not_running" | "refused" | "not_included";

export interface FleetPlanRow {
  rigId: string;
  rigName: string;
  nodeId: string;
  logicalId: string;
  seat: string;
  verdict: FleetVerdict;
  /** The seat's own plan's change reasons, unknowns named ("version unknown" is a reason, unknown isn't equality). */
  reasons: string[];
  unknown: string[];
  versions: { runningBefore: string | null; target: string | null } | null;
  fingerprint: string | null;
  refusal: { code: string; message: string; guidance?: string } | null;
  /** Context, never a decision (it moves on its own and isn't in the digest). */
  activity: { state: string; detail: string } | null;
  /** Idle-only mode: the send-readiness reading the wait itself uses (no draft allowed). */
  readiness: { state: string; detail: string } | null;
  childProcesses: Array<{ pid: number; name: string }>;
  /** The seat's last recorded restart; `fleetRun` names the run it was part of, when it was. */
  lastRestart: { outcome: string; finishedAt: string; fleetRun?: string } | null;
  /** This seat's own single-seat command, for a seat the run leaves out or doesn't restart. Null when no single-seat
   *  command reaches it: its name now names another seat too (`seat_name_shared`), and a seat is named only by name. */
  singleSeatCommand: string | null;
}

export interface FleetPlanRequest {
  rigs?: string[];
  allRigs?: boolean;
  /** Optional (answer 7): the fleet form supports Claude Code only. */
  runtime?: string | null;
  /** The seat running the command, by session name or node id (answer 5): left out by default. */
  caller?: string | null;
  /** Idle-only mode (answer 4): one deadline, in seconds, for the whole run. */
  waitForIdle?: number | null;
}

export interface FleetPlan {
  daemon: string;
  rigs: Array<{ id: string; name: string }>;
  runtime: typeof FLEET_RUNTIME;
  /** What the selection is, in words: says "Claude Code only" when no runtime was given. */
  selection: string;
  waitForIdle: number | null;
  caller: { ref: string; nodeId: string | null; seat: string | null; note: string } | null;
  rows: FleetPlanRow[];
  /** Seats of other runtimes in the selected rigs: not supported, not restarted or checked. */
  otherRuntimeSeats: number;
  notes: string[];
  digest: string;
  /** Runs this daemon holds now, active first. */
  runs: FleetRunSummary[];
  suggestedApply: string;
}

export type FleetSeatResultKind =
  | "restarted" | "nothing_to_change" | "not_running" | "refused" | "not_included" | "plan_changed"
  | "not_restarted_waiting" | "not_started" | "incomplete" | "native_unknown" | "not_reached";

export interface FleetSeatResult {
  seat: string;
  rigName: string;
  nodeId: string;
  kind: FleetSeatResultKind;
  detail: string;
  versions?: { runningBefore: string | null; target: string | null; observedAfter: string | null };
  verify?: { cutover: string; conversation: string; detail: string } | null;
  recovery?: { step?: string; command?: string };
  childProcesses?: Array<{ pid: number; name: string }>;
  at: string;
}

export type FleetRunState = "waiting" | "running" | "ended";

export interface FleetRunSummary {
  handle: string;
  digest: string;
  state: FleetRunState;
  acceptedAt: string;
  current: { seat: string; doing: string } | null;
  cancelRequested: boolean;
  waitingBehind: string | null;
}

export interface FleetRunView extends FleetRunSummary {
  reason: string;
  waitForIdle: number | null;
  outcome: "completed" | "cancelled" | "plan_changed" | "failed" | null;
  message: string;
  results: FleetSeatResult[];
  /** The current plan, when the run ended `plan_changed` before restarting anything. */
  plan?: FleetPlan;
  /** True for a view rebuilt from the per-seat journal after this daemon restarted. */
  reconstructed?: boolean;
  notKnown?: string;
}

export type FleetRefusal = { ok: false; code: "runtime_not_supported" | "unknown_rig" | "rig_ambiguous" | "no_rigs_selected" | "missing_reason"
  | "invalid_digest" | "invalid_wait" | "invalid_handle" | "unknown_run" | "nothing_to_cancel"; message: string; guidance?: string; candidates?: string[] };

/** `unrecordedVersion`: the pane read idle, but it names this Claude version, which OpenRig hasn't recorded, so the input box
 *  couldn't be read (#5480). `timedOut`: no observation completed in time, so it says nothing new about the seat. */
export interface FleetReading { state: string; detail: string; unrecordedVersion?: string; timedOut?: true }

/** What the fleet needs from the daemon: the single-seat restart and its verify, the readiness reading, and the rigs. */
export interface FleetDeps {
  db: Database.Database;
  hostId: string;
  restartInPlace(input: { seatRef: string; nodeId: string; plan?: boolean; reason?: string; operator?: string | null;
    fingerprint?: string | null } & FleetRestartOptions): Promise<RestartInPlaceResult>;
  verifyRestartInPlace(input: { seatRef: string; nodeId: string; fleetRun?: string }): Promise<VerifyRestartInPlaceResult>;
  /** One send-readiness observation (no draft allowed); `paneOnly` reads the pane, not a fresh idle hook. */
  readiness?(sessionName: string, opts: { paneOnly: boolean; signal?: AbortSignal }): Promise<FleetReading>;
  now?(): Date;
  sleep?(ms: number, signal: AbortSignal): Promise<void>;
}

const OK_KINDS: ReadonlySet<FleetSeatResultKind> = new Set(["restarted", "nothing_to_change", "not_running", "not_included"]);
/** Exit 0 only when every seat ended one of these (a stopped seat's next launch uses the installed version). */
export function fleetResultsOk(results: FleetSeatResult[]): boolean {
  return results.every((r) => OK_KINDS.has(r.kind));
}

/** Why a run isn't held: either cause, since a daemon that keeps running forgets runs older than the last ENDED_KEPT. */
const NOT_HELD = `This daemon doesn't hold this run: it restarted since, or the run is older than the last ${ENDED_KEPT} it keeps.`;

const NOT_REACHED_CANCELLED = "The run was cancelled before this seat's turn; nothing was done to it.";

const NOT_SURVIVING = "Results for seats that weren't restarted (plan refusals, idle-wait skips, cancellations, seats not reached) "
  + "and the CLI's live progress live in this daemon's memory only: they don't survive a daemon restart. A restarted seat's "
  + "result is in its own restart journal, marked with this run's handle. No run resumes or retries by itself.";

function singleSeatCommand(seat: string): string {
  return `rig seat restart ${seat} --keep-conversation --reason <text>`;
}

function captureCommand(seat: string): string {
  return `rig capture ${seat}`;
}

/** A seat whose name now names another seat too, or none: the CLI names a seat only by name, so no command reaches it. */
const NAME_SHARED_STEP = "No single-seat command reaches this seat now: its name names another seat too (or none). rig ps --nodes shows "
  + "the seats; once its name names it alone, restart it with rig seat restart <seat> --keep-conversation --reason <text>.";

/** What to do about a seat the run didn't restart: its own single-seat command, or why there is none. */
function recoveryFor(row: FleetPlanRow, code?: string): { step?: string; command?: string } {
  return code === "seat_name_shared" || row.singleSeatCommand === null ? { step: NAME_SHARED_STEP } : { command: row.singleSeatCommand };
}

function isRefusal(value: unknown): value is { ok: false; code: string; message: string; guidance?: string } {
  return typeof value === "object" && value !== null && (value as { ok?: unknown }).ok === false;
}

type Rig = { id: string; name: string };

function resolveRig(db: Database.Database, handle: string): { ok: true; rig: Rig } | FleetRefusal {
  const byId = db.prepare("SELECT id, name FROM rigs WHERE id = ? AND archived_at IS NULL").get(handle) as Rig | undefined;
  if (byId) return { ok: true, rig: byId };
  const named = db.prepare("SELECT id, name FROM rigs WHERE name = ? AND archived_at IS NULL ORDER BY created_at").all(handle) as Rig[];
  if (named.length === 1) return { ok: true, rig: named[0]! };
  if (named.length > 1) {
    return { ok: false, code: "rig_ambiguous", candidates: named.map((r) => r.id),
      message: `'${handle}' matches ${named.length} rigs (${named.map((r) => r.id).join(", ")}). Nothing was done; pass one of these ids instead.` };
  }
  return { ok: false, code: "unknown_rig", message: `There's no rig named ${handle} on this daemon (rig ps lists them).` };
}

function selectRigs(db: Database.Database, request: FleetPlanRequest): { ok: true; rigs: Rig[] } | FleetRefusal {
  if (request.allRigs) {
    const rigs = db.prepare("SELECT id, name FROM rigs WHERE archived_at IS NULL ORDER BY name, created_at").all() as Rig[];
    return { ok: true, rigs };
  }
  const handles = request.rigs ?? [];
  if (handles.length === 0) {
    return { ok: false, code: "no_rigs_selected", message: "Name the rigs to restart (--rig <rig>, repeatable) or pass --all-rigs." };
  }
  const rigs: Rig[] = [];
  for (const handle of handles) {
    const resolved = resolveRig(db, handle);
    if (!resolved.ok) return resolved;
    if (!rigs.some((r) => r.id === resolved.rig.id)) rigs.push(resolved.rig);
  }
  return { ok: true, rigs };
}

/** Answer 3: the digest covers the selection, the seats' stable identities and the material parts of their plans; never
 *  activity, readiness, child processes, messages or last results, which move on their own. */
export function fleetDigest(plan: Omit<FleetPlan, "digest" | "runs" | "suggestedApply">): string {
  const material = {
    daemon: plan.daemon,
    rigs: plan.rigs.map((r) => r.id),
    runtime: plan.runtime,
    waitForIdle: plan.waitForIdle,
    caller: plan.caller?.nodeId ?? null,
    rows: plan.rows.map((r) => [r.nodeId, r.seat, r.verdict, r.refusal?.code ?? null, r.fingerprint]),
  };
  return createHash("sha256").update(JSON.stringify(material)).digest("hex").slice(0, 12);
}

function validateWait(waitForIdle: number | null | undefined): FleetRefusal | null {
  if (waitForIdle === null || waitForIdle === undefined) return null;
  return Number.isInteger(waitForIdle) && waitForIdle > 0 ? null
    : { ok: false, code: "invalid_wait", message: "--wait-for-idle takes a whole number of seconds above 0." };
}

/** The plan: one row per Claude seat in the selected rigs, from each seat's own single-seat plan. Changes nothing. */
export async function planFleet(deps: FleetDeps, request: FleetPlanRequest): Promise<{ ok: true; plan: FleetPlan } | FleetRefusal> {
  if (request.runtime && request.runtime !== FLEET_RUNTIME) {
    return { ok: false, code: "runtime_not_supported",
      message: `The fleet restart supports Claude Code seats only; ${request.runtime} seats were not restarted or checked.`,
      guidance: "Restart other seats one at a time (rig seat restart <seat> --keep-conversation --reason <text>)." };
  }
  const wait = validateWait(request.waitForIdle);
  if (wait) return wait;
  const selected = selectRigs(deps.db, request);
  if (!selected.ok) return selected;
  const inventory = selected.rigs.flatMap((rig) => getNodeInventory(deps.db, rig.id).map((entry) => ({ rig, entry })));
  // A seat never launched has no session name: it is shown by its logical id, not running, and planned no further.
  const seatOf = (entry: (typeof inventory)[number]["entry"]) => entry.canonicalSessionName ?? entry.logicalId;
  const caller = resolveCaller(deps.db, request.caller ?? null);
  // Each seat's plan reports the other Claude seats on this daemon; read once for the whole plan, not once per seat (a plan
  // of N seats would otherwise read N × N).
  const siblingReads: ClaudeSiblingReads = { panePid: new Map(), configDir: new Map() };
  const rows: FleetPlanRow[] = [];
  let otherRuntimeSeats = 0;
  for (const rig of selected.rigs) {
    const seats = inventory.filter((i) => i.rig.id === rig.id)
      .sort((a, b) => seatOf(a.entry).localeCompare(seatOf(b.entry)));
    for (const { entry } of seats) {
      if (entry.runtime !== FLEET_RUNTIME) { otherRuntimeSeats += 1; continue; }
      const seat = seatOf(entry);
      const base = { rigId: rig.id, rigName: rig.name, nodeId: entry.nodeId, logicalId: entry.logicalId, seat,
        reasons: [], unknown: [], versions: null, fingerprint: null, refusal: null, activity: null, readiness: null,
        childProcesses: [], lastRestart: null, singleSeatCommand: singleSeatCommand(seat) };
      if (caller?.nodeId === entry.nodeId) {
        rows.push({ ...base, verdict: "not_included" });
        continue;
      }
      if (!entry.canonicalSessionName) {
        rows.push({ ...base, verdict: "not_running",
          refusal: { code: "no_session", message: `${seat} in ${rig.name} has never been launched: its first launch uses the installed version.` } });
        continue;
      }
      rows.push(await planRow(deps, base, request.waitForIdle ?? null, siblingReads));
    }
  }
  const notes = [
    request.runtime ? "Claude Code seats." : "Claude Code only: the fleet restart supports no other runtime (no --runtime given).",
    "One seat at a time, each as rig seat restart <seat> --keep-conversation restarts it: pinned to its node, with its own plan's fingerprint checked under its lifecycle lease.",
    request.waitForIdle
      ? `Idle-only: waits up to ${request.waitForIdle} s in all, only for a seat confirmed idle; passes over the others and returns to them, and reports any still waiting when the wait ends (there, unknown means "not seen idle"). Each seat's pane is read once more under its lease before anything stops, and its input box must read empty (a draft, or a box that can't be read, isn't idle). Text typed after that reading isn't seen. The wait never interrupts a restart under way.`
      : "Without --wait-for-idle, seats are restarted as the single-seat restart does: activity, prompts and unknown readings are shown here, not refused; typing protection still applies.",
    "An incomplete or unknown result on one seat is recorded with its recovery guidance and the run carries on with the others; nothing is retried.",
    "--cancel stops further seats from starting; a restart already under way finishes.",
    "A seat refused for a passing reason (restart_in_progress, tmux_probe_failed) when planned or when applied changes the digest, so the run restarts nothing and shows the plan again: the run holds only the digest, not the fingerprint each seat was shown, so it restarts no seat it can't match to the plan you saw.",
    NOT_SURVIVING,
  ];
  if (otherRuntimeSeats > 0) notes.push(`${otherRuntimeSeats} seat(s) of other runtimes in these rigs: not supported, not restarted or checked.`);
  const body = { daemon: deps.hostId, rigs: selected.rigs, runtime: FLEET_RUNTIME as typeof FLEET_RUNTIME,
    selection: request.runtime ? `Claude Code seats in ${rigWords(selected.rigs, request.allRigs)}` : `Claude Code only, in ${rigWords(selected.rigs, request.allRigs)}`,
    waitForIdle: request.waitForIdle ?? null, caller: caller ? { ...caller, note: callerNote(caller) } : null, rows, otherRuntimeSeats, notes };
  const digest = fleetDigest(body);
  // By id, in the plan's order: a name two rigs share would make the apply refuse what this plan selected.
  const selection = request.allRigs ? "--all-rigs" : selected.rigs.map((r) => `--rig ${r.id}`).join(" ");
  return { ok: true, plan: { ...body, digest, runs: fleetRuns.summaries(),
    suggestedApply: `rig seat restart ${selection} --keep-conversation --apply ${digest} --reason <text>${request.waitForIdle ? ` --wait-for-idle ${request.waitForIdle}` : ""}` } };
}

function rigWords(rigs: Rig[], all?: boolean): string {
  return all ? `every rig on this daemon (${rigs.length})` : rigs.map((r) => r.name).join(", ");
}

export function resolveCaller(db: Database.Database, ref: string | null): { ref: string; nodeId: string | null; seat: string | null } | null {
  if (!ref) return null;
  const row = db.prepare(`SELECT n.id AS nodeId, s.session_name AS seat FROM nodes n JOIN sessions s ON s.node_id = n.id
    WHERE s.session_name = ? OR n.id = ? ORDER BY s.created_at DESC, s.id DESC LIMIT 1`).get(ref, ref) as { nodeId: string; seat: string } | undefined;
  return row ? { ref, nodeId: row.nodeId, seat: row.seat } : { ref, nodeId: null, seat: null };
}

function callerNote(caller: { ref: string; nodeId: string | null; seat: string | null }): string {
  return caller.nodeId
    ? `${caller.seat} runs this command, so it's left out; restart it on its own with ${singleSeatCommand(caller.seat!)}.`
    : `The seat running this command (${caller.ref}) isn't one this daemon knows, so no seat is left out: the rows are the actual set.`;
}

async function planRow(deps: FleetDeps, base: Omit<FleetPlanRow, "verdict">, waitForIdle: number | null,
  siblingReads: ClaudeSiblingReads): Promise<FleetPlanRow> {
  const result = await deps.restartInPlace({ seatRef: base.seat, nodeId: base.nodeId, plan: true, siblingReads });
  const readiness = waitForIdle && deps.readiness ? await observe(deps, base.seat, false) : null;
  if (isRefusal(result)) {
    const notRunning = result.code === "no_session" || result.code === "session_not_live";
    const shared = result.code === "seat_name_shared";
    return { ...base, readiness, verdict: notRunning ? "not_running" : "refused", ...(shared ? { singleSeatCommand: null } : {}),
      refusal: { code: result.code, message: result.message, ...(shared ? { guidance: NAME_SHARED_STEP } : result.guidance ? { guidance: result.guidance } : {}) } };
  }
  if (!("runtime" in result) || result.runtime !== FLEET_RUNTIME) {
    return { ...base, verdict: "refused", refusal: { code: "not_claude", message: `${base.seat} isn't a Claude Code seat.` } };
  }
  return {
    ...base, readiness,
    verdict: result.change.applies ? "would_restart" : "nothing_to_change",
    reasons: result.change.reasons, unknown: result.change.unknown,
    versions: { runningBefore: result.versions.runningBefore.value, target: result.versions.target.value },
    fingerprint: result.fingerprint,
    activity: { state: result.activity.state, detail: result.activity.detail },
    childProcesses: result.childProcesses,
    lastRestart: result.lastRestart ?? null,
  };
}

async function observe(deps: FleetDeps, seat: string, paneOnly: boolean, signal?: AbortSignal): Promise<FleetReading> {
  if (!deps.readiness) return { state: "unknown", detail: "this daemon can't read readiness" };
  try {
    return await deps.readiness(seat, { paneOnly, ...(signal ? { signal } : {}) });
  } catch (error) {
    return { state: "unknown", detail: error instanceof Error ? error.message : String(error) };
  }
}

interface Run {
  view: FleetRunView;
  request: FleetPlanRequest;
  operator: string | null;
  deps: FleetDeps;
  abort: AbortController;
  done: Promise<void>;
  resolveDone: () => void;
}

/** The daemon's fleet runs, in memory only (answer 6). One active at a time; others wait their turn (answer: no
 *  `restart_run_in_progress` refusal). */
class FleetRuns {
  private queue: Run[] = [];
  private active: Run | null = null;
  private ended: Run[] = [];

  summaries(): FleetRunSummary[] {
    return [this.active, ...this.queue].filter((r): r is Run => r !== null).map((r) => summary(r.view));
  }

  /** Accept an apply: the run for this digest already accepted is followed rather than run twice. */
  accept(deps: FleetDeps, request: FleetPlanRequest & { digest: string; reason: string; operator?: string | null }):
    { ok: true; run: FleetRunView; following: boolean } | FleetRefusal {
    if (!/^[0-9a-f]{12}$/.test(request.digest)) return { ok: false, code: "invalid_digest", message: "--apply takes the 12-character digest the plan printed." };
    if (!request.reason.trim()) return { ok: false, code: "missing_reason", message: "A fleet restart takes --reason <text>, recorded on each seat's restart." };
    if (request.runtime && request.runtime !== FLEET_RUNTIME) {
      return { ok: false, code: "runtime_not_supported", message: `The fleet restart supports Claude Code seats only; ${request.runtime} seats were not restarted or checked.` };
    }
    const wait = validateWait(request.waitForIdle);
    if (wait) return wait;
    const same = [this.active, ...this.queue].find((r) => r && r.view.digest === request.digest);
    if (same) return { ok: true, run: snapshot(same.view), following: true };
    const now = (deps.now ?? (() => new Date()))();
    const handle = `fleet-${now.toISOString().replace(/[-:TZ.]/g, "").slice(0, 14)}-${randomBytes(3).toString("hex")}`;
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => { resolveDone = resolve; });
    const run: Run = {
      view: { handle, digest: request.digest, state: "waiting", acceptedAt: now.toISOString(), current: null, cancelRequested: false,
        waitingBehind: null, reason: request.reason.trim(), waitForIdle: request.waitForIdle ?? null, outcome: null,
        message: "Accepted.", results: [] },
      request, operator: request.operator ?? null, deps, abort: new AbortController(), done, resolveDone,
    };
    this.queue.push(run);
    this.refreshWaiting();
    this.pump();
    return { ok: true, run: snapshot(run.view), following: false };
  }

  view(handle: string): FleetRunView | null {
    const run = [this.active, ...this.queue, ...this.ended].find((r) => r?.view.handle === handle);
    return run ? snapshot(run.view) : null;
  }

  /** Stop further seats from starting; a restart under way finishes. No handle: the active run. */
  cancel(handle?: string | null): { ok: true; run: FleetRunView } | FleetRefusal {
    const queued = handle ? this.queue.find((r) => r.view.handle === handle) : undefined;
    if (queued) {
      this.queue = this.queue.filter((r) => r !== queued);
      queued.view.cancelRequested = true;
      this.finish(queued, "cancelled", "Cancelled before it started; nothing was restarted.");
      this.refreshWaiting();
      return { ok: true, run: snapshot(queued.view) };
    }
    const target = handle ? (this.active?.view.handle === handle ? this.active : null) : this.active;
    if (!target) {
      const ended = handle ? this.ended.find((r) => r.view.handle === handle) : undefined;
      return ended ? { ok: false, code: "nothing_to_cancel", message: `Run ${handle} has already ended.` }
        : { ok: false, code: handle ? "unknown_run" : "nothing_to_cancel", message: handle ? `This daemon holds no run ${handle}.` : "No fleet restart is running on this daemon." };
    }
    target.view.cancelRequested = true;
    target.view.message = "Cancel requested: no further seat starts; a restart under way finishes.";
    target.abort.abort();
    return { ok: true, run: snapshot(target.view) };
  }

  /** For tests: wait until a run ends. */
  async settled(handle: string): Promise<FleetRunView | null> {
    const run = [this.active, ...this.queue, ...this.ended].find((r) => r?.view.handle === handle);
    if (!run) return null;
    await run.done;
    return snapshot(run.view);
  }

  /** For tests: forget every run (a daemon restart, as far as memory goes). */
  reset(): void {
    for (const run of [this.active, ...this.queue]) run?.abort.abort();
    this.queue = []; this.active = null; this.ended = [];
  }

  private refreshWaiting(): void {
    let ahead = this.active?.view.handle ?? null;
    for (const run of this.queue) {
      run.view.waitingBehind = ahead;
      run.view.message = ahead ? `Waiting for run ${ahead} to end; its plan is checked again when its turn comes.` : run.view.message;
      ahead = run.view.handle;
    }
  }

  private pump(): void {
    if (this.active || this.queue.length === 0) return;
    const run = this.queue.shift()!;
    this.active = run;
    run.view.state = "running";
    run.view.waitingBehind = null;
    this.refreshWaiting();
    void this.execute(run).catch((error) => {
      this.finish(run, "failed", `The run stopped with an error: ${error instanceof Error ? error.message : String(error)}. Seats not yet restarted were not; nothing was retried.`);
    }).finally(() => {
      if (this.active === run) this.active = null;
      this.pump();
    });
  }

  private finish(run: Run, outcome: NonNullable<FleetRunView["outcome"]>, message: string): void {
    if (run.view.state === "ended") return;
    run.view.state = "ended";
    run.view.outcome = outcome;
    run.view.current = null;
    run.view.message = message;
    // Ended now, before anyone awaiting it resumes: it can't be cancelled or followed as the active run.
    if (this.active === run) this.active = null;
    this.ended.push(run);
    if (this.ended.length > ENDED_KEPT) this.ended.shift();
    run.resolveDone();
  }

  private async execute(run: Run): Promise<void> {
    const { deps, view } = run;
    const now = () => (deps.now ?? (() => new Date()))();
    const record = (result: Omit<FleetSeatResult, "at">) => {
      view.results = [...view.results.filter((r) => r.nodeId !== result.nodeId), { ...result, at: now().toISOString() }];
    };
    if (view.cancelRequested) return this.finish(run, "cancelled", "Cancelled before it started; nothing was restarted.");
    view.current = { seat: "", doing: "checking the plan again" };
    const planned = await planFleet(deps, run.request);
    if (!planned.ok) return this.finish(run, "failed", planned.message);
    // Answer 3: an apply whose selection no longer matches returns the current plan with no effects.
    if (planned.plan.digest !== view.digest) {
      // The plan was read while this run was still the active one: it isn't a run to follow once it has ended here.
      view.plan = { ...planned.plan, runs: planned.plan.runs.filter((r) => r.handle !== view.handle) };
      return this.finish(run, "plan_changed", `The plan changed since digest ${view.digest} was shown (now ${planned.plan.digest}); nothing was restarted. Review the plan now and apply its digest if it's still wanted.`);
    }
    for (const row of planned.plan.rows) {
      if (row.verdict === "would_restart") continue;
      record({ seat: row.seat, rigName: row.rigName, nodeId: row.nodeId, kind: row.verdict === "not_included" ? "not_included" : row.verdict,
        detail: row.verdict === "not_included" ? (planned.plan.caller?.note ?? "Left out.")
          : row.refusal ? `${row.refusal.code}: ${row.refusal.message}` : "Nothing to change; not restarted.",
        // A seat left out has its own command in the caller note already.
        ...(row.verdict === "refused" ? { recovery: recoveryFor(row, row.refusal?.code) } : {}) });
    }
    const pending = planned.plan.rows.filter((r) => r.verdict === "would_restart");
    const notReached = (rows: FleetPlanRow[], why: string) => {
      for (const row of rows) record({ seat: row.seat, rigName: row.rigName, nodeId: row.nodeId, kind: "not_reached", detail: why,
        recovery: recoveryFor(row) });
    };
    if (!view.waitForIdle) {
      // A cancel accepted while a seat's restart waits for its lease is checked under the lease, before anything is
      // stopped; the seat isn't read for idle here. Refused there, it and the seats after it are not reached.
      const cancelCheck = async (): Promise<FleetIdleCheck> => view.cancelRequested
        ? { idle: false, state: "cancelled", detail: "cancellation was requested before the restart began" }
        : { idle: true, state: "not_read", detail: "not read for idle without --wait-for-idle" };
      for (let i = 0; i < pending.length; i += 1) {
        if (view.cancelRequested || await this.restartSeat(run, pending[i]!, cancelCheck, record) === "not_idle") {
          notReached(pending.slice(i), NOT_REACHED_CANCELLED);
          break;
        }
      }
    } else {
      await this.idleOnly(run, pending, record, notReached);
    }
    if (view.cancelRequested) return this.finish(run, "cancelled", "Cancelled: no further seat was started; any restart under way finished.");
    this.finish(run, "completed", fleetResultsOk(view.results) ? "Every seat ended restarted, nothing to change, not running or not included."
      : "The run ended; some seats weren't restarted or ended uncertain (each row says why and what to do).");
  }

  /** Answer 4: one deadline for the whole run; a seat not idle is passed over and returned to. */
  private async idleOnly(run: Run, pending: FleetPlanRow[], record: (r: Omit<FleetSeatResult, "at">) => void,
    notReached: (rows: FleetPlanRow[], why: string) => void): Promise<void> {
    const { deps, view } = run;
    const now = () => (deps.now ?? (() => new Date()))().getTime();
    const sleep = deps.sleep ?? ((ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
    }));
    const deadline = now() + view.waitForIdle! * 1000;
    const last = new Map<string, string>();
    // A seat the wait ran out on mid-step: the whole sentence, since "<state> when the wait ended" doesn't fit it.
    const late = new Map<string, string>();
    // A seat whose last reading under the lease found an unrecorded Claude version, not a busy seat or a draft: the reason
    // it wasn't restarted, also when the wait ran out on it later. Any other completed reading since then takes its place.
    const unrecorded = new Map<string, string>();
    let waiting = [...pending];
    while (waiting.length > 0) {
      for (const row of [...waiting]) {
        // The deadline is checked before each reading and again before each restart: nothing starts once the wait ended.
        if (view.cancelRequested || now() >= deadline) break;
        view.current = { seat: row.seat, doing: "reading whether it's idle" };
        const reading = await observe(deps, row.seat, false, run.abort.signal);
        last.set(row.nodeId, reading.state);
        if (reading.state !== "idle") {
          if (!reading.timedOut) unrecorded.delete(row.nodeId);
          view.current = { seat: row.seat, doing: `waiting: ${reading.state}` };
          continue;
        }
        if (now() >= deadline) { late.set(row.nodeId, "not restarted: it read idle only after the wait ended"); break; }
        // A cancel accepted during the reading: the seat stays pending and is recorded as not reached.
        if (view.cancelRequested) break;
        // Why the check under the lease refused for the deadline, when it did: said as the seat's whole sentence.
        let leaseLate: string | null = null;
        const restarted = await this.restartSeat(run, row, async (): Promise<FleetIdleCheck> => {
          // Under the lease, which may have been a wait of its own; and again after its reading, as above.
          if (now() >= deadline) {
            leaseLate = "not restarted: the wait ended before its turn under the lease";
            return { idle: false, state: "wait_ended", detail: "the wait ended before its turn under the lease" };
          }
          const pane = await observe(deps, row.seat, true);
          if (pane.unrecordedVersion) unrecorded.set(row.nodeId, pane.unrecordedVersion);
          else if (!pane.timedOut) unrecorded.delete(row.nodeId);
          // A cancel accepted during that reading: refused here, nothing stopped; the seat is recorded as not reached.
          if (view.cancelRequested) return { idle: false, state: "cancelled", detail: "cancellation was requested before the restart began" };
          if (pane.state === "idle" && now() >= deadline) {
            leaseLate = "not restarted: it read idle only after the wait ended";
            return { idle: false, state: "wait_ended", detail: "it read idle only after the wait ended" };
          }
          return { idle: pane.state === "idle", state: pane.state, detail: pane.detail };
        }, record);
        if (restarted === "not_idle") {
          if (leaseLate) late.set(row.nodeId, leaseLate);
          else if (!view.cancelRequested) last.set(row.nodeId, "busy under the lease");
          continue;
        }
        waiting = waiting.filter((w) => w !== row);
      }
      if (view.cancelRequested) { notReached(waiting, NOT_REACHED_CANCELLED); return; }
      if (waiting.length === 0) return;
      if (now() >= deadline) {
        for (const row of waiting) {
          const version = unrecorded.get(row.nodeId);
          record({ seat: row.seat, rigName: row.rigName, nodeId: row.nodeId, kind: "not_restarted_waiting",
            detail: version ? `not restarted: the pane shows Claude Code v${version}, a version OpenRig hasn't recorded, so its input box couldn't be read as empty. It wasn't seen busy then; check its input box for unsent text (\`${captureCommand(row.seat)}\`), then restart it on its own.`
              : late.get(row.nodeId) ?? `not restarted: ${last.get(row.nodeId) ?? "unknown"} when the wait ended (unknown means not seen idle)`,
            recovery: recoveryFor(row) });
        }
        return;
      }
      view.current = { seat: "", doing: `waiting for ${waiting.length} seat(s) to read idle` };
      await sleep(Math.min(PASS_INTERVAL_MS, Math.max(0, deadline - now())), run.abort.signal);
    }
  }

  /** One seat, exactly as its single-seat restart: pinned to its node, its plan's fingerprint, under its lease. */
  private async restartSeat(run: Run, row: FleetPlanRow, idleCheck: (() => Promise<FleetIdleCheck>) | null,
    record: (r: Omit<FleetSeatResult, "at">) => void): Promise<"done" | "not_idle"> {
    const { deps, view } = run;
    view.current = { seat: row.seat, doing: "restarting" };
    const base = { seat: row.seat, rigName: row.rigName, nodeId: row.nodeId };
    let result: RestartInPlaceResult;
    try {
      result = await deps.restartInPlace({ seatRef: row.seat, nodeId: row.nodeId, reason: view.reason, operator: run.operator,
        fingerprint: row.fingerprint, fleetRun: view.handle, ...(idleCheck ? { idleCheck } : {}) });
    } catch (error) {
      // Answer 1: one seat's unknown doesn't stop the others. A throw (observing, the lease, a write) may come before its
      // restart started or during it; its own plan says which, and nothing is retried.
      record({ ...base, kind: "native_unknown",
        detail: `Its restart stopped with an error: ${error instanceof Error ? error.message : String(error)}. Whether anything was stopped isn't known here; nothing was retried.`,
        recovery: { step: "Read the seat's own plan before acting: it shows a restart still under way (restart_in_progress), one that never recorded a result (staleRestart), or its result (lastRestart, with this run's handle).",
          command: `rig seat restart ${row.seat} --keep-conversation --plan` } });
      return "done";
    }
    if (isRefusal(result)) {
      if (result.code === "not_idle") return "not_idle";
      record({ ...base, kind: result.code === "plan_changed" ? "plan_changed" : result.code === "no_session" || result.code === "session_not_live" ? "not_running" : "refused",
        detail: `${result.code}: ${result.message}`, recovery: recoveryFor(row, result.code) });
      return "done";
    }
    if (!("runtime" in result) || result.runtime !== FLEET_RUNTIME) {
      record({ ...base, kind: "refused", detail: "not a Claude Code seat" });
      return "done";
    }
    const outcome = (result.outcome ?? "native_unknown") as FleetSeatResultKind;
    const versions = { runningBefore: result.versions.runningBefore.value, target: result.versions.target.value,
      observedAfter: result.versions.observedAfter?.value ?? null };
    let verify: FleetSeatResult["verify"] = null;
    let detail = result.message;
    if (outcome === "restarted") {
      // This run's restart of this node only: another restart that landed since, or a name that by now reaches another
      // seat, several or none, lends the run neither its verdict nor its version.
      const read = await deps.verifyRestartInPlace({ seatRef: row.seat, nodeId: row.nodeId, fleetRun: view.handle }).catch(() => null);
      if (read && read.ok === false && read.code === "restart_superseded") {
        detail = `${result.message} Its live verification isn't available: another restart of this seat started or finished since.`;
      }
      if (read && read.ok === false && read.code === "seat_name_shared") {
        detail = `${result.message} Its live verification isn't available: the seat's name no longer reaches this seat alone.`;
      }
      verify = read && "cutover" in read
        ? { cutover: read.cutover.state, conversation: read.conversation.state, detail: read.message }
        : null;
      if (read && "versions" in read && read.versions && "observedAfter" in read.versions) {
        versions.observedAfter = (read.versions.observedAfter as { value: string | null }).value ?? versions.observedAfter;
      }
    }
    record({ ...base, kind: outcome, detail, versions, verify,
      ...(result.remainingStep || result.recoveryCommand ? { recovery: { ...(result.remainingStep ? { step: result.remainingStep } : {}),
        ...(result.recoveryCommand ? { command: result.recoveryCommand } : {}) } } : {}),
      childProcesses: result.childProcesses });
    return "done";
  }
}

function summary(view: FleetRunView): FleetRunSummary {
  return { handle: view.handle, digest: view.digest, state: view.state, acceptedAt: view.acceptedAt, current: view.current,
    cancelRequested: view.cancelRequested, waitingBehind: view.waitingBehind };
}

function snapshot(view: FleetRunView): FleetRunView {
  return JSON.parse(JSON.stringify(view)) as FleetRunView;
}

export const fleetRuns = new FleetRuns();

/** Answer 6: a run this daemon doesn't hold (it restarted since, or the run aged out of the kept runs) is rebuilt from the per-seat restart journal, marked
 *  with the run's handle; what can't be rebuilt is said, and nothing resumes. */
export function reconstructFleetRun(db: Database.Database, handle: string): FleetRunView | null {
  const rows = db.prepare(`SELECT type, payload, created_at FROM events
    WHERE type IN ('seat.restart_in_place_started', 'seat.restart_in_place_finished') AND json_extract(payload, '$.fleetRun') = ?
    ORDER BY seq`).all(handle) as Array<{ type: string; payload: string; created_at: string }>;
  if (rows.length === 0) return null;
  const bySeat = new Map<string, FleetSeatResult>();
  let reason = "";
  for (const row of rows) {
    const event = JSON.parse(row.payload) as { nodeId: string; sessionName: string; outcome?: string; reason?: string; finishedAt?: string };
    if (row.type === "seat.restart_in_place_started") {
      reason = event.reason ?? reason;
      bySeat.set(event.nodeId, { seat: event.sessionName, rigName: "", nodeId: event.nodeId, kind: "native_unknown",
        detail: "Its restart started and no result was recorded (the daemon stopped during it): see the seat's own plan (stale restart) before acting.",
        at: row.created_at });
    } else {
      bySeat.set(event.nodeId, { seat: event.sessionName, rigName: "", nodeId: event.nodeId, kind: (event.outcome ?? "native_unknown") as FleetSeatResultKind,
        detail: event.outcome === "restarted" ? "Restarted by this run (from its restart journal)."
          : `Its restart in this run ended ${event.outcome ?? "unknown"} (from its restart journal).`, at: event.finishedAt ?? row.created_at });
    }
  }
  return {
    handle, digest: "", state: "ended", acceptedAt: rows[0]!.created_at, current: null, cancelRequested: false, waitingBehind: null,
    reason, waitForIdle: null, outcome: null, results: [...bySeat.values()], reconstructed: true,
    message: `${NOT_HELD} Shown from the seats' restart journals only. The run didn't resume and nothing was retried.`,
    // The message already says why the run isn't held; this says only what that leaves unknown.
    notKnown: `Results for seats that weren't restarted (plan refusals, idle-wait skips, cancellations, seats not reached) and the run's progress were held in its memory only, so they aren't known here. A restarted seat's result is in its own restart journal, marked with this run's handle.`,
  };
}
