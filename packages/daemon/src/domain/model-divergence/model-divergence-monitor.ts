// B8 / slice-07 A3 — MODEL-DIVERGENCE DETECTOR + four-channel proclamation (founder-ruled).
//
// DETECT THE DIVERGENCE, NOT THE CAUSES (pm-ruled): the trigger is one comparison — the runtime's
// EFFECTIVE model vs the seat's PINNED model — at the earliest reliable read. No cause enumeration:
// specimen #1 was model-invalid (400 silently degraded), specimen #2 was environment-invalid (a
// missing --add-dir degraded the tier); a 400-handler catches one and misses the other, this
// comparison catches both. The cause string, when known, rides the proclamation as DIAGNOSIS only.
//
// "AT READINESS", operationally: the check ARMS when a pinned seat's occupant generation appears
// and FIRES at the first reliable effective-model read. A claude seat has no assistant turn at
// readiness (the effective signal does not exist yet), so the monitor polls and each generation
// stays PENDING until its runtime produces the signal — then exactly ONE verdict per generation.
// Every-occurrence semantics live at the generation grain: every new occupant of a diverged seat
// proclaims again (founder-classed every-occurrence, not digest), while one generation never spams.
//
// FOUR CHANNELS, per the desk's target ruling (2026-08-21): orchestrator = the seat's own rig's
// orch.* seats; operator = the seat resolved from the workspace operator config (derived, never
// hardcoded — may be cross-host); oversight = the fleet oversight judgment seat (cross-host via the
// registered route); person = one alert row to the default person, as a health finding the person
// must hear about is (health-diagnosis.ts), whatever connector the person reads rows through. Every
// channel's delivery OUTCOME is recorded on the proclamation event; an unreachable channel is a named
// failure/deferral, never a silence.

import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { CANONICAL_MODEL_PINS, CLAUDE_ALIAS_MEASURED_ON, isUnmappedClaudeSelector } from "../spec-validation-advisory.js";

export interface PinnedSeat {
  nodeId: string;
  sessionName: string;
  rigId: string;
  rigName: string;
  runtime: string | null;
  pinnedModel: string;
  /** Occupant generation (null = unknown; falls back to sessionName grain). */
  generation: string | null;
}

export interface ChannelOutcome {
  channel: "orchestrator" | "operator" | "oversight" | "person";
  target: string | null;
  status: "delivered" | "failed" | "deferred" | "retained";
  detail?: string;
}

export interface ModelDivergenceProclamation {
  nodeId: string;
  sessionName: string;
  rigId: string;
  rigName: string;
  runtime: string | null;
  pinnedModel: string;
  effectiveModel: string;
  diagnosis: string | null;
  detectedAt: string;
  /** Content-derived (node, generation, pin, effective): the same divergence always has the same id. */
  occurrenceId: string;
  channels: ChannelOutcome[];
}

/** D-a — the effective read carries a NAMED reason on every no-answer outcome, and may be async
 *  (the current-generation join reads the live process table). */
export type EffectiveModelRead =
  /** `pinReadings`: the pin's readings the record may match (default: the pin itself). The Pi
   *  reader supplies Pi's own (`piSeatPinReadings`).
   *  `clientVersion`: the Claude Code version that wrote the record, when it's known. */
  | { ok: true; model: string; pinReadings?: string[]; clientVersion?: string }
  | { ok: false; reason: string };

export interface ModelDivergenceMonitorDeps {
  /** Every running canonical seat carrying a model pin (the detector's whole population). */
  listPinnedSeats: () => PinnedSeat[];
  /** Per-runtime effective read via the CURRENT GENERATION's own record (D-a: never a name/token
   *  lookup that can silently cross a generation boundary). No-answer = named reason = pending.
   *  OPR.0.5.3.10 mini-req 1: `cycle`, when passed, carries the POLL-SCOPED process lister — one
   *  census for every seat in the pass, never a `ps` per seat. */
  readEffectiveModel: (
    seat: PinnedSeat,
    cycle?: { listProcesses: () => Promise<Array<{ pid: number; ppid: number; command: string }>> },
  ) => Promise<EffectiveModelRead> | EffectiveModelRead;
  /** OPR.0.5.3.10 — the shared census; when present, checkOnce() threads a cycle-scoped lister
   *  into every readEffectiveModel call (lazy: a pass with every seat settled spawns nothing). */
  processCensus?: { cycleLister(): () => Promise<Array<{ pid: number; ppid: number; command: string }>> };
  /** In-daemon send to a session (the watchdog delivery seam). */
  sendToSession: (sessionName: string, message: string, occurrenceId?: string) => Promise<{ ok: boolean; error?: string; outcome?: string }>;
  /** The seat's own rig's orchestrator seats (session names). */
  resolveOrchSeats: (rigName: string) => string[];
  /** The configured operator seat (derived from config, never hardcoded). Null = unconfigured. */
  resolveOperatorSeat: () => string | null;
  /** The fleet oversight judgment seat (cross-host target), or null when unroutable. */
  resolveOversightSeat: () => string | null;
  /** Tell the person: one alert row to the default person per occurrence (the same occurrence never makes a second
   *  row). Absent = not wired, a named failure. */
  notifyPerson?: (message: string, occurrenceId: string) => Promise<{ ok: true; target: string; qitemId: string } | { ok: false; target: string | null; error: string }>;
  /** Durable record of the proclamation + its per-channel outcomes. */
  recordProclamation: (p: ModelDivergenceProclamation) => void;
  /** Whether this occurrence was already proclaimed to someone (a channel delivered or retained it), by an earlier daemon
   *  too. The settled set lives in memory, so without this a restart alerts again on an unchanged divergence. */
  wasProclaimed?: (occurrenceId: string, nodeId: string) => boolean;
  /** Optional cause string when a rejection signal is known (diagnosis, NEVER the trigger). */
  diagnose?: (seat: PinnedSeat) => string | null;
  now?: () => Date;
  warn?: (message: string) => void;
}


/** Polls a pinned generation may stay signal-less before it is loudly named as unchecked. */
export const PENDING_VISIBILITY_POLLS = 10;

/** `wasProclaimed` from the record a proclamation already writes: its `seat.model_divergence` event. Only a proclamation
 *  some channel delivered or retained counts, so an alert nobody received is proclaimed again after a restart. */
export function proclaimedInEventLog(db: Pick<Database.Database, "prepare">): (occurrenceId: string, nodeId: string) => boolean {
  const stmt = db.prepare(`SELECT 1 FROM events
    WHERE node_id = ? AND type = 'seat.model_divergence' AND json_extract(payload, '$.occurrenceId') = ?
      AND EXISTS (SELECT 1 FROM json_each(payload, '$.channels') WHERE json_extract(value, '$.status') IN ('delivered', 'retained'))
    LIMIT 1`);
  return (occurrenceId, nodeId) => stmt.get(nodeId, occurrenceId) !== undefined;
}

function occurrenceIdFor(seat: PinnedSeat, effectiveModel: string): string {
  return createHash("sha256").update(JSON.stringify([seat.nodeId, seat.generation ?? seat.sessionName, seat.pinnedModel, effectiveModel])).digest("hex");
}

export function formatProclamation(p: Omit<ModelDivergenceProclamation, "channels" | "occurrenceId">): string {
  return [
    `MODEL DIVERGENCE on ${p.sessionName}: pinned=${p.pinnedModel} effective=${p.effectiveModel}`,
    `The seat is RUNNING (graceful degrade held) but on a model nobody chose.`,
    p.diagnosis ? `Diagnosis (informational): ${p.diagnosis}` : `Diagnosis: none captured — the divergence itself is the trigger.`,
    `Detected ${p.detectedAt} (runtime ${p.runtime ?? "unknown"}, node ${p.nodeId}).`,
  ].join("\n");
}

export class ModelDivergenceMonitor {
  /** Generations already given their one verdict (match or proclaimed divergence). */
  private readonly settled = new Set<string>();
  /** r1 B8 finding — OBSERVABLE PENDING: consecutive polls without a verdict per generation.
   *  Detection silence is the failure class one layer under channel silence: a seat that can't be
   *  checked must be VISIBLE as never-checked, not skipped by a bare continue forever. */
  private readonly pendingPolls = new Map<string, number>();
  private readonly pendingReasons = new Map<string, string>();
  private readonly pendingWarned = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly warn: (message: string) => void;

  constructor(private readonly deps: ModelDivergenceMonitorDeps) {
    this.warn = deps.warn ?? ((m) => console.warn(m));
  }

  startPolling(intervalMs: number): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.checkOnce().catch((err) => this.warn(`[model-divergence] check failed: ${err instanceof Error ? err.message : String(err)}`));
    }, intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Pinned generations currently pending (no verdict yet) with their poll counts and reason — the
   *  observable face of detection-pending (tests + any future status surface). */
  pendingSeats(): Array<{ key: string; polls: number; reason: string | null }> {
    return [...this.pendingPolls.entries()].map(([key, polls]) => ({ key, polls, reason: this.pendingReasons.get(key) ?? null }));
  }

  /** One pass over the pinned population. Returns the proclamations fired this pass (for tests). */
  async checkOnce(): Promise<ModelDivergenceProclamation[]> {
    const fired: ModelDivergenceProclamation[] = [];
    // OPR.0.5.3.10 mini-req 1 — at most ONE process census for the whole pass.
    const cycleList = this.deps.processCensus?.cycleLister();
    const cycle = cycleList ? { listProcesses: cycleList } : undefined;
    for (const seat of this.deps.listPinnedSeats()) {
      try {
        await this.checkSeat(seat, cycle, fired);
      } catch (err) {
        // Defense-in-depth (row 3f66664a): a per-seat throw must NEVER truncate the pass. At the
        // blocked sha a single comparison throw ended the whole detector silently. Report THIS seat
        // as a detector error, loudly, and continue — every remaining pinned seat is still checked.
        // The seat is not settled, so a transient throw self-heals next pass and a persistent one
        // keeps surfacing instead of silently ending the detector.
        this.warn(
          `[model-divergence] check for ${seat.sessionName} (pin ${seat.pinnedModel}) THREW and was ` +
          `skipped this pass — the remaining pinned seats are still checked: ` +
          `${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return fired;
  }

  /** One seat's check. Extracted so checkOnce can isolate a per-seat throw (defense-in-depth): a
   *  throw here is caught per seat and never aborts the pass. Pushes any proclamation into `fired`. */
  private async checkSeat(
    seat: PinnedSeat,
    cycle: Parameters<ModelDivergenceMonitorDeps["readEffectiveModel"]>[1],
    fired: ModelDivergenceProclamation[],
  ): Promise<void> {
    const key = `${seat.nodeId}:${seat.generation ?? seat.sessionName}`;
    if (this.settled.has(key)) return;
    const read = await this.deps.readEffectiveModel(seat, cycle);
    if (!read.ok) {
      this.markPending(key, seat, read.reason, "has NO effective-model read");
      return;
    }
    const pins = read.pinReadings ?? [seat.pinnedModel];
    // A selector with no fixed model id leaves nothing to expect, and the model that answered can't
    // stand in for it (it may be a fallback): UNKNOWN, and the generation stays open.
    if (seat.runtime === "claude-code" && pins.some(isUnmappedClaudeSelector)) {
      this.markPending(key, seat, "pin has no fixed model id", `answered ${read.model} but has nothing to compare it with`);
      return;
    }
    if (seat.runtime === "claude-code" && pins.some((pin) => aliasPredatesMeasurement(pin, read.model, read.clientVersion))) {
      this.markPending(key, seat, `what this alias means on Claude Code ${read.clientVersion} isn't known`, `answered ${read.model} but has nothing to compare it with`);
      return;
    }
    this.pendingPolls.delete(key);
    this.pendingReasons.delete(key);
    if (pins.some((pin) => modelsMatch(pin, read.model, seat.runtime))) {
      this.settled.add(key);
      return;
    }
    const occurrenceId = occurrenceIdFor(seat, read.model);
    let alreadyProclaimed = false;
    try {
      alreadyProclaimed = this.deps.wasProclaimed?.(occurrenceId, seat.nodeId) ?? false;
    } catch (err) {
      this.warn(`[model-divergence] could not read earlier proclamations for ${seat.sessionName}, proclaiming: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!alreadyProclaimed) fired.push(await this.proclaim(seat, read.model, occurrenceId));
    this.settled.add(key);
  }

  /** PENDING, never assumed — and never invisible: past the threshold this generation is named
   *  ONCE as unchecked (r1 measured real codex rollouts whose signal sat outside the bounded read;
   *  without this line such a seat would be skipped silently forever). */
  private markPending(key: string, seat: PinnedSeat, reason: string, state: string): void {
    const polls = (this.pendingPolls.get(key) ?? 0) + 1;
    this.pendingPolls.set(key, polls);
    this.pendingReasons.set(key, reason);
    if (polls >= PENDING_VISIBILITY_POLLS && !this.pendingWarned.has(key)) {
      this.pendingWarned.add(key);
      this.warn(
        `[model-divergence] ${seat.sessionName} (pin ${seat.pinnedModel}) ${state} ` +
        `after ${polls} polls — this seat is pinned but UNCHECKED (${reason}). ` +
        `A divergence here would currently be invisible.`,
      );
    }
  }

  private async proclaim(seat: PinnedSeat, effectiveModel: string, occurrenceId: string): Promise<ModelDivergenceProclamation> {
    const detectedAt = (this.deps.now?.() ?? new Date()).toISOString();
    const base = {
      nodeId: seat.nodeId,
      sessionName: seat.sessionName,
      rigId: seat.rigId,
      rigName: seat.rigName,
      runtime: seat.runtime,
      pinnedModel: seat.pinnedModel,
      effectiveModel,
      diagnosis: this.deps.diagnose?.(seat) ?? null,
      detectedAt,
    };
    const message = formatProclamation(base);
    const channels: ChannelOutcome[] = [];

    const orchSeats = this.deps.resolveOrchSeats(seat.rigName);
    if (orchSeats.length === 0) {
      channels.push({ channel: "orchestrator", target: null, status: "failed", detail: `no orch seats found in rig ${seat.rigName}` });
    } else {
      for (const target of orchSeats) channels.push(await this.deliver("orchestrator", target, message, occurrenceId));
    }

    const operator = this.deps.resolveOperatorSeat();
    channels.push(operator
      ? await this.deliver("operator", operator, message, occurrenceId)
      : { channel: "operator", target: null, status: "failed", detail: "no operator seat configured" });

    const oversight = this.deps.resolveOversightSeat();
    channels.push(oversight
      ? await this.deliver("oversight", oversight, message, occurrenceId)
      : { channel: "oversight", target: null, status: "deferred", detail: "deferred: no oversight route registered from this host" });

    channels.push(await this.tellPerson(message, occurrenceId));

    const proclamation: ModelDivergenceProclamation = { ...base, occurrenceId, channels };
    try {
      this.deps.recordProclamation(proclamation);
    } catch (err) {
      this.warn(`[model-divergence] proclamation record failed for ${seat.sessionName}: ${err instanceof Error ? err.message : String(err)}`);
    }
    return proclamation;
  }

  private async tellPerson(message: string, occurrenceId: string): Promise<ChannelOutcome> {
    if (!this.deps.notifyPerson) return { channel: "person", target: null, status: "failed", detail: "no way to reach the person is wired" };
    try {
      const res = await this.deps.notifyPerson(message, occurrenceId);
      return res.ok
        ? { channel: "person", target: res.target, status: "delivered", detail: `queue row ${res.qitemId}` }
        : { channel: "person", target: res.target, status: "failed", detail: res.error };
    } catch (err) {
      return { channel: "person", target: null, status: "failed", detail: err instanceof Error ? err.message : String(err) };
    }
  }

  private async deliver(channel: ChannelOutcome["channel"], target: string, message: string, occurrenceId: string): Promise<ChannelOutcome> {
    try {
      const res = await this.deps.sendToSession(target, message, `guard-model-${occurrenceId}-${target}`);
      if (res.outcome === "retained") return { channel, target, status: "retained", detail: "Typing guard: retained, not delivered." };
      return res.ok
        ? { channel, target, status: "delivered" }
        : { channel, target, status: "failed", detail: res.error ?? "send failed" };
    } catch (err) {
      return { channel, target, status: "failed", detail: err instanceof Error ? err.message : String(err) };
    }
  }
}

/** Pin comparison: canonicalize the PIN through the one shipped alias map, then EXACT,
 *  case-insensitive, after trimming (f7dfca0c, founder-steered). History on record: exact was
 *  ruled at build; a seat reversed it to whole-token alias matching; r2 reversed THAT back
 *  because generic token containment lets one pin bless multiple distinct models ("codex"
 *  matched gpt-5.6-codex AND gpt-5.1-codex-mini). The landed remedy is the explicit
 *  provider-aware mapping r2's ruling allowed for: CANONICAL_MODEL_PINS
 *  (spec-validation-advisory.ts) is the SINGLE mapping home — spec validation nudges pins
 *  toward canonical ids with it, and this detector canonicalizes the pinned string through the
 *  same data before comparing. Never add a second map here, and never token containment: an
 *  unknown alias or a fallback model canonicalizes to itself and still diverges. (A Claude Code
 *  selector with no fixed model id never reaches this verdict: the monitor reads it as unknown.)
 *  Raw pinned/effective strings travel untouched in any proclamation. */
export function modelsMatch(pinned: string, effective: string, runtime?: string | null): boolean {
  // Claude's [1m] selects the context window, not a different model. Other runtimes keep it literal.
  const modelId = (model: string) => runtime === "claude-code" ? model.trim().replace(/\[1m\]$/i, "") : model;
  if (canonicalModelPin(modelId(pinned)) === modelId(effective).trim().toLowerCase()) return true;
  if (runtime !== "claude-code") return false;
  // On Amazon Bedrock a seat is pinned to an inference-profile id (global.anthropic.claude-opus-5-5) and reports the
  // bare model id, so a recognised profile prefix is dropped from whichever side carries it.
  const pin = canonicalModelPin(modelId(pinned)).replace(BEDROCK_PROFILE, "");
  const seen = modelId(effective).trim().toLowerCase().replace(BEDROCK_PROFILE, "");
  if (pin === seen) return true;
  // A Claude id answers as its dated snapshot (claude-haiku-4-5 as claude-haiku-4-5-20251001), and a pinned snapshot
  // can be read back undated. When only one side carries the date, it's the same model; two different dates are not.
  return CLAUDE_SNAPSHOT.test(pin) !== CLAUDE_SNAPSHOT.test(seen)
    && pin.replace(CLAUDE_SNAPSHOT, "") === seen.replace(CLAUDE_SNAPSHOT, "");
}

/** The -YYYYMMDD date a Claude snapshot id ends with. */
const CLAUDE_SNAPSHOT = /-\d{8}$/;

/** Bedrock's Anthropic model-id prefix: `anthropic.`, alone or after a cross-Region inference-profile geography. */
const BEDROCK_PROFILE = /^(?:(?:global|us|eu|apac|jp|au|us-gov)\.)?anthropic\./;

/** The pin as modelsMatch compares it: trimmed, lower-cased, through CANONICAL_MODEL_PINS. */
export function canonicalModelPin(pinned: string): string {
  const pin = pinned.trim().toLowerCase();
  return (CANONICAL_MODEL_PINS[pin] ?? pin).toLowerCase();
}

/** Whether a Claude seat's answer leaves its alias pin unjudged (#5274): another model of the alias's own family, from a
 *  Claude Code older than the one the table's id was measured on. That version may resolve the alias to an earlier id,
 *  so the table's id isn't what to expect. Any other family, a full model id, an unknown version and the measured
 *  version or a newer one are compared as usual. */
export function aliasPredatesMeasurement(pinned: string, effective: string, clientVersion?: string | null): boolean {
  const alias = pinned.trim().replace(/\[1m\]$/i, "").toLowerCase();
  const measuredOn = CLAUDE_ALIAS_MEASURED_ON[alias];
  if (!measuredOn || !clientVersion || modelsMatch(pinned, effective, "claude-code")) return false;
  const family = (model: string) => /^claude-([a-z]+)-/.exec(model.trim().toLowerCase().replace(BEDROCK_PROFILE, ""))?.[1];
  return family(effective) === family(canonicalModelPin(alias)) && isOlderVersion(clientVersion, measuredOn);
}

/** Both are plain x.y.z releases; anything else isn't called older. */
function isOlderVersion(version: string, than: string): boolean {
  const release = /^\d+\.\d+\.\d+$/;
  if (!release.test(version) || !release.test(than)) return false;
  const a = version.split(".").map(Number), b = than.split(".").map(Number);
  const at = a.findIndex((part, i) => part !== b[i]);
  return at !== -1 && a[at]! < b[at]!;
}
// (The self-expiring CLAUDE_ALIAS_MIGRATION_BRIDGE and its SPEC_VALIDATION_CAPABILITIES sentinel
// gate completed their arc and are DELETED per the bridge's own deletion contract: the 5.3
// advisory landed, the bridge emptied, and f7dfca0c replaced the no-tolerance state with
// canonicalization through the advisory's shipped map.)
