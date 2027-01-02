// One process listing shared by every agent checked in one observation pass.
//
// A poll that checks several agents one after another used to start its own process listing for each agent, and
// each agent's identity proof needs two listings (`verifyCodexPaneProcess`, `verifyPaneIdleShell`: the second
// must see a later table than the first). This pass lets agents share a listing only when each agent still gets
// what its own call sequence needs:
//   - ORDER: an agent's next listing must START after the listing it last received had FINISHED, so its two
//     samples are two observations, never one table read twice. A later agent may start from a listing an earlier
//     agent already took, but its next listing must START after its own first check began: tables taken before
//     that point cannot show a change that happened since.
//   - FRESHNESS: a listing older than `freshnessMs` is never reused (the same limit ProcessCensus uses). A finished
//     listing's age counts from when it finished, as ProcessCensus counts it, so a listing that took longer than the
//     limit can still be the next agent's first table; one still running can be joined only within the limit of its
//     start. Only first tables reuse this way: ORDER still makes every agent's second listing start after its own
//     first check began.
//   - HONEST FAILURE: a failed listing is never reused and never counts as success. The agents that were waiting
//     on it share ONE fallback read, begun after the failure (so after each of their calls), and that read's failure
//     is each agent's failure. Agents with different fallbacks each run their own. "Failed" means
//     the shared lister REJECTED: an empty array is a legitimate success and is never read as a failure, so the
//     shared lister must reject on a failed enumeration (the lenient listers that return [] cannot be shared).
//   - SCOPE: a pass belongs to one poll. The next poll builds a new pass, so it starts with a fresh listing.
//   - BEGUN AFTER THE CALL: a check that must see the table after something it just did (a home read and its own
//     second pane lookup) asks with `begunAfterCall`. It gets only a listing that begins after that call, never one
//     already running or finished, whatever ORDER and FRESHNESS would allow.
//   - GATHERED: work run through `participate` takes part in a gather. Its begun-after-call request waits at a gate,
//     and one listing begins once every running participant is waiting there, has finished, or `gatherMaxWaitMs`
//     has passed. Every waiter asked before that listing began, so it satisfies each one. Outside `participate`,
//     the request begins its own listing at once.
//   - ONE GATHERED LISTING AT A TIME per lister: a gather that is due while that lister's gathered listing (or the
//     shared fallback after one failed) is still running stays open, so later arrivals join it, and its listing
//     begins when the running one ends. Waiting behind a running listing is the accepted cost.
// Listings are kept per underlying lister, because different listers return different rows.

import { AsyncLocalStorage } from "node:async_hooks";

const DEFAULT_FRESHNESS_MS = 2_000;
const DEFAULT_GATHER_MAX_WAIT_MS = 250;
const participation = new AsyncLocalStorage<ObservationPass>();

type Lister<Row> = () => Row[] | Promise<Row[]>;

interface Listing<Row> {
  readonly startedSeq: number;
  readonly startedAt: number;
  doneSeq: number | null;
  doneAt: number | null;
  failed: boolean;
  readonly rows: Promise<Row[]>;
}

export interface ObservationPassOpts {
  freshnessMs?: number;
  now?: () => number;
  /** How long a gathered begun-after-call listing waits for participants still on their way to the gate. */
  gatherMaxWaitMs?: number;
}

export interface ListOptions {
  /** Only a listing that begins after this call (see BEGUN AFTER THE CALL above). */
  begunAfterCall?: boolean;
}

interface Gather<Row> {
  waiting: number;
  timer: ReturnType<typeof setTimeout> | null;
  release: () => void;
  listing: Promise<Listing<Row>>;
}

/** Ignores the outcome: used only to learn when a running read has ended. */
const settled = (p: Promise<unknown>) => p.then(() => undefined, () => undefined);

export class ObservationPass {
  private readonly freshnessMs: number;
  private readonly now: () => number;
  private seq = 0;
  private readonly gatherMaxWaitMs: number;
  private readonly listings = new Map<Lister<never>, Listing<never>[]>();
  private readonly gathers = new Map<Lister<never>, Gather<never>>();
  /** Per lister: the gathered listing, or the shared fallback after a failed one, still running. */
  private readonly gatheredRunning = new Map<Lister<never>, Promise<void>>();
  /** Per failed listing and fallback: the one fallback read its waiters share. */
  private readonly sharedFallbacks = new WeakMap<Listing<never>, Map<Lister<never>, Promise<unknown[]>>>();
  private participants = 0;

  constructor(opts: ObservationPassOpts = {}) {
    this.freshnessMs = opts.freshnessMs ?? DEFAULT_FRESHNESS_MS;
    this.now = opts.now ?? Date.now;
    this.gatherMaxWaitMs = opts.gatherMaxWaitMs ?? DEFAULT_GATHER_MAX_WAIT_MS;
  }

  /** Runs `work` as a participant: its begun-after-call listings gather with the other participants running now. */
  async participate<T>(work: () => Promise<T>): Promise<T> {
    this.participants++;
    try {
      return await participation.run(this, work);
    } finally {
      this.participants--;
      for (const gather of this.gathers.values()) this.maybeRelease(gather);
    }
  }

  /** A lister for ONE agent's checks in this pass. Create one per agent, never share it between agents: it
   *  remembers when its first check began and when its last listing finished. `base` is the shared listing and must reject when it fails;
   *  `fallback` is the read after a failed shared listing (default: `base`), shared by that listing's waiters that pass
   *  the same fallback, so an agent keeps the failure behavior it has without a pass. */
  lister<Row>(base: Lister<Row>, fallback: Lister<Row> = base): (opts?: ListOptions) => Promise<Row[]> {
    let lastDoneSeq = 0;
    let firstCallSeq: number | null = null;
    return async (opts: ListOptions = {}) => {
      const afterSeq = firstCallSeq === null ? 0 : Math.max(lastDoneSeq, firstCallSeq);
      const callSeq = ++this.seq;
      firstCallSeq ??= callSeq;
      const listing = opts.begunAfterCall ? await this.listingBegunAfter(base, callSeq) : this.listingFor(base, afterSeq);
      try {
        const rows = await listing.rows;
        lastDoneSeq = Math.max(lastDoneSeq, listing.doneSeq ?? ++this.seq);
        return rows;
      } catch {
        // The shared listing failed: its waiters share one read begun after the failure, and its failure stands.
        try {
          return await this.sharedFallback(base, listing, fallback);
        } finally {
          lastDoneSeq = ++this.seq;
        }
      }
    };
  }

  /** A listing begun after `callSeq`: a new one, gathered with the other participants when the caller is one. */
  private listingBegunAfter<Row>(base: Lister<Row>, callSeq: number): Promise<Listing<Row>> | Listing<Row> {
    if (participation.getStore() !== this || this.participants <= 1) return this.listingFor(base, callSeq);
    let gather = this.gathers.get(base as Lister<never>) as Gather<Row> | undefined;
    if (!gather) {
      let release!: () => void;
      const started = new Promise<void>(resolve => { release = resolve; });
      const created: Gather<Row> = { waiting: 0, timer: null, release: () => {}, listing: undefined as unknown as Promise<Listing<Row>> };
      created.release = () => {
        if (this.gathers.get(base as Lister<never>) !== (created as Gather<never>)) return;
        const running = this.gatheredRunning.get(base as Lister<never>);
        // Due, but this lister's gathered read is still running: stay open (later arrivals join) and begin after it.
        if (running) { void running.then(() => created.release()); return; }
        this.gathers.delete(base as Lister<never>);
        if (created.timer) clearTimeout(created.timer);
        release();
      };
      // Begun when released, so after every waiter's call: no earlier listing can satisfy this one.
      created.listing = started.then(() => {
        const listing = this.listingFor(base, this.seq);
        this.occupy(base, listing.rows);
        return listing;
      });
      created.timer = setTimeout(created.release, this.gatherMaxWaitMs);
      this.gathers.set(base as Lister<never>, created as Gather<never>);
      gather = created;
    }
    gather.waiting++;
    this.maybeRelease(gather as Gather<never>);
    return gather.listing;
  }

  /** Marks `read` as this lister's running gathered read until it ends. */
  private occupy(base: Lister<never> | Lister<unknown>, read: Promise<unknown>): void {
    const key = base as Lister<never>;
    // Held until every read occupying this lister has ended, not only the newest.
    const done = Promise.all([this.gatheredRunning.get(key), settled(read)]).then(() => { if (this.gatheredRunning.get(key) === done) this.gatheredRunning.delete(key); });
    this.gatheredRunning.set(key, done);
  }

  /** One fallback read per failed listing and fallback, begun after the failure, shared by that listing's waiters. */
  private sharedFallback<Row>(base: Lister<Row>, failed: Listing<Row>, fallback: Lister<Row>): Promise<Row[]> {
    let byFallback = this.sharedFallbacks.get(failed as Listing<never>);
    if (!byFallback) this.sharedFallbacks.set(failed as Listing<never>, byFallback = new Map());
    let read = byFallback.get(fallback as Lister<never>) as Promise<Row[]> | undefined;
    if (!read) {
      read = new Promise<Row[]>((resolve) => resolve(fallback()));
      byFallback.set(fallback as Lister<never>, read as Promise<unknown[]>);
      this.occupy(base, read);
    }
    return read;
  }

  private maybeRelease(gather: Gather<never>): void {
    if (gather.waiting >= this.participants) gather.release();
  }

  private listingFor<Row>(base: Lister<Row>, afterSeq: number): Listing<Row> {
    const all = (this.listings.get(base as Lister<never>) ?? []) as Listing<Row>[];
    const now = this.now();
    const usable = [...all].reverse().find((l) => !l.failed && l.startedSeq > afterSeq
      && now - (l.doneAt ?? l.startedAt) <= this.freshnessMs);
    if (usable) return usable;
    const listing: Listing<Row> = {
      startedSeq: ++this.seq,
      startedAt: now,
      doneSeq: null,
      doneAt: null,
      failed: false,
      rows: undefined as unknown as Promise<Row[]>,
    };
    (listing as { rows: Promise<Row[]> }).rows = new Promise<Row[]>((resolve) => resolve(base())).then(
      (rows) => {
        listing.doneSeq = ++this.seq;
        listing.doneAt = this.now();
        return rows;
      },
      (err) => {
        listing.failed = true;
        listing.doneSeq = ++this.seq;
        throw err;
      },
    );
    this.listings.set(base as Lister<never>, [...all.filter((l) => !l.failed), listing] as Listing<never>[]);
    return listing;
  }
}
