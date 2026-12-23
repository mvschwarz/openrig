// @ts-check
/**
 * An idle agent whose own report says a background command is still running (#5293: Core's activityState.backgroundWork, which
 * Studio's server passes on as `background`). Every word of it is here, so it changes in one place. The state stays Idle in every count
 * and filter. Nothing here names the command or says whether it's going well: OpenRig can't see either. A recent check of its own queue
 * is said as the read it is, on its own line, never as what the command is (a queue wait and a real job read the same).
 */
export const BG_WORDS = Object.freeze({
  state: "Idle · background command active",
  why: "Idle at its prompt with a background command active. OpenRig cannot identify the command or tell whether it is making progress.",
  queue: (/** @type {string} */ ago) => `Queue checked ${ago}.`,
});

/** Core's background-command evidence on a roster agent (home: a.about.background; another machine's: a.background): {} or
 *  { queueCheck: { at, until } }; null when there's none. @param {any} a */
export function backgroundOf(a) {
  const b = a?.about?.background ?? a?.background;
  return b && typeof b === "object" ? b : null;
}

/** "40 seconds ago", "1 second ago", "1 min ago". @param {number} ms */
const ago = (ms) => {
  const s = Math.max(1, Math.round(ms / 1000));
  return s < 60 ? `${s} ${s === 1 ? "second" : "seconds"} ago` : `${Math.floor(s / 60)} min ago`;
};

/** "Queue checked 40 seconds ago." while Core's listening window holds (queueCheck.until), else "": never after it, even from a kept
 *  read. @param {any} b a backgroundOf value @param {number} [now] */
export function queueLine(b, now = Date.now()) {
  const at = Date.parse(String(b?.queueCheck?.at ?? "")), until = Date.parse(String(b?.queueCheck?.until ?? ""));
  if (!Number.isFinite(at) || !Number.isFinite(until) || now >= until) return "";
  return BG_WORDS.queue(ago(now - at));
}

/** The note for an agent with a background command: why the state says no more, and the queue line when it holds; null when there's no
 *  background command. @param {any} a @param {number} [now] */
export function backgroundNote(a, now = Date.now()) {
  const b = backgroundOf(a);
  return b ? { why: BG_WORDS.why, queue: queueLine(b, now) } : null;
}

/** The note on an open page, kept current: paint(backgroundNote(a)) now, again every 10 s while a queue line shows (its seconds move)
 *  and when Core's window ends (the line goes, so an expired one is never left drawn), and whenever the returned redraw is called after
 *  `a` changed. `show(a)`: whether the note applies now (the page's state is Idle). Ended by the page's signal.
 *  @param {any} a @param {(note: { why: string, queue: string } | null) => void} paint @param {AbortSignal} signal
 *  @param {(a: any) => boolean} [show] @returns {() => void} */
export function followBackground(a, paint, signal, show = () => true) {
  let timer = /** @type {any} */ (null);
  const draw = () => {
    clearTimeout(timer); timer = null;
    if (signal.aborted) return;
    const now = Date.now(), note = show(a) ? backgroundNote(a, now) : null;
    paint(note);
    const left = Date.parse(String(backgroundOf(a)?.queueCheck?.until ?? "")) - now;
    if (note?.queue && left > 0) { timer = setTimeout(draw, Math.min(10_000, left + 50)); timer?.unref?.(); }
  };
  signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  draw();
  return draw;
}
