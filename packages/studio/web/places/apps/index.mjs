// @ts-check
// Apps: the small apps your team builds for you.
// The place (/apps): the sidebar (Find an app, All apps, a group per category, Archived, "New app · ask <lead>") and, in the main area, a card
// per app: its mark, name, category, summary, who keeps it (only when the host says), and Open. An app open (/apps/<key>): a breadcrumb back
// to Apps, its name, its line (summary or the app's own crumb, keeper, address), Talk to <keeper>, Open in a new tab, Archive, and the app
// in its frame. The list is the host's (registered apps + archive state). Nothing is invented: the registry holds no usage, owners, ratings,
// versions or update times, so none are drawn.
import { html, render, nothing, repeat, mount, trusted } from "../../shell/tpl.mjs";
import { namesOf } from "../../live-log.mjs";   // the one naming rule (Live's): two with one short name read apart
import { markdown } from "../../shell/markdown.mjs";
import { ICONS } from "../../kit/icons.mjs";
import { previewHref } from "./preview-id.mjs";
import { installCopy } from "../../kit/copy.mjs";
import { LOCKDOWN_GUIDE } from "../agents/link.mjs";
import { agentPartTpl, openPick, PWORDS } from "./agent-pick.mjs";   // an app's agent: the header part and the pick step
import { TWORDS, rememberAgent, pageNow, sendNote } from "../../shell/talk.mjs";   // the agent sidebar: its words, the last agent, the page line
import { kernelRole } from "../agents/names.mjs";
import { kernelNameOf } from "../agents/kernel-team.mjs";   // the kernel's members by their names (the one mapping)

/** The lead as people know it: a kernel member by its name ("your Advisor", never its address advisor-lead@kernel); another team's
 *  lead by its session name's short form. The sidebar's New app and the empty state say it the same way. @param {string} lead */
export const leadName = (lead) => kernelRole(lead) ?? String(lead ?? "").split("@")[0];
/** Apps with none yet (not a failed read): what lands here and the one way to get one, asking the team's lead. @param {any} ctx */
export const emptyTpl = (ctx) => { const lead = typeof ctx?.lead === "string" && ctx.lead ? ctx.lead : "", name = leadName(lead);
  return html`<div class="ap-empty" data-apps-empty><span class="ap-empty-ic" aria-hidden="true"><or-icon name="apps" size="22"></or-icon></span><h2 class="ap-empty-t">${AWORDS.emptyTitle}</h2><p class="v2-sub">${AWORDS.emptyLede}</p>${
    lead ? html`<a class="or-btn small" href=${ctx.href({ agent: lead })} data-apps-ask>${AWORDS.askTitle(name)}</a>` : nothing}</div>`; };
export const AWORDS = Object.freeze({
  // Studio's own apps (Sign in, the terminals) sit here too, so the lede doesn't say every one was built by your agents.
  title: "Apps", lede: "Small apps here, from OpenRig and from your agents",
  count: (/** @type {number} */ n, /** @type {number} */ groups) => `${n} app${n === 1 ? "" : "s"}${groups > 1 ? ` in ${groups} groups` : ""}`,
  find: "Find an app", all: "All apps", noMatch: "No app matches.", archived: "Archived",
  // An archive whose agent clear wasn't confirmed (refused, or no answer: Core may still have done it): said as only that.
  archivedAgentUnconfirmed: "Moved to Archived. Studio couldn't confirm the agent was cleared. Choose Change to check it.",
  // An archive in a Studio that makes no changes: the app is archived here, and its agent (Core's) is as it was.
  archivedAgentUnchanged: "Moved to Archived in this Studio. Its agent was left unchanged, because this Studio can't change Core.",
  newApp: "New app", ask: (/** @type {string} */ lead) => `ask ${lead}`, askTitle: (/** @type {string} */ lead) => `Ask ${lead} to build one`,
  open: "Open", keptBy: (/** @type {string} */ who) => `Kept by ${who}`, talk: (/** @type {string} */ who) => `Talk to ${who}`, talkChoose: "Talk to",
  newTab: "Open in a new tab", archive: "Archive", restore: "Restore", isArchived: "archived",
  none: "No apps yet.", gone: "This app isn’t available here.",
  // An empty Apps says what it's for and how to get one ("No apps are registered" read as broken).
  emptyTitle: "Apps your team builds show up here",
  emptyLede: "Ask an agent for a small tool, like a dashboard, a review board or a tracker, and it opens here, beside your work.",
  ownTab: "This app opens in its own tab.", opening: (/** @type {string} */ name) => `Opening ${name}…`,
  // About this app: its README, how to get the most out of it (only where the app ships one).
  about: "About", aboutKind: "About", aboutNone: "This app has no About page here.", aboutTooLarge: "This app’s About page is too large to show here.",
  aboutUnread: "Its About page couldn’t be read just now.",
  // An agent's conversation beside the open app (the drawer): "Talk to <name>", or a choice when no one in particular was asked for.
  chatKind: "Talk to", chatPick: "an agent", chatPickLine: TWORDS.pickTitle, chatNone: "No agent here has a conversation to show yet.",
  chatUnread: "Your agents couldn’t be read just now.", chatNoConv: (/** @type {string} */ name) => `${name}’s conversation isn’t available here.`,
  chatOpenPage: "Open its page", openApp: (/** @type {string} */ name) => `Open ${name}`,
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
/** An agent as a person reads it: a kernel seat by its KERNEL-WORDS name ("Operator" for operator-agent@kernel), else its short name. */
export const seatName = (/** @type {unknown} */ who) => kernelNameOf(String(who ?? "")) ?? short(who);
/** What the last pick moved, said once on the app's next draw (agent-pick.mjs's lines). */
const AGENT_LINE = new Map();
/** The agent a pick from Talk to chose: its conversation opens beside the app once the app is drawn with it. */
const TALK_AFTER = new Map();
/** An archive that took the app's agent away redraws the app; its line ("Moved to Archived…") is said on that draw. */
const ARCH_LINE = new Map();
/** The open app drawn again from Core's record (after a pick, or an archive that took its agent away). With the drawer open, going to the
 *  address without it only closes the drawer (the shell leaves the page as it is), so the same address is asked for again: that is a
 *  page asking to be drawn again. @param {(to: string, o: { replace: boolean }) => void} go @param {string} to @param {string} now */
export function drawAgain(go, to, now) {
  if (new URL(now).searchParams.has("peek")) go(to, { replace: true });
  go(to, { replace: true });
}

// Previews: the team's running dev servers, one per worktree, each opened on its own origin (server/preview-service.mjs).
// Their own group ABOVE the apps, only when there is one; an opened preview's bar is this place's header row.
export const PREVIEW_WORDS = Object.freeze({
  group: "Previews", lede: "What your team is building, running now on this machine",
  running: "Running", stopped: "Stopped", removed: "Worktree removed",
  reload: "Reload", newTab: "Open in a new tab",
  stoppedLine: "It isn't running now. Start it again, then reload.",
  removedLine: "Its worktree is gone, so there's nothing to show. Ask your team for the current one.",
  unknown: "This preview isn't one Studio knows on this machine. It may have a different name now.",
  seeAll: "See your previews",
  // From another device: previews open only where they run until the person shares them on their tailnet.
  onlyHere: "Previews open only on the computer that runs them.",
  shareHow: "To open them from your other devices too, share them on your tailnet: on that computer, run this once for each preview:",
  shareWho: "Anyone who can open this Studio can then open them. To limit who that is, see",
  shareLock: "Lock down your tailnet", shareLead: "Your team's lead can do this for you: just ask it.", copy: "Copy",
  open: "Also open outside Studio",
  openWhy: "It listens on every address, so anyone who can reach this machine can open it without Studio.",
  openFix: "Ask your team to restart it for this machine only. Studio previews it the same way.",
  held: "Not opened yet.", anyway: "Preview anyway",
  get openLine() { return `${this.openWhy} ${this.openFix}`; },
});
/** A running preview that listens on every address isn't opened until the person chooses to (Preview anyway, kept for this tab):
 *  opening it here is safe, but the server itself is reachable past Studio, so the page says so first and how to fix it. */
export const previewHeld = (/** @type {{ open?: boolean, state?: string }} */ p, chosen = false) => p?.open === true && p.state === "running" && !chosen;
/** What a held preview shows in place of its frame: the one line, the fix, and Preview anyway. */
export const heldTpl = () => html`<div class="ap-note" role="note" data-preview-held><p>${PREVIEW_WORDS.held} ${PREVIEW_WORDS.openWhy}</p><p>${PREVIEW_WORDS.openFix}</p><p><button class="or-btn small" type="button" data-preview-anyway>${PREVIEW_WORDS.anyway}</button></p></div>`;
const anywayKey = (/** @type {string} */ id) => `openrig.preview.anyway.${id}`;
const anywayHere = new Set();   // the choice, when this tab can't keep it in sessionStorage
export const chosenAnyway = (/** @type {string} */ id) => { if (anywayHere.has(id)) return true; try { return globalThis.sessionStorage?.getItem(anywayKey(id)) === "1"; } catch { return false; } };
export const chooseAnyway = (/** @type {string} */ id) => { anywayHere.add(id); try { globalThis.sessionStorage?.setItem(anywayKey(id), "1"); } catch { /* kept in anywayHere */ } };
/** Whether a preview's first open in this tab goes to its slot's sign-in at top level first (r.top, a slot on its own https name). Never while it's held: the
 *  trip loads the slot itself at top level, which is what the hold keeps from happening until the person chooses Preview anyway. */
export const topTripNow = (/** @type {any} */ r, /** @type {boolean} */ held) => typeof r?.top === "string" && !held;
/** A preview's Studio address: the same link an agent gives (/apps/preview/<project>/<branch>), each segment encoded (preview-id.mjs). */
export { previewHref };
/** A preview's state as a dot and a word. */
export const previewState = (/** @type {{ state?: string }} */ p) => p?.state === "running" ? { dot: "ok", word: PREVIEW_WORDS.running }
  : p?.state === "removed" ? { dot: "off", word: PREVIEW_WORDS.removed } : { dot: "hollow", word: PREVIEW_WORDS.stopped };
async function previewList(ctx, signal) {
  const r = await ctx.api("/api/studio/previews", { signal });
  return r?.ok === false || !Array.isArray(r?.previews) ? Object.assign([], { here: null }) : Object.assign(r.previews, { here: r.here ?? null });   // no read is no group, never an error over Apps
}
/** When previews can't open from where the person is (another device, previews not shared on their tailnet yet): say so, and give the
 *  commands to share them, each with Copy, and who can then open them. Nothing when they can. @param {any} here */
export function shareTpl(here) {
  if (!here || here.reachable !== false) return nothing;
  const cmds = Array.isArray(here.share) ? here.share : [];
  return html`<div class="ap-note ap-share" data-preview-share role="note"><p>${PREVIEW_WORDS.onlyHere}${cmds.length ? ` ${PREVIEW_WORDS.shareHow}` : ""}</p>${
    cmds.length ? html`${repeat(cmds, (c) => c, (c) => html`<p class="ap-cmd"><code>${c}</code> <button class="or-btn small" type="button" data-copy=${c} aria-label=${`${PREVIEW_WORDS.copy}: ${c}`}>${PREVIEW_WORDS.copy}</button></p>`)}<p>${PREVIEW_WORDS.shareWho} <a class="or-link" href=${LOCKDOWN_GUIDE} target="_blank" rel="noopener">${PREVIEW_WORDS.shareLock}</a>. ${PREVIEW_WORDS.shareLead}</p>` : nothing}</div>`;
}
/** The Previews group: a card per worktree, its label (project · branch), its folder, its state; Open goes to its Studio address.
 * @param {any[]} previews */
export function previewsTpl(previews, here = null) {
  if (!previews?.length) return nothing;
  const card = (p) => { const st = previewState(p); return html`<article class="or-card link ap-card ap-pcard" data-preview=${p.id} data-state=${p.state}><div class="or-card-thumb ap-thumb"><span class="gl ap-initial" aria-hidden="true">${[...String(p.project ?? "").trim()][0]?.toUpperCase() ?? ""}</span></div><div class="or-card-body"><div class="ap-cardhead"><h2 class="ap-name"><a class="or-card-link" href=${previewHref(p.id)}><span class="or-cover-text">${p.label}</span></a></h2></div><p class="ap-desc"><span class="or-status"><span class=${`or-dot ${st.dot}`} aria-hidden="true"></span>${st.word}</span>${p.open ? html` · <span data-preview-public title=${PREVIEW_WORDS.openLine}>${PREVIEW_WORDS.open}</span>` : nothing}</p><div class="ap-foot"><span class="ap-kept" data-preview-folder>${p.folder}</span><span class="ap-go" aria-hidden="true">${AWORDS.open} →</span></div>${shareTpl(p.here)}</div></article>`; };
  return html`<section class="v2-section ap-section ap-previews" data-previews><div class="v2-sec"><h2 class="v2-sech"><b>${PREVIEW_WORDS.group}</b></h2><span class="v2-secmeta">${PREVIEW_WORDS.lede}</span></div>${shareTpl(here)}<div class="ap-grid">${repeat(previews, (p) => p.id, card)}</div></section>`;
}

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
/** The apps this Studio ships that are off and not already listed: [{ id, name, summary? }], summary the app's own one line (its manifest's).
 *  Any failed read is none (the place stays as it was). */
async function offApps(ctx, signal, apps) {
  const r = await Promise.resolve(ctx.api("/api/studio/apps/shipped", { signal })).catch(() => null);
  if (!r || r.ok === false || !Array.isArray(r.apps)) return [];
  const listed = new Set((apps ?? []).map((a) => a.id));
  return r.apps.filter((a) => a && typeof a.id === "string" && a.on !== true && !listed.has(a.id)).map((a) => ({ id: a.id, name: typeof a.name === "string" && a.name ? a.name : a.id,
    ...(typeof a.summary === "string" && a.summary.trim() ? { summary: a.summary.trim() } : {}) }));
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
  const row = (/** @type {{ id: string, name: string, summary?: string }} */ a) => { const s = st.get(a.id) ?? {};
    return html`<li class="ap-offrow" data-app-off=${a.id}><span class="ap-offtext"><span class="ap-offname">${a.name}</span>${a.summary ? html`<span class="ap-offsum">${a.summary}</span>` : nothing}</span>${s.done ? nothing : html`<button class="or-btn small" type="button" data-turn-on=${a.id} aria-disabled=${s.busy ? "true" : nothing} @click=${() => turn(a)}>${s.busy ? AWORDS.turningOn : AWORDS.turnOn}</button>`}<span class="ap-msg" role="status">${s.msg ?? ""}</span></li>`; };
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
/** An app framed by this Studio's own path gets the page's #… too, so a link such as /apps/terminal#agents&rig=team opens the app on that rig.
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
// DECLARES its half of the header with {t:"header", title?, crumb?, actions?:[{id,label,on?,title?,disabled?}]}; the shell renders it and
// returns a click as {t:"header-action", id}. Every field is optional and an absent one keeps what the app declared before (mergeHeader), else
// the default (the manifest's name and hint); an absent crumb is not an empty one. An action's title is its tooltip; a disabled one shows
// but can't be pressed. More than six actions: the first six show, a console warning names the dropped ids, and {t:"header-overflow"}
// goes back. Only the app on screen writes the header, and a switch to another app starts from that app's own declaration.
export const HEADER_ACTIONS_MAX = 6;
/** A header message's state, or null if it isn't one: { title?, crumb?, actions, dropped, declared }. Malformed entries are skipped. An action
 *  carries title only when it has one and disabled only when it's true. */
export function headerState(data) {
  if (!data || typeof data !== "object" || data.t !== "header") return null;
  const out = /** @type {{ title?: string, crumb?: string, actions: {id: string, label: string, on: boolean, title?: string, disabled?: true}[], dropped: string[], declared: number }} */ ({ actions: [], dropped: [], declared: 0 });
  if (typeof data.title === "string") out.title = data.title.slice(0, 120);
  if (typeof data.crumb === "string") out.crumb = data.crumb.slice(0, 200);
  const all = Array.isArray(data.actions) ? data.actions.filter((x) => x && typeof x.id === "string" && x.id && typeof x.label === "string" && x.label)
    .map((x) => ({ id: x.id.slice(0, 64), label: x.label.slice(0, 40), on: x.on === true,
      ...(typeof x.title === "string" && x.title ? { title: x.title.slice(0, 120) } : {}), ...(x.disabled === true ? { disabled: /** @type {true} */ (true) } : {}) })) : [];
  out.declared = all.length; out.actions = all.slice(0, HEADER_ACTIONS_MAX); out.dropped = all.slice(HEADER_ACTIONS_MAX).map((x) => x.id);
  return out;
}
/** An app's header so far, with a new message's fields over it: a later message with only a crumb keeps the title and actions it declared
 *  before. Only the three header fields are kept. */
export function mergeHeader(prev, data) {
  const out = { t: "header" };
  for (const k of ["title", "crumb", "actions"]) { if (data?.[k] !== undefined) out[k] = data[k]; else if (prev?.[k] !== undefined) out[k] = prev[k]; }
  return out;
}

// Open an app at a place (the contract's open-surface hash): '#' then letters, digits and %._~!*'()=&-, at most 1024 characters in all. Never a
// URL, a query or markup; anything else is ignored.
const PLACE = /^#[A-Za-z0-9%._~!*'()=&-]{0,1023}$/;
/** The place an open-surface message asks for: the fragment when it's a safe one, else null. */
export const fragmentOf = (h) => (typeof h === "string" && PLACE.test(h) ? h : null);
/** An app's frame address at a place (its own fragment replaced), or as it is without one. */
export const atPlace = (src, place) => (place ? String(src ?? "").split("#")[0] + place : String(src ?? ""));
/** Where an app's open-surface message goes: { app, hash? } for a listed app, { missing } otherwise, { ignored: why } for a place that
 *  isn't a safe fragment (the whole message is ignored, as the contract says), null if it isn't one. */
export function surfaceTarget(apps, data) {
  if (!data || typeof data !== "object" || data.t !== "open-surface") return null;
  const id = String(data.id ?? "");
  if (!(apps ?? []).some((x) => x.id === id)) return { missing: id };
  if (data.hash === undefined) return { app: id };
  const hash = fragmentOf(data.hash);
  return hash ? { app: id, hash } : { ignored: "the place isn't a safe fragment ('#' then letters, digits and %._~!*'()=&-, at most 1024)" };
}
// Each kind of refusal is said once in the console, not on every message.
const saidOnce = new Set();
const warnOnce = (why) => { if (!saidOnce.has(why)) { saidOnce.add(why); console.warn(`Apps: open-surface ignored: ${why}`); } };

/** The agent an app's {t:"open-agent", seat?} (or its Talk to) opens beside it: the seat it names, else the app's keeper, else this Studio's
 *  lead. A seat this Studio doesn't list still opens the conversation, with no one picked (chatOf). "-" when there's no one to name. */
export function chatRef(seat, app, lead) {
  return typeof seat === "string" && seat.trim() ? seat.trim().slice(0, 200) : app?.by || lead || "-";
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

/** An app's frame, as it's drawn in the open app or kept in the stage. */
const frameTpl = (a, src) => html`<iframe title=${a.name} src=${src} allow=${a.own ? "clipboard-read; clipboard-write" : nothing} style="flex:1;border:0;width:100%;min-height:0;background:var(--bg);color-scheme:normal"></iframe>`;
/** Move an open frame to a place: its own page's fragment, without a reload (replace, so the frame adds no history entry of its own). A frame
 *  this page can't reach into (another origin), or one still loading, gets the address with the place instead. */
export function placeFrame(f, src, place) {
  try {
    const w = f.contentWindow, cur = String(w.location.href).split("#")[0];
    if (cur === "about:blank") throw new Error("not loaded");
    w.location.replace(cur + place);
  } catch { f.src = atPlace(src, place); }
}
// What each open app declared for its half of the header (mergeHeader), so a kept app that declared once on load keeps its header when the
// person comes back to it. It goes with the app's frame, and with the document that declared it (declaredDoc): a new document in the same
// frame (a link inside the app, a reload) starts from nothing, so it never shows an action only the old document declared.
const declared = new Map(), declaredDoc = new Map();
/** A frame's document now, or null where it can't be read. @param {any} frame */
const docOf = (frame) => { try { return frame?.contentDocument ?? null; } catch { return null; } };
/** The frames of the apps opened in this visit to Apps, kept in one stage element: an app's frame is made on its first open and kept (hidden)
 *  when another is shown, so it keeps its state and keeps polling for what an agent asks of it. The contract's opt-out: an app with
 *  unmountOnBlur loses its frame when another is shown, and starts again on its return. make(a, src) makes a frame element.
 *  @param {HTMLElement} stage @param {(a: any, src: string) => HTMLIFrameElement} make */
export function frameStage(stage, make) {
  /** @type {Map<string, { el: HTMLIFrameElement, frame: string, unmount: boolean, at: string }>} */ const frames = new Map();
  // What the app declared (its header, and its board and target for marks) goes with its frame: a new frame is a new document.
  const drop = (/** @type {string} */ id) => { frames.get(id)?.el.remove(); frames.delete(id); declared.delete(id); declaredDoc.delete(id); loadedAnnotations?.forgetDeclared?.(id); };
  // What a kept app declares for its marks (its context or nested target) is recorded for it for as long as its frame is kept, whatever
  // is on screen: another app, the Apps page, an app with no frame here or one in its own tab (annotations-host declare, with the document
  // that sent it). A kept app doesn't load again when it's shown again, so a declaration missed while it was hidden would leave it on its
  // old board. Only this Studio's own frames are heard; headers and the layer's other messages stay with the app on screen (Apps' onMsg).
  const onDeclare = (/** @type {MessageEvent} */ e) => {
    const t = e?.data?.t;
    if ((t !== "annotation-context" && t !== "annotation-target") || e.origin !== globalThis.location?.origin) return;
    const from = [...frames].find(([, f]) => f.el.contentWindow === e.source); if (!from) return;
    const [fid, { el: fel }] = from, data = e.data; let doc = null; try { doc = fel.contentDocument ?? null; } catch { doc = null; }
    void annotationsHost().then((m) => m?.declare?.(fid, fel, data, doc));
  };
  globalThis.window?.addEventListener?.("message", onDeclare);
  return {
    stage, frames, drop,
    frameOf: (/** @type {string} */ id) => frames.get(id)?.el ?? null,
    /** Whether a window is one of these frames' own. */
    owns: (/** @type {any} */ win) => !!win && [...frames.values()].some((f) => f.el.contentWindow === win),
    /** Show this app's frame (made now, at the place if one is asked for; or kept, moved to the place) and hide the rest. -> { el, isNew }
     *  A kept frame of this Studio's own path also follows a new page fragment (/apps/board#open=B after a visit at #open=A): at is where
     *  it was made or last placed, so a revisit with the same fragment, or none, leaves it where the person left it. */
    show(/** @type {any} */ a, /** @type {string | null} */ place = null, hash = typeof location === "object" ? location.hash : "") {
      const pageAt = String(a.frame ?? "").startsWith("/") && /^#./.test(String(hash ?? "")) ? String(hash) : "";
      for (const [id, f] of [...frames]) if (id !== a.id && f.unmount) drop(id);
      let f = frames.get(a.id), isNew = false;
      if (f && f.frame !== a.frame) { drop(a.id); f = undefined; }   // the host frames it at another address now
      if (!f) {
        // Made at the place asked for; with none, as a fresh frame of this Studio's own path is, at the page's own #… (frameAt).
        const el = make(a, place ? atPlace(a.frame, place) : frameAt(a.frame, hash)); stage.append(el);
        f = { el, frame: a.frame, unmount: a.unmountOnBlur === true, at: place || pageAt }; frames.set(a.id, f); isNew = true;
      } else if (place) { placeFrame(f.el, a.frame, place); f.at = place; }
      else if (pageAt && pageAt !== f.at) { placeFrame(f.el, a.frame, pageAt); f.at = pageAt; }
      for (const [id, x] of frames) x.el.hidden = id !== a.id;
      return { el: f.el, isNew };
    },
    /** None shown (the Apps page, or an app with no frame here): the kept ones wait hidden; the ones that asked to be dropped go. */
    hideAll() { for (const [id, f] of [...frames]) { if (f.unmount) drop(id); else f.el.hidden = true; } },
    /** Apps this Studio no longer lists, or frames at another address now, lose their frames. */
    prune(/** @type {any[]} */ apps) {
      // Each kept frame follows its app's declaration as the catalog gives it now: a new address or a popout (it opens in its own tab
      // now) drops it; unmountOnBlur is taken up, so it's dropped at the next switch away, never while it's on screen.
      const now = new Map((apps ?? []).filter((x) => x?.frame).map((x) => [x.id, x]));
      for (const [id, f] of [...frames]) {
        const a = now.get(id);
        if (!a || a.frame !== f.frame || a.popout === true) drop(id);
        else f.unmount = a.unmountOnBlur === true;
      }
    },
    clear() { for (const id of [...frames.keys()]) drop(id); stage.remove(); globalThis.window?.removeEventListener?.("message", onDeclare); },
  };
}
/** @type {ReturnType<typeof frameStage> | null} */ let kept = null;
/** The stage for an open app's frame: one element beside the main area (after .vmain), because the shell redraws the main area on every
 *  address and a frame taken out of the page loses its state. Laid over the open app's frame area (follow). Null where there's no main area
 *  to sit beside; the frame is then drawn in place, as before. @param {HTMLElement} el */
function keptStage(el) {
  const host = /** @type {HTMLElement | null} */ (el.closest?.(".vmain") ?? null); if (!host?.parentElement) return null;
  if (kept?.stage.isConnected && kept.stage.parentElement === host.parentElement) return kept;
  kept?.clear();
  const doc = el.ownerDocument, stage = doc.createElement("div"); stage.className = "ap-stage"; stage.style.left = stage.style.top = "0px"; host.after(stage);
  return (kept = frameStage(stage, (a, src) => { const box = doc.createElement("div"); render(frameTpl(a, src), box); return /** @type {HTMLIFrameElement} */ (box.querySelector("iframe")); }));
}
/** Keep the stage over the open app's frame area (ph) while it's shown: its size and place follow the page's layout (the window, the sidebar,
 *  the conversation beside it, a note above it). Measured against where the stage really is (it starts at its box's corner, 0 0), so it
 *  holds whatever box it's placed in.
 *  @param {HTMLElement} stage @param {HTMLElement} ph @param {AbortSignal} signal */
function follow(stage, ph, signal) {
  const s = stage.style;
  const sync = () => {
    if (signal.aborted || !ph.isConnected) return;
    const r = ph.getBoundingClientRect(), o = stage.getBoundingClientRect();
    s.left = `${(parseFloat(s.left) || 0) + r.left - o.left}px`; s.top = `${(parseFloat(s.top) || 0) + r.top - o.top}px`; s.width = `${r.width}px`; s.height = `${r.height}px`;
  };
  sync();
  const ro = typeof ResizeObserver === "function" ? new ResizeObserver(sync) : null; ro?.observe(ph);
  globalThis.addEventListener?.("resize", sync, { signal });
  ph.closest(".vmain")?.addEventListener("scroll", sync, { signal, passive: true });
  signal.addEventListener("abort", () => ro?.disconnect(), { once: true });
}
// A place asked for by an app's open-surface, for the app it opens (read once by that app's next draw).
/** @type {{ id: string, hash: string } | null} */ let wantPlace = null;
// A popout app opened from a click (its new tab) isn't opened again by a redraw of the same page a moment later.
let popped = { id: "", at: 0 };
// The annotation layer (another module; this place works without it): loaded once, on the first open app. Held once loaded too, so a
// dropped frame can let go of what its app declared there and then (frameStage's drop); before it loads, nothing was declared.
/** @type {Promise<any> | null} */ let annotations = null, /** @type {any} */ loadedAnnotations = null;
const annotationsHost = () => (annotations ??= import("./annotations-host.mjs").then((m) => (loadedAnnotations = m), () => null));
/** Tests: the annotation module this place loads (a stand-in), or null to load the real one again. */
export const _useAnnotations = (/** @type {any} */ mod) => { loadedAnnotations = mod ?? null; annotations = mod ? Promise.resolve(mod) : null; };
/** The frame messages that belong to the annotation layer: passed to it from the app on screen, nothing else done with them. */
const LAYER_MESSAGES = new Set(["annotation-context", "annotation-target", "annotation-refresh", "open-markup"]);

/** An agent's conversation beside an open app (the drawer's app-agent peek), from this Studio's agents: { head, agent, canSend } when ref is
 *  one of them, else { head, tpl }: a choice of the agents that keep a conversation (an unknown seat opens it with no one picked, never an
 *  error), or why there's none. Null if aborted. */
export async function chatOf(ref, ctx, signal) {
  const r = await Promise.resolve(ctx.api("/api/studio/agents", { signal })).catch(() => null); if (signal?.aborted) return null;
  const pickHead = { kind: AWORDS.chatKind, name: AWORDS.chatPick };
  if (!r || r.ok === false || !Array.isArray(r.agents)) return { head: pickHead, tpl: html`<p class="v2-sub" role="status" data-app-chat-unread>${AWORDS.chatUnread}</p>` };
  const a = r.agents.find((/** @type {any} */ x) => x?.id === ref);
  // An agent with a Terminal but no Conversation here (a Pi seat, or one whose conversation isn't recorded yet) still opens: its Terminal tab,
  // and the Conversation tab saying why.
  if (a && (a.capabilities?.conversation || a.capabilities?.terminal)) return { head: { kind: AWORDS.chatKind, name: a.name ?? a.id, fullHref: ctx.href({ agent: a.id }) }, agent: a, canSend: r.canSend === true };
  if (a) return { head: { kind: AWORDS.chatKind, name: a.name ?? a.id, fullHref: ctx.href({ agent: a.id }) },
    tpl: html`<p class="v2-sub" role="status" data-app-chat-none>${AWORDS.chatNoConv(a.name ?? a.id)} <a class="or-link" href=${ctx.href({ agent: a.id })}>${AWORDS.chatOpenPage}</a></p>` };
  const can = r.agents.filter((/** @type {any} */ x) => x?.capabilities?.conversation);
  return { head: pickHead, tpl: can.length
    ? html`<div class="ap-chatpick" data-app-chat-pick><p class="v2-sub" tabindex="-1" data-app-chat-pick-line>${AWORDS.chatPickLine}</p>${repeat(can, (/** @type {any} */ x) => x.id, (/** @type {any} */ x) => html`<button class="or-btn small" type="button" data-app-chat-agent=${x.id} @click=${() => ctx.peek?.({ kind: "app-agent", ref: x.id })}>${x.name ?? x.id}</button>`)}</div>`
    : html`<p class="v2-sub" role="status" data-app-chat-none>${AWORDS.chatNone}</p>` };
}

/** The open app's name, for the way back from its conversation on a phone ("‹ <name>"): the app this address opens (/apps/<key>), from the
 *  same list the page read. "" on the Apps page itself, or when the list can't be read (the drawer's ✕ is still there). */
export async function appNameHere(ctx, signal) {
  const key = /^\/apps\/([^/]+)/.exec(globalThis.location?.pathname ?? "")?.[1]; if (!key) return "";
  const { apps } = await list(ctx, signal);
  let k = key; try { k = decodeURIComponent(key); } catch { /* a malformed address names no app */ }
  return signal?.aborted ? "" : String(appFor(apps, k)?.name ?? "");
}

/** What a card says under the name: the summary; the product app's own note when its summary only repeats its group. */
const cardLine = (a) => (a.note && (!a.sub || a.sub === folderOf(a) || a.sub === "Local preview") ? a.note : a.sub === folderOf(a) ? "" : a.sub ?? "");
/** The card's big mark: the app's icon or glyph; otherwise its name's first letter (drawn, not data). */
const bigMark = (a) => appMark(a, 28) || html`<span class="gl ap-initial" aria-hidden="true">${[...String(a.name ?? "").trim()][0]?.toUpperCase() ?? ""}</span>`;

/** Over this many live apps (and more than one group), the cards are grouped under headings. */
export const SECTION_OVER = 9;
/** The place: a head (Apps, the lede and the count) and a card per live app, grouped as the sidebar is. An app that ships a README has a
 * quiet About link on its card (aboutHref), above the card's own link.
 * @param {{ apps: any[], href: (key: string) => string, aboutHref?: (a: any) => string, previews?: any[], here?: any }} o */
export function placeTpl({ apps, href, aboutHref, previews = [], here = null }) {
  const groups = groupsOf(apps), n = groups.reduce((s, g) => s + g.items.length, 0);
  const keeper = namesOf(apps.map((/** @type {any} */ x) => x?.by).filter((x) => typeof x === "string" && x));   // the cards' keepers, read apart
  const card = (a) => html`<article class="or-card link ap-card" data-app=${keyOf(a, apps)}><div class="or-card-thumb ap-thumb">${bigMark(a)}</div><div class="or-card-body"><div class="ap-cardhead"><h2 class="ap-name"><a class="or-card-link" href=${href(keyOf(a, apps))}><span class="or-cover-text">${a.name}</span></a></h2><span class="ap-cat">${folderOf(a)}</span></div>${
    cardLine(a) ? html`<p class="ap-desc">${cardLine(a)}</p>` : nothing}<div class="ap-foot"><span class="ap-kept">${a.by ? AWORDS.keptBy(keeper(a.by)) : a.url ? html`<span class="ap-url">${shownAddress(a.url)}</span>` : nothing}</span>${
    a.readme === true && aboutHref ? html`<a class="or-link ap-about" href=${aboutHref(a)} data-app-about=${a.id}>${AWORDS.about}</a>` : nothing}<span class="ap-go" aria-hidden="true">${AWORDS.open} →</span></div></div></article>`;
  // The board's sweet spot (a screen of cards) is one grid; a larger set is a grid per group, headed as the sidebar is, so it scans.
  const sectioned = n > SECTION_OVER && groups.length > 1;
  // Previews, when there are any, come first and head their own section; the apps below then head theirs too, so the two read apart.
  const both = previews.length > 0 && n > 0 && !sectioned;
  return html`<div class="v2-page ap-page" data-apps><header class="v2-head"><div class="v2-headtext"><h1 class="v2-title">${AWORDS.title}</h1><p class="v2-sub">${AWORDS.lede}${n ? ` · ${AWORDS.count(n, groups.length)}` : ""}</p></div></header>${previewsTpl(previews, here ?? /** @type {any} */ (previews).here ?? null)}${
    !n ? (previews.length ? nothing : html`<div class="ap-none"><p class="v2-sub">${AWORDS.none}</p></div>`)
    : both ? html`<section class="v2-section ap-section" data-group="apps"><div class="v2-sec"><h2 class="v2-sech"><b>${AWORDS.title}</b></h2><span class="v2-secmeta">${AWORDS.count(n, groups.length)}</span></div><div class="ap-grid">${repeat(groups.flatMap((g) => g.items), (a) => keyOf(a, apps), card)}</div></section>`
    : sectioned ? repeat(groups, (g) => g.name, (g) => html`<section class="v2-section ap-section" data-group=${g.name}><div class="v2-sec"><h2 class="v2-sech"><b>${g.name}</b></h2><span class="v2-secmeta">${AWORDS.count(g.items.length, 1)}</span></div><div class="ap-grid">${repeat(g.items, (a) => keyOf(a, apps), card)}</div></section>`)
    : html`<div class="ap-grid">${repeat(groups.flatMap((g) => g.items), (a) => keyOf(a, apps), card)}</div>`}</div>`;
}

/** The sidebar's last view (Conversation or Terminal), kept while this page is open. */
let talkTab = /** @type {"conv" | "term"} */ ("conv");
/** An opened preview: its label, state and folder in the header row, Reload and Open in a new tab, and the app framed edge to edge on its
 *  own origin (entered with a fresh ticket from Studio). A stopped or removed preview says so here AND in its frame, and never shows
 *  another worktree; one Studio doesn't know says so, with the way back to the list. A running one that listens on every address is held
 *  (previewHeld): the line, the fix and Preview anyway in place of the frame, until the person chooses it for this tab. */
async function previewMain(el, route, ctx, signal) {
  const id = String(route.preview ?? "");
  // A fresh read every time: an entry is a one-time ticket for a slot another preview's open may have taken since, so a cached answer is stale.
  const r = await ctx.api(`/api/studio/previews/${encodeURIComponent(id)}/open`, { signal, fresh: true }); if (signal.aborted) return;
  const crumbs = html`<nav class="or-crumbs" aria-label="Breadcrumb"><ol><li><a href=${ctx.href({ app: "" })}>${AWORDS.title}</a></li><li><span>${PREVIEW_WORDS.group}</span></li></ol></nav>`;
  const p = r?.preview;
  // Opened by another name for it (a link by the worktree's folder): the address bar shows the preview's own, so a copied link is right.
  if (p?.id && p.id !== id) { try { globalThis.history?.replaceState?.(globalThis.history.state, "", previewHref(p.id)); } catch { /* no history here */ } }
  if (p && r?.here && r.here.reachable === false) {   // from another device, previews not shared on the tailnet yet: say so, with the way
    fresh(el, html`<div class="v2-page ap-page" data-preview-not-here=${p.id}><header class="v2-head"><div class="v2-headtext">${crumbs}<h1 class="v2-title">${p.label}</h1></div></header>${shareTpl(r.here)}</div>`);
    wireCopy(el, signal); return;
  }
  if (!p) { fresh(el, html`<div class="v2-page ap-page" data-preview-missing=${id}><header class="v2-head"><div class="v2-headtext">${crumbs}<h1 class="v2-title">${id}</h1></div></header><p class="v2-sub" role="status">${r?.why || PREVIEW_WORDS.unknown}</p><p><a class="or-link" href=${ctx.href({ app: "" })}>${PREVIEW_WORDS.seeAll}</a></p></div>`); return; }
  // A slot behind a sign-in door (its own https name) signs the person in at top level, never inside a frame (a sign-in page
  // refuses to be framed). The first open of that slot in this tab goes there and comes straight back here (the project app's way, above).
  const held = previewHeld(p, chosenAnyway(p.id));
  if (topTripNow(r, held) && typeof globalThis.location?.assign === "function") {
    const k = `openrig.preview.${r.origin}`; let done = true;
    try { done = globalThis.sessionStorage.getItem(k) === "1"; if (!done) globalThis.sessionStorage.setItem(k, "1"); } catch { done = true; }
    if (!done) { try { fresh(el, html`<div class="v2-page ap-page"><p class="v2-sub">${AWORDS.opening(p.label)}</p></div>`); location.assign(r.top); return; } catch { /* draw the frame below */ } }
  }
  const st = previewState(p);
  let to = held ? "" : typeof r.to === "string" ? r.to : "", at = Date.now();
  const line = p.state === "running" ? "" : p.state === "removed" ? PREVIEW_WORDS.removedLine : PREVIEW_WORDS.stoppedLine;
  fresh(el, html`<div class="ap-open ap-popen" data-preview-open=${p.id} data-state=${p.state}><header class="ap-head"><div class="ap-headtext">${crumbs}<h1 class="ap-title"><span id="apptitle">${p.label}</span></h1><p class="ap-sub"><span class="ap-part"><span class="or-status" data-preview-state><span class=${`or-dot ${st.dot}`} aria-hidden="true"></span>${st.word}</span></span><span class="ap-part">${p.folder}</span></p></div><div class="ap-actions"><button class="or-btn small" type="button" data-preview-reload>${PREVIEW_WORDS.reload}</button>${
    to ? html`<a class="or-btn small" href=${to} target="_blank" data-preview-newtab data-app-newtab>${PREVIEW_WORDS.newTab}<or-icon name="external" size="14"></or-icon><span class="or-sr"> (opens in a new tab)</span></a>` : nothing}</div></header>${
    line || (!to && !held && r.why) ? html`<p class="ap-note" role="status" data-preview-line>${line || r.why}</p>` : nothing}${
    held ? heldTpl() : p.open ? html`<p class="ap-note" data-preview-public>${PREVIEW_WORDS.open}. ${PREVIEW_WORDS.openLine}</p>` : nothing}${
    held ? nothing : html`<div class="ap-frame">${
    to ? html`<iframe title=${p.label} src=${r.frame || to} allow="clipboard-read; clipboard-write" style="flex:1;border:0;width:100%;min-height:0;background:var(--bg);color-scheme:normal"></iframe>` : html`<p class="v2-sub ap-empty">${r.why || line}</p>`}</div>`}</div>`);
  el.querySelector("[data-preview-anyway]")?.addEventListener("click", () => { chooseAnyway(p.id); ctx.go(location.pathname + location.search, { replace: true }); });
  const frame = /** @type {HTMLIFrameElement | null} */ (el.querySelector("iframe"));
  frame?.addEventListener("load", () => { frame.style.colorScheme = ""; });
  // Reload: a fresh look (its state now) and a fresh way in, the same preview.
  el.querySelector("[data-preview-reload]")?.addEventListener("click", () => ctx.go(location.pathname + location.search, { replace: true }));
  // A new tab needs a ticket that's still good (they last two minutes): an old one is replaced before the tab goes there.
  const tab = /** @type {HTMLAnchorElement | null} */ (el.querySelector("[data-preview-newtab]"));
  tab?.addEventListener("click", (e) => {
    if (Date.now() - at < 90_000) return;
    e.preventDefault();
    const w = window.open("about:blank", "_blank");
    ctx.api(`/api/studio/previews/${encodeURIComponent(p.id)}/open`, { signal, fresh: true }).then((n) => {
      if (typeof n?.to !== "string") { w?.close(); return; }
      to = n.to; at = Date.now(); tab.href = to;
      if (w) { w.opener = null; w.location.href = to; }
    });
  });
}

// The sidebar's search, kept across redraws of the place (a person types, then opens an app).
let sideQuery = "";

export default /** @satisfies {import("../../types").Place} */ ({
  id: "apps", label: "Apps", glyph: "apps", order: 60, sideButton: "Apps",
  parse(segments) {
    if (segments[0] === "preview" && segments.length === 3) return { app: "", preview: `${segments[1]}/${segments[2]}` };   // /apps/preview/<project>/<branch>
    return segments.length > 1 ? null : { app: segments[0] ?? "" };
  },
  href(r = {}) { return r.preview ? previewHref(r.preview).slice("/apps".length) : r.app ? `/${encodeURIComponent(r.app)}` : ""; },
  // About this app: its README in the Studio's one drawer, beside whatever is open (?peek=app-about:<id>). Markdown is rendered
  // escape-first, as Files renders it, with no links into this machine's files or apps (it's the app's text, not the person's).
  // Talk to <keeper> (and an app's own open-agent): that agent's conversation in the same drawer, beside the app, so the person talks to it
  // while it changes the app (?peek=app-agent:<agent id>). It's the Agents page's own Conversation, not a second chat. The drawer leaves
  // the page as it is, so the app's frame keeps running; at desktop width the app gives the drawer its room (studio.css), and on a phone the
  // drawer is a sheet whose way back reads "‹ <app name>".
  // The conversation is side by side with the app, not over it (sideBySide): the sidebar folds for the app's room while it's open, and only
  // its ✕ or Esc closes it, so drawing a mark on the app or clicking its header leaves it open.
  peekKinds: ["app-about", "app-agent"],
  sideBySide: ["app-agent"],
  async peek(el, target, ctx, signal) {
    if (target?.kind === "app-agent") {
      const [v, back] = await Promise.all([chatOf(String(target?.ref ?? ""), ctx, signal), appNameHere(ctx, signal)]); if (!v || signal.aborted) return null;
      const head = back ? { ...v.head, back } : v.head;
      // The keyboard goes with the drawer: into the pick step's question, or, beside a conversation, to the drawer's first control when
      // nothing has it (opened from the top bar, focus was left on the page). After the drawer has opened, so its own focus rule ran first.
      const keyboardIn = (/** @type {HTMLElement | null} */ to) => setTimeout(() => {
        const d = el.ownerDocument, now = d?.activeElement;
        if (signal.aborted || !d || !to?.isConnected) return;
        if (to.matches("[data-app-chat-pick-line]") ? !el.contains(now) : (!now || now === d.body)) to.focus();
      }, 0);
      if (!v.agent) { render(v.tpl, el); keyboardIn(el.querySelector?.("[data-app-chat-pick-line]") ?? null); return head; }
      const agents = await import("../agents/index.mjs"); if (signal.aborted) return null;
      const agent = v.agent, name = String(agent.name ?? agent.id);
      rememberAgent(ctx.workspaceKey ?? "", { id: agent.id, name });   // the top bar's "Talk to <agent>" from now on
      // The sidebar's bar: who (with Change: the pick), and Conversation / Terminal, the agent page's own two views; then a line saying the
      // agent is told which page this is (each message carries it, below).
      const doc = el.ownerDocument, bar = doc.createElement("div"), box = doc.createElement("div"), note = doc.createElement("p");
      bar.className = "ap-chatbar"; box.className = "ap-chat"; box.dataset.appChat = agent.id; note.className = "ap-chatnote";
      // Under the row: its job (Core's own summary of the agent, when it has one), then one quiet line saying each message tells it which
      // page the person is on, kept current as the person moves (the page, or the app's own line about what's selected).
      const job = doc.createElement("p"), sees = doc.createElement("p");
      job.className = "ap-chatjob"; sees.className = "ap-chatsees";
      job.textContent = typeof agent.about?.whatFor === "string" ? agent.about.whatFor : "";
      const seeNow = () => { const s = pageNow(doc, globalThis.location).seeing; sees.textContent = s ? TWORDS.on(s) : ""; };
      seeNow(); const seeTimer = setInterval(seeNow, 1000); signal.addEventListener("abort", () => clearInterval(seeTimer), { once: true });
      el.replaceChildren(bar, job, sees, box, note);
      const term = !!agent.capabilities?.terminal, conv = !!agent.capabilities?.conversation;
      // Each tab's view runs under its own signal, ended when another tab (or the same one, remounted) takes the box or the drawer closes:
      // a view still reading, polling or connected never draws into the box once it's another view's.
      let tabCtl = /** @type {AbortController | null} */ (null);
      signal.addEventListener("abort", () => tabCtl?.abort(), { once: true });
      const show = async (/** @type {"conv" | "term"} */ tab) => {
        tabCtl?.abort(); const tc = new AbortController(); tabCtl = tc; if (signal.aborted) tc.abort();
        const tabSignal = tc.signal;
        talkTab = tab;
        // One row: Conversation / Terminal (the agent's name is the drawer's title), and Change agent.
        render(html`${
          term ? html`<div class="or-tabs segmented" role="group" aria-label=${name}><button type="button" data-talk-tab="conv" aria-pressed=${String(tab === "conv")} @click=${() => tab !== "conv" && show("conv")}>${TWORDS.conversation}</button><button type="button" data-talk-tab="term" aria-pressed=${String(tab === "term")} @click=${() => tab !== "term" && show("term")}>${TWORDS.terminal}</button></div>` : html`<span></span>`}<button class="ap-agent-btn" type="button" data-talk-change aria-label=${`${TWORDS.change} (${name} now)`} @click=${() => ctx.peek?.({ kind: "app-agent", ref: "-" })}>${TWORDS.change}</button>`, bar);
        note.textContent = "";
        box.replaceChildren();
        // Watch / Type (and a retry) remount the Terminal here: the page's own redraw keeps this drawer as it is.
        if (tab === "term") { await agents.terminal(box, agent, ctx, tabSignal, null, null, () => { void show("term"); }); return; }
        if (!conv) { render(html`<p class="v2-sub" role="status" data-app-chat-none>${AWORDS.chatNoConv(name)} <a class="or-link" href=${ctx.href({ agent: agent.id })}>${AWORDS.chatOpenPage}</a></p>`, box); return; }
        // Each message carries the page the person has open (pageNow): the host adds one line for the agent (host.mjs, agent send).
        const base = `/api/studio/agents/${encodeURIComponent(agent.id)}`;
        await agents.conversation(box, agent, {}, ctx, tabSignal, { canSend: v.canSend, followState: true,
          api: { send: async (/** @type {any} */ body) => {
            // A page whose address is too long to send goes without the page line, and the note says so.
            const page = pageNow(doc, globalThis.location);
            const r = await ctx.api(`${base}/send`, { method: "POST", body: { ...body, ...(page.path ? { page } : {}) } });
            // A late answer after the person moved to another tab: its note isn't said there (the send itself stands).
            if (!tabSignal.aborted) note.textContent = sendNote(r, !!page.path);   // a send that went: the person's whole text went; only the page line didn't
            return r;
          } } });
      };
      keyboardIn(/** @type {HTMLElement | null} */ (el.closest?.("or-drawer")?.querySelector("button, [href], textarea") ?? null));
      // The header comes back now, never after the first view: a Terminal with no socket on this Studio watches until its tab closes, so
      // awaiting it kept the drawer's header from ever drawing. Its failure is still said, in the box, while the drawer is open.
      void show(term && (talkTab === "term" || !conv) ? "term" : "conv").catch((e) => { if (!signal.aborted) render(html`<p class="empty">This couldn't load. ${String(e?.message ?? "")}</p>`, box); });
      return signal.aborted ? null : head;
    }
    const v = await aboutOf(String(target?.ref ?? ""), ctx, signal); if (!v || signal.aborted) return null;
    render(v.tpl, el);
    return v.head;
  },

  async sidebar(el, route, ctx, signal) {
    const [{ apps, why, archive, failed }, previews] = await Promise.all([list(ctx, signal), previewList(ctx, signal)]); if (signal.aborted) return;
    const unknown = archive?.state === "unknown";
    const archived = apps.filter((a) => a.archived);
    // Who builds a new app, in the person's words: a kernel seat by its KERNEL-WORDS name ("your Operator", not
    // "ask operator-agent"), else the lead's short name.
    const lead = ctx.lead ? leadName(ctx.lead) : "";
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
        previews.length ? html`<h3 class="or-tree-head">${PREVIEW_WORDS.group}</h3>${repeat(previews.filter((p) => !q || String(p.label).toLowerCase().includes(q)), (p) => p.id, (p) => html`<div class="or-tree-row" data-level="0"><a class="or-tree-item" href=${previewHref(p.id)} data-preview-row=${p.id} aria-current=${route.preview === p.id ? "page" : nothing}><span class="or-tree-icon"><span class=${`or-dot ${previewState(p).dot}`} aria-hidden="true"></span></span><span class="or-tree-label">${p.label}</span><span class="or-sr"> (${previewState(p).word})</span></a></div>`)}` : nothing}${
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
    // A place an app asked to open another app at (open-surface's hash): read and cleared here too, so only this draw can use it.
    const want = wantPlace; wantPlace = null;
    // Leaving Apps for another place lets the kept frames go (they're kept only while the person stays in Apps).
    signal.addEventListener("abort", () => { if (kept && !/^\/apps(\/|$)/.test(globalThis.location?.pathname ?? "")) { kept.clear(); kept = null; } }, { once: true });
    const head = html`<header class="v2-head"><div class="v2-headtext"><h1 class="v2-title">${AWORDS.title}</h1></div></header>`;
    // A preview's own page shows no app's frame: the kept ones wait hidden, as on the Apps page.
    if (route.preview) { kept?.hideAll(); return previewMain(el, route, ctx, signal); }
    const [{ apps, why, archive, failed }, previews] = await Promise.all([list(ctx, signal), route.app ? Promise.resolve([]) : previewList(ctx, signal)]); if (signal.aborted) return;
    if (failed) { kept?.hideAll(); fresh(el, html`<div class="v2-page ap-page">${head}<p class="v2-sub">${LOAD_FAILED}</p><button class="or-btn small ap-again" type="button" data-apps-again="1">Check again</button></div>`); /** @type {HTMLButtonElement} */ (el.querySelector("[data-apps-again]")).onclick = () => ctx.go(location.pathname + location.search, { replace: true }); return; }
    kept?.prune(apps);
    // The place: every live app as a card.
    if (!route.app) {
      kept?.hideAll();
      fresh(el, apps.length || previews.length ? placeTpl({ apps, previews, href: (key) => ctx.href({ app: key }), aboutHref: (a) => ctx.href({ app: "", peek: { kind: "app-about", ref: a.id } }) }) : html`<div class="v2-page ap-page">${head}${emptyTpl(ctx)}</div>`);
      wireCopy(el, signal);   // the share commands' Copy buttons (previews not shared where the person is)
      // Then the apps this Studio ships that are off, under the cards (drawn once read, so the cards never wait on it).
      const off = await offApps(ctx, signal, apps); if (signal.aborted || !off.length) return;
      const slot = document.createElement("section"); slot.className = "v2-section ap-offsec"; slot.dataset.appsOff = "";
      el.querySelector(".ap-page")?.append(slot); offSection(slot, off, ctx, signal);
      return;
    }
    const returning = mark === route.app;
    const a = appFor(apps, route.app, { returning });
    if (a && keyOf(a, apps) !== route.app) { if (want) wantPlace = want; ctx.go(ctx.href({ app: keyOf(a, apps) }), { replace: true }); return; }   // its own address
    if (!a) {
      kept?.hideAll();
      // A link to an app this Studio ships but has off (an agent's "open Observatory"): say so, with Turn on, which opens it here.
      const off = (await offApps(ctx, signal, apps)).find((x) => x.id === route.app); if (signal.aborted) return;
      fresh(el, html`<div class="v2-page ap-page">${head}<p class="v2-sub" data-app-off-intro>${off ? AWORDS.offHere(off.name) : why || AWORDS.gone}</p>${off ? html`<div class="ap-offsec" data-apps-off></div>` : nothing}</div>`);
      const slot = off ? el.querySelector("[data-apps-off]") : null;
      // Turned on, it opens at the link's own place: the page's #… (an app's deep link, /apps/terminal#agents&rig=pm&seat=build) goes with it.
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
    const by = a.by ? short(a.by) : "", agentable = a.id !== "local-preview" && !a.own;
    // Talk to <keeper>: its conversation beside the app (the drawer), so the app stays on screen and keeps running. The row's button is
    // pressed while that conversation is open, and pressing it again closes it (as its ✕ does); the phone's menu item opens it (the sheet
    // then covers the menu, and its own way back closes it).
    // An app with no keeper (Core's registered apps carry none) talks to this Studio's lead, as its own open-agent does (chatRef); the
    // lead isn't named as its keeper.
    // An app that can have an agent (app skills) talks only to its picked agent: with none, Talk to opens the pick step first (one click
    // picks, gives the app's skill and opens the conversation), so no app is quietly given to the lead.
    const talkTo = agentable ? (a.by || "-") : chatRef(undefined, a, ctx.lead), talker = talkTo === "-" ? "" : seatName(talkTo);
    const talkHref = talker ? ctx.href({ app: route.app, peek: { kind: "app-agent", ref: talkTo } }) : "";
    const talkKey = talker ? `app-agent:${talkTo}` : "";
    let talking = !!talkKey && new URL(location.href).searchParams.get("peek") === talkKey;
    // An app that asks to open in its own tab (the contract's popout) has no frame here: its page says so, with the way to open it.
    const popout = a.popout === true ? String(a.url || a.frame || "") : "";
    // The place this draw opens the app at: one its own open-surface asked for (wantPlace), for this app only.
    const place = want?.id === a.id ? want.hash : null;
    // Its frame, kept in the stage beside the page (frameStage) so it outlives a switch to another app; drawn in place only where there's
    // no stage (no main area to sit beside).
    const st = a.frame && !popout ? keptStage(el) : null;
    if (!st) kept?.hideAll();
    fresh(el, html`<div class="ap-open" data-staged=${st ? "" : nothing}><header class="ap-head"><div class="ap-headtext"><nav class="or-crumbs" aria-label="Breadcrumb"><ol><li><a href=${ctx.href({ app: "" })}>${AWORDS.title}</a></li><li><span>${folderOf(a)}</span></li></ol></nav><h1 class="ap-title"><span class="ap-mark">${appMark(a, 20)}</span><span id="apptitle">${a.name}</span></h1><p class="ap-sub"><span class="ap-part" id="appcrumb">${a.sub ?? ""}</span>${
      !agentable && by ? html`<span class="ap-part">${AWORDS.keptBy(by)}</span>` : nothing}${a.url ? html`<span class="ap-part ap-url">${shownAddress(a.url)}</span>` : nothing}<span class="ap-part" id="archstate">${a.archived ? AWORDS.isArchived : ""}</span></p>${
      // An app's agent (agent-pick.mjs): Core's record, changeable by anyone here; beside the line, never cut by its ellipsis. The project
      // preview has none.
      agentable ? html`<span class="ap-agentwrap" id="appagent">${agentPartTpl(a, a.by ? seatName(a.by) : "")}</span>` : nothing}</div><div class="ap-actions"><span class="ap-appacts" id="appactions" role="group" aria-label=${`${a.name} actions`}></span><span class="ap-markup" id="appmarkup"></span>${
      a.readme === true ? html`<a class="or-btn small" href=${ctx.href({ app: route.app, peek: { kind: "app-about", ref: a.id } })} data-app-about=${a.id}>${AWORDS.about}</a>` : nothing}${
      talker ? html`<button class="or-btn small" type="button" data-app-talk data-app-talk-name=${talker} aria-pressed=${String(talking)} aria-label=${AWORDS.talk(talker)} title=${AWORDS.talk(talker)}>${AWORDS.talkChoose}</button>`
        : agentable ? html`<button class="or-btn small" type="button" data-app-talk-choose>${AWORDS.talkChoose}</button>` : nothing}${
      a.url ? html`<a class="or-btn small" href=${a.url} target="_blank" rel="noopener" data-app-newtab>${AWORDS.newTab}<or-icon name="external" size="14"></or-icon><span class="or-sr"> (opens in a new tab)</span></a>` : nothing}<button class="or-btn small" type="button" id="archbtn" title=${a.archived ? "Show it with your apps again" : "Hide it in Archived; nothing about the app changes"}>${a.archived ? AWORDS.restore : AWORDS.archive}</button>${
      // On a phone the row is the name and Open in a new tab; Talk to and Archive move into this menu, so nothing is out of reach.
      html`<or-menu class="ap-more" label=${`More for ${a.name}`}><details class="or-menu"><summary aria-label=${`More for ${a.name}`}><or-icon name="more" size="18"></or-icon></summary><div class="or-menu-panel" role="menu" aria-label=${`More for ${a.name}`}>${
        talker ? html`<a role="menuitem" href=${talkHref} data-app-talk-menu>${AWORDS.talk(talker)}</a>`
          : agentable ? html`<button role="menuitem" type="button" data-app-talk-menu data-app-talk-choose-menu>${AWORDS.talkChoose}</button>` : nothing}${
        agentable ? html`<button role="menuitem" type="button" data-app-agent-menu>${a.agentUnread === true ? `${PWORDS.agent} ${PWORDS.unknown} · ${PWORDS.change}` : a.by ? `${PWORDS.agent} ${seatName(a.by)} · ${PWORDS.change}` : `${PWORDS.agent} ${PWORDS.none} · ${PWORDS.choose}`}</button>` : nothing}${a.url ? html`<a role="menuitem" href=${a.url} target="_blank" rel="noopener" data-app-newtab-menu>${AWORDS.newTab}<span class="or-sr"> (opens in a new tab)</span></a>` : nothing}<button role="menuitem" type="button" id="archbtn2">${a.archived ? AWORDS.restore : AWORDS.archive}</button></div></details></or-menu>`}</div></header>${agentable ? html`<div id="apppick"></div><p class="ap-msg ap-agentmsg" id="agentmsg" role="status"></p>` : nothing}${
      // The box owner's one-line note for the preview (why this Studio has two apps; the host passes it as a.note), plain text.
      a.note ? html`<p class="ap-note" data-app-note>${a.note}</p>` : ""}${signin}<div class="ap-frame">${
      !a.frame && !popout ? html`<p class="v2-sub ap-empty">${a.url ? AWORDS.ownTab : AWORDS.gone}</p>`
      : popout ? html`<p class="v2-sub ap-empty" data-app-popout>${AWORDS.ownTab} <a class="or-link" href=${popout} target="_blank" rel="noopener">${AWORDS.openApp(a.name)}</a></p>`
      : st ? nothing : frameTpl(a, place ? atPlace(a.frame, place) : frameAt(a.frame))}</div><span class="ap-msg" id="archmsg" role="status"></span><button class="or-btn small ap-recheck" type="button" id="archcheck">Check again</button></div>`);
    // Opened by a click (a card, the sidebar, a link): the new tab opens now, as the click asked; a redraw of this page or a visit by
    // Back or a reload never opens one by itself.
    if (popout && globalThis.navigator?.userActivation?.isActive && !(popped.id === a.id && Date.now() - popped.at < 10_000)) {
      popped = { id: a.id, at: Date.now() }; globalThis.open?.(popout, "_blank", "noopener");
    }
    let frame = /** @type {HTMLIFrameElement | null} */ (null), isNew = false;
    if (st) {
      ({ el: frame, isNew } = st.show(a, place));
      follow(st.stage, /** @type {HTMLElement} */ (el.querySelector(".ap-frame")), signal);
    } else { frame = /** @type {HTMLIFrameElement | null} */ (el.querySelector("iframe")); isNew = true; }
    el.querySelector("[data-app-reload]")?.addEventListener("click", () => { const f = frame; if (f) { f.style.colorScheme = "normal"; f.src = frameAt(a.frame); } });
    el.querySelector("[data-app-talk-menu]")?.addEventListener("click", (e) => /** @type {HTMLElement} */ (e.target)?.closest?.("details")?.removeAttribute("open"));
    const redrawApp = () => drawAgain(ctx.go, ctx.href({ app: route.app }), location.href);
    if (agentable) {
      // The pick step opens in place under the header. A pick redraws the app from Core's record (header, Talk to, the phone menu) and
      // says what moved once, on that draw; from Talk to, the redraw opens the picked agent's conversation beside the app.
      const slot = /** @type {HTMLElement} */ (el.querySelector("#apppick")), said = /** @type {HTMLElement} */ (el.querySelector("#agentmsg"));
      // A pick from Talk to redraws the app too (its header names the agent at once), then opens that agent's conversation beside it.
      const opened = (/** @type {boolean} */ talk) => openPick(slot, a, ctx, signal, { talk, computer: "", done: (seat, line) => {
        if (line) AGENT_LINE.set(a.id, line);
        if (talk && seat) TALK_AFTER.set(a.id, seat);
        redrawApp();
      } });
      const after = TALK_AFTER.get(a.id); TALK_AFTER.delete(a.id);
      if (after && a.by === after) ctx.peek?.({ kind: "app-agent", ref: after });
      const line = AGENT_LINE.get(a.id); AGENT_LINE.delete(a.id);
      // Just picked: the line says what moved, and the keyboard is back on the agent part (or, on a phone, the menu it was opened from).
      if (line) {
        said.textContent = line;
        const back = /** @type {HTMLElement | null} */ (el.querySelector("[data-app-agent-open]"));
        (back && back.offsetParent !== null ? back : /** @type {HTMLElement | null} */ (el.querySelector(".ap-more summary")))?.focus();
      }
      // The top bar's Talk to names this app's agent (shell/app.mjs talkLabel reads the row's button): it redraws once the app has drawn.
      globalThis.dispatchEvent?.(new CustomEvent("or-talk-agent"));
      el.querySelector("[data-app-agent-open]")?.addEventListener("click", () => opened(false));
      el.querySelector("[data-app-talk-choose]")?.addEventListener("click", () => opened(true));
      el.querySelector("[data-app-talk-choose-menu]")?.addEventListener("click", (e) => { /** @type {HTMLElement} */ (e.target)?.closest?.("details")?.removeAttribute("open"); opened(true); });
      el.querySelector("[data-app-agent-menu]")?.addEventListener("click", (e) => { /** @type {HTMLElement} */ (e.target)?.closest?.("details")?.removeAttribute("open"); opened(false); });
    }
    const talk = /** @type {HTMLButtonElement | null} */ (el.querySelector("[data-app-talk]"));
    if (talk) {
      const press = (/** @type {boolean} */ on) => { talking = on; talk.setAttribute("aria-pressed", String(on)); };
      talk.onclick = () => (talking ? ctx.go(ctx.href({ app: route.app }), { replace: true }) : ctx.peek?.({ kind: "app-agent", ref: talkTo }));
      // The drawer says when it opens (on which reading) and closes, whichever way it was opened or closed (this button, ✕, Esc, an app's open-agent).
      const viewer = (/** @type {any} */ e) => e?.target?.id === "viewer";
      globalThis.window?.addEventListener?.("or-drawer-open", (/** @type {any} */ e) => { if (viewer(e)) press(e.target.dataset?.peek === talkKey); }, { signal });
      globalThis.window?.addEventListener?.("or-drawer-close", (/** @type {any} */ e) => { if (viewer(e)) press(false); }, { signal });
    }
    const btn = /** @type {HTMLButtonElement | null} */ (el.querySelector("#archbtn")), msg = el.querySelector("#archmsg");
    // No white flash while an app loads: until its page arrives the frame is transparent over the theme's background (a loading page has
    // the normal colour scheme, and a dark frame around it would paint it an opaque white). Once loaded, the frame takes the page's dark
    // scheme again, so an app that doesn't say it's dark still gets the white page it was drawn on, and a dark app shows its own colours.
    // A kept frame already has its listener.
    if (isNew) frame?.addEventListener("load", () => { frame.style.colorScheme = ""; });
    // The annotation layer, once loaded (below): the app on screen's annotation messages go to it.
    let layer = /** @type {any} */ (null);
    if (frame && !a.own) {   // the project app is another origin and never speaks to the shell
      const titleEl = el.querySelector("#apptitle"), crumbEl = el.querySelector("#appcrumb"), actionsEl = el.querySelector("#appactions");
      const reply = (m) => frame.contentWindow?.postMessage(m, location.origin);
      const drawHead = (/** @type {NonNullable<ReturnType<typeof headerState>>} */ h) => {
        titleEl.textContent = h.title ?? a.name; crumbEl.textContent = h.crumb !== undefined ? h.crumb : (a.sub ?? "");
        // Marked as the app's own line about what's selected only when the app set it: the agent's page line (talk.mjs) uses no other.
        crumbEl.toggleAttribute?.("data-app-said", h.crumb !== undefined && h.crumb !== "");
        render(html`${repeat(h.actions, (x) => x.id, (x) => html`<button class="or-btn small" type="button" data-header-action=${x.id} title=${x.title ?? nothing} ?disabled=${x.disabled === true} aria-pressed=${x.on ? "true" : nothing} @click=${() => reply({ t: "header-action", id: x.id })}>${x.label}</button>`)}`, actionsEl);
      };
      // This page starts with no app actions (the last app's are gone with its page), then what this app declared before, if it did.
      if (declared.has(a.id) && declaredDoc.get(a.id) === docOf(frame)) drawHead(headerState(declared.get(a.id)));
      // Only this Studio's own app frames are heard: any of them may open an app; only the one on screen writes the header or the rest.
      const ours = (/** @type {any} */ w) => (st ? st.owns(w) : w === frame.contentWindow);
      const onMsg = (e) => {
        if (e.origin !== location.origin || !ours(e.source) || !e.data || typeof e.data !== "object") return;
        const to = surfaceTarget(apps, e.data);
        if (to) {
          if (to.ignored) { warnOnce(to.ignored); return; }
          const t = to.app ? apps.find((x) => x.id === to.app) : null;
          if (!t) { msg.textContent = "That app isn’t available on this machine."; return; }
          if (t.popout === true) { globalThis.open?.(atPlace(t.url || t.frame, to.hash ?? null), "_blank", "noopener"); return; }
          if (t.id === a.id) { if (to.hash) placeFrame(frame, a.frame, to.hash); return; }   // already on screen: only its place moves
          if (to.hash) wantPlace = { id: t.id, hash: to.hash };
          ctx.go(ctx.href({ app: keyOf(t, apps) }));
          return;
        }
        // What an app declares for its marks is kept for it from any of its frames, shown or kept hidden, and before a layer is up
        // (annotations-host declare, read with its document now); the app on screen's message also reaches the layer, below.
        // With a stage, its own listener records them for every kept frame (frameStage); a frame drawn in place is heard only here.
        if (!st && (e.data.t === "annotation-context" || e.data.t === "annotation-target") && e.source === frame.contentWindow) {
          const data = e.data; let doc = null; try { doc = frame.contentDocument ?? null; } catch { doc = null; }
          void annotationsHost().then((m) => m?.declare?.(a.id, frame, data, doc));
        }
        if (e.source !== frame.contentWindow || e.origin !== location.origin) return;
        const h = headerState(e.data);
        if (h) {
          const doc = docOf(frame), m = mergeHeader(declaredDoc.get(a.id) === doc ? declared.get(a.id) : undefined, e.data);
          declared.set(a.id, m); declaredDoc.set(a.id, doc); drawHead(headerState(m));
          if (h.dropped.length) {
            console.warn(`${a.name}: the header shows at most ${HEADER_ACTIONS_MAX} actions; dropped ${h.dropped.join(", ")}`);
            reply({ t: "header-overflow", limit: HEADER_ACTIONS_MAX, declared: h.declared, dropped: h.dropped });
          }
          return;
        }
        // Its agent's conversation beside it, in the drawer (already open on that agent: nothing to do).
        if (e.data.t === "open-agent") {
          const ref = chatRef(e.data.seat, a, ctx.lead);
          if (new URL(location.href).searchParams.get("peek") !== `app-agent:${ref}`) ctx.peek?.({ kind: "app-agent", ref });
          return;
        }
        if (LAYER_MESSAGES.has(e.data.t)) layer?.message?.(e.data, e.source);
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
      btn.disabled = unknown; btn.textContent = a.archived ? AWORDS.restore : AWORDS.archive;
      const btn2 = el.querySelector("#archbtn2");   // the phone's menu item: the same action, the same words
      if (btn2) { btn2.textContent = btn.textContent; btn2.setAttribute?.("aria-disabled", String(unknown)); }
      btn.title = a.archived ? "Show it with your apps again" : "Hide it in Archived; nothing about the app changes";
      msg.textContent = unknown ? ARCHIVE_UNKNOWN : why; recheck.hidden = !unknown;
    };
    const archLine = ARCH_LINE.get(a.id) ?? ""; ARCH_LINE.delete(a.id);
    draw(archive?.state === "unknown", archLine);
    // After the redraw that carries an archive's line, the keyboard goes to the visible … menu that runs Archive (the row's own button is hidden).
    if (archLine) /** @type {HTMLElement | null} */ (el.querySelector(".ap-more summary"))?.focus();
    recheck.onclick = async () => {
      const r = await list(ctx, signal); if (signal.aborted) return;
      const fresh = r.apps?.find((x) => x.id === a.id);
      if (fresh) a.archived = fresh.archived;
      draw(r.ok === false || r.archive?.state === "unknown", r.why);
      ctx.refreshSidebar();
    };
    btn.onclick = async () => {
      btn.disabled = true;
      const r = await ctx.api(`/api/studio/apps/${encodeURIComponent(a.id)}/${a.archived ? "restore" : "archive"}`, { method: "POST", body: {} });
      if (signal.aborted) return;
      if (r.ok === false) { draw(true, r.why); msg.textContent = r.why || ARCHIVE_UNKNOWN; return; }
      a.archived = r.archived;
      const said = a.archived ? (r.agentUnchanged === true ? AWORDS.archivedAgentUnchanged : r.agentCleared === false ? AWORDS.archivedAgentUnconfirmed : "Moved to Archived. The app is still open.") : "Restored to your apps.";
      ctx.refreshSidebar();
      // Archiving takes the app's agent away (no agent, no skill): the header and Talk to are drawn again from the record, with this line.
      // An unconfirmed clear redraws too: the header and Change then show Core's record as read now (or that it couldn't be read).
      if (a.archived && a.by) { ARCH_LINE.set(a.id, said); redrawApp(); return; }
      draw(false, said);
    };
    const btn2 = /** @type {HTMLButtonElement | null} */ (el.querySelector("#archbtn2"));
    if (btn2) btn2.onclick = () => { if (!btn.disabled) btn.click(); };   // the menu's Archive is the row's Archive
    // The annotation layer, over the frame on screen: its MARKUP toggle goes in the header's slot. A missing or failing layer leaves the app
    // as it is. It's attached for this page and let go when the page goes. The page is drawn without waiting for it.
    if (frame) void (async () => {
      const mod = await annotationsHost(); if (signal.aborted || typeof mod?.attachAnnotations !== "function") return;
      // The layer draws its button into the slot it's handed (this page's; a new page hands a new one).
      const slot = /** @type {HTMLElement | null} */ (el.querySelector("#appmarkup"));
      const onMarkupButton = (/** @type {(el: HTMLElement | null) => void} */ draw) => { draw(slot); };
      try {
        const made = await mod.attachAnnotations({ stage: st ? st.stage : el.querySelector(".ap-frame"), frameOf: (/** @type {string} */ id) => (st ? st.frameOf(id) : id === a.id ? frame : null),
          activeId: () => a.id, onMarkupButton, ctx, signal });
        if (!made) return;
        if (signal.aborted) { made.destroy?.(); return; }
        layer = made; made.setActive?.(a.id);
        signal.addEventListener("abort", () => { try { made.destroy?.(); } catch { /* the layer's own */ } }, { once: true });
      } catch (e) { console.warn("Apps: the annotation layer couldn't start", e); }
    })();
  },
});

/** About this app, for the drawer: its README read and rendered (escape-first, no links into this machine's files or apps), headed
 * About <name>; an app without one (404) or one too large to show (413) says so, and any other failed read says that instead. It reads
 * the status, as ctx.api answers a refusal ({ ok: false, status, why }: the shell passes no code). -> { head, tpl } (null if aborted). */
export async function aboutOf(id, ctx, signal) {
  const r = await Promise.resolve(ctx.api(`/api/studio/apps/${encodeURIComponent(id)}/readme`)).catch(() => null); if (signal?.aborted) return null;
  if (!r || r.ok !== true || typeof r.text !== "string")
    return { head: { kind: AWORDS.aboutKind, name: id }, tpl: html`<p class="v2-sub" role="status" data-app-about-none>${r?.status === 404 ? AWORDS.aboutNone : r?.status === 413 ? AWORDS.aboutTooLarge : AWORDS.aboutUnread}</p>` };
  const rendered = await markdown(r.text, { ctx, localFiles: false, appLinks: false, signal }); if (signal?.aborted) return null;
  return { head: { kind: AWORDS.aboutKind, name: typeof r.name === "string" && r.name ? r.name : id }, tpl: html`<article class="doc" data-app-about-doc>${trusted(rendered)}</article>` };
}

/** Copy buttons in what this place drew (the kit's one-click copy), unwired when the view goes. */
function wireCopy(el, signal) {
  if (!globalThis.document?.createElement || typeof el?.addEventListener !== "function") return;
  const off = installCopy(el); signal?.addEventListener?.("abort", off, { once: true });
}
