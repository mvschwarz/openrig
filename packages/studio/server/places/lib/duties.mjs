// A service's schedule: each standing duty's clock, read from the reminder the running-a-service skill registers for it. The skill writes
// the reminder's watchdog id beside the duty in the service's SPEC.md ("## Standing duties"); Core serves the job (GET /api/watchdog/<id>:
// state, intervalSeconds, lastFireAt, registeredAt). Nothing new is recorded: Studio reads what's already there.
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
    const words = (m ? first.replace(m[0], "") : first).replace(/[`*_]/g, "")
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
 * One duty's clock from its job: { every, next, state: "on-schedule" | "late" | "stopped", lateSince? }. next is the last reminder (or the
 * registration, before the first) plus the interval. It's late once next is past by more than a grace (10 minutes, or 5% of the
 * interval when that's longer), since a reminder is evaluated on a scan, not to the second.
 */
export function clockOf(job, now = Date.now()) {
  const every = everyWords(job?.intervalSeconds);
  if (job?.state !== "active") return { every, next: null, state: "stopped" };
  const from = Date.parse(job.lastFireAt ?? job.registeredAt ?? "");
  const iv = Number(job.intervalSeconds) * 1000;
  // A clock whose times or interval can't be read is unknown, never on schedule.
  if (!Number.isFinite(from) || !Number.isFinite(iv) || iv <= 0) return { every, next: null, state: "unknown" };
  const next = from + iv, grace = Math.max(600_000, iv * 0.05);
  return now > next + grace ? { every, next: new Date(next).toISOString(), state: "late", lateSince: new Date(next).toISOString() }
    : { every, next: new Date(next).toISOString(), state: "on-schedule" };
}

const kept = new Map();   // jobId -> { at, job | null, unread? }
export function _resetDuties() { kept.clear(); }

/** The service's duties with their clocks: { list: [{ words, jobId, known, every?, next?, state? }], more }, from the spec's lines and
 *  Core's jobs. A duty with no reminder named has state "unnamed". */
export async function dutiesOf(spec, daemon, { now = Date.now } = {}) {
  const { duties, more } = dutyLines(spec);
  const list = await Promise.all(duties.map(async (d) => {
    if (!d.jobId) return { ...d, known: true, state: "unnamed" };
    let hit = kept.get(d.jobId);
    if (!hit || now() - hit.at > JOB_TTL) {
      const r = await Promise.resolve(daemon(`/api/watchdog/${encodeURIComponent(d.jobId)}`)).catch(() => null);
      hit = r?.status === 200 && r.body?.jobId === d.jobId ? { at: now(), job: r.body } : r?.status === 404 ? { at: now(), job: null } : { at: now(), job: null, unread: true };
      if (kept.size > 500) kept.clear();
      kept.set(d.jobId, hit);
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
