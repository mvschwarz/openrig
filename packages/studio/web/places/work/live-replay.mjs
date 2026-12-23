// @ts-check
// Live's replay: watch a past stretch (last night) in under a minute, as the same one log applied up to a moment (live-log.mjs), so the
// board, the feed and the map replay without code of their own. It runs quickly through a normal stretch and slows itself at trouble, so
// the trouble gets the time; the timeline marks the unusual moments, and any point can be jumped to. Pure: no DOM, no clock.
//
// troubleOf(steps): the log times where something unusual happened: a request sent back (back), handed on (pass), waiting on a person
// (need), or an answer. paceOf(...) turns a stretch into a schedule: each slice of log time gets wall time by weight (trouble weighs
// SLOW times a normal slice), scaled so the whole stretch plays in `playMs`.

export const PLAY_MS = 45_000, SLOW = 6, BINS = 240, NEAR_MS = 10 * 60_000;

/** The unusual moments in a log: [{ t, k, id }], oldest first, at most one per request per kind. */
export function troubleOf(steps) {
  const seen = new Set(), out = [];
  for (const s of steps) {
    if (!["back", "pass", "need", "answer"].includes(s.k)) continue;
    const key = `${s.id}|${s.k}`;
    if (seen.has(key)) continue;
    seen.add(key); out.push({ t: s.t, k: s.k, id: s.id });
  }
  return out;
}

/**
 * The schedule for a stretch [from, to] (log ms): { at(wallMs) -> logMs, wallOf(logMs) -> wallMs, playMs, marks }. The stretch is cut into
 * BINS equal slices; a slice within NEAR_MS of a trouble moment weighs SLOW, others 1; wall time is shared by weight. marks: the trouble
 * moments as fractions of the timeline (0..1) for its dots. Reduced motion: no schedule is needed; the page opens on the end and jumps.
 */
export function paceOf(steps, from, to, { playMs = PLAY_MS, slow = SLOW, bins = BINS, near = NEAR_MS } = {}) {
  const span = Math.max(1, to - from), w = span / bins, trouble = troubleOf(steps).filter((x) => x.t >= from && x.t <= to);
  const weight = Array.from({ length: bins }, (_, i) => {
    const a = from + i * w, b = a + w;
    return trouble.some((x) => x.t >= a - near && x.t <= b + near) ? slow : 1;
  });
  const total = weight.reduce((a, b) => a + b, 0), wallPer = weight.map((x) => (x / total) * playMs);
  const startWall = []; let acc = 0;
  for (const x of wallPer) { startWall.push(acc); acc += x; }
  const at = (wall) => {
    if (wall <= 0) return from;
    if (wall >= playMs) return to;
    let i = 0; while (i < bins - 1 && startWall[i + 1] <= wall) i++;
    return from + i * w + ((wall - startWall[i]) / wallPer[i]) * w;
  };
  const wallOf = (t) => {
    if (t <= from) return 0;
    if (t >= to) return playMs;
    const i = Math.min(bins - 1, Math.floor((t - from) / w));
    return startWall[i] + ((t - from - i * w) / w) * wallPer[i];
  };
  return { at, wallOf, playMs, marks: trouble.map((x) => ({ ...x, at: (x.t - from) / span })) };
}

/** Last night, as the page means it: from 22:00 local yesterday (or today, after 22:00) to now. */
export function lastNight(now = Date.now()) {
  const d = new Date(now), start = new Date(d.getFullYear(), d.getMonth(), d.getDate() - (d.getHours() >= 22 ? 0 : 1), 22, 0, 0, 0);
  return { from: start.getTime(), to: now };
}

// The night plays once per tab. The first Live page a tab opens plays it; every later one (another view, another level, a reload) opens
// where the person left the time: Now, or the moment they stopped on (a reload, which can't know that moment, opens at Now).
const PLAYED = "openrig.live.played";
/** The tab's time, shared by its Live pages: { played, live, playing, at }. @param {any} win */
export function tabTime(win) {
  if (win.__lwTime) return win.__lwTime;
  let played = false;
  try { played = win.sessionStorage?.getItem(PLAYED) === "1"; } catch { /* no storage: it's this page's alone */ }
  return (win.__lwTime = { played, live: true, playing: false, at: /** @type {number | null} */ (null) });
}
/** Mark the night as played for this tab. @param {any} win */
export function markPlayed(win) {
  tabTime(win).played = true;
  try { win.sessionStorage?.setItem(PLAYED, "1"); } catch { /* this page only */ }
}
/** Where a new Live page's time starts. -> { live, playing, at } (at: the moment to show, or null for the start or Now)
 *  @param {{ played: boolean, live: boolean, playing: boolean, at: number | null }} mem @param {boolean} reduced the person asked for less motion */
export function startOf(mem, reduced) {
  if (!mem.played) return { live: reduced, playing: !reduced, at: null };
  if (mem.live || mem.at === null) return { live: true, playing: false, at: null };
  return { live: false, playing: mem.playing, at: mem.at };
}
