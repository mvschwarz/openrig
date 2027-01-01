import type Database from "better-sqlite3";
import type { TmuxAdapter } from "../adapters/tmux.js";
import type { EventBus } from "./event-bus.js";
import type { SeatActivity } from "./types.js";
import type {
  ActivityEvidence,
  ActivityValue,
  AdapterRungInventory,
  ArbitratedSeatState,
  EvidenceRoute,
  EvidenceRungId,
  RungHealthEvent,
  RungTrust,
} from "./activity-taxonomy.js";
import { COMMUNITY_HARNESS_RUNG_INVENTORY, COMMUNITY_RUNNER_RUNG_INVENTORY, EVIDENCE_RUNG_RANK, runtimeRungInventory } from "./activity-taxonomy.js";
import { recordedActivityHooks, recordedRunner, sessionActivityHooksSelect, sessionCommunityHarnessSelect, sessionCommunityRunnerSelect } from "./session-registry.js";
import { hookPrecedes } from "./agent-activity-store.js";
import type { SeatStructuralActivityService, StructuralObservation } from "./seat-structural-activity-service.js";
import { DEFAULT_STRUCTURAL_STALE_MS } from "./seat-structural-activity-service.js";
import { SettingsStore } from "./user-settings/settings-store.js";
import { SeatIdentityStore } from "./seat-identity-store.js";

/** Default polling cadence: 1Hz. The default silence window is 3s, so
 *  1Hz polling gives at-most ~1s freshness lag on the cached observation (a slower cadence from
 *  daemon.seat_poll_interval_ms adds to that lag and to the idle debounce, which counts ticks). */
export const DEFAULT_POLL_INTERVAL_MS = 1000;
/** daemon.seat_poll_interval_ms only slows the pollers down: below the default it would cost more CPU, not less. */
export const MIN_SEAT_POLL_INTERVAL_MS = DEFAULT_POLL_INTERVAL_MS;
/** The ceiling of daemon.seat_poll_interval_ms (the settings store's bound too). The structural observation and the proofs read from it (the Codex
 *  working frame, node inventory, the idle-at-prompt fallback) expire after DEFAULT_STRUCTURAL_STALE_MS (5000 ms).
 *  The sampler can hold a working-frame proof for about two intervals before the next one replaces it, so
 *  2 x ceiling must stay below that expiry, with the rest as margin for event-loop lag. Separately, the single-flight
 *  guard skips a tick that lands while a sweep runs, and the working-frame proof expires 5 s after the capture that
 *  produced it, so a slower cadence leaves less room for slow tmux, not more: at 2000 ms a structural sweep slower
 *  than about 2 s (about 3 s at the default) can let a working Codex seat briefly read idle. */
export const MAX_SEAT_POLL_INTERVAL_MS = 2000;
/** The setting behind the cadence: `daemon.seat_poll_interval_ms`, mapped from OPENRIG_SEAT_POLL_INTERVAL_MS. */
export const SEAT_POLL_INTERVAL_KEY = "daemon.seat_poll_interval_ms";
type ReadSeatPollSetting = () => { value: unknown; source?: string };
/** The cadence of the seat-activity and structural-activity pollers, from the typed setting
 *  `daemon.seat_poll_interval_ms` (config.json, or OPENRIG_SEAT_POLL_INTERVAL_MS; `rig config` shows it with its
 *  source). Read when the daemon starts, then again whenever config.json changes (followPollIntervals), so a saved
 *  change applies within about a second; `rig ps --resources` shows the cadence in use. Each tick both read
 *  tmux for the running seats (the sampler in one batch when it can, the structural poller by listing the windows and
 *  capturing panes); on a large fleet those spawned tmux clients are a large share of the daemon's CPU, and a slower
 *  cadence trades activity freshness for that load. Unset keeps the 1 s default. The settings store validates the
 *  value: `rig config set` refuses one outside MIN..MAX, and an env value outside it is dropped with a warning on
 *  stderr (the default is used). A value that still reaches here outside MIN..MAX (a hand-edited config.json the store
 *  could not check) keeps the default, with a warning. */
export function resolveSeatPollIntervalMs(
  read: ReadSeatPollSetting = () => new SettingsStore().resolveOne(SEAT_POLL_INTERVAL_KEY as never),
  warn: (message: string) => void = (message) => console.warn(message),
): number {
  let setting: { value: unknown; source?: string };
  try {
    setting = read();
  } catch (err) {
    warn(`[seat-activity] ${SEAT_POLL_INTERVAL_KEY} could not be read (${err instanceof Error ? err.message : String(err)});`
      + ` using ${DEFAULT_POLL_INTERVAL_MS} ms`);
    return DEFAULT_POLL_INTERVAL_MS;
  }
  const ms = Number(setting.value);
  if (!Number.isSafeInteger(ms) || ms < MIN_SEAT_POLL_INTERVAL_MS || ms > MAX_SEAT_POLL_INTERVAL_MS) {
    warn(`[seat-activity] ${SEAT_POLL_INTERVAL_KEY}=${JSON.stringify(setting.value)} is not a whole number of milliseconds`
      + ` in ${MIN_SEAT_POLL_INTERVAL_MS}..${MAX_SEAT_POLL_INTERVAL_MS}; using ${DEFAULT_POLL_INTERVAL_MS} ms`);
    return DEFAULT_POLL_INTERVAL_MS;
  }
  return ms;
}
/** Starts both seat pollers on the cadence of `daemon.seat_poll_interval_ms` and returns it (followPollIntervals moves
 *  them when the setting changes). */
export function startSeatPollers(
  pollers: {
    activity?: { start(db: Database.Database, intervalMs?: number): void };
    structural?: { start(db: Database.Database, intervalMs?: number): void };
  },
  db: Database.Database,
  read?: ReadSeatPollSetting,
  warn?: (message: string) => void,
): number {
  const ms = resolveSeatPollIntervalMs(read, warn);
  pollers.activity?.start(db, ms);
  pollers.structural?.start(db, ms);
  return ms;
}
/** Allow automatic review to settle before checking the visible human prompt. */
export const PERMISSION_REQUEST_GRACE_MS = 3_000;
/** How long a Claude permission request that no dialog was ever attributed to is held while its screen reads clear: from
 *  its notification, or from the last read that showed a dialog. Past it, that request is settled unless Claude's own
 *  newest report says a dialog owns input, so a dialog that expired unseen stops refusing the seat's wakes (#896). A
 *  screen that can't be read still holds it. About a held dialog's own lifetime, and the same as
 *  PermissionStopObservations'. */
export const PERMISSION_UNCONFIRMED_LIFETIME_MS = 5 * 60_000;

/**
 * Slice 15 — daemon owner of the `terminal-active` primitive.
 *
 * Polls tmux's `#{window_activity}` last-activity timestamp per seat
 * (via TmuxAdapter.readPaneLastActivity) and keeps the latest
 * observation keyed by canonical session name. Active/idle is derived
 * by comparing the observed timestamp's age against the silence-window
 * threshold. Downstream consumers (ps-projection, node-inventory, UI
 * hooks) read via `getSeatActivity(canonicalSessionName)`.
 *
 * Non-inference contract (slice 15 IMPL-PRD §2.3, HG-4): this service
 * NEVER reads queue/assignment state. Its constructor surface
 * intentionally rejects any queue/assignment-shaped dependency so a
 * future contributor cannot wire one in without first amending the
 * design. The companion `hasAssignedWork` primitive lives in the
 * ps/queue projection and never imports this service either.
 */
export interface SeatActivityServiceDeps {
  tmux: Pick<TmuxAdapter, "readPaneLastActivity"> & Partial<Pick<TmuxAdapter, "readAllSessionWindowActivity">>;
  defaultWindowSeconds: number;
  eventBus?: EventBus;
  now?: () => Date;
  /** Visible prompt observation: null means capture could not establish a state. */
  permissionPromptReader?: (sessionName: string, runtime: string) => Promise<boolean | null>;
  /** `verified`: a confirmed prompt was seen on the pane, or the runtime's own request is its prompt (Claude). A Codex request
   *  confirmed only because its pane couldn't be read (permission_request_unverified) is unverified. */
  permissionPromptChanged?: (sessionName: string, confirmed: boolean, runtime: string, verified: boolean, ended?: "expired") => void;
  /** Claude pid.json, consulted for seats declaring self-report. */
  selfReportReader?: (sessionName: string, seatNodeId: string) => ActivityEvidence | null;
  /** Existing bounded pane observations; only a fresh Codex working frame contributes activity. */
  structuralActivity?: Pick<SeatStructuralActivityService, "getStructuralActivity">;
  /** A runner seat's last recorded hook, restored when its inventory is declared with no hook evidence yet (after a
   *  daemon restart). Null when nothing qualifies: another generation or session, or nothing recorded. */
  restoreHookEvidence?: (seat: { seatNodeId: string; sessionName: string }, runtime: string) => ActivityEvidence | null;
  /** The typed usage limit a seat still held when the daemon stopped, as the evidence its live report was, read when its
   *  inventory is declared (after a restart). Null when none is in force; a throw means the store couldn't be read, or a limit
   *  may be in force but its occupant can't be shown. */
  restoreUsageLimitEvidence?: (seat: { seatNodeId: string; sessionName: string }, runtime: string) => ActivityEvidence | null;
}

export interface PollSeatOptions {
  silenceWindowSeconds?: number;
}

export class SeatActivityService {
  private readonly tmux: Pick<TmuxAdapter, "readPaneLastActivity"> & Partial<Pick<TmuxAdapter, "readAllSessionWindowActivity">>;
  private readonly defaultWindowSeconds: number;
  private readonly eventBus: EventBus | null;
  private readonly now: () => Date;
  private readonly latestByPaneId = new Map<string, SeatActivity>();
  // Single-flight guard: one whole-fleet window-activity sweep at a time, mirroring
  // seat-structural-activity-service (MUST-FIX 2). A slowed tmux can never accumulate
  // overlapping whole-fleet sweeps — at most one sweep's worth is ever in flight.
  private sweeping = false;
  private pollIntervalMs = DEFAULT_POLL_INTERVAL_MS;
  private samplingAuthorityWindowMs = SAMPLING_AUTHORITY_WINDOW_MS;
  private readonly permissionPromptReader?: SeatActivityServiceDeps["permissionPromptReader"];
  private readonly permissionPromptChanged?: SeatActivityServiceDeps["permissionPromptChanged"];
  private readonly structuralActivity?: SeatActivityServiceDeps["structuralActivity"];

  private readonly selfReportReader: ((sessionName: string, seatNodeId: string) => ActivityEvidence | null) | null;

  private readonly restoreHookEvidence: SeatActivityServiceDeps["restoreHookEvidence"] | null;

  private readonly restoreUsageLimitEvidence: SeatActivityServiceDeps["restoreUsageLimitEvidence"] | null;

  constructor(deps: SeatActivityServiceDeps) {
    this.permissionPromptReader = deps.permissionPromptReader;
    this.permissionPromptChanged = deps.permissionPromptChanged;
    this.structuralActivity = deps.structuralActivity;
    this.tmux = deps.tmux;
    this.defaultWindowSeconds = deps.defaultWindowSeconds;
    this.eventBus = deps.eventBus ?? null;
    this.now = deps.now ?? (() => new Date());
    this.selfReportReader = deps.selfReportReader ?? null;
    this.restoreHookEvidence = deps.restoreHookEvidence ?? null;
    this.restoreUsageLimitEvidence = deps.restoreUsageLimitEvidence ?? null;
  }

  /**
   * Read the window's last-activity timestamp for `paneId` once and
   * record an `isActiveWithinWindow` observation by comparing it to
   * the configured silence window.
   *
   * Returns the new SeatActivity record, or null when no signal is
   * available (transient tmux error, blank/unparseable timestamp).
   *
   * Slice 15 BLOCKING-fix: pivoted from reading the runtime's
   * `pane_silence_flag` (observed blank on tmux 3.6a, sticky-alert
   * behavior on others) to computing active/idle ourselves from
   * `window_activity` — the same timestamp tmux's own status-line
   * activity indicators consult.
   */
  async pollSeat(paneId: string, opts?: PollSeatOptions): Promise<SeatActivity | null> {
    return this.observeSeat(paneId, opts, null);
  }

  /** pollSeat with the sweep's batched read: the seat's timestamp comes from `batch` when it has one, so a sweep costs
   *  one tmux spawn instead of one per seat. A seat missing from a batch that was read is not asked about by target:
   *  its session is gone, or its value is the same malformed one a per-target read returns, and tmux 3.2a (Ubuntu
   *  22.04's) exits its whole server when asked about a vanished target. Only with no batch is each seat read per target. */
  private async observeSeat(paneId: string, opts: PollSeatOptions | undefined, batch: Map<string, number> | null): Promise<SeatActivity | null> {
    const silenceWindowSeconds = opts?.silenceWindowSeconds ?? this.defaultWindowSeconds;
    let lastActivityEpochSeconds: number | null = batch?.get(paneId) ?? null;
    if (lastActivityEpochSeconds === null && batch === null) {
      try {
        lastActivityEpochSeconds = await this.tmux.readPaneLastActivity(paneId);
      } catch {
        lastActivityEpochSeconds = null;
      }
    }
    await this.pollPermissionPrompt(paneId);
    if (lastActivityEpochSeconds === null) {
      const seatNodeId = this.sessionToSeat.get(paneId);
      const seat = seatNodeId ? this.ladder.get(seatNodeId) : undefined;
      // The self-report is read, and retired, on every sweep, including one whose pane activity couldn't be read.
      if (seat) this.consultSelfReport(paneId, seatNodeId!, seat);
      if (seat) this.arbitrate(seat);
      return null;
    }

    const observedAt = this.now();
    const ageSeconds = observedAt.getTime() / 1000 - lastActivityEpochSeconds;
    // Active when the most recent activity is within the silence window.
    // Negative ageSeconds (clock skew) defensively reads as active too —
    // it means tmux reports activity in the (very near) future, which
    // happens when the daemon's monotonic clock lags briefly.
    const isActiveWithinWindow = ageSeconds < silenceWindowSeconds;

    const record: SeatActivity = {
      paneId,
      isActiveWithinWindow,
      silenceWindowSeconds,
      lastObservedAt: observedAt.toISOString(),
      // ARCH RULING 3a947fb1 (FR-7 additive): surface the RAW window_activity
      // timestamp as ISO — the same epoch we just consumed for `ageSeconds`,
      // no longer discarded. RAW, never clamped (skew may put it ahead of
      // lastObservedAt); consumers derive display-age from it + a reader clock.
      lastActivityAt: new Date(lastActivityEpochSeconds * 1000).toISOString(),
    };
    this.latestByPaneId.set(paneId, record);

    // S19: the sampler IS the window-sampling rung — feed the ladder for bound seats,
    // and consult the self-report rung (when declared) in the same pass.
    const seatNodeId = this.sessionToSeat.get(paneId);
    if (seatNodeId) {
      const seq = (this.samplerSeqBySession.get(paneId) ?? 0) + 1;
      this.samplerSeqBySession.set(paneId, seq);
      const seat = this.ladder.get(seatNodeId);
      let codexFrameWorking = false;
      let codexFrameProofAt: string | undefined;
      // A declared-hooks community seat reads its prompt from the same structural frame as Codex (below).
      const presetPrompt = seat?.inventory?.activityHooks !== undefined;
      const frame = (seat?.inventory?.runtime === "codex" || presetPrompt) && this.structuralActivity
        ? this.structuralActivity.getStructuralActivity(paneId) : null;
      if (seat?.inventory?.runtime === "codex" && this.structuralActivity) {
        const capturedAt = frame ? Date.parse(frame.observedAt) : NaN;
        const frameStarted = frame?.codexWorkingFrame ? Date.parse(frame.codexWorkingFrame.captureStartedAt) : NaN;
        const proofAt = frame?.codexWorkingFrame ? Date.parse(frame.codexWorkingFrame.proofAt) : NaN;
        const previousStarted = frame?.codexWorkingFrame?.previousCaptureStartedAt;
        codexFrameWorking = frame !== null && frame?.state !== "attention" && Number.isFinite(capturedAt)
          && Number.isFinite(frameStarted) && this.codexFrameQualifies(seat, frame!.codexWorkingFrame!.captureStartedAt, frame!.pane, "if-known")
          && (previousStarted === undefined || Date.parse(previousStarted) >= seat.inventorySinceMs)
          && Number.isFinite(proofAt) && proofAt <= capturedAt && proofAt <= observedAt.getTime()
          && observedAt.getTime() - proofAt < DEFAULT_STRUCTURAL_STALE_MS && frameStarted <= proofAt;
        if (codexFrameWorking) codexFrameProofAt = frame!.codexWorkingFrame!.proofAt;
      }
      let codexIdleSuppressesMotion = false;
      if (seat && seat.inventory?.runtime === "codex" && this.structuralActivity && isActiveWithinWindow && !codexFrameWorking && frame !== null) {
        const frameCheckedMs = Date.parse(frame.checkedAt ?? frame.observedAt);
        const frameFresh = Number.isFinite(frameCheckedMs) && observedAt.getTime() - frameCheckedMs < DEFAULT_STRUCTURAL_STALE_MS;
        if (frameFresh && frame.state !== "agent_active") {
          const idleStartMs = frame.state === "agent_idle" && frame.idleFrame?.sessionName === paneId && frame.idleFrame.runtime === "codex"
            ? Date.parse(frame.idleFrame.captureStartedAt) : NaN;
          const idleConfirmed = Number.isFinite(idleStartMs)
            && this.codexFrameQualifies(seat, frame.idleFrame!.captureStartedAt, frame.pane, "if-known")
            && Math.floor(idleStartMs / 1000) > lastActivityEpochSeconds;
          // The unchanged proof stands only on a current idle reading; any other frame drops it.
          const unchangedStartMs = frame.state === "agent_idle" && frame.codexUnchangedFrame
            ? Date.parse(frame.codexUnchangedFrame.captureStartedAt) : NaN;
          const unchangedQualified = Number.isFinite(unchangedStartMs)
            && this.codexFrameQualifies(seat, frame.codexUnchangedFrame!.captureStartedAt, frame.pane, "if-known");
          const writeAgeMs = observedAt.getTime() - lastActivityEpochSeconds * 1000;
          // Suppress a Codex window_activity bump when a post-write capture proves the pane text did not change,
          // or—while an already-idle seat awaits its next structural capture—hold idle briefly so periodic no-op
          // PTY redraws (e.g. background rate-limit refreshes) never flash a false "working" tick before confirmation.
          const unconfirmedHoldMs = Math.min(2_000, Math.max(0, silenceWindowSeconds * 1000 - 1_000));
          const noopRedraw = unchangedQualified && (
            Math.floor(unchangedStartMs / 1000) > lastActivityEpochSeconds
            || (seat.arbitrated.activity === "idle-at-prompt"
              && writeAgeMs >= -1_000 && writeAgeMs < unconfirmedHoldMs)
          );
          codexIdleSuppressesMotion = idleConfirmed || noopRedraw;
        }
      }
      const effectiveActiveWithinWindow = isActiveWithinWindow && !codexIdleSuppressesMotion;
      const paneOverridesQuietWindow = codexFrameWorking && !effectiveActiveWithinWindow;
      this.reportEvidence({
        seatNodeId,
        sessionName: paneId,
        rung: "window-sampling",
        sourceId: paneOverridesQuietWindow ? "codex:working-frame-fallback" : "tmux:window-activity",
        seq,
        observedAt: paneOverridesQuietWindow ? codexFrameProofAt! : record.lastObservedAt,
        activity: effectiveActiveWithinWindow || codexFrameWorking ? "working" : "idle-at-prompt",
      });
      // #2515: a Codex choice prompt can be answered on screen with no hook after it. The same structural frame, under
      // the working frame's boundary (captured after this seat's inventory began, and fresh), says whether a choice is
      // showing (1) or the composer is complete and empty (0). Any other frame (a draft, work, an unrecognised screen)
      // withdraws this source, so the prompt reads unknown again. A tracked tool approval keeps its own path.
      // A declared-hooks community seat reports the recognizer's dialog reading under its own source, on the same boundary
      // with its pane checked only where known (a plain preset has no verified native process); a frame showing no dialog
      // withdraws it. It decides only while it is also newer than the seat's latest hook (arbitrate).
      if (seat && (seat.inventory?.runtime === "codex" || presetPrompt) && this.structuralActivity) {
        const sourceId = presetPrompt ? PRESET_STRUCTURAL_PROMPT_SOURCE : CODEX_STRUCTURAL_PROMPT_SOURCE;
        const prompt = frame && this.codexFrameQualifies(seat, frame.captureStartedAt, frame.pane, presetPrompt ? "if-known" : "required")
          ? presetPrompt ? presetPromptObservation(frame) : codexPromptObservation(frame, paneId) : null;
        if (prompt) {
          seat.structuralPrompt = { freshMs: Date.parse(frame!.checkedAt ?? frame!.observedAt),
            startedMs: Date.parse(frame!.captureStartedAt!), ...(frame!.pane ? { pane: frame!.pane } : {}) };
          this.reportEvidence({ seatNodeId, sessionName: paneId, rung: "needs-input-chrome", sourceId,
            seq, observedAt: prompt.observedAt, needsInput: prompt.needsInput });
        } else if (seat.sources.delete(sourceId)) {
          seat.structuralPrompt = undefined;
          this.arbitrate(seat);
        }
      }
      if (seat) this.consultSelfReport(paneId, seatNodeId, seat);
    }
    return record;
  }

  /** The self-report rung, for a seat whose inventory staffs it. Unread on two sweeps running (no file for this seat,
   *  unknown status), its last report retires, so the rungs below decide. One unread sweep, such as a file read
   *  mid-write, keeps it. */
  private consultSelfReport(paneId: string, seatNodeId: string, seat: SeatLadderState): void {
    if (!this.selfReportReader || !seat.inventory?.rungs.some((r) => r.rung === "self-report")) return;
    if (seat.selfReportReadThisSweep) { seat.selfReportReadThisSweep = false; return; }
    const evd = this.selfReportReader(paneId, seatNodeId);
    seat.selfReportUnread = evd ? 0 : (seat.selfReportUnread ?? 0) + 1;
    // A report read from another file (the verified PID's own file after a name match, say) replaces the earlier file's:
    // its timestamps don't continue that file's, so an older one must still be admitted. One file's own order still holds.
    if (evd && seat.sources.get(CLAUDE_SELF_REPORT_SOURCE)?.latest.sourceFile !== evd.sourceFile) seat.sources.delete(CLAUDE_SELF_REPORT_SOURCE);
    if (evd) this.reportEvidence(evd);
    else if (seat.selfReportUnread >= 2 && seat.sources.delete(CLAUDE_SELF_REPORT_SOURCE)) this.arbitrate(seat);
  }

  /** Whether the seat's confirmed permission prompt is verified now: Claude's request is its prompt (another runtime that
   *  verifies its own requests would read as unverified here, which under-credits its waits: the safe direction); a Codex request
   *  counts only while its pane's latest read shows it. A pane that couldn't be read confirms it as permission_request_unverified,
   *  and an earlier sighting doesn't verify a later unreadable read. */
  private permissionVerified(seat: { permissions: Map<string, { confirmed: boolean; showing: boolean }> }, runtime: string): boolean {
    return runtime === "claude-code" || [...seat.permissions.values()].some(request => request.confirmed && request.showing);
  }

  /** Records the held prompt's change for the activity record (permissionPromptChanged), and the verification it was recorded with. */
  private recordPermissionPrompt(seat: SeatLadderState, confirmed: boolean, runtime: string): void {
    const verified = this.permissionVerified(seat, runtime);
    // An expiry whose record didn't land is owed: it's recorded before the next confirmation, so a new wait never joins
    // the one that expired.
    if (confirmed && seat.expiryOwed) {
      this.permissionPromptChanged?.(seat.sessionName, false, runtime, verified, "expired");
      seat.expiryOwed = false;
    }
    // A clear that only an expiry made (no dialog seen gone, no hook) says so: it isn't the person's answer.
    // The marker is reset only once the record lands: a failed one stays marked, so the next sweep's retry is still recorded
    // as expired, and the debt is settled when it lands.
    const expired = !confirmed && seat.permissionExpired === true;
    try {
      if (expired) this.permissionPromptChanged?.(seat.sessionName, confirmed, runtime, verified, "expired");
      else this.permissionPromptChanged?.(seat.sessionName, confirmed, runtime, verified);
    } catch (error) {
      if (expired) seat.expiryOwed = true;
      throw error;
    }
    if (expired) seat.expiryOwed = false;
    seat.permissionExpired = false;
    seat.permissionVerifiedRecorded = confirmed ? verified : undefined;
  }

  private async pollPermissionPrompt(sessionName: string, canCapture = true): Promise<void> {
    const seatNodeId = this.sessionToSeat.get(sessionName);
    const seat = seatNodeId ? this.ladder.get(seatNodeId) : undefined;
    if (!seat || seat.retired || seat.permissionPolling) return;
    const runtime = seat.inventory?.runtime ?? "codex";
    const claude = runtime === "claude-code";
    const nowMs = this.now().getTime();
    const snapshot = [...seat.permissions].filter(([, request]) =>
      (claude || nowMs - request.sinceMs >= PERMISSION_REQUEST_GRACE_MS) && nowMs >= request.nextCheckMs);
    if (snapshot.length === 0) return;
    const permissionRevision = seat.permissionRevision;
    const occupant = seat.arbitrated.lastSwap;
    const readStartedAt = this.now().toISOString();
    seat.permissionPolling = true;
    try {
      const visible = canCapture && this.permissionPromptReader
        ? await this.permissionPromptReader(sessionName, runtime).catch(() => null)
        : null;
      if (seat.retired || seat.sessionName !== sessionName || seat.arbitrated.lastSwap !== occupant) return;
      if (visible === false && seat.permissionRevision !== permissionRevision) return;
      let updated = false;
      // Claude's own report, read again before anything expires on it: the sweep reads it after this poll.
      let reportRead = false;
      const claudeReportsWaiting = (): boolean => {
        if (!reportRead) { reportRead = true; this.consultSelfReport(sessionName, seatNodeId!, seat); seat.selfReportReadThisSweep = true; }
        return seat.selfReportWaiting === true;
      };
      let expired = false, settled = false;
      for (const [id, request] of snapshot) {
        if (seat.permissions.get(id) !== request) continue;
        // A screen does not identify which Claude actor owns a dialog. With overlapping actors, only a
        // scoped batch or turn boundary can settle their unseen notifications.
        request.seen ||= visible === true && (!claude || seat.permissions.size === 1);
        request.showing = visible === true;
        if (visible === true) request.evidenceMs = this.now().getTime();
        // A dialog showing, or a screen that can't be read, holds it, as for every runtime. A Claude request no dialog was
        // ever attributed to holds through a clear screen too, for a bounded time from its notification or the last dialog
        // seen, and for as long as Claude's own newest report says a dialog owns input.
        const withinLifetime = this.now().getTime() - request.evidenceMs < PERMISSION_UNCONFIRMED_LIFETIME_MS;
        request.confirmed = visible !== false || (claude && !request.seen && (withinLifetime || claudeReportsWaiting()));
        if (claude && !request.confirmed) { if (!request.seen && !withinLifetime) expired = true; else settled = true; }
        request.nextCheckMs = this.now().getTime()
          + (visible === false && this.now().getTime() - request.sinceMs >= 10_000 ? 5_000 : DEFAULT_POLL_INTERVAL_MS);
        if (claude && !request.confirmed) seat.permissions.delete(id);
        updated = true;
      }
      if (!updated) return;
      // Settled by expiry alone (no dialog seen gone): the record says so, unless something else settled one too.
      if (expired && !settled && seat.permissions.size === 0) seat.permissionExpired = true;
      seat.permissionReadStartedAt = readStartedAt;
      this.reportPermissionObservation(seatNodeId!, seat, "needs-input-chrome", this.now().toISOString(),
        !claude && visible === null ? "permission_request_unverified" : "permission_prompt");
    } finally {
      seat.permissionPolling = false;
    }
  }

  /** A native Claude PostToolBatch resolves only this actor's earlier permission notifications. The route checks
   *  the emitting occupant first. Missing actor attribution and unordered timestamps retain the pane/turn fallback. */
  completeClaudeToolBatch(sessionName: string, hookAgentId: string | null, observedAt: string): boolean {
    const seatNodeId = this.sessionToSeat.get(sessionName);
    const seat = seatNodeId ? this.ladder.get(seatNodeId) : undefined;
    if (!seat || seat.retired || seat.inventory?.runtime !== "claude-code") return false;
    const completedAt = Date.parse(observedAt);
    if (!Number.isFinite(completedAt)) return false;
    // A notification may arrive after its completion, including when no request was observed yet.
    seat.claudeToolBatches.set(hookAgentId, Math.max(completedAt, seat.claudeToolBatches.get(hookAgentId) ?? -Infinity));
    let settled = false;
    for (const [id, request] of seat.permissions) {
      if (request.hookAgentId === undefined || request.hookAgentId !== hookAgentId
          || !(Date.parse(request.observedAt) < completedAt)) continue;
      seat.permissions.delete(id);
      settled = true;
    }
    if (!settled) return false;
    seat.permissionRevision++;
    this.reportPermissionObservation(seatNodeId!, seat, "lifecycle-hooks", observedAt, "permission_prompt");
    return true;
  }

  /** Whether this occupant's actor already completed a strictly later batch. Equal timestamps do not establish order. */
  hasLaterClaudeToolBatch(sessionName: string, hookAgentId: string | null | undefined, observedAt: string): boolean {
    if (hookAgentId === undefined) return false;
    const seatNodeId = this.sessionToSeat.get(sessionName);
    const seat = seatNodeId ? this.ladder.get(seatNodeId) : undefined;
    if (!seat || seat.retired || seat.inventory?.runtime !== "claude-code") return false;
    const completedAt = seat.claudeToolBatches.get(hookAgentId);
    return completedAt !== undefined && Date.parse(observedAt) < completedAt;
  }

  private reportPermissionObservation(seatNodeId: string, seat: SeatLadderState, rung: EvidenceRungId,
    observedAt: string, reason: string): void {
    const runtime = seat.inventory?.runtime ?? "codex";
    seat.permissionEvidence = { rung, observedAt };
    const count = [...seat.permissions.values()].filter(request => request.confirmed).length;
    if (runtime === "claude-code" && count === 0) {
      for (const source of seat.sources.values()) {
        if (source.latest.permissionRequest) source.latest = { ...source.latest, needsInput: undefined };
      }
    }
    const sourceId = `${runtime}:permission-prompt`;
    this.reportEvidence({ seatNodeId, sessionName: seat.sessionName, rung, sourceId,
      seq: (seat.sources.get(sourceId)?.latest.seq ?? 0) + 1, observedAt,
      needsInput: { count, reason: count ? reason : null } });
  }

  /**
   * Return the latest stored observation for a seat, or null when no
   * observation has been recorded yet (e.g. service hasn't polled this
   * seat). Distinct from `isActiveWithinWindow: false`.
   */
  getSeatActivity(paneId: string): SeatActivity | null {
    return this.latestByPaneId.get(paneId) ?? null;
  }

  /** Retire a session's observation and oracle evidence (used on seat teardown).
   *  Keep the durable seat's state/seq so readers and waiters see it become unknown. */
  forgetSeat(paneId: string): void {
    this.latestByPaneId.delete(paneId);
    this.samplerSeqBySession.delete(paneId);
    const seatNodeId = this.sessionToSeat.get(paneId);
    this.sessionToSeat.delete(paneId);
    const seat = seatNodeId ? this.ladder.get(seatNodeId) : undefined;
    // An old session's teardown must never erase its successor's evidence.
    if (!seat || seat.sessionName !== paneId) return;
    seat.retired = true;
    seat.sources.clear();
    seat.permissions.clear();
    seat.claudeToolBatches.clear();
    // The occupant's own report and expiry state don't pass to the next one.
    seat.selfReportWaiting = undefined;
    seat.permissionExpired = false;
    seat.expiryOwed = false;
    seat.selfReportReadThisSweep = false;
    seat.permissionEvidence = null;
    seat.usageLimit = null;
    seat.lastWorkAt = null;
    seat.usageLimitRestored = false;
    seat.pendingIdle = null;
    seat.contradictionSinceMs = null;
    seat.hooksContradicted = false;
    seat.promotion.clear();
    seat.trust.clear();
    seat.inventory = null;
    this.arbitrate(seat);
  }

  /**
   * Slice 15 — refresh observations for every running tmux-bound seat.
   * Drives the per-tick cadence from `start(intervalMs, db)`; callers
   * can also invoke directly for tests or one-shot refresh.
   */
  async pollAllRunningTmuxSeats(db: Database.Database): Promise<void> {
    // SINGLE-FLIGHT and HELD until the reads settle: a new sweep never starts while one is in flight,
    // so a slowed/stuck tmux can never accumulate overlapping whole-fleet window-activity sweeps — at
    // most one sweep's worth is ever in flight. This suppresses OVERLAP only; a non-overlapping tick
    // runs unchanged, so cadence and activity-freshness semantics are untouched.
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      const rows = db.prepare(`
        SELECT s.session_name as session_name, n.id as node_id, n.runtime as runtime,
          COALESCE(b.attachment_type, 'tmux') as attachment_type, ${sessionCommunityHarnessSelect(db)} as community_harness,
          ${sessionCommunityRunnerSelect(db)} as community_runner, ${sessionActivityHooksSelect(db)} as community_hooks
        FROM nodes n
        JOIN sessions s ON s.node_id = n.id
          AND s.id = (SELECT s2.id FROM sessions s2 WHERE s2.node_id = n.id ORDER BY s2.id DESC LIMIT 1)
        LEFT JOIN bindings b ON b.node_id = n.id
        WHERE s.status = 'running'
          AND s.session_name IS NOT NULL
      `).all() as Array<{ session_name: string; node_id: string; runtime: string | null; attachment_type: string; community_harness: string | null;
        community_runner: number | null; community_hooks: string | null }>;
      const tmuxRows = rows.filter((r) => r.attachment_type === "tmux");
      const liveTmux = new Set(tmuxRows.map((r) => r.session_name));
      for (const pane of this.latestByPaneId.keys()) {
        if (!liveTmux.has(pane)) this.latestByPaneId.delete(pane);
      }

      // Retire bindings as well as terminal observations: hook-only seats may
      // have oracle evidence without ever producing a sampler observation.
      // Running non-tmux seats retain their hook evidence; only sampling is tmux-only.
      const live = new Set(rows.map((r) => r.session_name));
      const observed = new Set([...this.latestByPaneId.keys(), ...this.sessionToSeat.keys()]);
      for (const pane of observed) {
        if (!live.has(pane)) this.forgetSeat(pane);
      }

      // S19: every running tmux seat gets a ladder binding; undeclared seats are
      // auto-declared from their runtime's inventory (claude authoritative standing,
      // codex hooks-at-trial, generic sampling floor) — production-complete without
      // touching the launch machinery.
      const identities = new SeatIdentityStore(db);
      for (const r of tmuxRows) {
        const known = this.ladder.get(r.node_id);
        const inventory = runtimeRungInventory(r.runtime, r.community_harness, recordedRunner(r.community_runner),
          recordedActivityHooks(r.community_hooks));
        // A replacement occupant can keep the seat's session name; its own recorded app selection (or none) decides.
        // A plain, a declared-hooks and a runner launch of the same app read differently, so a change between them
        // (or in the declared hooks) re-declares too.
        const communityHarnessChanged = !!known && communityKind(known.inventory) !== communityKind(inventory);
        if (!known || known.inventory === null || known.sessionName !== r.session_name || communityHarnessChanged) {
          this.declareRungInventory({ seatNodeId: r.node_id, sessionName: r.session_name }, inventory);
          this.restoreDurableHook({ seatNodeId: r.node_id, sessionName: r.session_name }, inventory, r.runtime);
        }
        // Once per current occupant, whichever path declared its inventory (a hook can arrive before the first sweep).
        this.restoreUsageLimit({ seatNodeId: r.node_id, sessionName: r.session_name }, r.runtime);
        if (r.runtime === "codex" || inventory.activityHooks) {
          // The occupant as OpenRig records it, from the identity reconciler's last verdict for this session: the
          // binding's pane it checked, and the pane process it verified as this session's Codex there. It follows
          // OpenRig's own in-place restart. No verdict (or a defensive read of a store without one) leaves both unknown.
          // A community seat's process is never verified, so for a declared-hooks seat only its pane is known.
          const verdict = identities.getForNode(r.node_id);
          const current = verdict?.sessionName === r.session_name ? verdict : null;
          this.recordCodexOccupant(r.node_id, { paneId: current?.evidence.registeredPane ?? null,
            pid: current?.verdict === "verified" && current.evidence.registeredPane ? current.evidence.observedPanePid ?? null : null });
        }
      }

      // One tmux call reads every session's window activity for this tick; only with no batch at all does each seat
      // fall back to its own read, as before.
      let batch: Map<string, number> | null = null;
      if (tmuxRows.length > 0 && this.tmux.readAllSessionWindowActivity) {
        try { batch = await this.tmux.readAllSessionWindowActivity(); } catch { batch = null; }
      }
      // Best-effort: a single seat's failure does not crash the loop.
      await Promise.all(rows.map(async (r) => {
        try {
          if (r.attachment_type === "tmux") await this.observeSeat(r.session_name, undefined, batch);
          else await this.pollPermissionPrompt(r.session_name, false);
        } catch { /* swallow */ }
      }));
    } finally {
      this.sweeping = false;
    }
  }

  private timer: ReturnType<typeof setInterval> | null = null;
  private pollDb: Database.Database | null = null;

  /**
   * Start the scheduler. Polls every running tmux-bound seat once per
   * `intervalMs`. Idempotent — calling twice is a no-op.
   */
  start(db: Database.Database, intervalMs: number = DEFAULT_POLL_INTERVAL_MS): void {
    if (this.timer) return;
    this.pollDb = db;
    this.pollIntervalMs = intervalMs;
    this.samplingAuthorityWindowMs = Math.max(SAMPLING_AUTHORITY_WINDOW_MS, intervalMs * 3);
    this.timer = setInterval(() => {
      void this.pollAllRunningTmuxSeats(db).catch((error) => {
        console.error("[seat-activity] poll failed", error);
      });
    }, intervalMs);
    if (this.timer && typeof this.timer === "object" && "unref" in this.timer) {
      (this.timer as NodeJS.Timeout).unref();
    }
  }

  /** The cadence the running scheduler polls at, or null when it isn't running. */
  runningIntervalMs(): number | null {
    return this.timer ? this.pollIntervalMs : null;
  }

  /** Move the running scheduler to a new cadence (daemon.seat_poll_interval_ms changed while the daemon runs), with the
   *  sampling authority window that goes with it. The next poll comes one new interval after the change. A sweep already
   *  running finishes, and the single-flight guard skips any tick that comes due before it does, so an old and a new
   *  sweep never overlap. Nothing happens when the scheduler isn't running or the cadence is unchanged. */
  setPollIntervalMs(intervalMs: number): void {
    if (!this.timer || !this.pollDb || intervalMs === this.pollIntervalMs) return;
    this.stop();
    this.start(this.pollDb, intervalMs);
  }

  /** Stop the scheduler. Safe to call before start or multiple times. */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  // ── S19 (OPR.0.5.5.19): the ranked evidence ladder above the sampler ──
  // The non-inference contract is UNCHANGED: nothing below reads queue/assignment
  // state; the parked join lives in the parked-query surface, never here.

  private readonly ladder = new Map<string, SeatLadderState>();
  private readonly sessionToSeat = new Map<string, string>();
  private readonly healthListeners: Array<(event: RungHealthEvent) => void> = [];
  private readonly samplerSeqBySession = new Map<string, number>();

  /** An adapter (or an occupant swap) declares which rungs this seat's sources staff.
   *  The binding ties the durable seat nodeId to its current pane/session name so the
   *  internal sampler can feed the window-sampling rung for this seat. */
  declareRungInventory(
    binding: { seatNodeId: string; sessionName: string },
    inventory: AdapterRungInventory,
  ): void {
    const prior = this.ladder.get(binding.seatNodeId);
    if (prior && prior.sessionName !== binding.sessionName) this.forgetSeat(prior.sessionName);
    const seat = this.seatLadder(binding.seatNodeId, binding.sessionName);
    seat.sessionName = binding.sessionName;
    seat.retired = false;
    this.sessionToSeat.set(binding.sessionName, binding.seatNodeId);
    seat.inventory = inventory;
    seat.inventorySinceMs = this.now().getTime();
    // #2515: a new inventory is a new occupant boundary, so the copied prompt evidence from before it goes too.
    seat.sources.delete(CODEX_STRUCTURAL_PROMPT_SOURCE);
    seat.sources.delete(PRESET_STRUCTURAL_PROMPT_SOURCE);
    seat.structuralPrompt = undefined;
    seat.trust.clear();
    seat.hooksContradicted = false;
    for (const decl of inventory.rungs) seat.trust.set(decl.rung, decl.initialTrust);
    seat.promotion.clear();
    this.arbitrate(seat);
  }

  /** A Codex seat's occupant as OpenRig records it (#2515): its binding's pane and its verified pane process, or null
   *  where unknown. The sweep refreshes it every tick; the next arbitration applies it. */
  recordCodexOccupant(seatNodeId: string, occupant: { paneId: string | null; pid: number | null }): void {
    const seat = this.ladder.get(seatNodeId);
    if (seat) seat.occupant = occupant;
  }

  /** Adapters push rung evidence (hooks, self-report, chrome, sampling). Per-source
   *  monotonic seq: stale or reordered reports are dropped — a late lower-seq event
   *  never revives an idle seat (the SubagentStop class at the service layer). */
  reportEvidence(evidence: ActivityEvidence): void {
    const seat = this.seatLadder(evidence.seatNodeId, evidence.sessionName);
    if (seat.retired || seat.sessionName !== evidence.sessionName) return;
    this.sessionToSeat.set(evidence.sessionName, evidence.seatNodeId);
    const prior = seat.sources.get(evidence.sourceId);
    if (prior && evidence.seq <= prior.latest.seq) return; // stale/reordered — dropped
    if (evidence.sourceId === CLAUDE_SELF_REPORT_SOURCE) seat.selfReportWaiting = (evidence.needsInput?.count ?? 0) > 0;
    // Hook posts can arrive out of their own order (the seq above is arrival order): an older boundary arriving later is
    // dropped. That's any post from a durable source, and a working or idle post from any hook source (a declared-hooks
    // preset's included), so a late Stop can't make a seat mid-turn read idle. An attention post (a prompt, a usage limit)
    // keeps its own ordering below.
    if (prior && (this.durableBoundaries(seat, evidence.rung) || (evidence.rung === "lifecycle-hooks"
        && (evidence.activity === "working" || evidence.activity === "idle-at-prompt")))
        && [prior.latest, prior.latestActivity].some((newer) => newer
          && hookPrecedes({ eventAt: evidence.observedAt, sourceSequence: evidence.sourceSequence },
            { eventAt: newer.observedAt, sourceSequence: newer.sourceSequence }))) return;
    const runtime = seat.inventory?.runtime ?? "codex";
    const claude = runtime === "claude-code";
    const wasConfirmed = seat.arbitrated.needsInput.count > 0;
    if (evidence.permissionRequest) {
      const request = evidence.permissionRequest;
      if (claude && this.hasLaterClaudeToolBatch(evidence.sessionName, request.hookAgentId, evidence.observedAt)) return;
      const previousRequest = seat.permissions.get(request.id);
      // Relay posts can arrive out of order. Keep the newer actor request so an older batch cannot settle it.
      if (claude && previousRequest && Date.parse(evidence.observedAt) < Date.parse(previousRequest.observedAt)) return;
      seat.permissionRevision++;
      if (claude || !seat.permissions.has(request.id)) {
        seat.permissions.set(request.id, { sinceMs: this.now().getTime(), evidenceMs: this.now().getTime(), observedAt: evidence.observedAt,
          hookAgentId: request.hookAgentId, confirmed: claude, seen: false, showing: false, nextCheckMs: 0 });
      }
    } else if ((evidence.rung === "lifecycle-hooks" && (evidence.activity === "idle-at-prompt" || evidence.permissionResolved
        || (claude && evidence.needsInput?.count && evidence.needsInput.reason !== "permission_prompt")))
        || (claude && seat.permissions.size === 0 && evidence.needsInput?.count && evidence.needsInput.reason !== "permission_prompt")) {
      seat.permissions.clear();
      seat.permissionEvidence = null;
      seat.sources.delete(`${runtime}:permission-prompt`);
    }
    // A typed usage limit holds until a strictly newer turn starts: a working boundary from the hooks or the seat's own
    // status. An idle prompt, a redraw or the limit's own menu is not a new turn. The rule holds in either arrival order:
    // a limit older than a working boundary already seen never arms (relay posts can arrive out of order).
    // Of two readable limits the newer one holds, so a late-arriving older report can't replace it (and a working boundary
    // between them can't then end it); an unread placeholder from a restart gives way to any real one.
    if (evidence.usageLimit) {
      const held = seat.usageLimit;
      const older = held !== null && !held.unread && Date.parse(evidence.observedAt) < Date.parse(held.observedAt);
      if (!this.newerWorkSeen(seat, evidence.observedAt) && !older) {
        seat.usageLimit = { rung: evidence.rung, observedAt: evidence.observedAt, resetsAt: evidence.usageLimit.resetsAt };
      }
    } else if (evidence.activity === "working" && (evidence.rung === "lifecycle-hooks" || evidence.rung === "self-report")) {
      if (!seat.lastWorkAt || Date.parse(evidence.observedAt) > Date.parse(seat.lastWorkAt)) seat.lastWorkAt = evidence.observedAt;
      if (seat.usageLimit && Date.parse(evidence.observedAt) > Date.parse(seat.usageLimit.observedAt)) seat.usageLimit = null;
    }
    seat.sources.set(evidence.sourceId, {
      latest: evidence,
      latestActivity: evidence.activity !== undefined ? evidence : prior?.latestActivity ?? null,
    });
    this.measureTrialAgreement(seat, evidence);
    this.arbitrate(seat);
    // Recording another pending request must not hide an already confirmed
    // outstanding prompt in the persisted activity consumer.
    if (wasConfirmed && (evidence.permissionRequest || (claude && seat.permissions.size > 0 && evidence.rung === "lifecycle-hooks"
        && evidence.activity === "working" && !evidence.permissionResolved))
        && seat.arbitrated.needsInput.count > 0) {
      this.recordPermissionPrompt(seat, true, runtime);
    }
    if (claude && evidence.permissionRequest) void this.pollPermissionPrompt(seat.sessionName).catch(() => {});
  }

  /** A person attested that the prompt this seat waited on is gone (`clear-attention --reason`): settle it here as a
   *  resolving hook does, so the oracle, the wake ladder and the inventory agree with the cleared hook. A new permission
   *  hook starts a new request, and each send still reads the pane. */
  settlePermissionPrompt(sessionName: string): void {
    const seatNodeId = this.sessionToSeat.get(sessionName);
    const seat = seatNodeId ? this.ladder.get(seatNodeId) : undefined;
    if (!seat || seat.retired) return;
    seat.permissions.clear();
    seat.permissionEvidence = null;
    seat.sources.delete(`${seat.inventory?.runtime ?? "codex"}:permission-prompt`);
    for (const source of seat.sources.values()) {
      if (source.latest.needsInput?.count) source.latest = { ...source.latest, needsInput: undefined };
    }
    this.arbitrate(seat);
  }

  /** A handover/generation swap: its OWN visible event, never an activity transition.
   *  Evidence, debounce, contradiction and promotion state are cleared; every known
   *  rung's trust drops to `absent` until the successor's adapter RE-DECLARES its
   *  inventory (AM-1 corollary: a successor never inherits rung authority). */
  declareOccupantSwap(seatNodeId: string, generation: string): void {
    const seat = this.ladder.get(seatNodeId);
    if (!seat) return;
    seat.sources.clear();
    seat.permissions.clear();
    seat.claudeToolBatches.clear();
    // The occupant's own report and expiry state don't pass to the next one.
    seat.selfReportWaiting = undefined;
    seat.permissionExpired = false;
    seat.expiryOwed = false;
    seat.selfReportReadThisSweep = false;
    seat.permissionEvidence = null;
    seat.usageLimit = null;
    seat.lastWorkAt = null;
    seat.pendingIdle = null;
    seat.contradictionSinceMs = null;
    seat.hooksContradicted = false;
    seat.promotion.clear();
    for (const rung of seat.trust.keys()) seat.trust.set(rung, "absent");
    seat.inventory = null;
    const at = this.now().toISOString();
    seat.arbitrated = {
      ...seat.arbitrated,
      activity: "unknown",
      needsInput: { count: 0, reason: null },
      needsInputEvidence: null,
      backgroundWork: null, // a new occupant never inherits the old one's shell
      usageLimit: null, // nor the old one's usage limit
      decidedBy: null,
      seq: seat.arbitrated.seq + 1, // the swap IS a visible event
      changedAt: at,
      rungs: this.rungsView(seat),
      lastSwap: { generation, at },
    };
    this.resolveWaiters(seat);
    this.emitActivityChanged(seat); // the swap is a visible push too
  }

  /** Whether this seat currently has a DECLARED rung inventory (a swap clears it —
   *  the successor must re-declare before its rungs regain any trust). When supplied,
   *  sessionName also verifies the inventory belongs to that current session. */
  hasRungInventory(seatNodeId: string, sessionName?: string): boolean {
    const seat = this.ladder.get(seatNodeId);
    return seat?.inventory != null && (sessionName === undefined || seat.sessionName === sessionName);
  }

  /** Resolve by CURRENT session name (projection convenience) — state itself stays
   *  keyed by the durable seat nodeId. */
  getSeatStateBySession(sessionName: string): ArbitratedSeatState | null {
    const seatNodeId = this.sessionToSeat.get(sessionName);
    return seatNodeId ? this.getSeatState(seatNodeId) : null;
  }

  /** The arbitrated, seat-keyed state every surface renders from. */
  getSeatState(seatNodeId: string): ArbitratedSeatState | null {
    const seat = this.ladder.get(seatNodeId);
    if (!seat) return null;
    this.arbitrate(seat); // lazy re-evaluation picks up time-based expiry/caps
    return seat.arbitrated;
  }

  /** Whether a Claude dialog owns this seat's input now (a settings panel, a picker), by the seat's own current-process
   *  report (Claude's `waiting`), read afresh through the self-report rung's reader, for the send gate. Only positive
   *  evidence holds: the report is bound to the current process (readClaudeSelfReportEvidence), its rung is trusted, it is
   *  newer than the seat's latest hook, and no usage limit is held (Claude's status also reads `waiting` at the limit's
   *  own menu). Anything unread, older or untrusted is false, so an unknown seat still takes the delivery. */
  claudeDialogOwnsInput(seatNodeId: string, sessionName: string): boolean {
    try {
      const seat = this.ladder.get(seatNodeId);
      if (!seat || seat.retired || seat.inventory?.runtime !== "claude-code" || !this.selfReportReader) return false;
      if (!seat.inventory.rungs.some((r) => r.rung === "self-report") || this.rungTrust(seat, "self-report") !== "authoritative") return false;
      const report = this.selfReportReader(sessionName, seatNodeId);
      if (!report || (report.needsInput?.count ?? 0) <= 0) return false;
      this.arbitrate(seat);
      if (seat.arbitrated.usageLimit) return false;
      const reported = Date.parse(report.observedAt);
      const hook = this.latestByRung(seat, "lifecycle-hooks");
      if (hook && !(reported > Date.parse(hook.observedAt ?? ""))) return false;
      // A newer screen read that finds nothing asked (a permission prompt seen to clear, say) outranks it, as it does in the
      // arbiter. A dialog reported after that read still holds.
      const chrome = this.latestByRung(seat, "needs-input-chrome");
      if (chrome?.needsInput && (chrome.needsInput.count ?? 0) === 0 && !(reported > Date.parse(chrome.observedAt ?? ""))) return false;
      return true;
    } catch { return false; }
  }

  /** This oracle's pane check of a Codex seat's hook-raised permission requests, for the readers that would otherwise
   *  hold the raw request hook until the turn's next hook (the wake ladder, the send gate). "blocked" while a request is
   *  on screen or its pane can't be read; "unknown" until a read lands at least the grace after `raisedAt`, the latest
   *  request hook (a same-turn request keeps its earlier entry); then "clear" when that read found no prompt, and came
   *  after `after` when given. Null when no request is tracked: the caller keeps its own hook reading. */
  codexPermissionState(seatNodeId: string, raisedAt?: string | null, after?: string): "blocked" | "clear" | "unknown" | null {
    const seat = this.ladder.get(seatNodeId);
    if (!seat || seat.retired || (seat.inventory?.runtime ?? "codex") !== "codex" || seat.permissions.size === 0) return null;
    const requests = [...seat.permissions.values()];
    if (requests.some(request => request.confirmed)) return "blocked";
    // When the last read's capture began: a refusal or request during a slow capture comes after what it saw.
    const readAt = Date.parse(seat.permissionReadStartedAt ?? "");
    const raised = Date.parse(raisedAt ?? "");
    if (requests.some(request => request.nextCheckMs === 0) || !Number.isFinite(readAt)
        || (Number.isFinite(raised) && readAt < raised + PERMISSION_REQUEST_GRACE_MS)) return "unknown";
    return after !== undefined && !(readAt > Date.parse(after)) ? "unknown" : "clear";
  }

  /** Wait-after-seq read primitive (T1 seam, exposed not consumed here): resolves when
   *  the arbitrated seq passes `afterSeq` (a fast pass-through transition still
   *  satisfies the wait — the lost-wakeup guard). Timeout resolves null, never throws. */
  waitForSeatState(
    seatNodeId: string,
    opts: { afterSeq: number; timeoutMs: number },
  ): Promise<ArbitratedSeatState | null> {
    const seat = this.ladder.get(seatNodeId);
    if (!seat) return Promise.resolve(null);
    if (seat.arbitrated.seq > opts.afterSeq) return Promise.resolve(seat.arbitrated);
    return new Promise((resolve) => {
      const waiter: SeatWaiter = {
        afterSeq: opts.afterSeq,
        resolve,
        timer: setTimeout(() => {
          seat.waiters = seat.waiters.filter((w) => w !== waiter);
          resolve(null);
        }, opts.timeoutMs),
      };
      if (typeof waiter.timer === "object" && "unref" in waiter.timer) waiter.timer.unref();
      seat.waiters.push(waiter);
    });
  }

  /** Rung-health transitions (AM-1): degradations and promotions are VISIBLE, never silent. */
  onRungHealth(listener: (event: RungHealthEvent) => void): void {
    this.healthListeners.push(listener);
  }

  private seatLadder(seatNodeId: string, sessionName: string): SeatLadderState {
    let seat = this.ladder.get(seatNodeId);
    if (!seat) {
      seat = {
        sessionName,
        retired: false,
        inventory: null,
        inventorySinceMs: this.now().getTime(),
        sources: new Map(),
        permissions: new Map(),
        claudeToolBatches: new Map(),
        permissionRevision: 0,
        permissionPolling: false,
        permissionEvidence: null,
        usageLimit: null,
        lastWorkAt: null,
        usageLimitRestored: false,
        trust: new Map(),
        promotion: new Map(),
        contradictionSinceMs: null,
        pendingIdle: null,
        waiters: [],
        arbitrated: {
          seatNodeId,
          activity: "unknown",
          needsInput: { count: 0, reason: null },
          needsInputEvidence: null,
          backgroundWork: null,
          usageLimit: null,
          decidedBy: null,
          seq: 0,
          changedAt: this.now().toISOString(),
          rungs: [],
          lastSwap: null,
        },
      };
      this.ladder.set(seatNodeId, seat);
    }
    return seat;
  }

  /** Trust for a rung: declared trust when an inventory exists; without a declaration
   *  the generic tmux floor (window-sampling) is authoritative and everything else is
   *  identity-only — partial-coverage honesty by default. */
  private rungTrust(seat: SeatLadderState, rung: EvidenceRungId): RungTrust {
    const declared = seat.trust.get(rung);
    if (declared) return declared;
    if (seat.inventory) return "absent"; // declared inventory, undeclared rung
    return rung === "window-sampling" ? "authoritative" : "identity-only";
  }

  /** Latest evidence for a rung. kind "activity" returns the newest ACTIVITY-BEARING
   *  evidence — a needs-input-only event from the same source (e.g. PermissionRequest
   *  mid-turn) must not erase what the source last said about working/idle. */
  private latestByRung(
    seat: SeatLadderState,
    rung: EvidenceRungId,
    kind: "any" | "activity" = "any",
  ): ActivityEvidence | null {
    let best: ActivityEvidence | null = null;
    for (const entry of seat.sources.values()) {
      const evd = kind === "activity" ? entry.latestActivity : entry.latest;
      if (!evd || evd.rung !== rung) continue;
      if (!best || evd.seq > best.seq) best = evd;
    }
    return best;
  }

  /** AM-2: a TRIAL rung's evidence is measured against the current authoritative
   *  CANDIDATE value (raw ladder decision, pre-debounce) — evidence against evidence,
   *  never against the debounced display. Enough agreements over at least the minimum
   *  window promote the rung to authoritative, visibly.
   *
   *  Agreements are counted per relay route, because one event can be posted by more than one route; one route must
   *  reach the bar on its own, over its own window. A disagreement from any route resets every route's run. */
  private measureTrialAgreement(seat: SeatLadderState, evidence: ActivityEvidence): void {
    if (evidence.activity === undefined) return;
    if (this.rungTrust(seat, evidence.rung) !== "trial") return;
    const authority = this.rawCandidate(seat, { excludeRung: evidence.rung });
    if (!authority || authority.activity === undefined) return;
    const routes = seat.promotion.get(evidence.rung) ?? new Map<EvidenceRoute | "untagged", PromotionRun>();
    if (authority.activity !== evidence.activity) {
      seat.promotion.delete(evidence.rung); // agreement must be consecutive within the measured window, on every route
      return;
    }
    const route = evidence.route ?? "untagged";
    const entry = routes.get(route) ?? { agreements: 0, firstAgreementAtMs: null };
    entry.agreements += 1;
    if (entry.firstAgreementAtMs === null) entry.firstAgreementAtMs = this.now().getTime();
    const spanMs = this.now().getTime() - entry.firstAgreementAtMs;
    if (entry.agreements >= RUNG_PROMOTION_AGREEMENT_COUNT && spanMs >= RUNG_PROMOTION_MIN_WINDOW_MS) {
      seat.trust.set(evidence.rung, "authoritative");
      this.emitRungHealth(seat, evidence.rung, evidence.sourceId, "trial", "authoritative",
        `promoted: ${entry.agreements} agreeing observations over ${Math.round(spanMs / 60000)}min (threshold ${RUNG_PROMOTION_AGREEMENT_COUNT} over ${Math.round(RUNG_PROMOTION_MIN_WINDOW_MS / 60000)}min)`);
      seat.promotion.delete(evidence.rung);
      return;
    }
    routes.set(route, entry);
    seat.promotion.set(evidence.rung, routes);
  }

  /** The raw ladder decision for working/idle: highest authoritative rung with usable,
   *  in-window evidence. Hook evidence is TIME-BOUNDED (the one rung that does not
   *  self-date its lifecycle) — expired hook evidence falls through, never errors. */
  private rawCandidate(seat: SeatLadderState, opts: { excludeRung?: EvidenceRungId } = {}): ActivityEvidence | null {
    const nowMs = this.now().getTime();
    for (const rung of EVIDENCE_RUNG_RANK) {
      if (rung === opts.excludeRung) continue;
      const trust = this.rungTrust(seat, rung);
      if (trust !== "authoritative" && trust !== "positive-only") continue;
      const evd = this.latestByRung(seat, rung, "activity");
      if (!evd || evd.activity === undefined) continue;
      if (rung === "window-sampling" && nowMs - Date.parse(evd.observedAt) > this.samplingAuthorityWindowMs) continue;
      // A working frame only overrides the quiet window while its proof is fresh, even if polling stops.
      if (rung === "window-sampling" && evd.sourceId === "codex:working-frame-fallback"
          && nowMs - Date.parse(evd.observedAt) >= DEFAULT_STRUCTURAL_STALE_MS) return { ...evd, activity: "idle-at-prompt" };
      // A positive-only rung answers only "working"; its silence leaves the state to the rungs below, or unknown.
      if (trust === "positive-only" && evd.activity !== "working") continue;
      // A durable rung's idle or attention boundary holds; a bare working boundary still expires, then falls to the
      // rungs below, so a turn whose end was lost can't read working forever.
      // A runner's counted working beat lasts its own livenessSeconds instead (the runner contract §4).
      if (rung === "lifecycle-hooks" && !(this.durableBoundaries(seat, rung) && (evd.activity !== "working"
          || (this.latestByRung(seat, rung)?.needsInput?.count ?? 0) > 0))
          && nowMs - Date.parse(evd.observedAt) > (evd.activity === "working" && evd.workingLivenessSeconds
            ? evd.workingLivenessSeconds * 1000 : HOOK_AUTHORITY_WINDOW_MS)) continue;
      // An idle boundary whose source promised to keep reporting holds for two reports. A source that goes quiet (a runner
      // killed or out of memory) stops reading idle, but only when nothing is waiting on a person: attention holds.
      if (rung === "lifecycle-hooks" && evd.activity === "idle-at-prompt" && evd.livenessSeconds
          && (this.latestByRung(seat, rung)?.needsInput?.count ?? 0) === 0
          && nowMs - Date.parse(evd.observedAt) > 2 * 1000 * evd.livenessSeconds) continue;
      return evd;
    }
    return null;
  }

  /** A runner seat declared with no hook evidence (after a daemon restart) takes its last recorded hook, so an idle seat
   *  that posts nothing still reads idle. Its seq is 0: any live hook outranks it. The seat's own runtime reads the
   *  record, as its live hooks are read: a community runner's inventory names no runtime of its own. */
  private restoreDurableHook(seat: { seatNodeId: string; sessionName: string }, inventory: AdapterRungInventory,
    seatRuntime: string | null): void {
    if (!this.restoreHookEvidence || !inventory.rungs.some((r) => r.rung === "lifecycle-hooks" && r.durableBoundaries)) return;
    const ladder = this.ladder.get(seat.seatNodeId);
    if (!ladder || this.latestByRung(ladder, "lifecycle-hooks")) return;
    let evidence: ActivityEvidence | null = null;
    try { evidence = this.restoreHookEvidence(seat, seatRuntime ?? inventory.runtime); } catch { evidence = null; }
    if (evidence && evidence.seatNodeId === seat.seatNodeId && evidence.sessionName === seat.sessionName
        && evidence.rung === "lifecycle-hooks") this.reportEvidence({ ...evidence, seq: 0 });
  }

  /** After a daemon restart, a typed usage limit still in force holds again, as it did live. It's read once per seat,
   *  whichever path declared its inventory, and held directly unless a strictly newer working boundary was already seen. A
   *  store that can't be read, or a limit whose occupant can't be shown, leaves the seat unknown until a newer turn, never
   *  working on an older report. Only Claude and Codex seats post a typed limit, and only they have a newer turn or a
   *  banner to end that hold, so no other seat reads the store for one. */
  private restoreUsageLimit(seat: { seatNodeId: string; sessionName: string }, seatRuntime: string | null): void {
    const ladder = this.ladder.get(seat.seatNodeId);
    if (!this.restoreUsageLimitEvidence || (seatRuntime !== "claude-code" && seatRuntime !== "codex") || !ladder
        || ladder.retired || ladder.sessionName !== seat.sessionName || ladder.usageLimitRestored) return;
    ladder.usageLimitRestored = true;
    if (ladder.usageLimit) return; // a live limit already arrived
    let evidence: ActivityEvidence | null;
    try {
      evidence = this.restoreUsageLimitEvidence(seat, seatRuntime);
    } catch {
      ladder.usageLimit = { rung: "lifecycle-hooks", observedAt: this.now().toISOString(), resetsAt: null, unread: true };
      this.arbitrate(ladder);
      return;
    }
    if (!evidence?.usageLimit || evidence.seatNodeId !== seat.seatNodeId || evidence.sessionName !== seat.sessionName) return;
    // Held directly, as a live limit is, unless a strictly newer working boundary has already been seen; a newer idle hook
    // isn't recovery. (Reporting it as seq-0 hook evidence would be dropped behind any live hook.)
    if (this.newerWorkSeen(ladder, evidence.observedAt)) return;
    ladder.usageLimit = { rung: evidence.rung, observedAt: evidence.observedAt, resetsAt: evidence.usageLimit.resetsAt };
    this.arbitrate(ladder);
  }

  /** Whether the seat has already accepted a working boundary (hooks or its own status) strictly newer than `at`. */
  private newerWorkSeen(seat: SeatLadderState, at: string): boolean {
    return seat.lastWorkAt !== null && Date.parse(seat.lastWorkAt) > Date.parse(at);
  }

  /** A typed usage limit read outside the hook relay (Codex's banner, which the pane shows), held as a hook-rung limit is:
   *  the seat reads unknown with the limit until a strictly newer turn starts. A seat already holding one keeps it: the
   *  same limit is still showing. */
  holdUsageLimit(sessionName: string, limit: { rung: EvidenceRungId; observedAt: string; resetsAt: string | null }): void {
    const seatNodeId = this.sessionToSeat.get(sessionName);
    const seat = seatNodeId ? this.ladder.get(seatNodeId) : undefined;
    if (!seat || seat.retired || seat.sessionName !== sessionName || (seat.usageLimit && !seat.usageLimit.unread)) return;
    seat.usageLimit = { rung: limit.rung, observedAt: limit.observedAt, resetsAt: limit.resetsAt };
    this.arbitrate(seat);
  }

  /** A strictly newer observation that the limit is gone (Codex's banner no longer showing) ends the hold. */
  releaseUsageLimit(sessionName: string, observedAt: string): void {
    const seatNodeId = this.sessionToSeat.get(sessionName);
    const seat = seatNodeId ? this.ladder.get(seatNodeId) : undefined;
    if (!seat || seat.retired || seat.sessionName !== sessionName || !seat.usageLimit
        || !(Date.parse(observedAt) > Date.parse(seat.usageLimit.observedAt))) return;
    seat.usageLimit = null;
    this.arbitrate(seat);
  }

  /** Whether the seat's declared inventory says this rung's last boundary holds until the next one. */
  private durableBoundaries(seat: SeatLadderState, rung: EvidenceRungId): boolean {
    return seat.inventory?.rungs.some((r) => r.rung === rung && r.durableBoundaries === true) ?? false;
  }

  private emitRungHealth(
    seat: SeatLadderState,
    rung: EvidenceRungId,
    sourceId: string,
    from: RungTrust,
    to: RungTrust,
    reason: string,
  ): void {
    const event: RungHealthEvent = {
      seatNodeId: seat.arbitrated.seatNodeId,
      rung,
      sourceId,
      from,
      to,
      reason,
      at: this.now().toISOString(),
    };
    for (const listener of this.healthListeners) listener(event);
    this.eventBus?.emit({ type: "seat.rung_health", ...event } as never);
  }

  /** AM-1: persistent cross-rung contradiction (hook claims working while a lower
   *  authoritative rung sees idle-at-prompt beyond the stated window) degrades the hook
   *  rung to identity-only, VISIBLY — arbitration can never make a silently-dead source
   *  authoritative. */
  private checkContradiction(seat: SeatLadderState): void {
    if (this.rungTrust(seat, "lifecycle-hooks") !== "authoritative") return;
    const hook = this.latestByRung(seat, "lifecycle-hooks", "activity");
    const sampler = this.latestByRung(seat, "window-sampling", "activity");
    const nowMs = this.now().getTime();
    const hookFresh = hook && hook.activity !== undefined
      && nowMs - Date.parse(hook.observedAt) <= HOOK_AUTHORITY_WINDOW_MS;
    const samplerFresh = sampler && nowMs - Date.parse(sampler.observedAt) <= this.samplingAuthorityWindowMs;
    const contradicts = hookFresh && hook!.activity === "working" && samplerFresh
      && sampler?.activity === "idle-at-prompt"
      && this.rungTrust(seat, "window-sampling") === "authoritative";
    if (!contradicts) {
      seat.contradictionSinceMs = null;
      return;
    }
    if (seat.contradictionSinceMs === null) {
      seat.contradictionSinceMs = nowMs;
      return;
    }
    if (nowMs - seat.contradictionSinceMs > CROSS_RUNG_CONTRADICTION_WINDOW_MS) {
      seat.trust.set("lifecycle-hooks", "identity-only");
      seat.hooksContradicted = true;
      seat.contradictionSinceMs = null;
      this.emitRungHealth(seat, "lifecycle-hooks", hook!.sourceId, "authoritative", "identity-only",
        `cross-rung contradiction: hook claims working while window-sampling sees idle-at-prompt beyond ${CROSS_RUNG_CONTRADICTION_WINDOW_MS / 1000}s — degraded to identity-only (a silently-dropping source can never stay authoritative)`);
    }
  }

  private rungsView(seat: SeatLadderState): ArbitratedSeatState["rungs"] {
    const rungIds = new Set<EvidenceRungId>();
    if (seat.inventory) for (const d of seat.inventory.rungs) rungIds.add(d.rung);
    for (const r of seat.trust.keys()) rungIds.add(r);
    return [...rungIds].map((rung) => {
      const evd = this.latestByRung(seat, rung);
      return {
        rung,
        sourceId: evd?.sourceId ?? `${seat.inventory?.adapterId ?? "undeclared"}:${rung}`,
        trust: this.rungTrust(seat, rung),
        lastEvidenceAt: evd?.observedAt ?? null,
      };
    });
  }

  /** Recompute the arbitrated state. Debounce: a sampling-decided working→idle
   *  transition holds until the stated consecutive idle observations or the hard cap;
   *  an authoritative turn boundary (hooks/self-report idle) or idle chrome publishes
   *  instantly. Chosen against our 1Hz/3s cadence: the 3s silence window already
   *  absorbs sub-3s lulls; the 2-tick arbitration debounce absorbs the
   *  window-boundary flap. */
  /** #2500's boundary for a Codex structural frame, shared by the working frame and the prompt evidence: captured after
   *  this seat's current inventory began, and, when the capture names its pane, from the occupant's own pane and process
   *  (`recordCodexOccupant`). A respawn, a reused pane id or another pane under the same name differs from them.
   *  "required" refuses a frame that doesn't name its pane, or a seat whose process OpenRig hasn't verified. */
  private codexFrameQualifies(seat: SeatLadderState, startedAt: string | undefined, pane: StructuralObservation["pane"],
    identity: "required" | "if-known"): boolean {
    const started = startedAt ? Date.parse(startedAt) : NaN;
    if (!Number.isFinite(started) || started < seat.inventorySinceMs) return false;
    if (!pane) return identity !== "required";
    return this.fromCodexOccupant(seat, pane, identity);
  }

  private fromCodexOccupant(seat: SeatLadderState, pane: { id: string; pid: number }, identity: "required" | "if-known"): boolean {
    const occupant = seat.occupant;
    if (occupant?.paneId && occupant.paneId !== pane.id) return false;
    if (occupant?.pid != null) return occupant.pid === pane.pid;
    return identity !== "required";
  }

  private arbitrate(seat: SeatLadderState): void {
    this.checkContradiction(seat);
    // #2515: the copied Codex prompt evidence holds only while its frame would: fresh, from this inventory, and from the
    // occupant's pane and process. Read here, so a getter, a failed window read, a new inventory or a new occupant sees
    // it expire too. A declared-hooks preset's holds the same way, its pane checked where known, and only while its
    // capture started after the seat's latest hook: the next hook post outranks it at once.
    const prompt = seat.structuralPrompt;
    const presetPrompt = seat.inventory?.activityHooks !== undefined;
    const latestHookAt = presetPrompt ? Date.parse(this.latestByRung(seat, "lifecycle-hooks")?.observedAt ?? "") : NaN;
    if (prompt && (this.now().getTime() - prompt.freshMs >= DEFAULT_STRUCTURAL_STALE_MS || prompt.startedMs < seat.inventorySinceMs
        || (prompt.pane ? !this.fromCodexOccupant(seat, prompt.pane, presetPrompt ? "if-known" : "required") : !presetPrompt)
        || prompt.startedMs <= latestHookAt)) {
      seat.sources.delete(presetPrompt ? PRESET_STRUCTURAL_PROMPT_SOURCE : CODEX_STRUCTURAL_PROMPT_SOURCE);
      seat.structuralPrompt = undefined;
    }
    const candidate = this.rawCandidate(seat);
    let nextActivity: ActivityValue = candidate?.activity ?? "unknown";
    let decidedBy: EvidenceRungId | null = candidate?.rung ?? null;

    // Debounce bookkeeping runs on the SAMPLING OBSERVATIONS themselves (regardless of
    // which rung currently decides): consecutive idle observations while the arbitrated
    // state is working accumulate; any sampling `working` resets. The hold applies only
    // when sampling would DECIDE the flip — an authoritative turn boundary (hooks or
    // self-report idle) or idle chrome bypasses instantly.
    const nowMs = this.now().getTime();
    const sampling = this.latestByRung(seat, "window-sampling");
    if (seat.arbitrated.activity === "working" && sampling?.activity === "idle-at-prompt") {
      if (!seat.pendingIdle) {
        seat.pendingIdle = { sinceMs: nowMs, ticks: 1, lastSeq: sampling.seq };
      } else if (sampling.seq > seat.pendingIdle.lastSeq) {
        seat.pendingIdle.ticks += 1;
        seat.pendingIdle.lastSeq = sampling.seq;
      }
    } else if (sampling?.activity === "working" || seat.arbitrated.activity !== "working") {
      seat.pendingIdle = null;
    }
    if (candidate?.rung === "window-sampling" && candidate.activity === "idle-at-prompt"
        && seat.arbitrated.activity === "working" && seat.pendingIdle) {
      const capped = nowMs - seat.pendingIdle.sinceMs >= SAMPLING_IDLE_DEBOUNCE_CAP_MS;
      if (seat.pendingIdle.ticks < SAMPLING_IDLE_DEBOUNCE_TICKS && !capped) {
        nextActivity = "working"; // held — the mid-turn lull must not flip the state
        decidedBy = seat.arbitrated.decidedBy;
      } else {
        seat.pendingIdle = null;
      }
    }

    // A typed usage limit ended the last turn and no newer turn has started: nothing older says what the seat does now,
    // and a limit is neither work nor rest, so the seat reads unknown with the limit and its stated reset beside it.
    // A limit that couldn't be read back after a restart (unread) says only that: unknown, with no limit to show.
    // The hooks' contradiction demotion is about their working claims (checkContradiction); a typed limit they posted is a
    // separate claim and still holds through it. A rung that was never authoritative doesn't hold one.
    const limitRung = seat.usageLimit?.rung;
    const held = seat.usageLimit && (seat.usageLimit.unread || this.rungTrust(seat, seat.usageLimit.rung) === "authoritative"
      || (limitRung === "lifecycle-hooks" && seat.hooksContradicted === true))
      ? seat.usageLimit : null;
    const usageLimit = held && !held.unread ? { rung: held.rung, observedAt: held.observedAt, resetsAt: held.resetsAt } : null;
    if (held) {
      nextActivity = "unknown";
      decidedBy = usageLimit ? held.rung : null;
    }

    // Codex permission hooks need probe confirmation after grace; Claude hooks latch
    // attention until a seen prompt disappears or the same actor's tool batch completes. Unavailable capture fails safe.
    // Other prompts retain their existing rung arbitration.
    const chrome = this.latestByRung(seat, "needs-input-chrome");
    const hooksEv = this.latestByRung(seat, "lifecycle-hooks");
    const selfEv = this.latestByRung(seat, "self-report");
    // A known held limit outranks the seat's own status for needs-input, as its hook evidence does live: Claude's status
    // reads "waiting" at the limit's own menu, which isn't a person's question. After a restart the limit is held with no
    // hook evidence yet, so without this the menu read as needs-input. A limit that couldn't be read back (unread) leaves
    // the status in charge, so a real question isn't hidden.
    const chromeOk = !!chrome?.needsInput && this.rungTrust(seat, "needs-input-chrome") === "authoritative";
    const hooksOk = !!hooksEv?.needsInput && this.rungTrust(seat, "lifecycle-hooks") === "authoritative";
    const selfOk = !!selfEv?.needsInput && this.rungTrust(seat, "self-report") === "authoritative" && !usageLimit;
    // A Claude hook's idle or running report carries an explicit zero ("nothing asked"), and a dialog opened after it (/config,
    // say) fires no hook. The seat's own current-process report of a dialog (readClaudeSelfReportEvidence binds it) that is
    // newer than that zero therefore decides; every other case keeps the rungs' order.
    const positive = (ev: typeof chrome) => (ev?.needsInput?.count ?? 0) > 0;
    const selfDialogAfterHook = selfOk && positive(selfEv) && !!hooksEv && !positive(hooksEv)
      && Date.parse(selfEv!.observedAt) > Date.parse(hooksEv.observedAt ?? "");
    // The same for a screen read that found nothing asked: a dialog reported after it decides, as the send gate's question
    // (claudeDialogOwnsInput) already holds. A positive read, or a clear one newer than the report, still decides.
    const selfDialogAfterChrome = selfOk && positive(selfEv) && chromeOk && !positive(chrome)
      && Date.parse(selfEv!.observedAt) > Date.parse(chrome!.observedAt ?? "");
    const decider =
      chromeOk && !selfDialogAfterChrome ? chrome
        : hooksOk && !selfDialogAfterHook ? hooksEv
          : selfOk ? selfEv
            : null;
    const confirmedCount = [...seat.permissions.values()].filter(p => p.confirmed).length;
    const permissionTracked = (seat.inventory?.runtime === "codex" || seat.inventory?.runtime === "claude-code")
      && (seat.permissions.size > 0 || seat.permissionEvidence !== null);
    const needsInput: NeedsInputShape = permissionTracked
      ? { count: confirmedCount, reason: confirmedCount ? chrome?.needsInput?.reason ?? "permission_prompt" : null }
      : decider?.needsInput ?? { count: 0, reason: null };
    // A held prompt is recorded again when its verification changes (an unreadable pane that later shows it, or a shown prompt
    // the next read can't confirm), so the record says from when, and until when, the person's wait was seen. The hold itself
    // doesn't change.
    if (permissionTracked && (Boolean(confirmedCount) !== Boolean(seat.arbitrated.needsInput.count)
        || (confirmedCount > 0 && seat.arbitrated.needsInput.count > 0
          && seat.permissionVerifiedRecorded !== undefined
          && this.permissionVerified(seat, seat.inventory!.runtime) !== seat.permissionVerifiedRecorded))) {
      this.recordPermissionPrompt(seat, Boolean(confirmedCount), seat.inventory!.runtime);
    }
    const needsInputEvidence = permissionTracked ? seat.permissionEvidence : decider ? { rung: decider.rung, observedAt: decider.observedAt } : null;
    // #2661 (b): the latest self-report says a background shell outlives the turn. Kept beside activity (never an
    // ActivityValue), anchored at the first observation of this shell so a consumer's grace cannot slide, and left
    // out of `changed`: it moves no seq, wakes no waiter and restarts no waiting grace.
    const backgroundWork = nextActivity === "idle-at-prompt" && selfEv?.backgroundWork
      && this.rungTrust(seat, "self-report") === "authoritative"
      ? { rung: selfEv.rung, observedAt: seat.arbitrated.backgroundWork?.observedAt ?? selfEv.observedAt }
      : null;

    // Which rung answers is part of the answer: default zero → observed zero changes what
    // consumers may conclude, so it advances seq and pushes like a count change.
    const changed = nextActivity !== seat.arbitrated.activity
      || needsInput.count !== seat.arbitrated.needsInput.count
      || needsInput.reason !== seat.arbitrated.needsInput.reason
      || (needsInputEvidence?.rung ?? null) !== (seat.arbitrated.needsInputEvidence?.rung ?? null)
      || (usageLimit?.observedAt ?? null) !== (seat.arbitrated.usageLimit?.observedAt ?? null);
    seat.arbitrated = {
      ...seat.arbitrated,
      activity: nextActivity,
      needsInput,
      needsInputEvidence,
      backgroundWork,
      usageLimit,
      decidedBy,
      seq: changed ? seat.arbitrated.seq + 1 : seat.arbitrated.seq,
      changedAt: changed ? this.now().toISOString() : seat.arbitrated.changedAt,
      rungs: this.rungsView(seat),
    };
    if (changed) {
      this.resolveWaiters(seat);
      this.emitActivityChanged(seat);
    }
  }

  /** AM-R18 push substrate: a change notification (identity + seq) onto the bus — the
   *  SSE stream relays it; consumers REHYDRATE from the projection, so the push itself
   *  never carries derived vocabulary (no second activity mechanism by construction). */
  private emitActivityChanged(seat: SeatLadderState): void {
    this.eventBus?.emit({
      type: "seat.activity_changed",
      seatNodeId: seat.arbitrated.seatNodeId,
      sessionName: seat.sessionName,
      seq: seat.arbitrated.seq,
      at: seat.arbitrated.changedAt,
    } as never);
  }

  private resolveWaiters(seat: SeatLadderState): void {
    const ready = seat.waiters.filter((w) => seat.arbitrated.seq > w.afterSeq);
    seat.waiters = seat.waiters.filter((w) => seat.arbitrated.seq <= w.afterSeq);
    for (const w of ready) {
      clearTimeout(w.timer);
      w.resolve(seat.arbitrated);
    }
  }
}

interface SeatWaiter {
  afterSeq: number;
  resolve: (s: ArbitratedSeatState | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface NeedsInputShape {
  count: number;
  reason: string | null;
}

/** The pane's own interactive prompts the structural recognizer reads: a picker or question, and a permission or
 *  confirmation. A draft in the input box is not one. */
const DIALOG_PROMPT_REASONS: ReadonlySet<string> = new Set(["selection_prompt", "permission_prompt", "hook_trust_gate"]);
const CODEX_STRUCTURAL_PROMPT_SOURCE = "codex:structural-prompt";
/** A declared-hooks community seat's dialog as the structural recognizer reads it. */
const PRESET_STRUCTURAL_PROMPT_SOURCE = "community:structural-prompt";
/** The Claude self-report rung's one source (`pid.json`, read by the sweep). */
const CLAUDE_SELF_REPORT_SOURCE = "claude:pid-json";

/** What a qualified Codex structural frame says about a prompt: a choice or permission prompt on screen (1), or a
 *  complete empty composer (0), observed at the capture's start. Null for anything else. */
function codexPromptObservation(frame: StructuralObservation, sessionName: string):
  { observedAt: string; needsInput: NeedsInputShape } | null {
  if (frame.state === "attention" && DIALOG_PROMPT_REASONS.has(frame.reason ?? "")) {
    return { observedAt: frame.captureStartedAt!, needsInput: { count: 1, reason: frame.reason } };
  }
  if (frame.idleFrame?.runtime === "codex" && frame.idleFrame.sessionName === sessionName) {
    return { observedAt: frame.idleFrame.captureStartedAt, needsInput: { count: 0, reason: null } };
  }
  return null;
}

/** What a qualified frame of a declared-hooks community seat says: a picker or permission prompt on screen (1), observed
 *  at the capture's start. Null for anything else, a draft in the input box included, which withdraws the source: a
 *  person typing, or type-ahead during a long tool call, isn't a question, and the source never reads idle. */
function presetPromptObservation(frame: StructuralObservation): { observedAt: string; needsInput: NeedsInputShape } | null {
  return frame.state === "attention" && DIALOG_PROMPT_REASONS.has(frame.reason ?? "")
    ? { observedAt: frame.captureStartedAt!, needsInput: { count: 1, reason: frame.reason } } : null;
}

/** One relay route's consecutive agreements toward promoting a trial rung. */
interface PromotionRun {
  agreements: number;
  firstAgreementAtMs: number | null;
}

interface SeatLadderState {
  /** `seen`: the pane has shown this request's prompt at some read (the tracker's latch). `showing`: the latest read showed it,
   *  which is what makes a confirmation verified now (permissionVerified). */
  permissions: Map<string, { sinceMs: number; observedAt: string; hookAgentId?: string | null;
    /** The request's latest positive evidence: its notification, or the last read that showed a dialog
     *  (PERMISSION_UNCONFIRMED_LIFETIME_MS counts from it). */
    evidenceMs: number;
    confirmed: boolean; seen: boolean; showing: boolean; nextCheckMs: number }>;
  /** The `verified` last recorded with a held prompt (permissionPromptChanged); undefined while none is held. */
  permissionVerifiedRecorded?: boolean;
  claudeToolBatches: Map<string | null, number>;
  permissionRevision: number;
  permissionPolling: boolean;
  permissionEvidence: ArbitratedSeatState["needsInputEvidence"];
  /** The typed usage limit that ended the last turn, held until a newer turn starts (see reportEvidence). */
  usageLimit: { rung: EvidenceRungId; observedAt: string; resetsAt: string | null; unread?: true } | null;
  /** The newest working boundary accepted from the hooks or the seat's own status: a limit older than it never arms. */
  lastWorkAt: string | null;
  /** Whether the current occupant's held limit has been read back after a restart (once, whoever declared first). */
  usageLimitRestored: boolean;
  /** When the last applied pane read of the permission requests began; read only by `codexPermissionState`. */
  permissionReadStartedAt?: string;
  sessionName: string;
  retired: boolean;
  inventory: AdapterRungInventory | null;
  inventorySinceMs: number;
  /** The Codex occupant's pane and process as OpenRig records them, refreshed by the sweep (#2515). */
  occupant?: { paneId: string | null; pid: number | null };
  /** What keeps the copied prompt evidence valid where it's read: its frame's freshness, capture start and pane (always
   *  named for Codex; a declared-hooks preset's capture may not name one). */
  structuralPrompt?: { freshMs: number; startedMs: number; pane?: { id: string; pid: number } };
  /** Sweeps in a row whose self-report read returned nothing. */
  selfReportUnread?: number;
  /** Whether Claude's last self-report that could be read said a dialog owns input. A report that can't be read since
   *  leaves it as it was: losing the report isn't news that the wait ended. */
  selfReportWaiting?: boolean;
  /** The held permission requests were last settled by their expiry alone (PERMISSION_UNCONFIRMED_LIFETIME_MS). */
  permissionExpired?: boolean;
  /** That expiry's record didn't land: it's recorded before the next confirmation. */
  expiryOwed?: boolean;
  /** The permission poll read the self-report already in this sweep (before an expiry): the sweep's own read is skipped,
   *  so an unreadable report counts once per sweep. */
  selfReportReadThisSweep?: boolean;
  sources: Map<string, { latest: ActivityEvidence; latestActivity: ActivityEvidence | null }>;
  trust: Map<EvidenceRungId, RungTrust>;
  promotion: Map<EvidenceRungId, Map<EvidenceRoute | "untagged", PromotionRun>>;
  contradictionSinceMs: number | null;
  /** The hooks were demoted for contradicting the pane's idle (checkContradiction), until the next inventory or reset. */
  hooksContradicted?: boolean;
  pendingIdle: { sinceMs: number; ticks: number; lastSeq: number } | null;
  waiters: SeatWaiter[];
  arbitrated: ArbitratedSeatState;
}

// S19 arbitration constants — chosen against OUR 1Hz poll / 3s silence window (the SPEC
// requires the numbers recorded; rationale in the GREEN commit + reference doc):
/** Hook evidence older than this no longer decides working/idle (time-bounded authority). */
export const HOOK_AUTHORITY_WINDOW_MS = 15_000;
/** Sampling is refreshed once per second by default; old evidence must not be an oracle forever if polling stops. */
export const SAMPLING_AUTHORITY_WINDOW_MS = 15_000;
/** Persistent hook-vs-sampler contradiction beyond this window degrades the hook rung. */
export const CROSS_RUNG_CONTRADICTION_WINDOW_MS = 10_000;
/** Sampling-decided working→idle needs this many consecutive idle evaluations… */
export const SAMPLING_IDLE_DEBOUNCE_TICKS = 2;
/** …bounded by this hard cap; authoritative turn boundaries and idle chrome bypass instantly. */
export const SAMPLING_IDLE_DEBOUNCE_CAP_MS = 2_500;
/** AM-2 promotion: a trial rung earns authority after this many agreeing observations… */
export const RUNG_PROMOTION_AGREEMENT_COUNT = 50;
/** …spread over at least this window of production time. */
export const RUNG_PROMOTION_MIN_WINDOW_MS = 60 * 60 * 1000;

/** Which community inventory a seat has, if any: the reconcile pass re-declares when this changes for a session. A
 *  declared-hooks seat's kind names its sorted hooks, so a changed declaration re-declares and an ordinary poll doesn't. */
function communityKind(inventory: AdapterRungInventory | null): string | null {
  if (inventory?.activityHooks) return `hooks:${inventory.activityHooks.join(",")}`;
  return inventory === COMMUNITY_RUNNER_RUNG_INVENTORY ? "runner" : inventory === COMMUNITY_HARNESS_RUNG_INVENTORY ? "plain" : null;
}
