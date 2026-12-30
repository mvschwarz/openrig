// A service's schedule: each standing duty's clock, read from the reminder the running-a-service skill registers for it. The skill writes
// the reminder's watchdog id beside the duty in the service's SPEC.md ("## Standing duties"); Core serves the job (GET /api/watchdog/<id>:
// state, intervalSeconds, scanIntervalSeconds, activeWakeIntervalSeconds, lastEvaluationAt, lastFireAt, registeredAt). Nothing new is
// recorded: Studio reads what's already there.
//
// Light on the daemon: at most MAX_DUTIES jobs per service, read together, each answer kept JOB_TTL. A job that can't be read says so.

export const MAX_DUTIES = 12, JOB_TTL = 60_000;
const ULID = /\b01[0-9A-HJKMNP-TV-Z]{24}\b/;

/** The "## Standing duties" section's duties, each list line one duty: { duties: [{ words, jobId | null }] (at most MAX_DUTIES, in order),
 *  more: how many past those }. A duty whose line names no reminder has jobId null: it's listed, without a clock. */
export function dutyLines(spec) {
  const lines = String(spec ?? "").split("\n");
  const at = lines.findIndex((l) => /^#{2,3}\s+standing duties\b/i.test(l.trim()));
  if (at < 0) return { duties: [], more: 0 };
  const duties = [];
  let more = 0;
  for (const l of lines.slice(at + 1)) {
    if (/^#{1,3}\s/.test(l.trim())) break;
    if (!/^\s*(?:[-*]|\d+\.)\s+\S/.test(l)) continue;   // a duty is a list line; prose around the list isn't one
    if (duties.length >= MAX_DUTIES) { more++; continue; }
    const m = ULID.exec(l);
    // The duty's own words: in the template's pipe form (duty | trigger | its reminder's id | where its output goes) its first field;
    // else the line without its list mark, the id and what only pointed at it ("watchdog", "reminder", "id").
    const bare = l.replace(/^\s*(?:[-*]|\d+\.)\s+/, ""), first = bare.split(/\s+\|\s+/)[0];
    // Markdown marks only: backticks and asterisks, and underscores at a word's edge; an underscore inside a word (backup_check) stays.
    const words = (m ? first.replace(m[0], "") : first).replace(/[`*]/g, "").replace(/(^|\s)_+/g, "$1").replace(/_+(?=\s|$)/g, "")
      .replace(/\(\s*(?:watchdog|reminder)?\s*(?:id)?\s*:?\s*\)/gi, "").replace(/\b(?:watchdog|reminder)\s*(?:id)?\s*:?\s*$/i, "")
      .replace(/[\s:;,—–-]+$/, "").trim();
    duties.push({ words: words.slice(0, 160) || "A standing duty", jobId: m ? m[0] : null });
  }
  return { duties, more };
}

/** "Daily", "Weekly", "Every 6 hours", "Every 30 minutes": how often a clock comes, for the kicker. */
export function everyWords(seconds) {
  const s = Number(seconds);
  if (!Number.isFinite(s) || s <= 0) return "Repeating";
  if (s === 86_400) return "Daily";
  if (s === 604_800) return "Weekly";
  if (s % 86_400 === 0) return `Every ${s / 86_400} days`;
  if (s % 3_600 === 0) return s === 3_600 ? "Hourly" : `Every ${s / 3_600} hours`;
  return `Every ${Math.max(1, Math.round(s / 60))} minutes`;
}

/**
 * One duty's clock from its job, by Core's own rule (daemon watchdog-due.ts nextDueAt): { every, next, state: "on-schedule" | "late" |
 * "stopped" | "paced" | "unknown", lateSince?, pacedBy? }. The cadence is the scan interval when one is set, else the interval; next is the
 * last evaluation (a scheduled run keeps its due time there even when delivery came later) plus the cadence, or the registration plus the
 * cadence before the first. A last evaluation at the epoch is Core's "due now". It's late once next is past by more than a grace (10
 * minutes, or 5% of the cadence when that's longer), since a reminder is evaluated on a scan, not to the second. A job with an active-wake
 * window skips a send only while the last send is closer than the window (daemon watchdog-policy-engine.ts), so it's "paced", with no
 * time promised, only when the last send plus the window reaches past next; otherwise its clock is the normal one.
 */
export function clockOf(job, now = Date.now()) {
  const cadence = job?.scanIntervalSeconds ?? job?.intervalSeconds;
  const every = everyWords(cadence);
  if (job?.state !== "active") return { every, next: null, state: "stopped" };
  const evaluated = job.lastEvaluationAt ? Date.parse(job.lastEvaluationAt) : null;
  if (evaluated === 0) return { every, next: new Date(now).toISOString(), state: "on-schedule" };   // Core's wake-now marker: due now
  const from = evaluated ?? Date.parse(job.registeredAt ?? "");
  const iv = Number(cadence) * 1000;
  // A clock whose times or interval can't be read is unknown, never on schedule.
  if (!Number.isFinite(from) || !Number.isFinite(iv) || iv <= 0) return { every, next: null, state: "unknown" };
  const next = from + iv, grace = Math.max(600_000, iv * 0.05);
  const sent = Date.parse(job.lastFireAt ?? ""), window = Number(job.activeWakeIntervalSeconds) * 1000;
  if (job.activeWakeIntervalSeconds != null && Number.isFinite(sent) && Number.isFinite(window) && sent + window > next)
    return { every, next: null, state: "paced", pacedBy: everyWords(job.activeWakeIntervalSeconds).toLowerCase() };
  return now > next + grace ? { every, next: new Date(next).toISOString(), state: "late", lateSince: new Date(next).toISOString() }
    : { every, next: new Date(next).toISOString(), state: "on-schedule" };
}

const kept = new Map();   // jobId -> { at, job | null, unread? }
const reading = new Map();   // jobId -> the read in flight, shared by every page asking at once
export function _resetDuties() { kept.clear(); reading.clear(); }

/** The service's duties with their clocks: { list: [{ words, jobId, known, every?, next?, state? }], more }, from the spec's lines and
 *  Core's jobs. A duty with no reminder named has state "unnamed". */
export async function dutiesOf(spec, daemon, { now = Date.now } = {}) {
  // A SPEC.md that couldn't be read (missing, too large, unreadable) isn't "no duties": the schedule is unknown.
  if (typeof spec !== "string") return { list: [], more: 0, unread: true };
  const { duties, more } = dutyLines(spec);
  const list = await Promise.all(duties.map(async (d) => {
    if (!d.jobId) return { ...d, known: true, state: "unnamed" };
    let hit = kept.get(d.jobId);
    if (!hit || now() - hit.at > JOB_TTL) {
      if (!reading.has(d.jobId)) reading.set(d.jobId, (async () => {
        const r = await Promise.resolve(daemon(`/api/watchdog/${encodeURIComponent(d.jobId)}`)).catch(() => null);
        const got = r?.status === 200 && r.body?.jobId === d.jobId ? { at: now(), job: r.body } : r?.status === 404 ? { at: now(), job: null } : { at: now(), job: null, unread: true };
        if (kept.size > 500) kept.clear();
        kept.set(d.jobId, got);
        return got;
      })().finally(() => reading.delete(d.jobId)));
      hit = await reading.get(d.jobId);
    }
    if (hit.unread) return { ...d, known: false };
    if (!hit.job) return { ...d, known: true, state: "missing" };
    return { ...d, known: true, ...clockOf(hit.job, now()) };
  }));
  return { list, more };
}

/** Work the service's agents finished in the last day ("handled overnight"), beside what's waiting on the person: from the items already read. */
export function handledOf(items, now = Date.now()) {
  const day = now - 86_400_000;
  const handled = (items ?? []).filter((i) => i.state === "done" && i.assignee?.kind === "agent" && Number.isFinite(Date.parse(i.updatedAt ?? "")) && Date.parse(i.updatedAt) >= day).length;
  return { day: handled, forYou: (items ?? []).filter((i) => i.open && i.assignee?.kind === "you" && !i.fyi).length };
}
