// What a mission's slices are, as OpenRig itself projects them (Core's scopes view: /api/scopes, /api/scopes/slice, /api/scopes/narrative):
// each slice's INTENT, its PLAN (the SPEC's mini-requirements) and what's DELIVERED (each proof-contract item, paired with the proof dropped
// for it, or not yet), its stage and status. Studio reads Core's projection rather than parsing the same files a second way, so Work and
// `rig proof` / the scopes view agree. Plus what only the queue knows: who's on a slice, what it waits on, when it last moved.
import { healthOf } from "../work.mjs";

const str = (/** @type {unknown} */ v) => (typeof v === "string" && v.trim() ? v.trim() : null);
const q = (/** @type {Record<string, string | null | undefined>} */ o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v)).toString();

/** Each slice's summary for one mission, by its folder name: { stage, status, paired, total, readiness } (Core's /api/scopes?mission=).
 *  null when Core can't read it (an older Core, a mission outside its catalog): the page then keeps Studio's own reading. */
// A promise is PROVEN only by a drop whose verdict passes (PASS, CLEAR, Proven, Accepted). Core's proof.paired counts any drop, a
// NOT-CLEAR one included, so Work read "2 of 3 proven" from two NOT-CLEAR walks. `paired` here is
// the proven count; `dropped` keeps Core's count of promises with any drop (a slice with drops has started).
const PASSING = /^(pass|clear|proven|accepted)\b/i;
export const PROVEN_MS = 60_000;
const provenKept = new Map();   // [project, mission, slice, Core's paired, total] -> { at, n }
/** Tests: forget the kept proven counts. */
export const forgetProven = () => provenKept.clear();
const passing = (/** @type {any[]} */ drops) => Array.isArray(drops) && drops.some((x) => PASSING.test(String(x?.verdict ?? "").trim()));
export async function missionScopes(daemon, { project, mission }) {
  const r = await Promise.resolve(daemon(`/api/scopes?${q({ mission, project })}`)).catch(() => null);
  const slices = r?.status === 200 && Array.isArray(r.body?.slices) ? r.body.slices : null;
  if (!slices) return null;
  const rows = slices.filter((s) => s && typeof s.dirName === "string");
  // Verdicts live in each slice's detail: read only for slices that have drops at all, and kept PROVEN_MS keyed by Core's own counts (a new
  // drop changes them, so it's read at once; the overview reads every mission's slices on each load, and on a fleet each read is relayed).
  // A detail that can't be read proves nothing, and isn't kept.
  const now = Date.now();
  const proven = new Map(await Promise.all(rows.filter((s) => Number(s.proof?.paired) > 0).map(async (s) => {
    const key = JSON.stringify([project ?? "", mission, s.dirName, s.proof?.paired, s.proof?.total]), hit = provenKept.get(key);
    if (hit && now - hit.at < PROVEN_MS) return /** @type {[string, number]} */ ([s.dirName, hit.n]);
    const d = await Promise.resolve(daemon(`/api/scopes/slice?${q({ mission, slice: s.dirName, project })}`)).catch(() => null);
    const b = d?.status === 200 && d.body && typeof d.body === "object" ? (d.body.detail ?? d.body) : null;
    if (!Array.isArray(b?.proofContract)) return /** @type {[string, number]} */ ([s.dirName, 0]);
    const n = b.proofContract.filter((c) => passing(c?.drops)).length;
    if (provenKept.size > 2000) provenKept.clear();
    provenKept.set(key, { at: now, n });
    return /** @type {[string, number]} */ ([s.dirName, n]);
  })));
  return new Map(rows.map((s) => [s.dirName, {
    stage: str(s.stage), status: str(s.status),
    paired: proven.get(s.dirName) ?? 0, dropped: Number.isFinite(s.proof?.paired) ? s.proof.paired : 0, total: Number.isFinite(s.proof?.total) ? s.proof.total : 0,
    readiness: str(s.readiness?.state),
  }]));
}

/** "## Current state" of PROGRESS.md, as written (the narrative Core serves for display, never a count). */
export const currentStateOf = (/** @type {string | null} */ md) => {
  const m = /^##\s+Current state\s*$([\s\S]*?)(?=^##\s|(?![\s\S]))/m.exec(String(md ?? ""));
  const t = m ? m[1].trim() : "";
  return t && !/^\[Record the current delivery state/.test(t) ? t : null;
};

/** One slice's INTENT -> PLAN -> DELIVERED from Core (/api/scopes/slice), and PROGRESS's current state (/api/scopes/narrative).
 *  -> { intent, plan: [text], delivered: [{ n, text, paired, proofs: [{ verdict, kind, media }] }], stage, status, paired, total, now } | null */
// A slice's projection on a paired machine, kept while its folder's listing is unchanged (SPEC, PROGRESS, PROOF and the proof folder's
// times): every Work overview reads two of these per slice, each a relayed call (a fleet overview: 114 of its 536 calls). At most
// SCOPE_KEEP_MS, since a proof file edited in place doesn't change the folder's listing. Only a full answer is kept.
export const SCOPE_KEEP_MS = 10 * 60_000;
const scopeKept = new Map();   // folder -> { sig, at, v }
/** Tests: forget the kept slice projections. */
export const forgetScopes = () => scopeKept.clear();
/** sliceScope, kept by its slice folder's listing (hostfs listingSig) when it has one. @param {any} daemon @param {{ project?: string | null, mission: string, slice: string }} a
 *  @param {{ folder: string, sig: string | null }} at */
export async function sliceScopeKept(daemon, a, { folder, sig }) {
  const hit = sig ? scopeKept.get(folder) : null;
  if (hit && hit.sig === sig && Date.now() - hit.at < SCOPE_KEEP_MS) return hit.v;
  const v = await sliceScope(daemon, a);
  if (v && sig) { if (scopeKept.size > 2000) scopeKept.clear(); scopeKept.set(folder, { sig, at: Date.now(), v }); }
  return v;
}
export async function sliceScope(daemon, { project, mission, slice }) {
  const [d, n] = await Promise.all([`/api/scopes/slice?${q({ mission, slice, project })}`, `/api/scopes/narrative?${q({ mission, slice, project })}`]
    .map((u) => Promise.resolve(daemon(u)).catch(() => null)));
  const b = d?.status === 200 && d.body && typeof d.body === "object" ? (d.body.detail ?? d.body) : null;
  if (!b || !Array.isArray(b.proofContract)) return null;
  const narrative = n?.status === 200 ? (typeof n.body === "string" ? n.body : str(n.body?.text) ?? str(n.body?.content) ?? str(n.body?.narrative)) : null;
  return {
    intent: str(b.intent), plan: (Array.isArray(b.miniRequirements) ? b.miniRequirements : []).map(String).filter((x) => x.trim()),
    delivered: b.proofContract.map((c) => ({ n: Number(c.index) || null, text: String(c.text ?? ""), paired: c.paired === true,
      proofs: (Array.isArray(c.drops) ? c.drops : []).map((x) => ({ verdict: str(x.verdict), kind: str(x.artifactType), media: Array.isArray(x.media) ? x.media.map(String) : [], file: str(x.file) })) })),
    stage: str(b.stage), status: str(b.status), paired: b.proofContract.filter((c) => passing(c?.drops)).length, dropped: Number(b.proof?.paired) || 0,
    total: Number(b.proof?.total) || 0, now: currentStateOf(narrative),
  };
}

const SEAT = /^[A-Za-z0-9._-]+@(?!external$)[A-Za-z0-9._-]+$/;
/** Who's on a slice and what it waits on, from its open work: the owner is the agent on its most recently moved open item (else the SPEC's
 *  recorded owner); next is that item, with who it waits on (you, the agent, or what it's blocked on). Plus healthOf's counts and last
 *  movement. "No one on this" is the drift: a slice that MOVED (some proof in, or work that closed) and has nothing open now, not proven.
 *  A slice that never started is just planned, not abandoned. */
export function runOf(items, { recordedOwner = null, proven = false, started = false, anySeat = false } = {}) {
  const h = healthOf(items);
  const t = (/** @type {any} */ i) => (Number.isFinite(Date.parse(i.updatedAt)) ? Date.parse(i.updatedAt) : 0);
  // An FYI (an update to a person, items.mjs fyi) is something to read, never open work or a step that waits on anyone.
  const open = items.filter((i) => i.open && !i.fyi).sort((a, b) => (b.stuck ? 1 : 0) - (a.stuck ? 1 : 0) || t(b) - t(a));
  // anySeat: a mission on a paired machine, whose seats this Studio's own roster doesn't list (every slice read "no owner"):
  // an assignee with a seat's address (name@rig, never a person or a conversation) is that machine's agent.
  const seat = (/** @type {any} */ a) => a?.kind === "agent" || (anySeat && a?.kind === "unknown" && SEAT.test(String(a.address ?? "")));
  // The owner is the seat on the slice's work that's moving: claimed (in progress) before waiting to start before parked, and build work
  // before a review or QA-gated row; recency only breaks ties (a newer parked QA row would otherwise make
  // its tester the slice's owner while the builder's row is in progress). The next step keeps its own order (stuck first, then newest).
  const GATED = ["qa", "review", "spec-review"], STATE_RANK = /** @type {Record<string, number>} */ ({ "in-progress": 0, pending: 1, blocked: 2 });
  const rank = (/** @type {any} */ i) => ((i.gates ?? []).some((/** @type {string} */ g) => GATED.includes(g)) ? 10 : 0) + (STATE_RANK[i.state] ?? 3);
  const finished = items.some((i) => !i.open && !i.canceled && (i.state === "done" || i.state === "handed-off"));
  const top = open[0] ?? null, agent = open.filter((i) => seat(i.assignee)).sort((a, b) => rank(a) - rank(b) || t(b) - t(a))[0]?.assignee ?? null;
  return {
    owner: agent ? { kind: "agent", name: agent.name ?? String(agent.address ?? "").split("@")[0] ?? null, address: agent.address ?? null } : recordedOwner ? { kind: "recorded", name: recordedOwner } : null,
    next: top ? { id: top.id, title: top.title, state: top.state, stateWords: top.stateWords ?? null, who: top.assignee ?? null, blockedOn: top.blockedOn ?? null, stuck: !!top.stuck } : null,
    open: h.open, needsYou: h.needsYou, stuck: h.stuck, last: h.last,
    // Its work closed as done (handed on counts; canceled, failed or denied don't) with nothing open and not proven: the work is finished
    // and its proof isn't recorded yet, never "No one on this" (a built, tested slice read "Paused · No one on this").
    awaitingProof: !open.length && !proven && finished,
    // The drift: it moved (a proof dropped, or work that closed without finishing) and nothing is open now, nor finished, nor proven.
    noOne: !open.length && !proven && !finished && (started || items.some((i) => !i.open)),
    // When each step began, from the records that set it (Live's board): build work opened, a review or QA gate's item opened, the last
    // finished item closed (awaiting proof). Proven has no time here: the items don't record when its proof landed.
    since: sinceOf(items, open, GATED),
  };
}
function sinceOf(items, open, GATED) {
  const ms = (/** @type {any} */ s) => { const n = Date.parse(s); return Number.isFinite(n) ? n : null; };
  const pick = (/** @type {any[]} */ xs, /** @type {(i: any) => any} */ f, /** @type {boolean} */ last) => xs.reduce((/** @type {number | null} */ m, i) => {
    const v = ms(f(i)); return v != null && (m == null || (last ? v > m : v < m)) ? v : m; }, null);
  const gated = (/** @type {any} */ i, /** @type {string[]} */ gs) => (i.gates ?? []).some((/** @type {string} */ g) => gs.includes(g));
  const iso = (/** @type {number | null} */ n) => (n == null ? null : new Date(n).toISOString());
  const build = open.filter((i) => !gated(i, GATED));
  return {
    building: iso(pick(build.length ? build : open, (i) => i.createdAt, false)),
    review: iso(pick(open.filter((i) => gated(i, ["review", "spec-review"])), (i) => i.createdAt, false)),
    qa: iso(pick(open.filter((i) => gated(i, ["qa"])), (i) => i.createdAt, false)),
    finished: iso(pick(items.filter((i) => !i.open && !i.canceled && (i.state === "done" || i.state === "handed-off")), (i) => i.updatedAt, true)),
  };
}

/** A mission's items that belong to none of its slices ("Not in a slice"): no slice tag, or one that names no slice here. */
export function notInSlice(items, slices) {
  const known = new Set(slices.flatMap((s) => [s.key, s.id, ...(s.aliases ?? [])]).filter(Boolean));
  return items.filter((i) => !(i.slices ?? []).some((x) => known.has(x)));
}
