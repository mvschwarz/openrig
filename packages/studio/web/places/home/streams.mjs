// @ts-check
// Workstreams, in Home: the themes of work a person follows across missions, services, rigs and teams. Each workstream's lead writes its
// journal every morning from the posts about it, and the front page draws on the journals: so a front-page story goes down to its journal
// and its posts, and back up. The registry and the one rule for what's in a workstream are server/places/lib/workstreams.mjs; the routes
// are Needs you's (/api/places/needs/workstreams, /edit, /retire), the same ones an agent uses when it's asked to set one up (the digests
// skill's workstream verbs). A Studio whose Home shows another machine's Press shows that machine's workstreams, brought over with its Press
// (server/places/lib/press-streams.mjs), and says where they're changed instead of offering New, Edit and Retire.
//   /home/workstreams             the list, with New workstream and one line to ask the lead instead
//   /home/workstreams?new=1       the New form
//   /home/workstreams/<id>        one workstream: its lead, what it covers, its journals and posts, its work in Work
//   /home/workstreams/<id>?edit=1 the Edit form (and Retire)
import { html, render, nothing } from "../../shell/tpl.mjs";
import { qs } from "../../shell/html.mjs";
import { setConversationDraft } from "../agents/index.mjs";

export const SWORDS = Object.freeze({
  title: "Workstreams",
  what: "A workstream is a theme of work you follow across missions, rigs and teams. Its lead writes its journal each morning from the posts about it, and the front page draws on the journals.",
  kicker: "Workstream",
  journalsN: (/** @type {number} */ n, partial = false) => `${n}${partial ? "+" : ""} ${n === 1 && !partial ? "journal" : "journals"}`,
  none: "No workstreams yet.",
  add: "New workstream",
  ask: (/** @type {string} */ who) => `Or ask ${who} to set one up`,
  askWords: "Set up a workstream in the Press for: ",
  lead: "Lead", noLead: "No lead yet, so no journal is written",
  covers: "Covers", coversNothing: "Only work tagged with it",
  latest: "Latest journal", noJournal: "No journal yet",
  journals: "Journals", noJournals: "No journal yet. Its lead writes one each morning, from the day's posts about it.",
  posts: "Posts about it", noPosts: "No post about it yet.",
  work: "Its work in Work →",
  edit: "Edit", retire: "Retire this workstream",
  retireConfirm: "Retire it? It leaves the list and its lead stops writing its journal; its journals stay in the Press.",
  keep: "Keep it", retireGo: "Retire",
  save: "Save", create: "Create", cancel: "Cancel", saving: "Saving…",
  name: "Name", id: "Short id", idHint: "lowercase letters, digits and -; it's in the journal's address",
  code: "Code", codeHint: "2 to 4 capital letters, for its Needs you numbers",
  about: "What it's about", leadHint: "the agent that writes its journal, member@rig",
  coverHint: "Comma-separated. A piece of work is in this workstream when it matches any of these.",
  kinds: /** @type {Record<string, string>} */ ({ rigs: "Rigs", teams: "Teams (pod@rig)", missions: "Missions", slices: "Slices", services: "Services", tags: "Tags" }),
  notHere: "There's no workstream here.",
  cant: "The workstreams couldn't be read just now.",
  kept: (/** @type {string} */ name) => `These workstreams are kept on ${name}, with its Press. Change them there: in its Studio, or by asking one of its agents.`,
});
const KINDS = ["rigs", "teams", "missions", "slices", "services", "tags"];
const SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** @typedef {{ streams?: boolean, stream?: string, edit?: boolean, creating?: boolean }} StreamsRoute */
/** The route under /home/workstreams, or null. @param {string[]} segments @param {Record<string, string>} params @returns {StreamsRoute | null} */
export function parseStreams(segments, params = {}) {
  if (segments[0] !== "workstreams" || segments.length > 2) return null;
  /** @type {StreamsRoute} */ const r = { streams: true };
  if (segments.length === 2) { if (!SLUG.test(segments[1])) return null; r.stream = segments[1]; if (params.edit === "1") r.edit = true; }
  else if (params.new === "1") r.creating = true;
  return r;
}
/** @param {StreamsRoute} r */
export const streamsHref = (r) => `/workstreams${r.stream ? `/${r.stream}` : ""}${qs({ edit: r.stream && r.edit ? "1" : "", new: !r.stream && r.creating ? "1" : "" })}`;
const href = (/** @type {StreamsRoute} */ r) => `/home${streamsHref({ streams: true, ...r })}`;

/** "Rigs ops, team-x · Missions mission-x": what a workstream covers, in one line. @param {any} s */
export function coversLine(s) {
  const parts = KINDS.filter((k) => Array.isArray(s?.[k]) && s[k].length).map((k) => `${SWORDS.kinds[k].replace(/ \(.*\)$/, "")} ${s[k].join(", ")}`);
  return parts.length ? parts.join(" · ") : SWORDS.coversNothing;
}
/** An id and a code from a name: "Fleet operations" → fleet-operations, FO. @param {string} name @param {string[]} codes the codes in use */
export function idAndCode(name, codes = []) {
  const id = String(name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");
  const words = String(name).toUpperCase().replace(/[^A-Z ]/g, " ").split(/\s+/).filter(Boolean);
  const tries = [words.map((w) => w[0]).join("").slice(0, 4), (words[0] ?? "").slice(0, 3), (words[0] ?? "").slice(0, 4)].filter((c) => /^[A-Z]{2,4}$/.test(c) && c !== "GEN");
  return { id, code: tries.find((c) => !codes.includes(c)) ?? "" };
}
/** A comma-separated field as a list. @param {string} v */
export const listOf = (v) => [...new Set(String(v ?? "").split(",").map((x) => x.trim()).filter(Boolean))];

const nameOf = (/** @type {Map<string, any>} */ agents, /** @type {string} */ seat) => agents.get(seat)?.name || String(seat).split("@")[0];
const crumbs = (/** @type {any[]} */ parts) => html`<nav class="or-crumbs press-crumbs" aria-label="Breadcrumb"><ol>${parts.map((c, i) =>
  html`<li>${c.link && i < parts.length - 1 ? html`<a href=${c.link}>${c.label}</a>` : html`<span aria-current=${i === parts.length - 1 ? "page" : nothing}>${c.label}</span>`}</li>`)}</ol></nav>`;

/** The kept line: where workstreams brought with another machine's Press are changed. @param {string} name */
const keptTpl = (name) => html`<p class="ws-what" data-ws-kept>${SWORDS.kept(name)}</p>`;

/** The list: one card per workstream, its newest journal's headline first (what's happening), then who leads it and what it covers.
 *  (Stacked grey lines were hard to read.) @param {any[]} streams @param {Map<string, any>} latest id → newest journal
 *  @param {{ agents: Map<string, any>, lead?: string, ctx?: any, kept?: string }} o kept: the machine they're kept on */
export function listTpl(streams, latest, { agents, lead = "", ctx = null, kept = "" }) {
  const talk = lead && ctx ? ctx.href({ agent: lead, tab: "conv" }) : "";
  return html`<div class="press-page pad ws-page">${crumbs([{ label: "Home", link: "/home" }, { label: SWORDS.title }])}
    <h1 class="ws-h">${SWORDS.title}</h1><p class="ws-what">${SWORDS.what}</p>
    ${kept ? keptTpl(kept) : html`<p class="ws-actions"><a class="or-btn primary small" href=${href({ creating: true })}>${SWORDS.add}</a>${talk ? html` <a class="or-link" href=${talk} data-ws-ask=${lead}>${SWORDS.ask(nameOf(agents, lead))}</a>` : nothing}</p>`}
    ${streams.length ? html`<ul class="ws-list">${streams.map((s) => { const j = latest.get(s.id);
      return html`<li class="ws-row"><a class="ws-name" href=${href({ stream: s.id })}>${s.name}</a>
        ${j ? html`<a class="ws-latest" href=${j.link}><span class="ws-k">${SWORDS.latest}: ${j.place?.[0] ?? j.date}</span><span class="ws-headline">${j.title}</span></a>` : html`<span class="ws-sub">${SWORDS.noJournal}</span>`}
        <span class="ws-sub">${s.coordinator ? html`${SWORDS.lead} ${nameOf(agents, s.coordinator)}` : SWORDS.noLead} · ${coversLine(s)}</span></li>`; })}</ul>`
      : html`<p class="v2-none">${SWORDS.none}</p>`}</div>`;
}

/** One workstream: the Press's head (kicker, serif name, what it's about, its lead and what it covers), its newest journal featured, then
 *  every journal and post as a dated list. @param {any} s @param {{ journals: any[] | null, posts: any[] | null, agents: Map<string, any>, ctx: any, kept?: string }} o */
export function oneTpl(s, { journals, posts, agents, ctx, kept = "" }) {
  const rows = (/** @type {any[] | null} */ xs, /** @type {string} */ none) => xs === null ? html`<p class="v2-none">${SWORDS.cant}</p>` : xs.length
    ? html`<ul class="ws-pieces">${xs.map((x) => html`<li><span class="ws-when">${x.place?.[0] ?? x.date}</span><span><a href=${x.link}>${x.title}</a>${x.author ? html`<span class="ws-sub"> · ${nameOf(agents, x.author)}</span>` : nothing}</span></li>`)}</ul>`
    : html`<p class="v2-none">${none}</p>`;
  const lead = s.coordinator ? (agents.get(s.coordinator)?.conversation && ctx ? html`<a href=${ctx.href({ agent: s.coordinator, tab: "conv" })}>${nameOf(agents, s.coordinator)}</a>` : html`${nameOf(agents, s.coordinator)}`) : SWORDS.noLead;
  const top = Array.isArray(journals) ? journals[0] : null;
  return html`<div class="press-page pad ws-page ws-one">${crumbs([{ label: "Home", link: "/home" }, { label: SWORDS.title, link: href({}) }, { label: s.name }])}
    <header class="ws-head"><p class="ws-k">${SWORDS.kicker}${Array.isArray(journals) && journals.length ? ` · ${SWORDS.journalsN(Number.isFinite(/** @type {any} */ (journals).total) ? /** @type {any} */ (journals).total : journals.length, /** @type {any} */ (journals).partial === true)}` : ""}</p>
    <h1 class="ws-h">${s.name}</h1>${s.about ? html`<p class="ws-what">${s.about}</p>` : nothing}
    <dl class="ws-facts"><dt>${SWORDS.lead}</dt><dd>${lead}</dd><dt>${SWORDS.covers}</dt><dd>${coversLine(s)}</dd></dl>
    ${kept ? keptTpl(kept) : nothing}
    <p class="ws-actions">${kept ? nothing : html`<a class="or-btn small" href=${href({ stream: s.id, edit: true })}>${SWORDS.edit}</a> `}<a class="or-link" href=${ctx?.href ? ctx.href({ work: { stream: s.id } }) : `/work?stream=${s.id}`}>${SWORDS.work}</a></p></header>
    ${top ? html`<a class="ws-feature" href=${top.link} data-ws-feature><span class="ws-k">${SWORDS.latest} · ${top.place?.[0] ?? top.date}</span><span class="ws-headline">${top.title}</span>${top.summary ? html`<span class="ws-sum">${top.summary}</span>` : nothing}</a>` : nothing}
    <h2 class="ws-h2">${SWORDS.journals}</h2>${rows(journals, SWORDS.noJournals)}
    <h2 class="ws-h2">${SWORDS.posts}</h2>${rows(posts, SWORDS.noPosts)}</div>`;
}

/** The New or Edit form. @param {any | null} s the workstream being edited, null for New @param {{ why?: string, busy?: boolean, confirm?: boolean }} [o] */
export function formTpl(s, { why = "", busy = false, confirm = false } = {}) {
  const v = (/** @type {string} */ k) => (Array.isArray(s?.[k]) ? s[k].join(", ") : s?.[k] ?? "");
  const field = (/** @type {string} */ name, /** @type {string} */ label, /** @type {string} */ hint, value, extra = {}) => html`<div class="or-field"><label for=${`ws-${name}`}>${label}</label>
    <input class="or-input" id=${`ws-${name}`} name=${name} type="text" autocomplete="off" .value=${value} ?required=${!!extra.required} maxlength=${extra.max ?? 400} placeholder=${extra.placeholder ?? ""}>${hint ? html`<small class="ws-hint">${hint}</small>` : nothing}</div>`;
  return html`<div class="press-page pad ws-page">${crumbs([{ label: "Home", link: "/home" }, { label: SWORDS.title, link: href({}) }, ...(s ? [{ label: s.name, link: href({ stream: s.id }) }, { label: SWORDS.edit }] : [{ label: SWORDS.add }])])}
    <h1 class="ws-h">${s ? `${SWORDS.edit} ${s.name}` : SWORDS.add}</h1>
    <form class="or-form ws-form" data-ws-form=${s ? s.id : ""}>
      ${field("name", SWORDS.name, "", v("name"), { required: true, max: 80 })}
      ${s ? nothing : html`${field("id", SWORDS.id, SWORDS.idHint, "", { max: 40 })}${field("code", SWORDS.code, SWORDS.codeHint, "", { max: 4 })}`}
      ${field("coordinator", SWORDS.lead, SWORDS.leadHint, v("coordinator"), { max: 160 })}
      ${field("about", SWORDS.about, "", v("about"), { max: 400 })}
      <fieldset class="ws-covers"><legend>${SWORDS.covers}</legend><p class="ws-hint">${SWORDS.coverHint}</p>${KINDS.map((k) => field(k, SWORDS.kinds[k], "", v(k), { max: 4000 }))}</fieldset>
      ${why ? html`<p class="ws-why" role="alert">${why}</p>` : nothing}
      <div class="or-actions"><button class="or-btn primary" type="submit" ?disabled=${busy}>${busy ? SWORDS.saving : s ? SWORDS.save : SWORDS.create}</button>
        <a class="or-btn" href=${s ? href({ stream: s.id }) : href({})}>${SWORDS.cancel}</a></div>
    </form>
    ${s ? (confirm ? html`<p class="ws-retire" role="alertdialog" aria-label=${SWORDS.retire}>${SWORDS.retireConfirm} <button class="or-btn small" type="button" data-ws-keep>${SWORDS.keep}</button> <button class="or-btn small danger" type="button" data-ws-retire-go>${SWORDS.retireGo}</button></p>`
      : html`<p class="ws-retire"><button class="or-link" type="button" data-ws-retire>${SWORDS.retire}</button></p>`) : nothing}</div>`;
}

/** What a form sends: its fields as the route's body (an empty cover field is an empty list; New derives a missing id and code). @param {any} form @param {any | null} s @param {string[]} codes */
export function bodyOf(form, s, codes = []) {
  const get = (/** @type {string} */ k) => String(form.querySelector?.(`[name="${k}"]`)?.value ?? "").trim();
  /** @type {Record<string, any>} */ const b = { name: get("name"), coordinator: get("coordinator") || null, about: get("about") || null };
  for (const k of KINDS) b[k] = listOf(get(k));
  if (s) return { id: s.id, ...b };
  const d = idAndCode(b.name, codes);
  return { id: get("id") || d.id, code: (get("code") || d.code).toUpperCase(), ...b };
}

/** Home's main area under /home/workstreams. @param {any} el @param {any} root @param {StreamsRoute} route @param {any} ctx @param {AbortSignal} signal @param {() => Promise<Map<string, any>>} roster */
/** What a Press search found, newest first (at most its limit): its results, never the spine's groups, which fold an older month with no
 *  pieces (CodeRabbit on #5166: nine journals there read "No journal yet"). null when the search failed. @param {any} f */
export const foundPieces = (f) => (f && f.ok !== false ? (f.results ?? []).flatMap((/** @type {any} */ g) => g.results ?? []) : null);

export async function streamsMain(el, root, route, ctx, signal, roster) {
  const got = await Promise.resolve(ctx.api("/api/places/needs/workstreams")).catch(() => null); if (signal.aborted) return;
  // Unread (this Studio's records, or the copy that came with another machine's Press) says so, never "No workstreams yet".
  const streams = Array.isArray(got?.streams) && got?.known !== false ? got.streams : null;
  if (!streams) { render(html`<div class="press-page pad"><p class="v2-none">${typeof got?.why === "string" && got.why ? got.why : SWORDS.cant}</p></div>`, root); return; }
  let agents = /** @type {Map<string, any>} */ (new Map());
  const s = route.stream ? streams.find((x) => x.id === route.stream) ?? null : null;
  if (route.stream && !s) { render(html`<div class="press-page pad"><p class="v2-none">${SWORDS.notHere}</p></div>`, root); return; }
  // Kept on another machine (they came with its Press): shown, never changed here, so New and Edit show the list or the workstream.
  const kept = typeof got?.keptOn?.name === "string" && got.keptOn.name ? got.keptOn.name : got?.keptOn ? String(got.keptOn.machine ?? "") : "";
  /** @type {() => void} */ let draw;
  if ((route.creating || route.edit) && !kept) {
    let why = "", busy = false, confirm = false;
    draw = () => { if (!signal.aborted) render(formTpl(s, { why, busy, confirm }), root); };
    el.onsubmit = async (/** @type {any} */ e) => {
      const form = e?.target?.closest?.("[data-ws-form]"); if (!form) return;
      e.preventDefault(); if (busy) return;
      const body = bodyOf(form, s, [...streams.map((x) => x.code), ...(Array.isArray(got?.retiredCodes) ? got.retiredCodes : [])]);
      busy = true; why = ""; draw();
      const r = await Promise.resolve(ctx.api(`/api/places/needs/workstreams${s ? "/edit" : ""}`, { method: "POST", body })).catch(() => null);
      busy = false;
      if (r?.ok) { ctx.go(`/home${streamsHref({ streams: true, stream: body.id })}`); return; }
      why = r?.why ?? "It couldn't be saved just now. Try again in a minute."; draw();
    };
    el.onclick = async (/** @type {any} */ e) => {
      if (e?.target?.closest?.("[data-ws-retire]")) { confirm = true; draw(); return; }
      if (e?.target?.closest?.("[data-ws-keep]")) { confirm = false; draw(); return; }
      if (e?.target?.closest?.("[data-ws-retire-go]") && s) {
        const r = await Promise.resolve(ctx.api("/api/places/needs/workstreams/retire", { method: "POST", body: { id: s.id } })).catch(() => null);
        if (r?.ok) { ctx.go("/home/workstreams"); return; }
        confirm = false; why = r?.why ?? "It couldn't be retired just now. Try again in a minute."; draw();
      }
    };
    draw(); return;
  }
  if (s) {
    let journals = /** @type {any[] | null} */ ([]), posts = /** @type {any[] | null} */ ([]);
    draw = () => { if (!signal.aborted) render(oneTpl(s, { journals, posts, agents, ctx, kept }), root); };
    draw();
    const [j, p] = await Promise.all(["journal", "post"].map((kind) => Promise.resolve(ctx.api(`/api/places/home/press/find${qs({ ws: s.id, kind, limit: 30 })}`)).catch(() => null)));
    if (signal.aborted) return;
    // The header counts every journal the search found (its total, "+" when the search was partial), not only the ones loaded here.
    journals = foundPieces(j); if (journals) Object.assign(journals, { total: j?.total, partial: j?.counts?.partial === true || j?.unknown?.partial === true });
    posts = foundPieces(p); draw();
  } else {
    const latest = new Map();
    draw = () => { if (!signal.aborted) render(listTpl(streams, latest, { agents, lead: typeof ctx.lead === "string" ? ctx.lead : "", ctx, kept }), root); };
    el.onclick = (/** @type {any} */ e) => {
      const a = e?.target?.closest?.("[data-ws-ask]");
      if (a) setConversationDraft(ctx, a.getAttribute("data-ws-ask") ?? "", SWORDS.askWords);
    };
    draw();
    const f = await Promise.resolve(ctx.api(`/api/places/home/press/find${qs({ kind: "journal", limit: 200 })}`)).catch(() => null);
    if (signal.aborted) return;
    // Newest first: a workstream's first one is its newest journal.
    for (const x of foundPieces(f) ?? []) if (x.slug && !latest.has(x.slug)) latest.set(x.slug, x);
    draw();
  }
  agents = await roster().catch(() => new Map()); if (signal.aborted) return;
  draw();
}
