// @ts-check
// The owner's time zone, from a person's browser: a Studio whose config names no zone (a server's clock is often UTC) files and labels
// its Press by the machine's clock until it knows one. When the host's info says it has none (ownerZoneKnown: false), the page reports
// this browser's zone once per browser session; the host keeps the first one it gets and never overwrites it or the config's.
export const OWNER_ZONE_KEY = "openrig:owner-zone-sent";

/** This browser's IANA zone, or "" when it can't say. */
export const browserZone = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone ?? ""; } catch { return ""; } };

/**
 * Report this browser's zone when the host has none. Returns whether it tried. The first view waits briefly; a late confirmed zone still reaches onZone.
 * @param {any} info the host's /api/studio/info answer
 * @param {{ post: (path: string, init: any) => Promise<any>, storage?: Storage | null, zone?: () => string, onZone?: (zone: string) => void, waitMs?: number }} io
 */
export async function reportOwnerZone(info, { post, storage = sessionStore(), zone = browserZone, onZone, waitMs = 1500 }) {
  if (info?.ownerZoneKnown !== false) return false;
  try { if (storage?.getItem(OWNER_ZONE_KEY) === "1") return false; } catch { /* no storage: report on this page only */ }
  const tz = zone();
  if (!tz) return false;
  // A failed write can be tried on a later page visit. Only the host's confirmation marks this session as reported.
  const work = Promise.resolve().then(() => post("/api/studio/owner-zone", { method: "POST", body: { timeZone: tz } })).then((r) => {
    // Only a zone the host recorded marks the session: an answer with no zone (bare UTC, nothing recorded) leaves it to report again.
    if (r?.ok !== true || typeof r.timeZone !== "string" || !r.timeZone) return;
    try { storage?.setItem(OWNER_ZONE_KEY, "1"); } catch { /* reported on this page only */ }
    onZone?.(r.timeZone);
  }).catch(() => null);
  // Home can use the saved day on its first read. A slower report doesn't hold the whole Studio closed; its callback updates Home later.
  let timer;
  await Promise.race([work, new Promise((resolve) => { timer = setTimeout(resolve, waitMs); })]);
  clearTimeout(timer);
  return true;
}
const sessionStore = () => { try { return globalThis.sessionStorage ?? null; } catch { return null; } };
