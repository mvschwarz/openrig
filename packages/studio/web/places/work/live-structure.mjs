// @ts-check
// Live's structure (Work › Live): the board opens on Work's own structure. Missions are rows of slice cards in five step columns (Planned,
// Building, In review, In QA, Proven); services are standing lanes; each mission has a "Not in a slice" line; work in neither is the
// "Not in a mission or service" pile. A slice's step is the step board's own rule (plan.mjs sliceStep), never one derived from requests.
// Requests (the one log, live-log.mjs) are squares inside their card, crossing waiting, claimed, done. Pure: no DOM, no clock.
import { sliceStep, sliceStepSince, sliceClosed, slicePaused, sliceUnread } from "./plan.mjs";

export const STEPS = Object.freeze([["planned", "Planned"], ["building", "Building"], ["review", "In review"], ["qa", "In QA"], ["proven", "Proven"]]);

/**
 * missions: Work's missions read (GET /api/places/work/plan?missions=1: { id, recordedId, title, workshape, service?, slices[] } per mission).
 * requests: the log's state at a moment (applyLog(...).requests). -> { missions, services, unfiled, folded }:
 *   missions: [{ id, title, slices: [{ key, title, step, since, requests }], notInSlice: requests }] (folded slices left out),
 *   services: [{ id, title, requests }] (a service's requests, its areas as their slice when tagged),
 *   unfiled: requests in no known mission or service,
 *   folded: [{ mission, key, title, why: "closed" | "paused" | "unread" }] (said under the board, not on it).
 * A request's mission matches a mission's id, recordedId or folder key; its slice matches a slice's key, id or aliases.
 */
export function structureOf(missions, requests) {
  const out = { missions: /** @type {any[]} */ ([]), services: /** @type {any[]} */ ([]), unfiled: /** @type {any[]} */ ([]), folded: /** @type {any[]} */ ([]) };
  const byMission = new Map(), names = (/** @type {any} */ m) => [m.id, m.recordedId].filter(Boolean).map(String);
  for (const m of missions ?? []) {
    if (!m || m.ok === false) continue;
    const isService = m.workshape === "service" || !!m.service;
    const entry = isService ? { id: m.id, title: m.title ?? m.id, requests: /** @type {any[]} */ ([]) }
      : { id: m.id, title: m.title ?? m.id, slices: /** @type {any[]} */ ([]), notInSlice: /** @type {any[]} */ ([]) };
    const slices = new Map();
    if (!isService) for (const sl of m.slices ?? []) {
      if (sl.proposed) continue;
      const fold = sliceClosed(sl) ? "closed" : slicePaused(sl) ? "paused" : sliceUnread(sl) ? "unread" : null;
      const card = { key: sl.key, title: sl.title ?? sl.key, step: sliceStep(sl), since: sliceStepSince(sl), requests: /** @type {any[]} */ ([]) };
      for (const n of [sl.key, sl.id, ...(sl.aliases ?? [])].filter(Boolean)) slices.set(String(n), card);
      if (fold) out.folded.push({ mission: m.id, key: sl.key, title: card.title, why: fold }); else entry.slices.push(card);
    }
    const target = { entry, slices, isService };
    for (const n of names(m)) byMission.set(n, target);
    (isService ? out.services : out.missions).push(entry);
  }
  for (const r of requests?.values?.() ?? []) {
    const t = r.mission ? byMission.get(String(r.mission)) : null;
    if (!t) { out.unfiled.push(r); continue; }
    if (t.isService) { t.entry.requests.push(r); continue; }
    const card = r.slice ? t.slices.get(String(r.slice)) : null;
    if (card) card.requests.push(r); else t.entry.notInSlice.push(r);
  }
  return out;
}

/** A square's place across its card: 0 waiting, 1 claimed, 2 done. */
export const squareCol = (/** @type {any} */ r) => (r.st === "wait" ? 0 : r.st === "claim" ? 1 : 2);
/** The column a card stands in (0..4). */
export const stepCol = (/** @type {string} */ step) => Math.max(0, STEPS.findIndex(([k]) => k === step));
