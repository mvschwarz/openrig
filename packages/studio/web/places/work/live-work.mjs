// @ts-check
// Live, inside Work: Calm and Live are the same page. Calm is still; Live adds a time bar (last night plays back, then it's live) and motion
// on Work's own pages: All work's Missions table, and a project's or a mission's work in three views, Rows, Board and Diagram (slices grouped
// by the agent who has them), with the slices table under it as the live feed. Every page has a line above its title naming the level
// (Workspace › Project › Mission › Slice › Request) and a Calm / Live switch that keeps the level. Requests show as small pieces on their
// slice (done, being worked on, waiting).
// A slice's step is the step board's own rule (plan.mjs sliceStep), never one derived from requests; a slice moves only when its records do.
import { html, nothing, render, repeat, trusted } from "../../shell/tpl.mjs";
import { liveClient } from "../../live.mjs";
import { stepOf, applyLog, mergeSteps, missionsOf, inMissions, addressParts } from "../../live-log.mjs";
import { paceOf, lastNight, tabTime, markPlayed, startOf } from "./live-replay.mjs";
import { sliceStep, sliceClosed, slicePaused, sliceUnread } from "./plan.mjs";
import { plainTitle } from "./library.mjs";   // the mission's own name, as its page says it
import { styles } from "./view.mjs";
import { SLICE_PEEK, AGENT_PEEK, showMoment, shortName, sliceRef, namesOf } from "./live-sidebar.mjs";   // Live's readings in the drawer: a slice, an agent
import { sentence, feedNames, liveWho } from "./live.mjs";
// Who is looking, as the host's open read last said: one browser's viewer, the same for every level it draws; unknown
// (nobody is "you") until a read says.
let lastWho = liveWho(null);
/** An open read's viewer: a read that failed is a view whose viewer isn't known, never the last one's (a Viewing as switch then a failed
 *  read must not keep the first person's "you"). @param {any} open */
export const heard = (open) => { lastWho = open && Array.isArray(open.events) ? liveWho(open.viewer, open.people) : liveWho(null); };
/** Who is looking now, as the last open read said. */
export const viewerNow = () => lastWho;
import { readStuck, followStuck, stuckNowOf } from "./live-stuck.mjs";
import { coverage } from "./live-cover.mjs";   // whether the page shows the whole log up to now (Live or Behind live)   // Core's stuck judgement (Work's own rule), the one Live says

export const LW_WORDS = Object.freeze({
  levels: ["Workspace", "Project", "Mission", "Slice", "Request"], all: "All work", where: "Where you are",
  calm: "Calm", live: "Live", how: "How Work is shown", view: "View", views: [["work", "Work"], ["rows", "Rows"], ["board", "Board"], ["diagram", "Diagram"], ["agents", "Agents"]],
  feedHead: ["Slice", "Where", "What's happening", "Moved"], showAll: (/** @type {number} */ n) => `Show all ${n}`, showLess: "Show fewer", nothingYet: "Nothing has happened here yet.", quietSince: "Nothing has happened here since last night.",
  latest: "Latest", untitled: "Untitled request", notInMission: "Not in a mission",
  watch: "Watch live", moving: (/** @type {number} */ n) => `${n} request${n === 1 ? "" : "s"} moving.`,
  play: "Play", pause: "Pause", replay: "Play last night again", now: "Now", time: "Time",
  playing: "Playing back last night", liveNow: "Live", behind: "Behind live", reading: "Reading the work…", down: "Not live: reconnecting",
  pieces: (/** @type {number} */ d, /** @type {number} */ c, /** @type {number} */ w, /** @type {number} */ h = 0) => [d && `${d} done`, c && `${c} being worked on`, w && `${w} waiting`, h && `${h} on hold`].filter(Boolean).join(", ") || "No requests",
  legend: [["done", "Request done"], ["claim", "Being worked on"], ["wait", "Waiting"], ["hold", "On hold"]],
  steps: [["planned", "Planned"], ["building", "Building"], ["review", "In review"], ["qa", "In QA"], ["proven", "Proven"]],
  heads: ["Planned", "Building", "Review", "QA", "Proven"],   // over narrow columns; the full word is the title
  notInSlice: "Not in a slice", noSlice: "No slice", unfiled: "Not in a mission or service",
  quiet: (/** @type {number} */ n) => `${n} quiet mission${n === 1 ? "" : "s"}, nothing in the last day`,
  // A past moment: slices the log can't place (nothing in it yet, a step it doesn't record, a close it didn't see) aren't placed, and the page says how many.
  notYet: (/** @type {number} */ n) => `Where ${n === 1 ? "1 slice" : `${n} slices`} stood at this moment isn't recorded, so ${n === 1 ? "it isn't" : "they aren't"} placed.`, more: (/** @type {number} */ n) => `and ${n} more`, onHold: "On hold", noOne: "No one on it", nobody: "No one", notStarted: "Not started", done: "Done",
  services: "Services", missions: "Missions",
  partial: "Some open requests aren't shown.", unreadOpen: "Studio couldn't read the open requests just now.",
  // The Agents view with no agent to show, by how the open requests were read (readOf): only a complete read says nobody has work.
  agentsNone: /** @type {Record<string, string>} */ ({ complete: "No agent has work here right now.", loading: "Reading the work…",
    failed: "Studio couldn't read the open requests just now, so it can't say which agents have work here.",
    partial: "None of the open requests Studio could read is for this view. Some aren't shown." }),
  unreadSome: "Studio couldn't read the open requests just now, so older work may be missing.",
  // The night's history couldn't be read whole (a failed read, the page cap, or events pruned by retention): the replay may miss steps.
  historyPartial: "Some of the night's history couldn't be read, so the replay may be missing steps.",
});
const STEP_KEYS = LW_WORDS.steps.map(([k]) => k);
const headsTpl = () => LW_WORDS.steps.map(([, w], i) => html`<span class="lab" title=${w}>${LW_WORDS.heads[i]}</span>`);
/** When Core's judgement dates it (claimed, or asked): ms, else the log's. @param {any} q @param {any} st */
const stuckSince = (q, st) => { const t = Date.parse(String(st?.since ?? "")); return Number.isFinite(t) ? t : q.since; };
/** More missions than this on a project: Rows fold proven and not-started slices, and the Board uses the workspace's compact lines. */
export const FOLD_MISSIONS = 4;
/** The fold's line: "2 proven, 3 not started". @param {any[]} rest */
const foldWords = (rest) => { const p = rest.filter((s) => s.step === "proven").length, n = rest.length - p; return [p ? `${p} proven` : "", n ? `${n} not started` : ""].filter(Boolean).join(", "); };
const DAY = 86_400_000;
/** A request tagged with another project stays out; one with no project tag (many are filed by mission alone) matches by its mission, so
 *  it's never hidden. */
const inProject = (/** @type {any} */ q, /** @type {string} */ project = "") => !project || !q.project || q.project === project;
/** A place's keys: with its project, then without (a request filed by mission alone). @param {{ project?: string, mission?: string, slice?: string | null }} p */
const placeKeys = (p) => (p.project ? [placeKey(p), placeKey({ ...p, project: "" })] : [placeKey(p)]);
const placeKey = (/** @type {any} */ q) => `${q.project ? `${q.project}/` : ""}${q.mission ?? ""}${q.slice ? `/${q.slice}` : ""}`;
/** On hold: blocked on something else, or untouched for a day. It never shows as moving or stuck. @param {any} q @param {number} now */
export const onHold = (q, now) => q.st !== "done" && (q.hold === true || now - q.since > DAY);
/** A request's mark: done, on hold, being worked on, waiting (a long wait that isn't on hold warns). @param {any} q @param {number} now @param {number} lateMs */
const markOf = (q, now, lateMs) => (q.st === "done" ? "done" : onHold(q, now) ? "hold" : q.st === "wait" && now - q.since > lateMs ? "wait late" : q.st);

// ---- the route: ?live=1 and ?as=rows|board|diagram ride on every Work level
const VIEWS = ["work", "rows", "board", "diagram", "agents"];
/** Whether Work is shown Live here. @param {any} r */
export const isLive = (r) => r?.live === true;
/** Live's fresh reads of one thing (a list, a roster, a plan), numbered: each answer is applied when it arrives, unless a later read of
 *  the same thing was applied already. read() gives the usable answer or null. @param {AbortSignal} signal */
export function newest(signal) {
  let asked = 0, applied = 0;
  return async (/** @type {() => any} */ read, /** @type {(v: any) => void} */ apply) => {
    const n = ++asked, v = await Promise.resolve().then(read).catch(() => null);
    if (signal.aborted || !v || n < applied) return;
    applied = n; apply(v);
  };
}
/** The view a project (Rows by default) or a mission (Board by default) is shown in. @param {any} r */
export const viewOf = (r) => (VIEWS.includes(r?.as) ? r.as : defaultView(r));
/** A level's own view: the workspace's Work, a project's Rows, a mission's Board. @param {any} r */
export const defaultView = (r) => (r?.mission ? "board" : r?.project ? "rows" : "work");
/** The views a level offers: the workspace Work and Agents; a project or mission Rows, Board, Agents, and the Diagram only where its slices
 *  have recorded steps (stepsRecorded). @param {any} r @param {boolean} [stepped] */
export const viewsOf = (r, stepped = false) => (r?.mission || r?.project ? ["rows", "board", ...(stepped ? ["diagram"] : []), "agents"] : ["work", "agents"]);
/** The view shown: the one asked for when this level offers it, else the level's own. @param {any} r @param {string[]} offered */
export const shownView = (r, offered) => (offered.includes(viewOf(r)) ? viewOf(r) : defaultView(r));
/** The route's live and as from the address's params (index.mjs parse). @param {Record<string, string>} params */
export const liveParams = (params = {}) => ({ ...(params.live === "1" ? { live: true } : {}), ...(VIEWS.includes(params.as) ? { as: params.as } : {}) });
/** Puts live and as back on an address (index.mjs href); a level's own default view isn't written. @param {any} r @param {URLSearchParams} q */
export function setLiveParams(r, q) { if (r?.live === true) q.set("live", "1"); if (VIEWS.includes(r?.as) && r.as !== defaultView(r)) q.set("as", r.as); return q; }

// ---- the line above the title, and the switches
/**
 * The level line: Workspace › Project › Mission › Slice › Request, the current one marked, the levels above it links, the ones below named
 * so the hierarchy reads as you move. at: 0 workspace, 1 project, 2 mission. @param {{ at: number, project?: string, projectTitle?: string,
 * mission?: string, missionTitle?: string, r: any, ctx: any }} p
 */
export function levelLine({ at, project = "", projectTitle = "", mission = "", missionTitle = "", r, ctx }) {
  const keep = isLive(r) ? { live: true } : {};
  const L = [[LW_WORDS.levels[0], (typeof ctx.workspace === "string" && ctx.workspace.trim()) || LW_WORDS.all, ctx.href({ work: { workspace: "all", ...keep } })],
    [LW_WORDS.levels[1], projectTitle || project, project ? ctx.href({ work: { project, ...keep } }) : ""],
    [LW_WORDS.levels[2], plainTitle(missionTitle) || mission, mission ? ctx.href({ work: { mission, ...(project ? { project } : {}), ...keep } }) : ""],
    [LW_WORDS.levels[3], "", ""], [LW_WORDS.levels[4], "", ""]];
  return html`<ol class="lw-lad" aria-label=${LW_WORDS.where}>${L.map(([k, name, href], i) => (name && i <= at
    ? html`<li>${i === at ? html`<span aria-current="page"><span class="lab">${k}</span><b>${name}</b></span>` : html`<a href=${href}><span class="lab">${k}</span><b>${name}</b></a>`}</li>`
    : i > at ? html`<li class=${`un${i === at + 1 ? " nx" : ""}`}><span class="lab">${k}</span></li>` : nothing))}</ol>`;
}
/** The level's views (Work | Agents, or Rows | Board | Diagram | Agents) and the Calm / Live switch: links that keep the level.
 *  @param {any} r @param {any} ctx @param {string[]} [offered] */
export function switchesTpl(r, ctx, offered = viewsOf(r)) {
  const to = (/** @type {any} */ o) => ctx.href({ work: { ...r, live: undefined, as: undefined, opening: undefined, ...o } });
  const keepAs = r?.as ? { as: r.as } : {}, keepLive = isLive(r) ? { live: true } : {}, cur = shownView(r, offered);
  return html`<div class="lw-sw">${offered.length > 1 ? html`<div class="or-tabs segmented" role="group" aria-label=${LW_WORDS.view}>${LW_WORDS.views.filter(([k]) => offered.includes(k)).map(([k, w]) =>
      html`<a href=${to({ ...keepLive, as: k })} aria-pressed=${cur === k ? "true" : "false"} data-lw-as=${k}>${w}</a>`)}</div>` : nothing}
    <div class="or-tabs segmented" role="group" aria-label=${LW_WORDS.how}>
      <a href=${to({ ...keepAs })} aria-pressed=${isLive(r) ? "false" : "true"} data-lw-mode="calm">${LW_WORDS.calm}</a>
      <a href=${to({ ...keepAs, live: true })} aria-pressed=${isLive(r) ? "true" : "false"} data-lw-mode="live"><span class="lw-on"><i></i>${LW_WORDS.live}</span></a></div></div>`;
}
/**
 * The sentence under a level's title, Calm and Live alike: how many requests are being worked on and how many wait, what's stuck and for how
 * long (the two longest, with whom), and how many are on hold. Stuck is Core's judgement (stuck: readStuck's map), said only when it's
 * known and the page shows the present; otherwise the sentence says nothing about stuck. Calm adds the link that opens Live here.
 * @param {{ requests: Map<string, any>, now: number, scope?: Set<string> | null, live: boolean, r: any, ctx: any, stuck?: Map<string, any> | null }} p
 */
export function sayTpl({ requests, now, scope = null, live, r, ctx, stuck: judged = null }) {
  const mine = [...requests.values()].filter((q) => q.st !== "done" && inProject(q, r?.project) && (!scope || inMissions(q, scope)));
  const hold = mine.filter((q) => onHold(q, now)), open = mine.filter((q) => !onHold(q, now));
  const on = open.filter((q) => q.st === "claim").length, wait = open.filter((q) => q.st !== "claim");
  const stuck = judged ? mine.filter((q) => stuckNowOf(judged, q)).sort((a, b) => stuckSince(a, judged.get(a.id)) - stuckSince(b, judged.get(b.id))) : [];
  const be = (/** @type {number} */ n) => (n === 1 ? "is" : "are"), reqs = (/** @type {number} */ n) => `${n} request${n === 1 ? "" : "s"}`;
  const first = on ? `${reqs(on)} ${be(on)} being worked on${wait.length ? ` and ${wait.length} ${be(wait.length)} waiting` : ""}.`
    : wait.length ? `Nothing is being worked on right now; ${reqs(wait.length)} ${be(wait.length)} waiting.` : "Nothing is being worked on right now.";
  const ago = (/** @type {number} */ ms) => { const m = Math.round(ms / 60_000); return m < 60 ? `${m} min` : m < 1440 ? `${Math.floor(m / 60)} h` : `${Math.floor(m / 1440)} d`; };
  const named = namesOf(stuck.slice(0, 2).map((q) => q.to));
  const who = (/** @type {any} */ q) => html`<a class="lnk" href=${ctx.href({ work: { ...r }, peek: { kind: AGENT_PEEK, ref: q.to } })} title=${q.to}>${named(q.to)}</a>`;
  const said = (/** @type {any} */ q) => String(q.title ?? "").trim() ? `“${String(q.title).trim()}”` : LW_WORDS.untitled;
  const line = (/** @type {any} */ q) => { const st = judged?.get(q.id), d = ago(now - stuckSince(q, st));
    return st?.kind === "stalled" ? html`${who(q)} has had ${said(q)} for ${d} with no sign of work.` : st?.kind === "unclaimed" ? html`${said(q)} has waited ${d} for ${who(q)}; nobody has picked it up.`
      : html`${said(q)} has been blocked for ${d}.`; };
  // A read that couldn't check the waiting requests (judged.partial) says so: what it found is stuck, more may be, and never "Nothing is stuck".
  const unchecked = "Studio couldn't check whether waiting requests are past their pickup deadline";
  const stuckWords = !judged ? "" : /** @type {any} */ (judged).partial ? (stuck.length ? `${stuck.length} ${be(stuck.length)} stuck, and more may be: ${unchecked}.` : `${unchecked}.`)
    : stuck.length ? `${stuck.length} ${be(stuck.length)} stuck.` : "Nothing is stuck.";
  return html`<div class="lw-now" data-lw-say><p>${first} ${stuckWords}${hold.length ? ` ${hold.length} more ${be(hold.length)} on hold.` : ""}${
    live ? nothing : html` <a href=${ctx.href({ work: { ...r, live: true, opening: undefined } })} data-lw-watch>${LW_WORDS.watch}</a>`}</p>${
    stuck.slice(0, 2).map((q) => html`<p class="lw-stk">${line(q)}</p>`)}${stuck.length > 2 ? html`<p class="sub">And ${stuck.length - 2} more.</p>` : nothing}</div>`;
}

// ---- request pieces: a slice's requests as small pieces (done, being worked on, waiting), from the log at a moment
/** A mission whose records couldn't be read (Work's read: { id, ok: false, why }) has no slices to place its requests in: its open
 *  requests, whichever slice they name, by its folder name and any recorded id Work could still read (recordedIds).
 *  @param {Map<string, any>} requests @param {any} m @param {string} [project] */
export function unreadPiecesOf(requests, m, project = "", readable = []) {
  const own = new Set(readable.map(String));   // a readable mission's own id is never an unread one's (it keeps its requests)
  const ms = new Set([m?.id, m?.recordedId, ...(Array.isArray(m?.recordedIds) ? m.recordedIds : [])].filter(Boolean).map(String).filter((x) => !own.has(x)));
  return [...requests.values()].filter((q) => q.st !== "done" && inProject(q, project) && inMissions(q, ms)).sort((a, b) => a.asked - b.asked);
}
/** The requests a project's views place: all but those whose every mission couldn't be read. Those are shown with their mission instead
 *  (unreadPiecesOf), so they never read as "Not in a mission or service". An id a readable mission has (readable: their id and recorded
 *  id) stays that mission's, even when an unreadable one records it too (a copied folder with an edited manifest id).
 *  @param {Map<string, any>} requests @param {any[]} unread @param {string[]} [readable] */
export function placedOf(requests, unread, readable = []) {
  if (!unread.length) return requests;
  const own = new Set(readable.map(String));
  const names = new Set(unread.flatMap((m) => [m.id, m.recordedId, ...(Array.isArray(m.recordedIds) ? m.recordedIds : [])].filter(Boolean).map(String)).filter((x) => !own.has(x)));
  return new Map([...requests].filter(([, q]) => { const ms = missionsOf(q); return !ms.length || ms.some((x) => !names.has(x)); }));
}
/** The requests on a slice (or a mission's, slice null: those in no slice), oldest first. @param {Map<string, any>} requests @param {{ mission: string[], slice?: string[] | null, project?: string }} at */
export function piecesOf(requests, { mission, slice = null, project = "" }) {
  const ms = new Set(mission.map(String)), ss = slice ? new Set(slice.map(String)) : null, out = [];
  for (const r of requests.values()) {
    if (!inProject(r, project) || !inMissions(r, ms)) continue;
    if (ss ? !(r.slice && ss.has(String(r.slice))) : !!r.slice) continue;
    out.push(r);
  }
  return out.sort((a, b) => a.asked - b.asked);
}
/** Pieces as squares, waiting ones that waited too long marked late. @param {any[]} rs @param {{ now?: number, lateMs?: number, max?: number }} o */
export function piecesTpl(rs, { now = Date.now(), lateMs = 2 * 3_600_000, max = 24 } = {}) {
  if (!rs.length) return nothing;
  const n = (/** @type {string} */ st) => rs.filter((r) => !onHold(r, now) && r.st === st).length, shown = rs.slice(-max);
  return html`<span class="lw-pcs" role="img" aria-label=${LW_WORDS.pieces(n("done"), n("claim"), n("wait"), rs.filter((r) => onHold(r, now)).length)}>${repeat(shown, (r) => r.id, (r) => html`<i class=${markOf(r, now, lateMs)} title=${String(r.title ?? "")}></i>`)}${rs.length > max ? html`<em>+${rs.length - max}</em>` : nothing}</span>`;
}
/** The pieces' legend, once per page. */
export const legendTpl = () => html`<p class="lw-leg">${LW_WORDS.legend.map(([k, w]) => html`<span><i class=${k}></i>${w}</span>`)}</p>`;

// ---- the slices a level shows, with their step and who has them (one model for Rows and the Diagram)
/** Who has a slice now: its run's owner (an agent's name), else null. @param {any} sl */
export const holderOf = (sl, named = null) => { const o = ownerOf(sl); if (o?.kind === "you") return null;
  const short = String(o?.name ?? o?.address ?? "").split("@")[0] || null, a = ownerAddress(o), n = short && a && typeof named === "function" ? named(a) : "";
  return n.includes(" · ") ? n : short; };   // read apart from a namesake holding another slice on the page (named: levelNames), as Live names it
/** An owner's address, when it has one (a recorded agent's, or the in-progress request's agent). @param {any} o */
const ownerAddress = (o) => (typeof o?.address === "string" && o.address ? o.address : typeof o?.name === "string" && o.name.includes("@") ? o.name : "");
/** One level's names (Live's one rule) over every slice's holder, so two holders with one short name stand apart on Rows, the Diagram and
 *  the board instead of merging into one. @param {any[]} missions */
export const levelNames = (missions) => namesOf((missions ?? []).flatMap((m) => (m?.slices ?? []).map((/** @type {any} */ s) => ownerAddress(ownerOf(s)))).filter(Boolean));
/** Who has a slice: its recorded owner; else the agent working its in-progress request (an agent this computer doesn't know as a seat, such as
 *  a network or chat agent, records no owner, and a slice being worked never reads "No one"). @param {any} sl */
const ownerOf = (sl) => sl?.run?.owner ?? (sl?.run?.next?.state === "in-progress" && sl.run.next.who?.address ? sl.run.next.who : null);
/** The team of whoever has a slice (Core's reading of the address: its rig, with its location on another machine), else null. @param {any} sl */
export const teamOf = (sl) => { const o = ownerOf(sl); if (o?.kind === "you") return null; return addressParts(o?.address ?? o?.name).team || null; };
/**
 * Where a slice stood at a past moment, from its requests in the log at that moment (the daemon's dated events: asked, with the gates it was
 * asked with; claimed; rerouted; handed on; finished; opened again), never from today's records:
 *   open work: In QA when one is at a QA gate, In review when a review was asked for, else Building; its holder the agent the log shows on
 *   it (claimed first), or none when only today's rows say who (an opening snapshot);
 *   nothing open, some of it finished: In QA (finished, awaiting proof). Proven is never shown for the past: no record dates a proof;
 *   nothing open, all of it canceled: Planned; failed work had begun: Building;
 *   nothing in the log yet, gates the log doesn't record that could change the step, a request seen only in today's rows (its filing
 *   then isn't known) or a close the log missed: "unknown" (said under the page, not placed).
 * @param {any[]} rs the slice's requests at that moment (applyLog's) @returns {[string, string | null]}
 */
export function stoodBy(rs) {
  if (!rs.length) return ["unknown", null];
  // A request's gates are the list it was asked with, or null when the log doesn't record them (an older daemon's event, or today's
  // snapshot). Null is unknown, never "no gates": it can't rule a step out.
  const gated = (/** @type {any} */ q, /** @type {string[]} */ gs) => (q.gates ?? []).some((/** @type {string} */ g) => gs.includes(g));
  const unrecorded = (/** @type {any} */ q) => q.gates == null;
  // A request seen only in today's rows (the opening snapshot) carries today's filing, not where it was then: it may not have been here.
  // So does one whose close the log never read: it may have closed before this moment.
  const unplaced = rs.some((q) => q.placed === false || q.closedUnseen);
  const open = rs.filter((q) => q.st !== "done");
  if (open.length) {
    const lead = open.find((q) => q.st === "claim" && q.known) ?? open.find((q) => q.known), who = lead && !lead.need ? String(lead.to ?? "") || null : null;
    // Only a request whose place here is established at this moment can put the slice at QA (not one seen only in today's rows, or closed
    // out of sight); such a request can still decide it when others are unknown.
    if (open.some((q) => q.placed !== false && !q.closedUnseen && gated(q, ["qa"]))) return ["qa", who];
    // An open request with unrecorded gates could be at QA; any request with unrecorded gates could have asked for a review.
    if (open.some(unrecorded) || unplaced) return ["unknown", who];
    if (rs.some((q) => gated(q, ["qa", "review", "spec-review"]))) return ["review", who];
    return [rs.some(unrecorded) ? "unknown" : "building", who];
  }
  if (unplaced) return ["unknown", null];
  if (rs.some((q) => q.how === "done" || q.how === "handed_off" || q.how === "answered")) return ["qa", null];
  // Closed out of sight (the log missed how): finished or canceled isn't known.
  if (rs.some((q) => q.how === "unseen")) return ["unknown", null];
  return [rs.every((q) => q.how === "canceled" || q.how === "cancelled" || q.how === "expired") ? "planned" : "building", null];
}
/** The log's requests by place (project/mission/slice), for the slices' lookups. @param {Map<string, any>} requests */
const byPlace = (requests) => { const m = new Map(); for (const q of requests.values()) if (q.slice) for (const ms of missionsOf(q)) { const k = placeKey({ ...q, mission: ms }); m.set(k, [...(m.get(k) ?? []), q]); } return m; };
/**
 * A mission as it stood at a past moment (Live's replay): each slice placed by stoodBy from the log at that moment, with who the log shows on
 * it. Today's facts never stand in for the past: no owner, counts, proof or closure from today's records (a slice closed today that was open
 * then is shown; one with nothing in the log yet is "unknown"). The present is today's records, not this.
 * @param {any} m a mission (id, recordedId, project, slices) @param {Map<string, any>} requests applyLog's requests at the moment
 * @param {Map<string, any[]>} [index] byPlace(requests), when the caller places many missions
 */
export function missionAt(m, requests, index = byPlace(requests)) {
  const names = [...new Set([m?.id, m?.recordedId, m?.key].filter(Boolean).map(String))], project = String(m?.project ?? "");
  const slices = (m?.slices ?? []).map((/** @type {any} */ sl) => {
    const keys = new Set(names.flatMap((n) => [sl.key, sl.id, ...(sl.aliases ?? [])].filter(Boolean).flatMap((k) => placeKeys({ project, mission: n, slice: String(k) }))));
    const rs = [...new Set([...keys].flatMap((k) => index.get(k) ?? []))];
    const [step, who] = stoodBy(rs);
    return { ...sl, past: step, ...(sl.scope ? { scope: { ...sl.scope, status: null } } : {}), reviewLinked: false, qaLinked: false, runUnknown: false, stage: null,
      run: { ...(sl.run ?? {}), owner: who ? { kind: "agent", name: who, address: who } : null, next: null, open: rs.filter((q) => q.st !== "done").length, needsYou: 0, stuck: 0, noOne: false, awaitingProof: false, last: null, since: null } };
  });
  return { ...m, slices };
}
/**
 * A mission's row in All work's Missions table at a past moment: its slices where the log puts them (missionAt), no stuck or needs-you (no
 * record says what Core judged then, as on the board), and lastAt, the time of its last move in the log up to that moment (null: none yet).
 * @param {any} m a mission (id, recordedId, project, slices, health) @param {Map<string, any>} requests applyLog's requests at the moment
 */
export function missionRowAt(m, requests) {
  const names = new Set([m?.id, m?.recordedId].filter(Boolean).map(String)), project = String(m?.project ?? "");
  let lastAt = /** @type {number | null} */ (null);
  for (const q of requests.values()) if (inProject(q, project) && inMissions(q, names)) { const t = Math.max(Number(q.since) || 0, Number(q.movedAt) || 0); if (t && (lastAt === null || t > lastAt)) lastAt = t; }
  return { ...missionAt(m, requests), health: null, lastAt };
}
/** Each slice's step at a past moment ("mission/slice" -> step), so the page knows which moved and glides only those.
 *  @param {any[]} missions @param {Map<string, any>} requests */
const stoodAt = (missions, requests) => { const index = byPlace(requests);
  return new Map(missions.flatMap((m) => missionAt(m, requests, index).slices.map((/** @type {any} */ s) => [`${m.id}/${s.key}`, s.past]))); };
/**
 * A mission's slices for Rows and the Diagram: closed, paused and unread ones folded away (said, not drawn), each with its step and holder.
 * @param {any} m a mission from Work's missions read (id, recordedId, title, workshape, slices) @returns {{ id: string, names: string[], title: string, project: string, slices: any[], folded: number, unknown: number }}
 */
export function missionModel(m, named = null) {
  const all = (m?.slices ?? []).filter((/** @type {any} */ s) => !s.proposed);
  // A past moment's slices (missionAt) are placed by the log alone: shown unless the log has nothing for them yet (said, not drawn).
  const shown = all.filter((/** @type {any} */ s) => (s.past ? s.past !== "unknown" : !sliceClosed(s) && !slicePaused(s) && !sliceUnread(s)));
  return { id: String(m.id), project: String(m.project ?? ""), names: [...new Set([m.id, m.recordedId, m.key].filter(Boolean).map(String))], title: String(m.title ?? m.id),
    slices: shown.map((/** @type {any} */ s) => ({ key: String(s.key), names: [...new Set([s.key, s.id, ...(s.aliases ?? [])].filter(Boolean).map(String))], title: String(s.title ?? s.key), step: sliceStep(s), holder: holderOf(s, named), team: teamOf(s),
      past: !!s.past, stepped: sliceStep(s) !== "planned" })),
    folded: all.length - shown.length, unknown: all.filter((/** @type {any} */ s) => s.past === "unknown").length };
}
/** Under a past moment's work: how many slices the log has nothing for yet (missionAt's "unknown"), or nothing. @param {any[]} missions */
export const notYetTpl = (missions) => { const n = missions.reduce((a, m) => a + (m?.slices ?? []).filter((/** @type {any} */ s) => s.past === "unknown").length, 0);
  return n ? html`<p class="sub" data-lw-unknown>${LW_WORDS.notYet(n)}</p>` : nothing; };
/** The column a step stands in (0..4). @param {string} step */
export const stepIndex = (step) => Math.max(0, STEP_KEYS.indexOf(step));

/**
 * Rows (a project's main view): one line for each slice, across the five steps, under its mission; its requests as pieces at its step.
 * Services follow as standing lines, then "Not in a mission or service". @param {{ missions: any[], services: any[], requests: Map<string, any>,
 * project: string, r: any, ctx: any, now?: number }} p
 */
export function rowsTpl({ missions, services, requests, project, r, ctx, now = Date.now() }) {
  const keep = isLive(r) ? { live: true } : {};
  const named = levelNames(missions), ms = missions.map((m) => missionModel(m, named)), known = new Set([...ms.flatMap((m) => m.names), ...services.flatMap((s) => [s.id, s.recordedId].filter(Boolean).map(String))]);
  // A project with more than four missions folds each one's proven and not-started slices into one line, so what's moving reads first.
  const big = ms.length > FOLD_MISSIONS, moving = (/** @type {any} */ s) => s.step !== "proven" && s.step !== "planned";
  const loose = [...requests.values()].filter((q) => inProject(q, project)).filter((q) => !inMissions(q, known)).filter((q) => q.st !== "done");
  const row = (/** @type {any} */ m, /** @type {any} */ s) => html`<div class="lw-row" data-lw-slice=${`${m.id}/${s.key}`} style=${`--c:${stepIndex(s.step)}`}>
    <a class="lw-n lnk" href=${ctx.href({ work: { ...r }, peek: { kind: SLICE_PEEK, ref: sliceRef(m.id, s.key, project) } })}>${s.title}</a>
    <span class="lw-tr"><span class="lw-trail"></span><span class="lw-mk">${piecesTpl(piecesOf(requests, { mission: m.names, slice: s.names, project }), { now })}</span>${
      // Who has it rides beside its marker, so the name moves with the slice (no column of its own beside a narrow feed).
      ((w) => (w ? html`<span class="lw-who sub" title=${w === LW_WORDS.nobody ? LW_WORDS.noOne : w}>${w}</span>` : nothing))(s.step === "proven" ? "" : s.holder ?? (s.step === "planned" || s.past ? "" : LW_WORDS.nobody))}</span></div>`;
  const head = html`<div class="lw-cols" aria-hidden="true"><span></span><span class="lw-five">${headsTpl()}</span></div>`;
  return html`<section class="lw-rows">${legendTpl()}${head}${repeat(ms, (m) => m.id, (m) => html`<section class="lw-mi" data-lw-mission=${m.id}>
      <h3 class="h3s"><a class="lnk" href=${ctx.href({ work: { mission: m.id, ...(project ? { project } : {}), ...keep } })}>${m.title}</a></h3>
      ${m.slices.length ? repeat(big ? m.slices.filter(moving) : m.slices, (s) => s.key, (s) => row(m, s)) : html`<p class="sub">No slices in motion.</p>`}
      ${big ? ((rest) => (rest.length ? html`<details class="lw-fold"><summary class="sub">${foldWords(rest)}</summary>${repeat(rest, (s) => s.key, (s) => row(m, s))}</details>` : nothing))(m.slices.filter((s) => !moving(s))) : nothing}
      ${((xs) => (xs.length ? html`<div class="lw-row lw-loose"><span class="lw-n sub">${LW_WORDS.notInSlice}</span><span class="lw-tr"><span class="lw-mk">${piecesTpl(xs, { now })}</span></span></div>` : nothing))(piecesOf(requests, { mission: m.names, project }).filter((q) => q.st !== "done"))}
    </section>`)}
    ${services.length ? html`<h3 class="lab lw-svh">${LW_WORDS.services}</h3>${repeat(services, (v) => v.id, (v) => html`<div class="lw-row lw-svc" data-lw-svc=${v.id}>
      <a class="lw-n lnk" href=${ctx.href({ work: { mission: v.id, ...(project ? { project } : {}) } })}>${v.title ?? v.id}</a>
      <span class="lw-tr lw-full"><span class="lw-mk">${piecesTpl([...requests.values()].filter((q) => inProject(q, project)).filter((q) => inMissions(q, new Set([v.id, v.recordedId].filter(Boolean).map(String))) && q.st !== "done"), { now })}</span></span></div>`)}` : nothing}
    ${loose.length ? html`<div class="lw-row lw-unf"><a class="lw-n lnk" href=${ctx.href({ work: { view: "not-in-a-slice" } })}>${LW_WORDS.unfiled}</a><span class="lw-tr lw-full"><span class="lw-mk">${piecesTpl(loose, { now })}</span></span></div>` : nothing}${notYetTpl(missions)}</section>`;
}

/**
 * The Diagram: each slice under the agent who has it. With recorded steps, each agent stands under the step most of its slices are at, so
 * work moves right as it gets done and left when it's sent back; slices nobody has stand under Planned ("Not started"), proven ones under
 * Done. Where most slices have no recorded step (an agent doing several steps, or a team that doesn't record them), agents stand by team
 * instead, never under a step that was guessed. An agent holding many slices shows two and how many more.
 * @param {{ missions: any[], requests: Map<string, any>, project?: string, ctx: any, now?: number, r?: any }} p
 */
export function diagramTpl({ missions, requests, project = "", ctx, now = Date.now(), r = null }) {
  const named = levelNames(missions), ms = missions.map((m) => missionModel(m, named)), cards = ms.flatMap((m) => m.slices.map((s) => ({ m, s })));
  const held = cards.filter((c) => c.s.holder && c.s.step !== "proven"), byTeam = held.length > 0 && held.filter((c) => c.s.stepped).length * 2 < held.length;
  /** @type {Map<string, { name: string, items: any[], col: string }>} */ const agents = new Map();
  const put = (/** @type {string} */ k, /** @type {string} */ name, /** @type {any} */ c) => { const a = agents.get(k) ?? { name, items: [], col: "" }; a.items.push(c); agents.set(k, a); };
  for (const c of cards) {
    if (c.s.step === "proven") put("~done", LW_WORDS.done, c);
    else if (!c.s.holder) put("~none", c.s.step === "planned" ? LW_WORDS.notStarted : LW_WORDS.noOne, c);
    else put(c.s.holder, c.s.holder, c);
  }
  for (const [k, a] of agents) {
    if (k === "~done") { a.col = byTeam ? "~done" : "proven"; continue; }
    if (k === "~none") { a.col = byTeam ? "~none" : "planned"; continue; }
    if (byTeam) { a.col = a.items.find((c) => c.s.team)?.s.team ?? "~none"; continue; }
    const n = [0, 0, 0, 0, 0]; for (const c of a.items) n[stepIndex(c.s.step)]++;
    a.col = STEP_KEYS[n.indexOf(Math.max(...n))];
  }
  const colKeys = byTeam ? ["~none", ...[...new Set([...agents.values()].map((a) => a.col).filter((c) => !c.startsWith("~")))].sort(), "~done"].filter((k) => [...agents.values()].some((a) => a.col === k)) : STEP_KEYS;
  const colName = (/** @type {string} */ k) => (byTeam ? (k === "~none" ? LW_WORDS.noOne : k === "~done" ? LW_WORDS.done : k) : LW_WORDS.steps[stepIndex(k)][1]);
  const card = (/** @type {any} */ c) => html`<a class="lw-cp" data-lw-slice=${`${c.m.id}/${c.s.key}`} href=${ctx.href({ work: { ...(r ?? {}) }, peek: { kind: SLICE_PEEK, ref: sliceRef(c.m.id, c.s.key, project) } })}
      title=${`${c.s.title} · ${c.m.title}`}><span class="t">${c.s.title}</span>${piecesTpl(piecesOf(requests, { mission: c.m.names, slice: c.s.names, project }), { now, max: 8 })}</a>`;
  const box = (/** @type {string} */ k, /** @type {any} */ a) => html`<div class=${`lw-ab${k.startsWith("~") ? " quiet" : ""}`} data-lw-agent=${k}>
    <h4>${k.startsWith("~") ? nothing : html`<i></i>`}<span class="lw-an">${a.name}</span><span class="sub"> · ${a.items.length}</span></h4>${repeat(a.items.slice(0, 2), (c) => `${c.m.id}/${c.s.key}`, card)}${
    a.items.length > 2 ? html`<details class="lw-more"><summary class="sub">${LW_WORDS.more(a.items.length - 2)}</summary>${repeat(a.items.slice(2), (c) => `${c.m.id}/${c.s.key}`, card)}</details>` : nothing}</div>`;
  return html`<section class=${`lw-dg${byTeam ? " lw-byteam" : ""}`} style=${`--lw-dcols:${colKeys.length}`}>${legendTpl()}${byTeam ? html`<p class="sub lw-teamnote">These slices have no recorded steps, so agents are shown by team.</p>` : nothing}
    <div class="lw-cols" aria-hidden="true"><span class="lw-dgrid">${colKeys.map((k) => html`<span class="lab">${colName(k)}</span>`)}</span></div>
    <div class="lw-dgrid lw-dgc">${colKeys.map((k) => html`<div class="lw-dcol" data-step=${k}>${repeat([...agents.entries()].filter(([, a]) => a.col === k).sort(([x], [y]) => x.localeCompare(y)), ([x]) => x, ([x, a]) => box(x, a))}</div>`)}</div></section>`;
}

/**
 * Board (a project's): each mission a row of five step columns, its slices as small cards carrying their requests as pieces. A mission's own
 * page has today's step board (plan.mjs executionHtml) instead. @param {{ missions: any[], requests: Map<string, any>, project?: string, r: any, ctx: any, now?: number, all?: Map<string, any>, end?: number }} p
 */
export function boardTpl({ missions, requests, project = "", r, ctx, now = Date.now(), all = requests, end = now }) {
  // More than four missions: the workspace's compact lines (a block per slice on the five steps), not a card per slice.
  if (missions.length > FOLD_MISSIONS) return workspaceTpl({ groups: [{ project, title: "", missions, services: [] }], requests, r, ctx, now, all, end });
  const keep = isLive(r) ? { live: true } : {};
  const named = levelNames(missions), ms = missions.map((m) => missionModel(m, named));
  return html`<section class="lw-bd">${legendTpl()}<div class="lw-cols" aria-hidden="true"><span></span><span class="lw-five">${headsTpl()}</span><span></span></div>
    ${repeat(ms, (m) => m.id, (m) => html`<section class="lw-mi" data-lw-mission=${m.id}><h3 class="h3s"><a class="lnk" href=${ctx.href({ work: { mission: m.id, ...(project ? { project } : {}), ...keep } })}>${m.title}</a></h3>
      <div class="lw-five lw-bgrid">${STEP_KEYS.map((k) => html`<div class="lw-bc" data-step=${k}>${repeat(m.slices.filter((x) => x.step === k), (x) => x.key, (x) => html`<a class="lw-cp" data-lw-slice=${`${m.id}/${x.key}`}
          href=${ctx.href({ work: { ...r }, peek: { kind: SLICE_PEEK, ref: sliceRef(m.id, x.key, project) } })} title=${x.title}><span class="t">${x.title}</span>${piecesTpl(piecesOf(requests, { mission: m.names, slice: x.names, project }), { now, max: 10 })}</a>`)}</div>`)}</div></section>`)}${notYetTpl(missions)}</section>`;
}

/**
 * The workspace (the sidebar's top row): everything at once. Each project a tile; each mission a line; each slice a block standing in its step;
 * the dots inside a block are its open requests (being worked on, waiting; a long wait warns). Services are lines of dots, work in no mission
 * or service one line. Built to stay smooth at a few hundred slices: one block per slice, a dot per open request, no per-request layout.
 * @param {{ groups: { project: string, title: string, missions: any[], services: any[] }[], requests: Map<string, any>, r: any, ctx: any, now?: number, all?: Map<string, any>, end?: number }} p
 */
export function workspaceTpl({ groups, requests, r, ctx, now = Date.now(), all = requests, end = now }) {
  const keep = isLive(r) ? { live: true } : {}, lateMs = 2 * 3_600_000;
  // A block's dots as one string: the same string is no change to draw, so a moment where nothing moved there costs nothing.
  const dots = (/** @type {any[]} */ rs) => trusted(rs.filter((q) => q.st !== "done").map((q) => `<i class="${markOf(q, now, lateMs)}"></i>`).join(""));
  /** @type {Map<string, any[]>} */ const bySlice = new Map(), byMission = new Map();
  for (const q of requests.values()) { if (q.st === "done") continue;
    for (const ms of missionsOf(q)) { const k = placeKey({ ...q, mission: ms }); (q.slice ? bySlice : byMission).set(k, [...((q.slice ? bySlice : byMission).get(k) ?? []), q]); } }
  const of = (/** @type {Map<string, any[]>} */ m, /** @type {string[]} */ ms, /** @type {string[] | null} */ ss, /** @type {string} */ project) =>
    (ss ? ms.flatMap((a) => ss.flatMap((b) => placeKeys({ project, mission: a, slice: b }))) : ms.flatMap((a) => placeKeys({ project, mission: a }))).flatMap((k) => m.get(k) ?? []);
  const known = new Set(groups.flatMap((g) => [...g.missions, ...g.services].flatMap((m) => [m.id, m.recordedId].filter(Boolean).flatMap((n) => placeKeys({ project: g.project, mission: n })))));
  const loose = [...requests.values()].filter((q) => q.st !== "done" && !missionsOf(q).some((ms) => known.has(placeKey({ ...q, mission: ms, slice: null }))));
  // Whether any mission here has work in no slice: then every line keeps a column for it, or the steps wouldn't line up with their headings.
  // In the replay (all: the whole log) the column is there from the start if the night had any such work, so nothing shifts when it comes up.
  const looseAt = all === requests ? byMission : new Map([...all.values()].filter((q) => !q.slice).flatMap((q) => missionsOf(q).map((ms) => [placeKey({ ...q, mission: ms }), [q]])));
  const hasLoose = groups.some((g) => g.missions.some((m) => of(looseAt, missionModel(m).names, null, g.project).length));
  const heads = html`<div class="lw-wl lw-wh" aria-hidden="true"><span></span>${hasLoose ? html`<span class="lab lw-nos">${LW_WORDS.noSlice}</span>` : nothing}<span class="lw-five">${headsTpl()}</span></div>`;
  const named = levelNames(groups.flatMap((g) => g.missions));
  const line = (/** @type {any} */ g, /** @type {any} */ m) => { const mm = missionModel(m, named);
    return html`<div class="lw-wl" data-lw-mission=${mm.id}><a class="lw-n lnk" href=${ctx.href({ work: { mission: mm.id, project: g.project, ...keep } })} title=${mm.title}>${mm.title}</a>
      ${hasLoose ? ((xs) => html`<span class="lw-nos">${xs.length ? html`<span class="lab">${LW_WORDS.noSlice}</span><span class="lw-ds">${dots(xs)}</span>` : nothing}</span>`)(of(byMission, mm.names, null, g.project)) : nothing}
      <span class="lw-five">${STEP_KEYS.map((k) => html`<span class="lw-wc" data-step=${k}>${repeat(mm.slices.filter((x) => x.step === k), (x) => x.key, (x) => html`<a class=${`lw-hb s${stepIndex(x.step)}`} data-lw-slice=${`${mm.id}/${x.key}`}
        href=${ctx.href({ work: { ...r }, peek: { kind: SLICE_PEEK, ref: sliceRef(mm.id, x.key, g.project) } })} title=${x.holder ? `${x.title} · ${x.holder}` : x.title}><span class="vh">${x.title}</span><span class="lw-ds">${dots(of(bySlice, mm.names, x.names, g.project))}</span></a>`)}</span>`)}</span></div>`; };
  // A mission or service with nothing in the last day folds into a count, and comes back when something happens there.
  // Judged at the log's end, not at the moment shown: in the replay every line keeps its place, and only the slices move.
  const recent = new Set(); for (const q of all.values()) if (end - q.since <= DAY) for (const ms of missionsOf(q)) recent.add(placeKey({ ...q, mission: ms, slice: null }));
  const lively = (/** @type {any} */ m) => [m.id, m.recordedId].filter(Boolean).some((mission) => placeKeys({ project: m.project, mission }).some((k) => recent.has(k)));
  return html`<section class=${`lw-wsv${hasLoose ? " nos" : ""}`}><p class="lw-leg"><span><i class="lw-hbk"></i>A slice</span><span><i class="claim"></i>A request being worked on</span><span><i class="wait"></i>Waiting</span></p>
    ${repeat(groups.filter((g) => g.missions.some((m) => m.ok !== false && !m.ended) || g.services.some((v) => lively({ ...v, project: g.project }))), (g) => g.project, (g) => html`<section class="lw-tile" data-lw-project=${g.project}>${g.title ? html`<h3 class="h3s"><a class="lnk" href=${ctx.href({ work: { project: g.project, ...keep } })}>${g.title}</a></h3>` : nothing}
      ${((ms) => html`${ms.some(lively) ? heads : nothing}${repeat(ms.filter(lively), (m) => m.id, (m) => line(g, m))}${((q) => (q.length ? html`<details class="lw-quiet"><summary class="sub">${LW_WORDS.quiet(q.length)}</summary>${repeat(q, (m) => m.id, (m) => line(g, m))}</details>` : nothing))(ms.filter((m) => !lively(m)))}`)(g.missions.filter((m) => m.ok !== false && !m.ended).map((m) => ({ ...m, project: g.project })))}
      ${g.services.filter((m) => lively({ ...m, project: g.project })).length ? repeat(g.services.filter((m) => lively({ ...m, project: g.project })), (v) => v.id, (v) => html`<div class="lw-wl lw-svl" data-lw-svc=${v.id}><a class="lw-n lnk" href=${ctx.href({ work: { mission: v.id, project: g.project } })}>${v.title ?? v.id}</a>
        <span class="lw-ds">${dots([...requests.values()].filter((q) => inProject(q, g.project)).filter((q) => inMissions(q, new Set([v.id, v.recordedId].filter(Boolean).map(String)))))}</span></div>`) : nothing}</section>`)}
    ${loose.length ? html`<div class="lw-wl lw-svl lw-unf"><a class="lw-n lnk" href=${ctx.href({ work: { view: "not-in-a-slice" } })}>${LW_WORDS.unfiled}</a><span class="lw-ds">${dots(loose)}</span></div>` : nothing}${notYetTpl(groups.flatMap((g) => g.missions))}</section>`;
}
/** The workspace page: the work, and the feed beside it on a wide window (below it on a narrow one). @param {any} work @param {any} feed */
export const besideTpl = (work, feed) => html`<div class="lw-split"><div class="lw-work">${work}</div><aside class="lw-side" aria-label="What's happening">${feed}</aside></div>`;
/** The same split as two kept elements, for a page that draws itself into an element (a mission's page). -> { work, side } @param {HTMLElement} el */
export function splitOf(el) {
  const had = /** @type {any} */ (el).__lws, doc = el.ownerDocument;
  if (had && had.root.parentNode === el) return had;
  if (typeof doc?.createElement !== "function") return { work: el, side: null, root: null };
  const root = doc.createElement("div"), work = doc.createElement("div"), side = doc.createElement("aside");
  root.className = "lw-split"; work.className = "lw-work"; side.className = "lw-side"; side.setAttribute("aria-label", "What's happening");
  root.append(work, side); el.replaceChildren(root);
  return (/** @type {any} */ (el).__lws = { root, work, side });
}

// ---- the slices table is the live feed: Calm, each slice's description; Live, the latest thing that happened there, that slice rising to
// the top (stuck ones pinned above), the order held while someone points at it
/** The latest step on each slice up to `t`, keyed "<project>/<mission>/<slice>" (project omitted when unknown) by its place then, and on each request in no slice, keyed
 *  "req:<id>": { t, s, r }. @param {any[]} steps @param {number} t */
export function latestOf(steps, t = Infinity) {
  const at = new Map(), out = new Map();
  for (const s of steps) {
    if (!(s.t <= t)) break;
    if (!s.id) continue;
    let r = at.get(s.id);
    if (s.k === "ask" || s.k === "need") { r = { id: s.id, title: s.title, to: s.to, mission: s.mission, missions: missionsOf(s), slice: s.slice, project: s.project }; at.set(s.id, r); }
    if (!r) continue;
    if (s.k !== "ask" && s.k !== "need" && typeof s.title === "string") r.title = s.title;
    // Renamed: the rows that already name it say the new title, and a rename isn't what happened last on its slice.
    if (s.k === "title") { for (const v of out.values()) if (v.r.id === s.id) v.r.title = s.title; continue; }
    if (s.k === "file") { if (s.project !== undefined) r.project = s.project; if (s.mission !== undefined) r.mission = s.mission; if (s.slice !== undefined) r.slice = s.slice;
      if (s.missions) r.missions = s.missions; else if (s.mission !== undefined) r.missions = s.mission ? [s.mission] : []; }
    if (s.k === "claim" && s.to) r.to = s.to;
    if (r.slice && missionsOf(r).length) { for (const ms of missionsOf(r)) out.set(placeKey({ ...r, mission: ms }), { t: s.t, s, r: { ...r } }); out.delete(`req:${r.id}`); }
    else out.set(`req:${r.id}`, { t: s.t, s, r: { ...r } });   // a request in no slice: a feed row of its own
  }
  return out;
}
const held = new WeakMap();
/**
 * The slices table under a project's or a mission's view. rows: [{ m: missionModel, s: its slice, rec: the slice's record (intent, run) }].
 * Live: what last happened there, newest first, stuck ones pinned on top; the order holds while the pointer is over the table. cap: rows shown
 * before "Show all". @param {{ rows: any[], latest: Map<string, any>, live: boolean, ctx: any, project?: string, cap?: number, key: object, now?: number, more?: boolean, onMore?: () => void, many?: boolean, compact?: boolean, r?: any,
 *   within?: any[] | null, everywhere?: boolean }} p within: this level's missions, for its requests in no slice; everywhere: the workspace's, missionless ones too
 */
export function feedTpl({ rows, latest, live, ctx, project = "", cap = Infinity, key, now = Date.now(), more = false, onMore = () => {}, many = false, compact = false, r = null, within = null, everywhere = false }) {
  const lastOf = (/** @type {any} */ x) => {
    if (x.one) return x.l;
    /** @type {any} */ let newest = null;
    for (const n of x.m.names) for (const k of x.s.names) for (const key of placeKeys({ project: x.m.project || project, mission: n, slice: k })) {
      const l = latest.get(key);
      if (l && (!newest || l.t > newest.t || (l.t === newest.t && (l.s?.seq ?? 0) > (newest.s?.seq ?? 0)))) newest = l;
    }
    return newest;
  };
  const stuck = (/** @type {any} */ x) => !!x.rec?.run?.stuck;
  const h = held.get(key) ?? { hover: false, order: /** @type {string[]} */ ([]) };
  held.set(key, h);
  const id = (/** @type {any} */ x) => (x.one ? `req:${x.l.r.id}` : sliceRef(x.m.id, x.s.key, x.m.project || project));
  // Most requests are in no slice: each is a row of its own, under its mission (or "Not in a mission"), once something has happened to it.
  // within: this level's missions (the workspace: everywhere, missionless ones included).
  const mt = new Map([...(within ?? []).flatMap((/** @type {any} */ m) => [m.id, m.recordedId, m.key].filter(Boolean).map((n) => [String(n), String(m.title ?? m.id)])), ...rows.flatMap((x) => x.m.names.map((/** @type {string} */ n) => [n, x.m.title]))]);
  const ones = [...latest].filter(([k, l]) => k.startsWith("req:") && inProject(l.r, project) && (everywhere || missionsOf(l.r).some((ms) => mt.has(ms)))).map(([, l]) => ({ one: true, l }));
  // At most three stuck slices pinned on top; the rest by what last happened there. In Live, only what something happened to.
  const pinned = new Set(rows.filter(stuck).slice(0, 3).map(id));
  if (live) rows = [...rows.filter((x) => pinned.has(id(x)) || lastOf(x)), ...ones];
  let order = live ? [...rows].sort((a, b) => Number(pinned.has(id(b))) - Number(pinned.has(id(a))) || (lastOf(b)?.t ?? 0) - (lastOf(a)?.t ?? 0)) : rows;
  if (live && h.hover && h.order.length) { const pos = new Map(h.order.map((k, i) => [k, i])); order = [...rows].sort((a, b) => (pos.get(id(a)) ?? 1e9) - (pos.get(id(b)) ?? 1e9)); }
  h.order = order.map(id);
  const shown = more ? order : order.slice(0, cap);
  const where = (/** @type {any} */ x) => (x.l.r.mission ? mt.get(String(x.l.r.mission)) ?? String(x.l.r.mission) : LW_WORDS.notInMission);
  const go = (/** @type {any} */ x) => (x.one ? ctx.href({ work: { ...(r ?? {}) }, peek: { kind: AGENT_PEEK, ref: x.l.r.to } }) : ctx.href({ work: { ...(r ?? {}) }, peek: { kind: SLICE_PEEK, ref: sliceRef(x.m.id, x.s.key, x.m.project || project) } }));
  const name = (/** @type {any} */ x) => (x.one ? String(x.l.r.title ?? "").trim() || LW_WORDS.untitled : x.s.title);
  const stepOf = (/** @type {any} */ x) => (x.one ? (x.l.r.mission ? LW_WORDS.notInSlice : "") : LW_WORDS.steps[stepIndex(x.s.step)][1]);
  const nm = feedNames(shown.map((x) => (live || x.one ? lastOf(x) : null)).filter(Boolean).map((l) => [l.s, l.r]), lastWho);   // two agents with one short name read apart
  const what = (/** @type {any} */ x) => { const l = live || x.one ? lastOf(x) : null; const said = l ? sentence(l.s, l.r, !!x.one, nm) : null;
    return said ? html`<span class=${`lw-say ${said.cls}`}>${said.text}</span>` : !live && x.rec?.intent ? html`<span class="sub">${x.rec.intent}</span>` : nothing; };   // Live: a pinned stuck slice says only where it is and how long
  const ago = (/** @type {any} */ x) => { const l = lastOf(x), at = l?.t ?? Date.parse(x.rec?.run?.last?.at ?? ""); if (!Number.isFinite(at)) return html`<span class="muted">—</span>`;
    const m = Math.max(0, Math.round((now - at) / 60_000)); return m < 1 ? "just now" : m < 60 ? `${m} min` : m < 1440 ? `${Math.floor(m / 60)} h` : `${Math.floor(m / 1440)} d`; };
  const moreBtn = order.length > cap ? html`<p class="sub"><button class="or-link" type="button" @click=${onMore}>${more ? LW_WORDS.showLess : LW_WORDS.showAll(order.length)}</button></p>` : nothing;
  // Beside the work (the workspace on a wide window): a list, each slice's name, then where it is and when, then what happened.
  const none = live && !order.length ? html`<p class="sub">${LW_WORDS.quietSince}</p>` : nothing;
  if (compact) return html`<div class="lw-feed lw-feedl" @pointerenter=${() => { h.hover = true; }} @pointerleave=${() => { h.hover = false; }}>${none}<ol>${repeat(shown, id, (x) => html`<li data-lw-slice=${x.one ? nothing : id(x)} data-lw-req=${x.one ? x.l.r.id : nothing} class=${pinned.has(id(x)) ? "lw-stuck" : ""}>
      <a class="lnk" href=${go(x)}>${name(x)}</a>
      <span class="sub">${[x.one ? where(x) : many ? x.m.title : "", stepOf(x)].filter(Boolean).join(" · ")} · ${ago(x)}</span>${what(x)}</li>`)}</ol>${moreBtn}</div>`;
  return html`<div class="card tblw lw-feed" @pointerenter=${() => { h.hover = true; }} @pointerleave=${() => { h.hover = false; }}><table class="tbl"><thead><tr>${LW_WORDS.feedHead.map((w) => html`<th>${w}</th>`)}</tr></thead><tbody>${
    repeat(shown, id, (x) => html`<tr data-lw-slice=${x.one ? nothing : id(x)} data-lw-req=${x.one ? x.l.r.id : nothing} class=${pinned.has(id(x)) ? "lw-stuck" : ""}><td><a class="lnk" href=${go(x)}>${name(x)}</a>${
      x.one || many ? html`<span class="sub" style="display:block">${x.one ? where(x) : x.m.title}</span>` : nothing}</td><td>${stepOf(x)}</td><td>${what(x)}</td><td>${ago(x)}</td></tr>`)}</tbody></table>${none}${
    order.length > cap ? html`<p class="sub"><button class="or-link" type="button" @click=${onMore}>${more ? LW_WORDS.showLess : LW_WORDS.showAll(order.length)}</button></p>` : nothing}</div>`;
}
/** A level's slices as feed rows. @param {any[]} missions @param {string} [project] @returns {any[]} */
export const feedRows = (missions, project = "", named = levelNames(missions)) => missions.flatMap((m) => { const mm = missionModel({ ...m, project: m.project ?? project }, named), recs = new Map((m.slices ?? []).map((/** @type {any} */ s) => [String(s.key), s]));
  return mm.slices.map((s) => ({ m: mm, s, rec: recs.get(s.key) })); });

// ---- motion: whatever changed place glides there from where it was (and only that), unless the person asked for less motion
/** Where each keyed element is now (only: just these keys). @param {Element} root @param {string} attr @param {Set<string> | null} [only] */
export function snap(root, attr, only = null) {
  const out = new Map(); for (const e of root.querySelectorAll(`[${attr}]`)) if (!only || only.has(e.getAttribute(attr))) out.set(`${e.closest("[data-lw-project]")?.getAttribute("data-lw-project") ?? ""}:${e.getAttribute(attr)}`, e.getBoundingClientRect()); return out;
}
/** Glide each keyed element from where it was (snap) to where it is; a new one fades in; a moved one is marked hot. @param {Element} root
 *  @param {string} attr @param {Map<string, DOMRect>} was @param {{ win?: any, only?: Set<string> | null, fast?: boolean }} o fast: at replay
 *  speed, where a highlight as long as Live's would leave most slices glowing at once */
export function glide(root, attr, was, { win = globalThis, only = null, fast = false } = {}) {
  if (!was.size || win.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) return;
  for (const e of root.querySelectorAll(`[${attr}]`)) {
    if (only && !only.has(e.getAttribute(attr))) continue;
    const a = was.get(`${e.closest("[data-lw-project]")?.getAttribute("data-lw-project") ?? ""}:${e.getAttribute(attr)}`), b = e.getBoundingClientRect(), el = /** @type {HTMLElement} */ (e);
    if (!a) { el.animate?.([{ opacity: 0 }, { opacity: 1 }], 300); continue; }
    const dx = a.left - b.left, dy = a.top - b.top; if (Math.abs(dx) + Math.abs(dy) < 2) continue;
    el.animate?.([{ transform: `translate(${dx}px,${dy}px)`, zIndex: 6, position: "relative" }, { transform: "none", zIndex: 6, position: "relative" }], { duration: fast ? 650 : 1100, easing: "cubic-bezier(.35,.05,.15,1)" });
    el.classList.add("hot"); setTimeout(() => el.classList.remove("hot"), fast ? 750 : 2600);
  }
}

// ---- the log: the open requests, last night's events, then the host's one stream (the same reads as Live's Feed)
export const PAGE_LIMIT = 500, PAGES_MAX = 10;
const isPerson = (/** @type {unknown} */ a) => /^person:|@external$|^human@/i.test(String(a ?? ""));
/**
 * Follow the work's log for a Work page: reads once, then keeps up from the stream (or catches up by pages after a gap).
 * onSteps(steps, fresh): every change; fresh holds the new steps (empty on the first read). -> { steps(), status(), from }
 * @param {any} ctx @param {AbortSignal} signal @param {{ win?: any, now?: () => number, onSteps: (steps: any[], fresh: any[]) => void, onStatus?: (status: string, c?: { incomplete: boolean }) => void, onOpen?: (o: { failed: boolean, more: boolean }) => void }} o
 */
export async function followLog(ctx, signal, { win = globalThis, now = () => Date.now(), onSteps, onStatus = () => {}, onOpen = () => {} }) {
  /** @type {any[]} */ let steps = []; let lastSeq = 0, status = "reading", ready = false;
  const { from } = lastNight(now());
  const seqOf = (/** @type {any[]} */ evs) => { for (const e of evs) if (Number(e.seq) > lastSeq) lastSeq = Number(e.seq); return evs.map((e) => stepOf(e, { isPerson })).filter(Boolean); };
  // A title step that renames nothing at its place in the log (mergeSteps marks it quiet: a note's same title) is no news.
  const add = (/** @type {any[]} */ evs) => { const fresh = seqOf(evs); if (!fresh.length) return; steps = mergeSteps(steps, fresh);
    const news = fresh.filter((/** @type {any} */ s) => s.k !== "title" || !s.quiet); if (ready && news.length) onSteps(steps, news); };
  // Two kinds of evidence, kept apart: the stream's own state (transport: up only once the stream says so; the shared client's state when
  // this page attaches, connecting until then, none without a stream) and whether the log was read whole (live-cover.mjs). Live needs both;
  // down or unreadable is said as such; anything else (connecting, a gap being read, a read that ended short) is Behind live. A gap makes
  // the log owed and never says the stream is up.
  const tell = () => { if (!ready) return; status = transport === "down" || transport === "unreadable" ? transport : transport === "up" && cover.whole() ? "up" : "behind";
    onStatus(status, { incomplete: cover.incomplete() }); onSteps(steps, []); };
  const cover = coverage(ctx, signal, { limit: PAGE_LIMIT, pagesMax: PAGES_MAX, add, changed: tell });
  const client = liveClient(win);
  let transport = client?.status?.() ?? "none";
  const off = client?.listen((/** @type {any} */ m) => {
    if (m.events) { cover.streamed(m.events); add(m.events); }
    // A gap: the log is owed. The stream's state is the shared client's now: still up after the host's own gap, connecting after the page
    // came back and reopened its wire (up comes when the host says so), so a reopen never keeps the up from before it.
    else if (m.status === "gap") { transport = client?.status?.() ?? transport; void cover.gap(); }
    else if (m.status) { transport = m.status; if (m.status === "up") void cover.gap(); else tell(); }
  });
  signal.addEventListener("abort", () => off?.(), { once: true });
  // Read fresh, never the page cache's last answer: an earlier empty snapshot shown while this read fails would say nothing is open.
  const open = await ctx.api("/api/live/open", { fresh: true }).catch(() => null); if (signal.aborted) return null;
  heard(open);
  // The snapshot's state goes to the page before any step is published (onSteps), so no render ever reads a failed or partial snapshot as
  // the whole of what's open.
  const openFailed = !open || open.ok === false || !Array.isArray(open.events);
  onOpen({ failed: openFailed, more: !openFailed && !!open?.more });
  steps = [...seqOf(open?.events ?? []), ...steps];
  await cover.start(`since=${encodeURIComponent(new Date(from).toISOString())}&limit=${PAGE_LIMIT}`, !!open?.events && !open.more); if (signal.aborted) return null;
  // A request the log saw asked, that isn't open now and whose close the log never read, closed out of sight: never "waiting" for
  // ever. Only with a whole open snapshot to compare against, and only for asks made before the snapshot's read began (its `at`, the
  // host's clock, which is the daemon's machine): one asked while the reads ran may simply be missing from it, so it isn't called closed.
  const cutoff = Date.parse(String(open?.at ?? ""));
  if (open?.events && !open.more && Number.isFinite(cutoff)) {
    const openNow = new Set(open.events.map((/** @type {any} */ e) => e.qitemId)), closed = new Set(steps.filter((s) => ["done", "pass", "answer"].includes(s.k)).map((s) => s.id));
    for (const s of steps.filter((x) => (x.k === "ask" || x.k === "need") && x.t < cutoff)) if (!openNow.has(s.id) && !closed.has(s.id)) steps.push({ seq: 0, t: cutoff, id: s.id, k: "done", how: "unseen", by: null });
  }
  steps = mergeSteps(steps); ready = true; tell();
  // openFailed: the open snapshot couldn't be read at all (Core's 502, or no answer): what's open now isn't known, so nothing may say it's quiet.
  return { steps: () => steps, status: () => status, from, openMore: !!open?.more, openFailed, historyPartial: cover.incomplete() };
}
/** The requests at a moment. @param {any[]} steps @param {number} t */
export const requestsAt = (steps, t) => applyLog(steps, t, { doneHoldMs: 0 }).requests;
/** Whether new steps could move a slice on this page (a request created, filed, claimed, finished in its scope): the page reads its records
 *  again. @param {any[]} fresh @param {Set<string> | null} missions null: any mission @param {string} [project] */
export const movesScope = (fresh, missions, project = "") => fresh.some((s) => inProject(s, project) && ["ask", "need", "file", "claim", "done", "pass", "back"].includes(s.k) && (!missions || !missionsOf(s).length || inMissions(s, missions)));

// ---- the time bar: last night plays back in about 30 seconds, then it's live; pause, drag or play it again. The night plays on the tab's
// first Live page only; a later page (another view or level) opens at the tab's time: Now, or the moment the person stopped on.
export const PLAY_MS = 30_000;
/**
 * The time controller for a Live page. onT(T, { live }) draws the moment. -> { setSteps(steps), stop() }
 * @param {HTMLElement} slot where the bar is drawn @param {{ now?: () => number, onT: (t: number, o: { live: boolean }) => void, win?: any, from: number, connection?: () => string }} o
 */
export function timeBar(slot, { now = () => Date.now(), onT, win = globalThis, from, connection = () => "up" }) {
  const mem = tabTime(win), start = startOf(mem, !!win.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches); markPlayed(win);
  /** @type {any[]} */ let steps = []; let wall = 0, playing = start.playing, live = start.live, last = 0, raf = 0, drag = false;
  // held: the tab's moment, shown as it is until the log is read (its place on the bar depends on the log's pace).
  let held = start.at, pace = paceOf([], from, now(), { playMs: PLAY_MS });
  const T = () => (live ? now() : held !== null ? held : pace.at(wall));
  const draw = () => {
    const t = T(), to = now(), frac = Math.min(1, Math.max(0, (t - from) / Math.max(1, to - from)));
    render(html`<div class="lw-tm">${live ? nothing : html`<button type="button" class="btn ghost sm" data-lw-play @click=${() => { playing = !playing; go(); }}>${playing ? LW_WORDS.pause : LW_WORDS.play}</button>`}
      <span class="lw-clk">${live ? connection() === "up" ? html`<span class="lw-on"><i></i>${LW_WORDS.liveNow}</span>` : html`<span role="status">${connection() === "behind" ? LW_WORDS.behind : LW_WORDS.down}</span>` : html`${new Date(t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}<span class="sub"> · ${LW_WORDS.playing}</span>`}</span>
      <span class="lw-track"><input class="lw-bar" type="range" min="0" max="1000" .value=${String(Math.round(frac * 1000))} aria-label=${LW_WORDS.time}
        @input=${(/** @type {any} */ e) => { drag = true; live = false; playing = false; held = null; const want = from + (Number(e.target.value) / 1000) * (to - from); wall = pace.wallOf(want); tell(); }}
        @change=${() => { drag = false; }}>
        <span class="lw-marks" aria-hidden="true">${pace.marks.map((/** @type {any} */ m) => html`<i style=${`left:${(m.at * 100).toFixed(2)}%`}></i>`)}</span></span>
      ${live ? html`<button type="button" class="btn ghost sm" data-lw-replay @click=${() => { live = false; wall = 0; held = null; playing = true; go(); }}>${LW_WORDS.replay}</button>`
        : html`<button type="button" class="btn ghost sm" data-lw-now @click=${() => { live = true; playing = false; held = null; go(); }}>${LW_WORDS.now}</button>`}</div>`, slot);
  };
  const tell = () => { const t = T(); Object.assign(mem, { live, playing, at: live ? null : t }); onT(t, { live }); draw(); };
  const frame = (/** @type {number} */ ms) => {
    raf = 0; if (!playing || live) return;
    wall += last ? Math.min(100, ms - last) : 0; last = ms;
    if (wall >= pace.playMs) { live = true; playing = false; }
    tell(); if (playing && !live) raf = win.requestAnimationFrame?.(frame) ?? 0;
  };
  function go() { last = 0; if (raf) win.cancelAnimationFrame?.(raf); raf = 0; tell(); if (playing && !live) raf = win.requestAnimationFrame?.(frame) ?? 0; }
  // Live: the bar's clock every second; the page (its ages) every 15 s. Anything that happens draws the page at once (setSteps).
  let n = 0; const tick = setInterval(() => { if (!live || drag) return; if (++n % 15 === 0) tell(); else draw(); }, 1_000);
  return {
    setSteps(/** @type {any[]} */ s) { steps = s; pace = paceOf(steps, from, now(), { playMs: PLAY_MS }); if (held !== null && steps.length) { wall = pace.wallOf(held); held = null; } if (!raf) go(); },
    stop() { clearInterval(tick); if (raf) win.cancelAnimationFrame?.(raf); },
    T,
  };
}

// ---- one level's page, Calm or Live: the line and switches on top, the page below, its pieces kept current
/** The page's two parts, kept across draws: the top (the level line, the switches, the time bar) and the page body. @param {HTMLElement} el */
export function workFrame(el) {
  const doc = el.ownerDocument, had = /** @type {any} */ (el).__lw;
  // Without a document (a test's string element), the page draws into the element itself and there's no top to draw.
  if (typeof doc?.createElement !== "function") return { top: null, body: el, bar: null, say: null, under: null };
  if (had && had.top.parentNode === el && had.body.parentNode === el) return had;
  const top = doc.createElement("div"), body = doc.createElement("div"), bar = doc.createElement("div"), say = doc.createElement("div"), under = doc.createElement("div");
  if (typeof /** @type {any} */ (body).ownerDocument?.createElement !== "function") return { top: null, body: el, bar: null, say: null, under: null };   // a test's stand-in document
  top.className = "lw-top"; body.style.display = "contents"; bar.className = "lw-tmw"; under.className = "lw-under";
  under.replaceChildren(say, bar); el.replaceChildren(top, under, body);
  return (/** @type {any} */ (el).__lw = { top, body, bar, say, under });
}
/** At most one call per `ms`, the last one always made. @param {() => void} fn @param {number} ms */
const throttle = (fn, ms) => { let t = 0, due = false; return () => { if (t) { due = true; return; } fn(); t = setTimeout(() => { t = 0; if (due) { due = false; fn(); } }, ms); }; };

/**
 * Run one Work level, Calm or Live. paint(body, { requests, now, live }) draws the page body (Work's own page for this level); it's called
 * first with no requests (the page shows at once), then with the log's requests, then at each moment Live shows. reread() reads the
 * level's records again and paints: Live calls it when something in scope happened (debounced), and whatever changed place glides there.
 * head is read at each draw; onTop(redraw) hands the level a way to draw the heading and switches again once it has changed head.
 * @param {HTMLElement} el @param {{ r: any, ctx: any, signal: AbortSignal, head: { at: number, project?: string, projectTitle?: string,
 *   mission?: string, missionTitle?: string, views?: string[] }, paint: (body: HTMLElement, o: { requests: Map<string, any>, steps: any[], now: number, live: boolean, past: boolean, all: Map<string, any>, end: number, read: "loading" | "failed" | "partial" | "complete" }) => void,
 *   scope?: () => Set<string> | null, reread?: (() => Promise<void>) | null, missions?: () => any[], win?: any, now?: () => number,
 *   onTop?: ((redraw: () => void) => void) | null }} o
 */
export async function runLevel(el, { r, ctx, signal, head, paint, scope = () => null, reread = null, missions = () => [], win = globalThis, now = () => Date.now(), onTop = null }) {
  styles("/places/work/live-work.css");
  const f = workFrame(el), live = isLive(r);
  // requests: the log at reqAt, the moment they were read for (t moves with the time bar before the next read of them, so every draw and
  // the drawer take reqAt with them, never t).
  /** @type {Map<string, any>} */ let requests = new Map(); let count = /** @type {number | null} */ (null), t = now(), reqAt = t, partial = false, historyPartial = false, unread = false; /** @type {any[]} */ let steps = [];
  /** @type {Map<string, any> | null} */ let stuckNow = null;   // Core's stuck judgement, read now and every STUCK_MS (null: not known)
  let following = true;   // the time bar follows Now (its { live }); otherwise it shows a past moment, however recent
  const inScope = () => { const s = scope(), at = now(); return [...requests.values()].filter((q) => q.st !== "done" && !onHold(q, at) && inProject(q, r?.project) && (!s || inMissions(q, s))).length; };
  // How the open requests were read, for every reading of them (paint's views, the drawer's moment): loading until the open read answers,
  // then failed (nothing read), partial (cut short) or complete. Only a complete read may say nobody has work or an agent is free.
  let answered = false;
  const readOf = () => (unread ? "failed" : partial ? "partial" : answered ? "complete" : "loading");
  // The level line and the switches on top; under the page's title (its [data-lw-under] spot), what's moving and stuck, then the time bar.
  const top = () => { if (f.top) render(html`${levelLine({ ...head, r, ctx })}<div class="lw-h">${switchesTpl(r, ctx, head.views ?? viewsOf(r))}</div>`, f.top);
    if (f.say) render(html`${unread ? html`<p class="sub" role="status" data-lw-unread>${LW_WORDS.unreadOpen}${live ? nothing : html` <a href=${ctx.href({ work: { ...r, live: true } })}>${LW_WORDS.watch}</a>`}</p>` : nothing}${unread || partial || (count === null && !requests.size) ? nothing : sayTpl({ requests, now: live ? reqAt : now(), scope: scope(), live, r, ctx, stuck: !live || following ? stuckNow : null })}${partial ? html`<p class="sub" role="status">${LW_WORDS.partial}${live ? nothing : html` <a href=${ctx.href({ work: { ...r, live: true } })}>${LW_WORDS.watch}</a>`}</p>` : nothing}${historyPartial ? html`<p class="sub" role="status" data-lw-history-partial>${LW_WORDS.historyPartial}</p>` : nothing}`, f.say); };
  // The level's heading and switches again, after its fresh plan changed them (Live isn't redrawn by the shell).
  onTop?.(() => { if (!signal.aborted) top(); });
  const spot = () => { if (!f.under || signal.aborted) return; const s = f.body.querySelector?.("[data-lw-under]");
    if (s) { if (f.under.parentNode !== s) s.append(f.under); } else if (f.under.parentNode !== el) el.insertBefore(f.under, f.body); };
  if (f.under && typeof MutationObserver === "function") { const mo = new MutationObserver(spot); mo.observe(f.body, { childList: true, subtree: true }); signal.addEventListener("abort", () => mo.disconnect(), { once: true }); }
  /** @type {Map<string, string>} */ let was = new Map();
  /** @type {Map<string, any>} */ let all = new Map();   // every request in the log, as it stands at its end
  const draw = () => { if (signal.aborted) return; const at = live ? reqAt : now(), shownSteps = live ? steps.filter((x) => x.t <= at) : steps;
    showMoment({ requests, now: at, from: logFrom || lastNight(at).from, place: placeOf, stuck: !live || following ? stuckNow : null, read: readOf() }); top();
    // A past moment (the time bar playing, paused or dragged: anything but following Now): slices stand where the log puts them then
    // (missionAt), never in today's step. The replay moves them too: the ones whose step changed since the last draw glide there.
    const past = live && !following;
    // At the present every slice stands in today's step ("now"), so the move from a past moment back to Now glides too.
    const stood = !live ? new Map() : past ? stoodAt(missions(), requests) : new Map(missions().flatMap((m) => (m?.slices ?? []).map((/** @type {any} */ s) => [`${m.id}/${s.key}`, "now"]))), gone = new Set(), bare = new Set();
    for (const [k, v] of stood) if (was.has(k) && was.get(k) !== v) { gone.add(k); bare.add(k.slice(k.indexOf("/") + 1)); }
    was = stood;
    const a = gone.size ? [snap(f.body, "data-lw-slice", gone), snap(f.body, "data-step-slice", bare)] : null;
    paint(f.body, { requests, steps: shownSteps, now: at, live, past, all: live ? all : requests, end: now(), read: readOf() }); spot();
    if (a) { glide(f.body, "data-lw-slice", a[0], { win, only: gone, fast: past }); glide(f.body, "data-step-slice", a[1], { win, only: bare, fast: past }); } };
  let logFrom = 0; signal.addEventListener("abort", () => showMoment(null), { once: true });
  top(); draw();
  if (!live) {
    // Calm: still. The open requests once, for the pieces and the line that opens Live.
    // Fresh, never the page cache's last answer (an earlier empty snapshot isn't what's open now): until the host answers, nothing is said.
    const open = await ctx.api("/api/live/open", { fresh: true }).catch(() => null); if (signal.aborted) return;
    heard(open);
    steps = (open?.events ?? []).map((/** @type {any} */ e) => stepOf(e, { isPerson })).filter(Boolean);
    requests = requestsAt(steps, Infinity);
    stuckNow = await readStuck(ctx); if (signal.aborted) return;
    // A read that failed (Core's 502 while it can't list its open requests, or no answer) read nothing: it never says "Nothing is being
    // worked on", only that the open requests couldn't be read.
    unread = !open || open.ok === false || !Array.isArray(open.events); answered = true;
    partial = !unread && !!open?.more; count = partial || unread ? null : inScope(); top(); draw(); return;
  }
  if (!f.bar) return;
  // Live keeps itself current (its log, its stuck reads, reread): the shell doesn't redraw it, so a feed scrolled back with the wheel keeps its place.
  // Calm, above, still takes the shell's redraw.
  ctx.live?.();
  render(html`<div class="lw-tm"><span class="sub">${LW_WORDS.reading}</span></div>`, f.bar);
  /** @type {any} */ let bar = null; let connection = "reading";
  const shown = throttle(() => { requests = requestsAt(steps, t); reqAt = t; draw(); }, 200);
  let again = /** @type {any} */ (0), busy = false;
  const moveAgain = () => { if (again || !reread || signal.aborted) return; again = setTimeout(async () => {
    again = 0;
    if (!reread || signal.aborted) return;
    if (busy) { moveAgain(); return; } busy = true;
    try { const was = snap(f.body, "data-lw-slice"), was2 = snap(f.body, "data-step-slice"); await reread(); if (signal.aborted) return; glide(f.body, "data-lw-slice", was, { win }); glide(f.body, "data-step-slice", was2, { win }); }
    finally { busy = false; } }, 1_500); };
  const log = await followLog(ctx, signal, { win, now, onOpen: (o) => { unread = o.failed; partial = o.more; answered = true; }, onStatus: (status, c) => { connection = status; historyPartial = !!c?.incomplete; top(); }, onSteps: (s, fresh) => {
    steps = s; bar?.setSteps(s); all = requestsAt(s, Infinity);
    if (fresh.length) { if (movesScope(fresh.map((x) => ({ ...all.get(x.id), ...x })), scope(), r?.project)) moveAgain(); }
    shown();
  } });
  if (!log || signal.aborted) return;
  logFrom = log.from;
  followStuck(ctx, signal, (m) => { stuckNow = m; draw(); }, { win });
  unread = !!log.openFailed; partial = !unread && log.openMore; historyPartial = log.historyPartial; top();
  bar = timeBar(f.bar, { now, win, from: log.from, connection: () => connection, onT: (x, o) => { t = x; following = !!o?.live; shown(); } });
  bar.setSteps(steps);
  signal.addEventListener("abort", () => { bar?.stop(); clearTimeout(again); }, { once: true });
}

// ---- where a slice sits, for Live's readings in the drawer (live-sidebar.mjs): the level's missions, set by the Work page
/** @type {{ missions: any[], project: string }} */ let places = { missions: [], project: "" };
/** The level's missions (and its project), for the drawer's readings. @param {any[]} missions @param {string} [project] */
export function setPlaces(missions, project = "") { places = { missions: missions ?? [], project }; }
/** A slice's place: its title, its mission's, its step, both names, its project. @param {string} mission @param {string} slice @param {string} [project] */
export function placeOf(mission, slice, project = places.project) {
  for (const raw of places.missions) {
    if (project && (raw.project ?? places.project) !== project) continue;
    const m = missionModel(raw); if (!m.names.includes(mission)) continue;
    const s = m.slices.find((x) => x.names.includes(slice)); if (!s) return { missionTitle: m.title, missions: m.names, names: [slice], project: raw.project ?? places.project };
    return { title: s.title, missionTitle: m.title, step: LW_WORDS.steps.find(([k]) => k === s.step)?.[1] ?? "", missions: m.names, names: s.names, project: raw.project ?? places.project };
  }
  return null;
}

// ---- Agents: the same work sorted by who has it
/**
 * Each agent with what it's working on (claimed, open), what's waiting for it (not on hold), what's on hold, and what it finished, from
 * the log at a moment. -> [{ name, claimed, waiting, hold, done }], busiest first. @param {Map<string, any>} requests @param {number} now
 */
export function agentsOf(requests, now) {
  /** @type {Map<string, { name: string, address: string, claimed: any[], waiting: any[], hold: any[], done: any[] }>} */ const by = new Map();
  for (const q of requests.values()) {
    if (!q.to || /^person:|@external$/i.test(String(q.to))) continue;
    // One line per address: two agents with the same short name on different rigs stay apart.
    const address = String(q.to), a = by.get(address) ?? by.set(address, { name: shortName(address), address, claimed: [], waiting: [], hold: [], done: [] }).get(address);
    if (!a) continue;
    (q.st === "done" ? a.done : onHold(q, now) ? a.hold : q.st === "claim" ? a.claimed : a.waiting).push(q);
  }
  // Their names, read apart (Live's one rule) when two lines share a short name, so the two lines don't read alike.
  const nm = namesOf([...by.keys()]); for (const a of by.values()) a.name = nm(a.address);
  return [...by.values()].sort((x, y) => y.claimed.length - x.claimed.length || y.waiting.length - x.waiting.length || x.name.localeCompare(y.name));
}
/** Requests grouped by their project, mission and slice (omitting unknown parts): [[key, requests]]. @param {any[]} rs */
const bySliceOf = (rs) => { const m = new Map(); for (const q of rs) { const k = placeKey(q); m.set(k, [...(m.get(k) ?? []), q]); } return [...m.entries()]; };
const peekHref = (/** @type {any} */ ctx, /** @type {any} */ r, /** @type {string} */ kind, /** @type {string} */ ref) => ctx.href({ work: { ...r }, peek: { kind, ref } });

/**
 * Agents (the workspace's second view, and a project's or mission's fourth): one line for each agent, what it's working on now (a block per
 * slice, its requests as dots), then what's waiting for it; here, how much it holds elsewhere. Click an agent for its sidebar.
 * @param {{ requests: Map<string, any>, r: any, ctx: any, now?: number, scope?: Set<string> | null, missions?: any[], read?: "loading" | "failed" | "partial" | "complete" }} p scope: this level's missions (null: all);
 *   missions: for the slices' names; read: how the open requests were read (runLevel's readOf; absent or unknown: still loading, never complete)
 */
export function agentsTpl({ requests, r, ctx, now = Date.now(), scope = null, missions = [], read = "loading" }) {
  const titles = new Map(missions.flatMap((m) => (m.slices ?? []).flatMap((/** @type {any} */ s) => [m.id, m.recordedId].filter(Boolean).flatMap((mi) => [s.key, s.id].filter(Boolean).flatMap((k) => placeKeys({ project: m.project ?? r?.project, mission: mi, slice: k }).map((key) => [key, String(s.title ?? s.key)]))))));
  // Work in no slice goes by its mission's (or service's) name, and opens that.
  const places = new Map(missions.flatMap((m) => [m.id, m.recordedId].filter(Boolean).flatMap((mission) => placeKeys({ project: m.project ?? r?.project, mission }).map((key) => [key, String(m.title ?? m.id)]))));
  const inScope = (/** @type {any} */ q) => inProject(q, r?.project) && (!scope || inMissions(q, scope));
  const all = agentsOf(requests, now), here = all.map((a) => ({ ...a, claimed: a.claimed.filter(inScope), waiting: a.waiting.filter(inScope), hold: a.hold.filter(inScope),
    elsewhere: scope ? new Set([...a.claimed, ...a.waiting].filter((q) => !inScope(q)).map(placeKey)).size : 0 })).filter((a) => a.claimed.length || a.waiting.length || a.hold.length);
  const dots = (/** @type {any[]} */ rs) => trusted(rs.map((q) => `<i class="${markOf(q, now, 2 * 3_600_000)}"></i>`).join(""));
  // Each block names its slice (two lines at most), so a person can tell them apart.
  const blocks = (/** @type {any[]} */ rs) => bySliceOf(rs).map(([k, qs]) => { const q = qs[0], name = q.slice ? titles.get(k) ?? String(q.slice) : q.mission ? places.get(k) ?? String(q.mission) : LW_WORDS.notInMission;
    return html`<a class="lw-ab-b" href=${q.slice ? peekHref(ctx, r, SLICE_PEEK, k) : ctx.href({ work: q.mission ? { mission: q.mission, ...(q.project ? { project: q.project } : {}), ...(isLive(r) ? { live: true } : {}) } : { view: "not-in-a-slice" } })} title=${name} data-lw-slice=${k}><span class="lw-bn">${name}</span><span class="lw-ds">${dots(qs)}</span></a>`; });
  // How the open requests were read decides the empty line, and qualifies a list that may be missing some (known work stays shown).
  if (!here.length) return html`<p class="sub" data-lw-agents-empty=${read}>${LW_WORDS.agentsNone[read] ?? LW_WORDS.agentsNone.loading}</p>`;
  const note = read === "failed" ? LW_WORDS.unreadSome : read === "partial" ? LW_WORDS.partial : "";
  return html`${note ? html`<p class="sub" role="status" data-lw-agents-note>${note}</p>` : nothing}<section class="lw-agents">${legendTpl()}<div class="lw-al lw-alh" aria-hidden="true"><span></span><span class="lab">Working on now</span><span class="lab">Waiting for it</span>${scope ? html`<span class="lab">Elsewhere</span>` : nothing}</div>
    ${((label) => repeat(here, (a) => a.address, (a) => html`<div class="lw-al" data-lw-agent=${a.name}><a class="lw-n lnk" href=${peekHref(ctx, r, AGENT_PEEK, a.address)} title=${a.address}>${label(a.address)}</a>
      <span class="lw-bks">${blocks(a.claimed)}</span><span class="lw-bks">${blocks(a.waiting)}${a.hold.length ? html`<span class="sub lw-holdn">${a.hold.length} on hold</span>` : nothing}</span>
      ${scope ? html`<span class="sub">${a.elsewhere ? `${a.elsewhere} slice${a.elsewhere === 1 ? "" : "s"}` : "—"}</span>` : nothing}</div>`))(namesOf(here.map((a) => a.address)))}</section>`;
}

/** Whether a level's slices have recorded steps (a review or QA gate, a stage, or proof), so the Diagram can stand agents under steps.
 *  Most slices filed without them: no Diagram here; Agents is offered instead. @param {any[]} missions */
export function stepsRecorded(missions) {
  const all = missions.flatMap((m) => (m.slices ?? []).filter((/** @type {any} */ s) => !s.proposed));
  const rec = all.filter((/** @type {any} */ s) => s.reviewLinked || s.qaLinked || s.stage?.key || s.scope?.total).length;
  return all.length > 0 && rec * 2 >= all.length;
}
