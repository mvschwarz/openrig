// A mission's execution, as OpenRig itself projects it: Core's execution view (GET /api/views/execution?mission=&project=, the same
// projection Core's TUI draws in packages/tui/src/execution/execution-model.ts). Studio reads it and reduces it the way the TUI does (its
// joins, state words, problems and next steps, ported here so Work and the TUI say the same thing), never a second reading of the files.
// What isn't recorded reads INDETERMINATE in Core and "not recorded" here, with Core's basis; never a guess.

import { waitParts } from "../../../web/places/work/blocker.mjs";

const IND = "INDETERMINATE";
/** What a row waits on, in Work's words (blocker.mjs waitParts): the same kind of wait the slice page says; never a raw address, id or
 *  recorded label on the card. */
const waitedOn = (/** @type {unknown} */ v) => waitParts(String(v))?.head ?? String(v);
const str = (/** @type {unknown} */ v) => (typeof v === "string" && v.trim() ? v.trim() : null);
const known = (/** @type {unknown} */ v) => v !== undefined && v !== null && v !== IND;

/** A slice is done when its outcome is accepted, as the TUI judges it (execution-model.ts outcomeComplete): configured readiness, ready,
 *  and every item accepted. Closed or declared done alone isn't done; a closed slice whose outcome was accepted is. */
export const accepted = (/** @type {any} */ f) => { const r = f.readiness, items = Array.isArray(r?.items) ? r.items : [];
  return !!r?.configured && r.state === "ready" && items.length > 0 && items.every((/** @type {any} */ i) => i.state === "accepted"); };
/** The TUI's state word for a slice, first match wins (execution-model.ts stateWord). */
export function stateWord(/** @type {any} */ f) {
  const a = f.lane?.activity;
  if (Number(a?.needs_input?.count) > 0) return "needs input";
  if (a?.activity === "working") return "working";
  if (f.problem?.startsWith("waits on")) return "blocked";
  if (f.problem) return "waiting";
  if (f.work.some((/** @type {any} */ w) => w.state === "blocked")) return "waiting";
  if (f.work.length) return "assigned";
  const b = f.ladder?.recorded_status?.bucket, w = String(f.ladder?.recorded_status?.word ?? "").toLowerCase();
  if (b === "closed") return "closed";
  // Reopened when an outcome item was withdrawn or rejected.
  const r = f.readiness, items = Array.isArray(r?.items) ? r.items : [];
  if (accepted(f)) return "outcome complete";
  if (r?.configured && items.some((/** @type {any} */ i) => i.state === "withdrawn" || i.state === "rejected")) return "reopened";
  if (r?.configured) return "outcomes pending";
  if (w === "retired") return "retired";
  if (w === "deferred") return "deferred";
  if (b === "done") return "declared done";
  return "planned";
}
/** What holds a slice up (execution-model.ts problemText): a question showing, the first row it waits on, or its row parked (not working). */
export function problemOf(/** @type {any} */ f) {
  const a = f.lane?.activity;
  if (Number(a?.needs_input?.count) > 0) return `needs input: ${str(a?.needs_input?.reason) ?? a.needs_input.count}`;
  const b = (f.seq?.blocked_on_rows ?? [])[0];
  if (b && str(b.blocked_on)) return `waits on ${waitedOn(b.blocked_on)}`;
  if (f.park && f.park.pickup_state && f.park.pickup_state !== "working") return `${f.park.pickup_state}${Number.isFinite(f.park.age_minutes) ? ` ${f.park.age_minutes} min` : ""}`;
  return null;
}
/** Its next step (execution-model.ts nextText): ready, or after what it depends on; none once its outcome is complete, it's closed or
 *  worked, or a row holds it. */
export function nextOf(/** @type {any} */ f) {
  if (f.state === "outcome complete" || f.state === "closed" || f.work.length || (f.seq?.blocked_on_rows ?? []).length) return null;
  if (f.seq?.next_up === true) return "ready to start";
  return Array.isArray(f.seq?.depends_on) && f.seq.depends_on.length ? `after ${f.seq.depends_on.join(", ")}` : null;
}
const MARK = /** @type {Record<string, string>} */ ({ working: "●", "needs input": "◐", blocked: "⚑", "outcome complete": "✓", done: "✓", failed: "✕" });
const RUNGS = /** @type {const} */ ([["locked", "spec locked"], ["built", "built"], ["reviewed", "reviewed"], ["folded", "merged"], ["adopted", "live"]]);

/** Core's row reduced to what Work draws: per slice (in plan order) its wave, state, problem, owners, next step and ladder; per mission the
 *  TUI's NOW / NEXT / PROGRESS and the waves in order. null when Core can't give the view (older Core, a mission outside its catalog). */
export function reduceExecution(/** @type {any} */ row) {
  if (!row || !Array.isArray(row.q4_ladder)) return null;
  const q2 = Array.isArray(row.q2_sequencing) ? row.q2_sequencing : [], q3 = Array.isArray(row.q3_care) ? row.q3_care : [];
  const lanes = Array.isArray(row.q1_lanes) ? row.q1_lanes : [], parks = Array.isArray(row.q5_park) ? row.q5_park : [];
  const ready = new Map((row.readiness?.slices ?? []).map((/** @type {any} */ s) => [s.scope, s.readiness ?? null]));
  const pos = (/** @type {any} */ l) => { const i = q2.findIndex((s) => s.slice_id === l.slice_id || s.dir === l.dir); return i < 0 ? q2.length : i; };
  const done = new WeakSet();   // the slices whose outcome is accepted (the TUI's done), kept off the page's payload
  const slices = [...row.q4_ladder].sort((a, b) => pos(a) - pos(b)).map((l) => {
    const seq = q2.find((s) => s.slice_id === l.slice_id || s.dir === l.dir) ?? null, care = q3.find((c) => c.slice_id === l.slice_id) ?? null;
    const lane = lanes.find((x) => x.slice === l.slice_id || x.slice === l.dir) ?? null, park = lane ? parks.find((p) => p.qitem_id === lane.qitem_id) ?? null : null;
    const work = Array.isArray(seq?.work_rows) && seq.work_rows.length ? seq.work_rows : lane ? [lane] : [];
    // The slice's own outcome, on its ladder row (Core reads an inactive slice's too); an older Core's mission readiness covers active ones.
    const f = /** @type {any} */ ({ id: l.slice_id, dir: l.dir, seq, lane, park, work, ladder: l, readiness: l.readiness ?? ready.get(l.dir) ?? null });
    f.problem = problemOf(f); f.state = stateWord(f); f.next = nextOf(f);
    const s = {
      id: str(l.slice_id), dir: str(l.dir), wave: known(care?.build_wave) ? care.build_wave : null, reviewModel: known(care?.review_model) ? care.review_model : null,
      dial: known(care?.planning_dial) ? care.planning_dial : null, outcomeKnown: !!f.readiness?.configured, state: f.state, mark: MARK[f.state] ?? "○", problem: f.problem, next: f.next,
      owners: [...new Set(work.map((/** @type {any} */ w) => String(w.seat ?? "").split("@")[0]).filter(Boolean))],
      // Their seats too, so the page can name two owners with one short name apart (Live's one rule), as its slice table does.
      ownerSeats: [...new Set(work.map((/** @type {any} */ w) => String(w.seat ?? "")).filter(Boolean))],
      planned: (seq?.planned_owners ?? []).map((/** @type {any} */ p) => `${p.component}: ${String(p.owner).split("@")[0]}`),
      after: Array.isArray(seq?.depends_on) ? seq.depends_on : null, afterBasis: Array.isArray(seq?.depends_on) ? null : str(seq?.next_up_basis),
      work: work.slice(0, 5).map((/** @type {any} */ w) => ({ id: str(w.qitem_id), summary: str(w.summary), state: str(w.state) ?? str(w.pickup?.state), seat: String(w.seat ?? "").split("@")[0] || null })),
      ladder: RUNGS.map(([k, words]) => { const r = l[k] ?? {}, v = k === "built" ? (typeof r.candidate_sha === "string" && r.candidate_sha !== IND ? true : IND) : r.value;
        return { rung: words, state: v === true ? "yes" : v === false ? "no" : v === "NOT_APPLICABLE" ? "not applicable" : "not recorded", basis: str(r.basis) }; }),
    };
    if (accepted(f)) done.add(s);
    return s;
  });
  // Done as the TUI counts it (overviewLines): an accepted outcome, never a close alone (CodeRabbit on #5474).
  const complete = slices.filter((s) => done.has(s));
  const active = slices.filter((s) => s.work.length || s.problem);
  // Next: ready to start, else the first slice that isn't done or worked, and isn't one the page folds away as closed (below).
  const next = slices.find((s) => s.next === "ready to start")
    ?? slices.find((s) => !done.has(s) && !s.work.length && s.state !== "closed" && s.state !== "declared done");
  const waves = /** @type {{ wave: string | null, reviewModel: string | null, slices: any[] }[]} */ ([]);
  // Closed slices (closed in place, or declared done) fold out of the waves, one click away.
  const shut = slices.filter((s) => s.state === "closed" || s.state === "declared done");
  for (const s of slices) { if (shut.includes(s)) continue; let w = waves.find((x) => x.wave === s.wave); if (!w) { w = { wave: s.wave, reviewModel: s.reviewModel, slices: [] }; waves.push(w); } w.slices.push(s); }
  // A mission with no slices isn't done: nothing has been planned yet (the TUI's allComplete).
  const allDone = slices.length > 0 && complete.length === slices.length;
  return {
    open: !allDone, total: slices.length, complete: complete.length,
    working: slices.filter((s) => s.state === "working").length, waiting: slices.filter((s) => s.problem).length,
    now: active.map((s) => ({ id: s.id, dir: s.dir, owners: s.owners, state: s.state, problem: s.problem })),
    // The next slice, with its reason only when Core recorded one (ready, or after what it depends on); otherwise just its name.
    next: next ? { id: next.id, dir: next.dir, words: next.next ?? null } : null,
    // With nothing next, why, in the TUI's words (execution-model.ts).
    nextWhy: next ? null : allDone ? "Every slice is done."
      : active.length ? "Waiting on the work in progress." : "Nothing lined up next yet.",
    waves, closed: shut.map((s) => ({ id: s.id, dir: s.dir, state: s.state })), records: str(row.q4_records?.basis), derivedAt: str(row.derived_at),
  };
}

/** Core's execution view for one mission, reduced (reduceExecution): { view } when Core answered (view null when it has nothing recorded for
 *  the mission yet), { view: null, failed: true } when it didn't (no answer, a refusal, or an answer without its rows). */
export async function readExecutionResult(daemon, { project, mission }) {
  const q = new URLSearchParams(Object.entries({ mission, project }).filter(([, v]) => v)).toString();
  const r = await Promise.resolve(daemon(`/api/views/execution?${q}`)).catch(() => null);
  if (r?.status !== 200 || !Array.isArray(r.body?.rows)) return { view: null, failed: true };
  return { view: r.body.rows[0] ? reduceExecution(r.body.rows[0]) : null };
}
/** Core's execution view for one mission, reduced (reduceExecution). null when Core can't give it, or has none. */
export async function readExecution(daemon, where) { return (await readExecutionResult(daemon, where)).view; }
