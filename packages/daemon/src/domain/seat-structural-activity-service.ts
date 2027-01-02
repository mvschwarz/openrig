import type Database from "better-sqlite3";
import type { PaneCapture, TmuxAdapter } from "../adapters/tmux.js";
import { communityHarnessPaneActivity, classifyPaneActivity, codexFrameRulesAsBlank, codexWorkingElapsed, isCodexLiveWorkingFrame, namesAnotherClientVersion, readSeatBeforePaste, type PaneActivityClassification } from "./session-transport.js";
import { communityHarnessOf } from "./built-in-runtimes.js";
import { detectCodexLimitBanner, type CodexLimitBanner } from "./provider/codex-limit-banner.js";
import { IDLE_FULL_CAPTURE_MS, windowSnapshot } from "./transcript-rotation.js";
import { sessionCommunityHarnessSelect } from "./session-registry.js";
import { codexBoxTop } from "./codex-pane-patterns.js";
import { looksLikeCodexHookReviewPrompt } from "./native-resume-probe.js";
import { currentClaudeMcpMenu } from "./claude-mcp-menu.js";
import { currentCodexCommandApproval } from "./codex-command-approval.js";
import { codexEmptyBoxPromptRow } from "./session-transport.js";

/** A cached STRUCTURAL pane observation: the classifyPaneActivity verdict plus WHEN the pane was read
 *  as motion. observedAt is a LIVENESS timestamp (last time we saw the pane), NOT a hook-arrival age —
 *  that distinction is the whole point of constraint 2 (a real counter is not a real liveness verdict). */
export interface StructuralObservation {
  state: PaneActivityClassification["state"];
  reason: string;
  evidence: string | null;
  observedAt: string;
  /** A lower bound taken before the capture's read, when known: a reader may use the frame only for the occupant
   *  present by then. */
  captureStartedAt?: string;
  /** The pane and its process this capture read, when the batched capture reported them (#2515). */
  pane?: { id: string; pid: number };
  /** A complete idle frame read for this capture's target, not a generic footer or hook. */
  idleFrame?: { sessionName: string; runtime: "claude-code" | "codex"; captureStartedAt: string };
  /** A Codex working observation is usable only for the occupant present when capture began. */
  codexWorkingFrame?: { captureStartedAt: string; proofAt: string; previousCaptureStartedAt?: string };
  codexWorkingClock?: { seconds: number; captureStartedAt: string };
  /** A Codex capture whose pane text was byte-identical to the immediately preceding capture of the same pane/process
   *  while the screen shows positive idle evidence (codexIdleEvidence) from a recorded client version. Used to tell idle
   *  no-op PTY redraws (such as periodic rate-limit refreshes that bump tmux window_activity without changing visible
   *  screen content) from real output. An unrecognized or merely quiet screen never carries it. */
  codexUnchangedFrame?: { captureStartedAt: string; observedAt: string };
  /** Set when a later sweep found the pane unchanged since observedAt without capturing it. Freshness counts from it;
   *  observedAt stays the capture. */
  checkedAt?: string;
}

export const DEFAULT_STRUCTURAL_POLL_INTERVAL_MS = 1000;
// A cached observation is authoritative only while CURRENT. Past this window with no fresh capture — a
// tmux/capture outage, a stalled poller, or a same-name occupant transition — the READ refuses it and
// evicts it, so a stale positive verdict can never masquerade as liveness (MUST-FIX 1). 5× the poll
// tolerates a few missed ticks; a persistently failing/stuck poller ages the row out and the ACTIVITY
// projection falls back to the honest hook/unknown state.
export const DEFAULT_STRUCTURAL_STALE_MS = 5000;

/** Positive idle evidence an unchanged Codex frame may stand on: the strict idle reader's completed or greeting frame,
 *  or a Codex `⚠` notice cell directly above the composer (Codex prints these between turns, e.g. a usage warning).
 *  A composer under agent output with no completion row is not enough: a running turn whose status row is hidden
 *  draws the same frame, so that screen keeps falling back to window motion. */
export function codexIdleEvidence(content: string, sessionName?: string): boolean {
  const reading = readSeatBeforePaste(content, "codex", sessionName);
  if (reading === "idle") return true;
  if (reading === "not-idle") return false;
  // A complete framed box's opening rule (#5213) reads as the blank row it replaces, so the row above the box is the notice's.
  const lines = codexFrameRulesAsBlank(content.split("\n")).map((row) => row.trimEnd());
  let composer = -1;
  for (let i = lines.length - 1; i >= 0; i--) if (/^›(?:\s|$)/.test(lines[i]!)) { composer = i; break; }
  let row = codexBoxTop(lines, composer) - 1;
  while (row >= 0 && lines[row]!.trim() === "") row--;
  // A notice cell wraps onto two-space-indented continuation rows; its first row leads with the marker.
  while (row >= 0 && /^ {2}\S/.test(lines[row]!)) row--;
  return composer > 0 && row >= 0 && /^⚠ \S/.test(lines[row]!);
}

/**
 * 5b82324b — the STRUCTURAL activity cache. Sibling of SeatActivityService (which reads ONLY the tmux
 * window_activity TIMESTAMP and is deliberately text-blind): this service captures pane TEXT once per
 * running tmux seat per tick and classifies it STRUCTURALLY via classifyPaneActivity (spinner shapes,
 * `esc to interrupt`, idle-prompt / status-bar signatures — never a verb allowlist, so a "Drizzling"-
 * style spinner reads as motion instead of a false park). The cache is READ (capture-FREE) by
 * attachAgentActivity so the `rig ps` ACTIVITY column reflects real pane motion for hook-less / stale-
 * hook / turn-boundary seats WITHOUT reintroducing the per-request capture storm the healthz-wedge
 * cheap-default removed. Two safety rules make the BACKGROUND path itself safe:
 *   (MF1) a read refuses a stale observation and a failed capture invalidates the prior row — a stale
 *         positive verdict never survives a capture outage or a same-name occupant transition; and
 *   (MF2) sweeps are SINGLE-FLIGHT and HELD until the real captures settle — a slow/stuck tmux can
 *         never accumulate overlapping whole-fleet captures (only one sweep's captures are ever in
 *         flight). Default argv and POSIX legacy tmux execs have a kill-backed deadline: the client is killed and reaped
 *         before the failure releases single-flight. We still do NOT race a capture against a wrapper
 *         timeout, which could leave an injected or alternate executor alive and let a later sweep
 *         spawn MORE children. Failed or stuck captures degrade to "no structural signal" (via MF1
 *         invalidation/age-expiry), never an idle observation or an overlapping capture storm.
 */
export class SeatStructuralActivityService {
  private readonly latestBySession = new Map<string, StructuralObservation>();
  // Latest captured pane text per session (with pane/process identity), for detecting no-op Codex redraws.
  private readonly lastCapturedText = new Map<string, { text: string; pane?: { id: string; pid: number } }>();
  // window_activity (epoch seconds) when each cached verdict's capture was taken, with that sweep's start second.
  private readonly capturedActivity = new Map<string, { activity: number; size?: string; startSec: number; fullAt: number }>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private pollDb: Database.Database | null = null;
  private pollIntervalMs = DEFAULT_STRUCTURAL_POLL_INTERVAL_MS;
  private sweeping = false; // single-flight guard: one whole-fleet sweep at a time (MUST-FIX 2)
  private activityChanged?: (sessionName: string) => void;
  private sweepCompleted?: () => void;
  private bannerEmitter:
    | ((sessionName: string, banner: CodexLimitBanner | null, observedAt: Date) => void)
    | null = null;

  constructor(
    private readonly tmuxAdapter: Pick<TmuxAdapter, "capturePaneContent"> & Partial<Pick<TmuxAdapter, "capturePanesContent" | "readAllSessionWindowActivity" | "readAllSessionWindows">>,
    private readonly now: () => Date = () => new Date(),
    private readonly captureLines: number = 20,
    private readonly staleAfterMs: number = DEFAULT_STRUCTURAL_STALE_MS,
  ) {}

  /**
   * Attach the Codex limit-banner emitter (#763). Kept as late attachment
   * (rather than a constructor dep) so construction order with the activity
   * store is untouched: startup attaches it once the store exists.
   */
  attachCodexLimitBanner(
    emitter: (sessionName: string, banner: CodexLimitBanner | null, observedAt: Date) => void,
  ): void {
    this.bannerEmitter = emitter;
  }

  /** Notify from the existing captures only, after the cache holds the new verdict. */
  attachActivityChanged(listener: (sessionName: string) => void): void { this.activityChanged = listener; }

  /** Called once at the end of each completed sweep, whether or not any verdict changed: for work that must be offered
   *  again while a seat's state stays the same (a draft-held message, #3991). It adds no capture. */
  attachSweepCompleted(listener: () => void): void { this.sweepCompleted = listener; }

  /** tmux's last write time (window_activity, in seconds) for the seat's pane, as the latest sweep read it: it changes
   *  only when something is written to the pane. Undefined when the sweep had no window listing for it. */
  paneActivity(sessionName: string): number | undefined { return this.capturedActivity.get(sessionName)?.activity; }

  /** The cached structural observation — ONLY while current (capture-FREE read). Returns null AND evicts
   *  once the observation is older than the freshness window, so a stalled/failed poller never leaves a
   *  stale positive verdict authoritative over an honest stale hook (MUST-FIX 1). */
  getStructuralActivity(sessionName: string): StructuralObservation | null {
    const obs = this.latestBySession.get(sessionName);
    if (!obs) return null;
    if (this.now().getTime() - Date.parse(obs.checkedAt ?? obs.observedAt) >= this.staleAfterMs) {
      this.latestBySession.delete(sessionName);
      this.lastCapturedText.delete(sessionName); // a stale seat's text can't prove the next frame unchanged
      return null;
    }
    return obs;
  }

  /** Capture + structurally classify one seat's pane, caching the observation keyed by session name. A
   *  null or failed capture INVALIDATES the prior row (never leaves a stale positive verdict) and
   *  returns null (MUST-FIX 1). `prefetched` (#308) is the sweep's batched capture: a session it holds (null = gone or
   *  empty) is used as is; one it lacks is captured here, per seat. */
  async pollSeat(sessionName: string, prefetched?: Map<string, PaneCapture> | null, runtime?: string | null, communityHarness?: string | null, prefetchedStartedAt?: Date): Promise<StructuralObservation | null> {
    let content: string | null;
    let observedAt: Date | null = null;
    let pane: StructuralObservation["pane"];
    // Completion can lag the bytes: use a lower bound taken before the actual read.
    const captureStartedAt = prefetched?.has(sessionName) ? prefetchedStartedAt : this.now();
    if (prefetched?.has(sessionName)) {
      const capture = prefetched.get(sessionName)!;
      content = capture.text;
      observedAt = capture.capturedAt; // the capture's own time, never the end of the sweep (#309 review)
      pane = capture.pane;
    } else {
      try {
        content = await this.tmuxAdapter.capturePaneContent(sessionName, this.captureLines);
      } catch {
        this.latestBySession.delete(sessionName);
        this.lastCapturedText.delete(sessionName);
        return null;
      }
    }
    if (content === null) {
      this.latestBySession.delete(sessionName);
      this.lastCapturedText.delete(sessionName);
      return null;
    }
    // A community seat's screen is read as its runtime's, as `rig send` reads it, so an answered dialog in its scrollback
    // is history here too. Only Codex's hook-review menu and command approval change the built-in structural classification,
    // and Claude's MCP approval prompt on a Codex, Pi or OMP seat, which is that agent's output, as `rig send` reads it.
    // Otherwise the seat's known runtime goes as seatRuntime, which only Claude-only readings (its held message) consult.
    const runtimeRead = communityHarness ? { runtime: communityHarness }
      : (runtime === "codex" && (looksLikeCodexHookReviewPrompt(content) || currentCodexCommandApproval(content) !== null))
        || ((runtime === "codex" || runtime === "pi" || runtime === "omp" || runtime === "omp-tui") && currentClaudeMcpMenu(content) !== null)
        ? { runtime } : null;
    let read = classifyPaneActivity(content, runtimeRead ?? { seatRuntime: runtime });
    // An empty Codex input box is read as `rig send` reads it too, so a tall footer can't hide it, unless the plain read
    // finds a question: Codex's read doesn't count a numbered menu drawn above the box as one.
    if (!runtimeRead && runtime === "codex" && read.state !== "attention" && codexEmptyBoxPromptRow(content) !== undefined) {
      read = classifyPaneActivity(content, { runtime });
    }
    const c = communityHarnessPaneActivity(read, communityHarness, content);
    // Redraws from an unrecorded Codex layout cannot establish work or completed idle.
    // Keep positive work and attention visible; native hooks are resolved separately by the activity fold.
    const unrecognizedVersion = runtime === "codex" && c.state !== "attention" && c.state !== "agent_active" && namesAnotherClientVersion(content, "codex");
    const at = observedAt ?? this.now();
    const latest = this.latestBySession.get(sessionName);
    // A counter or proof read from another pane or process says nothing about this one, so compare only within one.
    const previous = latest?.pane && pane && (latest.pane.id !== pane.id || latest.pane.pid !== pane.pid) ? undefined : latest;
    const seconds = runtime === "codex" && captureStartedAt && c.state !== "attention" ? codexWorkingElapsed(content) : null;
    const previousAge = previous ? at.getTime() - Date.parse(previous.observedAt) : NaN;
    const advanced = seconds !== null && previous?.codexWorkingClock && seconds > previous.codexWorkingClock.seconds
      && previousAge >= 0 && previousAge < DEFAULT_STRUCTURAL_STALE_MS;
    const adjacent = seconds !== null && isCodexLiveWorkingFrame(content);
    const firstAdjacent = adjacent && (previous?.codexWorkingClock === undefined || previous.codexWorkingClock.seconds !== seconds);
    const priorProof = seconds !== null && previous?.codexWorkingClock?.seconds === seconds && previous.codexWorkingFrame
      && at.getTime() - Date.parse(previous.codexWorkingFrame.proofAt) < DEFAULT_STRUCTURAL_STALE_MS ? previous.codexWorkingFrame : undefined;
    const workingFrame = captureStartedAt && seconds !== null && (firstAdjacent || advanced)
      ? { captureStartedAt: captureStartedAt.toISOString(), proofAt: at.toISOString(),
        ...(advanced ? { previousCaptureStartedAt: previous!.codexWorkingClock!.captureStartedAt } : {}) }
      : priorProof;
    let codexUnchangedFrame: StructuralObservation["codexUnchangedFrame"];
    if (runtime === "codex" && captureStartedAt) {
      const priorText = this.lastCapturedText.get(sessionName);
      const samePaneText = priorText !== undefined
        && !(priorText.pane && pane && (priorText.pane.id !== pane.id || priorText.pane.pid !== pane.pid));
      // Only positive idle evidence from a recorded client version: an unknown or unrecognized frame, or one whose
      // idle evidence went away, falls back to window motion as before.
      if (samePaneText && priorText.text === content && c.state === "agent_idle" && !unrecognizedVersion && !workingFrame
          && codexIdleEvidence(content, sessionName)) {
        codexUnchangedFrame = { captureStartedAt: captureStartedAt.toISOString(), observedAt: at.toISOString() };
      }
      this.lastCapturedText.set(sessionName, { text: content, ...(pane ? { pane } : {}) });
    } else {
      this.lastCapturedText.delete(sessionName);
    }
    const obs: StructuralObservation = {
      state: unrecognizedVersion ? "unknown" : c.state,
      reason: unrecognizedVersion ? "unrecognized_client_version" : c.reason,
      evidence: c.evidence,
      observedAt: at.toISOString(),
      ...(captureStartedAt ? { captureStartedAt: captureStartedAt.toISOString() } : {}),
      ...(pane ? { pane } : {}),
      ...(captureStartedAt && seconds !== null ? { codexWorkingClock: { seconds, captureStartedAt: captureStartedAt.toISOString() } } : {}),
      ...(workingFrame ? { codexWorkingFrame: workingFrame } : {}),
      ...(codexUnchangedFrame ? { codexUnchangedFrame } : {}),
      ...(captureStartedAt && c.state === "agent_idle" && (runtime === "claude-code" || runtime === "codex")
        && readSeatBeforePaste(content, runtime, sessionName) === "idle"
        ? { idleFrame: { sessionName, runtime, captureStartedAt: captureStartedAt.toISOString() } } : {}),
    };
    this.latestBySession.set(sessionName, obs);
    if (latest?.state !== obs.state || latest?.reason !== obs.reason) this.activityChanged?.(sessionName);
    // #763: a Codex usage-limit banner is invisible to the hook vocabulary,
    // so the reactive tap never fires for it. Report what the seat shows, on
    // transition only (the recorder skips an already-reported banner). A poll
    // ends the episode only with positive structural evidence and no banner.
    // Null/failed, blank and unrecognized captures cannot establish recovery.
    if (runtime === "codex" && this.bannerEmitter) {
      const banner = detectCodexLimitBanner(content);
      if (banner || (content.trim().length > 0 && obs.state !== "unknown")) {
        this.bannerEmitter(sessionName, banner, at);
      }
    }
    return obs;
  }

  /** Refresh every running tmux-bound seat once. SINGLE-FLIGHT and HELD until the captures settle: a new
   *  sweep never starts while one is in flight (MUST-FIX 2), so a slow/stuck tmux can never accumulate
   *  overlapping whole-fleet captures — at most one sweep's worth (N seats) is ever in flight. */
  async pollAllRunningTmuxSeats(db: Database.Database): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      const rows = db.prepare(`
        SELECT s.session_name as session_name, n.runtime as runtime, ${sessionCommunityHarnessSelect(db)} as community_harness
        FROM nodes n
        JOIN sessions s ON s.node_id = n.id
          AND s.id = (SELECT s2.id FROM sessions s2 WHERE s2.node_id = n.id ORDER BY s2.id DESC LIMIT 1)
        LEFT JOIN bindings b ON b.node_id = n.id
        WHERE s.status = 'running'
          AND s.session_name IS NOT NULL
          AND COALESCE(b.attachment_type, 'tmux') = 'tmux'
      `).all() as Array<{ session_name: string; runtime: string | null; community_harness: string | null }>;
      const live = new Set(rows.map((r) => r.session_name));
      const runtimeBySession = new Map(rows.map((r) => [r.session_name, r.runtime] as const));
      const communityHarnessBySession = new Map(rows.map((r) => [r.session_name, communityHarnessOf(r.community_harness, r.runtime)] as const));
      for (const s of Array.from(this.latestBySession.keys())) {
        if (!live.has(s)) this.latestBySession.delete(s); // release memory + never serve a stale read
      }
      // Swept by its own keys: a seat already evicted as stale is gone from latestBySession but may still hold text.
      for (const s of Array.from(this.lastCapturedText.keys())) if (!live.has(s)) this.lastCapturedText.delete(s);
      for (const s of Array.from(this.capturedActivity.keys())) if (!live.has(s)) this.capturedActivity.delete(s);
      const sweepAt = this.now();
      const startSec = Math.floor(sweepAt.getTime() / 1000);
      // A listing started by this sweep, so a write before the sweep moves its activity; rotation reuses it. A listing
      // still running from earlier, or a stalled one, means no hint: every seat is captured, as before.
      const activity = this.tmuxAdapter.readAllSessionWindows || this.tmuxAdapter.readAllSessionWindowActivity
        ? await windowSnapshot(this.tmuxAdapter as TmuxAdapter, DEFAULT_STRUCTURAL_POLL_INTERVAL_MS, true) : null;
      // tmux bumps window_activity on every pane write: a seat whose activity is unchanged and older than the sweep
      // that captured it shows the same pane, so its cached verdict stays current (checkedAt) without a capture.
      const due = rows.filter((r) => {
        const seen = this.capturedActivity.get(r.session_name);
        const now = activity?.get(r.session_name);
        const obs = this.latestBySession.get(r.session_name);
        // The Codex limit row is refreshed by the capture that sees the banner, and ages out without it.
        if (runtimeBySession.get(r.session_name) === "codex" && this.bannerEmitter) return true;
        if (seen && obs && now !== undefined && now.activity === seen.activity && now.size === seen.size && now.activity < seen.startSec
          && sweepAt.getTime() - seen.fullAt < IDLE_FULL_CAPTURE_MS) {
          this.latestBySession.set(r.session_name, { ...obs, checkedAt: sweepAt.toISOString() });
          return false;
        }
        return true;
      });
      // #308: one batched capture for the whole fleet (a few tmux calls) instead of a fork per seat; anything the batch
      // didn't cover (no listing, a failed chunk) is read per seat inside pollSeat, as before.
      const captureStartedAt = this.now();
      const prefetched = this.tmuxAdapter.capturePanesContent && due.length > 0
        ? await this.tmuxAdapter.capturePanesContent(due.map((r) => r.session_name), this.captureLines, this.now).catch(() => null)
        : null;
      await Promise.all(due.map(async (r) => {
        try {
          const obs = await this.pollSeat(r.session_name, prefetched, runtimeBySession.get(r.session_name) ?? null, communityHarnessBySession.get(r.session_name), captureStartedAt);
          const seen = activity?.get(r.session_name);
          if (obs && seen !== undefined) this.capturedActivity.set(r.session_name, { activity: seen.activity, size: seen.size, startSec, fullAt: sweepAt.getTime() });
          else this.capturedActivity.delete(r.session_name);
        } catch { /* isolate: one seat's failure never crashes the sweep */ }
      }));
      try { this.sweepCompleted?.(); } catch { /* a listener's failure never crashes the sweep */ }
    } finally {
      this.sweeping = false;
    }
  }

  start(db: Database.Database, intervalMs: number = DEFAULT_STRUCTURAL_POLL_INTERVAL_MS): void {
    if (this.timer) return; // idempotent
    this.pollDb = db;
    this.pollIntervalMs = intervalMs;
    this.timer = setInterval(() => {
      void this.pollAllRunningTmuxSeats(db).catch((error) => {
        console.error("[seat-structural-activity] poll failed", error);
      });
    }, intervalMs);
    if (this.timer && typeof this.timer === "object" && "unref" in this.timer) {
      (this.timer as NodeJS.Timeout).unref();
    }
  }

  /** The cadence the running poller sweeps at, or null when it isn't running. */
  runningIntervalMs(): number | null {
    return this.timer ? this.pollIntervalMs : null;
  }

  /** Move the running poller to a new cadence (daemon.seat_poll_interval_ms changed while the daemon runs). The next sweep
   *  comes one new interval after the change; a sweep already running finishes, and the single-flight guard skips ticks
   *  until it does, so an old and a new sweep never overlap. Nothing happens when not running or unchanged. */
  setPollIntervalMs(intervalMs: number): void {
    if (!this.timer || !this.pollDb || intervalMs === this.pollIntervalMs) return;
    this.stop();
    this.start(this.pollDb, intervalMs);
  }

  stop(): void {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }
}
