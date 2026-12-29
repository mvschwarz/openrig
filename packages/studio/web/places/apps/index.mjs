// @ts-check
// Apps: the small apps your team builds for you.
// The place (/apps): the sidebar (Find an app, All apps, a group per category, Archived, "New app · ask <lead>") and, in the main area, a card
// per app: its mark, name, category, summary, who keeps it (only when the host says), and Open. An app open (/apps/<key>): one short row (a breadcrumb back
// to Apps, its name, archived when it is, Open in a new tab, and "…" with About, Talk to <keeper> and Archive), then the app in its frame.
// Its summary, keeper and address are in About. The list is the host's (registered apps + archive state). Nothing is invented: the registry holds no usage, owners, ratings,
// versions or update times, so none are drawn.
import { html, render, nothing, repeat, mount, trusted } from "../../shell/tpl.mjs";
import { namesOf } from "../../live-log.mjs";   // the one naming rule (Live's): two with one short name read apart
import { kernelNameOf } from "../agents/kernel-team.mjs";   // the kernel's members by their names (the one mapping)
import { markdown } from "../../shell/markdown.mjs";
import { ICONS } from "../../kit/icons.mjs";

/** Apps with none yet (not a failed read): what lands here and the one way to get one, asking the team's lead. @param {any} ctx */
export const emptyTpl = (ctx) => { const lead = typeof ctx?.lead === "string" && ctx.lead ? ctx.lead : "", k = kernelNameOf(lead), name = k ? `your ${k}` : lead.split("@")[0];
  return html`<div class="ap-empty" data-apps-empty><span class="ap-empty-ic" aria-hidden="true"><or-icon name="apps" size="22"></or-icon></span><h2 class="ap-empty-t">${AWORDS.emptyTitle}</h2><p class="v2-sub">${AWORDS.emptyLede}</p>${
    lead ? html`<a class="or-btn small" href=${ctx.href({ agent: lead })} data-apps-ask>${AWORDS.askTitle(name)}</a>` : nothing}</div>`; };
export const AWORDS = Object.freeze({
  // Studio's own apps (Sign in, the terminals) sit here too, so the lede doesn't say every one was built by your agents.
  title: "Apps", lede: "Small apps here, from OpenRig and from your agents",
  count: (/** @type {number} */ n, /** @type {number} */ groups) => `${n} app${n === 1 ? "" : "s"}${groups > 1 ? ` in ${groups} groups` : ""}`,
  find: "Find an app", all: "All apps", noMatch: "No app matches.", archived: "Archived",
  newApp: "New app", ask: (/** @type {string} */ lead) => `ask ${lead}`, askTitle: (/** @type {string} */ lead) => `Ask ${lead} to build one`,
  open: "Open", keptBy: (/** @type {string} */ who) => `Kept by ${who}`, talk: (/** @type {string} */ who) => `Talk to ${who}`,
  newTab: "Open in a new tab", archive: "Archive", restore: "Restore", isArchived: "archived",
  none: "No apps yet.", gone: "This app isn’t available here.",
  // An empty Apps says what it's for and how to get one ("No apps are registered" read as broken).
  emptyTitle: "Apps your team builds show up here",
  emptyLede: "Ask an agent for a small tool, like a dashboard, a review board or a tracker, and it opens here, beside your work.",
  ownTab: "This app opens in its own tab.", opening: (/** @type {string} */ name) => `Opening ${name}…`,
  // About this app: its README, how to get the most out of it (only where the app ships one).
  about: "About", aboutKind: "About", aboutNone: "This app has no About page here.", aboutTooLarge: "This app’s About page is too large to show here.",
  aboutUnread: "Its About page couldn’t be read just now.",
  // Apps this Studio ships that are off (Core's rig ui enable-app). Turn on only: the SDK can't take an app back out yet.
  offTitle: "Ready to turn on", offLede: "These come with this Studio and are off. Turn one on and it opens here.",
  turnOn: "Turn on", turningOn: "Turning on…", offHere: (/** @type {string} */ name) => `${name} is off on this computer.`,
  restarting: (/** @type {string} */ name) => `Turning on ${name}. Studio restarts for a moment, then it opens here.`,
  notListed: (/** @type {string} */ name) => `${name} is on, but Studio hasn't listed it yet. Check Apps again in a moment.`,
  // What the page last read, never a verdict: Core's queued turn-on has no deadline (it waits behind a Studio repair or start), so it can
  // still finish after this wait ends (CodeRabbit on #5681).
  notTurnedOn: (/** @type {string} */ name) => `Studio's list shows ${name} off right now. If the turn-on is still under way, check Apps in a moment.`,
  turnUnchecked: (/** @type {string} */ name) => `Studio couldn't read whether ${name} is on just now. If the turn-on is still under way, check Apps in a moment.`,
  turnedPending: (/** @type {string} */ name) => `${name} is on. It shows up here in a moment.`,
  turnedFailed: (/** @type {string} */ name, /** @type {string} */ why) => `${name} was turned on but didn't start: ${why}`,
  turnUnknown: "It couldn’t be turned on just now.",
});
const short = (/** @type {unknown} */ who) => String(who ?? "").split("@")[0];

// Apps draws through the template layer: the sidebar keeps one render root, so drawing it again (Archived opened, a search, the
// list refreshed after Archive) updates only what changed; rows are keyed, so the control you pressed stays the same element.
const slots = new WeakMap();
function show(el, tpl) { if (slots.get(el)?.parentNode !== el) slots.set(el, mount(el)); render(tpl, slots.get(el)); }
// The main area is drawn fresh each time (the place, or an app's frame and the archive controls it then sets by hand).
const fresh = (el, tpl) => { slots.delete(el); render(tpl, mount(el)); };
// A failed read says so plainly, with a way to try again; the status code goes to the console, never the page.
const LOAD_FAILED = "Apps can't be loaded right now.";
async function list(ctx, signal) {
  const r = await ctx.api("/api/studio/apps", { signal });
  if (r.ok !== false) return r;
  if (r.status) console.warn(`studio-ui: apps read failed (${r.status})`);
  return { ...r, apps: [], why: LOAD_FAILED, failed: true };
}
/** The apps this Studio ships that are off and not already listed: [{ id, name }]. Any failed read is none (the place stays as it was). */
async function offApps(ctx, signal, apps) {
  const r = await Promise.resolve(ctx.api("/api/studio/apps/shipped", { signal })).catch(() => null);
  if (!r || r.ok === false || !Array.isArray(r.apps)) return [];
  const listed = new Set((apps ?? []).map((a) => a.id));
  return r.apps.filter((a) => a && typeof a.id === "string" && a.on !== true && !listed.has(a.id)).map((a) => ({ id: a.id, name: typeof a.name === "string" && a.name ? a.name : a.id }));
}
/** How long Turn on waits for Studio to come back from its restart with the app listed: a read every pollMs, for up to limitMs. */
export const TURN_ON = { pollMs: 2000, limitMs: 120_000, finalMs: 10_000, answerMs: 30_000 };
/** p's answer, or null if it hasn't come within ms (a stalled read never holds the wait). */
const within = (/** @type {any} */ p, /** @type {number} */ ms) => Promise.race([Promise.resolve(p).catch(() => null), new Promise((resolve) => setTimeout(() => resolve(null), Math.max(0, ms)))]);
/** Off apps, each with Turn on, drawn into `slot` and redrawn as each one turns on. On, an app opens here (`open`); not yet reported,
 *  the rail is refreshed and it says so; failed or refused, it says why beside the app. While one turns on its button is aria-disabled
 *  (not disabled, so the focus a person put there stays). */
function offSection(slot, off, ctx, signal, { heading = true, open = (/** @type {string} */ id) => ctx.go(ctx.href({ app: id })) } = {}) {
  /** @type {Map<string, { busy?: boolean, msg?: string, done?: boolean }>} */ const st = new Map();
  const turn = async (/** @type {{ id: string, name: string }} */ a) => {
    const s = st.get(a.id) ?? {}; if (s.busy || s.done) return;
    // A direct link's initial "is off" read is no longer current once a turn-on begins. Its result is reported beside the button.
    slot.parentElement?.querySelector("[data-app-off-intro]")?.remove();
    st.set(a.id, { busy: true }); draw();
    // The ask itself is bounded too (CodeRabbit round 2 on #5681): no answer in TURN_ON.answerMs means the turn-on may be under way, so it
    // waits for Apps to list the app, as for an answer lost on the way, rather than staying on "Turning on…".
    const r = await Promise.race([Promise.resolve(ctx.api("/api/studio/apps/turn-on", { method: "POST", body: { id: a.id } })).catch(() => null),
      new Promise((resolve) => setTimeout(() => resolve({ state: "unknown" }), TURN_ON.answerMs))]);
    if (signal.aborted) return;
    const name = typeof r?.name === "string" && r.name ? r.name : a.name;
    if (r?.state === "active") { st.set(a.id, { done: true }); ctx.refreshSidebar?.(); open(a.id); return; }
    // Restarting, or an answer lost on the way (this machine stopped answering, a gateway in front of it lost it, or Core's answer to this
    // Studio was lost): the turn-on may be under way, so wait for Apps to list it.
    // So is a success with no state the page knows: the host answered, but the browser couldn't read its body (api gives a bare { ok: true }),
    // so whether Core turned it on isn't known (CodeRabbit on #5681).
    const unreadOk = !!r && r.ok !== false && !["active", "restarting", "unknown", "failed", "pending"].includes(r.state);
    if (r?.state === "restarting" || r?.state === "unknown" || unreadOk || (r?.ok === false && (r?.status === 0 || r?.unreached === true))) {
      // Core restarts the Studio with the app on (an app that brings a provider only starts with the Studio). Reads fail while it's down;
      // once Apps lists the app, it opens.
      st.set(a.id, { busy: true, msg: AWORDS.restarting(name) }); draw();
      // One wall-clock deadline for the whole wait, reads included: a read that stalls is given up when time runs out.
      const deadline = Date.now() + TURN_ON.limitMs;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(TURN_ON.pollMs, Math.max(0, deadline - Date.now())))); if (signal.aborted) return;
        const now = await within(ctx.api("/api/studio/apps"), deadline - Date.now()); if (signal.aborted) return;
        if (Array.isArray(now?.apps) && now.apps.some((/** @type {any} */ x) => x?.id === a.id)) { st.set(a.id, { done: true }); ctx.refreshSidebar?.(); open(a.id); return; }
      }
      // The wait ended without Apps listing it. Say it's on only if Core's list says so: a turn-on that failed after its answer wrote nothing,
      // so then Turn on comes back.
      const shipped = await within(ctx.api("/api/studio/apps/shipped"), TURN_ON.finalMs); if (signal.aborted) return;
      const on = shipped?.ok !== false && Array.isArray(shipped?.apps) ? shipped.apps.find((/** @type {any} */ x) => x?.id === a.id)?.on : undefined;
      st.set(a.id, on === true ? { done: true, msg: AWORDS.notListed(name) } : { msg: on === false ? AWORDS.notTurnedOn(name) : AWORDS.turnUnchecked(name) }); ctx.refreshSidebar?.(); draw(); return;
    }
    if (r?.state === "failed") st.set(a.id, { done: true, msg: AWORDS.turnedFailed(name, typeof r.error === "string" && r.error ? r.error : "the Studio gave no reason") });
    else if (r?.state === "pending") { st.set(a.id, { done: true, msg: AWORDS.turnedPending(name) }); ctx.refreshSidebar?.(); }
    else st.set(a.id, { msg: typeof r?.why === "string" && r.why ? r.why : AWORDS.turnUnknown });
    draw();
  };
  const row = (/** @type {{ id: string, name: string }} */ a) => { const s = st.get(a.id) ?? {};
    return html`<li class="ap-offrow" data-app-off=${a.id}><span class="ap-offname">${a.name}</span>${s.done ? nothing : html`<button class="or-btn small" type="button" data-turn-on=${a.id} aria-disabled=${s.busy ? "true" : nothing} @click=${() => turn(a)}>${s.busy ? AWORDS.turningOn : AWORDS.turnOn}</button>`}<span class="ap-msg" role="status">${s.msg ?? ""}</span></li>`; };
  const draw = () => { if (!signal.aborted) show(slot, html`${heading ? html`<div class="v2-sec"><h2 class="v2-sech"><b>${AWORDS.offTitle}</b></h2></div><p class="v2-sub">${AWORDS.offLede}</p>` : nothing}<ul class="ap-offlist">${repeat(off, (a) => a.id, row)}</ul>`); };
  draw();
}
// An app's mark: its app.json "icon" (a kit registry name) as <or-icon>; otherwise its older Unicode "glyph"; otherwise nothing. An icon name
// the registry doesn't know falls back to the glyph, so nothing is ever blank by mistake. The card draws it larger (size).
export const appMark = (a, size = 14) => a?.icon && Object.hasOwn(ICONS, a.icon) ? html`<span class="gl" aria-hidden="true"><or-icon name=${a.icon} size=${String(size)}></or-icon></span>`
  : a?.glyph ? html`<span class="gl" aria-hidden="true">${a.glyph}</span>` : "";
// An app's group: its app.json category. "studio" is the Apps manifests' generic built-in marker (about 35 of them; nothing else reads it),
// shown as "Machine": a machine is never "a Studio".
export const folderOf = (a) => (a.folder === "product" ? "Your product" : a.folder === "studio" ? "Machine" : a.folder || "Tools");
/** An app framed by this Studio's own path gets the page's #… too, so a link such as /apps/herdr#rig=team opens the app on that rig.
 *  An app on its own origin gets only its own address. @param {string} frame */
export const frameAt = (frame, hash = typeof location === "object" ? location.hash : "") =>
  String(frame ?? "").startsWith("/") && /^#./.test(String(hash ?? "")) ? `${String(frame).split("#")[0]}${hash}` : frame;

/** The live apps by group, in the sidebar's and the cards' order: Your product first, then the rest by name. */
export function groupsOf(apps) {
  const live = (apps ?? []).filter((a) => !a.archived), names = [...new Set(live.map(folderOf))];
  return names.sort((x, y) => (x === "Your product" ? -1 : y === "Your product" ? 1 : x.localeCompare(y))).map((name) => ({ name, items: live.filter((a) => folderOf(a) === name) }));
}
const ARCHIVE_UNKNOWN = "The archive list couldn’t be read. Some apps may appear outside Archived until it’s available again.";

// A classic Studio app framed here (Set up) talks to the classic shell in two ways, both answered here:
//   - postMessage {t: "open-surface", id} opens another app (Set up's "Connect your AI account" -> sign-in, "Connect 1Password" ->
//     connections). Only from this place's own frame and origin, and only an app this Studio lists; otherwise it says so.
//   - window.top.__collabShellPanel, the classic shell's one operator panel ("Say hello", "Ask your operator"), becomes the lead's
//     conversation. There's no introduction to request (no begin()), so the person says hello there; Set up ticks on the lead's reply.
// The SDK's header contract (contract/shell-protocol.md, "The header splits in half", "at most SIX actions"): an app
// DECLARES its half of the header with {t:"header", title?, crumb?, actions?:[{id,label,on?}]}; the shell renders it and returns a click as
// {t:"header-action", id}. Every field is optional and an absent one keeps the default (the manifest's name and hint); an absent crumb is not
// an empty one. More than six actions: the first six show, a console warning names the dropped ids, and {t:"header-overflow"} goes back.
export const HEADER_ACTIONS_MAX = 6;
/** A header message's state, or null if it isn't one: { title?, crumb?, actions, dropped, declared }. Malformed entries are skipped. */
export function headerState(data) {
  if (!data || typeof data !== "object" || data.t !== "header") return null;
  const out = /** @type {{ title?: string, crumb?: string, actions: {id: string, label: string, on: boolean}[], dropped: string[], declared: number }} */ ({ actions: [], dropped: [], declared: 0 });
  if (typeof data.title === "string") out.title = data.title.slice(0, 120);
  if (typeof data.crumb === "string") out.crumb = data.crumb.slice(0, 200);
  const all = Array.isArray(data.actions) ? data.actions.filter((x) => x && typeof x.id === "string" && x.id && typeof x.label === "string" && x.label)
    .map((x) => ({ id: x.id.slice(0, 64), label: x.label.slice(0, 40), on: x.on === true })) : [];
  out.declared = all.length; out.actions = all.slice(0, HEADER_ACTIONS_MAX); out.dropped = all.slice(HEADER_ACTIONS_MAX).map((x) => x.id);
  return out;
}

/** Where an app's open-surface message goes: { app } for a listed app, { missing } otherwise, null if it isn't one. */
export function surfaceTarget(apps, data) {
  if (!data || typeof data !== "object" || data.t !== "open-surface") return null;
  const id = String(data.id ?? "");
  return (apps ?? []).some((x) => x.id === id) ? { app: id } : { missing: id };
}
/** The project app's sign-in round trip: the SDK project-app server's existing
 *  /_openrig/auth-return completes the app's sign-in at TOP level on the app's own host, then 303s back to <studio origin>/?s=<app> (only to the
 *  --studio-origin it was started with, only for its --app). The shell sends /?s=<app> to Apps with that app open, and the frame loads
 *  signed in. Null when the app has no https url or no app id, or when it's on the Studio's own origin (a preview served
 *  same-origin by the Apps preview proxy has no project-app server, so there's no round trip to make). */
export function authReturnHref(app, studioOrigin) {
  if (!app?.own || typeof app.surface !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(app.surface)) return null;
  if (String(app.frame ?? "").startsWith("/")) return null;   // the host framed it by path: it's this Studio's own address, no round trip
  let o; try { o = new URL(app.url).origin; } catch { return null; }
  if (!/^https:\/\/[A-Za-z0-9.-]+(:\d{1,5})?$/.test(o) || !/^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?$/.test(String(studioOrigin)) || o === studioOrigin) return null;
  return `${o}/_openrig/auth-return?studio=${encodeURIComponent(`${studioOrigin}/?s=${app.surface}`)}`;
}
/** An app's address as the card shows it: no scheme and no trailing slash, e.g. shop-app.example.com. */
export const shownAddress = (url) => String(url ?? "").replace(/^https?:\/\//i, "").replace(/\/$/, "");
/** An app's address key (a project app once came back to /apps/local-preview): the project app is addressed by its own round-trip
 *  id (e.g. /apps/shop), unless a catalog app already has that id, in which case it keeps 'local-preview' so both stay reachable. */
export function keyOf(a, apps) {
  return a?.own && typeof a.surface === "string" && a.surface && !(apps ?? []).some((x) => x !== a && x.id === a.surface) ? a.surface : a?.id;
}
/** The app /apps/<key> names: an app with that id, else the project app whose id for the round trip is that key. Coming BACK from the
 *  round trip (returning), the project app with that round-trip id comes first: the SDK server returns to its own --app, so a catalog app
 *  that happens to share the id must not take its place. */
export function appFor(apps, key, { returning = false } = {}) {
  const own = (apps ?? []).find((x) => x.own && x.surface === key), byId = (apps ?? []).find((x) => x.id === key);
  return (returning ? own ?? byId : byId ?? own) ?? null;
}
/** The classic operator panel's shape, opening this Studio's lead conversation instead. */
export function operatorPanel(ctx) {
  return { ready: Promise.resolve(), roster: () => ({ defaults: { "*": ctx.lead } }),
    openOn: async () => { if (!ctx.lead) return false; ctx.go(ctx.href({ agent: ctx.lead })); return true; } };
}

/** What a card says under the name: the summary; the product app's own note when its summary only repeats its group. */
const cardLine = (a) => (a.note && (!a.sub || a.sub === folderOf(a) || a.sub === "Local preview") ? a.note : a.sub === folderOf(a) ? "" : a.sub ?? "");
/** The card's big mark: the app's icon or glyph; otherwise its name's first letter (drawn, not data). */
const bigMark = (a) => appMark(a, 28) || html`<span class="gl ap-initial" aria-hidden="true">${[...String(a.name ?? "").trim()][0]?.toUpperCase() ?? ""}</span>`;

/** Over this many live apps (and more than one group), the cards are grouped under headings. */
export const SECTION_OVER = 9;
/** The place: a head (Apps, the lede and the count) and a card per live app, grouped as the sidebar is. An app that ships a README has a
 * quiet About link on its card (aboutHref), above the card's own link.
 * @param {{ apps: any[], href: (key: string) => string, aboutHref?: (a: any) => string }} o */
export function placeTpl({ apps, href, aboutHref }) {
  const groups = groupsOf(apps), n = groups.reduce((s, g) => s + g.items.length, 0);
  const keeper = namesOf(apps.map((/** @type {any} */ x) => x?.by).filter((x) => typeof x === "string" && x));   // the cards' keepers, read apart
  const card = (a) => html`<article class="or-card link ap-card" data-app=${keyOf(a, apps)}><div class="or-card-thumb ap-thumb">${bigMark(a)}</div><div class="or-card-body"><div class="ap-cardhead"><h2 class="ap-name"><a class="or-card-link" href=${href(keyOf(a, apps))}><span class="or-cover-text">${a.name}</span></a></h2><span class="ap-cat">${folderOf(a)}</span></div>${
    cardLine(a) ? html`<p class="ap-desc">${cardLine(a)}</p>` : nothing}<div class="ap-foot"><span class="ap-kept">${a.by ? AWORDS.keptBy(keeper(a.by)) : a.url ? html`<span class="ap-url">${shownAddress(a.url)}</span>` : nothing}</span>${
    a.readme === true && aboutHref ? html`<a class="or-link ap-about" href=${aboutHref(a)} data-app-about=${a.id}>${AWORDS.about}</a>` : nothing}<span class="ap-go" aria-hidden="true">${AWORDS.open} →</span></div></div></article>`;
  // The board's sweet spot (a screen of cards) is one grid; a larger set is a grid per group, headed as the sidebar is, so it scans.
  const sectioned = n > SECTION_OVER && groups.length > 1;
  return html`<div class="v2-page ap-page" data-apps><header class="v2-head"><div class="v2-headtext"><h1 class="v2-title">${AWORDS.title}</h1><p class="v2-sub">${AWORDS.lede}${n ? ` · ${AWORDS.count(n, groups.length)}` : ""}</p></div></header>${
    !n ? html`<div class="ap-none"><p class="v2-sub">${AWORDS.none}</p></div>`
    : sectioned ? repeat(groups, (g) => g.name, (g) => html`<section class="v2-section ap-section" data-group=${g.name}><div class="v2-sec"><h2 class="v2-sech"><b>${g.name}</b></h2><span class="v2-secmeta">${AWORDS.count(g.items.length, 1)}</span></div><div class="ap-grid">${repeat(g.items, (a) => keyOf(a, apps), card)}</div></section>`)
    : html`<div class="ap-grid">${repeat(groups.flatMap((g) => g.items), (a) => keyOf(a, apps), card)}</div>`}</div>`;
}

// The sidebar's search, kept across redraws of the place (a person types, then opens an app).
let sideQuery = "";

export default /** @satisfies {import("../../types").Place} */ ({
  id: "apps", label: "Apps", glyph: "apps", order: 60, sideButton: "Apps",
  parse(segments) {
    return segments.length > 1 ? null : { app: segments[0] ?? "" };
  },
  href(r = {}) { return r.app ? `/${encodeURIComponent(r.app)}` : ""; },
  // About this app: its README in the Studio's one drawer, beside whatever is open (?peek=app-about:<id>). Markdown is rendered
  // escape-first, as Files renders it, with no links into this machine's files or apps (it's the app's text, not the person's).
  peekKinds: ["app-about"],
  async peek(el, target, ctx, signal) {
    const v = await aboutOf(String(target?.ref ?? ""), ctx, signal); if (!v || signal.aborted) return null;
    render(v.tpl, el);
    return v.head;
  },

  async sidebar(el, route, ctx, signal) {
    const { apps, why, archive, failed } = await list(ctx, signal); if (signal.aborted) return;
    const unknown = archive?.state === "unknown";
    const archived = apps.filter((a) => a.archived);
    // Who builds a new app, in the person's words: a kernel seat by its KERNEL-WORDS name ("your Operator", not
    // "ask operator-agent"), else the lead's short name.
    const lead = ctx.lead ? ((k) => (k ? `your ${k}` : short(ctx.lead)))(kernelNameOf(ctx.lead)) : "";
    // The board's "/" shows in the field (its .or-key hint); the shell's one installSearchKey (kit 1.13.0) moves focus there.
    const draw = () => {
      if (signal.aborted) return;
      const q = sideQuery.trim().toLowerCase(), hit = (a) => !q || String(a.name).toLowerCase().includes(q) || folderOf(a).toLowerCase().includes(q);
      const open = ctx.store.get("archivedOpen", archived.some((a) => keyOf(a, apps) === route.app)) || (!!q && archived.some(hit));
      const groups = groupsOf(apps).map((g) => ({ ...g, items: g.items.filter(hit) })).filter((g) => g.items.length);
      const rowAt = (a, level) => html`<div class="or-tree-row" data-level=${String(level)}><a class="or-tree-item" href=${ctx.href({ app: keyOf(a, apps) })} aria-current=${route.app === keyOf(a, apps) ? "page" : nothing}><span class="or-tree-icon">${appMark(a)}</span><span class="or-tree-label">${a.name}</span></a></div>`;
      const row = (a) => rowAt(a, 0);
      const group = (/** @type {{ name: string, items: any[] }} */ g) => { const items = g.items; return html`<h3 class="or-tree-head">${g.name}</h3>${repeat(items, (a) => keyOf(a, apps), row)}`; };
      const shownArchived = archived.filter(hit);
      // Archived: hidden, not deleted. Opening or closing it draws the sidebar again in place: its button is the same element, so focus stays.
      const fold = archived.length || unknown ? html`<div class="or-tree-row ap-foldrow" data-level="0"><button class="or-tree-item ap-fold" type="button" data-folder="Archived" aria-expanded=${String(open)} aria-controls="ap-archived" @click=${() => { ctx.store.set("archivedOpen", !open); draw(); }}><span class="or-tree-toggle" aria-hidden="true"></span><span class="or-tree-label">${AWORDS.archived}</span><span class="or-tree-count c">${unknown ? "?" : archived.length}</span></button></div><div class="or-tree-group" id="ap-archived" ?hidden=${!open}>${open ? repeat(shownArchived, (a) => keyOf(a, apps), (a) => rowAt(a, 1)) : nothing}</div>` : nothing;
      show(el, html`<div class="v2-side ap-side"><label class="or-search"><or-icon name="search" size="14"></or-icon><input type="search" data-app-find placeholder=${AWORDS.find} aria-label=${AWORDS.find} autocomplete="off" .value=${sideQuery} @input=${(/** @type {any} */ e) => { sideQuery = e.target.value; draw(); }}><kbd class="or-key" aria-hidden="true">/</kbd></label><nav class="or-tree ap-tree" aria-label=${AWORDS.title}>${
        html`<div class="or-tree-row" data-level="0"><a class="or-tree-item" href=${ctx.href({ app: "" })} aria-current=${route.app ? nothing : "page"}><span class="or-tree-icon"><or-icon name="apps" size="14"></or-icon></span><span class="or-tree-label"><b>${AWORDS.all}</b></span>${apps.length - archived.length ? html`<span class="or-tree-count">${apps.length - archived.length}</span>` : nothing}</a></div>`}${
        repeat(groups, (g) => g.name, group)}${fold}${
        q && !groups.length && !shownArchived.length ? html`<p class="v2-none">${AWORDS.noMatch}</p>` : nothing}${
        unknown ? html`<p class="v2-none" role="status">${ARCHIVE_UNKNOWN}</p><button class="or-btn small ap-recheck" type="button" data-recheck @click=${() => this.sidebar(el, route, ctx, signal)}>Check again</button>` : nothing}${
        !failed && !apps.length ? html`<p class="v2-none">${AWORDS.none}</p>` : nothing}${
        lead ? html`<div class="or-tree-row" data-level="0"><a class="or-tree-item ap-new" href=${ctx.href({ agent: ctx.lead })} title=${AWORDS.askTitle(lead)}><span class="or-tree-icon"><or-icon name="add" size="14"></or-icon></span><span class="or-tree-label">${AWORDS.newApp}</span><span class="or-tree-meta">${AWORDS.ask(lead)}</span></a></div>` : nothing}</nav></div>`);
    };
    draw();
  },

  async main(el, route, ctx, signal) {
    // The shell marks a /?s=<app> return for this place (web/shell/app.mjs boot). Read and cleared FIRST, before any await, so an aborted or
    // failed draw can never leave it for a later ordinary visit to /apps/<that id>.
    const mark = ctx.store.get("return"); if (mark !== null) ctx.store.set("return", null);
    const head = html`<header class="v2-head"><div class="v2-headtext"><h1 class="v2-title">${AWORDS.title}</h1></div></header>`;
    const { apps, why, archive, failed } = await list(ctx, signal); if (signal.aborted) return;
    if (failed) { fresh(el, html`<div class="v2-page ap-page">${head}<p class="v2-sub">${LOAD_FAILED}</p><button class="or-btn small ap-again" type="button" data-apps-again="1">Check again</button></div>`); /** @type {HTMLButtonElement} */ (el.querySelector("[data-apps-again]")).onclick = () => ctx.go(location.pathname + location.search, { replace: true }); return; }
    // The place: every live app as a card.
    if (!route.app) {
      fresh(el, apps.length ? placeTpl({ apps, href: (key) => ctx.href({ app: key }), aboutHref: (a) => ctx.href({ app: "", peek: { kind: "app-about", ref: a.id } }) }) : html`<div class="v2-page ap-page">${head}${emptyTpl(ctx)}</div>`);
      // Then the apps this Studio ships that are off, under the cards (drawn once read, so the cards never wait on it).
      const off = await offApps(ctx, signal, apps); if (signal.aborted || !off.length) return;
      const slot = document.createElement("section"); slot.className = "v2-section ap-offsec"; slot.dataset.appsOff = "";
      el.querySelector(".ap-page")?.append(slot); offSection(slot, off, ctx, signal);
      return;
    }
    const returning = mark === route.app;
    const a = appFor(apps, route.app, { returning });
    if (a && keyOf(a, apps) !== route.app) { ctx.go(ctx.href({ app: keyOf(a, apps) }), { replace: true }); return; }   // its own address
    if (!a) {
      // A link to an app this Studio ships but has off (an agent's "open Observatory"): say so, with Turn on, which opens it here.
      const off = (await offApps(ctx, signal, apps)).find((x) => x.id === route.app); if (signal.aborted) return;
      fresh(el, html`<div class="v2-page ap-page">${head}<p class="v2-sub" data-app-off-intro>${off ? AWORDS.offHere(off.name) : why || AWORDS.gone}</p>${off ? html`<div class="ap-offsec" data-apps-off></div>` : nothing}</div>`);
      const slot = off ? el.querySelector("[data-apps-off]") : null;
      // Turned on, it opens at the link's own place: the page's #… (an app's deep link, /apps/herdr#rig=pm&seat=build) goes with it.
      if (off && slot) offSection(/** @type {HTMLElement} */ (slot), [off], ctx, signal, { heading: false, open: (id) => ctx.go(ctx.href({ app: id }) + (typeof location === "object" ? location.hash : ""), { replace: true }) });
      return;
    }
    // A project app on its own origin can't finish its sign-in inside the frame (a blank frame used to show until
    // 'Sign in to …' was clicked). As the SDK shell does (shell.html projectAuth), the first open in this tab makes the round trip
    // at top level by itself, once per app per tab, and comes back here signed in. No sessionStorage: no automatic trip. Only where navigation
    // exists (a stub without location.assign threw); if it throws, the frame draws.
    const autoBack = a.own && !returning ? authReturnHref(a, location.origin) : null;
    if (autoBack && typeof globalThis.location?.assign === "function") {
      const k = `openrig.appAuth.${a.surface}`; let done = true;
      try { done = globalThis.sessionStorage.getItem(k) === "1"; if (!done) globalThis.sessionStorage.setItem(k, "1"); } catch { done = true; }
      if (!done) {
        try { fresh(el, html`<div class="v2-page ap-page">${head}<p class="v2-sub">${AWORDS.opening(a.name)}</p></div>`); location.assign(autoBack); return; }
        catch { /* navigation refused: draw the frame below */ }
      }
    }
    // The project app runs on its own origin behind its own sign-in: classic Home's Local guidance, since a framed
    // sign-in can't complete until it's been done once at top level.
    const signin = a.own ? ((back) => back
      ? html`<p class="ap-note">Blank, or asking you to sign in? <a class="or-link" href=${back} data-app-signin>Sign in to ${a.name}</a> and you’ll come back here, or <button class="or-btn small" type="button" data-app-reload>Reload</button></p>`
      : html`<p class="ap-note">Blank, or asking you to sign in? Open it in its own tab once, then <button class="or-btn small" type="button" data-app-reload>Reload</button></p>`)(authReturnHref(a, location.origin)) : "";
    const by = a.by ? short(a.by) : "";
    // One short row (Studio's header gets out of the way of the app's own): Apps › the name, an "archived" chip when it
    // is, any crumb or actions the app declares, Open in a new tab (its address in the tooltip), and "…" with About, Talk to <keeper> and
    // Archive at every width. The summary, the keeper and the address are in About (aboutOf), so the app's own bar is the only bar under it.
    fresh(el, html`<div class="ap-open"><header class="ap-head"><div class="ap-headtext"><nav class="or-crumbs" aria-label="Breadcrumb"><ol><li><a href=${ctx.href({ app: "" })}>${AWORDS.title}</a></li><li><span>${folderOf(a)}</span></li></ol></nav><h1 class="ap-title" title=${folderOf(a)}><span class="ap-mark">${appMark(a, 20)}</span><span id="apptitle">${a.name}</span></h1><span class="ap-crumb" id="appcrumb"></span><span class="or-chip ap-chip" id="archstate">${a.archived ? AWORDS.isArchived : ""}</span></div><div class="ap-actions"><span class="ap-appacts" id="appactions" role="group" aria-label=${`${a.name} actions`}></span>${
      a.url ? html`<a class="or-btn small" href=${a.url} target="_blank" rel="noopener" title=${shownAddress(a.url)} data-app-newtab>${AWORDS.newTab}<or-icon name="external" size="14"></or-icon><span class="or-sr"> (opens in a new tab)</span></a>` : nothing}${
      html`<or-menu class="ap-more" label=${`More for ${a.name}`}><details class="or-menu"><summary aria-label=${`More for ${a.name}`}><or-icon name="more" size="18"></or-icon></summary><div class="or-menu-panel" role="menu" aria-label=${`More for ${a.name}`}><a role="menuitem" href=${ctx.href({ app: route.app, peek: { kind: "app-about", ref: a.id } })} data-app-about=${a.id}>${AWORDS.about}</a>${
        by ? html`<a role="menuitem" href=${ctx.href({ agent: a.by })} data-app-talk>${AWORDS.talk(by)}</a>` : nothing}<button role="menuitem" type="button" id="archbtn" title=${a.archived ? "Show it with your apps again" : "Hide it in Archived; nothing about the app changes"}>${a.archived ? AWORDS.restore : AWORDS.archive}</button></div></details></or-menu>`}</div></header>${
      // The box owner's one-line note for the preview (why this Studio has two apps; the host passes it as a.note), plain text.
      a.note ? html`<p class="ap-note" data-app-note>${a.note}</p>` : ""}${signin}<div class="ap-frame">${a.frame ? html`<iframe title=${a.name} src=${frameAt(a.frame)} allow=${a.own ? "clipboard-read; clipboard-write" : nothing} style="flex:1;border:0;width:100%;min-height:0;background:var(--bg);color-scheme:normal"></iframe>` : html`<p class="v2-sub ap-empty">${a.url ? AWORDS.ownTab : AWORDS.gone}</p>`}</div><span class="ap-msg" id="archmsg" role="status"></span><button class="or-btn small ap-recheck" type="button" id="archcheck">Check again</button></div>`);
    el.querySelector("[data-app-reload]")?.addEventListener("click", () => { const f = /** @type {HTMLIFrameElement | null} */ (el.querySelector("iframe")); if (f) { f.style.colorScheme = "normal"; f.src = frameAt(a.frame); } });
    const btn = /** @type {HTMLButtonElement | null} */ (el.querySelector("#archbtn")), msg = el.querySelector("#archmsg");
    const frame = /** @type {HTMLIFrameElement | null} */ (el.querySelector("iframe"));
    // No white flash while an app loads: until its page arrives the frame is transparent over the theme's background (a loading page has
    // the normal colour scheme, and a dark frame around it would paint it an opaque white). Once loaded, the frame takes the page's dark
    // scheme again, so an app that doesn't say it's dark still gets the white page it was drawn on, and a dark app shows its own colours.
    frame?.addEventListener("load", () => { frame.style.colorScheme = ""; });
    if (frame && !a.own) {   // the project app is another origin and never speaks to the shell
      const titleEl = el.querySelector("#apptitle"), crumbEl = el.querySelector("#appcrumb"), actionsEl = el.querySelector("#appactions");
      const reply = (m) => frame.contentWindow?.postMessage(m, location.origin);
      const onMsg = (e) => {
        if (e.source !== frame.contentWindow || e.origin !== location.origin) return;
        const h = headerState(e.data);
        if (h) {
          titleEl.textContent = h.title ?? a.name; crumbEl.textContent = h.crumb ?? "";   // the summary is in About now; the row shows only a crumb the app declares
          render(html`${repeat(h.actions, (x) => x.id, (x) => html`<button class="or-btn small" type="button" data-header-action=${x.id} aria-pressed=${x.on ? "true" : nothing} @click=${() => reply({ t: "header-action", id: x.id })}>${x.label}</button>`)}`, actionsEl);
          if (h.dropped.length) {
            console.warn(`${a.name}: the header shows at most ${HEADER_ACTIONS_MAX} actions; dropped ${h.dropped.join(", ")}`);
            reply({ t: "header-overflow", limit: HEADER_ACTIONS_MAX, declared: h.declared, dropped: h.dropped });
          }
          return;
        }
        const to = surfaceTarget(apps, e.data); if (!to) return;
        if (to.app) ctx.go(ctx.href({ app: to.app })); else msg.textContent = "That app isn’t available on this machine.";
      };
      window.addEventListener("message", onMsg);
      // The classic shell's property is the panel's PROMISE (Set up does `await window.top.__collabShellPanel`, never calls it).
      const panel = Promise.resolve(operatorPanel(ctx));
      window.__collabShellPanel = panel;
      signal.addEventListener("abort", () => { window.removeEventListener("message", onMsg); if (window.__collabShellPanel === panel) delete window.__collabShellPanel; }, { once: true });
    }
    const recheck = el.querySelector("#archcheck");
    const draw = (unknown, why = "") => {
      el.querySelector("#archstate").textContent = a.archived === true ? AWORDS.isArchived : "";
      // A menu item that can't be chosen stays reachable (the kit's menu: aria-disabled, so its note is heard), and a click does nothing.
      btn.setAttribute("aria-disabled", String(unknown)); btn.textContent = a.archived ? AWORDS.restore : AWORDS.archive;
      btn.title = a.archived ? "Show it with your apps again" : "Hide it in Archived; nothing about the app changes";
      msg.textContent = unknown ? ARCHIVE_UNKNOWN : why; recheck.hidden = !unknown;
    };
    draw(archive?.state === "unknown");
    recheck.onclick = async () => {
      const r = await list(ctx, signal); if (signal.aborted) return;
      const fresh = r.apps?.find((x) => x.id === a.id);
      if (fresh) a.archived = fresh.archived;
      draw(r.ok === false || r.archive?.state === "unknown", r.why);
      ctx.refreshSidebar();
    };
    btn.onclick = async () => {
      if (btn.getAttribute("aria-disabled") === "true") return;
      btn.setAttribute("aria-disabled", "true");
      const r = await ctx.api(`/api/studio/apps/${encodeURIComponent(a.id)}/${a.archived ? "restore" : "archive"}`, { method: "POST", body: {} });
      if (signal.aborted) return;
      if (r.ok === false) { draw(true, r.why); msg.textContent = r.why || ARCHIVE_UNKNOWN; return; }
      a.archived = r.archived; draw(false, a.archived ? "Moved to Archived. The app is still open." : "Restored to your apps.");
      ctx.refreshSidebar();
    };
  },
});

/** About this app, for the drawer: what the open app's row used to carry (its summary, who keeps it, its address, archived), read from the
 * apps list, then its README read and rendered (escape-first, no links into this machine's files or apps), headed About <name>. An app the
 * list says has no README isn't asked for one. An app without one (404) shows only what the list says, or says it has no About page when
 * the list says nothing; one too large to show (413) says so, and any other failed read says that instead. It reads the status, as ctx.api
 * answers a refusal ({ ok: false, status, why }: the shell passes no code). -> { head, tpl } (null if aborted). */
export async function aboutOf(id, ctx, signal) {
  const listed = await Promise.resolve(list(ctx, signal)).catch(() => null); if (signal?.aborted) return null;
  const a = (Array.isArray(listed?.apps) ? listed.apps : []).find((x) => x?.id === id) ?? null;
  const r = a && a.readme !== true ? { ok: false, status: 404 }
    : await Promise.resolve(ctx.api(`/api/studio/apps/${encodeURIComponent(id)}/readme`)).catch(() => null); if (signal?.aborted) return null;
  const head = { kind: AWORDS.aboutKind, name: a?.name || (typeof r?.name === "string" && r.name ? r.name : id) };
  const facts = aboutFacts(a);
  if (!r || r.ok !== true || typeof r.text !== "string") {
    const line = r?.status === 404 ? (facts === nothing ? AWORDS.aboutNone : "") : r?.status === 413 ? AWORDS.aboutTooLarge : AWORDS.aboutUnread;
    return { head, tpl: html`${facts}${line ? html`<p class="v2-sub" role="status" data-app-about-none>${line}</p>` : nothing}` };
  }
  const rendered = await markdown(r.text, { ctx, localFiles: false, appLinks: false, signal }); if (signal?.aborted) return null;
  return { head, tpl: html`${facts}<article class="doc" data-app-about-doc>${trusted(rendered)}</article>` };
}
/** The top of About: the app's summary (not when it's only its group's name), then Kept by <keeper>, its address (a link, in a new tab) and
 *  archived, as far as the list says. Nothing when it says none of them. */
export function aboutFacts(/** @type {any} */ a) {
  if (!a) return nothing;
  const summary = typeof a.sub === "string" && a.sub && a.sub !== folderOf(a) ? a.sub : "", by = a.by ? short(a.by) : "";
  if (!summary && !by && !a.url && a.archived !== true) return nothing;
  return html`<div class="ap-facts" data-app-about-facts>${summary ? html`<p class="ap-desc" data-app-about-summary>${summary}</p>` : nothing}${
    by || a.url || a.archived === true ? html`<p class="ap-note"><span class="ap-part">${by ? AWORDS.keptBy(by) : ""}</span>${
      a.url ? html`<span class="ap-part"><a class="or-link ap-url" href=${a.url} target="_blank" rel="noopener" data-app-about-url>${shownAddress(a.url)}</a></span>` : nothing}<span class="ap-part">${a.archived === true ? AWORDS.isArchived : ""}</span></p>` : nothing}</div>`;
}

