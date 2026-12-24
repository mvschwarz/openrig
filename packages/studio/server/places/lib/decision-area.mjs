// Where an ask was asked from when it carries no work tags of its own. Agents often ask through Core's messaging skill,
// which tags nothing, so a Standing answer to such an ask had no mission to reach and fell back to the whole rig, with no "Applies to"
// line for the person to see or change. Its area is the asker's own open work: the rows addressed to it (in progress, pending, blocked)
// that carry a project tag, at the narrowest level they agree on: one slice, else one mission, else one project. Work in several
// projects, nothing tagged, or a list that can't be read: no area, as before. Kept a minute per asker, so the card and its Decide read
// the daemon once between them.
const MS = 60_000, cache = new Map();
const SEAT = /^[A-Za-z0-9][\w.-]*@[A-Za-z0-9][\w.-]*$/, PART = /^[A-Za-z0-9][\w.-]{0,120}$/;

/** @param {(p: string) => Promise<{ status: number, body: any }>} daemon @param {string} asker
 *  @returns {Promise<{ project: string, mission?: string, slice?: string } | null>} */
export async function askerArea(daemon, asker, now = Date.now()) {
  if (typeof asker !== "string" || !SEAT.test(asker) || asker.endsWith("@external")) return null;
  const hit = cache.get(asker);
  if (hit && now - hit.at < MS) return hit.area;
  const areas = [];
  for (const state of ["in-progress", "pending", "blocked"]) {
    const r = await Promise.resolve(daemon(`/api/queue/list?destinationSession=${encodeURIComponent(asker)}&state=${state}&limit=50`)).catch(() => null);
    if (!r || r.status !== 200) return null;   // unreadable: no guess, and nothing kept
    const rows = Array.isArray(r.body?.items) ? r.body.items : Array.isArray(r.body) ? r.body : [];
    for (const row of rows) {
      const tags = Array.isArray(row?.tags) ? row.tags : [];
      const val = (p) => { const v = tags.find((t) => typeof t === "string" && t.startsWith(p + ":"))?.slice(p.length + 1); return v && PART.test(v) ? v : ""; };
      const project = val("project");
      if (!project) continue;
      const mission = val("mission");
      areas.push({ project, mission, slice: mission ? val("slice") : "" });
    }
  }
  const one = (k, list) => { const s = new Set(list.map((a) => a[k])); return s.size === 1 ? [...s][0] : ""; };
  const project = areas.length ? one("project", areas) : "";
  const mission = project ? one("mission", areas) : "";
  const slice = mission ? one("slice", areas) : "";
  const area = project ? { project, ...(mission ? { mission } : {}), ...(slice ? { slice } : {}) } : null;
  if (cache.size > 500) cache.clear();
  cache.set(asker, { area, at: now });
  return area;
}

/** Tests: forget every asker's area. */
export const _resetAskerAreas = () => cache.clear();
