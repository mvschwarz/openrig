// Where an ask was asked from when it carries no work tags of its own. Agents often ask through Core's messaging skill,
// which tags nothing, so a Standing answer to such an ask had no mission to reach and fell back to the whole rig, with no "Applies to"
// line for the person to see or change. Its area is the asker's own open work: the rows addressed to it (in progress, pending, blocked)
// that carry a project or mission tag, at the narrowest level they agree on: one slice, else one mission, else one project (rows with
// no project at all name their mission alone, as a kernel's do). Work in several projects, or nothing tagged: no area (the rig). A
// list that can't be read is said apart ({ unread: true }), so it never reads as the whole rig. Kept a minute per asker, so the card
// and its Decide read the daemon once between them.
import { reachesIn, defaultReach } from "./decision-record.mjs";
const MS = 60_000, cache = new Map();
const SEAT = /^[A-Za-z0-9][\w.-]*@[A-Za-z0-9][\w.-]*$/, PART = /^[A-Za-z0-9][\w.-]{0,120}$/;

/** @param {(p: string) => Promise<{ status: number, body: any }>} daemon @param {string} asker
 *  @returns {Promise<{ project?: string, mission?: string, slice?: string, unread?: true } | null>} null: no area; { unread: true }: the
 *  rows couldn't be read. */
export async function askerArea(daemon, asker, now = Date.now()) {
  if (typeof asker !== "string" || !SEAT.test(asker) || asker.endsWith("@external")) return null;
  const hit = cache.get(asker);
  if (hit && now - hit.at < MS) return hit.area;
  const areas = [];
  for (const state of ["in-progress", "pending", "blocked"]) {
    const r = await Promise.resolve(daemon(`/api/queue/list?destinationSession=${encodeURIComponent(asker)}&state=${state}&limit=50`)).catch(() => null);
    if (!r || r.status !== 200) return { unread: true };   // unreadable: no guess, said apart from "no area", and nothing kept
    const rows = Array.isArray(r.body?.items) ? r.body.items : Array.isArray(r.body) ? r.body : [];
    for (const row of rows) {
      const tags = Array.isArray(row?.tags) ? row.tags : [];
      const val = (p) => { const v = tags.find((t) => typeof t === "string" && t.startsWith(p + ":"))?.slice(p.length + 1); return v && PART.test(v) ? v : ""; };
      // A mission with no project (a kernel's rows) is an area too.
      const project = val("project");
      if (!project && !val("mission")) continue;
      const mission = val("mission");
      areas.push({ project, mission, slice: mission ? val("slice") : "" });
    }
  }
  const one = (k, list) => { const s = new Set(list.map((a) => a[k])); return s.size === 1 ? [...s][0] : ""; };
  const project = areas.length ? one("project", areas) : "";
  // Rows that all lack a project agree on none, and then name their mission alone; rows that mix projects (or a project and none) name nothing.
  const noProject = areas.length > 0 && areas.every((a) => !a.project);
  const mission = project || noProject ? one("mission", areas) : "";
  const slice = mission ? one("slice", areas) : "";
  const area = project ? { project, ...(mission ? { mission } : {}), ...(slice ? { slice } : {}) } : mission ? { mission, ...(slice ? { slice } : {}) } : null;
  if (cache.size > 500) cache.clear();
  cache.set(asker, { area, at: now });
  return area;
}

/** Where a Standing answer to an ask can reach, for both Needs you's card and the save (decision-from-answer), so the person is never
 *  saved a reach they weren't shown. The area is the ask's own tags when they name a project or a mission (a mission with no project, as
 *  a kernel's asks carry, is an area); otherwise its asker's open work (askerArea); otherwise none, and the answer reaches the asker's rig.
 *  @returns {Promise<{ area: {project?: string, mission?: string, slice?: string} | null, reaches: string[], reach: string, rig: string,
 *  fromAsker: boolean, unread?: true }>} reach is the default level ("rig" with no area; "" when the asker's rows couldn't be read). */
export async function askReach(daemon, { project, mission, slice, asker } = {}, now = Date.now()) {
  const ok = (v) => typeof v === "string" && PART.test(v) ? v : "";
  const own = Object.fromEntries(Object.entries({ project: ok(project), mission: ok(mission), slice: ok(mission) ? ok(slice) : "" }).filter(([, v]) => v));
  const seat = typeof asker === "string" && SEAT.test(asker) && !asker.endsWith("@external") ? asker : "";
  const rig = seat ? (PART.test(seat.split("@")[1] ?? "") ? seat.split("@")[1] : "") : "";
  const fromAsker = !own.project && !own.mission && !!seat;
  const got = own.project || own.mission ? own : fromAsker ? await askerArea(daemon, seat, now) : null;
  // An asker whose rows couldn't be read: no area, and no reach either (never the whole rig on a failed read).
  if (got?.unread) return { area: null, reaches: [], reach: "", rig, fromAsker, unread: true };
  return { area: got, reaches: got ? reachesIn(got) : [], reach: defaultReach(got ?? {}), rig, fromAsker };
}

/** Tests: forget every asker's area. */
export const _resetAskerAreas = () => cache.clear();
