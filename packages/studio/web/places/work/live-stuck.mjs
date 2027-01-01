// @ts-check
import { liveClient } from "../../live.mjs";
// Live's stuck words come from Core's judgement only: Work's own rule (stuckOf: Core's pickup reads the claim stalled, or the request is unclaimed past its backstop)
// over the requests open now, read through the Studio host (GET /api/live/stuck, one read shared by every tab for STUCK_MS). Live never
// judges stuck itself: what it says matches Work's Stuck (on a Core whose rows carry its pickup). It's a present fact: no record says what
// Core judged at a past moment.
/** How often an open Live page reads it again. */
export const STUCK_MS = 60_000;
/** Core's stuck judgement now: Map(id -> { kind: "stalled" | "unclaimed" | "blocked", since }), or null when it isn't known (the read failed,
 *  or Core's open list was cut short), so nothing is said about stuck. When only the waiting list was cut short (cut), the claimed list was
 *  read whole: its stalled judgements stand and only "unclaimed" isn't known, as Work reads the same answer. @param {any} ctx */
export async function readStuck(ctx) {
  const b = await Promise.resolve(ctx.api("/api/live/stuck")).catch(() => null);
  if (!(b && b.stuck && typeof b.stuck === "object" && !Array.isArray(b.stuck))) return null;
  const onlyWaitingCut = b.more && b.cut?.waiting === true && b.cut?.claimed === false;
  if (b.more && !onlyWaitingCut) return null;
  // Each judgement keeps when its read began (its own at, else the response's), so a later move in the log can retire it.
  const top = Date.parse(String(b.at ?? ""));
  // partial: what's here is right, but it isn't the whole (whether a waiting request is past its backstop couldn't be checked), so it's
  // never read as "nothing is stuck".
  return Object.assign(new Map(Object.entries(b.stuck).filter(([, st]) => !onlyWaitingCut || /** @type {any} */ (st)?.kind === "stalled").map(([id, st]) => { const own = Date.parse(String(/** @type {any} */ (st)?.at ?? "")); return [id, { ...(/** @type {any} */ (st)), at: Number.isFinite(own) ? own : Number.isFinite(top) ? top : null }]; })), { partial: onlyWaitingCut });
}
/** Read it now and every STUCK_MS until the signal ends. @param {any} ctx @param {AbortSignal} signal @param {(m: Map<string, any> | null) => void} on */
// When the stream comes back (up again, or the host's own gap: the daemon may have restarted), it's read again at once: a read made while the
// daemon was down failed, so until the next one the page would say nothing about stuck.
export function followStuck(ctx, signal, on, { every = STUCK_MS, win = globalThis } = {}) {
  let t = /** @type {any} */ (0), busy = false, again = false, started = false;
  const read = async () => {
    started = true; clearTimeout(t); if (busy) { again = true; return; }
    busy = true; let m = null;
    try { m = await readStuck(ctx); } finally { busy = false; }
    if (signal.aborted) return;
    on(m);
    if (again) { again = false; void read(); return; }
    t = setTimeout(read, every);
  };
  // The listener first: on a stream that's already up it's told so at once, and that read is the opening one (never a second behind it).
  const off = liveClient(win)?.listen((/** @type {any} */ msg) => { if (msg?.status === "up" || msg?.status === "gap") void read(); });
  if (!started) void read();
  signal.addEventListener("abort", () => { clearTimeout(t); off?.(); }, { once: true });
}
/** Core's judgement of one request, only while it still describes it. It can be minutes old (the host reads waiting rows every few
 *  minutes and claimed rows every STUCK_MS, then the page every STUCK_MS), so it's retired when the log shows the request closed, held (parked work is rightly quiet; Work's rule leaves a hold out), or
 *  moved from the second its reads began (claimed, sent back, let go or rerouted: a fresh claim is never "quiet" for the old one's time).
 *  Events are dated to the whole second, so a move in that same second counts as after: when in doubt, the judgement is dropped until the
 *  next read. It holds only in the state it judged.
 *  @param {Map<string, any> | null | undefined} stuck @param {any} r */
export function stuckNowOf(stuck, r) {
  const st = r ? stuck?.get(r.id) : null;
  if (!st || r.st === "done") return null;
  if (r.hold && st.kind !== "blocked") return null;
  if (Number.isFinite(st.at) && Number.isFinite(r.movedAt) && r.movedAt >= Math.floor(st.at / 1000) * 1000) return null;
  return st.kind === "stalled" ? (r.st === "claim" ? st : null) : st.kind === "unclaimed" ? (r.st === "wait" ? st : null) : st;
}
