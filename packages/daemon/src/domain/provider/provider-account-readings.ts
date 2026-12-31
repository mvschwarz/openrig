// Slice 01: durable provider readings (Codex account identity; Claude configured credential labels). Each reading of a resolved allowance (keyed by
// codexUsageIdentityKey) is stored with only selected, normalized fields, so a restart or a login switch keeps the
// last reading, its reset and its last observed exhaustion. A Claude label/reference is not provider account identity. Nothing here reads a provider, an auth file or a
// profile, and nothing is matched by percentages or reset times: the key is the only join.
import type Database from "better-sqlite3";
import type { UsageAllowanceIdentity, ClaudeTokenIdentity, ClaudeTokenProbe, CodexReportedFacts } from "./provider-types.js";
import { isReadablePercent } from "./usage-reading.js";
import type { UsageReading, UsageReadWindow } from "./usage-windows.js";

/** Exhaustion episodes kept per allowance key. */
export const EXHAUSTION_EPISODES_KEPT = 20;

/** One exhaustion episode: a window observed exhausted under one reset (or, with no exhausted window, the provider's
 *  limit evidence), however many refreshes saw it. `lastObservedAt` is its most recent observation. */
export interface ExhaustionEpisode {
  window: string | null;
  resetsAt: string | null;
  evidence: string;
  lastObservedAt: string;
}

interface Row {
  id: number;
  identity_key: string;
  account_id: string | null;
  workspace_id: string | null;
  limit_id: string;
  email: string | null;
  plan_type: string | null;
  identity_source: string;
  observed_at: string;
  limit_evidence: string | null;
  windows_json: string;
  metadata_json?: string | null;
}

/** The fields kept for one window: selected one by one, so nothing else on the object is ever stored. */
function selectWindow(w: UsageReadWindow): UsageReadWindow {
  return {
    ...(w.status ? { status: w.status } : {}),
    window: String(w.window),
    durationMins: typeof w.durationMins === "number" ? w.durationMins : null,
    usedPercent: typeof w.usedPercent === "number" ? w.usedPercent : null,
    resetsAt: typeof w.resetsAt === "string" ? w.resetsAt : null,
    ...(w.resetUnreadable === true ? { resetUnreadable: true } : {}),
    ...(w.percentUnreadable === true ? { percentUnreadable: true } : {}),
  };
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const bool = (v: unknown): boolean | null => (typeof v === "boolean" ? v : null);

/** #5203: the Codex credit facts kept, selected one by one (so nothing else on the object is ever stored); null when
 *  the value isn't an object. Used for writing and for reading back. */
function selectReported(v: unknown): CodexReportedFacts | null {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return null;
  const r = v as Record<string, unknown>;
  const c = r.credits;
  return {
    credits: c !== null && typeof c === "object" && !Array.isArray(c)
      ? { hasCredits: bool((c as Record<string, unknown>).hasCredits), unlimited: bool((c as Record<string, unknown>).unlimited), balance: str((c as Record<string, unknown>).balance) }
      : null,
    spendControlReached: bool(r.spendControlReached),
  };
}

/** A Codex row's stored credit facts; undefined when the row has none (stored before they were kept) or they're
 *  unreadable, so it reads as not read, never as false. */
function codexReportedOf(row: Row): CodexReportedFacts | undefined {
  if (!row.metadata_json) return undefined;
  try {
    const m = JSON.parse(row.metadata_json) as Record<string, unknown> | null;
    return (m && selectReported(m.codexReported)) ?? undefined;
  } catch { return undefined; }
}

/** A row's stored windows, or null when its JSON isn't a list of window objects. Such a row is skipped where it's read,
 *  never repaired or deleted, so one bad row can't take the other rows (or other keys) down with it. */
function windowsOf(row: Row): UsageReadWindow[] | null {
  let parsed: unknown;
  try { parsed = JSON.parse(row.windows_json); } catch { return null; }
  if (!Array.isArray(parsed) || !parsed.every((w) => w !== null && typeof w === "object" && typeof w.window === "string")) return null;
  return (parsed as UsageReadWindow[]).map(selectWindow);
}

function toReading(row: Row, windows: UsageReadWindow[]): UsageReading<UsageAllowanceIdentity | ClaudeTokenIdentity> {
  if (row.identity_source === "configured credential label") {
    const m = JSON.parse(row.metadata_json ?? "null") as { identity: ClaudeTokenIdentity; probe?: ClaudeTokenProbe };
    if (m?.identity?.source !== "configured credential label" || typeof m.identity.credentialLabel !== "string" || typeof m.identity.credentialRef !== "string") throw new Error("unreadable credential reading");
    return { identity: m.identity, probe: m.probe, windows, observedAt: row.observed_at, limitEvidence: row.limit_evidence };
  }
  const codexReported = codexReportedOf(row);
  return {
    identity: { accountId: row.account_id, workspaceId: row.workspace_id, limitId: row.limit_id, email: row.email, planType: row.plan_type, source: row.identity_source as UsageAllowanceIdentity["source"] },
    windows,
    limitEvidence: row.limit_evidence,
    ...(codexReported ? { codexReported } : {}),
    observedAt: row.observed_at,
  };
}

/** The episodes one stored reading shows: each exhausted window under its reset, or the limit evidence alone. */
function episodesOf(row: Row, windows: UsageReadWindow[]): Array<Omit<ExhaustionEpisode, "lastObservedAt"> & { id: string }> {
  const exhausted = windows.filter((w) => (isReadablePercent(w.usedPercent) && w.usedPercent >= 100) || w.status === "rejected");
  if (exhausted.length > 0) {
    return exhausted.map((w) => ({ id: `${w.window}|${w.resetsAt ?? ""}`, window: w.window, resetsAt: w.resetsAt, evidence: row.limit_evidence ?? "at the limit" }));
  }
  if (row.limit_evidence !== null) {
    const reset = windows.map((w) => w.resetsAt).filter((r): r is string => r !== null).sort()[0] ?? null;
    return [{ id: `limit|${row.limit_evidence}|${reset ?? ""}`, window: null, resetsAt: reset, evidence: row.limit_evidence }];
  }
  return [];
}

export class ProviderAccountReadingsStore<I extends UsageAllowanceIdentity | ClaudeTokenIdentity = UsageAllowanceIdentity> {
  constructor(private readonly db: Database.Database, private readonly provider: "codex" | "claude" = "codex") {}

  /** Store one reading of `key`. Only the identity labels, the windows' selected fields, the limit evidence and the
   *  observation time are written. The same observation (time and values) isn't written twice; a newer observation
   *  with equal values is. Then the key's rows are pruned (other keys are untouched). */
  record(key: string, reading: UsageReading<I>): void {
    const identity = reading.identity;
    const id = identity as UsageAllowanceIdentity;
    const metadata = identity.source === "configured credential label" ? JSON.stringify({ identity: {
      source: identity.source, credentialLabel: identity.credentialLabel, credentialRef: identity.credentialRef, limitId: identity.limitId,
    }, ...(reading.probe ? { probe: { exitCode: reading.probe.exitCode, requestOutcome: reading.probe.requestOutcome,
      cliVersion: reading.probe.cliVersion, status: reading.probe.status, overageStatus: reading.probe.overageStatus,
      overageDisabledReason: reading.probe.overageDisabledReason, isUsingOverage: reading.probe.isUsingOverage,
      ...(reading.probe.warnings?.length ? { warnings: reading.probe.warnings } : {}) } } : {}) })
      // #5203: a Codex reading's credit facts, selected field by field; part of the dedup comparison below.
      : reading.codexReported !== undefined && selectReported(reading.codexReported) !== null
        ? JSON.stringify({ codexReported: selectReported(reading.codexReported) })
        : null;
    const windowsJson = JSON.stringify(reading.windows.map(selectWindow));
    const limitEvidence = str(reading.limitEvidence);
    const last = this.db.prepare("SELECT observed_at, windows_json, limit_evidence, metadata_json FROM provider_account_readings WHERE identity_key = ? ORDER BY observed_at DESC, id DESC LIMIT 1")
      .get(key) as Pick<Row, "observed_at" | "windows_json" | "limit_evidence" | "metadata_json"> | undefined;
    if (last && last.observed_at === reading.observedAt && last.windows_json === windowsJson && last.limit_evidence === limitEvidence && last.metadata_json === metadata) return;
    this.db.prepare(`INSERT INTO provider_account_readings
        (provider, identity_key, account_id, workspace_id, limit_id, email, plan_type, identity_source, observed_at, limit_evidence, windows_json, metadata_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(this.provider, key, str(id.accountId), str(id.workspaceId), String(id.limitId), str(id.email), str(id.planType), String(id.source), reading.observedAt, limitEvidence, windowsJson, metadata);
    this.prune(key);
  }

  /** Keep the key's latest reading, its latest reading per window, and the latest reading of each of its newest
   *  EXHAUSTION_EPISODES_KEPT episodes; delete its other readable rows. An unreadable row is left as it is. */
  private prune(key: string): void {
    const rows = this.readable(key);
    if (rows.length === 0) return;
    const keep = new Set<number>([rows[0]!.row.id]);
    const seenWindow = new Set<string>();
    for (const { row, windows } of rows) {
      for (const w of windows) {
        if (!seenWindow.has(w.window)) { seenWindow.add(w.window); keep.add(row.id); }
      }
    }
    const seenEpisode = new Set<string>();
    for (const { row, windows } of rows) {
      for (const e of episodesOf(row, windows)) {
        if (seenEpisode.has(e.id)) continue;
        if (seenEpisode.size >= EXHAUSTION_EPISODES_KEPT) break;
        seenEpisode.add(e.id); keep.add(row.id);
      }
    }
    const drop = rows.filter(({ row }) => !keep.has(row.id)).map(({ row }) => row.id);
    if (drop.length > 0) this.db.prepare(`DELETE FROM provider_account_readings WHERE id IN (${drop.map(() => "?").join(",")})`).run(...drop);
  }

  /** The key's readable rows with their windows, newest observation first. */
  private readable(key: string): Array<{ row: Row; windows: UsageReadWindow[] }> {
    const rows = this.db.prepare("SELECT * FROM provider_account_readings WHERE identity_key = ? ORDER BY observed_at DESC, id DESC").all(key) as Row[];
    return rows.flatMap((row) => { const windows = windowsOf(row); return windows ? [{ row, windows }] : []; });
  }

  /** The key's latest readable stored reading, or null. */
  latest(key: string): UsageReading<I> | null {
    const first = this.readable(key)[0];
    try { return first ? toReading(first.row, first.windows) as UsageReading<I> : null; } catch { return null; }
  }

  /** Every stored key's latest readable reading, as the projection held it. Retention bounds each key's rows. */
  latestAll(): Array<{ key: string; reading: UsageReading<I> }> {
    const keys = this.db.prepare("SELECT DISTINCT identity_key FROM provider_account_readings WHERE provider = ? ORDER BY identity_key").pluck().all(this.provider) as string[];
    return keys.flatMap((key) => { const reading = this.latest(key); return reading ? [{ key, reading }] : []; });
  }

  /** The key's exhaustion episodes, newest first, each with its most recent observation. */
  exhaustionEpisodes(key: string): ExhaustionEpisode[] {
    const out = new Map<string, ExhaustionEpisode>();
    for (const { row, windows } of this.readable(key)) {
      for (const e of episodesOf(row, windows)) {
        if (!out.has(e.id)) out.set(e.id, { window: e.window, resetsAt: e.resetsAt, evidence: e.evidence, lastObservedAt: row.observed_at });
      }
    }
    return [...out.values()];
  }

  /** The key's most recent observed exhaustion, or null. */
  lastExhaustion(key: string): { at: string; window: string | null; evidence: string } | null {
    const newest = this.exhaustionEpisodes(key)[0];
    return newest ? { at: newest.lastObservedAt, window: newest.window, evidence: newest.evidence } : null;
  }
}
