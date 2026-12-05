// OPR.0.5.3.10 — the ONE process census.
//
// The measured collapse (parent incident; live
// slow-span sample: 171 resume_metadata.list_processes calls, mean 9.39s, max
// 40.31s): every consumer that needed the process table spawned its own
// `ps -Ao` — the model-divergence poll once PER SEAT, the snapshot refresher up
// to eight times PER CODEX SEAT — and under load the spawns stretched, piled
// up, and took the control plane down with them. Process enumeration is a
// GLOBAL read: one census serves every consumer in a cycle.
//
// Contract (mini-req 3):
//   - COALESCE: concurrent callers share one in-flight enumeration.
//   - FRESHNESS: a recent SUCCESSFUL census (within freshnessMs) is reused.
//   - HONEST FAILURE: a failed enumeration rejects every coalesced caller,
//     caches NOTHING, and the next call retries — failure never becomes
//     cached success.
import type { ProcessRow } from "./model-divergence/current-generation-record.js";

export interface ProcessCensusOpts {
  /** The underlying enumeration (default: the shared process-table lister). */
  list?: (opts?: { fresh?: boolean }) => Promise<ProcessRow[]>;
  /** Reuse window for a successful census. Default 2000ms. */
  freshnessMs?: number;
  /** Injectable clock (tests). */
  now?: () => number;
}

export class ProcessCensus {
  private readonly listFn: (opts?: { fresh?: boolean }) => Promise<ProcessRow[]>;
  private readonly freshnessMs: number;
  private readonly now: () => number;
  private inFlight: Promise<ProcessRow[]> | null = null;
  private lastRows: ProcessRow[] | null = null;
  private lastAt = -Infinity;

  constructor(opts: ProcessCensusOpts = {}) {
    this.listFn = opts.list ?? defaultCensusList;
    this.freshnessMs = opts.freshnessMs ?? 2_000;
    this.now = opts.now ?? Date.now;
  }

  /** `fresh`: start an enumeration now even when one is cached or running, for a caller that must see the table after
   *  something it awaited; later callers share it. */
  async list(opts: { fresh?: boolean } = {}): Promise<ProcessRow[]> {
    if (!opts.fresh) {
      if (this.lastRows && this.now() - this.lastAt <= this.freshnessMs) {
        return this.lastRows;
      }
      if (this.inFlight) return this.inFlight;
    }
    const run: Promise<ProcessRow[]> = (opts.fresh ? this.listFn({ fresh: true }) : this.listFn()).then(
      (rows) => {
        // An enumeration a fresh one replaced still answers its own callers, but doesn't overwrite the newer one.
        if (this.inFlight === run) {
          this.lastRows = rows;
          this.lastAt = this.now();
          this.inFlight = null;
        }
        return rows;
      },
      (err) => {
        // Only the latest enumeration can invalidate the cached rows.
        if (this.inFlight === run) {
          this.lastRows = null;
          this.inFlight = null;
        }
        throw err;
      },
    );
    this.inFlight = run;
    return run;
  }

  /** Concurrent identity rechecks can share a census started after their final pane lookup. */
  async listFresh(): Promise<ProcessRow[]> {
    try { await this.inFlight; } catch { /* The earlier enumeration cannot satisfy this recheck. */ }
    return this.inFlight ?? this.list({ fresh: true });
  }

  /** A CYCLE-SCOPED lister: at most one census underneath for the closure's
   *  lifetime, lazily fetched (a cycle with nothing to read spawns nothing).
   *  This is the "at most one per poll/tick" guarantee (mini-reqs 1-2) —
   *  stronger than the freshness window, which a slow cycle could outlive. */
  cycleLister(): () => Promise<ProcessRow[]> {
    let cycle: Promise<ProcessRow[]> | null = null;
    return () => (cycle ??= this.list());
  }
}

async function defaultCensusList(opts?: { fresh?: boolean }): Promise<ProcessRow[]> {
  // r2-B2: the STRICT lister — a failed `ps` must REJECT here so the census's
  // honest-failure path is reachable in production (the lenient variant's []
  // would have been cached as an empty SUCCESS for the freshness window).
  const { defaultListProcessesStrict } = await import("./resume-metadata-refresher.js");
  return defaultListProcessesStrict(opts);
}
