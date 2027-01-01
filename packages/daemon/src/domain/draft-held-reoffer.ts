import type { DraftHeldPassEnd } from "./outbox-handler.js";
import type { AgentActivity } from "./types.js";

/** The daemon's wiring (startup): the structural sweep drives the offer, the queue repository runs each pass at the seat's
 *  current activity, and the sweep's own window listing says when a pane last changed. */
export function attachDraftHeldReoffer(
  structural: { attachSweepCompleted(listener: () => void): void; paneActivity(sessionName: string): number | undefined },
  repo: { draftHeldSeats(): Array<{ session: string; newest: string }>;
    deliverDraftHeldMessagesOnIdle(sessionName: string, state: AgentActivity["state"] | undefined): Promise<DraftHeldPassEnd>;
    draftHeldWakeSeats(): Array<{ session: string; lastTry: string }>;
    retryDraftHeldWakesOnIdle(sessionName: string, state: AgentActivity["state"] | undefined): Promise<DraftHeldPassEnd>;
    withheldPasteSeats?(): Array<{ session: string; since: number; tries: number }>;
    retryWithheldPaste?(sessionName: string): Promise<WithheldPasteTryEnd>;
    standbyKeptSeats?(): string[];
    deliverStandbyKeptMessages?(sessionName: string): Promise<unknown> },
  stateOf: (sessionName: string) => AgentActivity["state"] | undefined,
  opts: Pick<DraftHeldReofferDeps, "now" | "intervalMs" | "onError" | "quietUntil" | "withheldTries" | "withheldIntervalMs"> = {},
): void {
  const reoffer = createDraftHeldReoffer({ ...opts,
    heldSeats: () => repo.draftHeldSeats(),
    deliver: sessionName => repo.deliverDraftHeldMessagesOnIdle(sessionName, stateOf(sessionName)),
    paneActivity: sessionName => structural.paneActivity(sessionName),
    heldWakeSeats: () => repo.draftHeldWakeSeats(),
    deliverWakes: sessionName => repo.retryDraftHeldWakesOnIdle(sessionName, stateOf(sessionName)),
    ...(repo.withheldPasteSeats && repo.retryWithheldPaste ? {
      withheldSeats: () => repo.withheldPasteSeats!(),
      retryWithheld: (sessionName: string) => repo.retryWithheldPaste!(sessionName),
    } : {}),
  });
  // Messages kept from a seat's sleep are offered once a sweep too: a pass that ended behind a queue notice goes again
  // when that notice has settled, though the seat's activity reading never changed. A seat still asleep, or a pass
  // already running, ends it at once.
  structural.attachSweepCompleted(() => {
    reoffer();
    if (!repo.standbyKeptSeats || !repo.deliverStandbyKeptMessages) return;
    let seats: string[] = [];
    try { seats = repo.standbyKeptSeats(); } catch (error) { opts.onError?.(error); }
    for (const session of seats) void repo.deliverStandbyKeptMessages(session).catch(error => opts.onError?.(error));
  });
}

/** How one bounded follow-up try for a paste the draft-aware guard left unsubmitted ended (QueueRepository
 *  .retryWithheldPaste): a try was made (`tried`, counted toward the cap), none was (`skipped`, `paused`: offered again
 *  after the interval), or nothing stands any more (`done`). */
export type WithheldPasteTryEnd = "tried" | "skipped" | "paused" | "done";

/** The bounded follow-up's defaults, the wake ladder's own (queue.wake_retry_cap, queue.wake_retry_interval_seconds). */
const WITHHELD_PASTE_TRIES = 3;
const WITHHELD_PASTE_INTERVAL_MS = 300_000;

/** The shortest wait before a held message is offered again after a try that left it held: the guard's quiet window for
 *  recent client activity (3 s), tmux's whole-second activity time (up to 999 ms) and its paste settle (300 ms). */
export const DRAFT_HELD_REOFFER_MS = 4_500;

export interface DraftHeldReofferDeps {
  /** Seats with draft-held messages, with each one's newest dispatch time (OutboxHandler.draftHeldSeats). */
  heldSeats: () => Array<{ session: string; newest: string }>;
  /** One draft-held pass for the seat, at its current activity (QueueRepository.deliverDraftHeldMessagesOnIdle). */
  deliver: (session: string) => Promise<DraftHeldPassEnd>;
  /** tmux's last write time for the seat's pane, as the sweep read it (SeatStructuralActivityService.paneActivity); it
   *  changes only when the pane does. Undefined when not known, which counts as changed. */
  paneActivity: (session: string) => number | undefined;
  /** Seats with draft-held queue wakes, with the newest try's time, or the held time for a wake not tried yet
   *  (QueueRepository.draftHeldWakeSeats). */
  heldWakeSeats?: () => Array<{ session: string; lastTry: string }>;
  /** One draft-held wake pass for the seat (QueueRepository.retryDraftHeldWakesOnIdle). */
  deliverWakes?: (session: string) => Promise<DraftHeldPassEnd>;
  /** When the guard's recent-client-activity window for the seat ends, epoch ms (SeatDeliveryGuard.inputQuietUntil); null
   *  with no writable client, undefined when unknown. */
  quietUntil?: (session: string) => Promise<number | null | undefined>;
  /** Seats where the draft-aware guard holds OpenRig's own paste left unsubmitted, with when it went in (epoch ms) and how
   *  many follow-up tries it has had (the guard's record counts them). */
  withheldSeats?: () => Array<{ session: string; since: number; tries: number }>;
  /** One bounded follow-up try at that paste (QueueRepository.retryWithheldPaste). */
  retryWithheld?: (session: string) => Promise<WithheldPasteTryEnd>;
  /** The follow-up's bound: at most this many tries per paste (default 3), the first and each next one this long after
   *  the paste or the last offer (default 300 s). Read at each offer. */
  withheldTries?: () => number;
  withheldIntervalMs?: () => number;
  now?: () => number;
  intervalMs?: number;
  onError?: (error: unknown) => void;
}

interface Offer { at: number; end: DraftHeldPassEnd; pane: number | undefined; newest: string; drafts: number }

/** The draft-held pass (#3991) runs when a seat's activity changes, and a change is the only thing that calls it. A
 *  first try after the person clears the draft can meet their recent typing (the guard's quiet window), a drain or a
 *  restore; once that passes, an unchanged idle screen gives no new change, and the message would stay held. This offer
 *  runs at the end of each structural sweep (the existing per-tick observation; no capture of its own) and gives each seat
 *  with draft-held messages another pass, at most once per `intervalMs`:
 *  - at once for a message held since the last offer, and for a seat not offered yet (after a restart, too);
 *  - after the interval when the last try was paused (drain, restore, mode), held by the draft, or held because the input
 *    or its clients' activity couldn't be read (`unknown`);
 *  - a draft the guard saw on two tries waits for the pane to change, so a sitting draft isn't re-read every interval. An
 *    unreadable try isn't a draft seen: it never counts toward that, so a reader that recovers gets the next offer.
 *  A pass that leaves nothing eligible forgets the seat. Each pass keeps every guard and outcome rule of the pass itself. */
export function createDraftHeldReoffer(deps: DraftHeldReofferDeps): () => void {
  const interval = deps.intervalMs ?? DRAFT_HELD_REOFFER_MS;
  const now = deps.now ?? Date.now;
  const offers = new Map<string, Offer>();
  const running = new Set<string>();
  // Queue wakes: a held wake not tried yet, and each try the activity path made, gets ONE more offer after the quiet
  // interval and once the seat's terminal is quiet (the guard's window), keyed by that time. An offer that made no try
  // isn't spent.
  // #48 counts tries for the owner's escalation, so a person who keeps typing still reaches it after the same number of
  // distinct tries; this only adds the observation a quiet-window hold was missing.
  const wakeOffered = new Map<string, string>();
  // Not before this time: the end of the guard's quiet window while a person is at the seat's terminal, or the interval
  // after an offer that made no try.
  const wakeNotBefore = new Map<string, number>();
  const wakesRunning = new Set<string>();
  const offerWakes = () => {
    const heldWakeSeats = deps.heldWakeSeats, deliverWakes = deps.deliverWakes;
    if (!heldWakeSeats || !deliverWakes) return;
    let seats: Array<{ session: string; lastTry: string }>;
    try { seats = heldWakeSeats(); } catch (error) { deps.onError?.(error); return; }
    const held = new Set(seats.map(seat => seat.session));
    for (const session of Array.from(wakeOffered.keys())) if (!held.has(session)) wakeOffered.delete(session);
    for (const session of Array.from(wakeNotBefore.keys())) if (!held.has(session)) wakeNotBefore.delete(session);
    for (const { session, lastTry } of seats) {
      if (wakesRunning.has(session) || wakeOffered.get(session) === lastTry || now() - Date.parse(lastTry) < interval
        || (wakeNotBefore.get(session) ?? 0) > now()) continue;
      wakesRunning.add(session);
      const offer = async () => {
        // A person typing at the seat's own terminal moves the guard's quiet window with each key, and a try inside it is
        // held. Wait for the window's end instead: no try, so no spent cap, while they type. A time tmux can't report
        // doesn't wait; the guard still decides at the paste.
        const until = deps.quietUntil ? await deps.quietUntil(session).catch(() => undefined) : undefined;
        if (typeof until === "number" && until > now()) { wakeNotBefore.set(session, until); return; }
        // A try the seat's own idle report recorded while that read was pending waits its own interval, so it keeps its
        // one offer. A failed re-read isn't evidence of a newer try: it's reported, and this seat's guarded pass goes on.
        let newest: string | undefined;
        try { newest = heldWakeSeats().find(seat => seat.session === session)?.lastTry; } catch (error) { deps.onError?.(error); }
        if (newest !== undefined && newest !== lastTry && now() - Date.parse(newest) < interval) {
          wakeNotBefore.set(session, Date.parse(newest) + interval);
          return;
        }
        const end = await deliverWakes(session);
        // A pass that made no try (the seat not idle, a drain, an owed restore) keeps the offer, after the interval.
        if (end === "skipped" || end === "paused") { wakeNotBefore.set(session, now() + interval); return; }
        // The offer's own try (when it recorded one) is this seat's new newest; it isn't offered again.
        const after = heldWakeSeats().find(seat => seat.session === session)?.lastTry;
        wakeOffered.set(session, after ?? lastTry);
        wakeNotBefore.delete(session);
      };
      // The whole continuation, the re-read included, reports through onError, and the seat stays eligible after the
      // interval: an error never marks a try as offered.
      void offer().catch(error => { wakeNotBefore.set(session, now() + interval); deps.onError?.(error); })
        .finally(() => wakesRunning.delete(session));
    }
  };
  // The bounded follow-up for OpenRig's own paste the draft-aware guard left unsubmitted (no new delivery needed: a seat
  // whose only arrivals are OpenRig's own notices, which a queue-only level never types, gets it too). Each paste, known by
  // its seat and when it went in, gets at most `withheldTries` tries (counted on the guard's record, so the stuck sweep
  // knows when they're spent), the first `withheldIntervalMs` after the paste and each next one that long after the last
  // offer. An offer that made no try (held by the seat's level, a drain) isn't counted.
  const withheld = new Map<string, { done: boolean; due: number }>();
  const withheldRunning = new Set<string>();
  const offerWithheld = () => {
    const withheldSeats = deps.withheldSeats, retryWithheld = deps.retryWithheld;
    if (!withheldSeats || !retryWithheld) return;
    let seats: Array<{ session: string; since: number; tries: number }>;
    try { seats = withheldSeats(); } catch (error) { deps.onError?.(error); return; }
    const interval = deps.withheldIntervalMs?.() ?? WITHHELD_PASTE_INTERVAL_MS;
    const cap = deps.withheldTries?.() ?? WITHHELD_PASTE_TRIES;
    const keys = new Set(seats.map(seat => `${seat.session}\n${seat.since}`));
    for (const key of Array.from(withheld.keys())) if (!keys.has(key)) withheld.delete(key);
    for (const { session, since, tries } of seats) {
      const key = `${session}\n${since}`;
      const state = withheld.get(key) ?? { done: false, due: since + interval };
      withheld.set(key, state);
      if (withheldRunning.has(session) || state.done || tries >= cap || now() < state.due) continue;
      withheldRunning.add(session);
      void retryWithheld(session).then(end => {
        // Nothing to try for this paste any more: it isn't offered again, even while a record of it is still listed.
        if (end === "done") { state.done = true; return; }
        state.due = now() + interval;
      }, error => { state.due = now() + interval; deps.onError?.(error); })
        .finally(() => withheldRunning.delete(session));
    }
  };
  return () => {
    offerWakes();
    offerWithheld();
    let seats: Array<{ session: string; newest: string }>;
    try { seats = deps.heldSeats(); } catch (error) { deps.onError?.(error); return; }
    const held = new Set(seats.map(seat => seat.session));
    for (const session of Array.from(offers.keys())) if (!held.has(session)) offers.delete(session);
    for (const { session, newest } of seats) {
      if (running.has(session)) continue;
      const last = offers.get(session);
      const pane = deps.paneActivity(session);
      // An unknown pane time counts as changed, so missing information never leaves a message waiting.
      const samePane = pane !== undefined && pane === last?.pane;
      const newHold = !last || newest > last.newest;
      if (!newHold && now() - last!.at < interval) continue;
      if (!newHold && last!.end === "draft" && last!.drafts >= 2 && samePane) continue;
      running.add(session);
      void deps.deliver(session).then(end => {
        if (end === "done") { offers.delete(session); return; }
        const drafts = end !== "draft" ? 0 : last?.end === "draft" && samePane ? last.drafts + 1 : 1;
        offers.set(session, { at: now(), end, pane, newest, drafts });
      }, error => { offers.set(session, { at: now(), end: "paused", pane, newest, drafts: 0 }); deps.onError?.(error); })
        .finally(() => running.delete(session));
    }
  };
}
