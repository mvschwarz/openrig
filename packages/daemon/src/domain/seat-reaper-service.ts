import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { EventBus } from "./event-bus.js";
import type { SeatLifecycleService } from "./seat-lifecycle-service.js";
import type { SeatDeliveryGuard } from "./seat-delivery-guard.js";
import type { ResumeTokenDeriveResult } from "./resume-token-capture.js";
import type { NodeInventoryEntry } from "./types.js";
import { getNodeInventory } from "./node-inventory.js";
import { inputBoxMustReadEmpty, reapEligibility, type ReaperActivity } from "./seat-reaper-eligibility.js";
import { readSeatReaperSettings, type SeatReaperSettings } from "./seat-reaper-settings.js";
import { SeatReaperStore } from "./seat-reaper-store.js";
import { reapWorkspacePaths, probeReapWorkspace, type WorkspaceProbe } from "./seat-reaper-workspace.js";
import type { SeatReapedEvent } from "./seat-reaper-events.js";

/** The guard's refusals of a lifecycle lease before anything is written (as the cold start reads them): the seat stays as
 *  it is, and the pass hasn't failed. */
const GUARD_REFUSALS: ReadonlySet<string> = new Set(["draft_aware_lifecycle", "typing_guard_enabled", "guard_target_changed", "guard_target_unknown"]);

/** The in-lease workspace re-check runs inside the seat's delivery lease, so it gets a
 * TOTAL deadline: each git call is bounded (10 s) but a rig with many repos could
 * otherwise hold the lease for minutes and delay that seat's queued work. */
const WORKSPACE_RECHECK_DEADLINE_MS = 20_000;

function settleWithin<T>(promise: Promise<T>, deadlineMs: number, fallback: () => T): Promise<T> {
  return new Promise<T>(resolve => {
    const timer = setTimeout(() => resolve(fallback()), deadlineMs);
    timer.unref?.();
    promise.then(value => { clearTimeout(timer); resolve(value); },
      () => { clearTimeout(timer); resolve(fallback()); });
  });
}

export interface SeatReaperDeps {
  readonly db: Database.Database;
  readonly eventBus: EventBus;
  readonly lifecycle: Pick<SeatLifecycleService, "stopPrecondition" | "stopSeat">;
  readonly guard?: Pick<SeatDeliveryGuard, "lifecycle"> & Partial<Pick<SeatDeliveryGuard, "inputPositivelyEmpty">>;
  readonly activity: { getSeatStateBySession(name: string): ReaperActivity | null };
  readonly capture: (seat: NodeInventoryEntry) => Promise<ResumeTokenDeriveResult>;
  readonly settings?: () => SeatReaperSettings;
  readonly now?: () => number;
  readonly workspaceProbe?: (paths: readonly string[]) => Promise<WorkspaceProbe>;
  /** Test seam for the in-lease re-check deadline; production keeps the 20 s default. */
  readonly workspaceRecheckDeadlineMs?: number;
  /** #3836 review: a seat owing a post-compact restore stage can read idle-at-prompt while
   *  the stage is still owed — reap-proof it (checked both before the threshold and in-lease). */
  readonly postCompactStagePending?: (sessionName: string) => boolean;
  /** On demand: the seat's launch recipe marks it `on_demand` (member, else pod). Such a seat sleeps once its work is
   *  done: blocked rows don't hold it, the quiet window (seconds) replaces the idle threshold, its rig needn't be in
   *  opt_in_rigs, the workspace check doesn't apply, its sleeps don't count toward the daily cap, and its stop is recorded
   *  `work_done`. Enabled, observe, protected rigs, the reaper's own durable end, the capture and the checked stop are the
   *  reaper's as they are. */
  readonly onDemand?: (nodeId: string) => boolean;
  /** After a completed stop, once the seat's lease is released: wake again any work that arrived while the stop was under
   *  way (QueueRepository.rewakeAfterStandbyStop), since its wake can only have reached the pane being stopped. */
  readonly rewakeAfterStop?: (sessionName: string) => Promise<unknown>;
}

export class SeatReaperService {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private shuttingDown = false;
  private activePass: Promise<void> | null = null;
  private activated = false;
  private failures = 0;
  private lastTick: number | null = null;
  private passId = "";
  private failed = false;
  private ended = false;
  private capPaused = false;
  private readonly store: SeatReaperStore;
  private readonly now: () => number;

  constructor(private readonly deps: SeatReaperDeps) {
    this.store = new SeatReaperStore(deps.db); this.now = deps.now ?? Date.now;
  }
  start(): void {
    if (this.timer || this.ended || this.shuttingDown) return;
    this.timer = setInterval(() => { void this.tick().catch(error => console.error("[seat-reaper] pass failed", error)); }, 60_000);
    this.timer.unref();
  }
  stop(): void {
    // Shutdown: no new passes start; a pass already in flight is awaited via drain()
    // (its capture persisted, so a stop it was about to make is skipped, not lost silently).
    this.shuttingDown = true;
    if (this.timer) clearInterval(this.timer); this.timer = null;
  }
  /** #3836 review: awaits the in-flight pass (capture / workspace check / stopSeat) so a
   *  daemon shutdown cannot exit with the pass's effect or uncertainty receipt unwritten. */
  drain(): Promise<void> { return this.activePass ?? Promise.resolve(); }

  async tick(): Promise<void> {
    if (this.running || this.ended || this.shuttingDown) return;
    this.running = true; this.failed = false; this.passId = randomUUID();
    const pass = this.runPass();
    this.activePass = pass;
    try { await pass; } finally { this.running = false; if (this.activePass === pass) this.activePass = null; }
  }

  private async runPass(): Promise<void> {
    try {
      const settings = (this.deps.settings ?? readSeatReaperSettings)();
      if (!settings.enabled) {
        if (this.activated) this.store.resetClocks();
        this.activated = false; this.lastTick = null; this.failures = 0; this.capPaused = false; return;
      }
      const terminal = this.store.terminalReason();
      if (terminal === "reap-cap") {
        // Older versions stored the rolling cap as a terminal stop. Read it as a pause now,
        // with no idle time carried across the old stop or the remaining cap window.
        this.store.clearLegacyCapStop(); this.activated = false;
      } else if (terminal) {
        // Its recorded end: no pass runs and the timer stops. That isn't the daemon shutting down (see terminate).
        this.ended = true; if (this.timer) clearInterval(this.timer); this.timer = null; return;
      }
      const at = this.now();
      if (!this.activated || this.lastTick === null || at - this.lastTick > 120_000 || at < this.lastTick) this.store.resetClocks();
      this.activated = true; this.lastTick = at;
      // The daily cap counts idle reaps only, and pauses idle reaping only: on-demand seats still sleep after their work.
      if (this.store.recentEffects(at) >= settings.maxReapsPer24h) this.pauseAtCap();
      else if (this.capPaused) { this.resetIdleClocks(); this.capPaused = false; }
      const cwdProbes = new Map<string, WorkspaceProbe>();
      const rigs = z.array(z.object({ id: z.string(), name: z.string(), workspace_json: z.string().nullable() }))
        .parse(this.deps.db.prepare("SELECT id,name,workspace_json FROM rigs WHERE archived_at IS NULL ORDER BY id").all());
      for (const rig of rigs) {
        const seats = getNodeInventory(this.deps.db, rig.id);
        if (rig.name === "coordination" || settings.protectedRigs.includes(rig.name)) {
          for (const seat of seats) this.store.reset(seat.nodeId);
          continue;
        }
        // On-demand seats sleep after their work in any rig that isn't protected; idle reaping keeps its opt-in rigs, and the
        // daily cap pauses idle reaping only.
        const onDemandSeats = seats.filter(seat => this.isOnDemand(seat.nodeId));
        const idleSeats = settings.optInRigs.includes(rig.name) && !this.capPaused ? seats.filter(seat => !onDemandSeats.includes(seat)) : [];
        for (const seat of seats) if (!onDemandSeats.includes(seat) && !idleSeats.includes(seat)) this.store.reset(seat.nodeId);
        // The workspace checks guard idle reaping only. A sleep after work deletes nothing (the workspace survives a standby
        // stop), so on-demand seats are never probed: a repository the probe can't read must not stop them sleeping, or
        // count as a failed pass.
        for (const seat of onDemandSeats) {
          if (this.ended || this.shuttingDown) break;
          await this.consider(seat, settings, async () => ({ verdict: "clean" as WorkspaceProbe, shared: false }));
        }
        if (idleSeats.length > 0) {
          const probe = this.deps.workspaceProbe ?? probeReapWorkspace;
          let sharedPaths: readonly string[], shared: WorkspaceProbe;
          try {
            sharedPaths = reapWorkspacePaths(rig.workspace_json, []);
            shared = sharedPaths.length ? await probe(sharedPaths) : "clean";
          } catch (error) {
            if (!(error instanceof Error)) throw error;
            sharedPaths = []; shared = "defer-probe-failed";
          }
          if (shared !== "clean") {
            for (const seat of idleSeats) { this.store.reset(seat.nodeId); this.emitDecisionOnce(seat.nodeId, shared, { rigId: rig.id }); }
            this.failed ||= shared === "defer-probe-failed";
          } else for (const seat of idleSeats) {
            if (this.ended || this.shuttingDown || this.capPaused) break;
            // A seat's cwd protects that seat only. The rig's declared paths above protect every seat.
            const ownPath = seat.cwd && !sharedPaths.includes(seat.cwd) ? seat.cwd : null;
            const ownPaths = ownPath ? [ownPath] : [];
            let own: WorkspaceProbe = "clean";
            const cached = ownPath ? cwdProbes.get(ownPath) : undefined;
            try { if (cached) own = cached; else if (ownPaths.length || !sharedPaths.length) own = await probe(ownPaths); }
            catch (error) { if (!(error instanceof Error)) throw error; own = "defer-probe-failed"; }
            if (ownPath) cwdProbes.set(ownPath, own);
            if (own !== "clean") {
              this.store.reset(seat.nodeId); this.emitDecisionOnce(seat.nodeId, own, { rigId: rig.id });
              continue;
            }
            await this.consider(seat, settings, async () => {
              let sharedPending = true;
              const check = async (): Promise<{ verdict: WorkspaceProbe; shared: boolean }> => {
                const currentRig = z.object({ workspace_json: z.string().nullable() }).parse(
                  this.deps.db.prepare("SELECT workspace_json FROM rigs WHERE id=? AND archived_at IS NULL").get(rig.id));
                const currentSeat = getNodeInventory(this.deps.db, rig.id).find(s => s.nodeId === seat.nodeId);
                if (!currentSeat) return { verdict: "defer-probe-failed", shared: false };
                const currentShared = reapWorkspacePaths(currentRig.workspace_json, []);
                if (currentShared.length) {
                  const verdict = await probe(currentShared);
                  if (verdict !== "clean") return { verdict, shared: true };
                }
                sharedPending = false;
                const currentOwn = currentSeat.cwd && !currentShared.includes(currentSeat.cwd) ? [currentSeat.cwd] : [];
                return { verdict: currentOwn.length || !currentShared.length ? await probe(currentOwn) : "clean", shared: false };
              };
              return settleWithin(check(), this.deps.workspaceRecheckDeadlineMs ?? WORKSPACE_RECHECK_DEADLINE_MS,
                () => ({ verdict: "defer-probe-failed" as WorkspaceProbe, shared: sharedPending }));
            });
          }
        }
        if (this.ended || this.shuttingDown) break;
      }
      this.failures = this.failed ? this.failures + 1 : 0;
      if (this.failures >= 3) this.terminate("failed-passes");
    } catch (error) {
      this.store.resetClocks();
      this.emit({ phase: "decision", decision: "defer-probe-failed" });
      if (++this.failures >= 3) this.terminate("failed-passes");
      if (!(error instanceof Error)) throw error;
      console.warn("[seat-reaper] defer-probe-failed", { passId: this.passId, error: error.name });
    }
  }

  /** Review finding (slice 2): a decision event per seat per tick flooded the ledger
   * (~72k rows/day on a 50-seat fleet). Emit a seat's decision when it CHANGES, and at
   * most once an hour while it stays the same — the receipt events are unaffected. */
  private readonly lastDecision = new Map<string, { decision: string; at: number }>();
  /** Each seat's latest decision this pass (not deduplicated), for `rig seat status`: why a seat isn't sleeping now. */
  private readonly currentDecision = new Map<string, { decision: string; at: number }>();
  /** Why the reaper last left this seat awake, or null when it hasn't (or the seat slept since). */
  decisionFor(nodeId: string): { decision: string; at: number } | null { return this.currentDecision.get(nodeId) ?? null; }
  private emitDecisionOnce(nodeId: string, decision: string, extra: Record<string, unknown> = {}): void {
    this.currentDecision.set(nodeId, { decision, at: this.now() });
    const previous = this.lastDecision.get(nodeId);
    const now = this.now();
    if (previous && previous.decision === decision && now - previous.at < 3_600_000) return;
    this.lastDecision.set(nodeId, { decision, at: now });
    // An on_demand seat's decisions are its sleep after work's (work_done), as its capture and effect are.
    this.emit({ phase: "decision", nodeId, decision, ...extra }, extra["onDemand"] === true ? "work_done" : "idle_reap");
  }

  private async consider(seat: NodeInventoryEntry, settings: SeatReaperSettings,
    workspaceCheck: () => Promise<{ verdict: WorkspaceProbe; shared: boolean }>): Promise<void> {
    const guard = this.deps.guard;
    const onDemand = this.isOnDemand(seat.nodeId);
    // Every decision about an on_demand seat names its sleep after work (work_done), the early ones included.
    const od = onDemand ? { onDemand: true as const } : {};
    if (!guard || !seat.canonicalSessionName) {
      this.store.reset(seat.nodeId);
      if (!guard) { this.failed = true; this.emitDecisionOnce(seat.nodeId, "defer-probe-failed", od); }
      return;
    }
    let attempted = false;
    // An on_demand seat sleeps after its quiet window (seconds); any other seat after the idle threshold (minutes).
    const quietLongEnough = (since: number, s: SeatReaperSettings) => onDemand
      ? this.now() - since >= s.onDemandQuietSeconds * 1000
      : Math.floor((this.now() - since) / 60_000) >= s.idleThresholdMinutes;
    const optedIn = (s: SeatReaperSettings) => onDemand || s.optInRigs.includes(seat.rigName);
    const reason = onDemand ? "work_done" as const : "idle_reap" as const;
    const stopped: { session: string | null } = { session: null };
    try {
      await guard.lifecycle([seat.nodeId], async () => {
        const current = getNodeInventory(this.deps.db, seat.rigId).find(s => s.nodeId === seat.nodeId);
        if (!current?.canonicalSessionName) { this.store.reset(seat.nodeId); return; }
        const proof = reapEligibility(this.deps.db, current, this.deps.activity.getSeatStateBySession(current.canonicalSessionName), { onDemand });
        if (!proof.eligible || !proof.session || !proof.generation) {
          this.store.reset(seat.nodeId);
          this.emitDecisionOnce(seat.nodeId,
            proof.snapshot.activity === "unknown" ? "defer-probe-failed" : proof.snapshot.inbox > 0 ? "pending-work" : "ineligible",
            { rigId: seat.rigId, ...od });
          return;
        }
        const since = this.store.observe({ nodeId: seat.nodeId, sessionId: proof.session.id, generation: proof.generation, activitySeq: proof.activitySeq }, this.now());
        if (since === null || !quietLongEnough(since, settings)) { this.currentDecision.set(seat.nodeId, { decision: "quiet-window", at: this.now() }); return; }
        // #3836 review: a seat owing a post-compact restore stage reads idle at the prompt
        // with an empty inbox; reaping it would stop the seat before its restore runs. The
        // idle clock keeps running (observe above) — the stage makes the seat not reapable-YET,
        // not not-idle — so it reaps on the first tick after the stage settles.
        if (this.deps.postCompactStagePending?.(current.canonicalSessionName)) {
          this.emitDecisionOnce(seat.nodeId, "post-compact-stage-owed", { rigId: seat.rigId, ...od });
          return;
        }
        if (since === null || !quietLongEnough(since, settings)) return;
        const common = { rigId: seat.rigId, rigName: seat.rigName, nodeId: seat.nodeId, sessionName: current.canonicalSessionName,
          idleMinutes: Math.floor((this.now() - since) / 60_000), ...(onDemand ? {} : { thresholdMinutes: settings.idleThresholdMinutes }),
          // What was checked: an on_demand seat's workspace isn't probed and its rig needn't be opted in, so the receipt
          // says so rather than recording checks that didn't happen.
          eligibility: { ...proof.snapshot, workspace: onDemand ? "not_checked" as const : "clean" as const, protectedRig: false as const,
            optedIn: !onDemand || settings.optInRigs.includes(seat.rigName), deliveryLease: true as const },
          ...(onDemand ? { onDemand: true as const, quietSeconds: settings.onDemandQuietSeconds } : {}) };
        if (settings.observe) { this.emitDecisionOnce(seat.nodeId, "would-reap-observe", common); return; }
        const liveSettings = (this.deps.settings ?? readSeatReaperSettings)();
        if (!liveSettings.enabled || liveSettings.observe || !optedIn(liveSettings) || liveSettings.protectedRigs.includes(seat.rigName)) {
          this.store.reset(seat.nodeId); return;
        }
        if (!onDemand && this.store.recentEffects(this.now()) >= liveSettings.maxReapsPer24h) { this.pauseAtCap(); return; }
        const precondition = this.deps.lifecycle.stopPrecondition(current.canonicalSessionName);
        if ("code" in precondition || precondition.expected.nodeId !== seat.nodeId || precondition.expected.sessionId !== proof.session.id) {
          this.store.reset(seat.nodeId); this.failed = true; return;
        }
        // A person may be writing to the seat: on a runtime whose input box the guard can read (Claude, Codex), the box
        // must read positively empty, whatever its typing protection, before the stop ends its agent and the draft with
        // it. Text, or a box that can't be read, keeps it up (unknown isn't empty); it's read again on the next pass, and an on_demand seat's quiet window isn't started again for it. Read
        // before the capture, so a draft costs none. Other runtimes have no input-box condition yet (inputBoxMustReadEmpty).
        if (inputBoxMustReadEmpty(current.runtime) && await guard.inputPositivelyEmpty?.(current.canonicalSessionName) !== true) {
          this.emitDecisionOnce(seat.nodeId, "input-not-empty", common); return;
        }
        const captured = await this.deps.capture(current);
        if (captured.outcome !== "captured" || captured.token !== proof.session.resume_token) {
          this.store.reset(seat.nodeId); this.failed = true;
          this.emitDecisionOnce(seat.nodeId, "defer-probe-failed", common); return;
        }
        const workspace = onDemand ? { verdict: "clean" as const, shared: false } : await workspaceCheck();
        if (workspace.verdict !== "clean") {
          if (workspace.shared) for (const member of getNodeInventory(this.deps.db, seat.rigId)) this.store.reset(member.nodeId);
          else this.store.reset(seat.nodeId);
          this.failed ||= workspace.shared && workspace.verdict === "defer-probe-failed";
          this.emitDecisionOnce(seat.nodeId, workspace.verdict, common); return;
        }
        const finalSettings = (this.deps.settings ?? readSeatReaperSettings)();
        if (!finalSettings.enabled || finalSettings.observe || !optedIn(finalSettings)
          || finalSettings.protectedRigs.includes(seat.rigName) || !quietLongEnough(since, finalSettings)) {
          this.store.reset(seat.nodeId); return;
        }
        if (!onDemand && this.store.recentEffects(this.now()) >= finalSettings.maxReapsPer24h) { this.pauseAtCap(); return; }
        const refreshed = getNodeInventory(this.deps.db, seat.rigId).find(s => s.nodeId === seat.nodeId);
        if (!refreshed) { this.store.reset(seat.nodeId); return; }
        const after = reapEligibility(this.deps.db, refreshed, this.deps.activity.getSeatStateBySession(current.canonicalSessionName), { onDemand });
        if (!after.eligible || after.activitySeq !== proof.activitySeq || after.session?.id !== proof.session.id || after.generation !== proof.generation) {
          this.store.reset(seat.nodeId); return;
        }
        if (this.shuttingDown) { this.store.reset(seat.nodeId); return; }
        if (this.deps.postCompactStagePending?.(current.canonicalSessionName)) {
          this.emitDecisionOnce(seat.nodeId, "post-compact-stage-owed", common); return;
        }
        this.emit({ ...common, phase: "capture", sessionId: proof.session.id, resumeToken: captured.token, resumeType: captured.resumeType }, reason);
        // Read again just before the stop: a draft started during the capture keeps it up too. It's read first, so the
        // shutdown check and the last activity check below run after it, with no await between them and the stop (a
        // prompt submitted while the box was read shows there as moved activity).
        if (inputBoxMustReadEmpty(current.runtime) && await guard.inputPositivelyEmpty?.(current.canonicalSessionName) !== true) {
          this.emitDecisionOnce(seat.nodeId, "input-not-empty", common); return;
        }
        if (this.shuttingDown) { this.store.reset(seat.nodeId); return; }
        const finalProof = reapEligibility(this.deps.db, current, this.deps.activity.getSeatStateBySession(current.canonicalSessionName), { onDemand });
        if (!finalProof.eligible || finalProof.activitySeq !== proof.activitySeq) { this.store.reset(seat.nodeId); return; }
        attempted = true;
        // The checked stop reruns this at its last step before each effect (after its liveness probe): the seat must
        // still be eligible with its activity unmoved, and the daemon not shutting down. A refusal there leaves the seat
        // running and comes back as selection_changed with no effect: the seat started working again (or the daemon is
        // going down), not a failed stop.
        let recheckRefused = false;
        const recheck = (phase?: "before_signal" | "signalled") => {
          // Once the stop has signalled the pane, its KILL finishes that effect: the stop's own identity checks still run,
          // but neither moved activity (the agent exiting can move it) nor a shutdown, which waits for this pass, cancels it.
          if (phase === "signalled") return null;
          const now = reapEligibility(this.deps.db, current, this.deps.activity.getSeatStateBySession(current.canonicalSessionName!), { onDemand });
          if (now.eligible && now.activitySeq === proof.activitySeq && !this.shuttingDown) return null;
          recheckRefused = true;
          return { ok: false as const, code: "selection_changed" as const,
            message: this.shuttingDown ? "The daemon is shutting down." : "The seat's activity moved or it isn't eligible any more: it stays up." };
        };
        // Before each effect, the box is read again (awaited), whatever the seat's typing protection: a draft typed while the
        // stop ran keeps the seat up. The activity recheck above then runs once more, synchronously, at the adapter's final
        // point before the signal, after its own awaited reads.
        let draftRefused = false;
        const recheckBeforeEffect = async (phase?: "before_signal" | "signalled") => {
          if (phase === "signalled" || !inputBoxMustReadEmpty(current.runtime)) return null;
          if (await guard.inputPositivelyEmpty?.(current.canonicalSessionName!) === true) return null;
          draftRefused = true;
          return { ok: false as const, code: "selection_changed" as const,
            message: "The seat's input box isn't empty (a draft, or it can't be read): it stays up." };
        };
        const result = await this.deps.lifecycle.stopSeat({ seatRef: current.canonicalSessionName, expected: precondition.expected,
          reason, operator: "daemon:seat-reaper", recheck, recheckBeforeEffect });
        if (!result.ok && draftRefused && !result.partialEffect && result.code !== "pane_option_unrestored") {
          this.store.reset(seat.nodeId); this.emitDecisionOnce(seat.nodeId, "input-not-empty", common); return;
        }
        // Refused before any signal (the seat waking, or the daemon going down), but the pane's remain-on-exit couldn't be
        // confirmed as put back: this stop sent no signal, and that is said, not passed off as a clean refusal.
        if (!result.ok && result.code === "pane_option_unrestored") {
          this.store.reset(seat.nodeId); this.emitDecisionOnce(seat.nodeId, "pane-option-unrestored", { ...common, message: result.message }); return;
        }
        if (!result.ok && recheckRefused && !result.partialEffect) {
          this.store.reset(seat.nodeId); this.emitDecisionOnce(seat.nodeId, "activity-moved", common); return;
        }
        const budgetConsumed = result.ok || !!result.partialEffect;
        const attentionRequired = !result.ok && (result.code === "stop_uncertain" || !!result.partialEffect);
        this.store.reset(seat.nodeId);
        if (result.ok) this.currentDecision.delete(seat.nodeId);
        // A stop that completed, or one that's uncertain or left a partial effect: work filed during it is woken again
        // (to a seat still running, the nudge delivers normally; to a stopped one, it resumes it).
        if (result.ok || attentionRequired) stopped.session = current.canonicalSessionName;
        if (attentionRequired) this.store.attention(seat.nodeId);
        this.emit({ ...common, phase: "effect", result, budgetConsumed, attentionRequired,
          stopPhase: result.ok ? "completed" : result.stopPhase ?? "none" }, reason);
        this.failed ||= !result.ok;
        if (attentionRequired) { this.terminate("stop_uncertain"); return; }
        if (!onDemand && this.store.recentEffects(this.now()) >= liveSettings.maxReapsPer24h) this.pauseAtCap();
      });
    } catch (error) {
      // The seat's guard refused the lease before any stop began (its typing protection holds it, a draft-aware seat has
      // a draft, its target moved): the seat stays awake for now. That's a refusal, not a failed pass, so a protected seat
      // can't end the reaper by three of them.
      const code = (error as { code?: string } | null)?.code;
      if (!attempted && code && GUARD_REFUSALS.has(code)) {
        this.store.reset(seat.nodeId); this.emitDecisionOnce(seat.nodeId, "guard-holds", { rigId: seat.rigId, code, ...od });
        return;
      }
      this.store.reset(seat.nodeId); this.failed = true;
      // A stop that threw after it began is uncertain too: the work filed during it is woken again, below.
      if (attempted) { this.store.attention(seat.nodeId); this.terminate("stop_uncertain"); stopped.session ??= seat.canonicalSessionName ?? null; }
      this.emitDecisionOnce(seat.nodeId, "defer-probe-failed", { rigId: seat.rigId, ...od });
      if (!(error instanceof Error)) throw error;
    } finally {
      // Outside the seat's lease, now released: work that arrived while it stopped is woken again, which resumes it. Not
      // while the daemon shuts down: after the restart, the startup drain and the wake ladder cover those rows.
      if (stopped.session && this.deps.rewakeAfterStop && !this.shuttingDown) {
        await this.deps.rewakeAfterStop(stopped.session).catch(error => console.warn("[seat-reaper] wake after stop failed", error instanceof Error ? error.name : typeof error));
      }
    }
  }

  private terminate(reason: string): void {
    // The reaper's durable end: no new pass starts (ended), and its timer stops. It isn't the daemon shutting down, so
    // work that a stop in this pass may have caught is still woken again after it (consider's finally).
    this.store.terminate(reason); this.ended = true;
    if (this.timer) clearInterval(this.timer); this.timer = null;
    this.emit({ phase: "terminal", decision: reason });
  }
  /** The daily cap's clocks: entering or leaving it restarts ordinary idle seats' clocks (their reaping paused or resumes),
   *  never an on-demand seat's, whose sleep after work doesn't depend on the cap. A seat whose class can't be read is
   *  treated as ordinary (its clock restarts, so it stays up longer). */
  private resetIdleClocks(): void {
    for (const { node_id: nodeId } of this.deps.db.prepare("SELECT node_id FROM seat_reap_state").all() as Array<{ node_id: string }>) {
      if (!this.isOnDemand(nodeId)) this.store.reset(nodeId);
    }
  }
  private pauseAtCap(): void {
    if (this.capPaused) return;
    this.capPaused = true;
    this.resetIdleClocks();
    this.emit({ phase: "decision", decision: "reap-cap" });
  }
  private emit(event: Omit<SeatReapedEvent, "type" | "passId" | "timestampMs" | "operator" | "reason">, reason: SeatReapedEvent["reason"] = "idle_reap"): void {
    this.deps.eventBus.emit({ ...event, type: "seat.reaped", passId: this.passId, timestampMs: this.now(), operator: "daemon:seat-reaper", reason });
  }

  private isOnDemand(nodeId: string): boolean {
    try { return this.deps.onDemand?.(nodeId) === true; } catch { return false; }
  }
}
