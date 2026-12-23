// @ts-check
// Live's two readings in the one drawer, beside any Work page: a slice (who asked whom, and how long each agent has had it) and an agent
// (what it has now, what's waiting for it, when it was busy, what it finished). Each has an address (?peek=live-slice:<mission>/<slice>,
// ?peek=live-agent:<name@rig>), so a link opens it and the browser's Back goes to the reading before. They link to each other.
// Both read the one event log applied up to a moment (live-log.mjs). The Work page showing Live tells them its moment (showMoment), so they
// follow live, pause and the night's replay with it and read nothing of their own; opened without one, they follow the log themselves.
// What the log doesn't hold is left out, never guessed: "took" needs the time a request was picked up (claimedAt).
import { html, mount, nothing, render, repeat } from "../../shell/tpl.mjs";
import { followLog, onHold, requestsAt } from "./live-work.mjs";
import { followStuck, stuckNowOf } from "./live-stuck.mjs";
import { missionsOf, inMissions, addressParts, shortName, namesOf } from "../../live-log.mjs";
export { shortName, namesOf };   // the one naming rule, kept with the address parse (live-log.mjs) so the feed names agents the same way
import { styles } from "./view.mjs";

export const SLICE_PEEK = "live-slice", AGENT_PEEK = "live-agent";
export const SIDEBAR_KINDS = [SLICE_PEEK, AGENT_PEEK];
export const EARLIER_MAX = 30;

export const LS_WORDS = Object.freeze({
  slice: "Slice", agent: "Agent", reading: "Reading the work…", failed: "The work couldn't be read just now.",
  who: "Who asked whom", held: "Time with each agent", now: "Now", waiting: "Waiting for it", earlier: "Earlier",
  asked: "asked", untitled: "Untitled request", onHold: "On hold", justAsked: "Just asked", free: "Free right now.",
  // With nothing to show, by how the open requests were read (Moment.read): only a complete read says free, or nobody asked.
  sliceNone: /** @type {Record<string, string>} */ ({ loading: "Reading the work…", failed: "Studio couldn't read the open requests just now, so it can't say who has been asked.",
    partial: "None of the open requests Studio could read is for this slice. Some aren't shown." }),
  agentNone: /** @type {Record<string, string>} */ ({ loading: "Reading the work…", failed: "Studio couldn't read the open requests just now, so it can't say whether this agent is free.",
    partial: "None of the open requests Studio could read is this agent's. Some aren't shown." }),
  readNote: /** @type {Record<string, string>} */ ({ failed: "Studio couldn't read the open requests just now, so older work may be missing.", partial: "Some open requests aren't shown." }),
  nobody: "Nobody has been asked yet.", nothingDone: "Nothing finished yet.", noSlice: "Not in a slice", busy: "When it was working",
  openAgent: "Open its page", allDone: "Every request here is done.",
  ask: (/** @type {string} */ a) => `Ask ${a} about it`,
  has: (/** @type {string} */ a) => `${a} has it now.`, waitsFor: (/** @type {string} */ a, /** @type {string} */ d) => `Waiting for ${a} for ${d}; nobody has picked it up.`,
  quiet: (/** @type {string} */ a, /** @type {string} */ d) => `${a} has had it for ${d} with no sign of work.`, toPick: (/** @type {string} */ a) => `Waiting for ${a} to pick it up.`,
  doing: (/** @type {number} */ n, /** @type {number} */ w) => (n ? `Working on ${things(n)}${w ? `, with ${w} waiting` : ""}.` : `${things(w)} waiting, nothing picked up.`),
  since: (/** @type {number} */ n, /** @type {string} */ t, /** @type {number} */ h) => `${things(n)} finished since ${t}.${h ? ` ${h} on hold.` : ""}`,
  more: (/** @type {number} */ n) => `And ${n} more.`,
  ended: /** @type {Record<string, string>} */ ({ done: "Done", handed_off: "Handed on", answered: "Answered", canceled: "Canceled", cancelled: "Canceled", failed: "Failed", expired: "Expired", denied: "Denied" }),
});
const things = (/** @type {number} */ n) => `${n} thing${n === 1 ? "" : "s"}`;

// ---- words for times
/** "8m", "2h 5m", "3d". @param {number} ms */
export function span(ms) {
  const m = Math.max(0, Math.round(ms / 60_000)); if (m < 60) return `${m}m`;
  if (m < 1440) return `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ""}`;
  return `${Math.floor(m / 1440)}d`;
}
const clock = (/** @type {number} */ t) => new Date(t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
/** An agent's short name: its address before the first at sign. @param {unknown} a */
const isPerson = (/** @type {unknown} */ a) => /^person:|@external$|^human@/i.test(String(a ?? ""));
/** An agent has a reading of its own; a person, or a name with no rig, doesn't. @param {unknown} a */
export const isAgent = (a) => /^[^\s@]+@\S+$/.test(String(a ?? "")) && !isPerson(a);

// ---- opening one
/** A link's plain click opens the reading beside the page; a modified one (a new tab) follows the link. @param {any} ctx @param {string} kind @param {string} ref */
export const peekClick = (ctx, kind, ref) => (/** @type {any} */ e) => {
  if (typeof ctx?.peek !== "function" || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  e.preventDefault(); e.stopPropagation?.(); ctx.peek({ kind, ref });
};
/** A slice's ref. @param {string} mission @param {string} slice @param {string} [project] */
export const sliceRef = (mission, slice, project = "") => `${project ? `${project}/` : ""}${mission}/${slice}`;
const splitRef = (/** @type {string} */ ref) => { const p = ref.split("/"); return p.length > 2 ? [p[1], p[2], p[0]] : [p[0], p[1] ?? "", ""]; };
/** An agent's name, a link to its reading. @param {any} ctx @param {string} address @param {string} [label] */
export const agentLink = (ctx, address, label = shortName(address)) => (isAgent(address)
  ? html`<a class="lnk ls-a" href=${ctx.href({ agent: address })} title=${address} @click=${peekClick(ctx, AGENT_PEEK, address)}>${label}</a>` : html`<b>${label}</b>`);

// ---- what they show (pure)
const startOf = (/** @type {any} */ r) => (Number.isFinite(r.claimedAt) ? r.claimedAt : r.st === "claim" ? r.since : null);
const endOf = (/** @type {any} */ r) => (Number.isFinite(r.doneAt) ? r.doneAt : r.st === "done" ? r.since : null);
/** Whether Core judges a request stuck now (stuck: the moment's map of Core's judgement; null at a past moment or when not known). */
const late = (/** @type {any} */ r, /** @type {Map<string, any> | null | undefined} */ stuck) => !!stuckNowOf(stuck, r);
/** A request's state in words: { text, cls }. @param {any} r @param {number} now @param {Map<string, any> | null} [stuck] */
export function stateWords(r, now, stuck = null) {
  if (r.st === "done") { const a = startOf(r), b = endOf(r), took = a !== null && b !== null ? ` · took ${span(b - a)}` : ""; return { text: `${LS_WORDS.ended[r.how] ?? LS_WORDS.ended.done}${took}`, cls: "done" }; }
  if (onHold(r, now)) return { text: LS_WORDS.onHold, cls: "hold" };
  if (r.st === "claim") return { text: `${span(now - r.since)} so far`, cls: late(r, stuck) ? "claim late" : "claim" };
  const d = now - r.since; return { text: d < 60_000 ? LS_WORDS.justAsked : `Waiting ${span(d)}`, cls: late(r, stuck) ? "wait late" : "wait" };
}

/**
 * A slice: its requests oldest first, the one that has it now, and how long each agent has had it. names: the slice's own key, id and
 * aliases; missions: the mission's. stuck: Core's judgement now (null at a past moment or when not known): the one that has it is stuck only
 * when Core says so. @param {Map<string, any>} requests @param {{ missions: string[], names: string[], project?: string }} at @param {number} now
 * @param {Map<string, any> | null} [stuck]
 */
export function sliceModel(requests, { missions, names, project = "" }, now, stuck = null) {
  const ms = new Set(missions.map(String)), ns = new Set(names.map(String));
  const rs = [...requests.values()].filter((r) => (!project || !r.project || r.project === project) && r.slice && inMissions(r, ms) && ns.has(String(r.slice))).sort((a, b) => a.asked - b.asked);
  const open = rs.filter((r) => r.st !== "done" && !onHold(r, now));
  const cur = open.findLast((r) => r.st === "claim") ?? open.at(-1) ?? null;
  /** @type {Map<string, { address: string, wait: number, work: number, known: boolean }>} */ const by = new Map();
  for (const r of rs) {
    if (onHold(r, now) || !r.to) continue;
    const x = by.get(r.to) ?? { address: r.to, wait: 0, work: 0, known: true }, a = startOf(r), b = endOf(r);
    if (a === null) { if (r.st === "wait") x.wait += now - r.asked; else x.known = false; }   // closed, and the log never saw it picked up
    else { x.wait += Math.max(0, a - r.asked); x.work += Math.max(0, (b ?? now) - a); }
    by.set(r.to, x);
  }
  return { requests: rs, cur, stuck: cur ? late(cur, stuck) : false, held: [...by.values()].filter((x) => x.known && x.wait + x.work >= 60_000) };
}

/** An agent: what it has, what's waiting, what it finished since `from` (newest first), and when it was working. @param {Map<string, any>} requests @param {string} address @param {number} now @param {number} from */
export function agentModel(requests, address, now, from) {
  const mine = [...requests.values()].filter((r) => r.to === address), open = mine.filter((r) => r.st !== "done"), live = open.filter((r) => !onHold(r, now));
  const has = live.filter((r) => r.st === "claim").sort((a, b) => b.since - a.since), waiting = live.filter((r) => r.st !== "claim").sort((a, b) => a.since - b.since);
  const done = mine.filter((r) => r.st === "done" && (endOf(r) ?? 0) >= from).sort((a, b) => (endOf(b) ?? 0) - (endOf(a) ?? 0));
  const busy = [...has, ...done].map((r) => [startOf(r), endOf(r) ?? now]).filter(([a]) => a !== null).map(([a, b]) => /** @type {[number, number]} */ ([Math.max(from, Number(a)), Math.min(now, Number(b))])).filter(([a, b]) => b > a);
  return { has, waiting, done, hold: open.length - live.length, busy };
}

// ---- drawing
/** @typedef {{ requests: Map<string, any>, now: number, from: number, read?: "loading" | "failed" | "partial" | "complete", stuck?: Map<string, any> | null, place?: (mission: string, slice: string, project?: string) => ({ title?: string, missionTitle?: string, step?: string, missions?: string[], names?: string[], project?: string } | null) }} Moment */
const titleOf = (/** @type {any} */ r) => String(r.title ?? "").trim() || LS_WORDS.untitled;
/** Since when Core's judgement dates a stuck request (claimed, or asked), else the log's. @param {any} r @param {Moment} m */
const coreSince = (r, m) => { const t = Date.parse(String(m.stuck?.get(r.id)?.since ?? "")); return Number.isFinite(t) ? t : r.since; };

/** @param {Moment} m @param {string} ref @param {any} ctx */
/** The requests asked by the moment shown: a reading never shows one asked after it. @param {Map<string, any>} requests @param {number} now */
const byThen = (requests, now) => (Number.isFinite(now) && [...requests.values()].some((r) => r.asked > now) ? new Map([...requests].filter(([, r]) => !(r.asked > now))) : requests);
/** The moment's read state; one not given or not known reads as still loading, never as complete (no "nobody" or "Free" on an
 *  unknown read). @param {unknown} v */
const readStateOf = (v) => (v === "complete" || v === "loading" || v === "failed" || v === "partial" ? v : "loading");
export function sliceTpl(m, ref, ctx) {
  const [mission, slice, project] = splitRef(ref), p = m.place?.(mission, slice, project || undefined) ?? null;
  const x = sliceModel(byThen(m.requests, m.now), { missions: p?.missions ?? [mission], names: p?.names ?? [slice], project: project || p?.project }, m.now, m.stuck ?? null), c = x.cur, name = namesOf(x.requests.flatMap((r) => [r.from, r.to]));
  const read = readStateOf(m.read), note = LS_WORDS.readNote[read] ?? "";
  const say = !x.requests.length ? (LS_WORDS.sliceNone[read] ?? LS_WORDS.nobody) : !c ? (x.requests.every((r) => r.st === "done") ? LS_WORDS.allDone : `${LS_WORDS.onHold}.`)
    : c.st === "claim" ? (x.stuck ? LS_WORDS.quiet(name(c.to), span(m.now - coreSince(c, m))) : LS_WORDS.has(name(c.to)))
    : x.stuck ? LS_WORDS.waitsFor(name(c.to), span(m.now - coreSince(c, m))) : LS_WORDS.toPick(name(c.to));
  const top = Math.max(1, ...x.held.map((h) => h.wait + h.work)), pct = (/** @type {number} */ v) => `width:${((v / top) * 100).toFixed(1)}%`;
  return html`<div class="ls">${p?.missionTitle ? html`<p class="sub ls-in">${p.missionTitle}${p.step ? ` · ${p.step}` : ""}</p>` : nothing}
    <p class="ls-now">${say}</p>${x.requests.length && note ? html`<p class="sub" role="status" data-ls-note>${note}</p>` : nothing}
    ${x.stuck && c && isAgent(c.to) ? html`<p><a class="btn sm" data-ls-ask href=${ctx.href({ agent: c.to, tab: "conv", about: c.id })}>${LS_WORDS.ask(name(c.to))}</a></p>` : nothing}
    ${x.held.length ? html`<h3 class="lab">${LS_WORDS.held}</h3><ul class="ls-held">${repeat(x.held, (h) => h.address, (h) => html`<li>${agentLink(ctx, h.address, name(h.address))}
      <span class="ls-bar" aria-hidden="true"><i class="w" style=${pct(h.wait)}></i><i style=${pct(h.work)}></i></span>
      <span class="sub">${[h.work >= 60_000 ? span(h.work) : "", h.wait >= 60_000 ? `${span(h.wait)} waiting` : ""].filter(Boolean).join(", ")}</span></li>`)}</ul>` : nothing}
    ${x.requests.length ? html`<h3 class="lab">${LS_WORDS.who}</h3><ol class="ls-chain">${repeat(x.requests, (r) => r.id, (r) => { const s = stateWords(r, m.now, m.stuck ?? null);
      return html`<li class=${s.cls} data-ls-req=${r.id}>${agentLink(ctx, r.from, name(r.from))} ${LS_WORDS.asked} ${agentLink(ctx, r.to, name(r.to))}<span class="ls-t">${titleOf(r)}</span><span class="ls-s">${s.text}</span></li>`; })}</ol>` : nothing}</div>`;
}

/** @param {Moment} m @param {string} address @param {any} ctx */
export function agentTpl(m, address, ctx) {
  const x = agentModel(byThen(m.requests, m.now), address, m.now, m.from), name = namesOf([address, ...[...x.has, ...x.waiting, ...x.done].map((r) => r.from)]), w = Math.max(1, m.now - m.from), at = (/** @type {number} */ t) => ((t - m.from) / w) * 100;
  // Its slice's home: the mission of its missions that has that slice (a service's row also carries the service, which has none).
  const homeOf = (/** @type {any} */ r) => (r.slice ? missionsOf(r).find((ms) => m.place?.(ms, String(r.slice), r.project)?.title) ?? r.mission : r.mission);
  const entry = (/** @type {any} */ r) => { const home = homeOf(r), p = home && r.slice ? m.place?.(String(home), String(r.slice), r.project) ?? null : null, s = stateWords(r, m.now, m.stuck ?? null);
    const where = home && r.slice ? html`<a class="lnk" href=${ctx.href({ work: { mission: home, slice: r.slice, ...((r.project || p?.project) ? { project: r.project || p.project } : {}) } })} @click=${peekClick(ctx, SLICE_PEEK, sliceRef(home, r.slice, r.project || p?.project))}>${p?.title ?? r.slice}</a>` : LS_WORDS.noSlice;
    return html`<li class=${s.cls} data-ls-req=${r.id}><b class="ls-t" title=${titleOf(r)}>${titleOf(r)}</b><span class="sub">${name(r.from)} ${LS_WORDS.asked} · ${where}</span><span class="ls-s">${r.st === "done" ? `${clock(endOf(r) ?? m.now)} · ` : ""}${s.text}</span></li>`; };
  const list = (/** @type {string} */ head, /** @type {any[]} */ rs, cls = "") => (rs.length ? html`<h3 class="lab">${head}</h3><ol class=${`ls-chain${cls}`}>${repeat(rs, (r) => r.id, entry)}</ol>` : nothing);
  const read = readStateOf(m.read), note = LS_WORDS.readNote[read] ?? "", any = x.has.length || x.waiting.length;
  // Work on hold is known work too: its agent is free right now, whatever else the read missed, so the partial-read "none" line never
  // stands beside "1 on hold" (the note says what may be missing).
  return html`<div class="ls"><p class="ls-now">${any ? LS_WORDS.doing(x.has.length, x.waiting.length) : x.hold ? LS_WORDS.free : LS_WORDS.agentNone[read] ?? LS_WORDS.free}<span class="sub">${LS_WORDS.since(x.done.length, clock(m.from), x.hold)}</span></p>${(any || x.hold) && note ? html`<p class="sub" role="status" data-ls-note>${note}</p>` : nothing}
    ${x.busy.length ? html`<div class="ls-when" role="img" aria-label=${LS_WORDS.busy}>${x.busy.slice(0, 200).map(([a, b]) => html`<i style=${`left:${at(a).toFixed(2)}%;width:${Math.max(0.6, at(b) - at(a)).toFixed(2)}%`}></i>`)}</div>
      <p class="sub ls-ends"><span>${clock(m.from)}</span><span>${clock(m.now)}</span></p>` : nothing}
    ${list(LS_WORDS.now, x.has)}${list(LS_WORDS.waiting, x.waiting)}
    ${x.done.length ? list(LS_WORDS.earlier, x.done.slice(0, EARLIER_MAX), " ls-done") : html`<h3 class="lab">${LS_WORDS.earlier}</h3><p class="sub">${LS_WORDS.nothingDone}</p>`}
    ${x.done.length > EARLIER_MAX ? html`<p class="sub">${LS_WORDS.more(x.done.length - EARLIER_MAX)}</p>` : nothing}</div>`;
}

// ---- the moment: the Work page showing Live tells the drawer what it's showing
/** @type {Moment | null} */ let moment = null;
/** @type {Set<(m: Moment) => void>} */ const watchers = new Set();
/** The Work page's moment, at every draw (null when that page goes). @param {Moment | null} m */
export function showMoment(m) { moment = m; if (m) for (const f of watchers) f(m); }

/**
 * The drawer's body for one of Live's readings, kept current until the drawer closes. Returns its head ({ kind, name, fullHref }).
 * @param {HTMLElement} el @param {{ kind: string, ref: string }} target @param {any} ctx @param {AbortSignal} signal @param {{ win?: any, now?: () => number }} o
 */
export async function sidebarPeek(el, target, ctx, signal, { win = globalThis, now = () => Date.now() } = {}) {
  const root = mount(el);   // a fresh root: the drawer's body may hold an earlier reading, or a failure's words
  styles("/places/work/live-sidebar.css");
  const isSlice = target.kind === SLICE_PEEK, tpl = isSlice ? sliceTpl : agentTpl;
  const draw = (/** @type {Moment} */ m) => { if (!signal.aborted) render(tpl(m, target.ref, ctx), root); };
  if (moment) draw(moment);
  else {
    render(html`<p class="sub">${LS_WORDS.reading}</p>`, root);
    /** @type {any[]} */ let steps = []; let from = 0; /** @type {Map<string, any> | null} */ let stuck = null;
    // Its own read of the open requests, said the same way as the page's (followLog's onOpen): failed, partial or complete.
    /** @type {"loading" | "failed" | "partial" | "complete"} */ let read = "loading";
    const own = () => { if (!moment && from) draw({ requests: requestsAt(steps, now()), now: now(), from, stuck, read }); };
    const log = await followLog(ctx, signal, { win, now, onOpen: (o) => { read = o.failed ? "failed" : o.more ? "partial" : "complete"; }, onSteps: (s) => { steps = s; own(); } });
    if (signal.aborted) return null;
    if (!log) render(html`<p class="sub">${LS_WORDS.failed}</p>`, root);
    else { from = log.from; own(); const t = setInterval(own, 15_000); signal.addEventListener("abort", () => clearInterval(t), { once: true });
      followStuck(ctx, signal, (m) => { stuck = m; own(); }, { win }); }
  }
  watchers.add(draw); signal.addEventListener("abort", () => { watchers.delete(draw); }, { once: true });
  // The drawer's title: the agent's name, read apart from a namesake in the moment it opened on (its requests' senders and agents).
  const seen = /** @type {Moment | null} */ (moment)?.requests, among = seen ? [...(seen.values?.() ?? seen)].flatMap((/** @type {any} */ r) => [r?.from, r?.to]) : [];
  if (!isSlice) return { kind: LS_WORDS.agent, name: namesOf([target.ref, ...among].filter((a) => typeof a === "string" && isAgent(a)))(target.ref), fullHref: ctx.href({ agent: target.ref }) };
  const [mission, slice, project] = splitRef(target.ref), p = /** @type {Moment | null} */ (moment)?.place?.(mission, slice, project || undefined) ?? null;
  return { kind: LS_WORDS.slice, name: p?.title ?? slice, fullHref: ctx.href({ work: { mission, slice, ...((project || p?.project) ? { project: project || p?.project } : {}) } }) };
}
