import type Database from "better-sqlite3";

/** The event a start writes once it has typed a resume notice (startup-orchestrator), naming the run it resumed after. */
export const RESUME_NOTICE_EVENT = "node.startup_resume_notice";

/** What a resumed start tells its agent first, and the run it is about: `resumedAfter` names the last start of this seat
 *  that reached ready (its event seq), or "none" when no start of it ever did. */
export interface ResumeNotice { text: string; resumedAfter: string }

const SECOND = 1000;

/** A recorded span in whole units, the largest that reads naturally: never a guess, and never rounded up. */
export function recordedSpan(ms: number): string {
  const unit = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const seconds = Math.floor(ms / SECOND);
  if (seconds < 90) return unit(seconds, "second");
  const minutes = Math.floor(seconds / 60);
  if (minutes < 90) return unit(minutes, "minute");
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return unit(hours, "hour");
  return unit(Math.floor(hours / 24), "day");
}

/** An events row's `created_at` (SQLite's UTC "YYYY-MM-DD HH:MM:SS") as a Date; null when it isn't one. */
function eventTime(createdAt: string | null | undefined): Date | null {
  if (!createdAt || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(createdAt)) return null;
  const at = new Date(`${createdAt.replace(" ", "T")}Z`);
  return Number.isFinite(at.getTime()) ? at : null;
}

const shown = (at: Date) => `${at.toISOString().slice(0, 16).replace("T", " ")} UTC`;

/** The reconciler's own words when it finds a session already gone: the time it noticed, not when the session stopped. */
const FOUND_GONE = "stop completed: the session was gone when the daemon reconciled";

/**
 * The notice an agent reads first when its own conversation resumes, so it checks what changed before acting on an older
 * picture. Null when this seat's resume after the same run has already been told (a retry of one resume), or when the
 * history can't be read.
 *
 * The time it gives is recorded, never estimated, from between the seat's last ready start and this resume's first attempt:
 * the first stop recorded (a deliberate stop, or the reconciler finding the session gone, which is said as such), else the
 * last activity OpenRig received from it, else that the time is unknown. A recorded time later than `now` gives no span.
 */
export function resumeNotice(db: Database.Database, nodeId: string, now: Date): ResumeNotice | null {
  try {
    const lastReady = db.prepare(`SELECT seq FROM events WHERE node_id = ? AND type = 'node.startup_ready'
      ORDER BY seq DESC LIMIT 1`).get(nodeId) as { seq: number } | undefined;
    const resumedAfter = lastReady ? String(lastReady.seq) : "none";
    const told = db.prepare(`SELECT 1 FROM events WHERE node_id = ? AND type = ? AND json_valid(payload)
      AND json_extract(payload, '$.resumedAfter') = ? LIMIT 1`).get(nodeId, RESUME_NOTICE_EVENT, resumedAfter);
    if (told) return null;
    return { text: noticeText(db, nodeId, lastReady?.seq ?? null, now), resumedAfter };
  } catch {
    return null;
  }
}

function noticeText(db: Database.Database, nodeId: string, afterSeq: number | null, now: Date): string {
  const since = (at: Date) => at.getTime() <= now.getTime()
    ? `, ${recordedSpan(now.getTime() - at.getTime())} before this resume`
    : ", which is later than this machine's clock now, so how long it was stopped is unknown";
  let when = "OpenRig has no record of when it stopped, so how long it was stopped is unknown.";
  if (afterSeq !== null) {
    // Only what was recorded before this resume began: its first start attempt (this one, or an earlier one that failed)
    // launched the conversation again, and that launch's own reports aren't when it stopped.
    const began = db.prepare(`SELECT seq FROM events WHERE node_id = ? AND type = 'node.startup_pending' AND seq > ?
      ORDER BY seq ASC LIMIT 1`).get(nodeId, afterSeq) as { seq: number } | undefined;
    const before = began?.seq ?? Number.MAX_SAFE_INTEGER;
    const stop = db.prepare(`SELECT created_at, payload FROM events WHERE node_id = ? AND type = 'session.stopped' AND seq > ?
      AND seq < ? ORDER BY seq ASC LIMIT 1`).get(nodeId, afterSeq, before) as { created_at: string; payload: string } | undefined;
    const stoppedAt = eventTime(stop?.created_at);
    let reason: unknown;
    try { reason = stop ? (JSON.parse(stop.payload) as { reason?: unknown }).reason : undefined; } catch { reason = undefined; }
    if (stop && stoppedAt) {
      when = reason === FOUND_GONE
        ? `OpenRig found its session gone at ${shown(stoppedAt)}${since(stoppedAt)}; it may have stopped earlier.`
        : `OpenRig recorded this seat stopping at ${shown(stoppedAt)}${since(stoppedAt)}.`;
    } else {
      const activity = db.prepare(`SELECT created_at FROM events WHERE node_id = ? AND type = 'agent.activity' AND seq > ?
        AND seq < ? ORDER BY seq DESC LIMIT 1`).get(nodeId, afterSeq, before) as { created_at: string } | undefined;
      const lastHeard = eventTime(activity?.created_at);
      if (lastHeard) when = `OpenRig last received activity from this seat at ${shown(lastHeard)}${since(lastHeard)}; when it stopped isn't recorded.`;
    }
  }
  return [
    "Your existing conversation has resumed.",
    when,
    "Your saved context may be out of date. Before acting on an earlier plan, check your current work and answered questions,"
      + " active holds, owners, and relevant operating or release changes (`rig whoami --json` and `rig queue whoami` are a start).",
    "Continue from current decisions; being away doesn't by itself need new approval.",
  ].join(" ");
}
