// @ts-check
// The owner's time zone, from a person's browser: a Studio whose config names no zone (a server's clock is often UTC) files and labels
// its Press by the machine's clock until it knows one. When the host's info says it has none (ownerZoneKnown: false), the page reports
// this browser's zone once per browser session; the host keeps the first one it gets and never overwrites it or the config's.
export const OWNER_ZONE_KEY = "openrig:owner-zone-sent";

/** This browser's IANA zone, or "" when it can't say. */
export const browserZone = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone ?? ""; } catch { return ""; } };

/**
 * Report this browser's zone when the host has none. Returns whether it posted.
 * @param {any} info the host's /api/studio/info answer
 * @param {{ post: (path: string, init: any) => Promise<any>, storage?: Storage | null, zone?: () => string }} io
 */
export async function reportOwnerZone(info, { post, storage = sessionStore(), zone = browserZone }) {
  if (info?.ownerZoneKnown !== false) return false;
  try { if (storage?.getItem(OWNER_ZONE_KEY) === "1") return false; } catch { /* no storage: report on this page only */ }
  const tz = zone();
  if (!tz) return false;
  try { storage?.setItem(OWNER_ZONE_KEY, "1"); } catch { /* reported on this page only */ }
  await Promise.resolve(post("/api/studio/owner-zone", { method: "POST", body: { timeZone: tz } })).catch(() => null);
  return true;
}
const sessionStore = () => { try { return globalThis.sessionStorage ?? null; } catch { return null; } };
