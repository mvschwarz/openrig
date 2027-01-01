// @ts-check
// Work: the mission map and the slice's plan → work → proof.
// Everything shown comes from the slice's own files and its items (server/places/work.mjs `plan`); a missing record is said in words,
// never filled in, and an unknown stage reads "Not known" with the source that's missing or in conflict.
// Every page here is a lit-html template (shell/tpl.mjs). The template layer escapes each ${value}, and a
// re-render with a newer read changes only what changed; the lists (map boxes and arrows, requirement rows, open work, steps) are keyed.
import { html, svg, render, nothing, repeat } from "../../shell/tpl.mjs";
import { glyph, whoWords, when, TOUR_WORDS, titleHtml, namedWords, namesFor, partyAddress } from "./view.mjs";
import { pairedNow } from "../../shell/paired.mjs";   // other machines paired: an empty view here isn't the fleet's, so no empty-success line
import { peekDoc } from "./services.mjs";
import { previewHref, previewToken } from "../apps/preview-id.mjs";
import { plainTitle } from "./library.mjs";   // a mission's own name, without the scaffold's "Mission — " prefix (as the library and tree say it)
import { teachNewMission } from "./teaching.mjs";   // a new mission's first step, taught once then folded (as Work teaches its terms)
import { waitParts, blockerOf } from "./blocker.mjs";   // what a row waits on, in plain words (never a raw id)   // a document card's plain click reads it in the one drawer
import { proofChanged } from "./proof-changed.mjs";   // a changed promise whose proof may not apply: never Proven on its row
export { proofChanged };

// Template twins of view.mjs's string helpers, with the same markup and words (view.mjs converts on its own; these keep this file working
// whichever form it lands in): the slice/mission glyph, who in words with the seat in a tooltip, a title whose item ids read 'item', the Tour line.
const gi = (k) => html`<span class="gi" aria-hidden="true">${glyph[k] ?? ""}</span>`;
const SEAT_SUFFIX = /^(.*\S)\s*\(([^()\s]+@[^()\s]+)\)$/;
function whoHtml(w, named = null) {
  // A namesake on the page reads apart, as Live names it (named: Work's listNames), with its address on hover.
  const apart = named && partyAddress(w) ? named(partyAddress(w)) : "";
  if (apart.includes(" · ")) return html`<span title="${partyAddress(w)}">${apart}</span>`;
  const words = whoWords(w), m = SEAT_SUFFIX.exec(words);
  const seat = m ? m[2] : w?.kind === "agent" && w.address && w.address !== words ? w.address : "";
  return seat ? html`<span title="${seat}">${m ? m[1] : words}</span>` : words;
}
// Titles use Work's one titleHtml (view.mjs): an item id reads "item" and a conversation's issued address "your conversation", the id on hover.
const tourChip = (x) => (x?.tour ? html`<span class="chip" title="${TOUR_WORDS}">Tour</span>` : "");
const tourLine = (x) => (x?.tour ? html`<p class="sub" role="note">${tourChip(x)} ${TOUR_WORDS}</p>` : "");
// Parts with sep between them (a list's " · " or a <br>), and stable unique keys for repeat() (a repeated key becomes "<key>#2", …).
const joined = (parts, sep) => parts.flatMap((p, i) => (i ? [sep, p] : [p]));
const uniqKeys = (xs, keyOf) => { const seen = new Map();
  return xs.map((x) => { const k = String(keyOf(x)), n = (seen.get(k) ?? 0) + 1; seen.set(k, n); return n > 1 ? `${k}#${n}` : k; }); };
const missionHref = (ctx, m, extra = {}) => ctx.href({ work: { ...extra, mission: m.id, ...(m.project ? { project: m.project } : {}) } });
/** Transitional, browser only: the HTML a template draws, for a caller that still builds a string (work/index.mjs until it converts). */
export const toHtmlString = (t) => { const d = document.createElement("div"); render(t, d); return d.innerHTML; };

// 'Watch the team →' is gone: it opened the old Agents wall following this slice or mission, and v2's Cards
// has no such filter, so it would open every agent. A slice's or mission's agents may come back later as a filter on Agents.

const LOOP = [["plan", "Plan"], ["build", "Build"], ["review", "Review"], ["prove", "Prove"], ["done", "Done"]];
const STATE = { pending: "waiting to start", "in-progress": "in progress", blocked: "blocked" };

export function stageWords(s) {
  if (s?.proposed) return "Proposed";   // A proposal, never a stage
  if (s?.notes) return "Notes";   // No numbered promises, shown calmly, never judged
  const st = s?.stage;
  if (!st || st.key === "unknown") return "Not known";
  if (st.key === "deferred") return "Deferred";
  if (st.deferredConflict) return `${stageWords({ stage: { ...st, deferredConflict: false } })} · marked deferred`;
  if (st.key === "plan") return st.agreed ? "Plan agreed" : "Planning";
  if (st.key === "build") return "Building";
  if (st.key === "review") return "In review";
  // A slice whose proof is all known and proven, held back from Done only by unlabelled work, reads
  // "Proven" (not Proving, not Done); the smaller gap line under the count says why it can't be marked done.
  if (st.key === "prove") return st.labelGap ? "Proven" : st.note ? `Proving · ${st.note}` : "Proving";
  return "Done";   // The quiet line under Plan and proof says verdicts are as recorded
}
/** "N of M current requirements proven", with the changed / dropped / original counts beside it. */
export function countWords(s, { short = false } = {}) {
  // Box: '2 of 4 proven' / 'Not known · 2 recorded as proven'. Header:
  // '2 of 4 proven · 1 changed · 1 dropped (of 5 originally)' / 'Can't count yet: R4 changed, and its proof isn't tied to the
  // new wording. Recorded as proven: R1, R3.'
  const c = s.counts;
  if (!c || s.notes || s.proposed || s.stage?.key === "deferred") return "";   // No count on deferred work
  // The anomaly rule: any doubt in the records, and the count is Not known, with what's recorded as proven.
  if (c.notKnown) return short ? `Not known · ${c.provenIds.length} recorded as proven` : `Not known${c.provenIds.length ? ` · Recorded as proven: ${c.provenIds.join(", ")}.` : ""}`;
  if (!c.original) return "Requirements aren't numbered yet";
  if (c.allDropped) return "All requirements dropped";
  if (c.applicabilityUnknown) {
    if (short) return `Not known · ${c.provenIds.length} recorded as proven`;
    const ids = c.unappliedIds;
    return `Can't count yet: ${ids.join(", ")} changed, and ${ids.length === 1 ? "its proof isn't" : "their proof isn't"} tied to the new wording.${c.provenIds.length ? ` Recorded as proven: ${c.provenIds.join(", ")}.` : ""}`;
  }
  if (short) return `${c.proven} of ${c.current} proven`;
  const more = [c.changed && `${c.changed} changed`, c.dropped && `${c.dropped} dropped`].filter(Boolean);
  // "(of N originally)" only when the original count differs from the current one.
  return `${c.proven} of ${c.current} proven${more.length ? ` · ${more.join(" · ")}${c.original !== c.current ? ` (of ${c.original} originally)` : ""}` : ""}`;
}
// Rows tagged to a slice without their project tag don't bind and don't blank a known
// count; the slice page says so under the count, a card says it quietly.
export const unlabelledWords = (n) => (n === 1 ? "1 work item here isn't labelled with this project, so Studio can't mark the slice done yet."
  : `${n} work items here aren't labelled with this project, so Studio can't mark the slice done yet.`);
export const olderUnlabelled = (n) => (n === 1 ? "1 older item isn't labelled" : `${n} older items aren't labelled`);
// A missing file is "not yet", never an error; only an unreadable one gives a reason.
const planWhy = (s) => (s.specWhy === "missing" ? "No plan yet" : `Plan can't be read (${s.specWhy})`);
const chip = (words, k = "") => html`<span class="chip ${k}">${words}</span>`;

/** The mission map: one box per slice, columns by recorded order only; an arrow means the first finishes before the next starts. */
export function missionMap(d, ctx) {
  const ks = d.slices ?? [], ended = d.mission?.ended ?? null;
  if (!ks.length && ended) return endedBanner(ended);
  if (!ks.length) return html`<p class="muted">No slices in this mission yet.${ctx.lead ? ` Ask ${ctx.lead.split("@")[0]} to plan it.` : ""}</p>`;
  // Drawn TOP-DOWN. A row per recorded depth (its 'column' from layout()), boxes side by side within
  // a row; an arrow runs from the bottom of the one that finishes first to the top of the next. Position alone never makes an edge.
  const W = 232, H = 124, GX = 24, GY = 48, PAD = 16;
  const proposed = new Set(ks.filter((s) => s.proposed).map((s) => s.key));
  const cols = {}, pos = {};
  for (const s of ks) { const c = s.column ?? 0; (cols[c] = cols[c] || []).push(s.key); pos[s.key] = { x: PAD + (cols[c].length - 1) * (W + GX), y: PAD + c * (H + GY), i: cols[c].length - 1 }; }
  const nr = Math.max(...Object.keys(cols).map(Number)) + 1, nc = Math.max(...Object.values(cols).map((x) => x.length));
  const w = PAD * 2 + nc * W + (nc - 1) * GX, h = PAD * 2 + nr * H + (nr - 1) * GY;
  const edges = ks.flatMap((s) => (s.deps ?? []).filter((x) => x.key && pos[x.key]).map((x) => {
    const a = pos[x.key], b = pos[s.key]; const x1 = a.x + W / 2, y1 = a.y + H, x2 = b.x + W / 2, y2 = b.y - 6, ym = (y1 + y2) / 2;
    return { from: x.key, to: s.key, propd: !!(s.proposed || proposed.has(x.key)), d: `M${x1} ${y1} C${x1} ${ym},${x2} ${ym},${x2} ${y2}` };
  }));
  const edgeKeys = uniqKeys(edges, (e) => `${e.from}>${e.to}`), nodeKeys = uniqKeys(ks, (s) => s.key);
  const edge = (e) => svg`<path data-from="${e.from}" data-to="${e.to}" class=${e.propd ? "propd" : nothing} d="${e.d}" marker-end="url(#wk-arw)"/>`;
  const node = (s) => {
    const p = pos[s.key], n = s.needsYou ?? [];
    const order = s.depsConflict ? html`<span class="sub">order recorded two ways</span>` : s.deps === null ? html`<span class="sub">order not recorded</span>` : "";
    const dangling = (s.deps ?? []).filter((x) => !x.key).map((x) => html`<span class="sub">After ${x.ref}${x.ambiguous ? "" : ", which isn't in this mission"}</span>`);
    const items = n.length ? html`<span class="chip hot">Needs you · ${n.length > 1 ? `${n.length} items` : n[0].reference?.ref ?? n[0].title ?? "1 item"}</span>`
      : s.itemsKnown ? html`<span class="sub">${!s.itemCount ? "No items yet" : s.itemCount === 1 ? "1 item" : `${s.itemCount} items`}${s.blockedCount ? ` · ${s.blockedCount} blocked` : ""}</span>` : "";
    // Under an ended mission each box is history ('Not continued'), with no live-work lines (no 'No plan yet', NOT KNOWN or counts).
    if (s.proposed && !ended) {
      const to = ctx.lead ? askHref(ctx, s) : missionHref(ctx, d.mission, { slice: s.key });
      return html`<a class="gnode propd" data-slice="${s.key}" data-row="${s.column ?? 0}" data-col="${p.i}" href="${to}" style="left:${p.x}px;top:${p.y}px;width:${W}px;min-height:${H}px"><span class="row" style="gap:8px;flex-wrap:nowrap">${gi("slice")}<b>${s.title}</b></span><span class="sub">${proposedWords(s.proposed, s.intent)}</span>${s.proposed.open ? html`<span class="sub">${proposedOpen(s.proposed)}</span>` : ""}<span class="sub">${askToPlan(ctx)}</span></a>`;
    }
    const waits = s.waitsOnProposed && !ended ? html`<span class="sub">Waits on a proposed slice</span>` : "";
    const line = ended ? "Not continued" : s.specWhy ? planWhy(s) : s.notes ? notesLine(s.notes) : [stageWords(s), countWords(s, { short: true })].filter(Boolean).join(" · ");
    const gap = s.unlabelled && !ended ? html`<span class="sub">${olderUnlabelled(s.unlabelled)}</span>` : "";
    return html`<a class="gnode ${n.length ? "ny" : ""} ${s.stage?.key === "done" ? "dn" : ""}" data-slice="${s.key}" data-row="${s.column ?? 0}" data-col="${p.i}" href="${missionHref(ctx, d.mission, { slice: s.key })}" style="left:${p.x}px;top:${p.y}px;width:${W}px;min-height:${H}px"><span class="row" style="gap:8px;flex-wrap:nowrap">${gi("slice")}<b>${s.title}</b></span><span class="sub">${line}</span>${ended ? "" : html`${items}${gap}${order}${waits}${dangling}`}</a>`;
  };
  return html`${endedBanner(ended)}<div class="gwrap" style=${ended ? "opacity:.6" : nothing}><div class="graph wk" style="width:${w}px;height:${h}px"><svg class="edges" width="${w}" height="${h}" aria-hidden="true"><defs><marker id="wk-arw" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="8" markerHeight="8" orient="auto"><path d="M0 0 8 4 0 8z" style="fill:var(--dim);stroke:none"/></marker></defs>${repeat(edges, (e, i) => edgeKeys[i], edge)}</svg>${repeat(ks, (s, i) => nodeKeys[i], node)
    }</div></div><p class="sub" style="margin-top:8px">Each box is a slice. An arrow means the one above finishes first.${ks.some((s) => s.proposed) ? " A dashed box is proposed: nothing is planned until you ask." : ""}${d.mission?.listed === false ? " This mission doesn't list its slices, so every slice folder is shown." : ""}</p>`;
}

/** The narrowest a map box gets before the map scrolls instead: a slice title and "Building · 0 of 3 proven" still read on two lines. */
export const MAP_MIN_BOX = 160;
/** A map box's width for <cols> boxes side by side in <avail> px: 232 when they fit, else as wide as fits, never under MAP_MIN_BOX. An
 *  unknown width (0, not laid out yet) keeps 232. @param {number} cols @param {number} avail */
export function mapBoxWidth(cols, avail) {
  if (!(avail > 0) || cols < 1) return 232;
  const fit = Math.floor((avail - 32 - (cols - 1) * 24) / cols);
  return Math.max(MAP_MIN_BOX, Math.min(232, fit));
}
/** The page's resize fit: one listener per page (its signal), which fits the map as last painted. A page repaints often (Live's clock,
 *  a replay), and a listener per paint would measure the map once per paint on every resize. @param {AbortSignal} signal @param {() => void} fit */
const fits = new WeakMap();
export function fitOnResize(signal, fit) {
  const had = fits.has(signal);
  fits.set(signal, fit);
  if (!had) globalThis.addEventListener?.("resize", () => fits.get(signal)?.(), { signal });
}
/** Fit recorded metadata before drawing its edges; long titles, Needs you and dangling order must remain readable. */
export function fitMissionMap(el) {
  const graph = el.querySelector(".graph.wk"); if (!graph) return;
  const nodes = [...graph.querySelectorAll(".gnode")]; if (!nodes.length) return;
  // The width first (a box's height depends on it): boxes keep 232px when the row fits the space the page gives the map, and narrow to fit it
  // down to MAP_MIN_BOX; past that the map scrolls sideways (.gwrap), so no box is ever cut off by the page's frame.
  const box = mapBoxWidth(Math.max(...nodes.map((n) => Number(n.dataset.col ?? 0))) + 1, graph.parentElement?.clientWidth ?? 0);
  for (const n of nodes) { n.style.width = `${box}px`; n.style.left = `${16 + Number(n.dataset.col ?? 0) * (box + 24)}px`; }
  const wide = 32 + (Math.max(...nodes.map((n) => Number(n.dataset.col ?? 0))) + 1) * (box + 24) - 24;
  graph.style.width = `${wide}px`; graph.querySelector("svg.edges")?.setAttribute("width", String(wide));
  for (const n of nodes) n.style.height = "auto";
  const height = Math.max(124, ...nodes.map((n) => Math.ceil(n.getBoundingClientRect().height)));
  const byKey = new Map();
  // Top-down: every box in a row takes the tallest box's height; rows sit 48px apart for the arrows.
  for (const n of nodes) { n.style.height = `${height}px`; n.style.top = `${16 + Number(n.dataset.row) * (height + 48)}px`; byKey.set(n.dataset.slice, n); }
  const total = 32 + (1 + Math.max(...nodes.map((n) => Number(n.dataset.row)))) * (height + 48) - 48;
  graph.style.height = `${total}px`; graph.querySelector("svg.edges").setAttribute("height", total);
  for (const edge of graph.querySelectorAll("path[data-from]")) {
    const a = byKey.get(edge.dataset.from), b = byKey.get(edge.dataset.to); if (!a || !b) continue;
    const x1 = a.offsetLeft + a.offsetWidth / 2, x2 = b.offsetLeft + b.offsetWidth / 2, y1 = a.offsetTop + height, y2 = b.offsetTop - 6, ym = (y1 + y2) / 2;
    edge.setAttribute("d", `M${x1} ${y1} C${x1} ${ym},${x2} ${ym},${x2} ${y2}`);
  }
}

/** 'today', 'yesterday', '<n> days ago', else the day. Null when the time isn't known. */
export function ago(iso, now = Date.now()) {
  const t = Date.parse(iso ?? ""); if (!Number.isFinite(t)) return null;
  const d = Math.floor((now - t) / 86400000);
  return d <= 0 ? "today" : d === 1 ? "yesterday" : d < 14 ? `${d} days ago` : new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric" });   // 'Nov 2'
}
// 'Notes · 3 files' (the folder couldn't be read: just 'Notes').
// 'Proposed by <who>.' (else 'Proposed.') with its intent, and the ask to the lead. The lead is the configured
// lead route; none means the gap is said, never guessed.
const leadName = (ctx) => (ctx.lead ? ctx.lead.split("@")[0] : null);
export const proposedWords = (p, intent) => `${p?.by ? `Proposed by ${p.by}.` : "Proposed."}${intent ? ` ${intent}` : ""}`;
// The ask opens the lead's conversation ABOUT the proposed slice (its folder, when known), like Ask-about.
export const askHref = (ctx, s) => (s?.folder ? ctx.href({ agent: ctx.lead, folder: `${s.folder.root}:${s.folder.path}`, title: s.title }) : ctx.href({ agent: ctx.lead }));
export const askToPlan = (ctx) => (leadName(ctx) ? `Ask ${leadName(ctx)} to plan this →` : "No lead is recorded, so there's no one to ask here.");
export const proposedOpen = (p) => (p?.open ? `Proposed, but ${p.open === 1 ? "1 item is" : `${p.open} items are`} open.` : "");
export const notesLine = (n) => (Array.isArray(n?.files) ? `Notes · ${n.files.length === 1 ? "1 file" : `${n.files.length}${n.filesBounded ? "+" : ""} files`}` : "Notes");
/** 'Started from <the ask> →', from the Plan basis as already resolved (no new field). Only a resolved citation. */
export function startedFrom(b, ctx) {
  if (!b) return "";
  const a = b.item?.title ? html`<a class="lnk" href="${ctx.href({ item: b.item.id })}" title="${b.record}">${titleHtml(b.item.title)} →</a>`
    : b.file && !b.unreadable ? html`<a class="lnk" href="${ctx.href({ file: b.file })}">${b.record} →</a>`
    : b.url ? html`<a class="lnk" href="${b.url}" target="_blank" rel="noopener noreferrer">${b.record} →</a>` : "";
  return a ? html`<div class="nextl"><span class="lab">Started from</span>${a}</div>${endingHtml(b.item?.ending, ctx)}` : "";
}
// One line under 'Started from' with how that request ended, from Core's
// own closure: the reason in words, then the resolution's first sentence, or the successor it was replaced by / continued in. A request
// still open has no line. An unknown reason is shown as recorded.
const firstSentence = (t) => { const s = String(t ?? "").trim(); const m = /^[\s\S]*?[.!?](?=\s|$)/.exec(s); return (m ? m[0] : s).trim(); };
export function endingHtml(e, ctx, named = null) {
  if (!e?.reason) return "";
  const first = e.resolution ? firstSentence(e.resolution) : "";
  // A closing answer that starts "Preview: <project>/<branch>" links its preview here too.
  const pv = previewToken(first);
  const tail = (w) => (pv ? html`${w}: <a class="or-link" href="${previewHref(pv.id)}" data-preview-link>Preview: ${pv.id}</a>${pv.rest}` : `${w}${first ? `: ${first}` : ""}`);
  const next = (w, label) => (e.successor ? html`<a class="lnk" href="${ctx.href({ item: e.successor.id })}">${w} ${label ? label : "the next item"} →</a>` : tail(w));
  const line = e.reason === "no-follow-on" ? tail("Ended here") : e.reason === "canceled" ? tail("Canceled") : e.reason === "denied" ? tail("Declined")
    : e.reason === "superseded" ? next("Replaced by", e.successor?.title)
    // Core's native hand-off names a SEAT as its closure target; name it, and link only when a real successor item exists.
    : e.reason === "handed_off_to" ? (e.successor ? next("Continued by", e.successor.owner ? namedWords(e.successor.owner, named) : null)
      : e.target ? `Continued by ${namedWords(e.target, named)}` : tail("Continued"))
    : e.reason === "escalation" ? tail(`Raised to ${e.target ? namedWords(e.target, named) : "someone"}`) : tail(e.reason);
  return html`<div class="nextl"><span class="lab"></span><span>${line}</span></div>`;
}
/** The item page's ending: the same line as a plan's, then the whole answer the item was closed with, so the owner
 *  reads in Studio what the requester got back. */
export const ITEM_ENDING_WORDS = Object.freeze({ label: "How it ended", more: "Show all", less: "Show less" });
/** An answer longer than this shows its first lines with Show all. */
export const LONG_ANSWER = Object.freeze({ lines: 6, chars: 600 });
export const longAnswer = (t) => String(t ?? "").split("\n").length > LONG_ANSWER.lines || String(t ?? "").length > LONG_ANSWER.chars;
export function itemEndingHtml(e, ctx, text, { open = false, named = null } = {}) {
  if (!e?.reason) return "";
  const long = !!e.resolution && longAnswer(e.resolution);
  return html`<div class="qend" data-ending><span class="lab">${ITEM_ENDING_WORDS.label}</span>${endingHtml({ ...e, resolution: null }, ctx, named)}${
    e.resolution ? html`<div class="qbody ${long && !open ? "clip" : ""}">${text(e.resolution)}</div>${long ? html`<button class="lnk" type="button" data-full-answer style="align-self:flex-start">${open ? ITEM_ENDING_WORDS.less : ITEM_ENDING_WORDS.more}</button>` : ""}` : ""}</div>`;
}
// cls: "or-link" where the link sits inside a sentence (it is underlined there, WCAG 1.4.1); the standalone "lnk" otherwise.
const fileLink = (ctx, f, label, cls = "lnk") => (f ? html`<a class="${cls}" href="${ctx.href({ file: f })}">${label}</a>` : "");
const pathLabel = (e) => { const ref = String(e.ref ?? ""), name = ref.replace(/[#?].*$/, "").replace(/\/+$/, "").split("/").pop();
  const l = String(e.label ?? "");
  return ref && name && l.includes(ref) ? l.replace(l.includes(`./${ref}`) && !l.includes(`../${ref}`) ? `./${ref}` : ref, name) : l; };
function evidenceHtml(e, ctx) {
  if (e.kind === "app") return e.registered === true ? html`<a class="lnk" href="${ctx.href({ app: e.ref })}">${e.label}</a>`
    : html`<span>${e.label} <span class="sub" style="display:inline">${e.registered === false ? "(not found)" : "(can't check right now)"}</span></span>`;
  if (e.kind === "preview") return html`<a class="lnk" href="${previewHref(e.ref)}" data-preview-link>${e.label}</a>${e.rest ? html` <span>${e.rest}</span>` : nothing}`;
  if (e.kind === "url") return html`<a class="lnk" href="${e.ref}" target="_blank" rel="noopener noreferrer">${e.label}</a>`;
  // An item Core doesn't find is marked like a missing file; one it can't be asked about now says so.
  if (e.kind === "item" && (e.missing || e.unchecked)) return html`<span>${e.label} <span class="sub" style="display:inline">${e.missing ? "(not found)" : "(can't check right now)"}</span></span>`;
  if (e.kind === "item") return html`<a class="lnk" href="${ctx.href({ item: e.ref })}">${e.label}</a>`;
  // A path reads as its file name (its note kept); the full path stays in Files.
  // A folder opens Files at that folder (the same Files link as "Open its folder"), named with a '/'.
  if (e.kind === "path" && e.file) return fileLink(ctx, e.file, e.file.dir ? `${pathLabel(e).replace(/\/+$/, "")}/` : pathLabel(e));
  if (e.kind === "path") return html`<span>${pathLabel(e)} <span class="sub" style="display:inline">(not found)</span></span>`;
  return html`<span>${e.links?.length ? noteHtml(e.label, e.links, ctx) : e.label}</span>`;
}
// A note's Markdown links render as links (a path only where the server resolved it inside a root; else plain text).
function noteHtml(text, links, ctx) {
  const by = new Map((links ?? []).map((l) => [`[${l.label}](${l.ref})`, l]));
  return String(text ?? "").split(/(\[[^\]\n]{1,200}\]\([^)\s]{1,400}\))/g).map((part) => {
    const l = by.get(part);
    if (!l) return part;
    if (l.url) return html`<a class="or-link" href="${l.url}" target="_blank" rel="noopener noreferrer">${l.label}</a>`;
    if (l.file) return html`<a class="or-link" href="${ctx.href({ file: l.file })}">${l.label}</a>`;
    if (l.item && (l.missing || l.unchecked)) return `${l.label} ${l.missing ? "(not found)" : "(can't check right now)"}`;
    if (l.item) return html`<a class="or-link" href="${ctx.href({ item: l.item })}">${l.label}</a>`;
    return `${l.label} (${l.ref})`;
  });
}
// An "Also in the record" line is prose: its inline Markdown (links, **bold**, `code`) renders; nothing else is read. Code spans
// stay literal; links resolve as evidence links do (server asWrittenLinks) and draw like noteHtml's. Every part is escaped by lit-html.
function inlineHtml(text, links, ctx) {
  return String(text ?? "").split(/(`[^`\n]+`|\*\*[^*\n]+?\*\*)/g).map((part) => (/^`[^`\n]+`$/.test(part) ? html`<code>${part.slice(1, -1)}</code>`
    : /^\*\*[^*\n]+?\*\*$/.test(part) ? html`<b style="font-weight:500">${noteHtml(part.slice(2, -2), links, ctx)}</b>` : noteHtml(part, links, ctx)));
}
/** A word diff of a change's Was → Now, as [{ op: "same" | "add" | "del", text }], runs
 *  merged, removed words before added ones. A small LCS over whitespace-separated words, compared exactly (display only: Studio never
 *  judges whether the promises mean the same). null past a size bound; the whole promise is shown instead. */
export function wordDiff(was, to, max = 250000) {
  const a = String(was ?? "").split(/\s+/).filter(Boolean), b = String(to ?? "").split(/\s+/).filter(Boolean), n = a.length, m = b.length;
  if (n * m > max) return null;
  const L = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  // A word matches itself with or without the punctuation that follows it ('problems' = 'problems,'), so a kept word
  // isn't struck and added back. A matched word shows as it reads now.
  const key = (t) => t.replace(/[.,;:!?)\]"'\u2019\u201d]+$/, "");
  const same = (x, y) => key(x) === key(y);
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = same(a[i], b[j]) ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out = [], push = (op, w) => { const last = out[out.length - 1]; if (last?.op === op) last.text += ` ${w}`; else out.push({ op, text: w }); };
  let i = 0, j = 0;
  while (i < n && j < m) { if (same(a[i], b[j])) { push("same", b[j]); i++; j++; } else if (L[i + 1][j] >= L[i][j + 1]) push("del", a[i++]); else push("add", b[j++]); }
  while (i < n) push("del", a[i++]);
  while (j < m) push("add", b[j++]);
  return out;
}
// The changed words with a few unchanged ones around each change; a long unchanged stretch reads '…'. Added words are underlined in the
// accent, removed ones struck through.
const KEEP = 4;
function diffHtml(ops) {
  return joined(ops.map((o, k) => {
    if (o.op === "add") return html`<ins style="text-decoration:underline;text-decoration-color:var(--accent);text-decoration-thickness:2px;text-underline-offset:3px">${o.text}</ins>`;
    if (o.op === "del") return html`<del style="color:var(--muted)">${o.text}</del>`;
    const w = o.text.split(" "), first = k === 0, last = k === ops.length - 1;
    if (w.length <= (first || last ? KEEP : 2 * KEEP) + 2) return o.text;   // eliding fewer than three words saves nothing
    return first ? `… ${w.slice(-KEEP).join(" ")}` : last ? `${w.slice(0, KEEP).join(" ")} …` : `${w.slice(0, KEEP).join(" ")} … ${w.slice(-KEEP).join(" ")}`;
  }), " ");
}
// The person's name, e.g. 'Agreed: Sam asked for it on 20 Nov →', linking the request (server agreedCheck). Without a readable
// date, the same words without it; a request an agent sent is named by its title. A request Core can't read, or one whose
// title is a placeholder, reads 'the request from <day>' (its tsCreated, else the day in its id), or 'the request'. Never the id or 'item'.
const dayMonth = (iso) => { const t = Date.parse(iso ?? ""); return Number.isFinite(t) ? new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "short" }) : ""; };
// Core's ids start qitem-YYYYMMDDhhmmss (UTC); anything else gives no date.
const idDay = (id) => { const m = /^qitem-(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(String(id ?? "")); return m ? dayMonth(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`) : ""; };
// The explicit placeholder rule: empty, "request", "owner request" (or "the …", "owner's …"), or an item id.
const placeholder = (t) => { const s = String(t ?? "").trim().replace(/[.!:]+$/, ""); return !s || /^(?:the\s+)?(?:owner(?:'s|’s)?\s+)?request$/i.test(s) || /^qitem-[\w-]+$/.test(s); };
export function agreedWords(a) {
  const day = (!a.unread && dayMonth(a.at)) || idDay(a.id);
  // The person who asked, by name ('Someone' when no name is recorded); never 'the owner'.
  if (a.byPerson && !a.unread) return `${a.askedBy || "Someone"} asked for it${day ? ` on ${day}` : ""}`;
  return a.unread || placeholder(a.title) ? `the request${day ? ` from ${day}` : ""}` : null;
}
// ', answered by <the person's recorded name> on <d Mon>' after an agent's request with a recorded human answer
// ('someone' when Core's people list names no one for that address; no date when the answer's time isn't recorded).
export const agreedAnswer = (a) => (a.answeredBy !== undefined && !a.byPerson && !a.unread
  ? `, answered by ${a.answeredBy || "someone"}${dayMonth(a.answeredAt) ? ` on ${dayMonth(a.answeredAt)}` : ""}` : "");
function agreedHtml(c, r, ctx) {
  const a = r.agreedItem;
  if (a && ctx) {
    const words = agreedWords(a);
    return html`<span style="color:var(--dim)">Agreed: <a class="or-link" href="${ctx.href({ item: a.id })}">${words ?? titleHtml(a.title)}${agreedAnswer(a)} →</a></span>`;
  }
  return html`<span style="color:var(--dim)">Agreed: ${titleHtml(c.agreed)}</span>`;
}
// A how-change's main view is its person-readable reason; network request ids, commits and
// build ids go under 'Details for checking'. The explicit rule for a technical sentence of its reason: it names an item id (qitem-…), a
// commit-like hex id (7-40 hex characters with a digit and a letter), or a build id ('build <8+ characters with a digit>', BUILD_ID).
export const technicalSentence = (t) => /qitem-[A-Za-z0-9][\w-]{5,}/.test(t) || /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/.test(t)
  || /\bbuild\s+(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{8,}/i.test(t) || /BUILD_ID/.test(t);
function howChangeHtml(c) {
  const parts = String(c.why ?? "").trim().split(/(?<=[.!?])\s+/).filter(Boolean);
  const reason = parts.filter((p) => !technicalSentence(p)).join(" "), tech = parts.filter(technicalSentence);
  const mono = "font-family:var(--mono)";
  const details = c.was || c.to || tech.length ? html`<details class="more"><summary class="sub">Details for checking</summary>${c.was ? html`<span class="sub">Was: ${c.was}</span>` : ""}${
    c.to ? html`<span class="sub">Changed to: ${c.to}</span>` : ""}${tech.map((t) => html`<span class="sub" style="${mono}">${t}</span>`)}</details>` : "";
  return html`<span class="chg"><span class="lab" style="color:var(--muted)">Changed how it's done</span>${reason ? html`<span style="display:block">${reason}</span>` : ""}<span style="color:var(--dim)">Recorded; not a decision for you.</span>${details}</span>`;
}
function changeHtml(c, r = {}, ctx = null) {
  if (!c || r.anomaly) return "";
  if (r.changeConflict && r.rawChanges?.length) return r.rawChanges.map((text) => html`<pre class="wk-raw">${text}</pre>`);
  if (c.kind === "how" && !r.changeConflict) return howChangeHtml(c);
  const what = c.kind !== "how";
  const end = (t) => (/[.!?]["'”’)]?$/.test(t) ? " " : ". ");   // a sentence that ends inside its quote is already ended
  const agreed = !what ? html`<span style="color:var(--dim)">Recorded; not a decision for you.</span>` : c.agreed ? agreedHtml(c, r, ctx) : html`<span style="color:var(--ink)">Agreement not recorded</span>`;
  const notTied = r.applicabilityUnknown && !["dropped", "unknown"].includes(r.status) ? html`<span class="sub" style="color:var(--ink)">This proof isn't tied to the new wording yet, so it isn't counted.</span>` : "";
  const lab = html`<span class="lab" style="color:${what ? "var(--ink)" : "var(--muted)"}">${what ? "Changed what you get" : c.kind === "how" ? "Changed how it's done" : "Changed"}</span>`;
  // A what-change leads with what changed (its one-line summary when recorded, else the word diff); the exact
  // recorded Was and Now sit under 'Show the whole promise'. Studio still shows both verbatim beside SPEC's promise.
  if (what && c.was && c.to) {
    const ops = c.summary ? null : wordDiff(c.was, c.to), changed = ops?.some((o) => o.op !== "same");
    const line = c.summary ? html`<span style="display:block">What changed: ${c.summary}</span>` : changed ? html`<span style="display:block">What changed: ${diffHtml(ops)}</span>` : "";
    return html`<span class="chg">${lab}${line}<details class="more" ?open=${!line}><summary class="sub">Show the whole promise</summary><span class="sub">Was: ${c.was}</span><span class="sub">Now: ${c.to}</span></details><span style="display:block">${c.why ? `${c.why}${end(c.why)}` : ""}${agreed}</span>${notTied}</span>`;
  }
  // The exact recorded was -> to beside SPEC's current promise; Studio doesn't judge whether they mean the same.
  // A how-change shows its fields as recorded, its 'to' included.
  const words = `${c.was ? `Was: ${c.was}${end(c.was)}` : ""}${c.to ? `Changed to: ${c.to}${end(c.to)}` : ""}${c.why ? c.why : ""} `;
  return html`<span class="chg">${lab}${words}${agreed}${notTied}</span>`;
}
// 'How you'll know' shows its first sentence; the rest, and the proof's 'Against:', sit behind one expander.
// It's 'Details for checking'; the technical lines inside keep their labels in the quiet mono style.
function knowHtml(r, ctx) {
  const all = String(r.observable ?? "").trim(), first = all ? firstSentence(all) : "", rest = all.slice(first.length).trim();
  const against = ctx && r.against ? html`<span class="sub" style="font-family:var(--mono)">Against: ${noteHtml(r.against, r.againstLinks, ctx)}</span>` : "";
  const more = rest || against ? html`<details class="more"><summary class="sub">Details for checking</summary>${rest ? html`<span class="sub">${rest}</span>` : ""}${against}</details>` : "";
  return html`${first ? html`<span class="sub">How you'll know: ${first}</span>` : ""}${more}`;
}
/** The proof column for one requirement: the author's verdict as written, and whether it can be counted. */
function proofCell(r, ctx, proofFile) {
  // A verdict is the author's, shown as recorded and linked to its PROOF section; Studio can't check revision binding.
  const rec = (w, k = "ok") => (proofFile ? html`<a class="chip ${k}" href="${ctx.href({ file: proofFile }) + "?anchor=" + encodeURIComponent(r.id.toLowerCase())}" title="Open the proof">${w}</a>` : chip(w, k));
  const ev = r.evidence?.length ? html`<span class="sub" style="margin-top:4px">${joined(r.evidence.map((e) => evidenceHtml(e, ctx)), " · ")}</span>` : "";
  const how = r.how ? html`<span class="sub">${noteHtml(r.how, r.howLinks, ctx)}</span>` : "";   // Against sits behind the row's More (moreHtml)
  // A supporting link that can't be opened keeps the
  // recorded verdict and adds one quiet amber line; the evidence list (each link, the missing ones marked) opens under it.
  const n = r.unreachable?.length ?? 0;
  const evGap = n ? html`<span class="sub" style="color:var(--wait);margin-top:4px">${n === 1 ? "1 linked file can't be opened." : `${n} linked files can't be opened.`}</span><details class="more"><summary class="sub">Open the evidence list</summary>${ev}</details>` : ev;
  // After the recognised fields, verbatim, in the order recorded (escaped),
  // under 'Also in the record'.
  // An anomalous section already shows its whole raw source.
  // Prose, one line per recorded line, its inline Markdown drawn (inlineHtml); no longer a mono block.
  const asw = r.asWritten?.length && !r.anomaly ? html`<span class="lab" style="display:block;margin-top:6px">Also in the record</span>${r.asWritten.map((l) => html`<span class="sub" style="white-space:pre-wrap">${inlineHtml(l, r.asWrittenLinks, ctx)}</span>`)}` : "";
  return html`${proofVerdict(r, { rec, ev, evGap, how })}${asw}`;
}
function proofVerdict(r, { rec, ev, evGap, how }) {
  switch (r.status) {
    case "not-yet": return r.noSection ? html`${chip("Not yet", "wait")}<span class="sub">Not yet recorded · no proof section</span>` : html`${chip("Not yet", "wait")}${ev}${how}`;
    case "proven": return html`${rec("Proven")}${evGap}${how}`;
    case "changed-proven": return html`${chip("Changed")} ${rec("Now: Proven")}${evGap}${how}`;
    case "changed-not-yet": return html`${chip("Changed")} ${chip("Now: Not yet", "wait")}${r.now ? "" : html`<span class="sub">Not yet recorded</span>`}${ev}${how}`;
    case "dropped": return html`${chip("Dropped")}${how}`;
    case "incomplete": return html`${r.verdict === "Changed" ? html`${chip("Changed")} ${chip("Now: Proven")}` : chip("Proven")}<span class="sub" style="color:var(--ink)">${!(r.linked ?? r.evidence?.some((e) => e.kind !== "text")) ? "Proven, no evidence linked" : "Proven, but how it proves it isn't written"} · not counted</span>${ev}${how}`;
    // The anomaly rule: the section exactly as written (raw, escaped), not a reading of it.
    default: return html`${chip("Not known")}<span class="sub" style="color:var(--ink)">${r.why ?? ""}</span>${r.anomaly && r.raw ? html`<pre class="wk-raw">${r.raw}</pre>` : html`${r.verdictRaw ? html`<span class="sub">The proof says: ${r.verdictRaw}</span>` : ""}${ev}${how}`}`;
  }
}
// Resolve the citation as far as Studio can and show it with the readable record. Studio never decides that
// a record establishes agreement (an answer or a closure alone doesn't), so the plan reads as the author cites it, "not verified" whenever
// the source can't be read or is an unanswered decision.
// A cited direction or decision is shown neutrally as what the plan came from, with its actual
// question and answer when Core recorded them. It's never a verdict: only a readable selected plan lock would say Plan agreed.
function basisHtml(b, ctx) {
  if (!b) return "No plan basis recorded";
  const scope = b.appliesTo ? ` (applies to ${b.appliesTo})` : "";
  if (b.item?.title) {
    const facts = b.item.qa ? ` · ${b.item.qa}` : b.item.decision && !b.item.answered ? " · not answered yet" : "";
    // The cited item's title is the link; the raw citation is a tooltip.
    return html`Planned from: <a class="or-link" href="${ctx.href({ item: b.item.id })}" title="${b.record}">${titleHtml(b.item.title)}</a>${facts}${scope}`;
  }
  // Any pointer (an item id, a reference, a file path) Studio couldn't resolve or read.
  if (b.item || b.unreadable) return `The plan's basis can't be read: ${b.record ?? ""}`;
  if (b.file) return html`Planned from: <a class="or-link" href="${ctx.href({ file: b.file })}">${b.record}</a>${scope}`;
  if (b.url) return html`Planned from: <a class="or-link" href="${b.url}" target="_blank" rel="noopener noreferrer">${b.record}</a>${scope}`;
  return `Planned from: ${b.record ?? ""}${scope}`;
}
function stageNote(st, s = {}) {
  if (!st) return "";
  // Deferred, with the Result's own first sentence; work started anyway shows both facts.
  if (st.key === "deferred") return "";   // deferredHtml: its reason is a link
  // With no open item (all work closed), the conflict line has no count to give; the stage words already say 'marked deferred'.
  if (st.deferredConflict && (s.openWork ?? []).length) { const n = s.openWork.length; return `Marked deferred, but work has started: ${n} open item${n === 1 ? "" : "s"}.`; }
  if (st.key === "unknown") return st.why;
  if (st.key === "build") return `Open work: ${Object.entries(st.states ?? {}).map(([k, n]) => `${n} ${STATE[k] ?? k}`).join(", ")}.`;
  // The review item's actual state, so a requested review isn't described as running.
  if (st.key === "review") return `In review: ${st.reviews.map((x, _, all) => `${namedWords(x.assignee, namesFor(all.map((y) => y.assignee)))} (${x.gates.join(", ")}, ${STATE[x.state] ?? x.state ?? "state not stated"})`).join("; ")}${st.alsoBuilding ? `; ${st.alsoBuilding} other open item${st.alsoBuilding === 1 ? "" : "s"}` : ""}.`;
  if (st.key === "prove") return st.owed?.length ? `Proof still owed for ${st.owed.join(", ")}.` : "";
  return "";
}

// An ended mission's neutral banner; 'Recorded <date>' only from its recorded date; open work under it shows both facts.
export const endedWord = (w) => ({ rejected: "Rejected", superseded: "Superseded", retired: "Retired", closed: "Closed" })[w] ?? "Closed";
export function endedBanner(e) {
  if (!e) return "";
  const at = e.at ? new Date(`${e.at}T00:00:00Z`) : null;
  const when = at && !Number.isNaN(at.getTime()) ? ` Recorded ${at.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" })}.` : "";
  const open = e.open > 0 ? html`<p class="sub" role="note">This mission is recorded as ${e.conflicts ? "ended" : e.word}, but ${e.open} item${e.open === 1 ? " is" : "s are"} still open.</p>` : "";
  if (e.conflicts) return html`<div class="card" role="note" style="padding:12px 16px;margin-bottom:12px"><b style="font-weight:500">This mission is recorded as ended, but its records disagree on how:</b><ul class="outl">${e.conflicts.map((r) => html`<li>${r.source} ${r.field}: ${r.value}</li>`)}</ul></div>${open}`;
  return html`<div class="card" role="note" style="padding:12px 16px;margin-bottom:12px"><b style="font-weight:500">This mission was ${e.word}.</b>${when}</div>${open}`;
}
/** 'Deferred: <the Result's first sentence>', linked to the full Result; a Result that
 * already starts with 'Deferred:' shows it once. No Result sentence: the chip alone. */
export function deferredHtml(s, ctx) {
  // A Result that starts 'Deferred behind …' (no colon) doubled the word too; a bare leading 'Deferred' goes as well.
  const first = String(s.result?.[0] ?? "").replace(/^\s*[*_]*\s*deferred\b\s*[*_]*\s*[:–—-]?\s*[*_]*\s*/i, "").replace(/^[.!?\s]+/, "").split(/(?<=[.!?])\s/)[0].trim();
  if (!/[\p{L}\p{N}]/u.test(first)) return "";   // nothing left but punctuation ('Deferred.'): the chip alone
  return html`<p class="sub" role="note">Deferred: ${s.proofFile ? html`<a class="or-link" href="${ctx.href({ file: s.proofFile }) + "?anchor=result"}" title="Open the full Result">${first}</a>` : first}</p>`;
}
// After any anomaly reason, one plain line naming who fixes it (the team fixes records, not the person). Text only.
export const askLead = (ctx) => html`<p class="sub" role="note">Ask ${ctx.lead ? ctx.lead.split("@")[0] : "your lead"} to fix the slice's records.</p>`;
/** The slice page above its items table: where it is, open work, after, plan and proof, out of scope, result, history. */
/** The words for a slice as OpenRig projects it (INTENT -> PLAN -> DELIVERED). */
export const SCOPE_WORDS = Object.freeze({
  proven: (/** @type {number} */ p, /** @type {number} */ t) => (t ? `${p} of ${t} proven` : "nothing promised yet"),
});
/** The seat a step waits on (a blocker written as a seat, pod-seat@rig), for the page's names; "" for any other wait. @param {unknown} v */
const seatWait = (v) => { const b = blockerOf(v), w = String(b?.words ?? "").trim(); return b && b.kind !== "item" && /^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+$/.test(w) ? w : ""; };
/** A slice page's names: its owner, who its next step waits on and its open work's agents. @param {any} s */
export const sliceNames = (s) => namesFor([s?.run?.owner, s?.run?.next?.who, seatWait(s?.run?.next?.blockedOn), ...(s?.openWork ?? []).map((/** @type {any} */ o) => o.assignee)]);
export function slicePage(d, ctx) {
  const s = d.slice, m = d.mission, named = sliceNames(s);
  const k = s.stage?.key;
  const steps = LOOP.filter(([x]) => x !== "review" || s.reviewLinked || k === "review");   // Hide only when no review assignment was linked
  const at = steps.findIndex(([x]) => x === k);
  const note = stageNote(s.stage, s);
  const loop = s.proposed ? html`<div class="loop" aria-label="Where it is"><span class="chip">Proposed</span></div><p class="sub">${proposedWords(s.proposed)}${s.proposed.open ? ` ${proposedOpen(s.proposed)}` : ""}</p>${
      ctx.lead ? html`<p><a class="btn ghost sm" href="${askHref(ctx, s)}">${askToPlan(ctx)}</a></p>` : html`<p class="sub">${askToPlan(ctx)}</p>`}`
    : k === "deferred" ? html`<div class="loop" aria-label="Where it is"><span class="chip">Deferred</span></div>`
    : k === "unknown" || !s.stage ? html`<div class="loop" aria-label="Where it is"><span class="nw" aria-current="step">Not known</span></div>`
    : html`<div class="loop" aria-label="Where it is">${steps.map(([x, w], i) => html`<span class="${i < at || k === "done" ? "dn" : i === at ? "nw" : ""}" aria-current=${i === at ? "step" : nothing}>${i < at || k === "done" ? "✓ " : ""}${w}</span>`)}</div>`;
  const shown = (s.openWork ?? []).slice(0, 5), shownKeys = uniqKeys(shown, (o) => o.id);
  const open = (s.openWork ?? []).length ? html`<div class="nextl"><span class="lab">Open work</span><span>${repeat(shown, (o, i) => shownKeys[i], (o, i) => html`${i ? html`<br>` : ""}${whoHtml(o.assignee, named)}: <a class="or-link" href="${ctx.href({ item: o.id })}" style="font-size:14px;line-height:20px">${o.title ? titleHtml(o.title) : "(no summary)"}</a> <span class="sub" style="display:inline">${STATE[o.state] ?? o.state ?? ""}</span>`)}${s.openWork.length > 5 ? html`<br><span class="sub" style="display:inline">and ${s.openWork.length - 5} more below</span>` : ""}</span></div>` : "";
  const after = s.depsConflict ? html`<div class="nextl"><span class="lab">After</span><span class="sub" style="display:inline">Order recorded two ways: slice.yaml says ${s.depsConflict.yaml.join(", ") || "none"}; SPEC says ${s.depsConflict.spec.join(", ") || "none"}.</span></div>`
    : s.deps?.length ? html`<div class="nextl"><span class="lab">After</span>${joined(s.deps.map((x) => (x.key ? html`<a class="lnk row" style="gap:4px;font-size:14px;line-height:20px" href="${missionHref(ctx, m, { slice: x.key })}">${gi("slice")}${x.title ?? x.key}</a>` : html`<span>${x.ref}${x.ambiguous ? "" : html`<span class="sub" style="display:inline">, which isn't in this mission</span>`}</span>`)), " ")}<span class="sub" style="display:inline">from ${s.depsSource}</span></div>` : "";
  const rows = s.rows ?? [], rowKeys = uniqKeys(rows, (r) => r.id);
  const reqs = s.specWhy ? html`<p class="muted">${s.specWhy === "missing" ? "This slice has no plan yet." : `This slice's plan can't be read (${s.specWhy}).`}</p>`
    : !rows.length ? html`<div class="card" style="padding:12px 16px"><p class="sub">Requirements aren't numbered yet.</p>${s.requirementsRaw ? html`<pre class="wk-raw">${s.requirementsRaw}</pre>` : ""}</div>`
    : html`<div class="card tblw"><table class="tbl reqt"><thead><tr><th>What you get</th><th>Proof</th></tr></thead><tbody>${repeat(rows, (r, i) => rowKeys[i], (r) => {
      const promise = r.status === "dropped" ? html`<s style="color:var(--muted)">${r.text}</s>` : r.text;
      return html`<tr id="${r.id}"><td><span class="row" style="gap:12px;flex-wrap:nowrap;align-items:flex-start"><span class="rid">${r.id}</span><span>${promise}${knowHtml(r, ctx)}${changeHtml(r.change, r, ctx)}${(r.howChanges ?? []).map((h) => changeHtml(h, {}, ctx))}</span></span></td><td>${proofCell(r, ctx, s.proofFile)}</td></tr>`;
    })}</tbody></table></div>`;
  const extra = (s.extra ?? []).length ? html`<p class="sub" role="note">Proof for a requirement not in the plan: ${s.extra.join(", ")}</p>` : "";
  const problemLines = (s.problems ?? []).map((p) => html`<p class="sub" role="note">${p}</p>`);
  const problems = html`${problemLines}${(s.anomalies ?? []).map((a) => html`<p class="sub" role="note">${a.why}</p>${a.source ? html`<pre class="wk-raw">${a.source}</pre>` : ""}`)}`;
  const proofNote = s.proofWhy && !s.specWhy ? html`<p class="sub" role="note">${s.proofWhy === "missing" ? "No proof written yet." : `The proof can't be read (${s.proofWhy}).`}</p>` : "";
  const files = [fileLink(ctx, s.specFile, "SPEC"), fileLink(ctx, s.proofFile, "PROOF"), fileLink(ctx, s.progressFile, "History")].filter(Boolean);
  const endedNote = m.ended ? endedBanner({ ...m.ended, open: 0 }) : "";   // A slice of an ended mission keeps its own records, under the banner
  const crumb = html`<div class="crumb2 wk-crumb"><a class="row" style="gap:5px" href="${missionHref(ctx, m)}">${gi("mission")}<span>${plainTitle(m.title) || m.id}</span></a><span aria-hidden="true">/</span><b style="color:var(--ink);font-weight:500" class="row">${gi("slice")}<span>${sliceName(s.title)}</span></b></div>`;
  const buttons = html`<span class="row" style="gap:8px">${s.folder ? html`<a class="btn ghost sm" href="${ctx.href({ file: s.folder })}">Open its folder</a>` : ""}</span>`;
  // A proposal needs no promises, proof or plan basis yet, so one without numbered requirements reads calmly as a
  // proposal (who, why, the ask, its real open work, its files), never 'Requirements aren't numbered' or missing-plan warnings.
  if (s.proposed) {   // Proposal precedence even with drafted R ids; they stay readable, never as owed proof
    // The drafted Observable stays readable, same words as a planned slice
    const asWritten = rows.length ? html`<h3 class="h3s">As written</h3><ul class="outl">${repeat(rows, (r, i) => rowKeys[i], (r) => html`<li><span class="rid">${r.id}</span> ${r.text}${knowHtml(r)}</li>`)}</ul>` : "";
    return html`${crumb}${endedNote}<div class="row sb"><div><span class="lab">Slice</span><h2 class="t" style="margin-top:4px">${s.title}</h2>${tourLine(s)}${s.intent ? html`<p class="intent">${s.intent}</p>` : ""}</div>${buttons}</div>${
      startedFrom(s.planBasis, ctx)}${loop}${open}${after}${asWritten}${extra}${problemLines}<h3 class="h3s">The work</h3>`;
  }
  // A slice OpenRig projects (Core's scopes view: its SPEC's Intent, Mini-requirements and Proof contract) reads as INTENT -> PLAN ->
  // DELIVERED, each promised item paired with the proof dropped for it or "Not yet", then where it is now (PROGRESS's current state).
  const sc = s.scope?.detail;
  if (isProjected(s)) return projectedSlice(d, ctx, { crumb, endedNote, buttons, after, named });
  if (s.notes) {
    // A plain Notes chip, title, purpose, when it last changed, its files, its result and its work.
    // No stage strip, proven count or not-recorded lines. Unnumbered requirements stay readable, as written and not tracked.
    const n = s.notes, r = n.result, href = r ? ctx.href({ file: r.file }) + (r.anchor ? "?anchor=" + encodeURIComponent(r.anchor) : "") : "";
    const upd = ago(n.updated);
    const list = Array.isArray(n.files) && n.files.length ? html`<h3 class="h3s">Files</h3><p class="row" style="gap:6px 14px;flex-wrap:wrap">${n.files.map((f) => fileLink(ctx, f.file, f.name))}${n.filesBounded && s.folder ? html`<a class="lnk" href="${ctx.href({ file: s.folder })}">More in its folder →</a>` : ""}</p>` : "";
    // A recorded result leads, before the files, so a delivered older slice answers 'did it get done' in one click.
    const result = r ? html`<p>Result: <a class="or-link" href="${href}">${r.anchor ? "PROOF · Result" : r.file.path.split("/").pop()}</a></p>` : "";
    return html`${crumb}${endedNote}<div class="row sb"><div><span class="chip">Notes</span><h2 class="t" style="margin-top:6px">${s.title}</h2>${tourLine(s)}${s.intent ? html`<p class="intent">${s.intent}</p>` : ""}${upd ? html`<p class="sub">Updated ${upd}</p>` : ""}</div>${buttons}</div>${
      startedFrom(s.planBasis, ctx)}${result}${list}${n.asWritten ? html`<h3 class="h3s">As written</h3><pre class="wk-raw">${n.asWritten}</pre>` : ""}${extra}${problemLines
      }<p class="sub">Studio doesn't track promises in this slice. Its plans and results are in its files.</p><h3 class="h3s">The work</h3>`;
  }
  // 'Started from' sits under the title and purpose, above the stage strip.
  // The proven count is its own line under the stage bar, not the end of the Planned-from line;
  // the build stage's 'Open work: …' sentence isn't repeated when the labelled Open work list below says it.
  const noteLine = note && !(k === "build" && open && !s.stage?.deferredConflict) ? html`<p class="sub" role="note">${note}</p>` : "";
  const scope = s.specWhy ? "" : s.outOfScope?.length ? html`<div><span class="lab">Not in this slice</span><ul class="outl">${s.outOfScope.map((x) => html`<li>${x}</li>`)}</ul></div>` : html`<p class="sub">Out of scope not recorded</p>`;
  const result = s.result?.length ? html`<h3 class="h3s">Result</h3><ul class="outl">${(s.resultLinks ?? s.result.map((x) => ({ kind: "text", label: x }))).map((x) => html`<li>${evidenceHtml(x, ctx)}</li>`)}</ul>` : "";
  return html`${crumb}${endedNote}<div class="row sb"><div><span class="lab">Slice</span><h2 class="t" style="margin-top:4px">${s.title}</h2>${tourLine(s)}<p class="intent">${s.intent ? s.intent : html`<span class="sub" style="display:inline">No intent written</span>`}</p></div>${buttons}</div>${
    startedFrom(s.planBasis, ctx)}${loop}${rows.length ? html`<p class="sub">${countWords(s)}</p>` : ""}${s.unlabelled ? html`<p class="sub" role="note" style="font-size:12px">${unlabelledWords(s.unlabelled)}</p>` : ""}${noteLine}${k === "deferred" ? deferredHtml(s, ctx) : ""}${open}${after
    }<div class="row sb"><h3 class="h3s">Plan and proof</h3><span class="sub" style="margin-top:12px">${basisHtml(s.planBasis, ctx)}</span></div>${rows.length ? html`<p class="sub">Verdicts as the team recorded them.</p>` : ""}${
    problems}${s.anomalous ? askLead(ctx) : ""}${reqs}${extra}${proofNote}${scope}${result
    }<p class="sub">${files.length ? html`Its files: ${joined(files, " · ")}` : ""}${s.progressFile ? "" : `${files.length ? " · " : ""}No history recorded`}</p><h3 class="h3s">The work</h3>`;
}

/** A space is ongoing. What it's for, what needs you, what happened lately, its slices, its files and
 *  who's here. No phase bar, stage words or proof counts for the space itself; a slice with numbered promises keeps its own words. */
// A mission with NO recorded shape gets the same calm page, labelled 'Mission', without 'no finish line' and with its
// slices drawn as the top-down map (so its recorded dependencies stay), and no release frame nobody recorded. kind: 'space' | 'mission'.
// A mission whose SPEC.md is there but can't be read says so on its page, with the reason and its
// folder one click away (the folder name stands in for the title). An absent SPEC keeps the plain folder-name fallback. Nothing is inferred.
// The slice's '…can't be read: <reason>' form, the reader's reason as a plain clause.
const SPEC_WHY = { unreadable: "it couldn't be opened", "too large to read here": "it's too large to read here" };
export const missionIntent = (m, ctx) => html`${tourLine(m)}${m.intent ? html`<p class="intent">${m.intent}</p>`
  : m.specWhy ? html`<p class="sub" role="note">This mission's SPEC.md can't be read: ${SPEC_WHY[m.specWhy] ?? m.specWhy}. Its title and purpose aren't shown.${m.folder ? html` <a class="lnk" href="${ctx.href({ file: m.folder })}">Open its folder →</a>` : ""}</p>` : ""}`;
// table(items, ctx, opts) draws the Work table (view.mjs) and returns a template.
/** A mission page's one set of names: its asks and work (listNames), its slices' owners and who their next steps wait on, and its loose
 *  work, so its table, slice table, Needs you, Who's here and "Not in a slice" read one agent the same. @param {any} d @param {any[]} items */
export const missionNames = (d, items = []) => namesFor([...items.flatMap((i) => [i?.from, i?.asker, i?.assignee, i?.handedTo, i?.ask?.recorded?.by, i?.closer?.actor]),
  ...(d?.slices ?? []).flatMap((/** @type {any} */ s) => [s?.run?.owner, s?.run?.next?.who, seatWait(s?.run?.next?.blockedOn)]),
  ...(d?.mission?.execution?.waves ?? []).flatMap((/** @type {any} */ w) => w?.slices ?? []).flatMap((/** @type {any} */ e) => e?.ownerSeats ?? []), ...(d?.notInSlice ?? []).map((/** @type {any} */ i) => i?.assignee)]);
/** @param {any} d @param {any} ctx @param {{ table?: Function, items?: any[], kind?: string }} [opts] */
export function spacePage(d, ctx, { table, items = [], kind = "space" } = {}) {
  const m = d.mission, all = d.slices ?? [], slices = all.filter((s) => !s.proposed), space = kind === "space", ended = !!m.ended;
  const byId = new Map(); for (const s of slices) for (const n of s.needsYou ?? []) byId.set(n.id, n);
  const open = items.filter((i) => i.open && i.assignee?.kind === "you" && !i.fyi);
  for (const i of open) if (!byId.has(i.id)) byId.set(i.id, { id: i.id, title: i.title, reference: i.reference ?? null, from: i.from ?? null });
  for (const i of items) if (byId.has(i.id) && i.from) byId.set(i.id, { ...byId.get(i.id), from: i.from });
  const needs = [...byId.values()];
  // A space's proposals stay visible as dashed cards (outside any totals, their real open work said); under an ended
  // space every card reads 'Not continued' (history, not live work), its records one click away.
  const card = (s) => {
    if (s.proposed && !ended) return html`<a class="rel propd" href="${ctx.lead ? askHref(ctx, s) : missionHref(ctx, m, { slice: s.key })}"><span class="row" style="gap:8px;flex-wrap:nowrap">${gi("slice")}<b>${s.title}</b></span><span class="sub">${proposedWords(s.proposed, s.intent)}</span>${s.proposed.open ? html`<span class="sub">${proposedOpen(s.proposed)}</span>` : ""}<span class="sub">${askToPlan(ctx)}</span></a>`;
    const line = ended ? "Not continued" : s.notes ? `Notes${s.notes.updated && ago(s.notes.updated) ? ` · updated ${ago(s.notes.updated)}` : ""}` : s.specWhy ? planWhy(s) : [stageWords(s), countWords(s, { short: true })].filter(Boolean).join(" · ");
    return html`<a class="rel" href="${missionHref(ctx, m, { slice: s.key })}"><span class="row" style="gap:8px;flex-wrap:nowrap">${gi("slice")}<b>${s.title}</b></span><span class="sub">${line}</span>${s.unlabelled && !ended ? html`<span class="sub">${olderUnlabelled(s.unlabelled)}</span>` : ""}</a>`;
  };
  const cardKeys = uniqKeys(all, (s) => s.key);
  const who = new Map(); for (const i of items) if (i.assignee && i.assignee.kind !== "you") who.set(i.assignee.address ?? i.assignee.name ?? JSON.stringify(i.assignee), i.assignee);
  // The page's names (Live's one rule) over its asks and its work, so two askers with one short name read apart beside Live.
  const named = missionNames(d, [...needs, ...items]);
  const needsYou = needs.length ? html`<h3 class="h3s">Needs you</h3>${repeat(needs, (n) => n.id, (n) => html`<a class="reqref row" style="gap:8px" href="${ctx.href({ item: n.id })}"><span class="chip hot">Needs you</span><span><b style="font-weight:500">${n.title ? titleHtml(n.title) : n.id}</b><span class="sub">${[n.reference?.ref, n.from ? `from ${namedWords(n.from, named)}` : ""].filter(Boolean).join(" · ")}</span></span><span class="lnk">Open</span></a>`)}` : "";
  // A space with no recorded work says so once, without a caption (only when its work was read).
  const lately = space && !items.length && d.itemsKnown !== false ? (pairedNow(ctx) ? "" : html`<h3 class="h3s">Lately</h3><p class="sub">No work recorded in this space yet.</p>`)
    : !items.length ? ""   // nothing recorded under the mission itself: no empty table
    : html`<h3 class="h3s">Lately</h3>${table ? table(items, ctx, { empty: pairedNow(ctx) ? "" : "Nothing here.", named }) : ""}<p class="sub">Everything recorded in this ${space ? "space" : "mission"}.</p>`;
  // When the mission's work couldn't be read, the table says so above it, so "Not known" reads as a read that failed, not as nothing.
  const unread = (d.slices ?? []).some((/** @type {any} */ s) => s.runUnknown) ? html`<p class="sub" role="note" data-work-unread>${d.itemsWhy || PLAN_WORDS.workUnread}</p>` : "";
  const sliceList = space ? (all.length ? html`<h3 class="h3s">Slices</h3><div class="relcards">${repeat(all, (s, i) => cardKeys[i], card)}</div>` : "") : html`${!d.lwVisual && missionUnstarted(d) ? teachNewMission() : executionHtml(d, ctx, named)}${d.lwAside ? "" : html`<h3 class="h3s">Slices</h3>${unread}${sliceTable(d, ctx, named)}`}${driftHtml(d, ctx, named)}`;
  const fileList = Array.isArray(m.files) && m.files.length ? filesHtml(m, ctx) : "";
  const here = who.size ? html`<h3 class="h3s">Who's here</h3><p class="row" style="gap:6px 10px;flex-wrap:wrap">${[...who.values()].map((a) => whoHtml(a, named))}</p>` : "";
  return html`${space ? endedBanner(m.ended) : ""}<div class="row sb"><div><span class="lab">${space ? "Space" : "Mission"}</span><h2 class="t" style="margin-top:4px">${plainTitle(m.title) || m.id}</h2>${missionIntent(m, ctx)}${space && !ended ? html`<p class="sub">Ongoing work: no finish line.</p>` : ""}</div><span class="row" style="gap:8px">${m.folder ? html`<a class="btn ghost sm" href="${ctx.href({ file: m.folder })}">Open its folder</a>` : ""}</span></div>${d.lwUnder ? html`<div data-lw-under></div>` : ""}${
    space && m.shape?.statusWords === "Shipped" ? html`<p>${chip("Shipped")}</p>` : ""}${needsYou}${space ? html`${lately}${sliceList}` : html`${sliceList}${lately}`}${fileList}${here}`;
}

/** Where a slice is, in one word: proven when every promised item has its proof; otherwise from its open work (stuck, in review, being
 *  built) or Planned; a slice Studio reads by its own R-numbered plan keeps that stage's words. */
export function whereWords(s) {
  // Live's replay (live-work.mjs missionAt): where the log puts the slice then. A slice the log has nothing for yet ("unknown") is Not known,
  // never Planned.
  if (s.past) return /** @type {Record<string, string>} */ ({ planned: "Planned", building: "Building", review: "In review", qa: "In QA", proven: "Proven" })[s.past] ?? "Not known";
  const sc = s.scope, r = s.run;
  // A changed promise whose proof may not apply is Changed, even when Core's pairing is complete.
  if (sc && sc.total && sc.paired === sc.total) return proofChanged(s) ? "Changed" : "Proven";
  // Core has no proof contract for it (0 of 0, a legacy slice) and Studio's own plan-and-proof read has every requirement proven: Proven, not
  // "Awaiting proof". A contract Core does count still decides.
  if (sc && !sc.total && s.stage?.key === "done") return proofChanged(s) ? "Changed" : "Proven";
  if (r?.stuck) return "Stuck";
  if (!sc && s.stage?.key && s.stage.key !== "unknown") return stageWords(s);
  // Its work wasn't read (the host's runUnknown): where it is isn't known. Never "Planned" or "Paused" from an empty list.
  if (s.runUnknown) return "Not known";
  if (r?.open) return s.reviewLinked ? "In review" : "Building";
  // Its work closed as done and its proof isn't recorded yet: finished work waiting on proof, never "Paused".
  if (r?.awaitingProof) return "Awaiting proof";
  return r?.noOne ? "Paused" : "Planned";   // moved, then went quiet with nothing open: the drift, beside "No one on this"
}
/** The step board's column for a slice (the mission page, and Live's structure): each slice where its records put it, never a guess.
 *  Proven: every promised item has its proof (Core). In QA: its open work waits at a QA gate (qaLinked), or its work closed as done and its
 *  proof isn't recorded yet (Awaiting proof). In review: at a review gate (reviewLinked), or Studio's stage says review. Building: open work,
 *  or it moved and went quiet (Paused), or Core's execution view names its owners. Planned: nothing open, nothing proven.
 *  -> "proven" | "qa" | "review" | "building" | "planned". owners: Core's execution view's owners for it, when the caller has that view. */
export function sliceStep(sl, { owners = null } = {}) {
  if (sl.past) return sl.past;
  const w = whereWords(sl);
  // A review that's stuck is still a review: it stays In review, marked stuck there.
  // Changed: its work is done and its proof needs another look, so it waits at QA beside Awaiting proof.
  return w === "Proven" ? "proven" : sl.qaLinked || w === "Awaiting proof" || w === "Changed" ? "qa" : w === "In review" || (w === "Stuck" && sl.run?.open && sl.reviewLinked) || sl.stage?.key === "review" ? "review"
    : w === "Building" || w === "Stuck" || w === "Paused" || sl.run?.open || owners?.length ? "building" : "planned";
}
/** Since when a slice has been in its step (Live's board), from the records that set it (server lib/scope-read.mjs runOf's since): In review
 *  and In QA from their gate's open item, In QA after finishing from its last finished item, Building from its open build work. Proven and
 *  Planned have no recorded start here: null, never a guess. */
export function sliceStepSince(sl, step = sliceStep(sl)) {
  const s = sl.run?.since ?? {};
  return step === "review" ? s.review ?? null : step === "qa" ? s.qa ?? s.finished ?? null : step === "building" ? s.building ?? null : null;
}
/** Closed and declared-done slices fold away under the board. closedDirs: the mission's closed slice folders, when known. */
export const sliceClosed = (sl, closedDirs = null) => !!closedDirs?.has?.(sl.key) || /close|ship|^done$/i.test(String(sl.scope?.status ?? ""));
/** A slice that moved and went quiet with nothing open and no one on it isn't building: it leaves the board for one line under it, said as
 *  the drift it is, unless Core's view still names an owner for it. */
export const slicePaused = (sl, { owners = null } = {}) => whereWords(sl) === "Paused" && !sl.run?.open && !owners?.length;
/** A slice whose work wasn't read (runUnknown) has no step to stand in: it reads in one line under the board, "not known yet", unless its
 *  records place it (proven, at QA, in review) or Core's view names its owners. */
export const sliceUnread = (sl, { owners = null } = {}) => !!sl.runUnknown && whereWords(sl) === "Not known" && !sl.qaLinked && sl.stage?.key !== "review" && !owners?.length;
/** The order a mission's slices read in: stuck or needing you first, then moving, then not started, then proven last. */
export const sliceRank = (/** @type {any} */ s) => {
  const w = whereWords(s);
  return s.run?.stuck || s.run?.needsYou ? 0 : w === "Proven" || w === "Done" ? 3 : s.run?.open ? 1 : 2;
};
/** The slice table's proof column in a person's words: its heading "Proven", taught once in the heading's title; each slice "Proven" (every
 *  promise has its proof), "Changed" (its words changed, so its proof can't count yet) or "Not yet", never a count, "unknown" or a blank. */
export const PROVEN_WORDS = Object.freeze({
  head: "Proven", teach: "Proven: every promise this slice makes has its proof. Changed: its words changed, so its proof needs another look.",
  proven: "Proven", changed: "Changed", notYet: "Not yet",
  of: (/** @type {any} */ s) => {
    // Changed first: after a what-change, the recorded verdicts can all still say Proven while their applicability to the new wording is
    // unknown. That's Studio's own reading (planproof's derive, spread onto the slice): counts.applicabilityUnknown, and the stage's code
    // { key: "unknown", reason: "changed" }, never its sentence. Core's scope.stage is a string (the SPEC's own stage) and never says changed.
    if (proofChanged(s)) return PROVEN_WORDS.changed;
    // No proof contract in Core (0 of 0, an older slice) and Studio's own reading has every promise proven: Proven, as its Where says.
    if (s?.scope && !s.scope.total && s?.stage?.key === "done") return PROVEN_WORDS.proven;
    const c = s?.scope, total = c ? c.total : s?.total, done = c ? c.paired : s?.proven;
    if (Number.isFinite(total) && total > 0 && done === total) return PROVEN_WORDS.proven;
    return PROVEN_WORDS.notYet;
  },
});
/** A mission's slices as a table: slice | owner | where it is | next step and who it waits on | proof | last movement. Every name links. */
export function sliceTable(d, ctx, named = missionNames(d)) {
  const m = d.mission, slices = [...(d.slices ?? [])].filter((s) => !s.proposed).sort((a, b) => sliceRank(a) - sliceRank(b));
  if (!slices.length) return html`<p class="sub">No slices yet.</p>`;
  const proof = (/** @type {any} */ s) => PROVEN_WORDS.of(s);
  const owner = (/** @type {any} */ s) => (s.run?.owner?.kind === "agent" ? whoHtml(s.run.owner, named) : s.run?.owner?.name ? s.run.owner.name : s.run?.noOne ? html`<span class="wk-warnw">No one on this</span>` : html`<span class="muted">—</span>`);
  // The next step sits under the slice's name (at a laptop's width six columns crushed every cell): the item, then who it waits on.
  const next = (/** @type {any} */ s) => { const n = s.run?.next; if (!n) return "";
    const who = n.blockedOn ? html`waits on ${waitsHtml(n.blockedOn, ctx, named)}` : n.who ? html`waits on ${n.who.kind === "you" ? "you" : whoHtml(n.who, named)}` : "";
    return html`<span class="wk-snext" title=${String(n.title ?? "")}><span class="lab">Next</span> <a class="wk-snextl" href="${ctx.href({ item: n.id })}">${titleHtml(n.title)}</a>${who ? html` <span class="sub" style="display:inline">· ${who}</span>` : ""}</span>`; };
  const tone = (/** @type {string} */ w) => (w === "Stuck" ? "bad" : w === "Proven" ? "ok" : w === "Paused" || w === "Awaiting proof" || w === "Changed" ? "wait" : w === "Not known" ? "muted" : "");
  return html`<div class="card tblw wk-slicesw"><table class="tbl wk-slices"><thead><tr><th>Slice</th><th class="wk-c-where">Where</th><th class="wk-c-owner">Owner</th><th class="wk-c-proof" title=${PROVEN_WORDS.teach}>${PROVEN_WORDS.head}</th><th class="wk-c-moved">Moved</th></tr></thead><tbody>${
    repeat(slices, (s) => s.key, (s) => { const w = whereWords(s);
      return html`<tr data-slice=${s.key}><td><a class="lnk wk-sname" href="${missionHref(ctx, m, { slice: s.key })}">${sliceName(s.title)}</a>${
        s.intent ? html`<span class="sub wk-sintent">${s.intent}</span>` : ""}${next(s)}</td><td class=${`wk-c-where ${tone(w)}`}>${w}</td><td class="wk-c-owner">${owner(s)}</td><td class="wk-c-proof">${proof(s)}</td><td class="wk-c-moved">${ago(s.run?.last?.at) || html`<span class="muted">—</span>`}</td></tr>`; })}</tbody></table></div>`;
}
/** A mission with nothing started yet: no slices, or every one still Planned by its own records and none done or worked in Core's view.
 *  A slice whose work wasn't read isn't Planned, so a read that failed never reads as a new mission; nor does a mission whose work was read
 *  only in part (itemsKnown false: a slice's run then comes from the rows that could be read), nor one whose execution view Core couldn't
 *  supply (executionWhy, a paired machine's mission): unknown is never "not started", and its notice stays. */
export function missionUnstarted(d) {
  const slices = (d?.slices ?? []).filter((/** @type {any} */ s) => !s.proposed), x = d?.mission?.execution;
  if (!x && typeof d?.mission?.executionWhy === "string" && d.mission.executionWhy) return false;
  if (d?.itemsKnown === false) return false;
  if (slices.some((/** @type {any} */ s) => s.past)) return false;   // Live's replay of a past moment draws its own view
  if (x && (x.complete || x.now?.length)) return false;
  return slices.every((/** @type {any} */ s) => whereWords(s) === "Planned" && !sliceClosed(s));
}
/** The words for how the mission's work runs (Core's execution view, as the TUI says it). */
export const EXEC_WORDS = Object.freeze({
  head: "How the work runs", open: "In progress", complete: "Done", now: "Now", next: "Next", progress: "Progress",
  nowNone: "Nothing in progress right now.", closed: (/** @type {number} */ n) => `Closed (${n})`,
  paused: (/** @type {number} */ n) => `Paused, no one on ${n === 1 ? "it" : "them"}:`,
  unread: (/** @type {number} */ n) => `Where ${n === 1 ? "this slice is" : "these are"} isn't known yet (${n === 1 ? "its" : "their"} work wasn't read):`,
  // Only what's happening: a part with nothing in it drops out (a slice's own Proof cell says what isn't proven yet).
  progressLine: (/** @type {any} */ x) => [`${x.complete} of ${x.total} slices done`, x.working ? `${x.working} working` : "", x.waiting ? `${x.waiting} waiting` : ""].filter(Boolean).join(" · "),
  after: (/** @type {string[] | null} */ a) => (a === null ? "—" : a.length ? a.join(", ") : "nothing"),
});
/** How the mission's work runs, from Core's execution view (the host's lib/exec-view.mjs, the TUI's own reduction): the outcome line, Now /
 *  Next / Progress, then each wave (with its review model) and its slices in plan order (state, what holds it, owner, what it comes after),
 *  each a link to its slice. Closed slices fold away. What Core hasn't got recorded says so, never a guess. */
export function executionHtml(d, ctx, named = missionNames(d)) {
  const m = d.mission, x = m.execution ?? null, slices = (d.slices ?? []).filter((sl) => !sl.proposed);
  // Where Core's view can't be read here (a fleet Studio before Core's allowlist change), the host says why; the board still draws from the
  // slices' own records.
  const why = !x && typeof m.executionWhy === "string" && m.executionWhy ? html`<p class="sub" role="note">${m.executionWhy}</p>` : "";
  if (!x && !why && !slices.length) return "";
  const ex = new Map((x?.waves ?? []).flatMap((w) => w.slices).map((/** @type {any} */ e) => [e.dir, e]));
  const exOf = (/** @type {any} */ sl) => sl.past ? null : ex.get(sl.key) ?? [...ex.values()].find((e) => e.id && (e.id === sl.id)) ?? null;
  const closedDirs = new Set((x?.closed ?? []).map((/** @type {any} */ c) => c.dir));
  // What a slice comes after, by that slice's name ("After Prices on a phone", never "After M.3.1"): the execution view's depends_on names
  // a slice by its folder or its id. An exact folder first, then an id; a name only when exactly one slice is meant, else the reference
  // as written (two slices sharing an id is an ambiguity, never a guess at one of them).
  const one = (/** @type {any[]} */ xs) => (xs.length === 1 ? xs[0] : null);
  const sliceFor = (/** @type {string} */ ref) => {
    const all = d.slices ?? [], byKey = all.filter((k) => k.key === ref);
    if (byKey.length) return one(byKey);
    const byId = all.filter((k) => k.id === ref);
    if (byId.length) return one(byId);
    const entries = [...ex.values()], viaDir = entries.filter((v) => v.dir === ref), via = one(viaDir.length ? viaDir : entries.filter((v) => v.id === ref));
    if (!via) return null;
    const atDir = all.filter((k) => k.key === via.dir);
    return atDir.length ? one(atDir) : via.id ? one(all.filter((k) => k.id === via.id)) : null;
  };
  const afterName = (/** @type {string} */ ref) => { const sl = sliceFor(ref); return sl ? String(sliceName(sl.title ?? sl.key)) : ref; };
  const link = (/** @type {any} */ sl) => html`<a class="lnk" href="${missionHref(ctx, m, { slice: sl.key })}">${sliceName(sl.title ?? sl.key)}</a>`;
  const counts = (/** @type {any[]} */ xs) => { const t = new Map(); for (const s of xs) t.set(s.state, (t.get(s.state) ?? 0) + 1); return [...t].sort((a, b) => b[1] - a[1]).map(([w, n]) => `${n} ${w}`).join(", "); };
  const glance = x ? (() => { const pct = x.total ? Math.round((x.complete / x.total) * 100) : 0;
    // A slice by its name, never Core's dotted id ("OPR.99.0.1.1"): its folder's name in words when the slice isn't in this read.
    const nowLink = (/** @type {any} */ n) => { const sl = slices.find((k) => k.key === n.dir || (n.id && k.id === n.id)); return sl ? link(sl) : n.dir ? sliceName(n.dir) : "a slice"; };
    return html`<div class="wk-glance wk-xglance" role="list">
      <div role="listitem"><span class="lab">${EXEC_WORDS.progress}</span><span class="wk-bar" aria-hidden="true"><i style=${`width:${pct}%`}></i></span><span class="sub">${EXEC_WORDS.progressLine(x)}</span></div>
      <div role="listitem"><span class="lab">${EXEC_WORDS.now}</span>${x.now.length ? html`<b>${x.now.length} slice${x.now.length === 1 ? "" : "s"} with work</b><span class="sub">${counts(x.now)}</span><span class="wk-xnow">${
        x.now.slice(0, 3).map((n) => html`<span title=${`${n.owners.join(", ") || "owner unknown"} · ${n.state}`}>${nowLink(n)}</span>`)}</span>` : html`<span class="sub">${EXEC_WORDS.nowNone}</span>`}</div>
      <div role="listitem"><span class="lab">${EXEC_WORDS.next}</span>${x.next ? html`<span>${nowLink(x.next)}</span>${x.next.words ? html`<span class="sub">${x.next.words}</span>` : ""}` : html`<span class="sub">${x.nextWhy}</span>`}</div>
    </div>`; })() : "";
  // The step board (a diagram helps a person follow how the work moves): each slice in the
  // column its records put it in, never a guess. Proven: every promised item has its proof (Core). In QA: its open work waits at a QA gate, or its work closed as done and its proof isn't recorded yet (Awaiting proof)
  // (qaLinked, when the host sends it). In review: at a review gate, or Studio's stage says review. Building: open work, or it moved and
  // went quiet (Paused). Planned: nothing open, nothing proven. Closed and declared-done slices fold away under the board.
  // A past moment (Live's replay, live-work.mjs missionAt): a slice stands where the log puts it then. Today's closure, pause and unread
  // state don't hide it, and one the log has nothing for yet is said under the board, not placed.
  const isClosed = (/** @type {any} */ sl) => !sl.past && sliceClosed(sl, closedDirs);
  const stepOf = (/** @type {any} */ sl) => sliceStep(sl, { owners: exOf(sl)?.owners });
  const isPaused = (/** @type {any} */ sl) => !sl.past && slicePaused(sl, { owners: exOf(sl)?.owners });
  const isUnread = (/** @type {any} */ sl) => !sl.past && sliceUnread(sl, { owners: exOf(sl)?.owners });
  const notYet = slices.filter((sl) => sl.past === "unknown");
  const live = slices.filter((sl) => sl.past !== "unknown" && !isClosed(sl) && !isPaused(sl) && !isUnread(sl)), shut = slices.filter(isClosed), paused = slices.filter((sl) => !isClosed(sl) && isPaused(sl));
  const unread = slices.filter((sl) => !isClosed(sl) && isUnread(sl));
  // The board's owners, one set (Live's one rule): two owners with one short name read apart across its cards.
  // A card's owners by their seats (Core's work rows), else the slice's recorded owner by its address, named with the mission's one set.
  const ownersOf = (/** @type {any} */ sl) => { const e = exOf(sl), o = sl.run?.owner;
    return (e?.ownerSeats?.length ? e.ownerSeats : e?.owners?.length ? e.owners : o?.address ? [o.address] : o?.name ? [o.name] : []).map(String); };
  const card = (/** @type {any} */ sl) => { const e = exOf(sl), w = whereWords(sl);
    // The TUI's word where it adds something (working, blocked, waiting, needs input); otherwise what the slice's own records say, so a card
    // in Building never reads "planned" (Core's lane view can lag the queue).
    const told = e && ["working", "blocked", "waiting", "needs input"].includes(e.state);
    const state = told ? e.state : sl.runUnknown ? PLAN_WORDS.notRead : w === "Stuck" ? "stuck" : w === "Paused" ? "paused" : sl.run?.open ? `${sl.run.open} open` : w.toLowerCase();
    const problem = told ? e.problem ?? null : null;
    // Stuck is the danger tone; held on someone (blocked, waiting, needs input, or needs you) amber; working green; paused quiet.
    const tone = w === "Stuck" ? "bad" : told && e.state !== "working" || sl.run?.needsYou ? "wait" : w === "Paused" ? "quiet" : told && e.state === "working" ? "ok" : "";
    const owners = ownersOf(sl);
    const after = Array.isArray(e?.after) && e.after.length ? e.after : null;
    return html`<div class=${`wk-bcard ${tone}`} data-step-slice=${sl.key}>
      <div class="wk-bname">${link(sl)}</div>
      <div class="wk-bstate" title=${problem ? `${state} · ${problem}` : state}>${told && e.mark ? html`<span aria-hidden="true">${e.mark}</span> ` : ""}${state}${problem ? html` · <span class="wk-xprob">${problem}</span>` : ""}</div>
      ${owners.length || (sl.run?.noOne && !sl.runUnknown) ? html`<div class="sub wk-bmeta" title=${owners.join(", ")}>${owners.length ? owners.map((o) => named(String(o))).join(", ") : html`<span class="wk-warnw">No one on this</span>`}</div>` : ""}
      ${after || e?.wave ? html`<div class="sub wk-bmeta">${after ? `After ${after.map(afterName).join(", ")}` : ""}${after && e?.wave ? " · " : ""}${e?.wave ? `Wave ${e.wave}` : ""}</div>` : ""}
      ${d.lwPieces ? html`<div class="wk-bpcs">${d.lwPieces(sl)}</div>` : ""}</div>`; };
  const steps = /** @type {[string, string][]} */ ([["planned", "Planned"], ["building", "Building"], ["review", "In review"], ["qa", "In QA"], ["proven", "Proven"]]);
  const by = new Map(steps.map(([k]) => [k, /** @type {any[]} */ ([])])); for (const sl of live) by.get(stepOf(sl))?.push(sl);
  const board = live.length ? html`<div class="wk-board" role="list" aria-label="Where each slice is">${steps.map(([k, words]) => { const xs = by.get(k) ?? [];
    return html`<div class=${`wk-bcol${xs.length ? "" : " empty"}`} role="listitem" data-step=${k}><div class="wk-bhead"><span class="lab">${words}</span><span class="wk-bcount">${xs.length}</span></div>${
      xs.length ? repeat(xs, (sl) => sl.key, card) : html`<div class="wk-bnone" aria-hidden="true"></div>`}</div>`; })}</div>` : "";
  return html`<section class="wk-exec" aria-label="${EXEC_WORDS.head}"><h3 class="h3s">${EXEC_WORDS.head}${x ? html` <span class="sub" style="display:inline;font-weight:400">· ${x.open ? EXEC_WORDS.open : EXEC_WORDS.complete} · ${x.total} slices</span>` : ""}</h3>
    ${why}${glance}${d.lwVisual ?? board}
    ${notYet.length ? html`<p class="sub" data-lw-unknown>Where ${notYet.length === 1 ? "1 slice" : `${notYet.length} slices`} stood at this moment isn't recorded, so ${notYet.length === 1 ? "it isn't" : "they aren't"} placed.</p>` : ""}
    ${unread.length ? html`<p class="sub wk-unreadline" data-unread-slices><span class="muted">${EXEC_WORDS.unread(unread.length)}</span> ${unread.map((sl, i) => html`${i ? ", " : ""}${link(sl)}`)}</p>` : ""}
    ${paused.length ? html`<p class="sub wk-paused" data-paused><span class="wk-warnw">${EXEC_WORDS.paused(paused.length)}</span> ${paused.map((sl, i) => html`${i ? ", " : ""}${link(sl)}`)}</p>` : ""}
    ${shut.length ? html`<details class="wk-done"><summary class="h3s">${EXEC_WORDS.closed(shut.length)}</summary><p>${shut.map((sl, i) => html`${i ? ", " : ""}${link(sl)}`)}</p></details>` : ""}
  </section>`;
}
/** A mission's documents, named for what they hold (A2's file contract): the cards a person opens first. */
const MISSION_DOCS = /** @type {Record<string, [string, string]>} */ ({ "SPEC.md": ["Spec", "What it's for, and what done looks like"], "NOTES.md": ["Notes", "What's top of mind, and each seat's notes"],
  "PROGRESS.md": ["Progress", "Where it stands, and what happened"], "README.md": ["Readme", "How it's laid out"] });
/** A mission's files (never a wall of file names): its own documents as cards, every other file under "All files (n)", each
 *  opening in the one drawer beside the page; its folder in Files. @param {any} m @param {any} ctx */
function filesHtml(m, ctx) {
  const peek = (/** @type {any} */ f) => (/** @type {MouseEvent} */ e) => peekDoc(e, f.file, ctx);
  const docs = m.files.filter((/** @type {any} */ f) => MISSION_DOCS[f.name]), rest = m.files.filter((/** @type {any} */ f) => !MISSION_DOCS[f.name]);
  const card = (/** @type {any} */ f) => { const [t, sub] = MISSION_DOCS[f.name]; return html`<a class="wk-fcard" href="${ctx.href({ file: f.file })}" data-doc-peek @click=${peek(f)}><b>${t}</b><span class="sub">${sub}</span></a>`; };
  return html`<h3 class="h3s">Files</h3>${docs.length ? html`<div class="wk-fcards">${docs.map(card)}</div>` : ""}${rest.length ? html`<details class="wk-allfiles"><summary class="lnk">All files (${rest.length}${m.filesBounded ? "+" : ""})</summary><ul class="wk-flist">${
    rest.map((/** @type {any} */ f) => html`<li><a class="lnk" href="${ctx.href({ file: f.file })}" data-doc-peek @click=${peek(f)} title=${f.name}>${f.name}</a></li>`)}</ul></details>` : ""}${
    m.folder ? html`<p class="sub"><a class="lnk" href="${ctx.href({ file: m.folder })}">Open its folder in Files →</a></p>` : ""}`;
}
/** Whether the slice page reads a slice as OpenRig projects it (Core's scopes view): one test for the page and its work table (index.mjs).
 *  @param {any} s */
export const isProjected = (s) => !!s?.scope?.detail && !(s.rows ?? []).length && !s.specWhy && !s.proposed;
/** What a row waits on (blocker.mjs waitParts), with another item as a link worded "another item", never its id. @param {unknown} v @param {any} ctx */
export function waitsParts(v, ctx, named = null) {
  const p = waitParts(v, named);
  return p?.item ? { ...p, head: html`<a class="wk-snextl" href="${ctx.href({ item: p.item })}">another item</a>` } : p;
}
/** The same, inline (the slice table's Next line): the kind of wait, the label on hover. @param {unknown} v @param {any} ctx */
export function waitsHtml(v, ctx, named = null) {
  const p = waitsParts(v, ctx, named);
  if (!p) return "";
  return p.note ? html`<span title=${p.note}>${p.head}</span>` : p.head;
}
/** A slice's title as its page says it: "Slice 08 — Work: …" reads "Work: …"; the number is the slice's place, not its name. */
const sliceName = (/** @type {unknown} */ t) => (typeof t === "string" ? t.replace(/^Slice\s+\d+[a-z]?\s*(?:—|–|:|-)\s*/i, "") || t : t);
/** A SPEC line's inline Markdown as the page shows it (the Plan printed **bold** markers): **bold**, __bold__,
 *  `code` and *emphasis* render; everything else is text (lit escapes it; no HTML from the SPEC ever reaches the page).
 *  @param {unknown} text */
export function inlineMd(text) {
  const s = String(text ?? ""), out = [];
  // A [link](target) reads as its words: its target is a path in the SPEC's folder, not an address on this page.
  const re = /(\*\*|__)(\S(?:[\s\S]*?\S)?)\1|`([^`\n]+)`|(?<![\w*])\*(\S(?:[^*\n]*?\S)?)\*(?![\w*])|\[([^\]\n]+)\]\([^)\s]*\)/g;
  let at = 0;
  for (const m of s.matchAll(re)) {
    if (m.index > at) out.push(s.slice(at, m.index));
    out.push(m[2] !== undefined ? html`<b>${inlineMd(m[2])}</b>` : m[3] !== undefined ? html`<code>${m[3]}</code>` : m[4] !== undefined ? html`<em>${m[4]}</em>` : inlineMd(m[5]));
    at = m.index + m[0].length;
  }
  if (at < s.length) out.push(s.slice(at));
  return out;
}
/** The words for a slice whose work couldn't be read. */
export const PLAN_WORDS = Object.freeze({ workUnread: "This mission's work couldn't be read just now, so who's on each slice and its open work aren't shown.", notRead: "work not read" });
/** The words the slice page adds. */
export const SLICE_WORDS = Object.freeze({
  where: "Where it is", proven: "Proven", open: "Open work", waits: "Waits on", nobody: "No one on this", nothingOpen: "Nothing open",
  more: "Show all", less: "Show less", files: "Its files", has: "Who has it",
  spec: ["Spec", "What it's for, and what done looks like"], progress: ["Progress", "Where it stands, and what happened"], proof: ["Proof", "What's proven, and how"],
});
/** A slice OpenRig projects (Core's scopes view), read in the order a person asks: where it is,
 *  who's on it and when it last moved; what it's for; at a glance its plan, what's proven, what's open and what it waits on; then PLAN,
 *  DELIVERED (each promise paired with its proof, or "Not yet") and NOW; its files as cards that open beside the page. The work under it
 *  follows (the page's table, index.mjs). @param {any} d @param {any} ctx @param {any} parts */
function projectedSlice(d, ctx, { crumb, endedNote, buttons, after, named = null }) {
  const s = d.slice, sc = s.scope.detail, r = s.run ?? null, where = whereWords(s);
  const tone = where === "Stuck" ? "bad" : where === "Proven" ? "ok" : r?.needsYou ? "hot" : where === "Paused" || where === "Awaiting proof" ? "wait" : "";
  const owner = r?.owner ? (r.owner.kind === "agent" ? whoHtml(r.owner, named) : r.owner.name) : null;
  const moved = ago(r?.last?.at);
  // What it waits on (a blocker, or a person), else who has it now (a working agent isn't something the slice waits on).
  const wp = r?.next?.blockedOn ? waitsParts(r.next.blockedOn, ctx, named) : null;
  const waits = wp?.head || (r?.next?.who?.kind === "you" ? "you" : null);
  const has = !waits && r?.next?.who ? whoHtml(r.next.who, named) : null;
  const meta = [html`<span class="chip ${tone}">${where}</span>`, owner ? html`<span>${owner}</span>` : r?.noOne ? html`<span class="wk-warnw">${SLICE_WORDS.nobody}</span>` : "",
    moved ? html`<span class="sub" style="display:inline">moved ${moved}</span>` : ""].filter(Boolean);
  const pct = sc.total ? Math.round((sc.paired / sc.total) * 100) : 0;
  const glance = html`<div class="wk-glance" role="list">
    <div role="listitem"><span class="lab">Plan</span><b>${sc.plan.length}</b><span class="sub">requirement${sc.plan.length === 1 ? "" : "s"}</span></div>
    <div role="listitem"><span class="lab">${SLICE_WORDS.proven}</span><b>${sc.paired} of ${sc.total}</b><span class="wk-bar" aria-hidden="true"><i style=${`width:${pct}%`}></i></span></div>
    <div role="listitem"><span class="lab">${SLICE_WORDS.open}</span><b>${r?.open ?? 0}</b><span class="sub">${r?.stuck ? `${r.stuck} stuck` : r?.needsYou ? `${r.needsYou} need${r.needsYou === 1 ? "s" : ""} you` : r?.open ? "moving" : SLICE_WORDS.nothingOpen}</span></div>
    <div role="listitem"><span class="lab">${has ? SLICE_WORDS.has : SLICE_WORDS.waits}</span><b class="wk-glance-w" title=${typeof waits === "string" ? waits : nothing}>${waits ?? has ?? "—"}</b>${wp?.note ? html`<span class="sub wk-glance-n" title=${wp.note}>${wp.note}</span>` : ""}</div></div>`;
  // Intent is the person's words: the SPEC's one-line intent first; Core's whole Intent section carries builders' READ FIRST notes and
  // paths, so it shows only when there's no line. Long: four lines, then "Show all" (a toggle kept in the page).
  const intent = s.intent || sc.intent;
  const long = String(intent ?? "").length > 300;   // about four lines at the page's measure; a short one shows whole, with no toggle
  const intentHtml = intent && !long ? html`<div class="wk-intent"><h3 class="h3s">Intent</h3><p class="intent">${inlineMd(intent)}</p></div>`
    : intent ? html`<div class="wk-intent" data-clamped><h3 class="h3s">Intent</h3><p class="intent">${inlineMd(intent)}</p><button class="or-link wk-more-btn" type="button" @click=${(/** @type {any} */ e) => {
    const box = e.currentTarget.closest(".wk-intent"); const on = box.hasAttribute("data-clamped"); box.toggleAttribute("data-clamped", !on); e.currentTarget.textContent = on ? SLICE_WORDS.less : SLICE_WORDS.more; }}>${SLICE_WORDS.more}</button></div>`
    : html`<h3 class="h3s">Intent</h3><p class="sub">No intent written</p>`;
  const proofOf = (/** @type {any} */ c) => (c.paired ? c.proofs.map((p) => [p.verdict ?? "Recorded", p.kind ? `(${p.kind})` : "", p.media.length ? `· ${p.media.length} file${p.media.length === 1 ? "" : "s"}` : ""].filter(Boolean).join(" ")).join("; ") : html`<span class="muted">Not yet</span>`);
  const fileCard = (/** @type {any} */ f, /** @type {string[]} */ [t, sub]) => (f ? html`<a class="wk-fcard" href="${ctx.href({ file: f })}" data-doc-peek @click=${(/** @type {MouseEvent} */ e) => peekDoc(e, f, ctx)}><b>${t}</b><span class="sub">${sub}</span></a>` : "");
  const cards = [fileCard(s.specFile, SLICE_WORDS.spec), fileCard(s.progressFile, SLICE_WORDS.progress), fileCard(s.proofFile, SLICE_WORDS.proof)].filter(Boolean);
  return html`${crumb}${endedNote}<div class="row sb wk-shead"><div><span class="lab">Slice</span><h2 class="t" style="margin-top:4px">${sliceName(s.title)}</h2>${tourLine(s)}
      <p class="wk-smeta">${meta.map((x, i) => html`${i ? html`<span class="wk-dotsep" aria-hidden="true">·</span>` : ""}${x}`)}</p></div>${buttons}</div>
    ${intentHtml}${glance}
    <section class="wk-ipd">
      <h3 class="h3s">Plan</h3>${sc.plan.length ? html`<ol class="outl wk-plan">${sc.plan.map((x) => html`<li>${inlineMd(x)}</li>`)}</ol>` : html`<p class="sub">No mini-requirements written yet.</p>`}
      <h3 class="h3s">Delivered <span class="sub" style="display:inline;font-weight:400">· ${SCOPE_WORDS.proven(sc.paired, sc.total)}</span></h3>${sc.delivered.length
        ? html`<div class="card tblw"><table class="tbl reqt"><thead><tr><th>Promised</th><th>Proof</th></tr></thead><tbody>${sc.delivered.map((c) => html`<tr><td><span class="row" style="gap:12px;flex-wrap:nowrap;align-items:flex-start"><span class="rid">${c.n ?? ""}</span><span>${inlineMd(c.text)}</span></span></td><td>${proofOf(c)}</td></tr>`)}</tbody></table></div>`
        : html`<p class="sub">No proof contract written yet.</p>`}
      ${sc.now ? html`<h3 class="h3s">Now</h3><p class="wk-now">${inlineMd(sc.now)}</p>` : ""}</section>
    ${after}${cards.length ? html`<h3 class="h3s">${SLICE_WORDS.files}</h3><div class="wk-fcards">${cards}</div>` : ""}<h3 class="h3s">The work</h3>`;
}
/** Drift, shown: this mission's open work that's in none of its slices. */
export function driftHtml(d, ctx, named = missionNames(d)) {
  const loose = d.notInSlice ?? [];
  if (!loose.length) return "";
  return html`<h3 class="h3s">Not in a slice <span class="sub" style="display:inline;font-weight:400">· ${loose.length}</span></h3><ul class="outl">${repeat(loose.slice(0, 20), (i) => i.id, (i) => html`<li><a class="or-link" href="${ctx.href({ item: i.id })}">${titleHtml(i.title)}</a>${i.assignee ? html` <span class="sub" style="display:inline">· ${whoHtml(i.assignee, named)}</span>` : ""}</li>`)}</ul>${loose.length > 20 ? html`<p class="sub">And ${loose.length - 20} more.</p>` : ""}`;
}

/** A shipped release. What was promised and what happened to each promise, as recorded in the
 *  release's own ledger (never rolled up from slice verdicts, PRs or tasks), what's in it, and known issues. No phase reconstruction. */
const RESULT_CHIP = { "Met": "ok", "Mixed": "wait", "Not met": "hot", "Not run": "" };
export function shippedPage(d, ctx) {
  const m = d.mission, sh = m.shape ?? {}, dl = m.delivered ?? { pointer: null };
  const day = sh.shippedOn ? new Date(`${sh.shippedOn}T00:00:00Z`).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" }) : "";
  const ev = (e) => (e.url ? html`<a class="lnk" href="${e.url}" target="_blank" rel="noopener noreferrer">${e.label}</a>` : e.item ? html`<a class="lnk" href="${ctx.href({ item: e.item })}">${e.label}</a>`
    : e.file ? fileLink(ctx, e.file, pathLabel(e)) : e.ref ? pathLabel(e) : e.label);
  const what = (r) => r.notKnown ? html`${chip("Not known")}<span class="sub">${r.id} is recorded more than once.</span>`
    : r.result ? chip(r.result, RESULT_CHIP[r.result]) : r.resultRaw ? html`<span>${r.resultRaw}</span>` : html`<span class="sub" style="display:inline">No result recorded</span>`;
  // A ledger whose 'Release:' line names something other than this mission's id, name or
  // title isn't presented as this release's: Studio says what it names and keeps its rows out (the record stays one click away).
  const names = [m.id, m.recordedId, m.shape?.name, m.title].filter(Boolean);
  const other = dl.pointer && !dl.why && dl.release && !names.includes(dl.release) ? dl.release : null;
  // Rows stay readable under the note, but are never this release's results or totals.
  const rows = dl.rows ?? [], counted = other ? [] : rows.filter((r) => r.result && !r.notKnown), rowKeys = uniqKeys(rows, (r) => `${r.id ?? ""}:${r.promise ?? ""}`);
  const tally = [...new Set(counted.map((r) => r.result))].map((w) => `${counted.filter((r) => r.result === w).length} ${w.toLowerCase()}`).join(" · ");
  const note = other ? html`<p class="sub" role="note">This record names “${other}”. Studio can't confirm it's for this release.</p>` : "";
  const ledger = !dl.pointer ? html`<p class="sub">Promised and delivered not recorded</p>`
    : dl.why ? html`<p class="sub" role="note">The promised-and-delivered record can't be read (${dl.why === "missing" ? "it isn't there" : dl.why}).</p>`
    : dl.unread ? html`<p class="sub">Recorded as a document; rows not read. ${dl.file ? fileLink(ctx, dl.file, "Open it", "or-link") : ""}</p>`
    : html`<div class="card tblw"><table class="tbl reqt"><thead><tr><th>What was promised</th><th>What happened</th></tr></thead><tbody>${repeat(rows, (r, i) => rowKeys[i], (r) => html`<tr><td>${r.promise ?? "No promise written"}</td><td>${what(r)}${r.how ? html`<span class="sub">${r.how}</span>` : ""}${r.evidence?.length ? html`<span class="sub">${joined(r.evidence.map(ev), " · ")}</span>` : ""}</td></tr>`)}</tbody></table></div>`;
  const cut = dl.pointer && !dl.why && !other ? html`<p class="sub">${dl.cut ? `Version: ${dl.cut} · Can't confirm this matches the current version` : "Version not recorded"}</p>` : "";
  const slices = (d.slices ?? []).filter((x) => !x.proposed), sliceKeys = uniqKeys(slices, (x) => x.key);
  const inIt = slices.length ? html`<h3 class="h3s">What's in it</h3><ul class="outl">${repeat(slices, (x, i) => sliceKeys[i], (x) => html`<li><a class="lnk" href="${missionHref(ctx, m, { slice: x.key })}">${x.title}</a></li>`)}</ul>` : "";
  const issues = !other && dl.knownIssues?.length ? html`<h3 class="h3s">Known issues</h3><ul class="outl">${dl.knownIssues.map((k) => html`<li>${k}</li>`)}</ul>` : "";
  return html`<div class="row sb"><div><span class="lab">Release</span><h2 class="t" style="margin-top:4px">${plainTitle(m.title) || m.id}</h2>${missionIntent(m, ctx)}<p class="row" style="gap:8px">${chip("Shipped", "ok")}${day ? html`<span class="sub" style="display:inline">${day}</span>` : ""}</p></div>${dl.file ? fileLink(ctx, dl.file, "Open the record →") : ""
    }</div><div class="row sb"><h3 class="h3s">Promised and delivered</h3>${tally ? html`<span class="sub" style="margin-top:12px">${tally}</span>` : ""}</div>${note}${ledger}${cut
    }<p class="sub">Shipped means it went out, not that every promise was met. Each row is as recorded at the release.</p>${inIt}${issues}`;
}

/** A release in progress. Its phases come ONLY from its bound lifecycle instance's own steps,
 *  mapped by the shipped catalog for that profile; with no binding Studio says so and draws no phase bar. Then the slices map (no Items
 *  switch; each box links its real item and blocked counts). */
export function releasePage(d, ctx) {
  const m = d.mission, sh = m.shape ?? {}, lc = m.lifecycle ?? null;
  const k = sh.statusWords === "In progress" ? "hot" : "";
  if (sh.proposed) {   // A proposed release is a proposal: no steps, no totals; its actual open items are said
    const ask = ctx.lead ? (m.folder ? ctx.href({ agent: ctx.lead, folder: `${m.folder.root}:${m.folder.path}`, kind: "release", title: m.title ?? m.id }) : ctx.href({ agent: ctx.lead })) : null;
    return html`<div class="row sb"><div><span class="lab">Release</span><h2 class="t" style="margin-top:4px">${plainTitle(m.title) || m.id}</h2>${missionIntent(m, ctx)}<p>${chip("Proposed")
      }</p></div></div><p class="sub">${proposedWords({ by: sh.proposedBy })}${m.open ? ` ${proposedOpen({ open: m.open })}` : ""}</p>${
      ask ? html`<p><a class="btn ghost sm" href="${ask}">${askToPlan(ctx)}</a></p>` : html`<p class="sub">${askToPlan(ctx)}</p>`}<h3 class="h3s">Slices</h3>${missionMap(d, ctx)}`;
  }
  // 'No running lifecycle recorded' only after a successful scoped lookup found none; any lookup Studio can't make or read
  // (today: no confirmed Core route yet) says 'Lifecycle information isn't available here'.
  const phases = lc?.steps ? phaseStrip(lc, ctx) : lc?.conflict ? html`<p class="sub">More than one set of steps is recorded for this release (${lc.conflict.join(", ")}), so Studio doesn't pick one.</p>` : lc?.none ? html`<p class="sub">No steps are recorded for this release.</p>` : html`<p class="sub">This release's steps can't be read right now.</p>`;
  return html`${endedBanner(m.ended)}<div class="row sb"><div><span class="lab">Release</span><h2 class="t" style="margin-top:4px">${plainTitle(m.title) || m.id}</h2>${missionIntent(m, ctx)}${
    sh.statusWords ? html`<p>${chip(sh.statusWords, k)}</p>` : ""}</div></div>${progressHtml(d)}${phases}<h3 class="h3s">Slices</h3>${missionMap(d, ctx)}`;
}
/** How far a release has got, for its progress line: Core's execution view (the numbers the mission page's Progress draws too)
 *  when the host read it (outcomes complete of total, the TUI's own numbers); otherwise each slice's own records, as the slice table and the
 *  board read them (whereWords: Proven or Done is done). A slice whose place can't be read makes the count Not known, never a guess.
 *  Proposals stay outside the totals. null: nothing to count. @param {any} d */
export function missionProgress(d) {
  // A past moment (d.past, a replay) counts its slices where they were then: today's execution view isn't that moment's.
  const x = d?.past ? null : d?.mission?.execution ?? null;
  if (x && Number.isFinite(x.total) && x.total > 0 && Number.isFinite(x.complete)) return { done: x.complete, total: x.total, known: true, line: EXEC_WORDS.progressLine(x) };
  const slices = (d?.slices ?? []).filter((/** @type {any} */ s) => !s.proposed);
  if (!slices.length) return null;
  // A slice whose plan can't be read is Not known, never Planned, and so is one whose proof can't be read when Core has no scope to
  // say where it is (one with no plan or proof written yet is still counted). A past moment's slices are where the log put them then:
  // today's reads don't change that.
  const unreadable = (/** @type {any} */ s) => !d.past && ((s.specWhy && s.specWhy !== "missing") || (!s.scope && s.proofWhy && s.proofWhy !== "missing"));
  const words = slices.map((/** @type {any} */ s) => (unreadable(s) ? "Not known" : whereWords(s))), tally = new Map();
  for (const w of words) tally.set(w, (tally.get(w) ?? 0) + 1);
  const line = [...tally].map(([w, n]) => `${n} ${w}`).join(" · ");
  if (words.includes("Not known")) return { done: null, total: slices.length, known: false, line };
  return { done: words.filter((w) => w === "Proven" || w === "Done").length, total: slices.length, known: true, line };
}
/** The progress line: "1 of 4 done", a bar, and where the rest are. '' when there's nothing to count. @param {any} d */
export function progressHtml(d) {
  const p = missionProgress(d);
  if (!p) return "";
  if (!p.known) return html`<div class="wk-relprog" data-progress><span class="lab">${EXEC_WORDS.progress}</span><b>${PROGRESS_WORDS.notKnown(p.total)}</b><span class="sub">${p.line}</span></div>`;
  const pct = Math.round((p.done / p.total) * 100);
  return html`<div class="wk-relprog" data-progress><span class="lab">${EXEC_WORDS.progress}</span><b>${PROGRESS_WORDS.done(p.done, p.total)}</b><span class="wk-bar" role="img" aria-label=${`${pct}% done`}><i style=${`width:${pct}%`}></i></span><span class="sub">${p.line}</span></div>`;
}
export const PROGRESS_WORDS = Object.freeze({
  done: (/** @type {number} */ n, /** @type {number} */ of) => `${n} of ${of} done`,
  notKnown: (/** @type {number} */ of) => `Not known yet (${of} slice${of === 1 ? "" : "s"})`,
});
// The phase strip, Now line and steps, from the bound instance only (server releasePhases). Core's step words are kept; a person holding
// a step reads 'you', an agent 'With <name>'. Publish says 'you decide' only when its current step is with the person.
/** A recorded seat's name, read apart from a namesake on the same release (named). @param {unknown} a @param {any} named @param {string} plain */
const seatApart = (a, named, plain) => { const n = typeof a === "string" && a && named ? named(a) : ""; return n.includes(" · ") ? n : plain; };
const holder = (f, named = null) => (f.who?.kind === "you" ? "you" : `With ${seatApart(partyAddress(f.who) || f.owner, named, f.who?.name ?? (f.owner ? f.owner.split("@")[0] : "no one recorded"))}`);
const MARK = { done: "✓", now: "●" };
// A step id is shown as plain words ('public-release' → 'Public release'), the raw id in a tooltip (formatting, not
// inference); Core's states 'active' → 'in progress', 'waiting' stays.
const stepWords = (id) => { const w = String(id ?? "").replace(/[-_]+/g, " ").trim(); return w ? w[0].toUpperCase() + w.slice(1) : String(id ?? ""); };
const stepHtml = (id) => html`<span title="${id}">${stepWords(id)}</span>`;
const stateWords = (st) => (st === "active" ? "in progress" : st ?? "Not known");
// The Now line names the packet's actual queue state: waiting for pickup, in progress or blocked (Core's step word only
// when the queue state isn't given).
const QUEUE = { pending: "waiting for pickup", "in-progress": "in progress", blocked: "blocked" };
// Core's recorded backstop, in plain words, even with no time: a time when one is recorded; otherwise what moves it
// (Core's mechanism, queue-waiting.js) and who's recorded for it. Never an invented time. A terminal step says nothing.
function backstopHtml(b, named = null) {
  if (!b) return "";
  const who = b.owner ? ` (${seatApart(b.owner, named, b.owner.split("@")[0])})` : "";
  if (b.dueAt) return html`<span class="sub">The next check is ${when(b.dueAt)}${who}.</span>`;
  const m = String(b.mechanism ?? "");
  const w = m.startsWith("none") ? "" : m.startsWith("blocker-transition") ? "It moves when what it's waiting on changes"
    : m.startsWith("UNVERIFIED") ? "No timed check is recorded" : m.startsWith("watchdog:") ? "It's checked regularly; no time is recorded"
    : m.startsWith("queue-stuck-sweep") ? "It's checked if it gets stuck" : m ? `Its next check: ${m}` : "";
  return w ? html`<span class="sub">${w + who}.</span>` : "";
}
const nowState = (f) => QUEUE[f.queueState] ?? stateWords(f.state);
function phaseStrip(lc, ctx) {
  const v = lc.view ?? { raw: true }, now = v.now ?? [];
  // The release's names, one set (Live's one rule): who holds each current step and who its backstop is recorded for.
  const named = namesFor(now.flatMap((/** @type {any} */ f) => [f.who, f.owner, f.backstop?.owner]).filter(Boolean));
  const all = lc.steps ?? [], stepKeys = uniqKeys(all, (x) => x.id), nowKeys = uniqKeys(now, (f) => f.step);
  const steps = repeat(all, (x, i) => stepKeys[i], (x) => html`<li>${MARK[x.state === "closed" && !x.duplicate && (x.required === false || x.receipt === "recorded") ? "done" : ["active", "waiting"].includes(x.state) ? "now" : ""] ?? "○"} ${stepHtml(x.id)} · ${stateWords(x.state)}${x.state === "closed" && x.required !== false && x.receipt === "missing" ? " · closed, but its record is missing" : x.duplicate || (x.state === "closed" && x.required !== false && x.receipt !== "recorded") ? " · Not known" : ""}</li>`);
  const nowLine = repeat(now, (f, i) => nowKeys[i], (f) => html`<div class="nextl"><span class="lab">Now</span><span>${stepHtml(f.step)} · ${holder(f, named)} · ${nowState(f)}${backstopHtml(f.backstop, named)}</span></div>`);
  // A bound source Studio can't open here is named as a gap, never silently dropped.
  const gap = (lc.sources ?? []).some((x) => !x.file) ? html`<p class="sub">${(lc.sources ?? []).every((x) => !x.file) ? "The steps file can't be opened here." : "One of the steps files can't be opened here."}</p>` : "";
  const yaml = (lc.sources ?? []).filter((x) => x.file).map((x, i) => html`${fileLink(ctx, x.file, i ? `${x.path.split("/").pop()} →` : "Open the steps file →")}${
    x.matches === false ? html`<span class="sub">This file has changed since these steps were set up.</span>` : ""}`);
  const more = html`<details class="wk-more"><summary class="lnk">Show all steps</summary><ul class="outl">${steps}</ul></details>${yaml.length ? html`<p class="sub">${joined(yaml, " · ")}</p>` : ""}${gap}`;
  // No catalog for this profile (or an unreadable one): raw steps and Now, never a guessed phase bar.
  if (v.raw) return html`${lc.graphKnown === false ? html`<p class="sub">This release's steps can't be read right now.</p>` : v.duplicate ? html`<p class="sub">Studio's phase list doesn't match these steps exactly</p>` : ""}${nowLine}${more}`;
  const you = (ph) => ph.id === "publish" && now.some((f) => f.phase === "publish" && f.who?.kind === "you" && f.decision === true);   // An actual decision
  const span = (ph) => {
    const done = ph.state === "done", cur = ph.state === "now";
    const w = `${done ? "✓ " : ""}${ph.name}${you(ph) ? " · you decide" : ""}${ph.state === "failed" ? " · failed" : ph.state === "receipt-missing" || ph.receiptMissing ? " · a step closed without its record" : ph.state === "unreadable" ? " · Not known" : ""}`;
    return html`<span class="${done ? "dn" : cur ? "nw" : ""}${you(ph) ? " you" : ""}" aria-current=${cur ? "step" : nothing}>${w}</span>`;
  };
  const b = v.phases.find((ph) => ph.id === "build-and-merge"), phaseKeys = uniqKeys(v.phases, (ph) => ph.id);
  const notes = [b?.state === "unreadable" ? "Build work can't be read" : b?.state === "none-linked" ? "No build work linked" : b?.state === "moved-on" ? "Moved on to Candidate" : "",
    b?.movedOnWithOpen ? `${b.open === 1 ? "1 build item is" : `${b.open} build items are`} still open.` : "",
    v.notInInstance?.length ? "Studio's phase list doesn't match these steps exactly" : "",
    v.unmapped?.length ? `Steps without a phase: ${v.unmapped.length}` : ""].filter(Boolean);
  return html`<div class="loop" aria-label="Where this release is">${repeat(v.phases, (ph, i) => phaseKeys[i], span)}</div>${notes.map((n) => html`<p class="sub">${n}</p>`)}${nowLine}${more}`;
}
