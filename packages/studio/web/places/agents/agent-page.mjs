// @ts-check
// The agent page's header, About and inline asks. From Core's real reports only:
//   - the state: THE one set of state words (locations.mjs stateOf, the same as the cards on the Agents page), from Core's arbitrated
//     activity (needs-input, working, idle), the session's state and an open ask to you in Needs you. "Running" only when nothing more is reported;
//   - 'Now:': the work item it's on now, else the newest thing it said, from the shared latest read for this one agent, every
//     NOW_MS while the page is visible (one cursor read, a conversation read only when it grew);
//   - no Allow/Deny anywhere: Core reports that it waits at a prompt, but no answer path for a Claude Code or Codex seat (decide-permission
//     is the runner seats' verb), so the person answers in the terminal itself.
import { html, render, nothing, trusted } from "../../shell/tpl.mjs";
import { namesOf } from "../../live-log.mjs";   // the one naming rule (Live's): two with one short name read apart
import { icon } from "../../kit/icons.mjs";
import { installConfirm } from "../../kit/confirm.mjs";
import { kindOf } from "../../kit/agent-view.mjs";   // About's Kind: the kit's one word per app, as on the network
import { rowOf, sayOf } from "./everything.mjs";
import { stateOf, agentsLink, hereSubOf, hereLocationOf, scopeKey, agoShort, saysOf, isUpkeepLine, KERNEL_RIG, LWORDS } from "./locations.mjs";
import { hereName } from "./machines.mjs";
import { dayClock } from "../../shell/times.mjs";
import { SIGNIN_CHANNEL, SIGNIN_KEY } from "./signin-banner.mjs";
import { recoveryOf, checkingLine } from "./recovery.mjs";
import { notesTpl } from "./setup-notes.mjs";   // an agent that started without its setup notes: the line and its action
import { stateChipTpl, aboutState } from "./state-chip.mjs";   // a header's state: the boards' mono chip   // a lead that needs a sign-in: the page's one orange is Sign in
import { heldWords } from "../../kit/agent-state.mjs";   // a held reply: "Waiting for <owner> to approve <name>'s answer"
/** A held reply's owner Core doesn't name: said plainly. */
const HELD_OWNER = "its owner";

/** An agent's one "Open in" menu: where this agent's terminal opens. "Herdr" names only the real Herdr app. */
export const OWORDS = Object.freeze({
  label: "Open in", aria: (/** @type {string} */ agent) => `Open ${agent} in…`,
  terminal: "Terminal", terminalHint: "Here, in Studio",
  herdr: (/** @type {string} */ computer) => `Herdr on ${computer}`, herdrHint: (/** @type {string} */ agent) => `Your Herdr app, with ${agent} in its own space`,
  // What an agent's Herdr open did (Core: focused where it was open, else opened alone; not running: nothing to show).
  focused: (/** @type {string} */ agent, /** @type {string} */ w) => `${agent} was already open in Herdr on ${w}. It's in front now.`,
  opened: (/** @type {string} */ agent, /** @type {string} */ w) => `Opened ${agent} in Herdr on ${w}, in its own space.`,
  notRunning: (/** @type {string} */ agent) => `${agent} isn't running, so Herdr has nothing to show. Start it, then open it again.`,
});
export const PWORDS = {
  now: (/** @type {string} */ t) => `Now: ${t}`,
  readingAgent: "Reading your agents…",
  popOut: "Pop out terminal ↗",
  pin: "Pin", pinned: "Pinned", leadPinned: "Your lead stays pinned",
  // While the agent can't work until its coding agent is signed in: the head's one orange, and the chip's words (as the Sign-ins card says).
  signIn: "Sign in", needsSignIn: "Needs a sign-in",
  agents: "Agents", tabs: "Agent",
};
export const NOW_MS = 15_000;
/** The event that asks the Now line to read Core's state now (an ask answered on the page), and the second read's delay. */
export const NOW_READ = "now-read", NOW_AGAIN_MS = 3000;
/** And a third read: Core's "since" (lastActivity) can lag its state, so "Idle for 9 min" (from before the prompt) showed ~20 s. */
export const NOW_LATER_MS = 12_000;
/** A lead page whose Conversation tab is missing (its resume token not in Core's record yet) adds the tab once the roster says
 * so, without remounting the open Terminal or replaying input. It re-reads the roster every pollMs for maxWaitMs, starting at render,
 * and again from the start of a fresh window whenever a sign-in is announced from any tab, the page becomes visible again, or the window
 * gets focus (A page opened before the sign-in had used up its window). A hidden page makes no read. It stops for good once
 * Conversation is confirmed, when the page is left, or when the roster says the agent stopped. Three complete rosters in a row without it
 * end the current window only (it left; the host may serve one kept roster three times). Claude normally has its token at launch, but a temporarily missing Conversation follows the same rule. */
export function waitForConversation(a, ctx, signal, ready, { pollMs = 2000, maxWaitMs = 90000, now = Date.now, win = globalThis } = {}) {
  if (!["codex", "claude-code"].includes(a?.app) || a?.capabilities?.conversation || !a?.capabilities?.terminal || signal.aborted) return;
  // The fresh roster below also updates the shell cache. This page applies that change in place; a shell redraw would replace
  // its Terminal and close its connection, even though only a new tab was needed.
  ctx.live?.();
  let timer = null, end = 0, done = false, missing = 0, reading = false;
  const off = [];
  const stop = () => { done = true; clearTimeout(timer); timer = null; for (const f of off.splice(0)) { try { f(); } catch { /* gone */ } } };
  const schedule = (ms) => { clearTimeout(timer); timer = setTimeout(read, Math.max(0, Math.min(ms, end - now()))); };
  const read = async () => {
    timer = null;
    if (done || signal.aborted || reading || now() >= end) return;
    if (win.document?.visibilityState !== "hidden") {
      reading = true;
      const r = await ctx.api("/api/studio/agents", { signal, fresh: true }).catch(() => null);
      reading = false;
      if (done || signal.aborted) return;
      const complete = !!r && !r.why && r.ok !== false && r.partial !== true && r.complete !== false && Array.isArray(r.agents)
        && !r.unreadRigs?.some((g) => g.rig === a.id.split("@")[1]);
      const current = complete ? r.agents.find((/** @type {any} */ x) => x.id === a.id) : null;
      if (current?.capabilities?.conversation) { a.capabilities.conversation = true; stop(); ready(); return; }
      if (current && OFFLINE.has(current.state)) { stop(); return; }
      missing = complete && !current ? missing + 1 : 0;
      // Three complete rosters without it: it left, so this window ends. The listeners stay (the host may serve one kept roster three times): the
      // host can answer one kept roster several times, so three answers may be one observation, and a later sign-in, return or focus
      // must still be able to find it. Only Conversation, an offline agent or leaving the page stop it for good.
      if (missing >= 3) { missing = 0; end = 0; clearTimeout(timer); timer = null; return; }
    }
    if (!done && now() < end) schedule(pollMs);
  };
  // A fresh window: at render after pollMs, and at once on a sign-in, a return to the page or focus.
  const again = (/** @type {number} */ delay) => { if (done || signal.aborted) return; end = now() + maxWaitMs; if (!reading) schedule(delay); };
  const listen = (/** @type {any} */ target, /** @type {string} */ type, /** @type {(e: any) => void} */ fn) => {
    if (!target?.addEventListener) return;
    target.addEventListener(type, fn); off.push(() => target.removeEventListener(type, fn));
  };
  try {
    if (typeof win.BroadcastChannel === "function") {
      const ch = new win.BroadcastChannel(SIGNIN_CHANNEL);
      ch.onmessage = () => again(0); off.push(() => ch.close());
    }
  } catch { /* no channel: the storage event and focus still work */ }
  listen(win, "storage", (e) => { if (e?.key === SIGNIN_KEY) again(0); });
  listen(win, "focus", () => again(0));
  listen(win.document, "visibilitychange", () => { if (win.document?.visibilityState === "visible") again(0); });
  signal.addEventListener("abort", stop, { once: true });
  end = now() + maxWaitMs;
  schedule(Math.min(pollMs, maxWaitMs));
}
const OFFLINE = new Set(["exited", "stopped", "detached"]);
// A session Core says runs but whose agent doesn't (a shell in front: about.agentGone) isn't running for a Restart's checks.
const runsNow = (/** @type {any} */ a) => ["running", "working", "waiting", "idle"].includes(a?.state) && a?.about?.agentGone !== true;

/** Fn runs when a sign-in is announced from any tab (Accounts' announceSignIn), the window gets focus, or the
 *  page becomes visible again, until the page is left. The page's "isn't signed in" lines read once at render; without this they stayed
 *  until a reload after the person signed in elsewhere. @param {AbortSignal} signal @param {() => void} fn */
export function onSigninAnywhere(signal, fn, { win = globalThis } = {}) {
  if (signal.aborted) return;
  const off = [];
  const listen = (/** @type {any} */ target, /** @type {string} */ type, /** @type {(e: any) => void} */ f) => {
    if (!target?.addEventListener) return;
    target.addEventListener(type, f); off.push(() => target.removeEventListener(type, f));
  };
  try {
    if (typeof win.BroadcastChannel === "function") { const ch = new win.BroadcastChannel(SIGNIN_CHANNEL); ch.onmessage = () => fn(); off.push(() => ch.close()); }
  } catch { /* no channel: the storage event and focus still work */ }
  listen(win, "storage", (e) => { if (e?.key === SIGNIN_KEY) fn(); });
  listen(win, "focus", () => fn());
  listen(win.document, "visibilitychange", () => { if (win.document?.visibilityState === "visible") fn(); });
  signal.addEventListener("abort", () => { for (const f of off.splice(0)) { try { f(); } catch { /* gone */ } } }, { once: true });
}

/** Core's coarse state: offline when its session isn't running; else its arbitrated activity ("running" only as an internal key, never a
 *  word on screen). @param {any} a */
export function trueState(a) {
  if (OFFLINE.has(a?.state)) return "offline";
  const act = a?.about?.activity ?? a?.activity ?? null;
  return act === "needs-input" ? "waiting" : act === "idle" ? "idle" : "running";   // working, unknown or not given: its session runs
}
/** Waiting for an answer in its terminal: whenever Core says it needs input, whatever reason it names (one
 *  real Claude permission dialog reads 'permission_prompt' or 'dialog owns input'). @param {any} a */
// A shell's prompt (Core: the agent isn't running in its pane, about.agentGone) is no agent waiting on an answer.
export const atPermission = (a) => a?.about?.agentGone !== true && trueState(a) === "waiting";

/** Its rig and pod, as Core names them (the pod from its logical id, pod.member). @param {any} a */
export const rigOf = (a) => String(a?.about?.rigName || a?.rig || "");
export const podOf = (a) => { const id = String(a?.about?.logicalId ?? ""); return id.includes(".") ? id.slice(0, id.indexOf(".")) : String(a?.pod ?? ""); };
/** Who it answers to, only where Studio knows: this Studio's lead answers to you; an agent in the lead's own rig answers to the lead. An
 *  agent in another rig: not known (its own rig's lead isn't recorded), so nothing. @param {any} a @param {string | null | undefined} lead */
export function answersTo(a, lead) {
  if (!lead || !a?.id) return null;
  if (a.id === lead) return { you: true, name: "" };
  const [name, leadRig] = String(lead).split("@");
  return rigOf(a) && rigOf(a) === leadRig ? { you: false, name } : null;
}

/** The header's line under the name: "<harness> · <rig> · <machine>", only the parts Studio knows.
 *  No pod and no "answers to" (About says who it answers to): "workshop pod in hosted · answers to you" named things a buyer never chose.
 *  A Hosted box's generic rig ("hosted") is left out too, since the machine's name already says which team: "Claude Code · General team".
 *  @param {any} a @param {{ lead?: string | null, APP: Record<string, string>, machine?: string }} o */
export function subline(a, { APP, machine = "" }) {
  const rig = rigOf(a), app = a?.about?.runtime || a?.app || "";
  // A machine's name as the Agents tree says it, its host in brackets kept: two machines can share a name (two "Computer 1").
  // The team by its name ("Kernel (Manager)", "Starter team"), never the rig id.
  return [APP[app] ?? app, rig && rig !== HOSTED_RIG ? teamWords(a) : "", machine].filter(Boolean).join(" · ");
}
/** An agent's team as a person reads it, as Agents' tree says it: the kernel team by its one name, any other by its spec's own name where
 *  Core reports one (rigLabel, "Build and check"), else its team's name (LWORDS.team). @param {any} a */
const teamWords = (a) => { const rig = rigOf(a); return (rig !== KERNEL_RIG && typeof a?.rigLabel === "string" && a.rigLabel) || LWORDS.team(rig); };
/** The rig name a Hosted box gives its team: generic, never the team's own name. */
export const HOSTED_RIG = "hosted";

/** The ref of "the same question" in Needs you, for the Terminal's footer: Studio has no record tying a terminal prompt to a Needs you item,
 *  so it's said only when this agent has exactly one open item there (with a ref); with none, or several, nothing. @param {any} d @param {any} a */
export function promptRef(d, a) {
  const open = (Array.isArray(d?.items) ? d.items : []).filter((/** @type {any} */ i) => i && !i.machine && i.from?.address === a?.id && (!i.layer || i.layer === "current") && i.open !== false);
  return open.length === 1 ? String(open[0].reference?.ref ?? "") : "";
}
/** The agent's state in THE one set of words (locations.mjs stateOf, the cards' own): Working · t, Waiting at a prompt · t, Needs you · t,
 *  Idle for / Idle since, On, Stopped, Stopped unexpectedly, Status unknown, Stopped (a shell in front of the agent). @param {any} a @param {Map<string, { at: string | null }> | null} [asks] */
export function headState(a, asks = null, now = Date.now()) {
  const at = new Map([...(asks ?? new Map())].map(([k, v]) => [k, v?.at ?? ""]));
  const r = rowOf(a, { machine: "", machineId: null, asks: at });
  return stateOf({ kind: r.kind, last: r.last, askAt: r.ask, sleep: r.sleep, page: true, gone: r.gone }, now);
}
/** Is the agent waiting for its coding agent to be signed in (Core's signinNeeded)? Then it can't work, whatever else it reports. @param {any} a */
export const needsSignIn = (a) => { const r = recoveryOf(a); return r?.reason === "signin" && !r.checking; };
/** The provider whose sign-in the host is checking for this agent, or null: then nothing asks the person to sign in. @param {any} a */
export const signinChecking = (a) => { const r = recoveryOf(a); return r?.reason === "signin" && r.checking ? /** @type {"claude" | "codex"} */ (r.provider) : null; };
/** The header's state: the boards' mono chip with the card's words ("WAITING AT A PROMPT · 12 MIN", "IDLE SINCE 20:29"; state-chip.mjs).
 *  A missing sign-in is said as such ("Needs a sign-in"), not as the prompt Claude sits at. @param {any} a @param {Map<string, any> | null} [asks] */
export const stateChip = (a, asks = null) => {
  const checking = signinChecking(a);
  if (checking) return stateTpl({ kind: "signin-checking", cls: "idle", words: checkingLine(checking) });   // no amber, no Sign in
  if (needsSignIn(a)) return stateTpl({ kind: "signin", cls: "waiting", words: PWORDS.needsSignIn });
  return stateTpl(headState(a, asks));
};
/** One header state's markup: the boards' mono chip (state-chip.mjs), for every header that says one. @param {{ kind: string, cls: string, words: string, detail?: string, line?: string }} s */
export const stateTpl = (s) => stateChipTpl(s);

/** The breadcrumb: location · rig · pod, each a link into Agents (the kit's .or-crumbs). A phone has no sidebar, so it starts at "Agents" and
 *  leaves out the location. @param {any} a @param {any} ctx */
export function crumbsOf(a, ctx) {
  const rig = rigOf(a), pod = podOf(a), sub = hereSubOf(ctx), name = hereName(ctx), place = hereLocationOf(ctx, name), loc = `${place}${sub ? ` · ${sub}` : ""}`;
  const items = [{ label: PWORDS.agents, href: "/agents", cls: "v2-phone-only" }, { label: loc, href: agentsLink({ scope: scopeKey.loc("here") }), cls: "v2a-desk-only" },
    // A Hosted box's generic rig ("hosted") isn't a name: the location before it already names the machine (it read:
    // "General team · OpenRig hosts › hosted › workshop"). Its pod keeps its link, scoped under that rig.
    // Once the location is "Hosted machine <n>", its generic rig reads as its team, as in the tree: "Hosted machine 1 › General team".
    // A team by its name ("Kernel (Manager)", "Starter team"), never the rig id.
    ...(rig && rig !== HOSTED_RIG ? [{ label: teamWords(a), href: agentsLink({ scope: scopeKey.rig("here", rig) }), cls: "" }]
      : rig === HOSTED_RIG && place !== name ? [{ label: name, href: agentsLink({ scope: scopeKey.rig("here", rig) }), cls: "" }] : []),
    // The kernel's pods each hold one agent, whom the page's title already names ("Advisor"): no pod crumb repeating it as "advisor".
    ...(rig && pod && rig !== KERNEL_RIG ? [{ label: pod, href: agentsLink({ scope: scopeKey.pod("here", rig, pod) }), cls: "" }] : [])];
  return html`<nav class="or-crumbs v2a-crumbs" aria-label="Breadcrumb"><ol>${items.map((c) => html`<li class=${c.cls || nothing}><a href=${c.href}>${c.label}</a></li>`)}</ol></nav>`;
}

/** The breadcrumb into its slot (#acrumbs). @param {HTMLElement} el @param {any} a @param {any} ctx @param {AbortSignal} _signal */
export function followCrumbs(el, a, ctx, _signal) {
  const c = el.querySelector("#acrumbs"); if (c) render(crumbsOf(a, ctx), c);
}
/** The header (all tabs): breadcrumb (#acrumbs, followCrumbs); the mark, the name and the state chip (its own render root, #achip); the line under it; Now; on the
 *  right Pop out terminal (#aact) and Pin. The phone keeps the chip with "<App> · <location>" on its own line. @param {any} a */
export function headTpl(a, /** @type {any} */ ctx, /** @type {{ APP: Record<string, string>, mark: unknown, pinned: boolean, extra?: unknown }} */ o) {
  const isLead = !!ctx.lead && a.id === ctx.lead, app = a?.about?.runtime || a?.app || "";
  // Pinned is the pressed look (the kit's chip: raised fill and ring), never the dashed disabled one; the lead's stays pinned (no toggle).
  const pin = isLead ? html`<button class="or-chip v2a-pin" type="button" aria-pressed="true" aria-disabled="true" title=${PWORDS.leadPinned}>${trusted(icon("pin", { size: 14 }))}${PWORDS.pinned}</button>`
    : html`<button class="or-chip v2a-pin" type="button" id="pin" aria-pressed=${String(o.pinned)}>${trusted(icon("pin", { size: 14 }))}${o.pinned ? PWORDS.pinned : PWORDS.pin}</button>`;
  const signIn = needsSignIn(a) ? html`<a class="or-btn small primary" href="/accounts" data-head-signin>${PWORDS.signIn}</a>` : nothing;
  return html`<header class="v2a-head"><div class="v2a-headtext"><div id="acrumbs"></div><h1 class="v2a-title"><span class="v2a-mark" aria-hidden="true">${o.mark}</span><span class="v2a-name">${a.name}</span><span class="v2a-break v2-phone-only"></span><span id="achip" class="v2a-chipslot"></span><span class="v2a-short v2-phone-only">${[o.APP[app] ?? app, hereName(ctx)].filter(Boolean).join(" · ")}</span></h1>${
    html`<p class="v2a-sub" data-subline>${subline(a, { lead: ctx.lead, APP: o.APP, machine: a?.about?.thisMachine === true ? hereName(ctx) : "" })}</p><p class="v2a-now" id="anow"></p>`}${
    // Started without its setup notes (signed in since, but Core never delivered its held startup): the line and Give it its notes.
    a?.about?.contextPending ? notesTpl({ id: a.id, name: a.name, notes: { ...a.about.contextPending, here: a.about.thisMachine === true } }, ctx) : nothing}${o.extra ?? nothing}</div><div class="v2a-actions">${signIn}<span class="v2a-acts" id="aact"></span>${pin}</div></header>`;
}

const paintNow = (/** @type {HTMLElement} */ el, /** @type {string} */ t) => render(t ? html`<span data-now title=${t}>${PWORDS.now(t)}</span>` : nothing, el);
/** 'Now:' in el, for one agent, refreshed while the page is visible; stopped by the page's signal. Its read also carries Core's state, so
 *  the header's chip and the Terminal banner follow it (onState). @param {HTMLElement | null} el */
export function nowLine(el, /** @type {any} */ a, /** @type {any} */ ctx, /** @type {AbortSignal} */ signal, /** @type {(() => void) | null} */ onState = null,
  /** @type {{ win?: any, paint?: (el: HTMLElement, t: string) => unknown, everyMs?: number }} */ { win = globalThis, paint = paintNow, everyMs = NOW_MS } = {}) {
  if (!el || !a?.capabilities?.conversation) return;
  let cursor = "", said = "", saidAt = "", timer = /** @type {any} */ (null);
  const draw = (/** @type {string} */ t) => paint(el, t);
  const read = async () => {
    if (signal.aborted || win.document?.visibilityState !== "visible") return;
    const r = await ctx.api(`/api/studio/agents/latest?ids=${encodeURIComponent(a.id)}&c=${encodeURIComponent(cursor)}`, { signal }).catch(() => null);
    if (signal.aborted) return;
    const x = Array.isArray(r?.agents) ? r.agents.find((/** @type {any} */ y) => y.id === a.id) : null; if (!x) return;
    // The same read carries Core's state. When it moves (a prompt answered, a session ended), the header's
    // chip and the Terminal banner follow (onState), instead of saying 'waiting' after the person answered.
    let moved = false;
    for (const k of /** @type {const} */ (["state", "activity", "lastActivity"])) if (x[k] !== undefined && (k === "state" ? a.state : a.about?.[k]) !== x[k]) { if (k === "state") a.state = x[k]; else if (a.about) a.about[k] = x[k]; moved = true; }
    // And whether its agent has dropped to its shell (Core's reading; shellBlocked where this machine offers no shell), both ways, so
    // the chip and the stopped line with Restart follow an exit, or a return, while the page is open.
    // A live read that hasn't caught up with the terminal's own "quit" (quitAgents) doesn't take the page back to a live state.
    for (const k of /** @type {const} */ (["agentGone", "shellBlocked"])) if (typeof x[k] === "boolean" && a.about && (a.about[k] === true) !== x[k] && !(k === "agentGone" && !x[k] && quitAgents.has(a.id))) { if (x[k]) a.about[k] = true; else delete a.about[k]; moved = true; }
    // And its usage limit (null: none now), so the page's note follows a limit reached or over while it's open.
    if (x.usageLimit !== undefined && a.about && JSON.stringify(a.about.usageLimit ?? null) !== JSON.stringify(x.usageLimit)) {
      if (x.usageLimit) a.about.usageLimit = x.usageLimit; else delete a.about.usageLimit;
      moved = true;
    }
    // And its sleep (null: not asleep now), so a wake that starts, fails or ends while the page is open shows in its state (CodeRabbit on #5747).
    if (x.sleep !== undefined && a.about && JSON.stringify(a.about.sleep ?? null) !== JSON.stringify(x.sleep)) {
      if (x.sleep) a.about.sleep = x.sleep; else delete a.about.sleep;
      moved = true;
    }
    if (moved) onState?.();
    const was = cursor; if (x.chat?.cursor) cursor = x.chat.cursor;
    // What it's doing for the person (saysOf: never its upkeep, a notice's answer or queue bookkeeping); a later read with only upkeep keeps
    // the line. The same messages sent again with their notices marked (the server's `<cursor>.m`) are a correction of that very read: what
    // it now says replaces the line, even nothing (a reply the marked notice folds is no longer what the agent is doing). It corrects only
    // a line that read set (saidAt): a line kept from an earlier read isn't about the messages being corrected.
    if (x.chat?.changed && Array.isArray(x.chat.messages)) {
      const s = saysOf(x.chat.messages).says;
      if (s) { said = s; saidAt = cursor; } else if (cursor === `${was}.m` && saidAt === was) { said = ""; saidAt = cursor; }
    }
    // Core's working summary is the agent's latest line, upkeep included (the one line OpenRig's
    // notices ask for), which would show before the real reply. An upkeep line keeps what it last said for the person (saysOf's rule).
    const w = x.working?.summary;
    draw(w && !isUpkeepLine(w) ? sayOf(w) : said);
  };
  const loop = () => { timer = setTimeout(async () => { await read(); if (!signal.aborted) loop(); }, everyMs); };
  signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  read().then(() => { if (!signal.aborted) loop(); });
  // An ask answered on this page (NOW_READ on this element): read Core's state at once and again a moment later (Core takes a moment to
  // see a prompt leave), so the header doesn't say "Waiting at a prompt" for a whole NOW_MS after the card says it's answered (22 s).
  el.addEventListener?.(NOW_READ, () => {
    read();
    for (const ms of [NOW_AGAIN_MS, NOW_LATER_MS]) { const t = /** @type {any} */ (setTimeout(read, ms)); t?.unref?.(); signal.addEventListener("abort", () => clearTimeout(t), { once: true }); }
  }, { signal });
}

/** The lead page's live header: 'Now:' and Core's state (the chip, the Terminal banner) from the start when Conversation is there, else
 *  from the moment waitForConversation confirms it. nowLine returns at once without Conversation, and the
 *  page's ctx.live() stops the soft redraw that used to start it again, so it starts here, in place, with the open Terminal kept.
 *  @param {HTMLElement | null} el */
export function followConversation(el, /** @type {any} */ a, /** @type {any} */ ctx, /** @type {AbortSignal} */ signal,
  /** @type {{ onConversation: () => void, onState: () => void }} */ { onConversation, onState }, /** @type {any} */ opts = {}) {
  waitForConversation(a, ctx, signal, () => { onConversation(); nowLine(el, a, ctx, signal, onState, opts); }, opts);
  nowLine(el, a, ctx, signal, onState, opts);
}

/** An agent the page opened as stopped: its roster entry is read again every everyMs while the page is visible, and once Core says it runs
 *  again, onBack() draws the page afresh (its state, tabs and Conversation). Nothing else re-reads a stopped agent's page: the Now line
 *  needs a Conversation and waitForConversation stops at an offline state, so after a machine restart the page said "isn't running" until
 *  a reload. @param {any} a @param {any} ctx @param {AbortSignal} signal @param {() => void} onBack */
export const RETURN_MS = 10_000;
/** This machine's agents whose terminal socket said they quit (a shell in front: talk-front) before Core's reading (about.agentGone)
 *  caught up. The page reads them as gone meanwhile; Core's reading, a return, or a Restart clears the mark. */
export const quitAgents = new Set();
export function followReturn(a, ctx, signal, onBack, /** @type {{ everyMs?: number, win?: any, busy?: () => boolean }} */ { everyMs = RETURN_MS, win = globalThis, busy = () => false } = {}) {
  // Stopped, or (no shell on this machine) dropped to its shell with Restart offered in place (about.shellBlocked): the page redraws once
  // it runs.
  // An agent dropped to its shell (about.agentGone, with or without noShell) reads Stopped too, so it's followed back the same way.
  if (!(OFFLINE.has(a?.state) || a?.about?.shellBlocked === true || a?.about?.agentGone === true) || signal.aborted) return;
  // A page that opened stopped takes "running" as back (base's rule). One that opened shell-blocked was already "running" with a shell in
  // front, so only a confirmed reading is a return: running and Core's enrichment read it (agentGone false, never merely absent).
  const openedStopped = OFFLINE.has(a?.state);
  const byRoster = (/** @type {any} */ cur) => (openedStopped ? runsNow(cur) : runsNow(cur) && cur?.about?.agentGone === false);
  // This page's own socket saw it quit (quitAgents) before Core's roster did: a roster that still reads it running may be from before the
  // quit, so only the pane itself read now (front "agent": the agent in front again) is a return (CodeRabbit on #5770: a stale roster read
  // cleared the quit and redrew the page while the pane was a shell). Never typing "on", which a machine with a shell gives unread; an
  // unread pane isn't a return, and the page keeps following.
  const paneBack = async () => (await ctx.api(`/api/studio/agents/${encodeURIComponent(a.id)}/typing?fresh=1`, { signal, fresh: true }).catch(() => null))?.front === "agent";
  const returned = async (/** @type {any} */ cur) => byRoster(cur) && (!quitAgents.has(a.id) || await paneBack());
  let timer = /** @type {any} */ (null), missing = 0, back = false;
  const read = async () => {
    timer = null;
    if (signal.aborted) return;
    // Back already, but the person is typing (or a Remove confirm is open): the redraw waits for them.
    if (back) { if (!busy()) { onBack(); return; } timer = setTimeout(read, everyMs); return; }
    if (win.document?.visibilityState !== "hidden") {
      const r = await ctx.api("/api/studio/agents", { signal, fresh: true }).catch(() => null);
      if (signal.aborted) return;
      const complete = !!r && r.ok !== false && !r.why && r.partial !== true && Array.isArray(r.agents);
      const cur = Array.isArray(r?.agents) ? r.agents.find((/** @type {any} */ x) => x.id === a.id) : null;
      // A failed start may leave it stopped but expose the actual sign-in requirement. Replace Restart with that action too.
      const signIn = (x) => ["claude", "codex"].includes(x?.about?.signinNeeded) ? x.about.signinNeeded : null;
      const changedSignIn = complete && cur?.about && Object.hasOwn(cur.about, "signinNeeded") && signIn(cur) !== signIn(a);
      // The quit mark goes only when it's really back (CodeRabbit on #5770): a sign-in-only redraw keeps it, so the next draw still knows it
      // quit and never trusts a stale running roster.
      const isBack = await returned(cur);
      if (isBack || changedSignIn) { if (signal.aborted) return; back = true; if (isBack) quitAgents.delete(a.id); if (!busy()) { onBack(); return; } }
      // Three complete rosters without it: it left, so the page stops asking (waitForConversation's rule).
      missing = complete && !cur ? missing + 1 : 0;
      if (missing >= 3) return;
    }
    timer = setTimeout(read, everyMs);
  };
  signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  timer = setTimeout(read, everyMs);
}

/** Where the real Herdr opens for this viewer ('desktop', 'forwarded' or null), whether this Studio lists the Herdr app, and show (both,
 *  with Herdr running), read once per Studio and kept HERDR_KEEP_MS (every tab switch redrew the header and
 *  asked again, a status read of up to 3 s). A read that failed isn't kept. -> { at, app } @param {any} ctx */
export const HERDR_KEEP_MS = 60_000;
const herdrKept = new WeakMap();
export function herdrWhere(ctx) {
  const k = herdrKept.get(ctx);
  if (k && Date.now() - k.at < HERDR_KEEP_MS) return k.p;
  const p = (async () => {
    const h = await ctx.api("/api/studio/terminal/herdr").catch(() => null);
    if (!h || h.ok === false) { herdrKept.delete(ctx); return { at: null, app: false, show: false }; }
    // show: "Open in Herdr" appears only when the real Herdr is installed AND running on this machine and the real Herdr opens from
    // this browser (the owner's own computer, or /team/), every button alike. It never goes to Studio's app; a Studio Herdr app isn't
    // needed (current Studio Apps ship none: the Terminal app took its place), so app is reported but never decides.
    const app = h.app === true, running = h.running === true;
    const at = h.herdr === "desktop" ? "desktop"
      : h.herdr === "forwarded" && (await ctx.api("/api/studio/place").catch(() => null))?.team === "/team/" ? "forwarded" : null;
    return { at, app, show: running && at !== null };
  })();
  herdrKept.set(ctx, { at: Date.now(), p });
  return p;
}
/**
 * An agent's one "Open in" menu: Terminal (here, in Studio) and, where the real Herdr runs on this computer, Herdr on <computer> (that
 * agent alone: focused where Herdr already shows it, else in a space of its own; never its pod or rig). Shown only when there's more than
 * one place to open, so without Herdr the page keeps its Terminal tab and no menu. `here`: the Terminal tab itself.
 * @param {any} a @param {any} ctx @param {{ where: string, here?: boolean, busy?: boolean, said?: string, go: () => void }} o
 */
export function openInTpl(a, ctx, { where, here = false, busy = false, said = "", go }) {
  const name = String(a?.name || a?.id || ""), aria = OWORDS.aria(name);
  return html`<or-menu label=${aria}><details class="or-menu" data-open-in><summary class="or-btn small" aria-label=${aria}>${OWORDS.label} ▾</summary><div class="or-menu-panel" role="menu" aria-label=${aria}><a role="menuitem" href=${ctx.href({ agent: a.id, tab: "term" })} aria-current=${here ? "page" : nothing} data-open-terminal>${OWORDS.terminal}<small>${OWORDS.terminalHint}</small></a><button role="menuitem" type="button" data-open-herdr aria-disabled=${busy ? "true" : nothing} @click=${() => { if (!busy) go(); }}>${OWORDS.herdr(where)}<small>${OWORDS.herdrHint(name)}</small></button></div></details></or-menu>${
    said ? html`<span class="v2a-said" role="status">${said}</span>` : nothing}`;
}
/** What an agent's Herdr open did, in one line. @param {any} r Studio's answer @param {string} name @param {string} where @param {{ down: (w: string) => string, failed: (why: unknown) => string }} HW */
export const openInSaid = (r, name, where, HW) => !r?.ok ? (r?.kind === "herdr_down" ? HW.down(where) : HW.failed(r?.why))
  : r.focused === true ? OWORDS.focused(name, where) : r.opened > 0 ? OWORDS.opened(name, where) : OWORDS.notRunning(name);
/** The body an agent's Herdr open sends: its rig and its seat (the page's agent id is its seat's session name). null without a rig. @param {any} a */
export const herdrOpenBody = (a) => { const rig = a?.about?.rigName || a?.rig || ""; return rig && a?.id ? { rig, seat: String(a.id) } : null; };

/** The header's Pop out and "Open in" actions, into el. The Herdr failure words come from index.mjs. `here`: the page is on its Terminal
 *  tab, so the menu's Terminal is the current place. @param {HTMLElement | null} el */
export async function headActions(el, /** @type {any} */ a, /** @type {any} */ ctx, /** @type {AbortSignal} */ signal, /** @type {{ down: (w: string) => string, failed: (why: unknown) => string }} */ HW, here = false) {
  if (!el) return;
  const pop = a?.capabilities?.terminal ? html`<a class="or-btn small" data-pop-out href=${ctx.href({ agent: a.id, tab: "term" })} target="_blank" rel="noopener">${PWORDS.popOut}</a>` : nothing;
  render(pop, el);
  const body = herdrOpenBody(a);
  if (!body || !a?.capabilities?.terminal) return;
  const { at, show } = await herdrWhere(ctx); if (signal.aborted) return;
  const where = ctx.workspace || "this computer";
  // Only when the real Herdr runs here, its app is here and Herdr opens from this browser (herdrWhere's show), and only on the owner's own
  // computer: Core's open adds a space and focuses a pane, which a link through /team/ can't. Never Studio's app.
  if (!show || at !== "desktop") return;
  let busy = false, said = "";
  const draw = () => render(html`${pop}${openInTpl(a, ctx, { where, here, busy, said, go })}`, el);
  async function go() {
    busy = true; said = ""; draw();
    const r = await ctx.api("/api/studio/terminal/open-all", { method: "POST", body }).catch(() => null);
    busy = false; if (signal.aborted) return;
    said = openInSaid(r, String(a?.name || a?.id || ""), where, HW);
    draw();
  }
  draw();
}

// About: two columns of label and value, only the rows Studio knows ("Not known" only where a row is
// always drawn and its value is missing). Then Restart, Open its folder in Files and Remove, each only where it works today.
export const AWORDS = {
  role: "Role", rig: "Rig", location: "Location", machineId: "Machine ID", unnamedMachine: "Unnamed machine", runsOn: "Runs on", kind: "Kind", answersTo: "Answers to",
  state: "State", network: "Network", started: "Started",
  notKnown: "Not known",
  // Why Core doesn't know the model, in plain words, where the reason passes two tests (only what Studio knows; what to
  // expect); any other reason stays unsaid. Core: model-divergence/current-model-reader.ts.
  modelWhy: Object.freeze({ "record-predates-current-occupant": "model shows after its next turn" }),
  sharedWith: (/** @type {string} */ n) => `Shared with ${n}'s network`, notOnNetwork: "Not on a network", you: "You",
  // On a network whose name this Studio doesn't know (an alias, or a network with no name): never "Not known's network".
  sharedWithUnnamed: "Shared with your OpenRig network",
  inPod: (/** @type {string} */ who, /** @type {string} */ pod) => `${who} in the ${pod} pod`,
  rigAgents: (/** @type {number} */ n) => `${n} agent${n === 1 ? "" : "s"}`,
  openFolder: "Open its folder in Files",
};
/** About's rows: [label, value][] for each column. "Started" is Core's startupCompletedAt, drawn only when Core sends it; "In this seat" (how
 *  many agents have held it, since when) comes once Core sends it. Until then each could only say "Not known", so neither is drawn.
 *  @param {any} a @param {any} ctx @param {{ APP: Record<string, string>, appIcon: (app: string) => unknown, machine: string, machineSub?: string, asks?: Map<string, any> | null, rigCount?: number | null }} o */
export function aboutRows(a, ctx, o) {
  const ab = a?.about ?? {}, nk = html`<span class="v2a-muted">${AWORDS.notKnown}</span>`;
  const id = String(ab.logicalId ?? ""), dot = id.indexOf("."), member = dot > 0 ? id.slice(dot + 1) : "", pod = podOf(a), rig = rigOf(a);
  const isLead = !!ctx.lead && a.id === ctx.lead, to = answersTo(a, ctx.lead);
  const runtime = ab.runtime || a?.app || "", model = ab.model || ab.modelObservation?.model || "";
  // A model Core can't name yet, with a reason worth saying (a restarted agent before its first turn): that reason, never a guess.
  // Core names why in `reason` (an older Core put it in `source`).
  const why = !model ? AWORDS.modelWhy[/** @type {keyof typeof AWORDS.modelWhy} */ (String(ab.modelObservation?.reason ?? ab.modelObservation?.source ?? ""))] ?? "" : "";
  // "Your network" is the hub's placeholder for a network never named, not a name: never "Shared with Your network's network".
  const netName = typeof ab.network?.name === "string" && !/^your network$/i.test(ab.network.name.trim()) ? ab.network.name : "";
  const net = isLead && netName ? AWORDS.sharedWith(netName) : isLead && (ab.networkAlias || ab.network) ? AWORDS.sharedWithUnnamed : AWORDS.notOnNetwork;
  const s = headState(a, o.asks ?? null);
  /** @type {[string, unknown][]} */
  const who = [
    [AWORDS.role, member && pod ? AWORDS.inPod(member, pod) : a?.pod ? AWORDS.inPod(a.name, a.pod) : nk],
    // A Hosted box's generic rig ("hosted") reads as its machine's name, which is the team the buyer chose.
    [AWORDS.rig, rig ? `${rig === HOSTED_RIG && o.machine ? o.machine : rig}${Number.isInteger(o.rigCount) && Number(o.rigCount) > 0 ? ` · ${AWORDS.rigAgents(Number(o.rigCount))}` : ""}` : nk],
    // A location by its name, never its raw id; another machine's id is its own row.
    [AWORDS.location, ab.thisMachine === true ? `${o.machine}${o.machineSub ? ` · ${o.machineSub}` : ""}` : ab.hostSelfId ? AWORDS.unnamedMachine : nk],
    ...(ab.thisMachine !== true && ab.hostSelfId ? /** @type {[string, unknown][]} */ ([[AWORDS.machineId, html`<code>${ab.hostSelfId}</code>`]]) : []),
    [AWORDS.runsOn, runtime ? html`<span class="v2a-runs">${o.appIcon(runtime)}${o.APP[runtime] ?? runtime}${model ? html` · <code>${model}</code>` : why ? html` · <span class="v2-dim">${why}</span>` : nothing}</span>` : nk],
    // Kind ("Coding agent" everywhere, Studio's own agents included), only where the kit has a word for the app.
    ...(kindOf(runtime) ? /** @type {[string, unknown][]} */ ([[AWORDS.kind, kindOf(runtime)]]) : []),
    ...(to ? /** @type {[string, unknown][]} */ ([[AWORDS.answersTo, to.you ? AWORDS.you : to.name]]) : []),
  ];
  const started = dayClock(ab.startedAt);   // Core's startupCompletedAt: "Today, 8:58 AM", "26 Nov, 4:20 PM"
  /** @type {[string, unknown][]} */
  const state = [[AWORDS.state, aboutState(s)], [AWORDS.network, net],
    ...(started ? /** @type {[string, unknown][]} */ ([[AWORDS.started, started]]) : [])];
  return { who, state };
}
/** Open its folder in Files, when Files can open it. @param {any} a @param {any} ctx */
export const aboutFolder = (a, ctx) => { const f = a?.about?.folder;
  return f && typeof f.root === "string" ? html`<a class="or-btn small" data-open-folder href=${ctx.href({ file: { root: f.root, path: f.path ?? "" } })}>${AWORDS.openFolder}</a>` : nothing; };
/** The two columns, the actions' row (#awrites: aboutWrites draws Restart, the folder and Remove there) and the line that says what happened.
 *  @param {any} a @param {any} ctx @param {Parameters<typeof aboutRows>[2]} o */
export function aboutCards(a, ctx, o) {
  const { who, state } = aboutRows(a, ctx, o);
  const col = (/** @type {[string, unknown][]} */ rows, /** @type {string} */ key) => html`<dl class="or-kv lined" data-about-card=${key}>${rows.map(([k, v]) => html`<dt>${k}</dt><dd>${v}</dd>`)}</dl>`;
  return html`<div class="v2a-pane v2a-about"><div class="v2a-cols">${col(who, "who")}${col(state, "state")}</div><p class="v2a-said" data-about-signin hidden></p><div class="v2a-aboutacts" id="awrites" data-about-actions></div><p class="v2a-said" role="status" data-write-said hidden></p></div>`;
}

// Whose account an agent uses (Studio shows it): its runtime's active account in this machine's Sign in list (GET /api/signin,
// read fresh each time About draws, so a Use shows on the next read), and who added it, from that answer's addedBy and viewer only. An agent
// on another machine, a token or a sign-in set up outside the page, or a read that didn't answer: nothing. Never a credential.
export const SWORDS = {
  signedIn: (/** @type {string} */ account, /** @type {string | null} */ by) => `Signed in with ${account}${by ? ` · added by ${by}` : ""}`,
  you: "you", claude: "a Claude account", codex: "a ChatGPT account",
};
const SIGNIN_OF = /** @type {Record<string, "claude" | "codex">} */ ({ "claude-code": "claude", codex: "codex" });
/** The About line for this agent from a Sign in list, or null when it isn't known. @param {any} a @param {any} s GET /api/signin's answer */
export function signinLine(a, s) {
  const p = SIGNIN_OF[a?.about?.runtime || a?.app || ""];
  if (!p || a?.about?.thisMachine !== true || !s || s.ok === false) return null;
  const cur = s.current?.[p], list = Array.isArray(s.accounts?.[p]) ? s.accounts[p] : [], x = list.find((/** @type {any} */ y) => y?.active === true);
  if (!x || cur?.signedIn !== true || cur.via === "token") return null;
  const account = (typeof x.label === "string" && x.label) || (p === "claude" && typeof cur.account === "string" && cur.account) || SWORDS[p];
  const viewer = typeof s.viewer === "string" ? s.viewer.toLowerCase() : null, by = typeof s.owner === "boolean" && typeof x.addedBy === "string" && x.addedBy ? x.addedBy : null;
  return SWORDS.signedIn(account, by && viewer && by.toLowerCase() === viewer ? SWORDS.you : by);
}
/** Reads the Sign in list and fills About's line (aboutCards' [data-about-signin]). @param {HTMLElement | null} el @param {any} a @param {any} ctx @param {AbortSignal} signal */
export async function aboutSignin(el, a, ctx, signal) {
  if (!el || !SIGNIN_OF[a?.about?.runtime || a?.app || ""] || a?.about?.thisMachine !== true) return;
  const s = await ctx.api("/api/signin", { signal, fresh: true }).catch(() => null);
  if (signal.aborted) return;
  const t = signinLine(a, s);
  el.textContent = t ?? ""; el.hidden = !t;
}

// About's Restart and Remove (matched to Core's verbs; a remove reads as leaving the rig, with what it did kept). A restart
// promises nothing about the conversation before Core answers (conversation continuity). Both confirm first. Everyone admitted sees them where this Studio makes
// changes (canSend). Another machine's agent opens on its own page instead (machines.mjs).
export const RWORDS = {
  restart: "Restart", remove: "Remove",
  // The can't-resume confirm ("fresh") is a Restart too; it fell to hasWork's title ("… give its work to ?").
  restartTitle: (/** @type {string} */ a) => `Restart ${a}?`,
  restartBody: "It stops what it's doing and starts again. Its files and what it learned stay.",
  cancel: "Cancel",
  removeTitle: (/** @type {string} */ a, /** @type {string} */ rig) => `Remove ${a} from ${rig}?`,
  removeBody: "It stops and leaves the rig. Its conversations, its work and what it learned stay in the record.",
  keep: "Keep it",
  hasWork: (/** @type {string} */ a, /** @type {string} */ lead) => `${a} has open work. Remove it and give its work to ${lead}?`,
  giveWork: (/** @type {string} */ lead) => `Give its work to ${lead} and remove`,   // what happens first
  // Once Core says it resumed the same session (the host's `resumed`), "<agent> is back in the same
  // conversation."; otherwise "<agent> started a new session." Never guessed, never promised before. Shown under the buttons until the
  // person leaves the page.
  restarting: "Restarting…",
  sameConversation: (/** @type {string} */ a) => `${a} is back in the same conversation.`,
  newSession: (/** @type {string} */ a) => `${a} started a new session.`,
  // Core couldn't check everything a fresh start needs (a startup file it couldn't read, say) and started it anyway, as the CLI does:
  // said plainly, with Core's own warnings, so the person knows what to look at if it misbehaves.
  unchecked: (/** @type {string[]} */ w) => `Some of what it needs couldn't be checked first: ${w.join(" ")}`,
  // Core called it resumed, but it came back in a different conversation than the one it was in (no button:
  // none would bring the newer one back).
  otherConversation: (/** @type {string} */ a) => `${a} restarted in an older conversation, not the one it was just in.`,
  // No answer came back (the connection dropped, a gateway gave up): it may well have restarted, so never "Nothing changed".
  noAnswer: (/** @type {string} */ a) => `Studio didn't hear back, so it can't say whether ${a} restarted.`,
  // A Restart whose answer was lost, said plainly once Studio has read it back.
  restartedNow: (/** @type {string} */ a) => `${a} restarted.`,
  // A stopped agent's Restart (the header's, and Needs you's restart=1) that came back on its own meanwhile.
  backAlready: (/** @type {string} */ a) => `${a} is running again, so it wasn't restarted.`,
  // The host's once per agent: another tab or person's Restart of it is still going, or just finished.
  busyElsewhere: (/** @type {string} */ a) => `${a} is already restarting from another page.`,
  // A stopped-only answer showed Core's own reason, cut at 200 characters mid-command ("…start only this seat
  // fresh: rig s"). The person gets a sentence; the lost-conversation case (Core won't start it fresh by itself) says why.
  stoppedOnly: (/** @type {string} */ a) => `${a} stopped but didn't start again.`,
  unresumable: (/** @type {string} */ a) => `${a} stopped and didn't start again, because its conversation couldn't be picked up.`,
  // When Core forecasts before anything stops that it can't pick the conversation up (its rig launch plan), the
  // confirm says so; "Keep it running" first, then "Start a new session" (not red: nothing is removed). The same button follows a stop that
  // couldn't pick it up. A new session only on the person's click; Core starts it fresh, with the summary where it supports one.
  cantResume: (/** @type {string} */ a) => `${a}'s conversation can't be picked up, so restarting starts a new session.`,
  keepRunning: "Keep it running",
  startNew: "Start a new session",
  failed: (/** @type {string} */ why) => `Nothing changed: ${why}`,
};
/** What a Restart's answer says, in RWORDS: back in the same conversation only when the answer says `resumed`, else a new session; no
 *  answer; stopped only; or nothing changed and why. @param {string} name @param {any} r */
/** No answer to a Restart: no reply at all, a gateway's own answer in front of this Studio (ctx.api's `unreached`: cloudflared's 502 or
 *  Cloudflare's 503/504/52x/530 with no Studio JSON), or the host saying Core didn't answer in time (status 502/504 in its own answer). It
 *  may have run: Studio reads back and never says "Nothing changed". @param {any} r */
/** A Restart's read-back, said plainly, only with evidence: running, and it was stopped when pressed or Core's start
 *  time changed since: "<agent> restarted."; Core reads it stopped: "<agent> is still stopped."; otherwise "" (Studio still can't say).
 *  Which conversation came back is never said here. @param {string} name @param {any} cur @param {any} before */
export function readBackSaid(name, cur, before) {
  const started = typeof cur?.about?.startedAt === "string" ? cur.about.startedAt : null;
  if (runsNow(cur) && (before?.wasOffline === true || (!!started && started !== (before?.startedAt ?? null)))) return RWORDS.restartedNow(name);
  // Anything else isn't an outcome yet. Running with the old start time may be a stop still under way; stopped may be a
  // launch Core is still running. The read-back holds on, and at its bound Studio says it can't tell.
  return "";
}
export const noAnswerTo = (r) => !r || r.unreached === true || r.status === 0 || r.status === 502 || r.status === 504;
export function restartSaid(name, r) {
  if (r?.ok === true) {
    const base = r.resumed === true ? RWORDS.sameConversation(name) : r.resumedOther === true ? RWORDS.otherConversation(name) : RWORDS.newSession(name);
    const w = Array.isArray(r.warnings) ? r.warnings.filter((/** @type {unknown} */ x) => typeof x === "string" && x) : [];
    return w.length ? `${base} ${RWORDS.unchecked(w)}` : base;
  }
  if (noAnswerTo(r)) return RWORDS.noAnswer(name);
  if (r.stopped) return /unresumable/i.test(String(r.why ?? "")) ? RWORDS.unresumable(name) : RWORDS.stoppedOnly(name);
  if (r.kind === "busy") return RWORDS.busyElsewhere(name);
  return RWORDS.failed(String(r.why ?? "it didn't answer."));
}
// On a hosted box a Restart takes seconds (Core stops the agent, then launches it again), and the confirm just sat there
// greyed meanwhile; and a result tied to one drawing of About is lost when the page is drawn again mid-restart (its signal is aborted).
// So a restart's progress and result live here, per agent, outside any one drawing: a redrawn or remounted About shows "Restarting…"
// while it runs and the result until the person leaves the page (any other address; a redraw keeps the address).
/** @typedef {{ running: boolean, said: string, page: string, draws: Set<(r: any) => void>, at?: number, settling?: AbortSignal, offerFresh?: boolean, before?: { wasOffline: boolean, startedAt: string | null } }} RestartEntry */
/** @type {Map<string, RestartEntry>} */
const restarts = new Map();
// The page a restart belongs to: its address without restart=1 (Needs you's "Restart <agent>" opens
// ?restart=1, the page goes back to its plain address when the agent runs again, and the result was forgotten as "another page").
const pageNow = () => {
  const q = new URLSearchParams(globalThis.location?.search ?? ""); q.delete("restart");
  const rest = q.toString();
  return `${globalThis.location?.pathname ?? ""}${rest ? `?${rest}` : ""}`;
};
/** Tests: forget every kept restart, as a reload does. */
export const _forgetRestarts = () => restarts.clear();
// A restart's result line survives a reload of the same page (this tab's sessionStorage, RESTART_KEEP_MS), so a
// person who reloads after Restart still reads what happened. After an answer that never came, the agent may still be starting: its Restart
// holds ("Restarting…") until Core says it runs or RESTART_SETTLE_MS passes, so a second click can't restart it twice.
export const RESTART_KEEP_MS = 10 * 60_000, RESTART_SETTLE_MS = 60_000, RESTART_POLL_MS = 5_000;
const keptKey = (/** @type {string} */ id) => `studio:restart:${id}`;
const storeSaid = (/** @type {string} */ id, /** @type {any} */ v) => { try { if (v) globalThis.sessionStorage?.setItem(keptKey(id), JSON.stringify(v)); else globalThis.sessionStorage?.removeItem(keptKey(id)); } catch { /* storage off: this drawing still says it */ } };
const storedSaid = (/** @type {string} */ id) => {
  try { const v = JSON.parse(globalThis.sessionStorage?.getItem(keptKey(id)) ?? "null"); return v && typeof v.said === "string" && v.page === pageNow() && Date.now() - Number(v.at) < RESTART_KEEP_MS ? v : null; } catch { return null; }
};
/** This agent's restart, kept beyond any one drawing (see `restarts`); one from a page the person has since left is forgotten; a reload of
 *  the same page brings back the last result, as it was said. @param {string} id @returns {RestartEntry | null} */
function keptRestart(id) {
  const k = restarts.get(id); if (k && !k.running && k.page !== pageNow()) { restarts.delete(id); return null; }
  if (k) return k;
  const v = storedSaid(id); if (!v) return null;
  /** @type {RestartEntry} */
  const back = { running: v.running === true, at: Number(v.at), said: v.said, page: v.page, draws: new Set(), ...(v.offerFresh ? { offerFresh: true } : {}), ...(v.before && typeof v.before === "object" ? { before: v.before } : {}) };
  restarts.set(id, back); return back;
}
/** A running agent's header: its kept restart in one status line ("Restarting…", then what happened), for a page drawn while the restart
 *  was under way or just after it (Needs you's restart=1 page went back to the plain conversation when the agent ran
 *  again, and the stopped note that held the line went with it, so the person never read the result). Nothing when there's none.
 *  @param {HTMLElement | null} el @param {any} a @param {AbortSignal} signal */
export function restartNote(el, a, signal) {
  if (!el || signal.aborted) return;
  const draw = () => { const k = keptRestart(a.id), text = k?.running ? RWORDS.restarting : k?.said || ""; el.textContent = text; el.hidden = !text; };
  const entry = keptRestart(a.id); if (!entry) { el.hidden = true; return; }
  draw();
  const onAnswer = () => { if (!signal.aborted) draw(); };
  entry.draws.add(onAnswer);
  signal.addEventListener("abort", () => entry.draws.delete(onAnswer), { once: true });
}
/** The actions' row into el: Restart, Open its folder in Files, then Remove (danger), as the board orders them; Restart and Remove only where
 *  this Studio makes changes. No Restart for a released seat: Core won't stop an adopted session, so it fails, or starts a new one beside it. Each confirms first. @param {HTMLElement | null} el */
export function aboutWrites(el, /** @type {any} */ a, /** @type {any} */ ctx, /** @type {AbortSignal} */ signal,
  /** @type {{ canSend: boolean, folder?: unknown, onAgent?: (() => void) | null, restartOnly?: boolean, saidEl?: HTMLElement | null, open?: boolean, settleMs?: number, pollMs?: number }} */
  { canSend, folder = nothing, onAgent = null, restartOnly = false, saidEl = null, open = false, settleMs = RESTART_SETTLE_MS, pollMs = RESTART_POLL_MS }) {
  // restartOnly: a stopped agent's header offers Restart where the person is, the same Restart as About's (one kept progress
  // and result per agent), with nothing else beside it; open starts its confirm at once (Needs you's "Restart <agent>").
  if (!el) return;
  // Everyone admitted restarts and removes this machine's agents.
  if (!canSend) { render(folder, el); return; }
  const rig = rigOf(a) || "its rig";
  // This Studio's own lead isn't removed from here (the host refuses it too); Restart stays.
  const isLead = !!ctx.lead && a?.id === ctx.lead, leadName = ctx.lead ? String(ctx.lead).split("@")[0] : "";
  signal.addEventListener("abort", installConfirm(el, "button:not([data-confirm-go])"), { once: true });   // the safe button: Cancel or Keep
  let ask = /** @type {null | "restart" | "fresh" | "remove" | "work"} */ (null), busy = false, said = "", lead = "";
  /** Core's forecast for a Restart, read before the confirm (its rig launch plan): only awaiting-decision or fresh-primed say it won't resume.
   *  The plan and Restart's own node launch read the same latest restore snapshot, so this forecasts what a plain Restart would do (a plain
   *  Restart wouldn't resume either); a snapshot taken between this read and the launch is covered by the after-stop offer below. */
  const forecast = async () => {
    const p = await ctx.api(`/api/studio/agents/${encodeURIComponent(a.id)}/restart-plan`, { signal }).catch(() => null);
    return p?.ok === true && (p.intended === "awaiting-decision" || p.intended === "fresh-primed");
  };
  const kept = () => keptRestart(a.id);
  const forget = () => { if (!kept()?.running) { restarts.delete(a.id); storeSaid(a.id, null); } };
  // A restart answered: this drawing re-reads the agent (the host has put Core's record of it on its served copy), so About's state, last
  // active and Started, and the header's chip, are what Core says now (onAgent redraws them); then the result line.
  const answered = async (/** @type {any} */ r) => {
    draw();
    const noAnswer = noAnswerTo(r);
    if (r?.ok !== true && !r?.stopped && !noAnswer) return;   // nothing changed: nothing new to read
    const d = await ctx.api("/api/studio/agents", { signal, fresh: true }).catch(() => null);
    const now = !signal.aborted && Array.isArray(d?.agents) ? d.agents.find((/** @type {any} */ x) => x.id === a.id) : null;
    if (!now) return;
    if (typeof now.state === "string") a.state = now.state;
    if (now.about && typeof now.about === "object") a.about = Object.assign(a.about ?? {}, now.about);
    onAgent?.(); draw();
  };
  kept()?.draws.add(answered);
  // Leaving the page forgets its line, the kept copy too: it survives a reload of the page, never a later visit.
  signal.addEventListener("abort", () => { const k = restarts.get(a.id); k?.draws.delete(answered); if (k && !k.running && k.page !== pageNow()) { restarts.delete(a.id); storeSaid(a.id, null); } }, { once: true });
  // What happened goes on its own line under the whole row of buttons ([data-write-said]), never between them.
  const draw = () => {
    if (signal.aborted) return;
    drawRow(); const p = /** @type {HTMLElement | null} */ (saidEl ?? el.closest(".v2a-about")?.querySelector("[data-write-said]") ?? null);
    const text = said || kept()?.said || "";
    if (p) { p.textContent = text; p.hidden = !text; }
  };
  const btn = (/** @type {string} */ cls, /** @type {unknown} */ words, /** @type {() => void} */ go, attr = "") => html`<button class=${`or-btn small${cls ? ` ${cls}` : ""}`} type="button" ?data-confirm-go=${attr === "go"} ?disabled=${busy} @click=${go}>${words}</button>`;
  // Restart's forecast can answer after the person has opened another confirm (Remove): that confirm stays, and the forecast is dropped.
  const drawRow = () => { const running = !!kept()?.running; render(ask === null
    ? html`${a?.state === "released" ? nothing : html`<button class="or-btn small" type="button" data-restart ?disabled=${running} aria-busy=${running ? "true" : "false"} @click=${async () => { said = ""; forget(); const f = await forecast(); if (ask !== null) return; ask = f ? "fresh" : "restart"; draw(); }}>${running ? RWORDS.restarting : RWORDS.restart}</button>${
      !running && kept()?.offerFresh ? html`<button class="or-btn small" type="button" data-start-new @click=${() => act("fresh")}>${RWORDS.startNew}</button>` : nothing}`}${restartOnly ? nothing : folder}${
      isLead || restartOnly ? nothing : html`<button class="or-btn small danger v2a-remove" type="button" data-remove ?disabled=${running} @click=${() => { ask = "remove"; said = ""; forget(); draw(); }}>${RWORDS.remove}</button>`}`
    : html`<div class="or-notice confirm v2a-confirm" role="alertdialog" aria-labelledby="awq" data-confirm=${ask}><b id="awq">${ask === "restart" || ask === "fresh" ? RWORDS.restartTitle(a.name) : ask === "remove" ? RWORDS.removeTitle(a.name, rig) : RWORDS.hasWork(a.name, lead)}</b>${
      ask === "work" ? nothing : html`<p>${ask === "restart" ? RWORDS.restartBody : ask === "fresh" ? RWORDS.cantResume(a.name) : RWORDS.removeBody}</p>`}<div class="or-actions">${
      ask === "restart" ? html`${btn("", RWORDS.restart, () => act("restart"), "go")}${btn("", RWORDS.cancel, () => { ask = null; draw(); })}`
      : ask === "fresh" ? html`${btn("", OFFLINE.has(a?.state) ? RWORDS.cancel : RWORDS.keepRunning, () => { ask = null; draw(); })}${btn("", RWORDS.startNew, () => act("fresh"), "go")}`
      : ask === "remove" ? html`${btn("danger", RWORDS.remove, () => act("remove"), "go")}${btn("", RWORDS.keep, () => { ask = null; draw(); })}`
      : html`${btn("danger", RWORDS.giveWork(lead), () => act("remove", true), "go")}${btn("", RWORDS.keep, () => { ask = null; draw(); })}`}</div></div>`, el); };
  async function act(/** @type {"restart" | "fresh" | "remove"} */ what, fallback = false) {
    if (what === "restart" || what === "fresh") {
      // A stopped agent's Restart: its confirm can stay open while the agent comes back on its own (another tab's or
      // person's Restart, Needs you's restart=1 left open), so it looks first; one that runs again isn't stopped and started over.
      if (restartOnly) {
        busy = true; draw();
        const d = await ctx.api("/api/studio/agents", { signal, fresh: true }).catch(() => null);
        busy = false; if (signal.aborted) return;
        const cur = Array.isArray(d?.agents) ? d.agents.find((/** @type {any} */ x) => x.id === a.id) : null;
        // Core reports a shell in front some seconds after the fact, so the pane itself is read now too: an agent back in front (front
        // "agent", on any machine) isn't stopped and started over. Unread, the Restart the person confirmed goes ahead.
        // A page opened stopped: a running row is back (base's rule; real evidence, such as another tab's Restart). A page opened
        // shell-blocked: back only from a confirmed reading, running and Core's enrichment read it (agentGone false, never merely absent); a
        // roster read that couldn't enrich the seat is unknown, and the Restart the person confirmed goes ahead (CodeRabbit 5031334649).
        // The socket saw it quit (quitAgents): the roster may be from before that, so only the pane read now counts (CodeRabbit on #5770).
        const sawQuit = quitAgents.has(a.id);
        const confirmed = !sawQuit && (OFFLINE.has(a?.state) ? runsNow(cur) : runsNow(cur) && cur?.about?.agentGone === false);
        // A row that runs but says the agent is gone (agentGone, no shell mark) is read too (CodeRabbit on #5770): without the pane's word it
        // would restart an agent that's back.
        const goneButRuns = cur?.about?.agentGone === true && ["running", "working", "waiting", "idle"].includes(cur?.state);
        const back = confirmed || ((cur?.about?.shellBlocked === true || (sawQuit && runsNow(cur)) || goneButRuns)
          && (await ctx.api(`/api/studio/agents/${encodeURIComponent(a.id)}/typing?fresh=1`, { signal, fresh: true }).catch(() => null))?.front === "agent");
        if (signal.aborted) return;
        if (back) { a.state = cur.state; if (a.about) { delete a.about.agentGone; delete a.about.shellBlocked; } ask = null; said = RWORDS.backAlready(a.name); onAgent?.(); draw(); return; }
      }
      // The confirm closes at once and the button says it's working; the answer is kept for whichever drawing of About is there then.
      // What the agent was when pressed, so a read-back can say it restarted only with evidence: it was stopped then, or Core's start time
      // has changed since (a gateway answer can mean the request never reached the host, and a running agent may never have stopped).
      const before = { wasOffline: OFFLINE.has(a?.state), startedAt: typeof a?.about?.startedAt === "string" ? a.about.startedAt : null };
      const entry = { running: true, at: Date.now(), said: "", page: pageNow(), draws: new Set([answered]), before };
      storeSaid(a.id, { running: true, said: "", page: entry.page, at: entry.at, before });
      restarts.set(a.id, entry); ask = null; said = ""; draw();
      const r = await ctx.api(`/api/studio/agents/${encodeURIComponent(a.id)}/restart`, { method: "POST", body: what === "fresh" ? { fresh: true } : {} }).catch(() => null);
      let readBack = /** @type {string} */ ("");
      if (noAnswerTo(r)) {
        // No answer: it may still be starting. Hold the button until Core says it runs, or settleMs passes.
        // It looks first, so an agent that's already running again lets go at once.
        // Held until there's evidence it restarted, or settleMs passes (it must not let go at the first "running", which may be a
        // stop still under way): then the outcome plainly; with no evidence by the bound, Studio says it can't tell.
        for (const until = Date.now() + settleMs; ;) {
          const d = await ctx.api("/api/studio/agents", { fresh: true }).catch(() => null);
          const cur = Array.isArray(d?.agents) ? d.agents.find((/** @type {any} */ x) => x.id === a.id) ?? null : null;
          readBack = readBackSaid(a.name, cur, before);
          if (readBack || Date.now() >= until) break;
          await new Promise((res) => setTimeout(res, pollMs));
        }
      }
      entry.running = false; entry.said = readBack || restartSaid(a.name, r);
      // A stop that couldn't pick the conversation up leaves the agent stopped: the next step is the person's, one click away.
      entry.offerFresh = r?.ok !== true && r?.stopped === true && /unresumable/i.test(String(r?.why ?? ""));
      if (restarts.get(a.id) === entry && entry.page !== pageNow()) { restarts.delete(a.id); storeSaid(a.id, null); }   // the person left meanwhile
      else storeSaid(a.id, { said: entry.said, page: entry.page, at: Date.now(), ...(entry.offerFresh ? { offerFresh: true } : {}) });
      for (const f of [...entry.draws]) f(r);
      return;
    }
    busy = true; draw();
    const r = await ctx.api(`/api/studio/agents/${encodeURIComponent(a.id)}/remove`, { method: "POST", body: { fallback } }).catch(() => null);
    busy = false; if (signal.aborted) return;
    // The lead's name from the answer, else this Studio's own lead (a real ctx.api dropped it from the old 409).
    if (r?.kind === "has_work" && (r.lead || leadName) && !fallback) { lead = r.lead || leadName; ask = "work"; draw(); return; }
    if (r?.ok) { await ctx.refreshSidebar?.(); ctx.go("/agents"); return; }   // All agents (v2)
    ask = null; said = RWORDS.failed(String(r?.why ?? (r?.kind === "has_work" ? RWORDS.hasWork(a.name, r.lead ?? "your lead") : "it didn't answer."))); draw();
  }
  draw();
  // A reload lost the request, not its effects. Read immediately, then hold only to the original bound. An unknown read cannot prove
  // it runs, and even a running agent cannot tell us which conversation came back: never invent a successful Restart result.
  const restored = kept();
  if (restored?.running && (!restored.settling || restored.settling.aborted)) {
    restored.settling = signal;
    (async () => {
      for (const until = Number(restored.at) + settleMs; ;) {
        if (signal.aborted || restarts.get(a.id) !== restored || !restored.running) return;
        const d = await ctx.api("/api/studio/agents", { signal, fresh: true }).catch(() => null);
        if (signal.aborted || restarts.get(a.id) !== restored || !restored.running) return;
        const cur = Array.isArray(d?.agents) ? d.agents.find((/** @type {any} */ x) => x.id === a.id) : null;
        const evidence = readBackSaid(a.name, cur, restored.before);
        if (evidence || Date.now() >= until) {
          // The read-back's outcome plainly, only with evidence; which conversation came back is never said.
          restored.running = false; restored.said = evidence || RWORDS.noAnswer(a.name);
          storeSaid(a.id, { said: restored.said, page: restored.page, at: Date.now() });
          for (const f of [...restored.draws]) f({ status: 0 });
          return;
        }
        await new Promise((r) => setTimeout(r, Math.min(pollMs, Math.max(0, until - Date.now()))));
      }
    })();
  }
  if (open && !kept()?.running) (async () => { const f = await forecast(); if (signal.aborted || kept()?.running) return; ask = f ? "fresh" : "restart"; draw(); })();
}

// The Conversation's asks: this agent's open questions to the person, from Needs you's own served
// read (the page's one read; no new Core read), drawn IN the conversation at the time they came up: the kicker, the question, its first
// line, the ref chip with copy, then what the person can do here: the question's own options (answered through Needs you's answer route
// with its revision, so a changed question is refused, never answered blind), "Answer in its terminal" while it waits at a prompt there,
// and "Later" (Needs you's own Later). "came up through …" only when Needs you knows the path. At most ASKS_MAX here; the rest are a link.
export const IWORDS = { kicker: "ASKING YOU · ALSO IN NEEDS YOU", phoneKicker: "ASKING YOU", doneKicker: "ANSWERED", more: (/** @type {number} */ n) => `and ${n} more in Needs you →`, open: "Open in Needs you →",
  answered: (/** @type {string} */ l) => `Answered: ${l}.`, changed: "This changed since it was drawn, so it wasn't answered. Open it in Needs you.",
  inTerminal: "Answer in its terminal", later: "Later", showAll: "Show all", laterSaid: "Set aside. It's in Needs you, under Saved for later.",
  through: (/** @type {string[]} */ names) => `came up through ${names.join(" → ")}`, copy: (/** @type {string} */ r) => `Copy ref ${r}`,
  // Pressed, and a send that didn't go: said at once on the card, and the choices stay to try again.
  sending: "Sending…", notSent: "Not sent. Try again." };
export const ASKS_MAX = 3;
const newOp = () => { const b = new Uint8Array(12); crypto.getRandomValues(b); return "op-" + [...b].map((x) => x.toString(16).padStart(2, "0")).join(""); };
/** This agent's open asks to the person, from a Needs you read: its own, open, current, not parked, with a question. @param {any} d @param {any} a */
export const asksFor = (d, a) => (Array.isArray(d?.items) ? d.items : []).filter((/** @type {any} */ i) => !i.machine && !i.parked && i.from?.address === a.id && i.open !== false
  && i.layer !== "later" && i.layer !== "withdrawn" && ((Array.isArray(i.ask?.questions) && i.ask.questions.length) || i.heldWait === true));   // heldWait: a held reply its asker sees as the wait
const firstLine = (/** @type {unknown} */ t) => { const l = String(t ?? "").split("\n").map((x) => x.trim()).find(Boolean) ?? ""; return l.length > 240 ? `${l.slice(0, 239)}…` : l; };
/** "came up through a → b": the names Needs you's path walk recorded, or "" when it isn't known (never made up). @param {any} i */
export const throughOf = (i) => { const t = Array.isArray(i?.path?.through) ? i.path.through : [];
  const nm = namesOf(t.map((/** @type {any} */ w) => (typeof w?.address === "string" ? w.address : "")).filter(Boolean));   // the path's names, read apart
  const names = t.map((/** @type {any} */ w) => { const a = typeof w?.address === "string" ? w.address : "", n = a ? nm(a) : "";
    return n.includes(" · ") ? n : String(w?.name || a.split("@")[0] || ""); }).filter(Boolean);
  return names.length ? IWORDS.through(i.path.bounded ? ["…", ...names] : names) : ""; };

/** One ask card. @param {any} i @param {any} a @param {any} ctx
 *  @param {{ said?: string, busy?: boolean, error?: string, canLater?: boolean, onChoice?: (i: any, q: any, o: any) => void, onLater?: (i: any) => void, more?: number, ago?: string }} [st] */
/** A command longer than this many characters is clamped to three lines, with Show all. */
const ASK_CMD_CLAMP = 160;
/** The asking card's title. A permission ask reads "<agent> asks to run:" with its command in mono at the meta size, clamped to three lines
 *  with Show all (on a phone a long command was seven lines of bold); any other ask, its question. @param {any} i @param {any} q */
function askTitle(i, q) {
  const p = i.permission && typeof i.permission.command === "string" && i.permission.command ? i.permission : null;
  // A held reply's title is the approval itself ("Approve Ada's answer to Ana?"), its question only "send".
  if (!p) return html`<b class="v2a-asktitle">${i.heldReply ? i.title ?? q?.question ?? "" : q?.question ?? i.title ?? ""}</b>`;
  const long = p.command.length > ASK_CMD_CLAMP;
  return html`<b class="v2a-asktitle">${p.lead}</b><code class=${`v2a-askcmd${long ? " v2a-clamp" : ""}`} data-ask-cmd>${p.command}</code>${long ? html`<button class="or-link v2a-askall" type="button" data-ask-all
    @click=${(/** @type {any} */ e) => { e.currentTarget.previousElementSibling?.classList.remove("v2a-clamp"); e.currentTarget.remove(); }}>${IWORDS.showAll}</button>` : nothing}`;
}
export function askCardTpl(i, a, ctx, st = {}) {
  // A held reply its asker reads (the server's heldWait: its words aren't delivered yet): the conversation says it waits, quietly, with no
  // buttons. Anyone else gets the card itself, words and buttons.
  if (i.heldReply && i.heldWait === true)
    return html`<p class="v2a-asksaid" role="status" data-inline-ask=${i.id} data-held-wait>${heldWords.wait(i.assignee?.name || HELD_OWNER, a?.name ?? i.heldReply.agent ?? "")}</p>`;
  const q = i.ask.questions.find((/** @type {any} */ x) => (i.ask.answers ?? {})[x.id] === undefined) ?? null, ref = String(i.reference?.ref ?? "");
  const body = firstLine(i.ask?.detail || i.body), through = throughOf(i), toTerm = atPermission(a) && !!a?.capabilities?.terminal;
  const opts = q && Array.isArray(q.options) ? q.options : [];
  const acts = st.said ? html`<p class="v2a-asksaid" role="status" data-inline-said>${st.said}</p>`
    : st.busy ? html`<p class="v2a-asksaid" role="status" aria-busy="true" data-inline-sending>${IWORDS.sending}</p>`
    : html`${st.error ? html`<p class="v2a-asksaid" role="alert" data-inline-error>${st.error}</p>` : nothing}<div class="v2a-askacts">${toTerm ? html`<a class="or-btn small primary" data-ask-terminal href=${ctx.href({ agent: a.id, tab: "term" })}>${IWORDS.inTerminal}</a>` : nothing}${
      q ? opts.map((/** @type {any} */ o) => html`<button class=${`or-btn small${o.recommended && !toTerm ? " primary" : ""}`} type="button" ?disabled=${!!st.busy} data-inline-choice=${o.id} @click=${() => st.onChoice?.(i, q, o)}>${o.label}</button>`) : nothing}${
      st.canLater ? html`<button class="or-btn small" type="button" ?disabled=${!!st.busy} data-inline-later @click=${() => st.onLater?.(i)}>${IWORDS.later}</button>` : nothing}${
      through ? html`<span class="v2a-through" data-through>${through}${st.ago ? ` · ${st.ago}` : ""}</span>` : nothing}</div>`;
  // Answered here and gone from Needs you: it stays where it came up, saying what was chosen, and asks nothing (no Open, no more).
  if (st.done) return html`<article class="v2a-ask done" data-inline-ask=${i.id} data-ask-done><div class="v2a-askhead"><span class="v2a-kicker">${IWORDS.doneKicker}</span></div>${askTitle(i, q)}${acts}</article>`;
  return html`<article class="v2a-ask" data-inline-ask=${i.id}><div class="v2a-askhead"><span class="v2a-kicker"><span class="v2a-desk-only">${IWORDS.kicker}</span><span class="v2-phone-only">${IWORDS.phoneKicker}${ref ? ` · ${ref}` : ""}</span></span>${
    ref ? html`<button class="or-ref v2a-desk-only" type="button" data-copy=${ref} aria-label=${IWORDS.copy(ref)}>${ref} ${trusted(icon("copy", { size: 11 }))}</button>` : nothing}</div>${askTitle(i, q)}${
    body && body !== (q?.question ?? i.title) ? html`<p class="v2a-askbody">${body}</p>` : nothing}${acts}<a class="v2a-asklink" href=${ctx.href({ needs: { open: i.id } })}>${IWORDS.open}</a>${
    st.more ? html` <a class="v2a-asklink" href=${ctx.href({ needs: {} })}>${IWORDS.more(st.more)}</a>` : nothing}</article>`;
}

/** The Conversation's asks, from the page's Needs you read (needs: its promise). Returns what the Conversation draws in its flow: the cards
 *  (at most ASKS_MAX, each with its time), a version that moves when one is answered or set aside, and onChange for the redraw.
 *  update(d) takes a newer Needs you read (the page re-reads on Core's state moving and on Needs you's own clock): a new ask appears
 *  without a reload, one settled elsewhere goes, and one answered here stays where it was, marked answered (done), so it no longer asks.
 *  @param {any} a @param {any} ctx @param {AbortSignal} signal @param {Promise<any>} needs @param {() => unknown} [onSettled] */
export function inlineAsks(a, ctx, signal, needs, onSettled = () => {}) {
  const said = new Map(), busy = new Set(), errors = new Map(), answeredHere = new Set();
  const out = { items: /** @type {any[]} */ ([]), version: 0, ready: Promise.resolve(), onChange: /** @type {() => void} */ (() => {}), card: /** @type {(i: any) => unknown} */ (() => nothing),
    update: /** @type {(x: any) => void} */ (() => {}) };
  let d = /** @type {any} */ (null), newer = false;
  const bump = () => { out.version++; out.onChange(); };
  const take = (/** @type {any} */ x) => {
    d = x; const mine = asksFor(d, a), open = new Set(mine.map((/** @type {any} */ i) => i.id));
    const shown = mine.slice(0, ASKS_MAX).map((/** @type {any} */ i, /** @type {number} */ n, /** @type {any[]} */ all) => ({ i, at: i.createdAt ?? i.updatedAt ?? null, more: n === all.length - 1 ? mine.length - all.length : 0 }));
    const done = out.items.filter((/** @type {any} */ y) => !open.has(y.i.id) && answeredHere.has(y.i.id)).map((/** @type {any} */ y) => ({ ...y, more: 0, done: true }));
    out.items = [...shown, ...done]; bump();
  };
  out.ready = Promise.resolve(needs).catch(() => null).then((x) => { if (!signal.aborted && !newer) take(x); });
  out.update = (x) => { if (signal.aborted || x?.ok === false || !Array.isArray(x?.items)) return; newer = true; take(x); };
  const canLater = () => d?.canWrite !== false && d?.layersKnown !== false && typeof d?.viewKey === "string";
  out.card = (/** @type {any} */ x) => askCardTpl(x.i, a, ctx, { said: said.get(x.i.id), busy: busy.has(x.i.id), error: errors.get(x.i.id), canLater: canLater(), onChoice: answer, onLater: later, more: x.more, ago: agoShort(x.at), done: x.done === true });
  async function answer(/** @type {any} */ i, /** @type {any} */ q, /** @type {any} */ o) {
    const key = `iop:${i.id}:${i.revision}:${q.id}:${o.id}`, op = ctx.store?.get?.(key) ?? newOp(); ctx.store?.set?.(key, op);
    busy.add(i.id); errors.delete(i.id); bump();
    const r = await ctx.api("/api/places/needs/answer", { method: "POST", body: { id: i.id, revision: i.revision, operationId: op, viewKey: d?.viewKey, choices: { [q.id]: o.id } } }).catch(() => null);
    busy.delete(i.id); if (signal.aborted) return;
    // Answered, or changed under it (final: it can't be answered here), said in place; anything else puts the choices back to try again.
    if (r?.ok || r?.outcome === "changed") said.set(i.id, r?.ok ? IWORDS.answered(o.label) : IWORDS.changed);
    // "unread": the item couldn't be read, so nothing was sent; the card says only that, as other refusals keep their own.
    else errors.set(i.id, r?.outcome !== "unread" && typeof r?.why === "string" && r.why ? r.why : IWORDS.notSent);
    if (r?.ok) { answeredHere.add(i.id); onSettled(); }
    bump(); ctx.refreshSidebar?.();
  }
  async function later(/** @type {any} */ i) {
    busy.add(i.id); errors.delete(i.id); bump();
    const r = await ctx.api("/api/places/needs/layer", { method: "POST", body: { id: i.id, layer: "later", viewKey: d?.viewKey } }).catch(() => null);
    busy.delete(i.id); if (signal.aborted) return;
    if (r?.ok) said.set(i.id, IWORDS.laterSaid);
    else errors.set(i.id, typeof r?.why === "string" && r.why ? r.why : IWORDS.notSent);
    if (r?.ok) onSettled();
    bump(); ctx.refreshSidebar?.();
  }
  return out;
}

