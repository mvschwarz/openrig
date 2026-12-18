// "When did this last change", one way everywhere (asked for as "which one had
// the latest update"). In the viewer's own time zone: relative within the day ("just now", "4 min ago", "3 h ago"), then "Yesterday 9:12
// PM", then "Nov 18" (with the year when it isn't this year). The full date and time with its zone is for the hover. A time that isn't
// recorded says so; nothing is guessed.
export const NOT_RECORDED = "Not recorded";

/** { text, full } for an ISO time. now: for tests. tz: an IANA zone for tests (default: the viewer's own). */
export function lastUpdated(iso, now = Date.now(), tz) {
  const t = Date.parse(iso ?? "");
  if (!Number.isFinite(t)) return { text: NOT_RECORDED, full: "" };
  const zone = tz ? { timeZone: tz } : {};
  const sameYear = new Date(t).toLocaleDateString("en-US", { year: "numeric", ...zone }) === new Date(now).toLocaleDateString("en-US", { year: "numeric", ...zone });
  const full = new Date(t).toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }), hour: "numeric", minute: "2-digit", timeZoneName: "short", ...zone });
  const m = Math.floor((now - t) / 60000);
  // A time a little ahead (clocks a few seconds apart) is "just now"; one further ahead gets its date, never "-3 h ago".
  if (m < -1) return { text: new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }), ...zone }), full };
  if (m < 1) return { text: "just now", full };
  if (m < 60) return { text: `${m} min ago`, full };
  const day = (x) => new Date(x).toLocaleDateString("en-CA", zone);   // YYYY-MM-DD in that zone
  if (day(t) === day(now)) return { text: `${Math.floor(m / 60)} h ago`, full };
  const clock = new Date(t).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", ...zone });
  // Yesterday is the calendar day before today in that zone, not wherever now - 24 h lands: on the day after a 23-hour (spring-forward)
  // day, now - 24 h falls two days back in the first hour after midnight.
  const [y, mo, d] = day(now).split("-").map(Number);
  if (day(t) === new Date(Date.UTC(y, mo - 1, d - 1)).toISOString().slice(0, 10)) return { text: `Yesterday ${clock}`, full };
  return { text: new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }), ...zone }), full };
}

// Dates read day first: "Today", "Yesterday", or "3 Dec, 12:21 AM", never "Dec 3, 12:21 AM". The viewer's own
// calendar and clock; the year only when it isn't this year ("3 Dec 2025").
/** A day's words: "Today", "Yesterday", else "3 Dec". "" when the time isn't known. */
export function dayWords(/** @type {string | null | undefined} */ iso, now = new Date()) {
  const d = new Date(iso ?? ""); if (Number.isNaN(d.getTime())) return "";
  if (d.toDateString() === now.toDateString()) return "Today";
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return "Yesterday";
  return `${d.getDate()} ${d.toLocaleDateString("en-GB", { month: "short" })}${d.getFullYear() === now.getFullYear() ? "" : ` ${d.getFullYear()}`}`;
}
/** The clock alone, in the viewer's own time: "8:33 AM". "" when the time isn't known. */
export function clockWords(/** @type {string | number | Date | null | undefined} */ t) {
  const d = new Date(t ?? ""); return Number.isNaN(d.getTime()) ? "" : d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
}
/** A day and its clock: "Today, 4:20 PM", "Yesterday, 9:05 AM", "26 Nov, 4:20 PM". "" when the time isn't known. */
export function dayClock(/** @type {string | null | undefined} */ iso, now = new Date()) {
  const day = dayWords(iso, now);
  return day ? `${day}, ${clockWords(iso)}` : "";
}

/** How long ago, in the network About's own words ("3 hours ago", "2 days ago"; the hub's own ago): Studio's one age
 *  style, so a network agent's Connected since and Last check-in read the same on both entrances, and the shell
 *  footer's "<2 hours ago>". An ISO time or epoch ms; "" when the time isn't known. @param {string | number | null | undefined} iso */
export function agoWords(iso, now = Date.now()) {
  const t = typeof iso === "number" ? iso : Date.parse(String(iso ?? "")); if (!Number.isFinite(t)) return "";
  const s = Math.max(0, Math.floor((Number(now) - t) / 1000));
  if (s < 60) return "just now";
  const [n, unit] = s < 3600 ? [Math.floor(s / 60), "minute"] : s < 86_400 ? [Math.floor(s / 3600), "hour"] : [Math.floor(s / 86_400), "day"];
  return `${n} ${unit}${n === 1 ? "" : "s"} ago`;
}

/** The shared date shape after "since" or "as of": "4:20 PM today", "yesterday", "3 Dec" (day first, the year
 *  when it isn't this one). "" when the time isn't known. */
export function sinceWords(/** @type {string | null | undefined} */ iso, now = new Date()) {
  const d = dayWords(iso, now);
  return !d ? "" : d === "Today" ? `${dayClock(iso, now).slice(d.length + 2)} today` : d === "Yesterday" ? "yesterday" : d;
}

/** A day-first moment after "Since" on a card: "5:30 AM today", "yesterday, 5:30 AM", "8 Dec, 5:30 AM" (the
 *  year when it isn't this one). "" when the time isn't known. */
export function sinceClock(/** @type {string | null | undefined} */ iso, now = new Date()) {
  const d = dayWords(iso, now); if (!d) return "";
  return d === "Today" ? `${clockWords(iso)} today` : `${d === "Yesterday" ? "yesterday" : d}, ${clockWords(iso)}`;
}

/** A sidebar row's short "as of": the time alone today ("4:59 AM"), the day before today ("3 Dec", yesterday
 *  included; the year when it isn't this one). "" when the time isn't known. */
export function shortAsOf(/** @type {string | null | undefined} */ iso, now = new Date()) {
  const d = new Date(iso ?? ""); if (Number.isNaN(d.getTime())) return "";
  if (d.toDateString() === now.toDateString()) return clockWords(d);
  return `${d.getDate()} ${d.toLocaleDateString("en-GB", { month: "short" })}${d.getFullYear() === now.getFullYear() ? "" : ` ${d.getFullYear()}`}`;
}

/** When a thing last changed, short (Work's tables): "just now", "12 min ago", "3 h ago" today, then dayClock's
 *  "Yesterday, 9:05 AM" or "26 Nov, 4:20 PM". "" when the time isn't known. A time a little ahead (clocks apart) is "just now". */
export function updatedWords(/** @type {string | null | undefined} */ iso, now = new Date()) {
  const t = Date.parse(iso ?? ""); if (!Number.isFinite(t)) return "";
  const m = Math.floor((now.getTime() - t) / 60000);
  if (m < -1) return dayClock(iso, now);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  return dayWords(iso, now) === "Today" ? `${Math.floor(m / 60)} h ago` : dayClock(iso, now);
}

/** The ISO time newest first, a time that isn't recorded last (a stable sort keeps their own order). */
const at = (x) => { const v = Date.parse(x ?? ""); return Number.isFinite(v) ? v : -Infinity; };   // epoch 0 is a time, not "unknown"
export const byNewest = (a, b) => (at(b) === at(a) ? 0 : at(b) - at(a));
