// @ts-check
// Work › Decisions: what's been settled. The kit's list and detail (.or-split): the list newest first; the detail is the
// decision, who asked and who decided, what was weighed (the ask's own options, when its row can be read), why, and Change / Retire / Ask
// the asker, and where agents cited it (Cited in: each citing agent's own sentence, who and when, and a link to the work). Reads
// /api/places/decisions; any admitted person may change or retire one, always attributed.
import { html, nothing, render, mount } from "../../shell/tpl.mjs";
import { keyed, styles } from "./view.mjs";
import { namesOf } from "../../live-log.mjs";   // the one naming rule (Live's)
import { dayWords, dayClock } from "../../shell/times.mjs";
import { installCopy } from "../../kit/copy.mjs";
import { pairedNow } from "../../shell/paired.mjs";   // other machines paired: an empty view here isn't the fleet's, so no empty-success line

/** Who decided, in the page's words: "you" for the viewer's own (the host marks it), else the recorded name. @param {any} d */
const decider = (d) => (d?.decidedBy?.you ? "you" : d?.decidedBy?.name ?? "someone");
export const WORDS = {
  view: "Decisions",
  sub: "What's been settled, so nobody asks twice.",
  empty: "No decisions yet. When you decide something in Needs you, it lands here.",
  meta: (d) => [`Decided by ${decider(d)}`, dayWords(d.at)].filter(Boolean).join(" · "),
  chip: { active: "DECIDED", changed: "CHANGED", retired: "RETIRED" },
  // The board: "Asked by ada-lead · came up through alex-lead → maya-lead · decided by Rosa …", day first.
  origin: (d) => { const nm = namesOf(partiesOfDecision(d)); return [d.askedBy ? `Asked by ${nm(d.askedBy)}` : null, d.path?.length > 1 ? `came up through ${d.path.map(nm).join(" → ")}` : null,
    `decided by ${decider(d)}`, dayClock(d.at) || null].filter(Boolean).join(" · ").replace(/^decided/, "Decided"); },
  copy: (id) => `Copy ${id}`,
  weighed: "What was weighed", chosen: "Chosen",
  whyHead: "Why", said: (d) => `${d.decidedBy?.you ? "You" : d.decidedBy?.name ?? "Someone"}: “${d.reason}”`,
  ask: (who) => `Ask ${who} about it`, back: "Decisions",
  change: "Change this decision", retire: "Retire it",
  changeTitle: (d) => `Change "${d.title}"`,
  // The Change form, the Standing checkbox, the one-time chip and the list filter.
  newDecision: "New decision", decisionTitle: "Decision title", why: "Why (optional)", standing: "Agents keep following this", standingHint: "Off: just this once.",
  save: "Save change", cancel: "Cancel", oneTime: "ONE-TIME",
  filters: [["standing", "Standing"], ["one-time", "One-time"], ["all", "All"]],
  changed: (d, was) => [`Changed by ${decider(d)}`, dayClock(d.at), `was: ${was.decision}`].filter(Boolean).join(" · "),
  retired: (d) => `Retired by ${d.retiredBy ?? "someone"}${d.retiredAt ? ` · ${dayClock(d.retiredAt)}` : ""}. Agents no longer follow it.`,
  replacedBy: "This decision was changed.", openCurrent: "Open the current one →",
  // Where a Standing decision applies, by the real names.
  // A Standing decision with no work node reaches its whole rig, and says so ("all of the <rig> rig's work").
  // A network's decision: the work that network sends (it was decided there, by one of its people).
  appliesTo: (d) => `Applies to: ${d.reach === "rig" ? `all of the ${d.names?.rig ?? ""} rig's work` : d.reach === "network" ? "the work your network sends" : d.names?.[d.reach] ?? ""}`, changeWhere: "Change where it applies", done: "Done",
  reachChoice: { slice: (n) => `Only ${n.slice}`, mission: (n) => `All of ${n.mission}`, project: (n) => `All of ${n.project}` },
  more: "Show more decisions",   // the newest 50 load first
  // Cited in: where agents acted on it, newest first. Each is the agent's own sentence on the work (or a plain line when none names it),
  // the agent and the day, and the work it was cited on.
  citedHead: "Cited in", citedNoSentence: "Cited on this work.", openWork: "Open the work",
  citedBy: (who, at) => [who, dayClock(at)].filter(Boolean).join(" · "),
  citedMore: (n) => (n === 1 ? "and 1 earlier citation" : `and ${n} earlier citations`),
  citedUnknown: "Where agents cited it couldn't be read just now.",
  unreadable: "Decisions can't be read right now.",
  noneShown: "None of the loaded decisions is this kind.",
};
/** One decision's agents (its asker and the path it came up through), named by Live's one rule: two with one short name read apart.
 *  @param {any} d */
const partiesOfDecision = (d) => [d?.askedBy, ...(Array.isArray(d?.path) ? d.path : [])].filter((a) => typeof a === "string" && a);

const roots = new WeakMap();
const draw = (el, tpl) => { let r = roots.get(el); if (!r || r.parentNode !== el) { r = mount(el); roots.set(el, r); } render(tpl, r); };

/** The page. `id` is the selected decision, or null for the newest. */
let filter = "all";   // the list filter, for this visit (Standing / One-time / All)
export async function decisionsMain(el, id, ctx, signal) {
  styles("/places/work/decisions.css");
  if (globalThis.document) { const off = installCopy(el); signal.addEventListener("abort", off, { once: true }); }   // the id's copy chip
  const list = await ctx.api("/api/places/decisions/").catch((e) => ({ ok: false, why: e?.message })); if (signal.aborted) return;
  const head = (/** @type {unknown} */ filters = nothing) => html`<header class="v2-head"><div class="v2-headtext"><h1 class="v2-title">${WORDS.view}</h1><p class="v2-sub">${WORDS.sub}</p></div>${filters}</header>`;
  if (list.ok === false && !list.decisions?.length) { draw(el, html`<div class="v2-page dec-page">${head()}<p class="dec-none">${WORDS.unreadable}</p></div>`); return; }
  const every = [...(list.decisions ?? [])];   // the loaded rows; 'Show more decisions' appends the next page
  let more = list.more === true, loading = false;
  if (!every.length) { draw(el, html`<div class="v2-page dec-page">${head()}${pairedNow(ctx) ? nothing : html`<p class="dec-none dec-empty">${WORDS.empty}</p>`}</div>`); return; }
  const shown = () => every.filter((d) => filter === "all" || d.kind === filter);
  const all = shown().length ? shown() : every;
  // A decision opened by its link (from Needs you, an agent's page or a citation) opens even when it isn't among the loaded rows.
  const pick = id || all[0].id;
  const one = await ctx.api(`/api/places/decisions/${encodeURIComponent(pick)}`).catch(() => null); if (signal.aborted) return;
  const state = { mode: "view", busy: false, note: null };
  // Standing / One-time / All as the kit's segmented control.
  const filters = html`<div class="or-tabs segmented dec-filter" role="group" aria-label="Show">${WORDS.filters.map(([k, n]) => html`<button type="button" aria-pressed="${filter === k}" @click=${() => { filter = k; redraw(); }}>${n}</button>`)}</div>`;
  // On a phone the list and the detail take turns (the kit's data-open): a decision opened by its address shows alone, with a way back.
  const redraw = () => draw(el, html`<div class="v2-page dec-page">${head(filters)}${list.partial ? html`<p class="v2-sub" role="note">${list.why ?? "Some decisions couldn't be read."}</p>` : nothing}
    <div class="or-split dec-split" ?data-open=${!!id}>
      <nav class="or-split-list" aria-label="Decisions">${shown().length ? keyed(shown(), (d) => d.id, (d) => html`<a href="${ctx.href({ work: { decision: d.id } })}" aria-current="${d.id === pick ? "page" : nothing}" data-status="${d.status}">
        <span class="or-split-title">${d.title}</span><span class="or-split-meta">${d.status === "active" ? WORDS.meta(d) : `${WORDS.chip[d.status]} · ${WORDS.meta(d)}`}</span></a>`) : html`<p class="dec-none">${WORDS.noneShown}</p>`}${
        more ? html`<button class="dec-more" type="button" ?disabled=${loading} @click=${loadMore}>${WORDS.more}</button>` : nothing}</nav>
      <article class="or-split-detail dec-detail" aria-live="polite"><a class="or-link v2-phone-only dec-back" href="${ctx.href({ work: { view: "decisions" } })}">‹ ${WORDS.back}</a>${
        one?.ok ? detail(one.decision, ctx, state, act) : html`<p class="dec-none">${one?.why ?? WORDS.unreadable}</p>`}</article>
    </div></div>`);
  async function loadMore() {
    if (loading) return; loading = true; redraw();
    const next = await ctx.api(`/api/places/decisions/?from=${every.length}`).catch(() => null);
    loading = false; if (signal.aborted) return;
    if (next?.ok && Array.isArray(next.decisions)) { for (const d of next.decisions) if (!every.some((x) => x.id === d.id)) every.push(d); more = next.more === true; }
    redraw();
  }
  /** @param {string} what @param {any} [form] */
  async function act(what, form) {
    if (what === "open-change" || what === "open-reach") { state.mode = what.slice(5); state.note = null; return redraw(); }
    if (what === "cancel") { state.mode = "view"; state.note = null; return redraw(); }
    if (state.busy) return;
    state.busy = true; redraw();
    const d = one.decision;
    const res = await ctx.api(`/api/places/decisions/${encodeURIComponent(d.id)}/${what}`, { method: "POST", body: { viewKey: list.viewKey, ...(form ?? {}) } }).catch((e) => ({ ok: false, why: e?.message }));
    state.busy = false;
    if (signal.aborted) return;
    if (res?.ok) { ctx.refreshSidebar?.(); return ctx.go(ctx.href({ work: { decision: res.decision.id } })); }
    state.note = res?.why ?? "That didn't go through. Check the decision before trying again."; redraw();
  }
  redraw();
}

/** The one drawer (the peekKinds contract): a decision read in the shell's right-hand drawer, the page underneath kept. Read-only
 *  (no Change, Retire or 'Change where it applies'; 'Open full' goes to Work > Decisions, where those are). Returns the drawer's head.
 *  @param {HTMLElement} el @param {{ kind: string, ref: string }} target @param {any} ctx @param {AbortSignal} signal */
export async function decisionPeek(el, target, ctx, signal) {
  styles("/places/work/decisions.css");
  const id = String(target?.ref ?? "");
  const one = await ctx.api(`/api/places/decisions/${encodeURIComponent(id)}`).catch(() => null); if (signal.aborted) return null;
  const full = ctx.href({ work: { decision: id } });
  if (!one?.ok) { draw(el, html`<div style="padding:16px 20px"><p class="muted">${one?.why ?? WORDS.unreadable}</p></div>`); return { kind: "Decision", name: id, fullHref: full }; }
  if (globalThis.document) { const off = installCopy(el); signal.addEventListener("abort", off, { once: true }); }
  draw(el, html`<div class="dec-detail dec-peek" style="padding:16px 20px">${detail(one.decision, ctx, { mode: "peek", busy: false, note: null }, () => {})}</div>`);
  return { kind: "Decision", name: one.decision.title, fullHref: full };
}

/** One decision: its state and id, title, the decision, who asked and decided, where it applies, what was weighed,
 *  why, then Change / Retire / Ask the asker. Exported for the tests. */
export function detail(d, ctx, state, act) {
  const was = d.history?.[1];
  const form = state.mode === "change" && d.status === "active" ? changeForm(d, state, act) : nothing;
  const weighed = Array.isArray(d.weighed) ? d.weighed : [];
  const asker = typeof d.askedBy === "string" && d.askedBy ? d.askedBy : "";
  // The asker is asked in its own conversation, about the row the decision came from (the shell's one "Ask about" route).
  const askIt = () => ctx.askAbout?.({ item: d.source?.qitemId ?? null, agent: asker, ref: null, title: d.title });
  const acts = state.mode === "peek" ? [] : [
    d.status === "active" && state.mode !== "change" ? html`<button class="or-act main" type="button" ?disabled=${state.busy} @click=${() => act("open-change")}>${WORDS.change}</button>` : nothing,
    asker && ctx.askAbout ? html`<button class="or-act" type="button" data-ask-asker @click=${askIt}>${WORDS.ask(namesOf(partiesOfDecision(d))(asker))}</button>` : nothing,
    // Retire is the red one, last on the card (red only for Remove/Retire-type actions; kit .or-act.danger).
    d.status === "active" && state.mode !== "change" ? html`<button class="or-act danger" type="button" ?disabled=${state.busy} @click=${() => act("retire")}>${WORDS.retire}</button>` : nothing].filter((x) => x !== nothing);
  return html`<div class="dec-top"><span class="or-chip mono ${d.status === "active" ? "ok" : ""}" data-status="${d.status}">${WORDS.chip[d.status] ?? d.status}</span>${
      d.kind === "one-time" ? html`<span class="or-chip mono">${WORDS.oneTime}</span>` : nothing}${
      d.workstream ? html`<a class="dec-ws" href="${ctx.href({ work: { stream: d.workstream } })}">${d.workstream}</a>` : nothing}</div>
    <h2 class="dec-title">${d.title}</h2>
    <p class="dec-body">${d.decision}</p>
    <p class="dec-origin">${WORDS.origin(d)}</p>
    ${d.reach && d.names ? html`<p class="dec-origin dec-reach">${WORDS.appliesTo(d)}${d.status === "active" && state.mode === "view" && d.reaches?.length > 1 ? html` · <button class="or-link" type="button" ?disabled=${state.busy} @click=${() => act("open-reach")}>${WORDS.changeWhere}</button>` : nothing}</p>
      ${state.mode === "reach" && d.status === "active" ? reachForm(d, state, act) : nothing}` : nothing}
    ${d.replaces && was ? html`<p class="dec-origin">${WORDS.changed(d, was)}</p>` : nothing}
    ${d.status === "retired" ? html`<p class="dec-origin">${WORDS.retired(d)}</p>` : nothing}
    ${d.status === "changed" && d.replacedBy ? html`<p class="dec-origin">${WORDS.replacedBy} <a class="or-link" href="${ctx.href({ work: { decision: d.replacedBy } })}">${WORDS.openCurrent}</a></p>` : nothing}
    ${weighed.length ? html`<section class="dec-sec dec-weighed" aria-label=${WORDS.weighed}><h3 class="dec-kicker">${WORDS.weighed}</h3>${weighed.map((q) => html`${
      weighed.length > 1 ? html`<p class="dec-q">${q.question}</p>` : nothing}${q.options.map((o) => html`<div class="dec-opt" ?data-chosen=${o.chosen}><b>${o.label}</b>${o.chosen ? html`<span class="dec-chosen">${WORDS.chosen}</span>` : nothing}</div>`)}`)}</section>` : nothing}
    ${d.reason ? html`<section class="dec-sec dec-why"><h3 class="dec-kicker">${WORDS.whyHead}</h3><p>${WORDS.said(d)}</p></section>` : nothing}
    ${citedIn(d, ctx)}
    ${form}
    ${acts.length ? html`<div class="or-acts dec-actions">${acts}</div>` : nothing}
    ${state.note ? html`<p class="dec-origin" role="alert">${state.note}</p>` : nothing}`;
}

/** Cited in: the decision's citations as the server reads them (the newest 50, each with its sentence), newest first; the rest counted,
 *  and an unread list said so. Nothing when it has none. */
function citedIn(d, ctx) {
  const list = Array.isArray(d.citedIn) ? [...d.citedIn].reverse() : [];
  if (!list.length) return d.citedUnknown ? html`<section class="dec-sec dec-cited"><h3 class="dec-kicker">${WORDS.citedHead}</h3><p class="dec-origin">${WORDS.citedUnknown}</p></section>` : nothing;
  const nm = namesOf([...partiesOfDecision(d), ...list.map((c) => c.agent).filter((a) => typeof a === "string")]);
  return html`<section class="dec-sec dec-cited" aria-label=${WORDS.citedHead}><h3 class="dec-kicker">${WORDS.citedHead}</h3>${list.map((c) => html`<div class="dec-cite">
      <p class="dec-cite-said">${c.sentence || WORDS.citedNoSentence}</p>
      <p class="dec-origin">${WORDS.citedBy(typeof c.agent === "string" ? nm(c.agent) : "", c.at)}${c.qitemId ? html` · <a class="or-link" href="${ctx.href({ work: { item: c.qitemId } })}">${WORDS.openWork}</a>` : nothing}</p></div>`)}${
    d.citedMore ? html`<p class="dec-origin">${WORDS.citedMore(d.citedMore)}</p>` : nothing}${d.citedUnknown ? html`<p class="dec-origin">${WORDS.citedUnknown}</p>` : nothing}</section>`;
}

/** Where it applies, as a choice by the real names; Done saves it only when it moved. */
function reachForm(d, state, act) {
  const submit = (e) => {
    e.preventDefault();
    const picked = /** @type {HTMLInputElement | null} */ (/** @type {HTMLFormElement} */ (e.currentTarget).querySelector("input[name=reach]:checked"))?.value;
    return picked && picked !== d.reach ? act("change", { reach: picked }) : act("cancel");
  };
  return html`<form class="dec-form dec-reach-form" @submit=${submit}><fieldset><legend class="dec-kicker">${WORDS.changeWhere}</legend>
    ${d.reaches.map((r) => html`<label class="row"><input type="radio" name="reach" value="${r}" .checked=${r === d.reach}> ${WORDS.reachChoice[r](d.names)}</label>`)}</fieldset>
    <div class="dec-formacts"><button class="or-btn small primary" type="submit" ?disabled=${state.busy}>${WORDS.done}</button><button class="or-btn small" type="button" @click=${() => act("cancel")}>${WORDS.cancel}</button></div></form>`;
}

function changeForm(d, state, act) {
  const submit = (e) => {
    e.preventDefault();
    const f = /** @type {HTMLFormElement} */ (e.currentTarget);
    const v = (n) => /** @type {HTMLInputElement} */ (f.elements.namedItem(n))?.value ?? "";
    const standing = /** @type {HTMLInputElement} */ (f.elements.namedItem("standing"))?.checked;
    act("change", { title: v("title").trim(), decision: v("decision").trim(), reason: v("reason").trim(), kind: standing ? "standing" : "one-time",
      ...(standing && rigOnly ? { reach: "rig" } : {}) });
  };
  // A decision with no project reaches its whole rig when Standing; the form says so while the
  // box is ticked, and sends reach 'rig' (the server refuses Standing there without it).
  const rigOnly = !d.scope?.project && typeof d.scope?.rig === "string" && d.scope.rig !== "";
  // A network's decision stays the network's when it's changed (the server keeps its scope), and the form says where that is.
  const netOnly = !d.scope?.project && !d.scope?.mission && typeof d.scope?.network === "string" && d.scope.network !== "";
  // The title is the topic plus the decision. The old title holds the OLD answer, so starting from it saved e.g. a Postgres
  // decision titled "…: SQLite" unless the person rewrote it. It follows what they type until they edit it themselves,
  // as the server derives it when it's left empty.
  const topic = String(d.title ?? "").split(":")[0].trim();
  const derive = (x) => `${topic}: ${x.replace(/\s+/g, " ").trim()}`.slice(0, 120);
  const follow = (e) => {
    const t = /** @type {HTMLInputElement | null} */ (/** @type {HTMLTextAreaElement} */ (e.currentTarget).form?.elements.namedItem("title"));
    if (t && t.dataset.edited !== "1") t.value = derive(/** @type {HTMLTextAreaElement} */ (e.currentTarget).value);
  };
  const edited = (e) => { /** @type {HTMLInputElement} */ (e.currentTarget).dataset.edited = "1"; };
  return html`<form class="dec-change" @submit=${submit}>
    <h3 class="dec-kicker">${WORDS.changeTitle(d)}</h3>
    <label>${WORDS.newDecision} <textarea name="decision" maxlength="600" required rows="2" @input=${follow}></textarea></label>
    <label>${WORDS.decisionTitle} <input name="title" maxlength="120" .value=${`${topic}: `} @input=${edited}></label>
    <label>${WORDS.why} <input name="reason" maxlength="600"></label>
    <label class="row"><input type="checkbox" name="standing" .checked=${d.kind === "standing"}> ${WORDS.standing}</label><span class="sub dec-hint">${WORDS.standingHint}</span>${
      netOnly ? html`<span class="sub dec-rigreach">${WORDS.appliesTo({ reach: "network" })}</span>`
      : rigOnly ? html`<span class="sub dec-rigreach">${WORDS.appliesTo({ reach: "rig", names: { rig: d.scope.rig } })}</span>` : nothing}
    <div class="dec-formacts"><button class="or-btn small primary" type="submit" ?disabled=${state.busy}>${WORDS.save}</button><button class="or-btn small" type="button" @click=${() => act("cancel")}>${WORDS.cancel}</button></div>
  </form>`;
}
