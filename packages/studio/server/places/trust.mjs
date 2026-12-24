// Trust over time: per day, the
// decisions that reached this person (their answers to asks, from Core's answer audit: asks, not decision records) beside the work
// shipped. This is its own place server, /api/places/trust/* (Home's server is home.mjs).
// Real data only: a day with no answers is 0; a read that couldn't finish says so (partial), never a smaller number passed off as whole.
import { requestContext, normalize, agentSeatsOf, personAddress } from "./lib/context.mjs";
import { shippedPerDay, SHIPPED_DAYS } from "./lib/shipped.mjs";

export const TRUST_DAYS_MAX = 120, AUDIT_PAGE = 500, AUDIT_PAGES = 20;
const dayOf = (iso) => (typeof iso === "string" && /^\d{4}-\d{2}-\d{2}/.test(iso) ? iso.slice(0, 10) : null);

/** The person's answers per UTC day since `since` (ISO), paged through Core's audit, bounded. */
export async function answersPerDay(daemon, actor, since, { page = AUDIT_PAGE, pages = AUDIT_PAGES } = {}) {
  const days = new Map();
  let before = null, read = 0;
  for (;;) {
    const q = new URLSearchParams({ actor_session: actor, action_verb: "answer", since, limit: String(page), ...(before ? { before_id: before } : {}) });
    const r = await daemon(`/api/mission-control/audit?${q}`);
    if (r?.status !== 200 || !Array.isArray(r.body?.rows)) return { known: false, why: "The decisions that reached you couldn't be read." };
    for (const x of r.body.rows) { const d = dayOf(x?.actedAt); if (d && x.actorSession === actor) days.set(d, (days.get(d) ?? 0) + 1); }
    read++;
    if (!r.body.hasMore || !r.body.nextBeforeId) return { known: true, days, partial: false };
    if (read >= pages) return { known: true, days, partial: true };   // older days may be missing: said, never silent
    before = r.body.nextBeforeId;
  }
}

// Keep Studio light on the daemon: an answer's day never changes once the day is over, so past days are counted once and
// kept; only today is read again, at most every TODAY_TTL (count daily, not per load). Per daemon and person.
const TODAY_TTL = 300_000, KEEP_PEOPLE = 200;
const kept = new Map();   // `${daemonId}|${actor}` -> { past: Map(day -> n), pastFrom, today, todayN, at }
export function _resetTrust() { kept.clear(); }
export async function perDayCached(daemon, key, actor, first, today, { now = Date.now } = {}) {
  const k = kept.get(key), fd = first.slice(0, 10);   // days compared as days (YYYY-MM-DD), never against a timestamp
  if (k && k.pastFrom <= fd && k.today === today && now() - k.at < TODAY_TTL) return { known: true, days: new Map([...k.past, [today, k.todayN]]), partial: false };
  // Past days already counted from this window's first day on: read only from the start of the last day that was still "today" when it was
  // counted. Reading from today's start kept that day's count as of its last read (a Home opened at 09:00 and not
  // again that day lost every later answer, for good), and a day with no Home open at all was never read. Otherwise the whole window, once.
  const covered = k && k.pastFrom <= fd && k.today <= today;
  const since = covered ? new Date(`${k.today}T00:00:00.000Z`).toISOString() : first;
  const a = await answersPerDay(daemon, actor, since);
  if (!a.known) return a;
  const past = new Map([...(covered ? k.past : []), ...[...a.days].filter(([d]) => d < today && (!covered || d >= k.today))]);
  if (!a.partial) {
    if (kept.size >= KEEP_PEOPLE && !kept.has(key)) kept.delete(kept.keys().next().value);
    kept.set(key, { past, pastFrom: covered ? k.pastFrom : fd, today, todayN: a.days.get(today) ?? 0, at: now() });
  }
  return { known: true, days: new Map([...past, [today, a.days.get(today) ?? 0]]), partial: a.partial };
}

export async function handle(req, res, args) {
  const { path, viewer, daemon, json, cfg } = normalize(args);
  if (req.method !== "GET" || path.replace(/^\/+/, "") !== "days") return false;
  const c = await requestContext({ viewer, daemon, cfg, netName: args?.netName, netAddress: args?.netAddress });
  if (!c.person) return json(res, 200, { known: false, why: "Choose who you're viewing as in the account menu to see what reached you.", chooseWho: true });
  const url = new URL(req.url ?? "/", "http://x");
  const n = Math.min(TRUST_DAYS_MAX, Math.max(7, Number.parseInt(url.searchParams.get("days") ?? "56", 10) || 56));
  const today = new Date(); today.setUTCHours(0, 0, 0, 0);
  const first = new Date(today.getTime() - (n - 1) * 86_400_000);
  const actor = personAddress(c.person);
  const days = Array.from({ length: n }, (_, i) => new Date(first.getTime() + i * 86_400_000).toISOString().slice(0, 10));
  // Work shipped per day (shippedPerDay; a finished work item: closed no-follow-on by
  // one of this daemon's agent seats, on the day it closed; shared by
  // everyone and read at most every 5 minutes per daemon), beside the decisions. Its own known/why: one never hides the other.
  // Shipped is counted for the last SHIPPED_DAYS days only (to keep Studio light), so it's asked for
  // those days only: its series is that week, and its partial then means only what it says (a busy daemon's rows not all read), never
  // "outside the counted week" (which would print "At least …" and 49 empty bars on every Studio).
  const shDays = days.slice(-Math.min(SHIPPED_DAYS, days.length));
  const [a, sh] = await Promise.all([
    perDayCached(daemon, `${c.daemonId ?? ""}|${actor}`, actor, first.toISOString(), today.toISOString().slice(0, 10)),
    // A cold count reads every done row, so a Studio
    // counts shipped only with `shipped: true` in its config, so nothing reads the done rows by default. Off, the series is "not counted
    // yet" and both screens draw nothing for it.
    cfg?.shipped === true ? agentSeatsOf(daemon, cfg).then((seats) => shippedPerDay(c, daemon, { from: shDays[0], to: shDays.at(-1), seats })).catch(() => ({ known: false, why: "What shipped couldn't be counted just now." }))
      : Promise.resolve({ known: false, why: "Work shipped isn't counted on this Studio yet." })]);
  return json(res, 200, {
    known: true, from: days[0], to: days.at(-1),
    decisions: a.known ? { known: true, partial: a.partial, perDay: days.map((d) => ({ day: d, n: a.days.get(d) ?? 0 })) } : { known: false, why: a.why },
    shipped: sh?.known ? { known: true, partial: sh.partial === true, perDay: shDays.map((d) => ({ day: d, n: sh.perDay?.[d] ?? 0 })) } : { known: false, why: sh?.why ?? "What shipped couldn't be counted just now." },
  });
}
export default handle;
