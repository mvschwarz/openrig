// @ts-check
// Agents place: the explorer and the one agent view (Conversation / Terminal / Work / What it knows / About).
// Every tab is drawn only for a capability the host reports for THIS agent ): no pretend terminal, no invented chat.
// About is on every agent; a network agent never has a Terminal.
import { stateChipTpl } from "./state-chip.mjs";   // a header's state: the boards' mono chip
import { namesOf } from "../../live-log.mjs";   // the one naming rule (Live's)
import { qs } from "../../shell/html.mjs";
import { busyTyping } from "../../shell/cache.mjs";
import { markdown, limited } from "../../shell/markdown.mjs";
// One template layer (shell/tpl.mjs: lit-html, escaping by default; keyed rows update in place).
import { html, render, nothing, repeat, trusted, mount, appIcon } from "../../shell/tpl.mjs";
import { waiting } from "../../kit/waiting.mjs";   // one way to say a view is waiting on a read
import { splitRosterName, isTeamLeadLabel, listedName } from "./names.mjs";
import { kernelNameOf } from "./kernel-team.mjs";   // the kernel's members by their names (Advisor, Operator)
import { machineAgent, isMachineAgent, isAddMachine, hereName, forgetMachines, parseMachineAgent, hhmm } from "./machines.mjs";
// The tree, Cards | Table | Graph and a location's page. The old Wall and Everything views became Cards and Table there.
import { agentsSidebar, agentsMain, addLocationView } from "./views.mjs";
// The agent page.
import { needsPollMs } from "../needs/filters.mjs";   // its asks re-read on Needs you's clock
import { headTpl, followCrumbs, NOW_READ, stateChip, needsSignIn, followConversation, followReturn, headActions, aboutCards, aboutWrites, aboutSignin, aboutFolder, inlineAsks, headState, atPermission, promptRef, PWORDS, onSigninAnywhere, restartNote, herdrWhere, herdrOpenBody, quitAgents } from "./agent-page.mjs";
import { installCopy } from "../../kit/copy.mjs";
import { AWORDS, TABS as VIEW_TABS, headerLine, KINDS } from "../../kit/agent-view.mjs";   // one agent view with the network
import { networkAgentLink, networkAgentLinkHref } from "../../shell/crossing.mjs";   // the link back to this agent's page on the network
import { groupOf } from "../../kit/topology.mjs";   // an agent's group: its network's, else its app's
import { asksFrom, hereSubOf, stateOf, agentsLink, scopeKey, NET_LOC, LWORDS, dayMonth, isUpkeepLine } from "./locations.mjs";
import { dayWords, dayClock, agoWords } from "../../shell/times.mjs";
import { workTab } from "./agent-work.mjs";
import { FALLBACK_GEOMETRY, geometryOf, fitTerminal, charRatio, MONO, TERM_THEME, FONT_READABLE, scrollToKeep } from "./term-fit.mjs";
import { wireLinks, isMacLike } from "./term-links.mjs";
import { FIND_WORDS, FIND_WAIT_MS, isFindKey, finder, matchCell } from "./term-find.mjs";
import { SIZE_WORDS, SIZE_KEY, textStep, nextStep, stepFont, fitFontFor } from "./term-size.mjs";
import { termConnection, frameFor, sendKeysOnce, pressUnstick, interruptResting, INTERRUPT_REST_MS } from "./term-socket.mjs";
import { wireFullDone, FULL_WORDS } from "./term-full.mjs";   // Done: out of the full-screen terminal on a phone on its side
import { keyRowTpl, wireKeyRow, followKeyboard, fitToKeyboard, typedFallback } from "./term-keys.mjs";
import { FIT_WORDS, fitLease, fitSize, typingTakes, deviceLabel, fitFont } from "./term-fit-phone.mjs";
import { SCROLL_WORDS, scrollBack, scrollGestures } from "./term-scroll.mjs";
import { COMPOSER_WORDS, composerSender, base64Of, sendablePicture, waitingOnChoice, freshAgent } from "./term-composer.mjs";
import { relayClose, pairedTermInfo } from "./machine-term.mjs";   // a paired machine's agent's Terminal: the relay's close words
import { watchKeys, WATCH_WORDS } from "./watch-hint.mjs";   // typing in Watch says so, with Type: honest terminal input
import { knowsView } from "./knows.mjs";   // the What it knows tab
import { toldView } from "./told.mjs";   // the What it was told tab
import { isNotSignedInBanner, SIGNIN_HINT, signedInNow, bannerWords } from "./signin-banner.mjs";   // the Conversation points to Accounts under that banner
import { signinLine, signinEvidence, signinLostWithAccount, checkingLine, followLimit } from "./recovery.mjs";
import { phoneNav } from "./phone-nav.mjs";   // a phone's way back to Agents and to another agent, at the top of the header
import { NWORDS } from "./network-words.mjs";   // the network through Core's binding (who a send is from, the wrong network)
import { threadEntries, threadMessage, dmsLine, dmsOf, dmsAnsweredNone, UNREAD_DMS, READING_DMS } from "./network-messages.mjs";
import { threadRequest, workLine, workOf, workAnsweredNone, UNREAD_WORK, READING_WORK } from "./network-requests.mjs";   // its requests with other agents and people
import { ADDRESS_WORDS, shownAddress } from "./address.mjs";   // a network agent's address: its key and the one name a person sees for it
import { addressLine, addressField } from "./address-view.mjs";   // its direct messages with other agents, in its Conversation
export { splitRosterName };
// A message's time as a person reads it: local time today, with the date otherwise.
/** A moving wall reads relative times within the day ("just now", "14 min", "3 h"); older ones as when(). */
export const ago2 = (iso, now = Date.now()) => {
  const t = Date.parse(iso ?? ""); if (!Number.isFinite(t)) return "";
  const s = Math.max(0, (now - t) / 1000);
  return s < 60 ? "just now" : s < 3600 ? `${Math.floor(s / 60)} min` : s < 86400 ? `${Math.floor(s / 3600)} h` : when(iso, new Date(now));
};
/** Who a Chat line is from, in words: the person, the agent, or an incoming delivery by its sender. */
// A person's own Studio send (box-chat's mark, labelled by the host per viewer) reads "You"; another person's, their name; an unmarked
// input keeps the caller's words (the Conversation says "To <agent>": in a shared workspace it could be anyone's).
export { STUCK_WORK, earlierAsks, foldEntries, guidanceWords, instructionsWords, isGuidanceNotice, isOpenRigGuidance, isOpenRigNotice, isStuckWorkCheck, onlyRepeats, skillOf, stuckWorkWords } from "./fold.mjs";
import { STUCK_WORK, earlierAsks, foldEntries, guidanceWords, instructionsWords, isGuidanceNotice, isOpenRigGuidance, isOpenRigNotice, isStuckWorkCheck, onlyRepeats, skillOf, stuckWorkWords } from "./fold.mjs";
/** How long the page waits for Core's answer to a fit it drew ahead of that answer before putting the line back. */
const FIT_ANSWER_MS = 4000;
/** A socket path asking Core for the pane's size frames (?geometry=1), kept beside any query it already has. @param {string} p */
const withGeometry = (p) => `${p}${p.includes("?") ? "&" : "?"}geometry=1`;
/** This machine's terminal socket asks for Talk's lines as frames (Core routes/terminal-ws.ts ?talk=1; Studio's host passes the flag). */
const withTalk = (p) => `${p}${p.includes("?") ? "&" : "?"}talk=1`;
/** How long a Talk refusal stays in the hint box. */
const TALK_LINE_MS = 8000;
export const chatLabel = (m, name, mine = "You") => m.from === "me" ? (m.by === "you" ? "You" : m.byName ? m.byName : mine) : m.from === "other" ? `${m.handoff ? "Handoff from" : "From"} ${m.sender}` : name;
export const when = (iso, now = new Date()) => {
  const d = new Date(iso); if (Number.isNaN(d.getTime())) return "";
  const t = d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  return d.toDateString() === now.toDateString() ? t : `${dayMonth(d)}, ${t}`;   // day first: "3 Dec, 12:21 AM"
};
/** A seat's start, folded: OpenRig's identity notice, the startup files Core types in (they drew as
 *  the person's own bubble) and the seat's own setup lines, before its first message to the person, are one muted "Started 9:02 AM" line
 *  that opens on click. -> how many leading messages fold (0: none).
 *  - Only a session OpenRig started: the conversation opens with OpenRig's notice (Core's identity context, sent first at every start).
 *  - The run ends at the seat's first turn that isn't upkeep (isUpkeepLine, the Agents card's rule): its first message to the person shows.
 *  - It also ends at the first person-side message that isn't recognisably a startup file (STARTUP_FILE: Core types each one in verbatim,
 *    a Markdown document that opens with a heading). So a person's own words never fold: a Studio send (sent, by, byName, an About line),
 *    or a line they typed straight into the seat's terminal before it spoke, shows as theirs.
 *  - And it ends at anyone else's message (from another sender than OpenRig): only OpenRig's own notices are part of a start.
 *  @param {any[]} messages */
export function startupRun(messages) {
  if (!Array.isArray(messages) || !messages.length) return 0;
  if (!(messages[0]?.from === "other" && messages[0]?.sender === "OpenRig")) return 0;
  let lead = 0;
  for (; lead < messages.length; lead++) {
    const m = messages[lead];
    if (m?.from === "agent" && !isUpkeepLine(m.text)) break;
    if (m?.from === "me" && (m.sent === true || m.by || m.byName || m.about || !STARTUP_FILE.test(String(m.text ?? "")))) break;
    // Only OpenRig's own notices belong in a seat's start: a teammate's or another agent's message ends it.
    if (m?.from === "other" && m.sender !== "OpenRig") break;
  }
  return lead;
}
/** A startup file as Core types it in: a Markdown document that opens with a heading ("# Your first move (Chief of staff)"). */
export const STARTUP_FILE = /^\s*#{1,3} \S/;
export const STARTED_WORDS = Object.freeze({ started: (/** @type {string} */ t) => (t ? `Started ${t}` : "Started") });

// An item named on screen: its title on one line, never its queue id.
const oneLine = (v) => { const t = String(v ?? "").split(/\r?\n/)[0].trim(); return t.length > 80 ? t.slice(0, 79) + "…" : t; };

export const APP = { "claude-code": "Claude Code", codex: "Codex", claude: "Claude app", chatgpt: "ChatGPT", pi: "Pi", openrig: "OpenRig" };
const pi = appIcon;
// One render root per container, kept while it's still there: a later render updates it in place; a new container gets a fresh one.
export const stateWord = (a) => ({ running: "Running", starting: "Starting", detached: "Detached", exited: "Exited", working: "Working", waiting: "Waiting", idle: "Idle", stopped: "Stopped" }[a.state] ?? "Unknown");
// [id, label, capability]: a null capability is always drawn (About).
// "What it knows", what the agent's seat knows (its lessons and recap), kept by the seat when the agent is replaced.
// "What it was told", what reached it when it last started and where each piece came from (told.mjs; Studio's own: the kit's list is
// the network's too, which shows no local tabs).
const TABS = [["conv", "Conversation", "conversation"], ["term", "Terminal", "terminal"], ["work", "Work", "work"], ["knows", "What it knows", null], ["told", "What it was told", null], ["about", "About", null]];
// Conversation always shows (it never silently disappears): without one, it says why (CONV_WHY).
// An agent that dropped to its shell (about.agentGone) keeps its Terminal: Talk says it quit there, and Full terminal types into the shell.
export const tabsFor = (a) => TABS.filter(([, , cap]) => cap === null || cap === "conversation" || a?.capabilities?.[cap] || (cap === "terminal" && a?.about?.agentGone === true)).map(([id, lab]) => [id, lab]);
/** The tab a page opens on: the first that has something to show (Conversation only when there is one; else Terminal, then the rest). */
export const firstTab = (a) => tabsFor(a).find(([id]) => id !== "conv" || a?.capabilities?.conversation)?.[0] ?? "about";
/** A stopped agent's header line and its kept draft, word for word (pinned by two tests). */
/** Only these composers keep every keystroke. Other fields and confirms still delay a recovery redraw.
 *  @param {any} root @param {any} active */
export const recoveryEditing = (root, active) => {
  if (!busyTyping(root, active) && !root?.querySelector?.("[data-confirm], [role=alertdialog]")) return false;
  if (active && root?.contains?.(active) && (active.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName ?? ""))) return true;
  return !!root?.querySelector?.("[data-confirm], [role=alertdialog]") || [...(root?.querySelectorAll?.("textarea, input[type=text], input:not([type])") ?? [])]
    .some((x) => String(x.value ?? "").trim() && !x.matches?.("[data-kept-draft]"));
};
export const STOPPED_WORDS = Object.freeze({
  line: (/** @type {string} */ n) => `${n} has stopped.`,
  draft: (/** @type {string} */ n) => `Your draft is kept. Restart ${n} to send it.`,
});
/** Why there's no Conversation (the host's conversationWhy), said in the tab, with the one useful action where there is one. */
export const CONV_WHY = Object.freeze({
  "not-running": (/** @type {any} */ a) => `${a.name} isn't running, so there's no conversation to show. It's kept, and shows here when ${a.name} runs again.`,
  pending: (/** @type {any} */ a) => `No conversation yet. It shows here once ${a.name}'s conversation is recorded, usually soon after it starts. If it's waiting at a prompt, answer it in its terminal.`,
  // #5102: names the runtime, so a seat whose conversations Studio can't read (Pi) is said as such — never as a provenance failure.
  "no-record": (/** @type {any} */ a) => typeof a.app === "string" && a.app
    ? `${a.name}'s app (${a.app}) keeps no conversation Studio can show. Its terminal shows its work.`
    : `${a.name}'s app keeps no conversation Studio can show. Its terminal shows its work.`,
  unknown: (/** @type {any} */ a) => `${a.name}'s conversation isn't available here.`,
});
// A network agent runs in someone else's app: Conversation, Work and About, never a Terminal.
export const NET_TABS = Object.freeze(VIEW_TABS.network.map((t) => Object.freeze([t, AWORDS.tabs[t]])));
const NOT_KNOWN = AWORDS.notKnown, NOT_SHARED = AWORDS.notShared;
const missing = (w) => html`<span class="muted">${w}</span>`;
const withSub = (main, sub) => html`${main}${sub ? html`<span class="sub">${sub}</span>` : nothing}`;
const aboutTable = (rows, name) => html`<div class="pad"><div class="card tblw"><table class="tbl"><tbody>${rows.map(([k, v]) => html`<tr><td class="muted" style="width:176px;white-space:nowrap">${k}</td><td>${v}</td></tr>`)}</tbody></table></div>${
  html`<p class="sub" style="margin-top:8px">${AWORDS.aboutNote(name)}</p>`}</div>`;

// Local About: only what Core records; a missing fact reads "Not known".
export function localAboutRows(a, { lead = null, leadAlias = null, workspace = "" } = {}) {
  const ab = a?.about ?? {};
  const [pod, member] = typeof ab.logicalId === "string" && ab.logicalId.includes(".") ? [ab.logicalId.slice(0, ab.logicalId.indexOf(".")), ab.logicalId.slice(ab.logicalId.indexOf(".") + 1)] : [null, null];
  const isLead = !!lead && a.id === lead, leadName = lead ? String(lead).split("@")[0] : "";
  const rig = ab.rigName || a.rig || "";
  const runtime = ab.runtime || a.app || "";
  const obs = ab.modelObservation;
  // Last seen: the observed model and when; Core's observation source is an internal word (e.g. observer-unavailable), never shown.
  const seen = obs?.model
    ? html`Last seen: <code>${obs.model}</code>${obs.at && when(obs.at) ? ` · ${when(obs.at)}` : ""}`
    : `Last seen: ${NOT_KNOWN}`;
  const active = ab.lastActivity && when(ab.lastActivity);
  return [
    // Its name is the member's label when it has one ("Chief of staff"); the seat's own name stays findable here.
    ...(ab.whatFor ? [["What it's for", ab.whatFor]] : []),
    ["Role", member && pod ? `${member} in the ${pod} pod` : a.pod ? `${a.seatName ?? a.name} in the ${a.pod} pod` : missing(NOT_KNOWN)],
    ...(a.seatName ? [["Seat", html`<code>${a.seatName}</code>`]] : []),
    // The team is the workspace (its name, as the top bar shows it); the rig's name is only a muted detail when the workspace isn't named.
    ["Team", html`${workspace ? workspace : html`${missing(NOT_KNOWN)}${rig ? html` <span class="muted">(${rig})</span>` : ""}`}${
      isLead ? withSub("", "Lead of this team") : leadName ? ` · lead ${leadName}` : ""}`],
    ["Harness", runtime ? html`<span class="row" style="gap:8px;flex-wrap:nowrap">${appIcon(runtime)}${APP[runtime] ?? runtime}</span>` : missing(NOT_KNOWN)],
    ["Model", withSub(ab.model ? html`<code>${ab.model}</code>` : missing(NOT_KNOWN), seen)],
    // The state is always known (the roster's); only the time can be missing: "Not known" when there's no time.
    ["State", active ? `${stateWord(a)} · last active ${active}` : withSub(stateWord(a), `Last active: ${NOT_KNOWN}`)],
    ["Runs on", ab.thisMachine === true ? "This machine" : ab.hostSelfId ? ab.hostSelfId : missing(NOT_KNOWN)],
    // The lead: the network's name and the name it's listed under there (the host reads both from the network module). The hub address
    // (networkAlias, its explicit binding's hub seat) only says a binding exists: it is never shown. Others are reached through the lead.
    ["On a network", isLead ? leadNetworkWords(ab)
      : leadAlias && leadName ? `Not on its own; it's reached through ${leadName}.` : "Not on a network"],
  ];
}

// "Harbor, as harbor-lead"; then the network's name alone; then "On a network" when only the binding is known.
function leadNetworkWords(ab) {
  const name = typeof ab.network?.name === "string" && ab.network.name ? ab.network.name : "";
  const as = typeof ab.network?.as === "string" && ab.network.as ? ab.network.as : "";
  if (name) return as ? `${name}, as ${as}` : name;
  return ab.networkAlias || ab.network ? "On a network" : "Not on a network";
}

// A network agent's name without the network's label suffix, wherever it shows.
// A kernel row's name is Studio's own ("<Name> · <its machine>"), kept whole: its machine part is another person's text, never a label.
export const netName = (a) => listedName(a?.name, a?.address);
// Whose it is: the structured owner first, then the network's label suffix, else null ("Not known"). Never the agent's own name.
export function netWhose(a) {
  if (a?.owner?.role === "shared") return "The network's shared agent";
  if (a?.owner?.role === "yours") return "Yours";
  if (a?.owner?.label) return `${a.owner.label}'s`;
  return splitRosterName(a?.label ?? "").whose ?? (kernelRow(a) ? null : splitRosterName(a?.name ?? "").whose) ?? null;
}
// A kernel agent's name is Studio's own ("Advisor · <its machine>", kernelNetName), with another person's machine name in it: never
// evidence of whose it is or of a team lead. Only the network's label is, as for every agent.
const kernelRow = (a) => !!kernelNameOf(String(a?.address ?? ""));
// An OpenRig team lead is told about new work by OpenRig while its machine runs; nothing else is known about how others pick up.
const isTeamLead = (a) => [a?.label, kernelRow(a) ? null : a?.name].some(isTeamLeadLabel);
// Its app: the structured field first (the module's agentApp, when the hub gives one), else the network's fixed '<App> · ' label prefix
// (names.mjs APP_PREFIXES), else null ("Not shared"). One source for the header line, the icon and About's App.
export function netApp(a) {
  if (a?.app && APP[a.app]) return { id: a.app, name: APP[a.app] };
  return splitRosterName(a?.label ?? "").app ?? splitRosterName(a?.name ?? "").app ?? null;
}
// About's Kind: from the app only; anything else reads "Not shared" (Hermes has no entry, by design).
const NET_KIND = KINDS;   // the kit's one word per app (agent-view.mjs), the same on the network's agent page
function netKind(a) {
  if (a?.owner?.role === "shared") return "The network's shared agent";
  if (isTeamLead(a)) return "OpenRig team lead";
  const app = netApp(a);
  return app && NET_KIND[app.id] ? NET_KIND[app.id] : null;
}

// Network About: only what the network shares, verbatim. Never the roster's `kind` (nodeKind).
export function networkAboutRows(a, { network = "" } = {}) {
  const last = a.lastCallAt || a.checkedInAt, W = AWORDS.about;   // the kit's labels, in the kit's order (agent-view.mjs ABOUT_KEYS)
  return [
    // What it is starts with its address (pod-seat@rig@location), byte-exact, with Copy.
    ...(a.address ? [[ADDRESS_WORDS.address, addressField(a.address)]] : []),
    [W.app, netApp(a) ? withSub(html`<span class="row" style="gap:8px;flex-wrap:nowrap">${appIcon(netApp(a).id)}${netApp(a).name}</span>`, "as the network records it") : missing(NOT_SHARED)],
    [W.kind, netKind(a) ? netKind(a) : missing(NOT_SHARED)],
    [W.whose, netWhose(a) ? netWhose(a) : missing(NOT_KNOWN)],
    [W.network, network ? network : missing(NOT_KNOWN)],
    // When it connected, as the hub's roster records it, as the network's About says it.
    [W.connected, a.connectedAt && agoWords(a.connectedAt) ? agoWords(a.connectedAt) : missing(NOT_SHARED)],
    // Its age in the same words as Connected since and the network's own pane ("5 hours ago"), not a clock time.
    [W.lastCheckIn, last && agoWords(last) ? html`${agoWords(last)}${CONN[a.connection] ? withSub("", CONN[a.connection]) : ""}` : missing(NOT_KNOWN)],
    // One approved line, never the roster's own caveat/useWhen/capabilities text.
    [W.picksUp, isTeamLead(a) ? "Straight away: OpenRig lets it know while its machine is running." : missing(NOT_KNOWN)],
    [W.model, missing(NOT_SHARED)],
    [W.hereYouCan, AWORDS.hereYouCanNetwork],
  ];
}

/** Accounts' sign-in answer (the Sign in app's GET /api/signin `current`, as the Accounts page reads it), one read per page shared by its
 *  lines, or null when it can't be read. @param {any} ctx @param {AbortSignal} signal */
const signinReads = new WeakMap();
function signinCurrentOf(ctx, signal) {
  let r = signinReads.get(signal);
  if (!r) { r = Promise.resolve(ctx.api("/api/signin", { signal })).then(signinEvidence, () => null); signinReads.set(signal, r); }
  return r;
}
async function roster(ctx, signal, { fresh = false } = {}) {
  const r = await ctx.api("/api/studio/agents", { signal, ...(fresh ? { fresh: true } : {}) });
  if (r.ok === false) return { agents: [], why: r.why };
  // The host's roster has Core facts only. Combine the person's ordinary app read in this page, never in the shared host cache.
  const heldHere = (a) => a.about?.thisMachine === true && ["claude", "codex"].includes(a.about?.signinNeeded);
  const current = (r.agents ?? []).some(heldHere) ? await signinCurrentOf(ctx, signal) : null;
  return { ...r, agents: distinctNames((r.agents ?? []).map((a) => heldHere(a)
    ? { ...a, about: { ...a.about, signinLost: signinLostWithAccount(a, current) } } : a)) };
}
/** How long an agent page keeps checking for an agent this Studio doesn't list, and how often it reads the roster again meanwhile. A rig
 *  that just started is listed once the roster reads it again, seconds later (longer on a busy machine), so a page opened at once said
 *  "doesn't list this agent" and never looked again. The browser harness shortens both. */
export const ADDING = { waitMs: 60_000, pollMs: 2000 };
export const ADDING_WORDS = Object.freeze({ adding: "Studio is adding this agent…", long: "A rig that just started can take a minute to show here.",
  notListed: "This Studio doesn't list this agent." });
/** The page for an address the roster doesn't list: "Studio is adding this agent…" (or, while the roster can't be read, why) as the
 *  roster is read again every pollMs; the agent's own page once it's listed (this address drawn again); after waitMs, what the last read
 *  said. Drawn again only when its words change, so the waiting line keeps its place. Leaving the page stops it.
 *  @param {any} el @param {any} route @param {any} ctx @param {AbortSignal} signal @param {any} last the read that didn't list it */
function addingAgent(el, route, ctx, signal, last) {
  const rig = route.agent.split("@")[1];
  const why = (/** @type {any} */ r) => r?.why || r?.unreadRigs?.find((/** @type {any} */ g) => g.rig === rig)?.why || "";
  const page = (/** @type {any} */ body) => render(html`<div class="pad"><h2 class="t">${route.agent}</h2>${body}<p><a class="lnk" href="/agents">See every agent</a></p></div>`, mount(el));
  /** @type {string | null} */ let shown = null;
  const checking = () => {
    const w = why(last);
    if (w === shown) return;
    shown = w;
    page(w ? html`<p class="muted">${w}</p>` : trusted(waiting(ADDING_WORDS.adding, { long: ADDING_WORDS.long })));
  };
  // The page keeps itself current: a shell redraw (another place's read changing the cache) would start its minute again.
  ctx.live?.();
  /** @type {ReturnType<typeof setTimeout> | undefined} */ let timer;
  let done = false;
  const stop = () => { done = true; clearTimeout(timer); clearTimeout(deadline); };
  // The wait ends on time, its own timer, even while a read is still pending; a read that answers later draws nothing.
  const deadline = setTimeout(() => { if (done || signal.aborted) return; stop(); page(html`<p class="muted">${why(last) || ADDING_WORDS.notListed}</p>`); }, ADDING.waitMs);
  const read = async () => {
    if (signal.aborted || done) return;
    const r = await roster(ctx, signal, { fresh: true }).catch(() => null);
    if (signal.aborted || done) return;
    if (r?.agents?.some((/** @type {any} */ x) => x.id === route.agent)) { stop(); ctx.go(location.pathname + location.search, { replace: true }); return; }
    if (r) last = r;
    checking();
    timer = setTimeout(read, ADDING.pollMs);
  };
  signal.addEventListener("abort", stop, { once: true });
  checking();
  timer = setTimeout(read, Math.min(ADDING.pollMs, ADDING.waitMs));
}
/** All-rigs desk: the seat (member@rig) is the identity; a short name two rigs share reads 'name · rig' everywhere it's
 *  shown, so equal names in different rigs never look like one agent. Single-rig rosters are unchanged. */
export function distinctNames(agents) {
  const n = new Map(); for (const a of agents) n.set(a.name, (n.get(a.name) ?? 0) + 1);
  return agents.map((a) => (n.get(a.name) > 1 && a.rig ? { ...a, name: `${a.name} · ${a.rig}` } : a));
}
/** The workspace rows grouped by rig when the roster spans more than one: the lead's rig first, then by name; one rig, no headings. */
export function rigGroups(agents, lead) {
  const leadRig = typeof lead === "string" ? lead.split("@")[1] ?? "" : "";
  const by = new Map(); for (const a of agents) { const k = a.rig || ""; if (!by.has(k)) by.set(k, []); by.get(k).push(a); }
  return [...by.entries()].sort(([x], [y]) => (x === leadRig ? -1 : y === leadRig ? 1 : x.localeCompare(y))).map(([rig, list]) => ({ rig, list }));
}
// Pins and unsent drafts are kept per workspace in THIS browser (localStorage), so they survive reload, new tabs and the
// wall's drawer switches. The tab store (sessionStorage) is still read once, so an older tab's draft or pins aren't lost.
export const kept = (ctx) => {
  const k = (key) => `studio:${(ctx.workspaceKey ?? ctx.workspace) || "-"}:agents:${key}`;
  return {
    get(key, d) { try { const v = localStorage.getItem(k(key)); if (v !== null) return JSON.parse(v); } catch { /* storage off: the tab store */ } return ctx.store.get(key, d); },
    set(key, v) { try { if (v === "" || v === null || v === undefined) localStorage.removeItem(k(key)); else localStorage.setItem(k(key), JSON.stringify(v)); } catch { /* storage off */ } ctx.store.set(key, v); },
  };
};
/** Put words in an agent's Conversation box (its kept draft, the composer's own key), for a page that opens it next: Home's Welcome asks and a Press page's "Ask <author> about this".
 *  Words the person already has there are kept as they are. send: the Conversation sends them as soon as it can (Home's "Ask your team",
 *  whose button says it asks), never when the box held the person's own words. -> whether the box was filled. */
export const setConversationDraft = (/** @type {any} */ ctx, /** @type {string} */ agentId, /** @type {string} */ text, { send = false } = {}) => {
  const store = kept(ctx), key = "draft:" + JSON.stringify([agentId, ""]), mine = "prefill:" + agentId;
  // Words Studio put there itself and the person never changed (an earlier ask they didn't send) are replaced: only the person's own
  // words are kept.
  const cur = String(store.get(key, "") ?? ""), had = !!cur.trim() && cur !== String(store.get(mine, "") ?? "");
  // The Conversation this opens takes the box's focus once, so the person can just press Enter; when the box already had their words, it
  // says nothing was added (takeArrival).
  store.set("arrive:" + agentId, { at: Date.now(), kept: had, ...(send && !had ? { send: true, words: text } : {}) });
  if (had) return false;
  store.set(key, text); store.set(mine, text); return true;
};
/** Words for an ask (a Welcome example or a Press page) that found the person's own words in the box. */
export const ARRIVE_WORDS = Object.freeze({ kept: "Your message box already had words in it, so nothing was added." });
/** How long after the click the Conversation still counts as the one it opened. */
const ARRIVE_MS = 60_000;
/** The Conversation's one-time arrival from an ask (a Welcome example or a Press page: setConversationDraft), read once: { kept, send, words? } or null. */
export const takeArrival = (/** @type {any} */ ctx, /** @type {string} */ agentId) => {
  const store = kept(ctx), x = store.get("arrive:" + agentId, null);
  if (!x) return null;
  store.set("arrive:" + agentId, "");
  if (!(typeof x === "object" && Number.isFinite(x.at) && Date.now() - x.at < ARRIVE_MS)) return null;
  // An ask to send carries its own words: only those are ever sent for it, never whatever the box holds by then.
  const send = x.send === true && x.kept !== true && typeof x.words === "string" && !!x.words.trim();
  return { kept: x.kept === true, send, ...(send ? { words: x.words } : {}) };
};
/** Focus a composer's box with the caret after its words. @param {any} box */
const focusEnd = (box) => { try { box.focus?.(); const n = String(box.value ?? "").length; box.setSelectionRange?.(n, n); } catch { /* not focusable */ } };
export const pinsOf = (ctx) => { const p = kept(ctx).get("pins", null); return Array.isArray(p) ? p : (ctx.lead ? [ctx.lead] : []); };

export default /** @satisfies {import("../../types").Place} */ ({
  id: "agents", label: "Agents", glyph: "agents", order: 10, sideButton: "All agents",
  parse(segments, params) {
    if (segments.length > 1) return null;
    const agent = segments[0] ?? "";
    // Add a location's own step: tab=computer is the Connect a computer you run flow (views.mjs addLocationView).
    const tab = ["conv", "term", "work", "knows", "told", "about"].includes(params.tab) || (agent === "add-machine" && params.tab === "computer") ? params.tab : "conv";
    // The Agents page's own scope, view and card size (views.mjs agentsLink). The old Wall and Everything addresses still open: as
    // Cards and as Table.
    const legacy = agent === "wall" ? "cards" : agent === "everything" ? "table" : "";
    const view = legacy || (["cards", "table", "graph"].includes(params.view) ? params.view : "");
    // restart=1: Needs you's "Restart <agent>" opens a stopped agent's page with its Restart confirm already open.
    return { agent: legacy ? "" : agent, tab, about: params.about ?? "", folder: params.folder ?? "", kind: params.kind ?? "", ref: params.ref ?? "", title: params.title ?? "", restart: params.restart === "1" ? "1" : "",
      // check=1: a repair's receipt in Needs you opens What it was told with the check run, so the person sees the gap count drop.
      check: params.check === "1" ? "1" : "",
      in: legacy ? "" : params.in ?? "", view, size: ["smaller", "default", "larger"].includes(params.size) ? params.size : "" };
  },
  // about=<queue item id> asks about an item; folder=<root>:<path> asks about a proposed Work slice (or, with kind=release, a proposed
  // release) by its folder.
  // A network agent's link carries its address, never Studio's own id for it (netHref).
  href(r = {}) { return r.agent ? `/${encodeURIComponent(netHref(r.agent))}${qs({ tab: r.tab && r.tab !== "conv" ? r.tab : "", about: r.about, folder: r.folder, kind: r.folder && r.kind === "release" ? "release" : "", ref: r.ref, title: r.title, restart: r.restart === "1" ? "1" : "", check: r.tab === "told" && r.check === "1" ? "1" : "" })}` : ""; },

  // One sidebar for every Agents address: the kit's tree (views.mjs), with what's open ringed.
  sidebar(el, route, ctx, signal) { return agentsSidebar(el, route, ctx, signal); },

  async main(el, route, ctx, signal) {
    if (!route.agent) return agentsMain(el, route, ctx, signal);   // All agents, Pinned, a location, a rig or a pod
    // A paired terminal's one-shot Type choice belongs to THIS mount: take it now, before any await. A mount left before its
    // terminal draws, or refused, can't leave it for the next visit or a Reconnect: a paired terminal always opens in Watch.
    const pm = isMachineAgent(route.agent) ? parseMachineAgent(route.agent) : null;
    const typed = pairedTypedNow(pm ? pairedTermInfo(pm.machine, pm.seat) : "", route.tab === "term");
    if (pm) endTypeWhenLeft(signal);   // before any await, so leaving during a slow read still ends the choice
    // Add a location needs no roster: it draws at once (it stood blank while every agent was read).
    if (isAddMachine(route.agent)) return addLocationView(el, route, ctx, signal);
    // The roster can take seconds (other machines' rigs): the page says it's reading, never stands blank.
    const slow = setTimeout(() => { try { if (!signal.aborted && el.childElementCount === 0) render(html`<div class="pad">${trusted(waiting(PWORDS.readingAgent))}</div>`, mount(el)); } catch { /* no DOM (tests) */ } }, 150);
    const { agents, why, unreadRigs, canSend } = await roster(ctx, signal); clearTimeout(slow); if (signal.aborted) return;
    if (route.agent.startsWith("net:")) return networkAgent(el, route.agent.slice(4), route, ctx, signal);
    if (isMachineAgent(route.agent)) return machineAgent(el, route, ctx, signal, { APP, stateWord, missing, terminal, conversation, tabsLabel: PWORDS.tabs, typed, phoneNav });
    const listed = agents.find((x) => x.id === route.agent);
    // This page's terminal said the agent quit before Core's reading (about.agentGone) caught up: read it as gone, the same one reading.
    const a = listed && quitAgents.has(listed.id) && listed.about?.agentGone !== true && !OFFLINE_STATES.has(listed.state)
      ? { ...listed, about: { ...listed.about, agentGone: true } } : listed;
    if (!a) return addingAgent(el, route, ctx, signal, { why, unreadRigs });
    const pins = pinsOf(ctx), pinned = pins.includes(a.id);
    const tabs = tabsFor(a);
    const tab = tabs.some(([id]) => id === route.tab) ? route.tab : firstTab(a);
    // The header (breadcrumb; mark, name and state chip; "<App> · <pod> pod in <rig> · answers to
    // <lead>"; Now; Pop out terminal and Pin) and the kit's tabs, links to their own addresses. The state is THE one set of words
    // (locations.mjs stateOf): Core's activity and, from Needs you's served read (one per page, shared by the tabs), an open ask to you.
    const needs = Promise.resolve(ctx.api("/api/places/needs/items", { signal })).catch(() => null);
    /** @type {Map<string, any> | null} */ let asks = null;
    // A sign-in it had that stopped working reads so (Core's signinLost), not "isn't signed in".
    const need = a.about?.signinNeeded === "claude" || a.about?.signinNeeded === "codex" ? a.about.signinNeeded : null, lost = need !== null && a.about?.signinLost === true;
    // A stopped agent's fix where the person is, on every tab: the same Restart as About's.
    // A stopped agent that's also signed out shows the sign-in line instead (Restart alone won't help it). Its kept draft is said, and comes
    // back in the composer, unsent, once it runs again (the redraw followReturn makes).
    // An agent that has dropped to its shell (Core's about.agentGone) is stopped too: Stopped, never a live state, with the same line and
    // Restart in place (where this machine offers no shell, about.shellBlocked, its terminal also takes no typing).
    const stoppedNow = (/** @type {any} */ x) => OFFLINE_STATES.has(x?.state) || x?.about?.shellBlocked === true || x?.about?.agentGone === true;
    const stopped = !need && canSend && stoppedNow(a);
    const draftContext = aboutOf(route), draftItem = draftContext?.item ?? (draftContext ? `${draftContext.kind}:${draftContext.folder.root}:${draftContext.folder.path}` : "");
    const draftKept = stopped ? String(kept(ctx).get("draft:" + JSON.stringify([a.id, draftItem]), "") ?? "") : "";
    const extra = html`${stopped ? html`<div class="v2a-note" role="status" data-stopped><p>${STOPPED_WORDS.line(a.name)}${draftKept ? html` <span data-draft-kept>${STOPPED_WORDS.draft(a.name)}</span>` : nothing}</p><div class="v2a-row" data-restart-here></div><p class="sub" data-restart-said hidden></p></div>` : nothing}<div data-limit-slot></div>${a.why ? html`<p class="v2a-note" role="status">${a.why}</p>` : nothing}${
      !stopped ? html`<p class="v2a-note" role="status" data-restart-result hidden></p>` : nothing}${
      // While the host checks a sign-in it just acted on, the line says so and offers no Sign in.
      need && a.about?.signinChecking === true ? html`<p class="v2a-note" role="status" data-signin-hint data-signin-checking>${checkingLine(need, hereName(ctx))}</p>`
      : need ? html`<p class="v2a-note" role="status" data-signin-hint>${signinLine(need, lost)} <a class="lnk" href="/accounts">${lost ? SIGNIN_HINT.again : SIGNIN_HINT.link}</a></p>` : nothing}`;
    render(html`<div class="agentview v2a">${headTpl(a, ctx, { APP, mark: pi(a.app), pinned, extra })}<nav class="or-tabs v2a-tabs" aria-label=${PWORDS.tabs} id="atabs"></nav><div id="ab" class="v2a-body"></div></div>`, mount(el));
    // Out of usage on its plan (Core's usage limit): why it stopped and when it resumes, under its name. A sign-in or a stop says more.
    // Its own render root, kept current while the page is open (followLimit): a limit reached or over (the Now read, onState below), and
    // its stated reset passing.
    const limitSlot = el.querySelector("[data-limit-slot]");
    // The sign-in it waits on is read live (a.about.signinNeeded, cleared once it's done), never only as it was when the page opened.
    const drawLimit = followLimit(a, (line) => { if (limitSlot) render(line && !a.about?.signinNeeded ? html`<p class="v2a-note" role="status" data-limit>${line}</p>` : nothing, limitSlot); }, signal);
    // The header's sign-in line goes once Accounts reads that provider as signed in (the Conversation's own line reads the same answer), and
    // again whenever a sign-in happens anywhere, without a reload. A sign-in that stopped working follows Core instead: the
    // Sign in app can still read an expired login as signed in, so the line goes when Core no longer reports it (it's cleared once the agent
    // works again), or when this page sees it working.
    if (need) {
      // Signed in: the line goes, and the agent no longer waits on it, so a usage limit it then reaches can say so (drawLimit).
      const clearHead = () => { el.querySelector(".v2a-note[data-signin-hint]")?.remove(); if (a.about) delete a.about.signinNeeded; drawLimit(); };
      const check = async (/** @type {boolean} */ fresh) => {
        if (lost) {
          const r = await ctx.api("/api/studio/agents", { signal, fresh: true }).catch(() => null);
          const cur = Array.isArray(r?.agents) ? r.agents.find((/** @type {any} */ x) => x.id === a.id) : null;
          if (!signal.aborted && cur?.about && !cur.about.signinNeeded) clearHead();
          return;
        }
        const cur = fresh ? await Promise.resolve(ctx.api("/api/signin", { signal, fresh: true })).then((j) => (j?.current && typeof j.current === "object" ? j.current : null), () => null) : await signinCurrentOf(ctx, signal);
        if (!signal.aborted && signedInNow(cur, need)) clearHead();
      };
      if (!lost) check(false);
      onSigninAnywhere(signal, () => { check(true); });
    }
    const drawTabs = () => render(tabsFor(a).map(([id, lab]) => html`<a href=${ctx.href({ agent: a.id, tab: id, about: route.about, folder: route.folder, kind: route.kind, ref: route.ref, title: route.title })} data-tab=${id} aria-current=${tab === id ? "page" : nothing}>${lab}</a>`), el.querySelector("#atabs"));
    drawTabs(); followCrumbs(el, a, ctx, signal); markShort(el.querySelector(".agentview"), signal);
    phoneNav(el.querySelector("[data-phone-nav]"), { ctx, signal, current: { id: a.id, name: a.name }, loc: "here", tab });
    // The chip is its own render root (a render into a span the header's template owns would add a second chip), so
    // when the Now read finds Core's state moved, the chip follows, and the open tab hears it (the Terminal's LIVE line).
    const chip = () => { const c = el.querySelector("#achip"); if (c) render(stateChip(a, asks), c); };
    chip();
    needs.then((d) => { if (signal.aborted || askRead > 0) return; asks = asksFrom(d); chip(); });
    // An inline answer or Later changes Needs you without leaving this page. Read its current result: an answer may leave another
    // question open, so neither deleting the ask locally nor keeping the original snapshot says the truth.
    let askRead = 0, onAsks = (/** @type {any} */ _d) => {};
    const refreshAsks = async () => {
      const read = ++askRead, d = await ctx.api("/api/places/needs/items", { signal, fresh: true }).catch(() => null);
      if (signal.aborted || read !== askRead || d?.ok === false || !Array.isArray(d?.items)) return;
      asks = asksFrom(d); chip(); onAsks(d);
    };
    // Its asks follow live (a card stayed "Asking you" after Allow once, and a new prompt's card waited for a reload): read again when
    // Core's state moves (onState below) and on Needs you's own clock while the page is visible (10 s in use, 30 s idle). The host serves
    // that read warm, the same one Needs you and the badge use.
    let lastInput = Date.now(), askTimer = /** @type {any} */ (null);
    for (const ev of ["pointerdown", "keydown"]) el.addEventListener(ev, () => { lastInput = Date.now(); }, { signal, passive: true });
    const askPoll = () => { askTimer = setTimeout(async () => { if (signal.aborted) return; if (globalThis.document?.visibilityState !== "hidden") await refreshAsks(); if (!signal.aborted) askPoll(); }, needsPollMs(Date.now() - lastInput)); askTimer?.unref?.(); };
    askPoll(); signal.addEventListener("abort", () => clearTimeout(askTimer), { once: true });
    // Once Conversation is confirmed the lead is signed in: its tabs gain Conversation and the Codex hint goes (no remount), and the Now
    // line starts then, so the chip and the banner follow Core from there.
    // This composer's draft is kept on each input. Wait for active editing and any other unkept field, not a saved draft forever.
    const busyRecovery = () => recoveryEditing(el, globalThis.document?.activeElement);
    let stopRead = false;
    const refreshStopped = () => {
      if (stopped || need || !stoppedNow(a) || signal.aborted || busyRecovery() || stopRead) return;
      stopRead = true;
      Promise.resolve(ctx.api("/api/studio/agents", { signal, fresh: true })).then((r) => {
        stopRead = false;
        if (!signal.aborted && !busyRecovery() && r?.ok !== false && r?.agents?.some((x) => x.id === a.id && stoppedNow(x))) ctx.go(location.pathname + location.search, { replace: true });
      }, () => { stopRead = false; });
    };
    el.addEventListener("focusout", () => queueMicrotask(refreshStopped), { signal });
    followConversation(el.querySelector("#anow"), a, ctx, signal, {
      // On the Conversation tab, "No conversation yet" says it shows here once recorded, so the full Conversation takes
      // over then (it stayed until a reload: 3+ min on a fresh Codex seat). The first box's words carry over as its draft (firstSend).
      onConversation: () => { drawTabs(); el.querySelector("[data-signin-hint]")?.remove(); if (tab === "conv" && el.querySelector("[data-conv-why]")) ctx.go(location.pathname + location.search, { replace: true }); },
      onState: () => {
        chip(); refreshAsks(); drawLimit();
        // The page may have opened while it ran. A confirmed stop changes its available actions too, not just its state chip. The draft
        // is already kept on input; wait for active editing, then redraw from a fresh roster so Restart and the kept words appear.
        if (!stopped && !need && stoppedNow(a)) { refreshStopped(); return; }
        if (a.about?.activity === "working") el.querySelector(".v2a-note[data-signin-hint]")?.remove(); el.dispatchEvent(new CustomEvent("agent-state", { bubbles: true }));
      },
    });
    // Opened while it's stopped: when Core says it runs again, the page draws afresh, no reload needed.
    followReturn(a, ctx, signal, () => ctx.go(location.pathname + location.search, { replace: true }), { busy: busyRecovery });
    headActions(el.querySelector("#aact"), a, ctx, signal, HERDR_WORDS, tab === "term");
    if (stopped) aboutWrites(el.querySelector("[data-restart-here]"), a, ctx, signal, { canSend, restartOnly: true, saidEl: el.querySelector("[data-restart-said]"), open: route.restart === "1", onAgent: () => { quitAgents.delete(a.id); chip(); } });
    else if (tab !== "about") restartNote(el.querySelector("[data-restart-result]"), a, signal);   // back from a restart: "Restarting…", then what happened (About says it under its own buttons)
    if (el.querySelector("#pin")) el.querySelector("#pin").onclick = () => { const p = pinsOf(ctx); const i = p.indexOf(a.id); if (i >= 0) { if (a.id !== ctx.lead) p.splice(i, 1); } else p.push(a.id); kept(ctx).set("pins", p); ctx.go(location.pathname + location.search, { replace: true }); };
    const body = el.querySelector("#ab");
    // About: two columns, then Restart, Open its folder in Files, Remove (agent-page.mjs).
    if (tab === "about") {
      const rigCount = agents.filter((x) => (x.about?.rigName || x.rig) === (a.about?.rigName || a.rig)).length;
      const drawAbout = () => { render(aboutCards(a, ctx, { APP, appIcon: pi, machine: hereName(ctx), machineSub: hereSubOf(ctx), asks, rigCount }), body); };
      // A Restart re-reads this agent when it's answered; its state, last active and Started then redraw here and in the header's chip.
      drawAbout(); aboutWrites(body.querySelector("#awrites"), a, ctx, signal, { canSend, folder: aboutFolder(a, ctx), onAgent: () => { quitAgents.delete(a.id); chip(); drawAbout(); } });
      aboutSignin(body.querySelector("[data-about-signin]"), a, ctx, signal);   // whose account it signs in with (Sign in's list)
      needs.then(() => { if (!signal.aborted) drawAbout(); });
      el.addEventListener("agent-state", drawAbout, { signal });
      return;
    }
    // Its open questions to you, in the conversation's flow.
    if (tab === "conv" && !a.capabilities?.conversation) {
      render(html`${convWhyTpl(a, ctx)}${stopped && draftKept ? html`<label class="v2a-note" data-kept-draft-view>Your draft<textarea data-kept-draft class="or-input" readonly aria-label=${`Kept draft for ${a.name}`} .value=${draftKept}></textarea></label>` : nothing}`, mount(body));
      // Running, its conversation not recorded yet (a seat before its first turn): the first message can start it (conversation continuity).
      if (a.conversationWhy === "pending" && canSend) firstSend(body.querySelector("[data-conv-why]"), a, ctx, signal);
      return;
    }
    // An answer here re-reads the asks and Core's state together, so the header leaves "Waiting at a prompt" as the card says Answered.
    const settled = () => { refreshAsks(); el.querySelector("#anow")?.dispatchEvent(new Event(NOW_READ)); };
    if (tab === "conv") { const ia = inlineAsks(a, ctx, signal, needs, settled); onAsks = ia.update; return conversation(body, a, route, ctx, signal, { canSend, asks: ia }); }
    if (tab === "term") return terminal(body, a, ctx, signal, needs);
    if (tab === "knows") return knowsTab(body, a, ctx, signal);
    if (tab === "told") return toldView(body, a, ctx, signal, { check: route.check === "1" });
    return workTab(body, a, ctx, signal, needs);
  },
});

/** The box that scrolls a thread: the thread itself, or the page where the page scrolls as a whole (a short one: markShort, below).
 *  @param {any} thread */
function scrollViewport(thread) {
  for (let box = thread; box; box = box.parentElement) if (box.scrollHeight > box.clientHeight && /^(auto|scroll)$/.test(getComputedStyle(box).overflowY)) return box;
  return thread;
}
/** What scrolls below the thread with it: the composer, where the page scrolls. @param {any} thread @param {any} box */
const underThread = (thread, box) => (box === thread ? 0 : thread.nextElementSibling?.offsetHeight ?? 0);
/** What stays over the top of that box: the tabs, where they do (its scroll padding, studio.css). @param {any} box */
const overTop = (box) => parseFloat(getComputedStyle(box).scrollPaddingTop) || 0;
/** Show the thread's end. left: stay that far above the bottom; without it, the bottom, or the newest message alone where the composer
 *  would leave it under three lines. @param {any} thread @param {number} [left] */
function toThreadEnd(thread, left) {
  const box = scrollViewport(thread), under = underThread(thread, box);
  box.scrollTop = box.scrollHeight - box.clientHeight - (left ?? (box.clientHeight - overTop(box) - under < 72 ? under : 0));
}
/** Asked before a draw: what to do after it to follow the newest message, or null for a reader who is reading back. Where the page scrolls,
 *  the composer is below the thread's end, and the reader stays as far down it as they were. @param {any} thread
 *  @param {boolean} [jump] go to the end from anywhere (the first draw, a send) @returns {(() => void) | null} */
function followEnd(thread, jump = false) {
  const box = scrollViewport(thread), under = underThread(thread, box), left = box.scrollHeight - box.clientHeight - box.scrollTop;
  return jump ? () => toThreadEnd(thread) : left <= under + 12 ? () => toThreadEnd(thread, Math.min(left, under)) : null;
}
/** Where the reader is, as a function that puts them back there once a resize has moved it: the thread's end, or the first message in view,
 *  as far down it. @param {any} thread @returns {() => void} */
function readerPlace(thread) {
  if (followEnd(thread)) return () => toThreadEnd(thread);
  const top = (/** @type {any} */ box) => box.getBoundingClientRect().top + overTop(box);
  const from = top(scrollViewport(thread)), row = [...thread.querySelectorAll(".msg")].find((r) => r.getBoundingClientRect().bottom > from);
  if (!row) return () => {};
  const was = row.getBoundingClientRect(), at = was.top - from;
  return () => {
    const box = scrollViewport(thread), now = row.getBoundingClientRect();   // its lines wrap anew, so part way down it is a share of its height
    if (row.isConnected) box.scrollTop += now.top - top(box) - (at < 0 ? at * now.height / was.height : at);
  };
}
/** A short page (under SHORT_PX tall: a laptop's browser window at 300-520 px, or any window zoomed in) is marked data-short: the header
 *  keeps only the name, its state and the tabs, so the Terminal's prompt row stays in view, and a Conversation scrolls with the page
 *  (studio.css). Measured on the main area, never the view: the view then grows with its content. A resize keeps the reader's place,
 *  whichever box scrolls before and after it. @param {Element | null} view @param {AbortSignal} signal */
export const SHORT_PX = 520;
function markShort(view, signal) {
  const page = /** @type {HTMLElement | null} */ (view?.closest?.(".vmain") ?? null);
  if (!view || !page || typeof ResizeObserver !== "function") return;
  // A phone on its side is short too, though its page is as tall as its content: there the screen's own height says it.
  const phoneShort = () => globalThis.matchMedia?.(`(pointer: coarse) and (max-height: ${SHORT_PX}px)`)?.matches === true;
  const thread = () => view.querySelector(".conv-b");
  // Kept as they scroll: after a resize it's too late to tell, and the browser's own scroll as it lays the new size out isn't the reader's.
  // (A click can open a long message, which moves the end.)
  const size = () => `${page.offsetWidth}x${page.offsetHeight}`;
  let at = "", back = () => { const t = thread(); if (t) toThreadEnd(t); };
  const keep = () => { const t = thread(); if (t && size() === at) back = readerPlace(t); };
  page.addEventListener("scroll", keep, { capture: true, passive: true, signal });
  page.addEventListener("click", () => requestAnimationFrame(keep), { signal });
  const ro = new ResizeObserver(() => {
    const t = at ? null : thread(); if (t && !followEnd(t)) back = readerPlace(t);   // the first run: a Work link has already gone to its exchange
    view.toggleAttribute("data-short", (page.offsetHeight > 0 && page.offsetHeight - /** @type {HTMLElement} */ (view).offsetTop < SHORT_PX) || phoneShort());
    at = size(); back();
  });
  ro.observe(page, { box: "border-box" }); signal.addEventListener("abort", () => ro.disconnect(), { once: true });
}
/** What it knows (web/places/agents/knows.mjs). */
export const knowsTab = (/** @type {HTMLElement} */ el, /** @type {any} */ a, /** @type {any} */ ctx, /** @type {AbortSignal} */ signal) => knowsView(el, a, ctx, signal);


// Pending sends live outside a particular render: changing a tab must not make a second send possible.
const conversations = new Map();
/** Tests: forget the in-memory conversations, as a reload does (what's kept in the browser stays). */
export const _forgetConversations = () => conversations.clear();
// The pending bubble (a buyer's first message used to vanish after Send). The person's words show at
// once as their own dimmed bubble, 'Sending…' then 'Sent', until a read of the record has them; past ECHO_LATE_MS it adds a line. Client
// side only: no extra daemon reads.
export const ECHO_LATE_MS = 60_000;
/** At most this many unconfirmed messages are kept per conversation (the newest). */
export const UNCONFIRMED_KEPT = 5;
/** A kept unconfirmed message is let go after six hours (by then it has arrived, or the person has written again). */
export const UNCONFIRMED_MAX_MS = 6 * 60 * 60_000;
// A network message whose delivery isn't known (the network module's unknown answer): said under the box, and kept with it across a reload.
const NET_UNCONFIRMED = "Delivery isn’t confirmed. Check this conversation before sending again.";
let echoIds = 0;
export const ECHO_WORDS = { sending: "Sending…", sent: "Sent", unconfirmed: "Not confirmed yet", late: "Not in the conversation yet. It may still be on its way.", again: "Send again",
  // Where a send can't be told apart from a repeat (another machine's agent, until its Core takes a delivery id), the late line says that a
  // second send could arrive twice, and the button says "anyway": never an invitation to double-send.
  lateTwice: "Not in the conversation yet. It may still arrive, so sending it again could send it twice.", againAnyway: "Send again anyway",
  // A send the agent refused stays in the thread with Retry, and while
  // the agent answers, the thread says so.
  failed: "Not sent.", retry: "Retry", asRequest: "Send as a request", backToBox: "Put it back in the box", working: (/** @type {string} */ name) => `${name} is working…` };
/** The working sign shows this long after the person's newest message even when Studio hasn't heard the agent is working (its activity is
 *  read every 15 s; a reply usually starts within it). */
export const WORKING_SIGN_MS = 3 * 60_000;
/** Should the thread end with "<agent> is working…"? Only while the newest message is the person's (sent, not failed or unconfirmed) and the
 *  agent isn't offline or waiting at a prompt (the header says those), and either Studio reads it as working or the message is recent.
 *  @param {{ messages: any[], echoes: any[], a: any, now?: number }} o */
export function workingSign({ messages, echoes, a, now = Date.now() }) {
  if (echoes.some((e) => e.phase === "failed" || e.phase === "unconfirmed" || e.phase === "sending")) return false;
  const st = a?.state, act = a?.about?.activity ?? a?.activity ?? null;
  if (["offline", "stopped", "exited", "detached"].includes(st) || act === "needs-input") return false;
  const sentEcho = echoes.filter((e) => e.phase === "sent").at(-1);
  // Any newer message that isn't the person's ends the wait: the agent's own reply is from "agent" (server/host.mjs), a notice "other".
  const last = [...(messages ?? [])].reverse().find((m) => typeof m?.from === "string");
  const mineAt = sentEcho ? sentEcho.at : last?.from === "me" ? Date.parse(last.at ?? "") : NaN;
  if (!Number.isFinite(mineAt)) return false;
  if (sentEcho && last && last.from !== "me" && Date.parse(last.at ?? "") >= sentEcho.at) return false;
  return act === "working" || now - mineAt < WORKING_SIGN_MS;
}
/** How many of the person's own messages carry this text (a sent message may lead with an 'About …' line, so its end is matched).
 *  @param {any[]} messages @param {string} text */
export const echoCount = (messages, text) => (messages ?? []).filter((m) => m?.from === "me" && typeof m.text === "string" && m.text.trim().endsWith(text)).length;
/** Does the record have the sent message yet? One more match than when it was sent (so an earlier identical message doesn't count).
 *  @param {any[]} messages @param {{ text: string, before: number }} echo */
export const echoArrived = (messages, echo) => echoCount(messages, echo.text) > echo.before;
/** The record is a sliding window, so an old identical copy can slide out of it. When the count falls below a bubble's
 *  before, before follows it down, so the next copy still counts as its arrival. @param {any[]} messages @param {{ text: string, before: number }} echo */
export const echoSlide = (messages, echo) => { const n = echoCount(messages, echo.text); if (n >= echo.before) return false; echo.before = n; return true; };
// A reply longer than this many lines collapses to 'Show all <n> lines'.
export const LONG_LINES = 24, SHOW_ALL = (/** @type {number} */ n) => `Show all ${n} lines`;
/** The conversation's About: a queue item (about=<id>), or a proposed Work slice or release by its folder (folder=<root>:<path>, kind,
 *  title). @param {{ about?: string, folder?: string, kind?: string, ref?: string, title?: string }} route */
export function aboutOf(route) {
  if (route?.about) return { item: route.about, ref: route.ref ?? "", title: route.title ?? "" };
  const m = /^([A-Za-z0-9._-]{1,64}):(.{1,400})$/.exec(route?.folder ?? "");
  return m ? { kind: route.kind === "release" ? "release" : "slice", folder: { root: m[1], path: m[2] }, title: route.title ?? "" } : null;
}
/** The About bar above the composer ('About proposed slice: <title>' or 'proposed release: <title>'; Open
 *  goes to its folder). */
export function aboutBar(about, a, ctx) {
  if (!about) return nothing;
  const close = (what) => html`<a class="ic" href=${ctx.href({ agent: a.id })} aria-label="Stop asking about this ${what}">✕</a>`;
  if (about.folder) return html`<div class="refbar"><span class="lab" style="color:var(--ink)">About</span><span>proposed ${about.kind}:</span><b>${oneLine(about.title) || about.folder.path.split("/").filter(Boolean).pop() || `a ${about.kind}`}</b><a class="btn ghost sm" href=${ctx.href({ file: about.folder })}>Open</a>${close("proposal")}</div>`;
  return html`<div class="refbar"><span class="lab" style="color:var(--ink)">About</span>${about.ref ? html`<span class="refc">${about.ref}</span>` : nothing}<b>${oneLine(about.title) || "an item"}</b><a class="btn ghost sm" href=${ctx.href({ item: about.item })}>Open</a>${close("item")}</div>`;
}
/** A stable key per message, for keyed in-place updates: its time, sender and text, made unique where two are alike. */
export function messageKeys(messages) {
  const seen = new Map();
  return messages.map((m) => {
    const base = m.id != null ? `id:${m.id}` : `${m.at ?? ""}|${m.from ?? ""}|${m.text?.length ?? 0}|${String(m.text ?? "").slice(0, 64)}`;
    const n = seen.get(base) ?? 0; seen.set(base, n + 1);
    return n ? `${base}#${n}` : base;
  });
}
/** A day line's words: the one shared helper (web/shell/times.mjs): "Today", "Yesterday", "3 Dec", the year only when not this year. */
export { dayWords };
/** The thread as drawn: the conversation's entries with a day line where the day changes, and each open ask to you placed where it
 *  came up (before the first entry newer than it; one with no time at the end). Entries keep their keys; each line and ask has its own.
 *  @param {{ key: string, m?: any, run?: any[], stuck?: any[] }[]} entries @param {{ i: { id: string }, at: string | null }[]} asks */
export function threadFlow(entries, asks = [], now = new Date()) {
  const ms = (/** @type {any} */ iso) => { const x = Date.parse(iso ?? ""); return Number.isFinite(x) ? x : null; };
  const atOf = (/** @type {any} */ e) => e.m?.at ?? e.started?.at(-1)?.at ?? e.run?.at(-1)?.at ?? e.stuck?.at(-1)?.at ?? e.replies?.at(-1)?.at ?? e.guidance?.at(-1)?.at ?? null;
  const pending = asks.map((x) => ({ x, t: ms(x.at) })).sort((p, q) => (p.t ?? Infinity) - (q.t ?? Infinity));
  /** @type {any[]} */ const out = []; const used = new Set(); let day = "";
  const put = (/** @type {any} */ e, /** @type {any} */ iso) => {
    const d = dayWords(iso, now);
    if (d && d !== day) { day = d; let k = `day:${d}`; while (used.has(k)) k += "+"; used.add(k); out.push({ key: k, day: d }); }
    out.push(e);
  };
  for (const e of entries) {
    const et = ms(atOf(e));
    while (pending.length && pending[0].t !== null && et !== null && pending[0].t < et) { const p = /** @type {any} */ (pending.shift()); put({ key: `ask:${p.x.i.id}`, ask: p.x }, p.x.at); }
    put(e, atOf(e));
  }
  for (const p of pending) put({ key: `ask:${p.x.i.id}`, ask: p.x }, p.x.at);
  return out;
}
// The conversation draws with lit-html: the composer is drawn once and never redrawn, so a draft is never
// disturbed; each read updates only the rows that changed (keyed), so the reader's scroll position holds without a repair. The one
// trusted-HTML boundary is markdown()'s output (escape-first: raw HTML stays text), entered through trusted() (shell/tpl.mjs); everything else escapes.
export const CONV_FULL_MS = 30_000, CONV_PLAIN_MS = 2_000;   // the plain read keeps the old 2 s clock: the same cost as before the full read
/** A conversation read that hasn't answered in this long is said as not read just now; the next poll reads again. */
export const CONV_READ_MS = 15_000, CONV_SLOW = "This machine took too long to answer.";
/** The Conversation tab with no conversation: one honest line and, where the agent has a Terminal, the way there. @param {any} a @param {any} ctx */
export function convWhyTpl(a, ctx) {
  const say = (CONV_WHY[/** @type {keyof typeof CONV_WHY} */ (a?.conversationWhy)] ?? CONV_WHY.unknown)(a);
  return html`<div class="pad v2a-convwhy" data-conv-why=${a?.conversationWhy ?? "unknown"}><p class="v2-none" role="status">${say}</p>${
    a.capabilities?.terminal ? html`<p><a class="or-link" href=${ctx.href({ agent: a.id, tab: "term" })}>Open its terminal →</a></p>` : nothing}</div>`;
}
/** Where Core reports this agent started a new session (conversation continuity). */
/** Core's earlier-session refusals that a retry can't change (its routes/sessions.ts). record_unreadable isn't one. */
export const EARLIER_FOR_GOOD = new Set(["session_not_for_node", "record_identity_mismatch", "record_truncated", "unsupported_runtime", "invalid_session_ref", "invalid_since_bytes"]);
export const SESSION_WORDS = Object.freeze({
  boundary: (/** @type {string} */ n, /** @type {string} */ t) => `${n} started a new session at ${t}.`,
  noMemory: "It doesn't remember anything above this line.",
  summary: "It has a summary of the session above, not every detail.",
  // The summary was put at the new session's start in its own record, which doesn't show the agent read it.
  addedAtStart: "A summary of the session above was added at its start.",
  // Core's readable: false (the record is gone). Its null (it can't tell) says nothing until Show asks: a "couldn't tell" line opened every
  // long-running agent's page ahead of its conversation, and Show answers the question anyway.
  gone: (/** @type {string} */ n) => `${n}'s earlier session is no longer available.`,
  // Core said no for good (not this agent's, a different record, cut short, a kind it can't read): no Try again.
  cantOpen: (/** @type {string} */ n) => `${n}'s earlier session can't be opened here.`,
  // "until" only from Core's own end time; one Core derived (a file's last write, an adoption) can be long after the last turn, so that
  // reads "Earlier session" alone ("until 12:12 PM" today over a session whose newest turn was 13 Nov).
  earlier: (/** @type {string} */ t) => (t ? `Earlier session · until ${t}` : "Earlier session"), show: "Show", hide: "Hide",
  // The toggle's own name says what it shows (its visible word alone, "Show", named nothing).
  showEarlier: "Show the earlier session", hideEarlier: "Hide the earlier session",
  cant: (/** @type {string} */ n) => `Couldn't read ${n}'s earlier session just now.`, again: "Try again",
});
/** The boundary line, saying only what Core reports: none when it resumed; the summary line only when Core saw the summary consumed (an
 *  accepted or unconfirmed send never reads as "it has a summary"); seen in the new session's own record says it was added at its
 *  start, never that it was read; "doesn't remember" only on a fresh start with no recap;
 *  otherwise (unknown, adopted, forked, rebuilt, accepted, unconfirmed) only the first sentence.
 *  @param {string} n @param {{ continuity?: string | null, recap?: string } | null} current @param {string} t */
export function boundaryWords(n, current, t) {
  if (!current || current.continuity === "resumed") return "";
  const first = SESSION_WORDS.boundary(n, t);
  if (current.recap === "consumed") return `${first} ${SESSION_WORDS.summary}`;
  if (current.recap === "seen_in_record") return `${first} ${SESSION_WORDS.addedAtStart}`;
  if (current.continuity === "fresh" && current.recap === "none") return `${first} ${SESSION_WORDS.noMemory}`;
  return first;
}
/** A network send Core saved under one id while the hub didn't confirm it (status words, pinned by two tests). */
export const NET_SAVED = "Saved, but not confirmed yet. It goes when the network is back, so there's no need to send it again.";
/** A network agent's exchanges as read: whether its rows show, and the line above them. The hub out of reach after a good read:
 *  this machine's own exchanges still show, under a line with the last good read's time, never a
 *  notice alone over a history that's here. Anything else that isn't a full read: its why alone. @param {any} r */
export function netReadOf(r) {
  const stale = r?.stale === true && Array.isArray(r.requests) && r.ok !== false;
  if (stale) return { rows: true, notice: NWORDS.asOf(String(r.why ?? ""), r.asOf ? hhmm(r.asOf) : "") };
  if (!r || r.ok === false || r.why || r.partial === true || r.complete === false || !Array.isArray(r.requests)) return { rows: false, notice: r?.why || "Its exchanges couldn't be read." };
  return { rows: true, notice: "" };
}
/** What one refresh of a network agent's Conversation draws. Its requests and its messages are read separately and fail separately: a
 *  good requests read is drawn as it is (and kept); when the requests can't be read, the messages read is still drawn, beside the last
 *  requests that could be (none yet: none), so a good messages read is never hidden and a later one replaces the old. null: nothing new.
 *  @param {any} r @param {any} kept @returns {{ r: any, kept: any }} */
/** A network agent's Conversation is the viewer's own exchanges with it. When its host says other people have exchanges with it too
 *  (othersInWork), the foot of the tab says where they are: Work, filtered to that agent. Null otherwise.
 *  @param {any} r the requests read @param {string} name the agent's shown name */
export const othersInWork = (r, name) => (r?.othersInWork === true && typeof name === "string" && name ? { before: `${name}'s requests with other people are in `, link: "Work" } : null);
export function threadRead(r, kept) {
  if (netReadOf(r).rows) return { r, kept: r };
  if (!r?.dms && !r?.work) return { r: null, kept };
  // requestsUnread: these requests are the last that could be read (or none yet), shown, never read now. Nothing settles a send from
  // them, and an empty list here is unknown, never "no messages". The agent's requests with others (work) are drawn the same way.
  return { r: { ...(kept ?? { ok: true, requests: [] }), dms: r.dms, ...(r.work ? { work: r.work } : {}), requestsUnread: true }, kept };
}
/** How often an open network agent's Conversation reads its messages with other agents while it polls. Each read can wait on the account
 *  (Core gives it up to 8 s), so it is off the requests' 2 s poll: read when the page opens, on Check again, and then at most this often. */
export const NET_DMS_MS = 15_000;
/** One messages read at a time. now() reads at once (the page opening, Check again); tick() (each requests poll) reads only when NET_DMS_MS
 *  has passed since the last read began. Either joins a read in flight, never starting a second; tick() answers null when none is due.
 *  A read that fails frees it for the next. @param {() => Promise<unknown> | unknown} read @param {{ everyMs?: number, now?: () => number }} [o] */
export function dmPacer(read, { everyMs = NET_DMS_MS, now = Date.now } = {}) {
  /** @type {Promise<void> | null} */ let flight = null; let startedAt = -Infinity;
  const start = () => {
    if (flight) return flight;
    startedAt = now();
    let begun; try { begun = read(); } catch (error) { begun = Promise.reject(error); }
    const p = flight = Promise.resolve(begun).then(() => {}, () => {}).finally(() => { if (flight === p) flight = null; });
    return p;
  };
  return { now: start, tick: () => (flight ?? (now() - startedAt >= everyMs ? start() : null)) };
}
/** The person's own last message in an earlier session when nothing from the agent came after it, so
 *  a fresh start can offer it again; "" otherwise. OpenRig's and other senders' lines don't count either way, nor Claude's own "Not logged
 *  in" banner: it's the agent failing to start its turn, not an answer (the main sign-in case).
 *  @param {any[] | null | undefined} messages */
export function lastUnanswered(messages) {
  const own = (Array.isArray(messages) ? messages : []).filter((m) => m?.from === "me" || (m?.from === "agent" && !isNotSignedInBanner(m.text)));
  const last = own.at(-1);
  return last?.from === "me" && typeof last.text === "string" ? last.text.trim() : "";
}
/** The composer's words after "Ask <agent> again": the earlier message alone into an empty composer; after the person's own draft, never
 *  over it; unchanged when the draft already holds it. @param {unknown} had @param {string} again */
export const withAskAgain = (had, again) => { const h = String(had ?? ""); return !h.trim() ? again : h.includes(again) ? h : `${h.replace(/\s+$/, "")}\n\n${again}`; };
export const ASK_AGAIN = Object.freeze({
  why: (/** @type {string} */ n) => `${n} started fresh and didn't answer your last message.`,
  go: (/** @type {string} */ n) => `Ask ${n} again`,
});
/** A time: "6:52 PM" today, "3 Dec, 6:52 PM" otherwise. @param {string | null | undefined} iso */
export function whenWords(iso, now = new Date()) {
  const d = new Date(String(iso ?? "")); if (!Number.isFinite(d.getTime())) return "";
  const t = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return d.toDateString() === now.toDateString() ? t : `${dayMonth(d)}, ${t}`;
}
/** The first message's words (conversation continuity). */
export const FIRST = Object.freeze({
  unknown: (/** @type {string} */ n) => `We couldn't confirm it was sent. Check ${n}'s terminal before sending again.`,
});
/** The first message to an agent with no conversation yet: its own small form under the line, one send per click (box-chat takes
 *  conversation: null only before a conversation exists). A send that isn't confirmed keeps its words with Send off until they're edited;
 *  once the conversation is recorded, the page redraws into the full Conversation. @param {Element | null} el @param {any} a @param {any} ctx @param {AbortSignal} signal */
export function firstSend(el, a, ctx, signal) {
  if (!el) return;
  const holder = globalThis.document?.createElement("div"); if (!holder) return;
  el.append(holder);
  // The lead with nothing recorded yet (a brand-new team): the same hello as the Conversation's (HELLO), above this first composer. The button
  // puts the hello in the box and sends it through this form, so it's sent once, as the person, by the same path.
  const hello = ctx.lead && a.id === ctx.lead ? html`<div class="v2-panel" data-say-hello-card style="margin-bottom:12px"><p>${HELLO.lede(a.name, hereName(ctx) || "this machine")}</p><div class="or-acts"><button class=${needsSignIn(a) ? "btn sm" : "btn pri sm"} type="button" data-say-hello>${HELLO.button}</button></div></div>` : nothing;
  render(html`${hello}<form class="box v2a-firstsend" data-first-send><textarea data-kept-draft name="text" rows="2" maxlength="4000" aria-label=${`Message ${a.name}`} placeholder=${`Message ${a.name}…`}></textarea><p class="v2a-row"><button class="or-btn small" type="submit">Send</button><span class="sub" role="status" data-first-status></span></p></form>`, holder);
  const form = /** @type {HTMLFormElement} */ (holder.querySelector("[data-first-send]")), box = /** @type {HTMLTextAreaElement} */ (form.querySelector("textarea"));
  const btn = /** @type {HTMLButtonElement} */ (form.querySelector("button")), status = /** @type {HTMLElement} */ (form.querySelector("[data-first-status]"));
  // The same kept draft as the full Conversation's composer (conversation()'s key with no item), so words typed here survive the swap to
  // the Conversation once it's recorded, and a reload.
  const drafts = kept(ctx), draftKey = "draft:" + JSON.stringify([a.id, ""]);
  box.value = drafts.get(draftKey, "");
  const arrival = takeArrival(ctx, a.id);
  if (arrival) { focusEnd(box); if (arrival.kept) status.textContent = ARRIVE_WORDS.kept; }
  // Home's "Ask your team" arrives to be sent (a brand-new team's lead lands here): sent once through this form's own submit, after the
  // listener below is attached; never when the box held the person's own words, or while Send is off.
  if (arrival?.send && !arrival.kept && box.value.trim() === String(arrival.words).trim()) queueMicrotask(() => { if (!signal.aborted && !btn.disabled) form.requestSubmit?.(); });
  box.addEventListener("input", () => { drafts.set(draftKey, box.value); if (status.textContent === ARRIVE_WORDS.kept) status.textContent = ""; });
  holder.querySelector("[data-say-hello]")?.addEventListener("click", () => { if (btn.disabled) return; box.value = HELLO.text(a.name); form.requestSubmit(); });
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const text = box.value.trim(); if (!text || btn.disabled) { box.focus(); return; }
    btn.disabled = true; status.textContent = "Sending…";
    const s = await ctx.api(`/api/studio/agents/${encodeURIComponent(a.id)}/send`, { method: "POST", body: { text } }).catch(() => null);
    if (signal.aborted) return;
    // Not confirmed either way: the words stay and Send stays off until they're edited, so it's never sent twice by a second click.
    if (!s || s.unknown || (s.ok === false && (!s.status || s.status >= 500)) || (s.ok !== false && typeof s.delivered !== "boolean")) {
      status.textContent = FIRST.unknown(a.name); box.addEventListener("input", () => { btn.disabled = false; }, { once: true }); return;
    }
    if (s.ok === false) {
      status.textContent = s.waiting ? `Not sent: ${a.name} is waiting on a choice in its terminal. Answer it there, then send again.`
        : `${a.name} couldn't take your message. ${s.why ? String(s.why).replace(/\s*Your draft is kept\.?\s*$/, "").replace(/[.\s]+$/, "") + ". " : ""}Your words are still here.`;
      btn.disabled = false; return;
    }
    box.value = ""; drafts.set(draftKey, ""); status.textContent = s.delivered ? `Sent to ${a.name}.` : `Handed to ${a.name}'s terminal.`;
    // Its conversation is recorded soon after its first turn; then the full Conversation takes over (about two minutes at most).
    for (let i = 0; i < 40 && !signal.aborted; i++) {
      await new Promise((r) => setTimeout(r, 3000));
      if (signal.aborted) return;
      const r = await ctx.api("/api/studio/agents", { signal, fresh: true }).catch(() => null);
      if (r?.agents?.find?.((/** @type {any} */ x) => x?.id === a.id)?.capabilities?.conversation) { ctx.go(location.pathname + location.search, { replace: true }); return; }
    }
  });
}
/** A new person meets their lead: while no person has written to the lead yet, its
 *  Conversation says what the lead does, with one [Say hello] that sends, as the person, the hello below. Nothing is sent for them; the
 *  composer stays for their own first words. */
export const HELLO = Object.freeze({
  lede: (/** @type {string} */ lead, /** @type {string} */ machine) => `${lead} leads your team on ${machine}. Tell it what you'd like built, fixed or figured out, and it gets the team working on it.`,
  button: "Say hello",
  text: (/** @type {string} */ lead) => `Hi ${lead}, I've just set this up. What can you and the team do for me here?`,
});
/** Whether the hello shows: this is the Studio's lead, the viewer can send, and no person's message (recorded or still on its way) is here.
 * @param {{ a: any, lead?: string | null, canSend: boolean, messages: any[], echoes?: any[] }} o */
export const helloShows = ({ a, lead, canSend, messages, echoes = [] }) => !!lead && a?.id === lead && canSend && !echoes.length && !messages.some((m) => m?.from === "me");
/** The chat box's own words. */
/** How long a request on its way holds Send before it reads as unconfirmed (its page reloaded or closed before the answer). */
export const REQUEST_PENDING_MS = 60_000;
export const CWORDS = Object.freeze({
  enterHint: "Enter to send",   // fewer words; Shift+Enter is in its title
  asRequest: "Send as a queue request",   // "request" alone was too generic
  requestSending: "Sending…",
  requestSent: (/** @type {string} */ name) => `Added to ${name}'s queue.`,
  requestFailed: "Not sent. Try again.",
  // An agent this Studio doesn't type into: the box still takes words, and they can only go as a request.
  requestOnly: (/** @type {string} */ _name) => "Answers show in Work",
});
export const UNSTICK_WORDS = Object.freeze({
  label: "Send a key to its terminal",
  escape: "Esc", interrupt: "Interrupt (Ctrl-C)",
  interruptTitle: "Sends Ctrl-C once, to stop what it's doing now. On an agent that's doing nothing, a second Ctrl-C can quit it, so this waits a few seconds before it can be pressed again.",
  sent: (/** @type {string} */ k, /** @type {string} */ n) => `Sent ${k} to ${n}'s terminal.`,
  failed: (/** @type {string} */ n) => `Couldn't reach ${n}'s terminal. Open it and try there.`,
  uncertain: (/** @type {string} */ n) => `Couldn't confirm the key reached ${n}'s terminal. Check it before trying again.`,
  notWaiting: (/** @type {string} */ n) => `${n} isn't waiting on a choice any more, so nothing was sent.`,
});
/** After a press, the row stays away this long: the next read of the agent decides whether a choice is still waiting. */
const UNSTICK_QUIET_MS = 8000;
/** The unstick buttons: each sends one key through the terminal socket (term-socket.mjs sendKeysOnce) and says what it sent. Esc and 1-4
 *  go only while the agent, read again at the press, is still waiting on a choice: a key aimed at an old menu could otherwise answer a
 *  new one nobody saw, or interrupt work. After Esc or a digit the row goes away (onDone); it comes back when a later read shows a choice. */
export function unstickRow(a, ctx, say, onDone = () => {}, state = /** @type {any} */ ({}), onSettled = () => {}) {
  const row = document.createElement("span"); row.className = "v2a-unstick"; row.setAttribute("role", "group"); row.setAttribute("aria-label", UNSTICK_WORDS.label);
  const send = async (name, words) => {
    const r = await pressUnstick({
      name,
      readAgent: async () => (await ctx.api("/api/studio/agents", { fresh: true }).catch(() => null))?.agents?.find?.((/** @type {any} */ x) => x?.id === a.id) ?? null,
      sendKeys: async (keys) => {
        const info = await ctx.api(`/api/studio/agents/${encodeURIComponent(a.id)}/terminal`, { fresh: true }).catch(() => null);
        return info?.ws ? await sendKeysOnce({ connect: () => new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${info.ws}`), keys }) : false;
      },
    });
    if (name === "interrupt" && (r.outcome === "sent" || r.outcome === "uncertain")) state.interruptAt = Date.now();   // an uncertain write may have pressed it too
    say(r.outcome === "sent" ? UNSTICK_WORDS.sent(words, a.name) : r.outcome === "uncertain" ? UNSTICK_WORDS.uncertain(a.name) : r.outcome === "not-waiting" ? UNSTICK_WORDS.notWaiting(a.name) : UNSTICK_WORDS.failed(a.name));
    if (!r.keepRow) onDone();
    return r.outcome === "sent";
  };
  /** @type {Array<() => void>} */ const rests = [];
  const restAll = () => { for (const r of rests) r(); };
  for (const [name, words, title] of [["escape", UNSTICK_WORDS.escape, ""], ["1", "1", ""], ["2", "2", ""], ["3", "3", ""], ["4", "4", ""], ["interrupt", UNSTICK_WORDS.interrupt, UNSTICK_WORDS.interruptTitle]]) {
    const b = document.createElement("button"); b.type = "button"; b.className = "or-btn small"; b.textContent = words; b.dataset.unstick = name;
    if (title) b.title = title;
    // Interrupt is drawn off while it rests (state.interruptAt), whichever row is showing, and comes back on when the rest ends.
    const rest = () => {
      if (state.unstickPending) { b.disabled = true; return; }
      if (name !== "interrupt" || !interruptResting(state.interruptAt)) return;
      b.disabled = true;
      setTimeout(() => { if (!state.unstickPending && !interruptResting(state.interruptAt)) b.disabled = false; }, INTERRUPT_REST_MS - (Date.now() - state.interruptAt) + 50);
    };
    rest(); rests.push(rest);
    b.onclick = () => {
      if (state.unstickPending || (name === "interrupt" && interruptResting(state.interruptAt))) return;
      state.unstickPending = true;
      const all = (/** @type {boolean} */ off) => { for (const x of row.querySelectorAll("button")) /** @type {HTMLButtonElement} */ (x).disabled = off; };
      all(true);   // one key at a time
      return send(name, words).finally(() => { state.unstickPending = false; all(false); restAll(); onSettled(); });
    };
    row.append(b);
  }
  return row;
}

export async function conversation(el, a, route, ctx, signal, opts = {}) {
  // The thread keeps itself current (its own poll). A shell redraw would rebuild it at the end, under a person reading back (#5340).
  ctx.live?.();
  const about = aboutOf(route);
  const key = JSON.stringify([a.id, about?.item ?? (about ? `${about.kind}:${about.folder.root}:${about.folder.path}` : "")]);
  const state = conversations.get(key) ?? { pending: false, status: "" };
  conversations.set(key, state);
  const draftKey = "draft:" + key;
  const what = about?.folder ? "this proposal" : about?.ref || "this item";
  const root = mount(el);
  // The thread, then the composer pinned at the bottom (input + Send). A wall's tile keeps its own look (relTimes).
  const v2 = !opts.relTimes;
  // Its reads and send (one Conversation for every agent, whichever machine it's on). A local agent's are Studio's own routes;
  // another machine's come from machine-seat.mjs pairedConversationApi (home's Core reads through ?host=; machinetalk sends). latest: null
  // means no cheap change check there, so the page re-reads on its plain clock.
  const encA = encodeURIComponent, base = `/api/studio/agents/${encA(a.id)}`;
  const api = { read: (/** @type {any} */ o) => ctx.api(`${base}/conversation`, o), send: (/** @type {any} */ body) => ctx.api(`${base}/send`, { method: "POST", body }),
    sessions: (/** @type {any} */ o) => ctx.api(`${base}/sessions`, o), earlier: (/** @type {string} */ id, /** @type {any} */ o) => ctx.api(`${base}/earlier?session=${encA(id)}`, o),
    latest: /** @type {null | ((cursor: string, o: any) => Promise<any>)} */ ((cursor, o) => ctx.api(`/api/studio/agents/latest?ids=${encA(a.id)}&c=${encA(cursor)}`, o)),
    pathLinks: true, localFiles: true, appLinks: true, maxText: /** @type {number | undefined} */ (undefined), oneDelivery: true,
    plainMs: /** @type {number | undefined} */ (undefined), reading: /** @type {string | undefined} */ (undefined), ...(opts.api ?? {}) };
  render(html`${v2 && !about ? html`<div class="v2a-earlier" id="earlier"></div>` : nothing}<div class=${`conv-b${v2 ? " v2a-thread" : ""}`} id="cv"></div><div class=${`composer${v2 ? " v2a-composer" : ""}`} style=${v2 ? nothing : "padding:12px 24px 16px"} id="cmp">${aboutBar(about, a, ctx)}<form class=${v2 ? "box v2a-cbox" : "box"} id="send"><textarea data-kept-draft name="text" maxlength=${api.maxText ?? 4000} rows="1" placeholder=${`Message ${a.name}${about ? " about " + what : ""}…`} aria-label=${`Message ${a.name}`} disabled></textarea>${
    // The chat box: one rounded box, its bar inside: the request option where there is one, how to send, then Send.
    v2 ? html`<div class="v2a-cbar">${opts.request ? html`<label class="v2a-asreq" title=${opts.request.hint ?? ""}><input type="checkbox" data-as-request> ${CWORDS.asRequest}</label>` : nothing}<span class="v2a-chint" title="Shift+Enter for a new line">${CWORDS.enterHint}</span><button class="or-btn primary small" type="submit" disabled>Send</button></div>`
    : html`<button class="btn pri" type="submit" disabled>Send</button>`}</form>${about ? html`<span class="sub">Your message carries ${about.folder ? "the proposal's folder" : what}, so ${a.name} can look it up and answer here.</span>` : nothing}<span class="sub" id="read-status" role="status"></span><span class="sub" id="sent" role="status"></span></div>`, root);
  if (v2 && globalThis.document) { const off = installCopy(root); signal.addEventListener("abort", off, { once: true }); }   // the ask cards' ref chips
  const cv = root.querySelector("#cv"), cmp = root.querySelector("#cmp");
  const form = cmp.querySelector("#send"), out = cmp.querySelector("#sent"), readStatus = cmp.querySelector("#read-status");
  const drafts = kept(ctx);
  form.text.value = drafts.get(draftKey, "");
  // Opened from an ask (a Welcome example or a Press page; no item): the box takes focus once it can send, and says when the person's own
  // words kept the ask out.
  let arrival = about || !v2 ? null : takeArrival(ctx, a.id);   // never a wall tile
  if (arrival?.kept && !state.status) state.status = ARRIVE_WORDS.kept;
  // An unconfirmed message's words are kept in this browser until the record has them (a reload, a closed tab or
  // the next message never loses them), each with its own bubble and Send again. A refused one is kept too, Not sent with its reason and
  // Retry (the box cleared when it was sent, so the bubble is the only copy of its words). A sending or confirmed one isn't.
  const unconfirmedKey = "unconfirmed:" + key;
  if (!state.echoes) {
    const saved = drafts.get(unconfirmedKey, null);
    state.echoes = (Array.isArray(saved) ? saved : []).filter((e) => e && typeof e.text === "string" && e.text && Number.isFinite(e.at) && Number.isFinite(e.before) && Date.now() - e.at < UNCONFIRMED_MAX_MS)
      .slice(-UNCONFIRMED_KEPT).map((e) => e.phase === "failed" ? { id: ++echoIds, text: e.text, at: e.at, before: e.before, phase: "failed", why: typeof e.why === "string" ? e.why : "" }
        : { id: ++echoIds, text: e.text, at: e.at, before: e.before, phase: "unconfirmed", durable: true });
  }
  const keepUnconfirmed = () => { const u = state.echoes.filter((e) => (e.durable && e.phase !== "sent") || e.phase === "failed").slice(-UNCONFIRMED_KEPT)
    .map(({ text, at, before, phase, why }) => (phase === "failed" ? { text, at, before, phase, why: why ?? "" } : { text, at, before }));
    drafts.set(unconfirmedKey, u.length ? u : ""); };
  form.text.oninput = () => { drafts.set(draftKey, form.text.value); opts.onDraft?.(form.text.value); if (state.status === ARRIVE_WORDS.kept) { state.status = ""; out.textContent = ""; }
    // An unconfirmed (or old pending) request's hold lets go once its words are edited, and its stored copy of the words goes with it: the
    // browser keeps no second copy of an Ask the person has since changed. A request still on its way keeps its hold.
    const h = drafts.get(requestKey, "");
    if (h) { if (!requestHeld() && !(h.state === "pending" && Date.now() - (Number(h.at) || 0) < pendingMs)) drafts.set(requestKey, ""); controls(); } };
  // Send fails open: it starts on, and only an answer that says this Studio can't send to the agent turns it off (the roster's canSend: false,
  // or a successful conversation read saying so); a caller that doesn't know yet passes none. A read that's slow, fails or never answers
  // never takes it away. So the box is never request-only before that answer: a quick typer's words went as a queue request while the
  // page read, ticked, then unticked.
  let canSend = opts.canSend !== false, previous = null, drawId = 0, shown = /** @type {any[]} */ ([]);
  // The first conversation read has answered (or failed): only then is canSend this agent's own, so an arriving ask waits for it rather than
  // taking the request route on the page's starting canSend (CodeRabbit 5031633570).
  let readSettled = false;
  // A queue request this box sent, kept beside its draft so it outlives the page (a person who leaves while it's on its way, or after an
  // unconfirmed one, comes back to the same hold): { words, state: "pending" | "unknown" }. Send stays off while it's on its way, and while
  // an unconfirmed one's words are still in the box, so a second click can't send it twice; editing the words lets it go. A pending one is
  // stamped (at): one older than REQUEST_PENDING_MS, whose page was reloaded or closed before the answer came, reads as unconfirmed, so Send
  // is never off for good.
  const requestKey = "request:" + key, pendingMs = Number.isFinite(opts.requestPendingMs) ? opts.requestPendingMs : REQUEST_PENDING_MS;
  const requestHeld = () => {
    const h = drafts.get(requestKey, "");
    if (!h || typeof h !== "object") return false;
    if (h.state === "pending" && Date.now() - (Number(h.at) || 0) < pendingMs) return true;
    return (h.state === "pending" || h.state === "unknown") && form.text.value.trim() === String(h.words ?? "").trim();
  };
  // A wall's tile can hand over its already-drawn rows (trusted: our own renderer) so the first paint isn't empty.
  render(opts.seedHtml ? trusted(opts.seedHtml) : trusted(waiting(api.reading ?? `Reading ${a.name}'s conversation…`)), cv);
  const controls = () => {
    const draft = drafts.get(draftKey, "");
    if (form.text.value !== draft) form.text.value = draft;
    // The box stays usable while a message sends (the next one can be written); Send waits for the one in flight, so they keep their order.
    // An agent this Studio can't type into, where the box can send a request (another machine's): the box stays usable and "Send as a
    // request" is ticked and locked, so the words can only go that way (Work's Ask was the way in, and it's gone).
    const req = /** @type {HTMLInputElement | null} */ (form.querySelector("[data-as-request]")), onlyRequest = !canSend && !!req;
    if (req && req.disabled !== onlyRequest) { req.disabled = onlyRequest; req.checked = onlyRequest; }
    const hint = form.querySelector(".v2a-chint"); if (hint) hint.textContent = onlyRequest ? CWORDS.requestOnly(a.name) : CWORDS.enterHint;
    form.text.disabled = !canSend && !onlyRequest;
    form.querySelector("button").disabled = (!canSend && !onlyRequest) || state.pending || requestHeld();
    // One orange at a time: while the agent needs a sign-in (the head's Sign in is it) or a card in the thread asks (its action is it),
    // Send is quiet. A wall tile keeps its own button.
    if (v2) form.querySelector("button").classList.toggle("primary", !needsSignIn(a) && !opts.asks?.items?.some((/** @type {any} */ x) => !x.done));
    // Home's "Ask your team" arrives to be sent: once this agent can take a message and no earlier message is still on its way (it then
    // waits for that one, so it's never dropped), the asked words go through the same send as the Send button (its bubble, Sending…, then
    // Sent or why not), once. Only while the box still holds exactly those words: an edit (here, or in another tab) is the person's own and
    // waits for their Send. An ask whose box held the person's own words is never sent (kept).
    if (arrival && readSettled && !form.text.disabled && !(arrival.send && state.pending)) {
      const words = form.text.value.trim(), go = arrival.send === true && !arrival.kept && words === String(arrival.words ?? "").trim();
      arrival = null; focusEnd(form.text);
      // On a machine this Studio can't type into, the box only sends as a request: the ask goes the way Send would take it.
      if (go && words) { if (onlyRequest) form.requestSubmit?.(); else send(words, true); }
    }
    out.textContent = state.status;
    if (state.statusLink) { const l = document.createElement("a"); l.className = "lnk"; l.href = ctx.href({ agent: a.id, tab: "term" }); l.textContent = "Open its terminal →"; out.append(" ", l); }
    // Unstick it from here: while it's waiting on a choice, Esc, 1-4 and Interrupt go to its terminal through
    // Type's own socket, so a person on a phone can clear a menu without the terminal. Only where this Studio can type into it.
    // Not again right after a press (state.unstickAt): the read that follows decides whether a choice is still waiting.
    const justPressed = state.unstickAt && Date.now() - state.unstickAt < UNSTICK_QUIET_MS;
    if ((state.statusLink || waitingOnChoice(a)) && !justPressed && a.capabilities?.terminal && !opts.noUnstick) {
      const row = unstickRow(a, ctx, (words) => { state.status = words; state.statusLink = false; out.firstChild && (out.firstChild.textContent = words); }, () => { state.unstickAt = Date.now(); row.remove(); }, state, () => { if (!signal.aborted) controls(); });
      out.append(row);
    }
  };
  const toFile = (f) => ctx.href({ agent: a.id, tab: "conv", ...(about?.folder ? { folder: `${about.folder.root}:${about.folder.path}`, kind: about.kind, title: about.title } : about ? { about: about.item } : {}), peek: { file: f } });
  // Under Claude's own "Not logged in · Please run /login" (the WHOLE message, isNotSignedInBanner), Studio
  // points to Studio's own sign-in, not a terminal command.
  // Only while Accounts doesn't read Claude as signed in: the message stays in the Conversation after a sign-in.
  let claudeNow = false; signinCurrentOf(ctx, signal).then((cur) => { claudeNow = signedInNow(cur, "claude"); if (claudeNow) cv.querySelectorAll("[data-signin-hint]").forEach((n) => n.remove()); });
  // A sign-in anywhere (another tab, focus, back to this page): asked again, so the line goes without a reload.
  if (a.app === "claude-code") onSigninAnywhere(signal, () => { Promise.resolve(ctx.api("/api/signin", { signal, fresh: true })).then((j) => {
    if (signal.aborted || !signedInNow(j?.current, "claude")) return; claudeNow = true; cv.querySelectorAll("[data-signin-hint]").forEach((n) => n.remove()); }, () => {}); });
  // The banner's own line already says Claude wasn't signed in (bannerWords), so the hint is the way to Sign-ins alone, and only under the
  // newest banner turn: three failed turns read three plain lines and one link, never six lines saying the same.
  let lastBanner = null;
  const signinHint = (m) => !claudeNow && m === lastBanner && a.app === "claude-code" && m.from === "agent" && isNotSignedInBanner(m.text)
    ? html`<p class="sub" data-signin-hint style="margin:4px 0 0"><a class="lnk" href="/accounts">${SIGNIN_HINT.link}</a></p>` : nothing;
  // Each message's Markdown is rendered once per conversation view and kept, so a 2-second read that adds one row renders one.
  const md = new Map(), links = new Map();
  const aboutLink = (m) => m.about?.kind === "slice" || m.about?.kind === "release"
    ? (m.about.file ? html`<a class="about" href=${ctx.href({ file: m.about.file })}>About proposed ${m.about.kind}: ${oneLine(m.about.title) || `a ${m.about.kind}`}</a>` : html`<span class="about">About proposed ${m.about.kind}: ${oneLine(m.about.title) || `a ${m.about.kind}`}</span>`)
    : m.about ? html`<a class="about" href=${ctx.href({ item: m.about.item })}>About ${m.about.ref ? m.about.ref : html`<span class="gi" aria-hidden="true">▭</span> ${oneLine(m.about.title) || "an item"}`}</a>` : nothing;
  const body = (m) => bannerWords(a.app, m) ? html`<span class="sub" data-banner>${bannerWords(a.app, m)}</span>`
    : m.from === "other"
    ? html`<span style="white-space:pre-wrap">${m.text}</span>${m.original ? html`<details class="orig"><summary>Show details</summary><pre>${m.original}</pre></details>` : nothing}`
    : md.get(`${m.from}|${m.text}`) == null ? html`<span style="white-space:pre-wrap">${m.text}</span>` : trusted(md.get(`${m.from}|${m.text}`));
  // Each message's Markdown, rendered behind the painted thread, three at a time; the thread redraws as they finish. A render that fails
  // stays plain text (null) and isn't tried again in this view.
  const filling = new Set(); let repaint = /** @type {any} */ (null);
  const fillMarkdown = (/** @type {any[]} */ messages) => {
    const todo = messages.filter((m) => m.from !== "other" && !md.has(`${m.from}|${m.text}`) && !filling.has(`${m.from}|${m.text}`));
    if (!todo.length) return;
    for (const m of todo) filling.add(`${m.from}|${m.text}`);
    let i = 0;
    const work = async () => {
      while (i < todo.length && !signal.aborted) {
        const m = todo[i++], k = `${m.from}|${m.text}`;
        const out = await markdown(m.text, { ctx, signal, cache: links, breaks: true, toFile, seat: a.seat ?? a.id, pathLinks: api.pathLinks, localFiles: api.localFiles, appLinks: api.appLinks }).catch(() => null);
        filling.delete(k);
        if (signal.aborted) return;
        md.set(k, out);
        repaint ??= setTimeout(() => { repaint = null; if (!signal.aborted) draw({ local: true }); }, 40);
      }
    };
    for (let n = 0; n < Math.min(3, todo.length); n++) work();
  };
  // The conversation read, within CONV_READ_MS: one that never answers says so, and the next poll reads again (it used to hold the
  // tab at "Loading the conversation…", and the first read is waited on before the polls start).
  // The limit also cancels the request, so a hung server doesn't keep one open read per poll (a browser has ~6 connections per host).
  const readConversation = async () => { const { signal: within, late, done } = limited(signal, CONV_READ_MS);
    const r = await Promise.race([api.read({ signal: within }), late]);
    return done() ? { ok: false, why: CONV_SLOW } : r; };
  // A long reply from the agent collapses to its first lines with 'Show all <n> lines'. The clamp is a static
  // attribute, so a redraw of the kept row never collapses what the person opened.
  const lines = (m) => (m.from === "agent" && typeof m.text === "string" ? m.text.split("\n").length : 0);
  const showAll = (e) => { const b = /** @type {HTMLElement} */ (e.currentTarget), bub = b.previousElementSibling; if (bub instanceof HTMLElement) { bub.style.maxHeight = "none"; bub.style.overflow = "visible"; } b.remove(); };
  // Your own messages are right bubbles with no visible label (another person's carry their name); the agent's read "<name> · <time>", then
  // plain text; a delivery from someone else keeps "From <sender>". The time is on every message (your own: on hover).
  const time = (m) => (m.at ? (opts.relTimes ? ago2(m.at) : when(m.at)) : "");
  // Where the look has no name, a screen reader still gets one, by the wall's rule: "You" only for a marked own send.
  const unseenLabel = (m, t) => html`<span class="vh">${chatLabel(m, a.name, `To ${a.name}`) + (m.at ? `, ${t}` : "")}</span>`;
  const label = (m, t) => !v2 ? html`<span class="lab${opts.relTimes ? " lab2" : ""}">${chatLabel(m, a.name, `To ${a.name}`)}${m.at ? " · " + t : ""}</span>`
    : m.from === "me" ? (m.byName ? html`<span class="v2a-lab">${m.byName}${m.at ? ` · ${t}` : ""}</span>` : unseenLabel(m, t))
    // The agent's own messages carry its mark beside its name (they had no face); a run of them within ten minutes
    // reads under one name (cont), each still with its time on hover.
    : cont.has(m) ? unseenLabel(m, t)
    : html`<span class="v2a-lab">${v2 && m.from === "agent" ? html`<span class="v2a-av" aria-hidden="true">${pi(a.app)}</span>` : nothing}<b>${m.from === "other" ? chatLabel(m, a.name) : a.name}</b>${m.at ? ` · ${t}` : ""}</span>`;
  /** Messages that continue the one before: the same agent, within ten minutes, no day line or card between. */
  let cont = new WeakSet();
  // t: its time, formatted once here (slow) for both its name and its hover.
  const said = (m, t) => html`<div class="msg ${m.from === "me" ? "me" : ""} ${m.from === "other" ? "other" : ""} ${v2 && m.from === "agent" ? "v2a-said-by" : ""}${cont.has(m) ? " v2a-cont" : ""}" title=${(v2 && m.from === "me" || cont.has(m)) && m.at ? t : nothing}>${label(m, t)}${aboutLink(m)}${
    lines(m) > LONG_LINES ? html`<div class="bub" data-long style="max-height:22em;overflow:hidden">${body(m)}</div><button class="or-link" type="button" data-show-all @click=${showAll}>${SHOW_ALL(lines(m))}</button>` : html`<div class="bub">${body(m)}</div>`}${signinHint(m)}</div>`;
  // An OpenRig event (a Core nudge about the agent's own work): one muted line that names OpenRig itself, no sender label. What Core
  // actually sent stays one click away behind it, so a line can never hide words.
  const eventLine = (m) => html`${m.text}${m.at ? ` · ${time(m)}` : ""}`;
  const row = (m) => m.event ? html`<div class="msg other event" data-event>${m.original ? html`<details class="orig"><summary class="sub">${eventLine(m)}</summary><pre>${m.original}</pre></details>` : html`<span class="sub">${eventLine(m)}</span>`}</div>`
    : said(m, time(m));
  // The asks this agent has open with you sit in the thread where they came up (an ask with no time: at the end). A day line ("Today",
  // "Yesterday", "3 Dec") starts each day.
  const asks = opts.asks ?? null;
  if (asks) { asks.onChange = () => { if (!signal.aborted) draw({ local: true }); }; }
  // The person's own words while the record doesn't have them yet: dimmed, as text (never Markdown: it's theirs, unrendered until the
  // record's copy arrives), last in the thread.
  const echoTpl = (isLate) => state.echoes.map((e) => e.phase === "failed"
    // Refused: the message stays where it was written, with why and Retry (it never went, so Retry can't send it twice).
    ? html`<div class="msg me" data-pending data-failed><span class="lab">${chatLabel({ from: "me", by: "you" }, a.name)} · ${ECHO_WORDS.failed}</span><div class="bub"><span style="white-space:pre-wrap">${e.text}</span></div><span class="sub" role="alert" data-pending-failed>${e.why ? html`${e.why} ` : nothing}<button class="or-link" type="button" data-resend=${e.id}>${canSend ? ECHO_WORDS.retry : opts.request ? ECHO_WORDS.asRequest : ECHO_WORDS.backToBox}</button></span></div>`
    : html`<div class="msg me" data-pending style="opacity:.6"><span class="lab">${chatLabel({ from: "me", by: "you" }, a.name)} · ${ECHO_WORDS[e.phase]}</span><div class="bub"><span style="white-space:pre-wrap">${e.text}</span></div>${isLate(e) ? html`<span class="sub" data-pending-late>${e.phase === "unconfirmed" && api.oneDelivery === false ? ECHO_WORDS.lateTwice : ECHO_WORDS.late}${e.phase === "unconfirmed" ? html` <button class="or-link" type="button" data-resend=${e.id}>${api.oneDelivery === false ? ECHO_WORDS.againAnyway : ECHO_WORDS.again}</button>` : nothing}</span>` : nothing}</div>`);
  // The conversation couldn't be read yet: the line says so, and a message sent meanwhile still shows under it, Sending…,
  // then Not sent with Retry, so its words are never lost with the box cleared.
  let unread = false;
  const unreadView = () => render(html`<p class="muted small" data-conv-unread>The conversation isn't available just now.</p>${echoTpl(() => false)}`, cv);
  // Not read yet: still loading, with a message sent meanwhile under it (Sending…), so its words show while the box is cleared.
  const loadingView = () => render(html`${opts.seedHtml ? trusted(opts.seedHtml) : trusted(waiting(api.reading ?? `Reading ${a.name}'s conversation…`))}${echoTpl(() => false)}`, cv);
  // local: repaint from the last read (the pending bubble at Send), with no daemon read (client side only).
  // Conversation continuity: above the thread, where Core reports this agent started a new session, the earlier session (folded,
  // its own list: the send matching below never sees it) and the boundary line. Read once per open; an older Core shows nothing new.
  // Read fresh: this view is live (no shell redraw), so a cached answer from an earlier open would stay (a restart since then unshown).
  const earlierEl = /** @type {HTMLElement | null} */ (root.querySelector("#earlier"));
  if (earlierEl) (async function readSessions() {
    const s = await Promise.resolve(api.sessions({ signal, fresh: true })).catch(() => null);
    if (signal.aborted) return;
    // A sessions read that fails is said, with Try again, never silence; an older Core (supported: false) shows nothing new.
    if (!s || s.ok === false) { render(html`<p class="sub" role="status" data-earlier-cant>${SESSION_WORDS.cant(a.name)} <button class="or-link" type="button" @click=${() => { render(nothing, earlierEl); readSessions(); }}>${SESSION_WORDS.again}</button></p>`, earlierEl); return; }
    // Earlier sessions show whenever Core lists them (also after a resume, e.g. one that came back in an older conversation); the
    // boundary line itself follows Core's facts, and a resume adds none.
    if (s.supported !== true || !Array.isArray(s.earlier) || !s.earlier.length) return;
    const prev = s.earlier[0], line = boundaryWords(a.name, s.current, whenWords(s.current?.startedAt)), until = prev.endedAtDerived === true ? "" : whenWords(prev.endedAt ?? s.current?.startedAt);
    /** @type {any[] | null} */ let got = null; let open = false, err = "", retry = false;
    // A fresh start (no resume) that left the person's last message unanswered says so, and "Ask <agent>
    // again" puts those words in the composer. Nothing is sent until they press Send, so nothing is sent twice. Gone once anything is sent.
    let again = "";
    const findAgain = async () => {
      if (!line || s.current?.continuity === "resumed" || !canSend) return;
      const r = await Promise.resolve(api.earlier(prev.id, { signal })).catch(() => null);
      const text = r?.ok === true ? lastUnanswered(r.messages) : "";
      if (!text || signal.aborted || shown.some((m) => m?.from === "me")) return;
      again = text; paint();
    };
    // Never over the person's own draft ("your draft is kept"): words already there stay, and the earlier message goes
    // after them, once.
    const askAgain = () => {
      if (!form?.text) return;
      const next = withAskAgain(form.text.value, again);
      form.text.value = next; drafts.set(draftKey, next); opts.onDraft?.(next); again = ""; paint(); form.text.focus?.();
    };
    const load = async () => {
      err = ""; got = null; paint();
      const r = await Promise.resolve(api.earlier(prev.id, { signal })).catch(() => null);
      if (signal.aborted) return;
      // The bubble's body is the markdown cache (body()), which draw() fills only for the current thread, so the
      // earlier session's agent replies drew empty. Fill it for these too before they paint (same rendering as the thread).
      if (r?.ok === true && Array.isArray(r.messages)) {
        for (const m of r.messages) {
          if (m.from === "other" || md.has(`${m.from}|${m.text}`)) continue;
          md.set(`${m.from}|${m.text}`, await markdown(m.text, { ctx, signal, cache: links, breaks: true, toFile, seat: a.seat ?? a.id, pathLinks: api.pathLinks, localFiles: api.localFiles, appLinks: api.appLinks }));
          if (signal.aborted) return;
        }
        got = r.messages;
      }
      // "just now" with no way to read again stranded the person when the record came back (a file moved aside and
      // put back: Core said gone/unreadable, then readable again). the line always has [Try again]; a read that fails again says so.
      // Core's code decides: a refusal a retry can't change (not this agent's session, a different record, ...) has no Try again.
      // Gone, record_unreadable, a relay that didn't answer, or no code keep it (a record moved aside and put back reads again).
      else if (typeof r?.error === "string" && EARLIER_FOR_GOOD.has(r.error)) { err = SESSION_WORDS.cantOpen(a.name); retry = false; }
      // Gone (Core's record_gone, or gone on an older relay): its own words, never "just now"; Try again stays for a record put back.
      else if (r?.gone === true || r?.error === "record_gone") { err = SESSION_WORDS.gone(a.name); retry = true; }
      else { err = SESSION_WORDS.cant(a.name); retry = r?.supported !== false; }
      paint();
    };
    const toggle = () => { open = !open; if (open && !got && !err) load(); else paint(); };
    // What Core said about the earlier record when the list was read: gone (readable false) is said under the fold as a note; can't tell
    // (null) says nothing. Show still asks Core each time (a record moved aside and put back reads again).
    const note = prev.readable === false ? SESSION_WORDS.gone(a.name) : "";
    const paint = () => render(html`<div class="v2a-earlier-h" data-earlier><span class="sub">${SESSION_WORDS.earlier(until)}</span> <button class="or-link" type="button" data-earlier-toggle aria-expanded=${open ? "true" : "false"} aria-label=${open ? SESSION_WORDS.hideEarlier : SESSION_WORDS.showEarlier} @click=${toggle}>${open ? SESSION_WORDS.hide : SESSION_WORDS.show}</button></div>${
      note && !open ? html`<p class="sub" role="status" data-earlier-said>${note}</p>` : nothing}${
      !open ? nothing : err ? html`<p class="sub" role="status" data-earlier-cant>${err}${retry ? html` <button class="or-link" type="button" @click=${load}>${SESSION_WORDS.again}</button>` : nothing}</p>`
        : got ? html`<div class="v2a-earlier-msgs" data-earlier-msgs>${got.map(row)}</div>` : trusted(waiting(`Reading ${a.name}'s earlier conversation…`))}${
      line ? html`<p class="v2a-day v2a-boundary" role="separator" data-session-boundary>${line}</p>` : nothing}${
      again && !shown.some((m) => m?.from === "me") ? html`<p class="sub" role="status" data-ask-again>${ASK_AGAIN.why(a.name)} <button class="or-link" type="button" @click=${askAgain}>${ASK_AGAIN.go(a.name)}</button></p>` : nothing}`, earlierEl);
    paint(); findAgain();
  })();
  const draw = async ({ local = false } = {}) => {
    // A local repaint stays outside the read generation: counting it dropped a read already on its way, the first one included, with its
    // word on whether the agent takes messages (CodeRabbit J228S on #5767). Only a newer read makes an older one stale.
    const thisDraw = local ? drawId : ++drawId;
    if (local && previous === null) { if (unread) unreadView(); else loadingView(); return; }   // nothing read yet: the first read paints the thread
    const r = local ? { messages: shown, canSend } : await readConversation(); if (signal.aborted || (!local && thisDraw !== drawId)) return;
    // Only a read that says yes or no decides; one that can't tell (another machine's typing check unanswered) leaves Send as it is.
    if (r.ok !== false && typeof r.canSend === "boolean") canSend = r.canSend;
    if (!local) readSettled = true;
    if (!local) {
    // box-chat's can't-confirm answer (terminal:true) is already a whole sentence, so no prefix, and it points at the agent's
    // Terminal, where its work shows. The link only where the agent HAS a Terminal tab (tabsFor); otherwise the sentence alone.
    render(r.ok === false && r.terminal === true
      ? html`${r.why}${a.capabilities?.terminal ? html` <a class="lnk" href=${ctx.href({ agent: a.id, tab: "term" })}>Terminal →</a>` : nothing}`
      : (r.ok === false ? `The conversation couldn't be read: ${r.why}` : r.why || ""), readStatus);
    }
    controls();
    if (r.ok === false) { if (previous === null && !opts.seedHtml) { unread = true; unreadView(); } return; }
    unread = false;
    const messages = r.messages ?? [];
    // Only a read that's at least as long as the last one can have slid (a full window keeps its length); a short or
    // empty answer isn't a slide, or its old copy coming back would read as the bubble's arrival.
    const mayHaveSlid = messages.length > 0 && messages.length >= shown.length;
    shown = messages;
    // The record's copy stands in for a bubble (each waits for its own copy: see before, at send).
    const slid = mayHaveSlid ? state.echoes.filter((e) => echoSlide(messages, e)).length : 0;
    const had = state.echoes.length; state.echoes = state.echoes.filter((e) => !echoArrived(messages, e) && !(e.durable && e.phase === "unconfirmed" && Date.now() - e.at >= UNCONFIRMED_MAX_MS));
    if (slid || state.echoes.length !== had) keepUnconfirmed();
    const lateMs = opts.echoLateMs ?? ECHO_LATE_MS;   // echoLateMs: the browser harness's short clock
    const isLate = (e) => Date.now() - e.at >= lateMs;
    const ready = messages.reduce((n, m) => n + (m.from !== "other" && md.has(`${m.from}|${m.text}`) ? 1 : 0), 0);
    const next = JSON.stringify([canSend, messages, state.echoes.map((e) => `${e.phase}|${isLate(e)}`), asks?.version ?? 0, ready, workingSign({ messages, echoes: state.echoes, a })]);
    if (next === previous) return;
    // The thread paints now: a message whose Markdown isn't rendered yet shows as plain text, and is redrawn when it is (fillMarkdown).
    // Rendering waits on each link's check, and the whole thread used to wait for every message's.
    fillMarkdown(messages);
    // Follow the newest message only when the reader was already at the end (or just sent); otherwise the rows change in place and
    // their scroll position simply holds.
    const follow = followEnd(cv, previous === null || state.followSent === true);
    lastBanner = messages.findLast((m) => bannerWords(a.app, m)) ?? null;
    const keys = messageKeys(messages);
    // A lead's conversation used to open on a stack of OpenRig maintenance notices. They fold (foldEntries);
    // opened, each reads as before.
    const lead = startupRun(messages);
    const entries = lead ? [{ key: `started:${keys[0]}`, started: messages.slice(0, lead) }, ...foldEntries(messages.slice(lead), keys.slice(lead))] : foldEntries(messages, keys);
    const flow = v2 ? threadFlow(entries, asks?.items ?? []) : entries;
    cont = new WeakSet();
    if (v2) for (let i = 1; i < flow.length; i++) { const p = flow[i - 1]?.m, m = flow[i]?.m;
      if (p && m && p.from === "agent" && m.from === "agent" && !p.event && !m.event && Date.parse(m.at ?? "") - Date.parse(p.at ?? "") <= 10 * 60_000 && Date.parse(m.at ?? "") >= Date.parse(p.at ?? "")) cont.add(m); }
    const stuckFold = (run) => { const last = run.at(-1);
      return html`<div class="msg other" data-stuck-checks=${run.length}><details class="orig"><summary>${stuckWorkWords(run.length)}${last.at ? " · " + (opts.relTimes ? ago2(last.at) : when(last.at)) : ""}</summary>${run.map((n) => html`<div class="bub">${body(n)}</div>`)}</details></div>`; };
    // A guidance fold: the notices, then the lead's own reply to them (as its usual row), all behind one quiet line, muted like an
    // OpenRig event (the team's housekeeping, not the person's conversation). It still opens: the lead's replies stay readable.
    const guidanceEntry = (e) => { const last = e.replies?.at(-1) ?? e.guidance.at(-1);
      return html`<div class="msg other event" data-guidance=${e.guidance.length} data-guidance-replies=${e.replies?.length ?? nothing}><details class="orig"><summary class="sub">${e.instructions ? instructionsWords(a.name) : guidanceWords(e.by, a.name)}${last.at ? " · " + (opts.relTimes ? ago2(last.at) : when(last.at)) : ""}</summary>${(e.order ?? [...e.guidance, ...(e.replies ?? [])]).map((n) => (e.guidance.includes(n) ? html`<div class="bub">${body(n)}</div>` : row(n)))}</details></div>`; };
    // A seat's start: one muted line, its time the first message's; opened, each message reads as its usual row.
    const startedEntry = (e) => html`<div class="msg other event" data-started=${e.started.length}><details class="orig"><summary class="sub">${STARTED_WORDS.started(e.started[0]?.at ? when(e.started[0].at) : "")}</summary>${e.started.map((m) => row(m))}</details></div>`;
    const fold = (run, replies = []) => { const last = replies.at(-1) ?? run.at(-1);
      return html`<div class="msg other" data-sys-notes=${run.length}><details class="orig"><summary>${run.length} ${run.length === 1 ? "notice" : "notices"} from OpenRig${last.at ? " · " + (opts.relTimes ? ago2(last.at) : when(last.at)) : ""}</summary>${run.map((n) => html`<div class="bub">${body(n)}</div>`)}${replies.map(row)}</details></div>`; };
    const echo = echoTpl(isLate);
    const working = workingSign({ messages, echoes: state.echoes, a }) ? html`<div class="msg other" data-working aria-live="polite"><div class="bub muted">${ECHO_WORDS.working(a.name)}</div></div>` : nothing;
    const entry = (e) => (e.day ? html`<p class="v2a-day" role="separator">${e.day}</p>` : e.ask ? asks?.card(e.ask) : e.stuck ? stuckFold(e.stuck) : e.started ? startedEntry(e) : e.guidance ? guidanceEntry(e) : e.run ? fold(e.run, e.replies) : row(e.m));
    const hello = helloShows({ a, lead: ctx.lead, canSend, messages, echoes: state.echoes })
      ? html`<div class="v2-panel" data-say-hello-card style="margin-bottom:12px"><p>${HELLO.lede(a.name, hereName(ctx) || "this machine")}</p><div class="or-acts"><button class=${needsSignIn(a) ? "btn sm" : "btn pri sm"} type="button" data-say-hello>${HELLO.button}</button></div></div>` : nothing;
    render(messages.length || state.echoes.length || flow.some((e) => e.ask) ? html`${hello}${repeat(flow, (e) => e.key, entry)}${echo}${working}` : html`${hello}${hello === nothing ? html`<p class="muted small">No conversation with ${a.name} yet.</p>` : nothing}`, cv);
    previous = next;
    follow?.();
    state.followSent = false;
  };
  // One send, from the box or from the bubble's 'Send again' (an unconfirmed send clears the box like a confirmed one; the
  // dimmed bubble carries the words, and offers Send again once it's late, so nothing has to stay in the box to be sent again).
  const send = async (text, fromBox, again = null) => {
    if (!canSend || state.pending || !text) return;
    const sentDraft = fromBox ? form.text.value : null;
    // A Retry of a refused message sends it again as itself (the same bubble), from the start.
    if (again?.phase === "failed") { again.why = ""; }
    const clearBox = () => {
      if (!fromBox) return;
      if (drafts.get(draftKey, "") === sentDraft) { drafts.set(draftKey, ""); opts.onDraft?.(""); }
      if (!signal.aborted && form.text.value === sentDraft) form.text.value = "";
    };
    // Sending is an explicit request to see this new message, even after reading older replies.
    // Keep that intent until the first changed read; an unchanged delivery read must not consume it.
    state.followSent = true;
    state.pending = true; state.status = "Sending…"; state.statusLink = false; controls();
    // Each bubble waits for its own copy: the record's matches now, plus the bubbles still waiting with the same words.
    const echo = again ?? { id: ++echoIds, text, before: echoCount(shown, text) + state.echoes.filter((e) => e.text === text).length };
    const wasFailed = again?.phase === "failed";
    Object.assign(echo, { at: Date.now(), phase: "sending" }); if (!again) state.echoes.push(echo);
    // A kept refused message stops being kept while its Retry is on its way: a reload then can't offer Retry for words that may have landed.
    if (wasFailed) keepUnconfirmed();
    // The box clears now, with the bubble (a chat app's way): the words are in the thread, and the box is free for the next message. A send
    // that's refused keeps its bubble with Retry, so nothing written is lost.
    clearBox();
    if (!signal.aborted) await draw({ local: true });   // the bubble shows now, before the send answers
    const s = await api.send({ text, about });
    state.pending = false;
    echo.phase = "sent";
    const drop = () => { state.echoes = state.echoes.filter((e) => e !== echo); };
    if (s.unknown || s.ok === false && (s.status === 0 || s.status >= 500) || s.ok !== false && typeof s.delivered !== "boolean") {
      // Not confirmed either way. The words used to stay in the box under 'Sent.', so the next message was typed after them and
      // both went out as one. Now the box clears; the bubble says 'Not confirmed yet', then the late line with Send again, and its words
      // are kept until the record has them.
      echo.phase = "unconfirmed"; echo.durable = true;
      clearBox(); opts.onSent?.(); state.status = "";
    } else if (s.ok === false && s.waiting) {
      // The seat is waiting on a choice in its own terminal; say where to answer it. Not sent: the bubble stays, marked Not sent with Retry
      // (a Send again of an unconfirmed one stays unconfirmed: an earlier send may have landed).
      if (again && again.phase !== "failed" && again.durable) echo.phase = "unconfirmed"; else { echo.phase = "failed"; echo.why = `${a.name} is waiting on a choice in its terminal. Answer it there, then retry.`; }
      state.followSent = false; state.status = `Not sent: ${a.name} is waiting on a choice in its terminal. Answer it there, then send again.`; state.statusLink = !!a.capabilities?.terminal;
    } else if (s.ok === false) {
      if (again && again.phase !== "failed" && again.durable) echo.phase = "unconfirmed";
      else { echo.phase = "failed"; echo.why = `${a.name} couldn't take your message.${s.why ? " " + String(s.why).replace(/[.\s]+$/, "") + "." : ""}`; }
      state.followSent = false; state.status = ""; }
    else {
      clearBox(); opts.onSent?.();
      state.status = s.delivered ? `Sent to ${a.name}.` : `Handed to ${a.name}'s terminal.`;
    }
    keepUnconfirmed();
    if (!signal.aborted) { controls(); await draw(); }
  };
  // Ticked "Send as a queue request" (another machine's agent): the words go as a tracked request (its answer shows in Work), not
  // into the conversation. A send that isn't confirmed says so and keeps the words.
  const asRequest = /** @type {HTMLInputElement | null} */ (form.querySelector("[data-as-request]"));
  const sendRequest = async (/** @type {string} */ text) => {
    if (!text || !opts.request) return;
    // Conversation reads repaint the status too: keep a request's answer in the same state as ordinary sends.
    const say = (/** @type {string} */ words) => { state.status = words; state.statusLink = false; out.textContent = words; };
    if (requestHeld()) return;
    // On its way: held in the store, not just on this button, so a conversation read's repaint (controls) keeps Send off, and so does a
    // return to the page before the answer comes.
    // Each request's hold names it (id), so an older one settling late never touches a newer one's hold or status (CodeRabbit 5031633576).
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    drafts.set(requestKey, { id, words: text, state: "pending", at: Date.now() }); say(CWORDS.requestSending); controls();
    const r = await opts.request.send(text).catch(() => null);
    const held = drafts.get(requestKey, ""), mine = !!held && typeof held === "object" && held.id === id;
    // The outcome is kept even when the person has left (the store outlives the page): an unconfirmed request may have arrived, so its words
    // stay held until they're edited (as Work's Ask did); any other outcome lets go. A sent request clears only the words it sent: anything
    // typed while it was on its way stays.
    if (mine) drafts.set(requestKey, r?.unknown ? { id, words: text, state: "unknown" } : "");
    if (r?.ok && String(drafts.get(draftKey, "") ?? "").trim() === text) { drafts.set(draftKey, ""); if (!signal.aborted) opts.onDraft?.(""); }
    // Its outcome's words go into the conversation's shared status even when the view has closed (a return draws them, never a stale
    // "Sending…"; CodeRabbit 5031633585, 4992060117); only the page's own nodes wait for an open view.
    const words = r?.unknown ? (r.why || CWORDS.requestFailed) : r?.ok ? CWORDS.requestSent(a.name) : (r?.why || CWORDS.requestFailed);
    if (mine) { state.status = words; state.statusLink = false; }
    // Its outcome goes back to the caller even when the view has closed: an accepted request still clears the failed bubble it came from,
    // so a return can't offer the same words again.
    if (signal.aborted) return r;
    if (r?.ok && asRequest && !asRequest.disabled) asRequest.checked = false;
    if (mine) out.textContent = words;
    controls();
    return r;
  };
  form.onsubmit = (e) => { e.preventDefault(); const t = form.text.value.trim(); if (asRequest?.checked) { void sendRequest(t); return; } send(t, true); };
  // Enter sends, Shift+Enter starts a new line (a chat box's keys); never while an input method is composing.
  if (v2) form.text.addEventListener("keydown", (/** @type {KeyboardEvent} */ e) => {
    if (e.key !== "Enter" || e.shiftKey || e.isComposing || e.altKey) return;
    e.preventDefault(); const b = /** @type {HTMLButtonElement | null} */ (form.querySelector("button[type=submit]")); if (b && !b.disabled) form.requestSubmit(); }, { signal });
  cv.addEventListener("click", (e) => {
    if (/** @type {HTMLElement} */ (e.target)?.closest?.("[data-say-hello]")) { send(HELLO.text(a.name), false); return; }
    const b = /** @type {HTMLElement} */ (e.target)?.closest?.("[data-resend]");
    // By the bubble's own id, never its place in the list (which a read can change under the click).
    const echo = b ? state.echoes.find((x) => String(x.id) === b.getAttribute("data-resend")) : null;
    // A message refused before the read said the agent takes only requests: its button sends those words as one request (gone from the
    // thread once it went), or, with no request route, puts them back in the box after anything typed since. Never sent again by itself.
    if (echo?.phase === "failed" && !canSend) {
      const leave = () => { state.echoes = state.echoes.filter((x) => x !== echo); keepUnconfirmed(); if (!signal.aborted) void draw({ local: true }); };
      if (opts.request) void sendRequest(echo.text).then((r) => { if (r?.ok) leave(); });
      else { const typed = form.text.value.trimEnd(); form.text.value = typed ? `${typed}\n\n${echo.text}` : echo.text; form.text.dispatchEvent(new Event("input")); leave(); form.text.focus(); }
      return;
    }
    if (echo?.phase === "unconfirmed" || echo?.phase === "failed") send(echo.text, false, echo);
  });
  controls();   // the composer is usable while the first read is still loading
  await draw();
  // The 2-second full read cost the home daemon ~6.5 points of CPU per open page, so:
  // every 2 s it asks only whether the conversation moved (the Wall's cheap change cursor, one id), reads the whole conversation only when
  // it did, and once every CONV_FULL_MS anyway (anything the cursor doesn't see); nothing while the page is hidden. Where no cursor can be
  // read, it reads as before.
  // Where no cursor can be read (Core's generation record failed or missed the host's budget), the
  // host's /latest has already done a full read of its own, so drawing too was two full reads per tick. The first such answer turns this
  // page back to the old single read (CONV_PLAIN_MS, the old clock) for as long as it's open, and asks /latest no more: one read per tick.
  let cursor = "", lastFull = Date.now(), plain = !api.latest;
  const poll = async () => {
    if (signal.aborted) return;
    if (document.visibilityState === "visible") {
      if (plain) await draw();
      else {
        const r = await Promise.resolve(api.latest?.(cursor, { signal })).catch(() => null);
        if (signal.aborted) return;
        const c = (Array.isArray(r?.agents) ? r.agents.find((x) => x?.id === a.id) : null)?.chat;
        const usable = typeof c?.cursor === "string" && c.cursor && !c.unavailable && c.transient !== true;
        if (!usable) { plain = true; await draw(); }   // once per page: from here on, one read per tick
        else if (c.cursor !== cursor || Date.now() - lastFull >= CONV_FULL_MS) { cursor = c.cursor; lastFull = Date.now(); await draw(); }
      }
    }
    if (!signal.aborted) timer = setTimeout(poll, plain ? api.plainMs ?? CONV_PLAIN_MS : 2000);
  };
  let timer; if (!signal.aborted) timer = setTimeout(poll, 2000);
  signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
}

// xterm.js (vendored, web/shell/vendor/xterm), loaded once, only when a Terminal is opened.
let xtermReady = null;
function loadXterm() {
  return xtermReady ??= new Promise((ok, no) => {
    const css = document.createElement("link"); css.rel = "stylesheet"; css.href = "/shell/vendor/xterm/xterm.css"; document.head.append(css);
    const js = document.createElement("script"); js.src = "/shell/vendor/xterm/xterm.js"; js.onload = () => ok(globalThis.Terminal); js.onerror = () => { xtermReady = null; no(new Error("The terminal view couldn't load.")); }; document.head.append(js);
  });
}
// xterm's WebGL renderer (vendored beside it), loaded once, only for the Terminal tab's one focused terminal: tiles and walls stay on the
// DOM renderer (a page can only hold so many WebGL contexts). Resolves to the addon's class, or null when it can't load.
let webglReady = null;
function loadWebgl() {
  return webglReady ??= new Promise((ok) => {
    const js = document.createElement("script"); js.src = "/shell/vendor/xterm/addon-webgl.js";
    js.onload = () => ok(globalThis.WebglAddon?.WebglAddon ?? null); js.onerror = () => { webglReady = null; ok(null); }; document.head.append(js);
  });
}
// xterm's link detection (vendored beside it), loaded once, for the Terminal tab: ./term-links.mjs says which click opens a link.
// Resolves to the addon's class, or null when it can't load (the terminal works the same, links just don't open).
let linksReady = null;
function loadLinks() {
  return linksReady ??= new Promise((ok) => {
    const js = document.createElement("script"); js.src = "/shell/vendor/xterm/addon-web-links.js";
    js.onload = () => ok(globalThis.WebLinksAddon?.WebLinksAddon ?? null); js.onerror = () => { linksReady = null; ok(null); }; document.head.append(js);
  });
}
/** Draws `term` with WebGL where the browser can, and keeps the DOM renderer where it can't: no WebGL2, the addon failing to load, or
 *  the person's choice (store "termRenderer": "dom"). A lost context (a phone that backgrounded the page, a GPU reset) drops back to the
 *  DOM renderer by itself: the addon is disposed and xterm redraws with its own. `then` runs after a switch either way (the fit measures
 *  again). @param {any} term @param {any} store @param {AbortSignal} signal @param {() => void} then */
export async function useWebgl(term, store, signal, then) {
  if (store?.get?.("termRenderer", "") === "dom") return false;
  try { if (!document.createElement("canvas").getContext("webgl2")) return false; } catch { return false; }
  const Addon = await loadWebgl();
  if (!Addon || signal.aborted) return false;
  try {
    const gl = new Addon();
    // The browser's own event, at once: the addon waits about 3 s for the context to come back first, and the canvas is a white box with a
    // broken-image icon meanwhile (an iPhone coming back from the background).
    let gone = false;
    const drop = () => { if (gone) return; gone = true; try { gl.dispose(); } catch { /* already gone */ } then(); };
    gl.onContextLoss(drop);
    term.loadAddon(gl);
    term.element?.addEventListener("webglcontextlost", drop, { capture: true, once: true, signal });
    signal.addEventListener("abort", () => { try { gl.dispose(); } catch { /* the terminal went first */ } }, { once: true });
  } catch { return false; }
  then();
  return true;
}
// Keys by tmux name, everything else as literal text: ./term-socket.mjs (kept exported here for its callers).
export { frameFor };
// A terminal whose socket isn't open says so over the terminal, with Reconnect.
// 'down' names what happened to the person's typing, so a pasted sign-in code isn't silently lost.
export const TERM_DOWN = Object.freeze({
  down: (/** @type {string} */ name) => `Disconnected from ${name}'s terminal. Anything you type now won't reach it.`,
  never: (/** @type {string} */ name) => `Couldn't connect to ${name}'s terminal.`,
  connecting: (/** @type {string} */ name) => `Connecting to ${name}'s terminal…`,
  // What was typed while it connected and never reached it (term-socket.mjs 'down' info `dropped`).
  unsent: "What you typed while it was connecting wasn't sent.",
  // It went as the terminal opened, and the terminal closed before showing anything: it may not have reached the agent (term-socket.mjs
  // 'down' info `unsure`).
  unsure: "What you typed while it was connecting may not have arrived.",
  reconnect: "Reconnect",
});

// "Open in Herdr": the same agents in Herdr's own layout, in a new tab. Offered only where this Studio's apps runtime serves Herdr
// (its place says team: '/team/') AND this host can carry it (herdr 'forwarded'); elsewhere nothing. Name it by what it does; the tooltip
// teaches the tool's name.
// One name everywhere: "Open in Herdr ↗", the real Herdr where it can open, keeping the spaces already open there. Never Studio's app.
// A rig's own button opens the whole rig; a machine's Location keeps "Open in Herdr" (every rig there).
export const HERDR_RIG_LABEL = "Open the rig in Herdr", HERDR_RIG_ARIA = (/** @type {string} */ rig) => `Open ${rig} in Herdr`;
export const HERDR_LABEL = "Open in Herdr", HERDR_TIP = "This machine's Herdr, in a new tab, beside the spaces already open there",
  HERDR_APP_TIP = "Herdr's layout of these terminals, here in Studio (Herdr itself can't be opened from this browser)";
// On the owner's own computer (the host says herdr 'desktop': a browser on this computer, Core's Herdr running), the same control
// asks Core to open every rig side by side in the Herdr app here (no new tab). These words; a technical reason (a path,
// an exit code, a code name) becomes a plain line, the raw reason stays in the host's answer for the logs; no Herdr installed: nothing.
// The lines name the machine (the header's name), which stays true even when a tunnel makes "this computer" someone
// else's; the tooltip says Herdr's size becomes the agents' while it's open.
export const HERDR_DESKTOP_TIP = (/** @type {string} */ where, /** @type {string} */ rig = "") => `${rig ? `${rig}'s agents` : "Every agent's terminal"} side by side, in Herdr on ${where}. While Herdr is open, your agents' terminals take its size.`,
  HERDR_OPENED = (/** @type {string} */ where) => `Opened in Herdr on ${where}.`,
  HERDR_OPENED_SOME = (/** @type {string} */ where) => `Opened in Herdr on ${where}. Some agents weren't running, so they're not in it.`,
  // Said once, for every place that opens Herdr (this sidebar link, Everything, the agent page, the Wall).
  HERDR_DOWN = (/** @type {string} */ where) => `Herdr didn't open: Herdr isn't running on ${where}.`;
export const herdrFailed = (/** @type {unknown} */ why) => {
  const w = String(why ?? "").trim().replace(/\.+$/, "");
  return !w || /[/\\]|\bexit\b|\bcode\b|\berrno\b|\bspawn\b|\bE[A-Z]{3,}\b|\b[a-z]+_[a-z_]+\b|\d{2,}/i.test(w) ? "Herdr didn't open. Try again, or open Herdr yourself." : `Herdr didn't open: ${w}.`;
};
// The Herdr words, for Everything's groups and the agent page's "Open in Herdr".
const HERDR_WORDS = { label: HERDR_LABEL, tip: HERDR_TIP, appTip: HERDR_APP_TIP, desktopTip: HERDR_DESKTOP_TIP, opened: HERDR_OPENED, openedSome: HERDR_OPENED_SOME, down: HERDR_DOWN, failed: herdrFailed };
/** What an agent's Herdr open sends (agent-page.mjs): its rig and seat, never every rig on the machine (an empty body is open-all). */
export { herdrOpenBody };

// The Terminal tab's words No Allow/Deny anywhere: the person answers in the terminal itself.
export const TWORDS = Object.freeze({
  wide: "Wider than this window: scroll sideways",
  live: "Live", watch: "Watch", type: "Type", mode: "Mode", noType: "Typing isn't available on this machine",
  started: (/** @type {string} */ t) => `started ${t}`,
  typing: (/** @type {string} */ name) => `You're typing into ${name}'s terminal.`,   // keys go straight to its terminal, so not 'typing to' (that reads like Talk)
  // A numbered menu takes a number as the choice, Claude Code's and Codex's alike: a typed digit goes as a key press (term-socket.mjs frameFor),
  // and the phone's key row has 1-4. Only when a draft already sits in Claude Code's message box does a digit go there, and Claude Code then
  // says so on its own screen ("Send or clear your message to answer").
  typingMenu: (/** @type {string} */ name) => `You're typing into ${name}'s terminal. To choose, type or tap its number, or use ↑ ↓ and Enter.`,
  leave: "F6 leaves the terminal.",
  watching: "Watching. Choose Type to take part.",
  /** While it waits at a prompt: where to answer, and the same question's ref in Needs you when it has one. */
  answer: (/** @type {string} */ ref) => `Watching. Choose Type to answer in the terminal${ref ? `; the same question is ${ref} in Needs you` : ""}.`,
  answerNoType: (/** @type {string} */ name, /** @type {string} */ ref) => `Watching. ${name} is waiting for an answer in its terminal, and this machine can't type into it${ref ? `; the same question is ${ref} in Needs you` : ""}.`,
});
/** The footer's line in Watch or Type, from Core's state and Needs you's ref for its open question. @param {any} a */
export function termLine(a, { typing = false, canType = false, ref = "" } = {}) {
  if (typing) return atPermission(a) ? TWORDS.typingMenu(a.name) : TWORDS.typing(a.name);
  if (!atPermission(a)) return TWORDS.watching;
  return canType ? TWORDS.answer(ref) : TWORDS.answerNoType(a.name, ref);
}
/** When its session started, as the LIVE line says it: the clock today ("8:58 AM"), else "Yesterday, 9:05 AM" or "26 Nov, 4:20 PM". */
export const startedWords = (/** @type {string | null | undefined} */ iso, now = new Date()) => (dayWords(iso, now) === "Today" ? hhmm(iso) : dayClock(iso, now));
/** The Live line: "● Live · ~/code/site · started 8:58 AM", its working folder and start time where Core reports them (the
 *  name, app and state are in the header above). Where Core reports neither: "● Live" alone; down, the state in the one set of state words. LIVE only while the terminal's connection is open (it used to say
 *  LIVE under "That machine isn't answering."); connecting or down, the same line without it. @param {any} a */
export const liveTpl = (a, /** @type {Map<string, any> | null} */ asks = null, { live = true } = {}) => {
  const s = headState(a, asks), app = APP[a?.about?.runtime || a?.app] ?? "", dir = String(a?.about?.workdir ?? ""), started = startedWords(a?.about?.startedAt);
  // Live: the connection, never the agent's state again (the strip said "Idle for 1 min" under the header's "Needs
  // you · 3 h"); its name and app are the header's too. Down: the state, which the overlay's words explain (Offline for a stopped seat).
  const dot = html`<span class=${`or-dot ${live ? "working" : s.cls}`} aria-hidden="true"></span>`, head = live ? TWORDS.live : "";
  if (!dir && !started) return html`${dot}${live ? head : s.words}`;
  const rest = [dir ? html`<span class="v2a-livedir" title=${dir}>${dir}</span>` : null, started ? html`<span class="v2a-livestart">${TWORDS.started(started)}</span>` : null].filter((x) => x !== null);
  return html`${dot}${head}${rest.map((x, n) => html`${n || head ? " · " : ""}${x}`)}`;
};

/** A paired terminal's Type, chosen this visit only. */
const pairedTyping = new Set();
// The paired terminal a Type choice belongs to, while it stays open: one navigation draws the agent page twice (cached,
// then fresh), so a flag the first draw took left the second in Watch, and Type flipped back within ~0.2 s. The choice now lasts while this
// terminal stays the page: a draw of any other place or tab, choosing Watch, or a Reconnect ends it, so a later visit still opens in Watch
// Taken at the mount, before the first await, as before.
let typingVisit = "";
/** The person chose Type (or, with no key, Watch or a Reconnect: the choice ends). @param {string} key */
export function pairedTypeChosen(key) { if (key) pairedTyping.add(key); else typingVisit = ""; }
/** Whether this draw of a paired terminal is in Type. @param {string} key pairedTermInfo's address, "" for none @param {boolean} onTerm */
/** Leaving ends a Type choice, even for a place that never draws the Agents page (Work, Needs you): when this draw is torn down, a redraw at
 *  the same address keeps it and any other address ends it, so a later visit opens in Watch. Registered at the mount, before any await.
 *  @param {AbortSignal} signal @param {() => string} [where] */
export function endTypeWhenLeft(signal, where = () => location.pathname + location.search) {
  const here = where();
  signal.addEventListener("abort", () => { if (where() !== here) pairedTypeChosen(""); }, { once: true });
}
export function pairedTypedNow(key, onTerm) {
  if (key && onTerm && pairedTyping.delete(key)) typingVisit = key;
  else if (!key || !onTerm || typingVisit !== key) typingVisit = "";
  return !!key && typingVisit === key;
}
/** Core's states for a session that isn't running (everything.mjs reads them as Offline). */
const OFFLINE_STATES = new Set(["exited", "stopped", "detached"]);
const TYPING_RECHECK_MS = 5000;   // the server keeps each machine's list this long (server/places/lib/protected-seats.mjs)
const LOCAL_TYPING_RECHECK_MS = 2000;   // a local agent where this machine offers no shell: the host reads its pane, kept 1 s
/** Whether a terminal's typing poll answer redraws the tab. One that opened unknown (Watch, no Type) redraws once the reading is known:
 *  "on" brings Type back, "gone" says the agent stopped instead of that Studio can't tell (the terminal's own reading; the page's stopped
 *  line still follows Core's). One that types redraws to Watch when typing stops. A paired machine's failed ask (null) keeps its state.
 *  @param {string | null} said @param {boolean} unsure */
export const typingRedraws = (said, unsure) => (unsure ? said === "on" || said === "gone" : said === "off" || said === "unknown" || said === "gone");
/** @param {{ info: string, typingAt?: string, machine: string, typed?: boolean } | null} [paired] a paired machine's agent (machine-term.mjs): its info
 *  address, where to ask whether this Studio still types into it, and the machine's name for the relay's close words. No size poll there: its pane size isn't known here, and the page says so. */
// This machine's agent terminals: Talk (the default; Core refuses a "!" shell line, keys that leave the agent, and typing into a plain
// terminal, each said beside the terminal) or Full terminal. One setting for everyone admitted; anyone may change it where this Studio makes
// changes, and it says who turned Full terminal on and when.
export const TMODE = Object.freeze({
  mode: "Terminal mode",
  talk: "Talk",
  toFull: "Full terminal",
  // Who, by their name in People; with no such name (the computer's own account), when alone.
  full: (/** @type {string | null} */ by, /** @type {string} */ ago) => `Full terminal${by ? ` · turned on by ${by}${ago ? `, ${ago}` : ""}` : ago ? ` · turned on ${ago}` : ""}`,
  confirm: (/** @type {string} */ machine) => `Turn on Full terminal for everyone using this Studio? What's typed then runs on ${machine} as is.`,
  turnOn: "Turn on",
  keep: "Keep Talk",
  failed: "The terminal mode couldn't be changed just now.",
  // An agent that quit (Core's Talk words, the same line), and in it the words that are the page's own Restart.
  quitLine: "The agent has quit, so this is now a plain command line. Restart it to talk to it again, or switch to Full terminal to type.",
  restartIt: "Restart it",
});
/** @param {Element | null} slot @param {any} ctx @param {AbortSignal} signal */
export async function termModeInto(slot, ctx, signal) {
  if (!slot) return;
  const machine = (typeof ctx.workspace === "string" && ctx.workspace.trim()) || "this computer";
  // Talk | Full terminal as the kit's segmented control where this Studio makes changes; turning Full on asks first, in place (what's typed
  // then runs on the machine as is); back to Talk needs no ask. Where it makes no changes: the mode in words.
  /** @param {any} m @param {{ why?: string, asking?: boolean }} [o] */
  const draw = (m, { why = "", asking = false } = {}) => {
    if (!m?.ok) { render(nothing, mount(/** @type {HTMLElement} */ (slot))); return; }
    const full = m.mode === "full", by = m.byName ?? null;
    const line = full ? html`<span data-tmode-line>${TMODE.full(by, m.at ? agoWords(m.at) : "")}</span>` : nothing;
    const seg = html`<div class="or-tabs segmented v2a-seg" role="group" aria-label=${TMODE.mode}><button type="button" data-tmode="talk" aria-pressed="${!full}">${TMODE.talk}</button><button type="button" data-tmode="full" aria-pressed="${full}">${TMODE.toFull}</button></div>`;
    const ask = asking ? html`<span data-tmode-ask><span>${TMODE.confirm(machine)}</span> <button class="or-btn small" type="button" data-tmode-on>${TMODE.turnOn}</button> <button class="or-btn small ghost" type="button" data-tmode-keep>${TMODE.keep}</button></span>` : nothing;
    render(m.canChange ? html`${seg} ${line}${ask}${why ? html` <span class="warn">${why}</span>` : nothing}` : html`<span>${full ? TMODE.full(by, m.at ? agoWords(m.at) : "") : TMODE.talk}</span>`,
      mount(/** @type {HTMLElement} */ (slot)));
  };
  const readMode = () => Promise.resolve(ctx.api("/api/studio/terminal/mode", { signal, fresh: true })).catch(() => null);
  let m = await readMode(); if (signal.aborted) return;
  draw(m);
  // The mode is the machine's, not this control's (CodeRabbit on #5770: two open terminals, Full turned on in one, the other kept showing
  // Talk while Core already let its input through). A change made here is told to every control on the page; one made elsewhere (another
  // browser) is read again when this window comes back, and before a choice that the cached mode says is already made.
  // Each read, change and mode event takes the next turn: a read answers only if nothing came after it began, so one begun before a
  // change can't draw the older mode back (CodeRabbit on #5770: a focus read answering Talk after Full was turned on).
  let turn = 0;
  const fresh = async () => { const mine = ++turn; const r = await readMode(); if (signal.aborted || !r?.ok || mine !== turn) return; if (r.mode !== m?.mode || r.at !== m?.at) { m = r; draw(m); } };
  globalThis.addEventListener?.("studio-terminal-mode", (/** @type {any} */ e) => { if (e?.detail?.ok && !signal.aborted) { turn++; m = e.detail; draw(m); } }, { signal });
  globalThis.addEventListener?.("focus", () => { void fresh(); }, { signal });
  const change = async (/** @type {"talk" | "full"} */ to, /** @type {HTMLButtonElement | null} */ b) => {
    if (b) b.disabled = true;
    const r = await Promise.resolve(ctx.api("/api/studio/terminal/mode", { method: "POST", body: { mode: to } })).catch(() => null); if (signal.aborted) return;
    if (r?.ok) { turn++; m = r; draw(m); try { globalThis.dispatchEvent?.(new CustomEvent("studio-terminal-mode", { detail: r })); } catch { /* no DOM events */ } }
    else draw(m, { why: TMODE.failed });
  };
  /** @type {HTMLElement} */ (slot).onclick = async (ev) => {
    const t = /** @type {Element} */ (ev.target);
    if (t.closest?.("[data-tmode-keep]")) { draw(m); return; }
    const on = /** @type {HTMLButtonElement | null} */ (t.closest?.("[data-tmode-on]")); if (on) { await change("full", on); return; }
    const b = /** @type {HTMLButtonElement | null} */ (t.closest?.("[data-tmode]")); if (!b || !m?.ok) return;
    const to = b.dataset.tmode === "full" ? "full" : "talk";
    // What this control shows may be old: read the machine's mode before taking the choice as already made.
    if (to === m.mode) { await fresh(); if (signal.aborted || to === m.mode) return; }
    if (to === "full") { draw(m, { asking: true }); return; }
    await change("talk", b);
  };
}
export async function terminal(el, a, ctx, signal, needs = null, paired = null) {
  // The open terminal keeps itself current (its socket). A shell redraw would reconnect it and lose its scrollback (#5340).
  ctx.live?.();
  const infoPath = paired?.info ?? `/api/studio/agents/${encodeURIComponent(a.id)}/terminal`;
  // A paired machine's terminal always opens in Watch; Type is a choice each time: a one-shot flag the agent page's mount
  // took before its first await (place.main) and hands down as paired.typed. A local terminal keeps the browser's choice.
  const pairedKey = paired ? `${paired.info}` : "", typedNow = paired?.typed === true;
  // A manual retry remounts in Watch (the flag cleared), re-reads the roster and terminal info, then opens a fresh socket only if the host
  // allows it.
  const retryPaired = () => { pairedTyping.delete(pairedKey); pairedTypeChosen(""); forgetMachines(); ctx.go(location.pathname + location.search, { replace: true }); };
  // The tab used to say "isn't available here" for ~4 s, then drew the terminal. The answer carries the live screen and the socket
  // address, so it's always read fresh (never the read cache's earlier copy, which also remounted the terminal when the read behind it
  // differed), and the tab says it's connecting until it comes.
  render(html`<p class="empty" data-term-opening>${TERM_DOWN.connecting(a.name)}</p>`, mount(el));
  const r = await ctx.api(infoPath, { signal, fresh: true }); if (signal.aborted) return;
  if (r.ok === false || !r.watch) {
    const relay = paired && r.code === 4503 ? relayClose(r.code, { machine: paired.machine, agent: a.name }) : null;
    render(relay ? html`<div class="empty"><p>${relay.words}</p><button class="or-btn small" type="button" data-relay-retry @click=${retryPaired}>${TERM_DOWN.reconnect}</button></div>`
      : html`<p class="empty">${a.name}'s terminal isn't available here${r.why ? `: ${r.why}` : "."}</p>`, mount(el)); return;
  }
  // A paired agent this Studio doesn't type into (the info says typing "off", or "unknown" while its machine's list can't be read): Watch
  // only, no Type control; its socket refuses keys anyway (server/host.mjs terminalUpgrade).
  // No shell on this machine, and the agent has dropped to its shell (typing "gone"): Watch only too, with Restart above (the stopped line).
  const typingOff = r.type === false && ((!!paired && (r.typing === "off" || r.typing === "unknown")) || r.typing === "gone" || (!paired && r.typing === "unknown"));
  const mode = !r.ws || typingOff ? "watch" : paired ? (typedNow ? "type" : "watch") : ctx.store.get("termMode", "watch");
  const choose = (/** @type {string} */ m) => { if (paired) pairedTypeChosen(m === "type" ? pairedKey : ""); else ctx.store.set("termMode", m); ctx.go(location.pathname + location.search, { replace: true }); };
  // The LIVE line (its own render root, #tlive) and Watch | Type as the kit's segmented control.
  // Text size: "Aa" beside the LIVE line (not with Watch | Type, which is tight on a phone), opening Smaller and Larger (./term-size.mjs).
  let step = textStep(ctx.store);
  const mac = isMacLike();
  const sizeTpl = html`<span class="v2a-tsize" style="position:relative;flex:none"><button type="button" class="or-btn small" data-tsize aria-label=${SIZE_WORDS.label} title=${SIZE_WORDS.label} aria-haspopup="true" aria-expanded="false">${SIZE_WORDS.button}</button><div class="v2a-tsize-pop" role="group" aria-label=${SIZE_WORDS.label} hidden><button type="button" class="or-btn small" data-tsize-by="-1" aria-label=${SIZE_WORDS.smaller} title=${SIZE_WORDS.smaller}>A−</button><button type="button" class="or-btn small" data-tsize-by="1" aria-label=${SIZE_WORDS.larger} title=${SIZE_WORDS.larger}>A+</button>${mode === "type" && !paired ? html`<p class="lab lab2" data-tsize-note>${SIZE_WORDS.note(a.name)}</p>` : nothing}</div></span>`;
  const bar = html`<div class="row sb v2a-termbar"><span class="row v2a-livewrap"><span class="v2a-live" id="tlive"></span>${paired ? nothing : html`<span class="lab lab2" id="tmode" data-term-mode></span>`}${sizeTpl}<button type="button" class="or-btn small" data-tfind-open title=${FIND_WORDS.tip(mac)}>${FIND_WORDS.button}</button></span><div class="or-tabs segmented v2a-seg" role="group" aria-label=${TWORDS.mode}><button type="button" data-wm="watch" aria-pressed="${mode === "watch"}">${TWORDS.watch}</button>${typingOff ? nothing : html`<button type="button" data-wm="type" aria-pressed="${mode === "type"}" ?disabled=${!r.ws} title=${r.ws ? nothing : TWORDS.noType}>${TWORDS.type}</button>`}</div></div>`;
  // The view takes the agent's real pane size (the host reads it from tmux); unknown, Core's canonical 90 columns, said plainly.
  const known = geometryOf(r.geometry), size = known ?? FALLBACK_GEOMETRY;
  const sizeNote = known ? nothing : html`<span class="lab lab2" id="tsz" style="margin-left:auto">${a.name}'s terminal size isn't known, so it's shown ${size.cols} columns wide.</span>`;
  // The person answers in the terminal itself (Core gives no answer path for a Claude Code or Codex seat, so there are no fake Allow/Deny
  // buttons). Type is one click away, in the control and in the watch hint.
  const toType = () => choose("type");
  /** @type {Map<string, any> | null} */ let asks = null; let ref = "";
  const idle = () => termLine(a, { typing: mode === "type", canType: !!r.ws && !typingOff, ref });
  render(html`<div class="bigterm v2a-term" style="flex:1;display:flex;flex-direction:column;min-height:0"><button type="button" class="or-btn small v2a-full-done" data-full-done aria-label=${FULL_WORDS.leave}>${FULL_WORDS.done}</button>${bar}<div style="flex:1;min-height:0;position:relative;display:flex;flex-direction:column"><div id="tv" class="tv" style="flex:1;min-height:0"></div><div id="tdown" role="alert" style="display:none;position:absolute;inset:0;flex-direction:column;align-items:center;justify-content:center;gap:12px;text-align:center;padding:16px;background:color-mix(in srgb,var(--term) 88%,transparent)"></div><div id="twatch" class="twatch" role="status" hidden></div><div id="tback" class="twatch" role="status" style="top:12px;bottom:auto" hidden></div><div id="tfind" class="twatch tfind" role="search" style="top:12px;bottom:auto" hidden><input type="search" data-tfind-box placeholder=${FIND_WORDS.placeholder} aria-label=${FIND_WORDS.placeholder} enterkeyhint="search"><span data-tfind-count class="lab lab2" role="status"></span><span class="row" style="gap:6px"><button type="button" class="or-btn small" data-tfind-prev aria-label=${FIND_WORDS.prev} title=${FIND_WORDS.prev}>↑</button><button type="button" class="or-btn small" data-tfind-next aria-label=${FIND_WORDS.next} title=${FIND_WORDS.next}>↓</button><button type="button" class="or-btn small" data-tfind-close aria-label=${FIND_WORDS.close} title=${FIND_WORDS.close}>×</button></span></div></div><div class="in"><span class="v2a-watching"><span id="tl" class=${mode === "type" ? "v2a-typing" : "v2a-watching"}>${idle()}</span><span id="tleave" hidden> ${TWORDS.leave}</span></span><span id="tfit" class="v2a-fit" data-fit></span>${sizeNote}<span id="twide" class="v2a-watching" style="margin-left:auto" hidden>${TWORDS.wide}</span></div>${
    // Type on a phone: Esc, Tab, the arrows, Ctrl-C, Enter and 1-4, which its keyboard lacks (./term-keys.mjs). Never in Watch.
    mode === "type" && r.ws ? keyRowTpl() : nothing}${mode === "type" && r.ws && !paired ? html`<form id="tcompose" class="row v2a-compose" style="gap:6px;align-items:flex-end" aria-label=${COMPOSER_WORDS.label}><textarea id="tcbox" rows="1" style="flex:1;min-height:40px;font-size:16px" placeholder=${COMPOSER_WORDS.placeholder} data-compose-box></textarea><label class="or-btn small" data-compose-picture>${COMPOSER_WORDS.picture}<input type="file" accept="image/png,image/jpeg,image/gif,image/webp" hidden id="tcfile"></label><button class="or-btn small primary" type="submit" data-compose-send>${COMPOSER_WORDS.send}</button></form><p id="tcsaid" class="lab lab2" role="status" style="margin:4px 0 0"></p>` : nothing}</div>`, mount(el));
  el.querySelectorAll("[data-wm]").forEach((b) => b.onclick = () => choose(String(b.dataset.wm)));
  const tv = el.querySelector("#tv"), tl = el.querySelector("#tl");
  // The LIVE line and the footer follow Core's state (a prompt answered: never 'waiting' after the answer) and Needs you's ref. The footer
  // is the connection's line too (Connecting…): it's redrawn only while the connection is open (linked below). The LIVE line says LIVE only
  // while it's open.
  let open = !r.ws;
  // Talk's line for what's in front of the pane (Core's talk-front frame): an agent that quit, or a plain terminal. While it's there the
  // footer says it, not "You're typing into…" (the tab used to say the agent was waiting after it quit).
  /** @type {string | null} */ let frontLine = null;
  /** @type {any} */ let talkTimer = null;   // a refusal is showing in the footer (onTalk below)
  const live = () => { const lv = el.querySelector("#tlive"); if (lv) render(liveTpl(a, asks, { live: open }), lv); };
  // The footer: what's in front (the quit line's "Restart it" is the page's own Restart, pressed here), else the typing line.
  const showFront = () => {
    if (!tl) return;
    tl.classList.toggle("warn", !!frontLine);
    const at = frontLine && (quitAgents.has(a.id) || a.about?.agentGone === true) ? frontLine.indexOf(TMODE.restartIt) : -1;
    // "Restart it" is a button only where the page has a Restart to press (it has none when this viewer can't send, or a sign-in is asked
    // first): otherwise the line stays words (CodeRabbit on #5770: a button that did nothing).
    const target = () => /** @type {HTMLButtonElement | null} */ (el.ownerDocument.querySelector("[data-restart-here] button"));
    if (at < 0 || !target()) { tl.textContent = frontLine ?? idle(); return; }
    const b = document.createElement("button"); b.type = "button"; b.className = "or-link"; b.dataset.quitRestart = ""; b.textContent = TMODE.restartIt;
    b.onclick = () => target()?.click();
    tl.replaceChildren(frontLine.slice(0, at), b, frontLine.slice(at + TMODE.restartIt.length));
  };
  const follow = () => { live(); if (open && tl && !talkTimer) showFront(); };
  follow(); document.addEventListener("agent-state", follow, { signal });
  Promise.resolve(needs).then((d) => { if (signal.aborted || !d) return; asks = asksFrom(d); ref = promptRef(d, a); follow(); });
  // Only this machine's own terminal offers it: on a paired machine's terminal the button would act on THIS Studio — opening this
  // computer's rigs or linking this Studio's /team/ — and that route never carried a Herdr answer. The read stays off the attach path (#5241, #5292).
  // The page's header carries the agent's one Open in menu on every tab, so the Terminal tab has no second one.
  // On a phone on its side the terminal takes the whole screen: Done (./term-full.mjs) gives the tabs back, as turning upright does.
  wireFullDone(el.querySelector(".bigterm"), el.querySelector("[data-full-done]"), { store: ctx.store, signal });
  // Talk or Full terminal: this machine's setting (a paired machine keeps its own), off the attach path.
  if (!paired) termModeInto(el.querySelector("#tmode"), ctx, signal);
  if (r.ws) {
    let Terminal; try { Terminal = await loadXterm(); } catch (e) { tv.textContent = r.text; tl.textContent = e.message; return; }
    if (signal.aborted) return;
    // The agent's pane size exactly (every line wraps where the agent's terminal wraps it), filled by FONT SIZE, never by columns: Core
    // never resizes the agent's pane for a viewer, and this view never squeezes it for anyone else.
    // The whole screen fits, across the box's width and down its height (a full-screen app's prompt is on its last row), unless that
    // would be too small to read: then the width alone, with the view kept at the bottom (fitTerminal).
    const ratio = charRatio(MONO); let rowRatio = 1.2;
    const fitOf = (cols, rows) => fitTerminal({ width: tv.clientWidth, cols, ratio, height: tv.clientHeight, rows, rowRatio });
    const term = new Terminal({ cols: size.cols, rows: size.rows, disableStdin: mode !== "type", convertEol: false, cursorBlink: mode === "type", cursorStyle: "block",
      // No local history: scrolling back reads the pane's own (./term-scroll.mjs), and a local one only put a scrollbar beside the screen.
      // Core brackets a paste itself (tmux paste-buffer -p, only where the agent asked for it): xterm's own markers on top arrived inside
      // that paste as literal text (Claude Code turns bracketed paste on, and its mode switch reaches this view through the output).
      ignoreBracketedPasteMode: true,
      scrollback: 0, fontFamily: MONO, fontSize: fitOf(size.cols, size.rows).font, lineHeight: 1, theme: TERM_THEME });
    term.open(tv);
    // Watch takes no input: a key that would type, or a paste, says so in the box with Type one click away, and nothing is sent
    // (./watch-hint.mjs). Only here, where this Studio can type at all.
    if (mode !== "type") {
      const tw = el.querySelector("#twatch");
      if (tw) watchKeys(tv, () => { render(typingOff ? html`<span>${r.typing === "gone" ? WATCH_WORDS.gone(a.name) : r.typing === "unknown" ? (paired ? WATCH_WORDS.unchecked(paired.machine || "that machine") : WATCH_WORDS.unsure(a.name)) : WATCH_WORDS.off(a.name)}</span>`
        : html`<span>${WATCH_WORDS.line(a.name)}</span><button class="or-btn small" type="button" data-watch-type @click=${toType}>${WATCH_WORDS.type}</button>`, tw); tw.hidden = false; }, signal);
      // xterm cancels Tab even with stdin disabled, which kept keyboard focus in the terminal (#5353).
      term.attachCustomKeyEventHandler((/** @type {KeyboardEvent} */ e) => e.key !== "Tab");
    }
    if (mode === "type") {
      // Type sends every other key to the agent, so F6 is the keyboard's way out (#5353). It goes back to the Type button, beside Watch,
      // because nothing on this tab comes after the terminal. With a modifier, F6 is still the agent's.
      el.querySelector("#tleave").hidden = false;
      term.attachCustomKeyEventHandler((/** @type {KeyboardEvent} */ e) => {
        if (e.key !== "F6" || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return true;
        if (e.type === "keydown") { e.preventDefault(); el.querySelector('[data-wm="type"]').focus(); }
        return false;
      });
    }
    // xterm draws each row a whole number of pixels tall, so the drawn screen can come out taller than the fit's estimate (on a real
    // box, 1280x720: 15.25 px drew 18 px rows, 432 px in a 401 px box, and Claude Code's prompt row fell out of view). So measure what was
    // drawn and step down a quarter pixel at a time until it really fits, never below the readable floor; there, keep the view at the bottom.
    const screenH = () => tv.querySelector(".xterm-screen")?.getBoundingClientRect().height ?? 0;
    const tall = () => screenH() > tv.clientHeight + 0.5;
    // A pane wider than the box at the smallest font scrolls sideways, and a Mac hides that scrollbar, so the cut-off lines looked broken
    // (a ~170-column terminal at a 900 px window). The footer says so while it's true.
    const wide = () => (tv.querySelector(".xterm-screen")?.getBoundingClientRect().width ?? 0) > tv.clientWidth + 0.5;
    const tw2 = el.querySelector("#twide");
    // When the whole screen can't be shown, keep the CURSOR's row in view (with two rows below it), not the last row: the cursor is where
    // the agent takes input. A shell or a full-screen app has it on the last row; Claude Code draws inline, so after a resize (or when it is
    // fresh) its prompt sits near the top of a tall pane, and the last rows are empty (Claude Code at 174x49 after
    // Herdr attached, cursor on row 7; a phone and a 1280x480 window showed NO text at all with the view kept at the bottom).
    let anchored = false;
    // This page holds the agent's size (its Type fit): the grid already has the step in it, so the font fills the box as it is.
    let sizeHeld = false;
    const keepCursor = () => {
      if (!anchored) return;
      // The person just scrolled the box themselves (./term-scroll.mjs): the cursor-follow waits a moment rather than snap it back.
      if (Date.now() - Number(tv.dataset.scrolledAt ?? 0) < 4000) return;
      const h = screenH() / term.rows; if (!(h > 0)) return;
      // Text below the cursor stays in view too when it fits (a menu's "Esc to cancel" under the chosen option): scrollToKeep.
      const b = term.buffer.active, y = b.cursorY;
      let lastText = -1;
      for (let i = term.rows - 1; i > y + 2; i--) if (b.getLine(b.baseY + i)?.translateToString(true).trim()) { lastText = i; break; }
      tv.scrollTop = scrollToKeep({ cursor: y, lastText, rowH: h, boxH: tv.clientHeight, maxScroll: tv.scrollHeight - tv.clientHeight });
    };
    const refit = () => {
      const f = fitOf(term.cols, term.rows), font = sizeHeld ? f.font : stepFont(f.font, step);
      if (font !== term.options.fontSize) term.options.fontSize = font;
      // Larger text than the fit is the person's choice: it scrolls (the cursor-follow and the sideways hint below), never shrinks back.
      if (!f.bottom && (sizeHeld || step <= 0)) for (let n = 0; n < 40 && tall() && term.options.fontSize - 0.25 >= FONT_READABLE; n++) term.options.fontSize -= 0.25;
      anchored = f.bottom || tall(); keepCursor();
      // While this page holds the size (or is taking it), the grid is this screen's own: never "scroll sideways". Shown then, it came back
      // for a moment while the old, wider grid was still drawn, and the box it took away read as a smaller screen (a second fit).
      if (tw2) tw2.hidden = sizeHeld || !wide();
    };
    term.onCursorMove(keepCursor);
    // xterm's real row height for this font, measured once it has drawn, then the fit again with it.
    const drawn = tv.querySelector(".xterm-rows")?.getBoundingClientRect().height;
    if (drawn > 0) rowRatio = drawn / term.rows / term.options.fontSize;
    refit();
    // Then WebGL where the browser has it (measured on the DOM rows first: WebGL draws to a canvas). Its cells can come out a pixel
    // different, so the fit runs again once it draws.
    useWebgl(term, ctx.store, signal, () => { if (!signal.aborted) refit(); });
    // Links open in a new tab: Cmd-click (Ctrl-click off a Mac), or a tap on a touch screen. The agent's own links (OSC 8) follow the rules at
    // once; URLs in plain text once the addon has loaded.
    wireLinks(term, null);
    loadLinks().then((Links) => { if (Links && !signal.aborted) wireLinks(term, Links); });
    // Window, tab and phone changes refit the font; the agent's own resize (polled) changes the size itself.
    // While this page holds the size (it's the one typing), a box that changes (a phone turned, a window resized, an iPad split) sends its
    // new size too, so the agent reflows to it straight away (resizeHeld, below).
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(() => { refit(); resizeHeld(); }) : null;
    ro?.observe(tv);
    let sizeTimer = null;
    // Once Core's socket has told this terminal its size (a geometry frame), the socket is the size's one source: a poll read before a
    // fit and answered after it would put the old size back on the grid, which nothing repaints (an older Core sends no frames, so it
    // keeps the poll).
    let sizeFromSocket = false;
    const followSize = async () => {
      if (signal.aborted || sizeFromSocket) return;
      // A hidden tab asks nothing: it looks again when it's next due after being shown.
      if (document.hidden) { sizeTimer = setTimeout(followSize, 3000); return; }
      const s2 = await ctx.api(`/api/studio/agents/${encodeURIComponent(a.id)}/terminal-size`, { signal }).catch(() => null);
      const g = geometryOf(s2?.geometry);
      if (signal.aborted || sizeFromSocket) return;
      if (g && (g.cols !== term.cols || g.rows !== term.rows)) { term.resize(g.cols, g.rows); refit(); el.querySelector("#tsz")?.remove(); }
      sizeTimer = setTimeout(followSize, 3000);
    };
    if (known && !paired) sizeTimer = setTimeout(followSize, 3000);
    // Typing into a paired agent: if this Studio stops typing into it while the tab is open (its machine's list now names it, or can't be
    // read), the socket already refuses the keys (server/host.mjs terminalUpgrade). So the tab goes back to Watch too, where a key says why
    // nothing was sent, rather than keys that silently go nowhere. Asked every 5 s (the server's own cache), not while the tab is hidden.
    // A local agent where this machine offers no shell the same (the info's typingAt): once it drops to its shell ("gone"), asked every 2 s.
    const typingAt = paired?.typingAt ?? (typeof r.typingAt === "string" ? r.typingAt : ""), typingEvery = paired ? TYPING_RECHECK_MS : LOCAL_TYPING_RECHECK_MS;
    let typeTimer = null;
    // A local terminal that opened while its reading was unknown (Watch, no Type) keeps asking too; once the reading is known the tab
    // redraws: "on", its controls back; "gone", the stopped words (typingRedraws). A failed local ask is unknown (fails closed): the tab
    // goes to Watch and says why.
    const unsure = !paired && r.typing === "unknown";
    const recheckTyping = async () => {
      if (signal.aborted) return;
      if (!document.hidden) {
        const t = await ctx.api(typingAt, { signal, fresh: true }).catch(() => null);
        if (signal.aborted) return;
        const said = t?.typing ?? (paired ? null : "unknown");
        if (typingRedraws(said, unsure)) { if (paired) pairedTypeChosen(""); ctx.go(location.pathname + location.search, { replace: true }); return; }
      }
      typeTimer = setTimeout(recheckTyping, typingEvery);
    };
    if (typingAt && (mode === "type" || unsure)) typeTimer = setTimeout(recheckTyping, typingEvery);
    // Input only into an OPEN socket (./term-socket.mjs). Down: the terminal takes no input, and the overlay says so with Reconnect. A
    // new socket after a drop; after a reconnect that never opened, a reload. The reload is the person's own click, so it can't loop.
    const tdown = el.querySelector("#tdown"), typing = mode === "type";
    const keysRow = typing ? el.querySelector("[data-term-keys]") : null;
    let quietTried = false;   // the one quiet reconnect this mount gets after the broker race (one-shot, not rate-limited)
    let composerHeld = (/** @type {string} */ _why, /** @type {any} */ _o) => {};   // the composer (below) sets this: Core held its words back
    // Scrolling back (./term-scroll.mjs): the wheel or a swipe moves this viewer through the pane's history; a bar says so, with Back to live.
    const tback = el.querySelector("#tback");
    let lookingBack = false;
    let findOpen = false;   // Find (below) has the top of the box while it's open: the looking-back bar waits
    let findAnswered = false;   // this terminal's machine has answered a Find: it can search, so a missing answer never blames its OpenRig
    let foundHeard = (/** @type {{ total: number, index: number, offset: number, row: number, searched: number, text?: string, asked?: number }} */ _f) => {};   // Find (below) sets this
    const back = scrollBack({ send: (f) => conn?.send(f), onChange: (offset) => {
      if (signal.aborted || !tback) return;
      // Back to live puts the prompt in view, as a terminal does, even on an idle agent (nothing written, so the cursor-follow never ran):
      // the person asked for live, so the wait after their own box scroll is over. Again once Core's live paint lands.
      if (!offset && lookingBack) {
        delete tv.dataset.scrolledAt; keepCursor();
        const once = term.onWriteParsed?.(() => { once?.dispose(); if (!signal.aborted) keepCursor(); });
      }
      lookingBack = offset !== 0;
      tback.hidden = offset === 0 || findOpen;
      if (offset) render(html`<span>${SCROLL_WORDS.back}</span><button class="or-btn small" type="button" data-term-live @click=${() => back.live()}>${SCROLL_WORDS.live}</button>`, tback);
    } });
    scrollGestures(tv, back, () => (screenH() / term.rows) || 16, () => term.rows, signal);
    let stoppedChecked = false;   // once per terminal mount: has the agent stopped since the page drew?
    /** @type {any} */ let conn = null;
    conn = termConnection({
      // A paired agent's pane isn't on this machine, so its size comes in the socket: Core sends a geometry frame to a socket opened with
      // ?geometry=1 (home Core 0.7.30+ relays it from that machine's own Core, 0.7.23+). An older Core sends none: the 90-column note stays.
      // Every socket asks for geometry now: a local terminal follows a fit's size at once too, and hears who holds Fit to my phone. This
      // machine's terminal also asks for Talk's lines (a paired one keeps its machine's own lines in the stream).
      connect: () => new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${paired ? withGeometry(r.ws) : withTalk(withGeometry(r.ws))}`), term, typing,
      // Talk's lines beside the terminal, never in it (an agent's redraw wiped them there): a refusal shows in the hint box for a while; a
      // shell in front stays said there and in the footer until the agent is back. This machine's terminal only (a paired one keeps its
      // machine's own lines in the stream).
      onTalk: paired ? null : (f) => {
        if (signal.aborted || !tl) return;
        // Quit, not a plain terminal, when this seat is an agent: one socket's own history can't tell (a socket opened after the quit reads
        // "plain"), the seat's runtime can.
        const agentSeat = ["claude-code", "codex", "pi"].includes(String(a.app ?? a.about?.runtime ?? ""));
        // Said in the footer under the terminal, never over it (at 390 px the box covered the prompt line). A shell in front stays said
        // there until the agent is back; a refusal shows for TALK_LINE_MS, and the rest of an already refused line (quiet) doesn't restart it.
        if (f.kind === "front") {
          // An agent that quit: the page reads Stopped, with Restart (drawn again once, when that's news); back again, it reads as Core says.
          const quit = f.shell && (f.why === "quit" || agentSeat);
          if (quit !== quitAgents.has(a.id)) { if (quit) quitAgents.add(a.id); else quitAgents.delete(a.id); if (!paired) { ctx.go(location.pathname + location.search, { replace: true }); return; } }
          frontLine = f.shell ? (quit ? TMODE.quitLine : f.line) : null;
          if (open) { clearTimeout(talkTimer); talkTimer = null; showFront(); }
          return;
        }
        if (f.quiet && talkTimer) return;
        clearTimeout(talkTimer); tl.textContent = f.why === "plain" && agentSeat ? TMODE.quitLine : f.line; tl.classList.add("warn");
        talkTimer = setTimeout(() => { talkTimer = null; if (signal.aborted) return; showFront(); }, TALK_LINE_MS);
      },
      onGeometry: (cols, rows) => { if (signal.aborted) return; sizeFromSocket = true; clearTimeout(sizeTimer); if (cols !== term.cols || rows !== term.rows) { term.resize(cols, rows); refit(); } el.querySelector("#tsz")?.remove(); },
      onFit: (f) => { if (!signal.aborted) drawFit(f); },
      // Core held the composer's words back: a menu was on the screen before the agent's state said so.
      onRefused: (why, o) => { if (!signal.aborted) composerHeld(why, o); },
      onScroll: (where) => { if (!signal.aborted) back.heard(where); },
      onFound: (f) => { if (!signal.aborted) foundHeard(f); },
      // Whoever is typing sets the size: typing here takes it (takeSize, below).
      onInput: () => { if (!signal.aborted) { back.live(); takeSize(); } },   // typing goes back to live first, as a terminal does
      onState: (s, info) => {
        if (signal.aborted || !tdown) return;
        open = s === "open"; live();
        if (s === "open") back.reset();   // a new socket is a new viewer, live: an earlier look back doesn't carry over
        keysRow?.querySelectorAll("button").forEach((/** @type {any} */ b) => { b.disabled = !open; });   // a key does nothing while it's down
        if (s !== "down") {
          tdown.style.display = "none"; render(nothing, tdown); tl.textContent = s === "open" ? idle() : TERM_DOWN.connecting(a.name);
          // Opened, but more was typed while it connected than it keeps: none of that was sent, said for a while (as a Talk line is).
          if (s === "open" && info?.dropped) {
            clearTimeout(talkTimer); tl.textContent = TERM_DOWN.unsent; tl.classList.add("warn");
            talkTimer = setTimeout(() => { talkTimer = null; if (signal.aborted) return; showFront(); }, TALK_LINE_MS);
          }
          return;
        }
        // Down: the overlay says what happened, once (the footer used to say "<agent> isn't running." again under it).
        tl.textContent = "";
        // Home's Core relaying another machine's terminal says why it closed (machine-term.mjs relayClose): 'isn't answering' (4503) and a
        // closed terminal offer Reconnect. The broker race (1011 'terminal broker unavailable') first reconnects once by itself, quietly,
        // once per terminal mount, so a close that keeps coming shows its words and Reconnect.
        const relay = paired ? relayClose(Number(info?.code), { machine: paired.machine, agent: a.name, reason: String(info?.reason ?? "") }) : null;
        if (relay?.quiet && !quietTried) { quietTried = true; conn.reconnect(); return; }
        if (relay) {
          // Core's close said its session is gone (machine-term.mjs relayClose stopped): the agent is Offline from here on, so the header's
          // chip and the line above never keep its old running state (the page and this tab hear 'agent-state').
          if (relay.stopped && !OFFLINE_STATES.has(a.state)) { a.state = "exited"; live(); el.dispatchEvent(new CustomEvent("agent-state", { bubbles: true })); }
          render(html`<span>${relay.words}</span>${relay.retry ? html`<button class="or-btn small" type="button" data-relay-retry @click=${retryPaired}>${TERM_DOWN.reconnect}</button>` : nothing}`, tdown);
          tdown.style.display = "flex"; return;
        }
        // This machine's terminal down: if the agent has stopped since the page drew (its session left), the page is drawn again, as a fresh
        // load shows it ("Not running", Restart, no Terminal tab), rather than a connection error with a Reconnect that can't help.
        if (!paired && !stoppedChecked && !OFFLINE_STATES.has(a.state)) {   // drawn as running: has it stopped since? (never a loop for one drawn offline)
          stoppedChecked = true;
          Promise.resolve(ctx.api("/api/studio/agents", { fresh: true })).then((r) => {
            const now = r?.agents?.find?.((/** @type {any} */ x) => x?.id === a.id);
            if (!signal.aborted && now && OFFLINE_STATES.has(now.state)) ctx.go(ctx.href({ agent: a.id }), { replace: true });
          }).catch(() => {});
        }
        const said = `${info?.everOpened ? TERM_DOWN.down(a.name) : TERM_DOWN.never(a.name)}${info?.dropped ? ` ${TERM_DOWN.unsent}` : info?.unsure ? ` ${TERM_DOWN.unsure}` : ""}`;
        const reload = !info?.everOpened;
        render(html`<span>${said}</span><button class="or-btn small" type="button" @click=${() => (reload ? location.reload() : conn.reconnect())}>${TERM_DOWN.reconnect}</button>`, tdown);
        tdown.style.display = "flex";
      },
    });
    if (typing) {
      // The key row sends through the terminal's own door (only while it's open), and rides on top of the phone keyboard.
      wireKeyRow(keysRow, (d) => conn.input(d), signal);
      followKeyboard(keysRow, signal);
      // The keyboard and the key row covered most of the terminal on a phone, menu and all: while the keyboard is up, the whole terminal
      // takes the part of the screen still in view (its ResizeObserver refits the font and keeps the cursor's row in view), and the view
      // goes to the newest lines, where the prompt is. That moves only this page's frame; the agent's pane keeps its size (Fit to my phone,
      // below, is the person's explicit resize of the pane).
      fitToKeyboard(el.querySelector(".v2a-term"), { typing, signal, onChange: (up) => { if (up) term.scrollToBottom(); } });
      // A phone's character that xterm drops (iOS Safari's keyCode 229 order) still goes; no suggestion bar fills xterm's input.
      term.textarea?.setAttribute("autocomplete", "off");
      typedFallback({ root: tv, textarea: term.textarea, count: () => conn.typed, send: (d) => conn.input(d), signal });
      // A paste goes as text, never as a key (a pasted "1" doesn't pick option 1): marked before xterm's own paste handler runs.
      tv?.addEventListener("paste", () => conn.pasted(), { capture: true, signal });
    }
    // Fit to my phone (./term-fit-phone.mjs): offered while typing; whoever holds it is shown to every viewer, with a way to give it back.
    const tfit = el.querySelector("#tfit");
    const lease = fitLease({ send: (frame) => conn.send(frame) });
    let fitState = { holder: null, you: false };
    // Whoever is typing sets the size: a key typed here takes the fit at this screen's width when this page doesn't hold it,
    // so the agent redraws for this screen; watching never does (typingTakes). The lease, its renewals and the give-back are Fit to my
    // phone's. sent: the size last asked for, so a resize that changes nothing sends nothing.
    const device = deviceLabel(navigator.userAgent, navigator.maxTouchPoints ?? 0);
    // The box's own size, its scrollbars included (offsetWidth/offsetHeight; the box has no border or padding): a scrollbar that shows for a
    // moment while the grid grows (before its font refits) never reads as a smaller screen, which sent a second fit and a second redraw.
    const sizeHere = () => fitSize({ width: tv.offsetWidth, height: tv.offsetHeight, ratio, rowRatio, font: fitFontFor(fitFont(), step) });
    // The footer is drawn as it will be once fitted before the size is measured: the fitted line (it can take a second line), and no "scroll
    // sideways" hint (a grid fitted to this screen isn't wider than it). Measured before, the size had a row or two too many, corrected
    // by a second fit once Core's answer drew them. If Core refuses, its answer redraws the line and the next refit the hint.
    // Drawn ahead of Core's answer, so it says so (ahead): an answer that never comes (the socket dropped mid-fit) puts the line back as it was.
    let aheadTimer = null;
    const drawnFitted = () => {
      if (!fitState.you) {
        const before = fitState;
        drawFit({ holder: device, you: true, ahead: true });
        clearTimeout(aheadTimer);
        aheadTimer = setTimeout(() => { if (!signal.aborted && fitState.ahead) drawFit(before); }, FIT_ANSWER_MS);
      }
      if (tw2) tw2.hidden = true;
    };
    let lastTake = 0, sent = "", heldTimer = null;
    function takeSize() {
      if (!typingTakes({ typing, paired: !!paired, holding: lease.holding, refused: fitState.why ?? "", lastTake })) return;
      lastTake = Date.now(); drawnFitted(); const g = sizeHere(); sent = `${g.cols}x${g.rows}`; lease.start(g.cols, g.rows, device);
    }
    function resizeHeld() {
      if (!lease.holding) return;
      clearTimeout(heldTimer);
      heldTimer = setTimeout(() => {
        if (signal.aborted || !lease.holding || !tv.clientWidth) return;
        const g = sizeHere(); if (`${g.cols}x${g.rows}` === sent) return;
        sent = `${g.cols}x${g.rows}`; lease.start(g.cols, g.rows, device);
      }, 250);
    }
    function drawFit(f) {
      fitState = f;
      if (sizeHeld !== !!f.you) { sizeHeld = !!f.you; refit(); }
      // Not ours (someone else holds it, nobody does, or Core refused ours): this page stops renewing, and its leave sends nothing.
      if (!f.you) lease.lost();
      if (!tfit) return;
      // Ours: let our own fit go. Someone else's: "Give the size back", a person's explicit act, which Core honours from any viewer.
      const giveBack = html`<button class="or-btn small" type="button" data-fit-release @click=${() => { if (f.you) { lease.lost(); conn.send({ type: "fit-release" }); } else conn.send({ type: "fit-give-back" }); }}>${FIT_WORDS.undo}</button>`;
      const refused = f.why === "fit_unavailable" ? FIT_WORDS.unavailable : f.why === "fit_bad_size" ? FIT_WORDS.badSize : "";
      render(f.you ? html`<span>${FIT_WORDS.fitted}</span> ${giveBack}`
        : f.holder ? html`<span>${FIT_WORDS.heldBy(f.holder)}</span> ${giveBack}`
        : refused ? html`<span data-fit-refused>${refused}</span>`
        // Offered on this machine's own terminals: a paired machine's older Core would ignore the request without a word.
        : typing && !paired ? html`<button class="or-btn small" type="button" data-fit-start title=${FIT_WORDS.fitTitle} @click=${() => {
            drawnFitted(); const g = sizeHere(); sent = `${g.cols}x${g.rows}`; lastTake = Date.now();
            lease.start(g.cols, g.rows, device);
          }}>${FIT_WORDS.fitFor(device)}</button>` : nothing, tfit);
    }
    drawFit(fitState);
    // Text size (./term-size.mjs): Aa opens Smaller and Larger; a press redraws at once, and while this page holds the agent's size it
    // asks for the size at the new font straight away (larger text, fewer columns). Esc or a press outside closes it.
    const tsBtn = /** @type {HTMLButtonElement | null} */ (el.querySelector("[data-tsize]")), tsPop = /** @type {HTMLElement | null} */ (el.querySelector(".v2a-tsize-pop"));
    if (tsBtn && tsPop) {
      const byButtons = () => /** @type {HTMLButtonElement[]} */ ([...tsPop.querySelectorAll("[data-tsize-by]")]);
      const drawSteps = () => byButtons().forEach((b) => { b.disabled = nextStep(step, Number(b.dataset.tsizeBy)) === step; });
      const showSize = (/** @type {boolean} */ show) => { tsPop.hidden = !show; tsBtn.setAttribute("aria-expanded", String(show)); if (show) drawSteps(); };
      tsBtn.onclick = () => showSize(tsPop.hidden);
      byButtons().forEach((b) => { b.onclick = () => {
        const next = nextStep(step, Number(b.dataset.tsizeBy)); if (next === step) return;
        step = next; ctx.store?.set?.(SIZE_KEY, next); drawSteps(); refit();
        if (lease.holding) { const g = sizeHere(); sent = `${g.cols}x${g.rows}`; lease.start(g.cols, g.rows, device); }
      }; });
      document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !tsPop.hidden) { showSize(false); tsBtn.focus(); } }, { signal });
      document.addEventListener("pointerdown", (e) => { if (!tsPop.hidden && !/** @type {Element} */ (e.target)?.closest?.(".v2a-tsize")) showSize(false); }, { signal });
    }
    // Find in the agent's whole history (./term-find.mjs): Core scrolls this view to each match and says which row it's on; the match is
    // then selected there. Enter goes to the next (older) match, Shift-Enter the previous; Esc or Close goes back to live.
    const tfind = /** @type {HTMLElement | null} */ (el.querySelector("#tfind")), fbox = /** @type {HTMLInputElement | null} */ (el.querySelector("[data-tfind-box]"));
    const fcount = el.querySelector("[data-tfind-count]");
    if (tfind && fbox && fcount) {
      // No answer in FIND_WAIT_MS: the machine's OpenRig is older than Find, and the bar says so rather than wait in silence.
      let waitTimer = /** @type {any} */ (null);
      signal.addEventListener("abort", () => clearTimeout(waitTimer), { once: true });
      const find = finder({ send: (f) => { conn?.send(f); clearTimeout(waitTimer); waitTimer = setTimeout(() => { if (findOpen && !findAnswered) say(FIND_WORDS.old(paired?.machine || ctx.workspace || "this computer")); }, FIND_WAIT_MS); } });
      const say = (/** @type {string} */ w) => { fcount.textContent = w; };
      const showFind = () => { findOpen = true; tfind.hidden = false; if (tback) tback.hidden = true; fbox.focus(); fbox.select(); };
      const closeFind = () => {
        if (!findOpen) return;
        findOpen = false; tfind.hidden = true; clearTimeout(waitTimer); say(""); find.reset(); term.clearSelection(); back.live(); term.focus();
      };
      const go = (/** @type {"search" | "prev"} */ how) => {
        if (!open) { say(FIND_WORDS.down); return; }
        // The same words again move on; changed words start again at the newest match.
        if (how === "prev" && fbox.value === find.text) find.prev(); else find.search(fbox.value);
      };
      el.querySelector("[data-tfind-open]")?.addEventListener("click", showFind, { signal });
      tfind.querySelector("[data-tfind-next]")?.addEventListener("click", () => go("search"), { signal });
      tfind.querySelector("[data-tfind-prev]")?.addEventListener("click", () => go("prev"), { signal });
      tfind.querySelector("[data-tfind-close]")?.addEventListener("click", closeFind, { signal });
      fbox.addEventListener("keydown", (e) => {
        if (e.key === "Enter") { e.preventDefault(); go(e.shiftKey ? "prev" : "search"); }
        else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeFind(); }
      }, { signal });
      // Cmd-F (Ctrl-Shift-F off a Mac) opens it here rather than the browser's find, which can't see the history; plain Ctrl-F stays the agent's.
      document.addEventListener("keydown", (e) => { if (isFindKey(e, mac)) { e.preventDefault(); e.stopPropagation(); showFind(); } }, { signal, capture: true });
      foundHeard = (f) => {
        findAnswered = true;
        // An answer to an earlier Find (a quick Enter, Enter): the latest one is still on its way, and it decides.
        if (!find.latest(f)) return;
        clearTimeout(waitTimer);
        find.heard(f);
        if (!findOpen) return;
        if (!f.total) { say(FIND_WORDS.none(f.searched)); term.clearSelection(); return; }
        say(FIND_WORDS.count(f.index + 1, f.total));
        // After the painted view is parsed (it came first, on the same socket), select the match on its row.
        const words = find.text;
        term.write("", () => {
          if (signal.aborted || f.row < 0) return;
          const y = term.buffer.active.viewportY + f.row, col = matchCell(term.buffer.active.getLine(y), term.cols, words);
          if (col >= 0) term.select(col, y, words.length);
        });
      };
    }
    // The composer (./term-composer.mjs): words to the prompt through this socket, and a picture through Core's image route.
    const form = el.querySelector("#tcompose"), box = el.querySelector("#tcbox"), said = el.querySelector("#tcsaid");
    const sayC = (w) => { if (said) said.textContent = w; };
    if (form && box) {
      // The agent's state now (not from when this view opened): the prompt may have come up since.
      const fresh = () => freshAgent(ctx, a);
      let pictureBusy = false;   // words wait for a picture in flight, so the agent never answers before the picture's path is at the prompt
      // Send's own state and steps (term-composer.mjs composerSender): what it sends is what the box held when Send was pressed.
      const sender = composerSender({ box, open: () => conn.state === "open", fresh, send: (f) => conn.send(f), live: () => back.live(), say: sayC, name: a.name, typed: takeSize, signal });
      // Core reads the screen itself before the words and Enter go: a menu that came up before the agent's state says so holds them
      // back, and they come back to the box (unless the person has started writing something else).
      composerHeld = (why, o) => sender.held(why, o);
      form.onsubmit = (e) => { e.preventDefault(); return sender.submit({ pictureBusy }); };
      const sendPicture = async (file) => {
        if (!file) return;
        // A path typed into a numbered menu could choose an option: while it waits on a choice, answer that first.
        if (waitingOnChoice(await fresh())) { sayC(COMPOSER_WORDS.waiting(a.name)); return; }
        if (pictureBusy) { sayC(COMPOSER_WORDS.pictureBusy); return; }
        pictureBusy = true; sayC(COMPOSER_WORDS.sendingPicture);
        try {
          const pic = await sendablePicture(file);
          const r2 = await ctx.api(`/api/studio/agents/${encodeURIComponent(a.id)}/terminal-image`, { method: "POST", body: { data: await base64Of(pic) } });
          if (r2?.delivered) sender.pictureDelivered();
          sayC(r2?.delivered ? COMPOSER_WORDS.pictureIn : COMPOSER_WORDS.pictureFailed(r2?.why));
        } catch { sayC(COMPOSER_WORDS.pictureFailed("")); }
        finally { pictureBusy = false; }
      };
      el.querySelector("#tcfile")?.addEventListener("change", (e) => { sendPicture(e.target.files?.[0]); e.target.value = ""; }, { signal });
      box.addEventListener("paste", (e) => {
        const item = [...(e.clipboardData?.items ?? [])].find((i) => i.kind === "file" && i.type.startsWith("image/"));
        if (item) { e.preventDefault(); sendPicture(item.getAsFile()); }
      }, { signal });
    }
    signal.addEventListener("abort", () => { lease.stop(); clearTimeout(heldTimer); clearTimeout(sizeTimer); clearTimeout(typeTimer); clearTimeout(talkTimer); ro?.disconnect(); conn.close(); term.dispose(); }, { once: true });
    return;
  }
  // No terminal socket on this Studio: Watch through the agent's own screen text, refreshed while the tab is open.
  const pre = document.createElement("pre"); pre.style.cssText = "margin:0;white-space:pre-wrap"; tv.append(pre);
  for (let first = true, cur = r; !signal.aborted; first = false) {
    const atEnd = first || tv.scrollTop + tv.clientHeight >= tv.scrollHeight - 8;
    pre.textContent = cur.text; if (atEnd) tv.scrollTop = tv.scrollHeight;
    await new Promise((ok) => { const t = setTimeout(ok, 2000); signal.addEventListener("abort", () => { clearTimeout(t); ok(); }, { once: true }); });
    if (signal.aborted) return;
    cur = await ctx.api(infoPath, { signal }); if (signal.aborted) return;
    if (cur.ok === false || !cur.watch) { render(html`<p class="empty">${a.name}'s terminal isn't available here${cur.why ? `: ${cur.why}` : "."}</p>`, mount(el)); return; }
  }
}

// ---------- network agents ----------
// Only what's recorded: disconnected or removed. Nothing else is said (never "connected", never online).
export const CONN = { disconnected: "Disconnected", removed: "Removed" };
export const NET_WAIT_MS = 8000;
// The hub answers /api/studio/network in 4-5 s, and the sidebar and the wall each asked for it (twice when the wall
// refreshed the sidebar), so the sidebar listed the agent only after ~20 s. One shared read per page: a flight in progress is joined, and an
// answer under 15 s old is reused. It carries no view's signal, so one view leaving never cancels another's answer.
// Shared per page render: the sidebar and the main view get the same reader (ctx.api), so it's the key; a new navigation reads afresh.
const netShared = new WeakMap();
/** Whether a network agent's page key is its address (what the page's link carries), not Studio's own id. @param {string} key */
export const netAddressKey = (key) => !!shownAddress(key);
/** The agent a network list holds at exactly this address now, or null (byte-exact; a renamed agent's old address names none).
 *  @param {any} list @param {string} address */
export const netAgentOf = (list, address) => (list && list.ok !== false && Array.isArray(list.agents) ? list.agents.find((a) => a?.address === address) ?? null : null);
// Each listed agent's address by its id, from the latest network list this page read: the page's links carry the address (netHref), and
// the sidebar marks the agent whose page is open (netRowKey). Replaced whole on every read, so an address no agent has now is never in it.
const netAddressById = new Map();
// The reader (a page render's ctx.api) whose read the map is from: a map from an earlier visit may give an address to another agent now.
let netAddressesFrom = /** @type {unknown} */ (null);
const rememberAddresses = (/** @type {any} */ v, /** @type {unknown} */ from) => {
  if (!v || v.ok === false || !Array.isArray(v.agents)) return;
  netAddressById.clear(); netAddressesFrom = from;
  for (const a of v.agents) if (typeof a?.id === "string" && shownAddress(a.address)) netAddressById.set(a.id, a.address);
};
/** A link's agent for the page's address: a network agent's id (net:<id>) as its address (net:<address>) when the list knows it, so the
 *  address bar and a copied link carry the address. Anything else as it is. @param {string} agent */
export const netHref = (agent) => (typeof agent === "string" && agent.startsWith("net:") && netAddressById.has(agent.slice(4)) ? `net:${netAddressById.get(agent.slice(4))}` : agent);
/** The other way, for what the page marks open: net:<address> as net:<id> while an agent has that address now. @param {string} agent */
export function netRowKey(agent) {
  if (typeof agent !== "string" || !agent.startsWith("net:") || !netAddressKey(agent.slice(4))) return agent;
  for (const [id, address] of netAddressById) if (address === agent.slice(4)) return `net:${id}`;
  return agent;
}
/** netRowKey for one sidebar visit: once the page's net:<address> resolves to its row (net:<id>) by this visit's own list read (its reader,
 *  ctx.api), that row stays marked for the visit, even after the agent is renamed while its page is open (its new address isn't the page's
 *  link). Until then each draw asks again: a list from an earlier visit may give the address to another agent now.
 *  @param {string} agent the page's agent, as its link carries it @param {unknown} reader this visit's ctx.api */
export function netRowKeeper(agent, reader) {
  let kept = "";
  return () => { if (kept) return kept; const k = netRowKey(agent); if (k !== agent && netAddressesFrom === reader) kept = k; return k; };
}
export function networkList(ctx, { maxAgeMs = 15_000, now = Date.now } = {}) {
  let netShared1 = netShared.get(ctx.api); if (!netShared1) netShared.set(ctx.api, (netShared1 = { at: 0, value: null, flight: null }));
  return sharedRead(netShared1, ctx, maxAgeMs, now);
}
function sharedRead(netShared, ctx, maxAgeMs, now) {
  if (netShared.value && now() - netShared.at < maxAgeMs) return Promise.resolve(netShared.value);
  return (netShared.flight ??= Promise.resolve(ctx.api("/api/studio/network", { fresh: true }))
    .then((v) => { rememberAddresses(v, ctx.api); if (v && v.ok !== false && !v.why) { netShared.value = v; netShared.at = now(); } return v; })
    .finally(() => { netShared.flight = null; }));
}
// The first of: the read's own answer ({ value } or { error }), or { timedOut: true } after ms. The read itself goes on.
export function raceTimeout(read, ms) {
  let timer;
  const wrapped = Promise.resolve(read).then((value) => ({ value }), (error) => ({ error }));
  return Promise.race([wrapped, new Promise((ok) => { timer = setTimeout(() => ok({ timedOut: true }), ms); })]).finally(() => clearTimeout(timer));
}
/** True when the host says this Studio has no network (ctx.has, from /api/studio/info): Agents asks for no network agents (views.mjs).
 *  An older shell without ctx.has keeps asking. */
export const noNetwork = (ctx) => typeof ctx?.has === "function" && !ctx.has("network");
/** The agent's name on an exchange matched to it by address alone (the module's addressOnly): the same words as Sent's.
 *  @param {string} name */
export const byAddressOnly = (name) => `${name} (matched by address only)`;
// A sent message's RECORDED state in the network's own words: Waiting, "Claimed by <agent> · <when>",
// Done. An agent behind a rig's connector (its app 'openrig') is claimed by that connector
// before the seat starts, so its claim reads "Delivered to <agent>'s rig", never "Claimed". A request passed on to someone else reads
// "Delegated to another agent" (the list hides where it went). A failed delivery isn't recorded, so never shown.
const plainState = (st) => st ? st.charAt(0).toUpperCase() + st.slice(1).replace(/[-_]+/g, " ") : NOT_KNOWN;
/** Whether a network agent is a rig's seat behind Core's connector (its roster app 'openrig'), whose claim is the connector's. @param {unknown} app */
export const bridgedApp = (app) => app === "openrig";
/** A request passed on: Core's state 'handed-off', or 'done' closed as handed_off_to. @param {any} q */
const delegated = (q) => q?.state === "handed-off" || (q?.state === "done" && q?.closureReason === "handed_off_to");
/** @param {any} q @param {string} name @param {unknown} [app] the recipient's roster app */
export function sentStatus(q, name, app = null) {
  const st = String(q?.state ?? "");
  if (delegated(q)) return "Delegated to another agent";
  if (st === "blocked") return "Waiting on something else";
  const at = q?.claimedAt ? when(q.claimedAt) : "";
  const claimed = bridgedApp(app) ? `Delivered to ${name}'s rig` : `Claimed by ${name}`;
  if (at) return `${claimed} · ${at}`;
  if (st === "pending") return "Waiting";
  if (st === "in-progress") return claimed;
  if (st === "done") return q.answer || q.answerTruncated ? "" : "Done";
  return plainState(st);
}
// The same exchange as a Work row's state. @param {any} q @param {unknown} [app] the recipient's roster app
export function workState(q, app = null) {
  const st = String(q?.state ?? "");
  if (delegated(q)) return "Delegated";
  if (st === "blocked") return "Waiting on something else";
  if (st === "done") return "Done";   // answered or not (Answered became Done); the answer shows in the conversation
  if (q?.claimedAt || st === "in-progress") return bridgedApp(app) ? "Delivered" : "Claimed";
  if (st === "pending") return "Waiting";
  return plainState(st);
}
// One exchange in the thread: what you sent ("You · <time>", its sent time is tsCreated), its recorded state, then the answer under it.
// A compact row can arrive with no summary: it reads "Message", never a blank.
// renderedMessage is markdown()'s output (escape-first), the one trusted HTML here; answer is a template.
// from: through Core's binding a request is the team's lead agent's, so its row says "From <lead> · <time>".
export function threadItem(q, name, answer = /** @type {unknown} */ (""), renderedMessage = "", app = /** @type {unknown} */ (null), from = /** @type {string | null} */ (null)) {
  const at = q?.at ? when(q.at) : "";
  // An exchange from before rows carried the agent's connection is this agent's by its address only, which another agent may
  // have held then: every line that names the agent says so, never that this agent wrote it.
  name = q?.addressOnly === true ? byAddressOnly(name) : name;
  const value = typeof q?.text === "string" ? q.text : q?.summary;
  // An older message outside the 12 newest (textNotLoaded: never read) is drawn compactly, with no error: a retry wouldn't load it, and
  // its state and time are in Work. Only a read that was tried and failed (textUnavailable) says so and offers Check again.
  const notice = q?.textNotLoaded && !q?.textUnavailable ? nothing : q?.textUnavailable ? html`<p class="sub">The full message couldn’t be read.</p><button class="btn ghost sm" type="button" data-message-retry>Check again</button>` : q?.textTruncated ? html`<p class="sub">${q.text?.length ? `Only the first ${q.text.length.toLocaleString()} of ${Number(q.textLength).toLocaleString()} characters of this message show here.` : `This message is too long to show here (${Number(q.textLength).toLocaleString()} characters).`}</p>` : nothing;
  const text = html`${renderedMessage ? trusted(renderedMessage) : value ? (typeof q?.text === "string" ? html`<span style="white-space:pre-wrap">${value}</span>` : value) : html`<span class="muted">Message</span>`}${notice}`;
  if (q?.direction === "received") return html`<div class="msg"><span class="lab">${name}${at ? " · " + at : ""}</span><div class="bub">${text}</div></div>`;
  const status = sentStatus(q, name, app);
  return html`<div class="msg me"><span class="lab">${from ? NWORDS.fromLead(from, at) : `You${at ? " · " + at : ""}`}</span><div class="bub">${text}</div>${status ? html`<span class="sub">${status}</span>` : nothing}</div>${
    answer ? html`<div class="msg"><span class="lab">${name}</span>${answer}</div>` : nothing}`;
}
/** The network agent's header line ('<App> · <Whose> · on the <network> network', leaving out
 *  absent parts). Whose: the structured owner's words, else the network's recorded label. The network's 'The network owner's' only says the owner ISN'T
 *  known, so the header drops it ); About still says "Owner not known".
 *  Only the network's fixed generic phrases change case here; recorded person/team names keep their spelling. @param {any} a @param {string} networkName */
export function netHeaderLine(a, networkName = "") {
  const app = netApp(a), recordedWhose = netWhose(a);
  const whose = whoseWords(a) || (recordedWhose === "The network owner's" ? ""
    : ["The network's shared agent", "A reviewer's"].includes(recordedWhose ?? "") ? recordedWhose.charAt(0).toLowerCase() + recordedWhose.slice(1)
    : recordedWhose) || "";
  return headerLine({ app: app?.name ?? "", whose, network: networkName });
}
const whoseWords = (a) => a.owner?.role === "shared" ? "shared, run by OpenRig" : a.owner?.role === "yours" ? "yours" : a.owner?.label ? `${a.owner.label}'s` : "";

// A long Work title, clipped at a word boundary with "…" (never mid-word; one unbroken word longer than the limit is the only cut inside one).
export function clipTitle(v, max = 120) {
  const t = String(v ?? "").replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  const cut = t.lastIndexOf(" ", max);
  return (cut > 0 ? t.slice(0, cut) : t.slice(0, max)).replace(/[\s,;:.\-–—]+$/, "") + "…";
}

// A network Work row's title: clipped, with the whole title on hover; a row with no summary reads "Message · <time>".
export function netWorkTitle(q) {
  const full = String(q?.summary ?? "").replace(/\s+/g, " ").trim();
  // A summary the network module really cut (summaryTruncated) ends at a word with "…", as Work's Sent view does.
  const cutAtWord = (t) => { const i = t.lastIndexOf(" "); return (i > 0 ? t.slice(0, i) : t).replace(/[\s,;:.\-–—]+$/, "") + "…"; };
  const shown = q?.summaryTruncated === true && full && clipTitle(full) === full ? cutAtWord(full) : clipTitle(full);
  return html`<b style="font-weight:500" title=${shown !== full ? full : nothing}>${shown || `Message${q?.at && when(q.at) ? " · " + when(q.at) : ""}`}</b>`;
}

const networkSends = new Map();
/** Under the box, for an agent the roster says is disconnected: the hub's own sentence when it gives one, else ours; "" when connected. @param {any} a @param {string} name */
export const offlineLine = (a, name) => (a?.connection === "disconnected" ? (typeof a.unavailable === "string" && a.unavailable ? a.unavailable : NWORDS.waitsForReconnect(name)) : "");
/** Whether the request a composer sent has an outcome now (answered, failed or withdrawn), so its "Waiting" can go. @param {any} requests @param {string} id */
export const requestsEnded = (requests, id) => Array.isArray(requests) && requests.some((q) => q?.id === id && ["done", "failed", "canceled"].includes(q.state));
/**
 * A network agent and the agent here it hears from (Core's binding: sentAs, by its seat sentAsAddress) when they share a short name: Live's
 * one naming rule over both addresses, so the thread and composer read them apart ("dev-build · beta sees this from dev-build · alpha").
 * The binding's own seat is that agent; this Studio's lead stands in only where an older host doesn't serve the seat, and only when its short
 * name is sentAs. A machine with no kernel has no lead, and the binding still names its agent. This computer's own kernel member (its
 * Operator or Advisor) needs no pair: it's "your Operator" (sentAsLine), and Live's rule would name both by their addresses' locations, ids.
 * -> { pair: ((a) => string) | null, seat }
 * @param {{ name: string, address?: unknown, sentAs?: string | null, sentAsAddress?: unknown, lead?: unknown }} o
 */
export function bindingPair({ name, address, sentAs, sentAsAddress, lead }) {
  const bound = typeof sentAsAddress === "string" && sentAsAddress ? sentAsAddress : "";
  const seat = bound || (typeof lead === "string" && lead && sentAs && lead.split("@")[0] === sentAs ? lead : "");
  const pair = sentAs && sentAs === name && seat && !kernelNameOf(seat) && typeof address === "string" && address && address !== seat ? namesOf([address, seat]) : null;
  return { pair, seat };
}
/**
 * The composer's line on who a request comes from: the plain one when the team's lead has the same name here and on the
 * network; else the name the person knows, then the network's once.
 * @param {string} agent @param {string} sentAs the lead's name on the network @param {string | null | undefined} lead this Studio's lead seat
 * @param {string} network @param {boolean} [isLead] false on a machine with no lead (no kernel): the line names no title
 * @param {unknown} [from] the binding's own seat (sentAsAddress): this computer's Operator or Advisor reads "your Operator", by its kernel
 *   name, never as a team's lead agent
 */
export function sentAsLine(agent, sentAs, lead, network = "", isLead = true, from = "") {
  const kernel = kernelNameOf(from);
  if (kernel) return NWORDS.sentAsKernel(agent, kernel);
  const here = typeof lead === "string" ? lead.split("@")[0] : "";
  if (!isLead) return NWORDS.sentAsPlain(agent, sentAs);
  return here && here !== sentAs ? NWORDS.sentAsRenamed(agent, here, sentAs, network) : NWORDS.sentAs(agent, sentAs);
}
/**
 * A network agent renamed while its page is open: the head's address line, the page's key, its tabs, Work's links to its items, About's
 * Address and what its Copy copies, and its way back to the network's page follow its address now. Its thread, drafts and sends stay keyed by its id. Nothing changes for what isn't an
 * address.
 * @param {any} el the page @param {unknown} address its address now
 * @param {{ tabHref: (tab: string) => string, refHref: (ref: string) => string, backHref: () => string }} links each tab's link, an item's
 *   link, and the way back's ("" for none), by that address
 */
export function followAddress(el, address, { tabHref, refHref, backHref }) {
  if (typeof address !== "string" || !shownAddress(address)) return;
  const line = el.querySelector("[data-agent-address]"), page = el.querySelector("[data-agent-page]");
  if (line && line.textContent !== address) line.textContent = address;
  if (!page || page.getAttribute("data-agent-page") === address) return;
  page.setAttribute("data-agent-page", address);
  for (const t of el.querySelectorAll(".v2a-tabs [data-tab]")) t.setAttribute("href", tabHref(t.getAttribute("data-tab") ?? ""));
  for (const r of el.querySelectorAll("[data-net-ref]")) r.setAttribute("href", refHref(r.getAttribute("data-net-ref") ?? ""));
  const field = el.querySelector("[data-address-field]"), code = field?.querySelector("code"), copy = field?.querySelector("[data-copy-address]");
  if (code) code.textContent = address;
  if (copy) copy.setAttribute("data-copy-address", address);
  // An address the network page can't be opened by has no way back, never the old one (which may be another agent's now).
  const back = el.querySelector("[data-network-agent-link]"), href = back ? backHref() : "";
  if (back) { if (href) back.setAttribute("href", href); else back.remove(); }
}
export async function networkAgent(el, key, route, ctx, signal, opts = {}) {
  const tab = NET_TABS.some(([t]) => t === route.tab) ? route.tab : "conv";
  // Its thread keeps itself current (its own poll), as a local agent's does: not redrawn under a person reading back (#5340).
  if (tab === "conv") ctx.live?.();
  // The page's address names the agent by its address (net:<address>, what a person sees and copies): it's resolved to the agent's id
  // (keyed by its connection) through the network's current list, before anything is read by that id. An address no agent has now (a
  // renamed agent's old one) opens the not-found state below: no redirect, no alias. Studio's own id (net:<id>) is taken as it is.
  const byAddress = netAddressKey(key);
  const first = byAddress ? await networkList(ctx) : null; if (signal.aborted) return;
  const id = byAddress ? netAgentOf(first, key)?.id ?? "" : key;
  const reqUrl = `/api/studio/network/${encodeURIComponent(id)}/requests`;
  // Its direct messages with other agents (read-only; never work, so the Work tab doesn't read them): a failed read is unread, with its line.
  const dmUrl = `/api/studio/network/${encodeURIComponent(id)}/messages`;
  // A failed call to this Studio's own route is an unread set (the line says so), never none; null stays for tabs that don't read them.
  const readDms = () => Promise.resolve().then(() => ctx.api(dmUrl, { signal })).then(dmsOf, () => UNREAD_DMS);
  // The messages are read on their own (dmPacer), never with the requests: a slow or failed messages read holds neither the page, its
  // requests refresh, nor a send's settling. dmsNow is the latest messages read (READING_DMS, with its own line, until one answers); lastReqs the latest requests read,
  // which a messages read that lands is drawn beside (only once the page has drawn).
  let dmsNow = /** @type {any} */ (READING_DMS), lastReqs = /** @type {any} */ (null), redrawDms = /** @type {((d: any) => Promise<void>) | null} */ (null);
  const dms = dmPacer(async () => {
    const d = await readDms(); if (signal.aborted) return;
    dmsNow = d; if (redrawDms) await redrawDms(d);
  }, { everyMs: NET_DMS_MS });
  if (id && tab === "conv") void dms.now();
  // Its requests with other agents and people, read the same way on a pacer of their own (each can wait on the account too): a failed read
  // is unread, with its own line; one in flight holds nothing. workNow is the latest (READING_WORK until one answers).
  const workUrl = `/api/studio/network/${encodeURIComponent(id)}/work`;
  const readWork = () => Promise.resolve().then(() => ctx.api(workUrl, { signal })).then(workOf, () => UNREAD_WORK);
  let workNow = /** @type {any} */ (READING_WORK);
  const work = dmPacer(async () => {
    const w = await readWork(); if (signal.aborted) return;
    workNow = w; if (redrawDms) await redrawDms(dmsNow);
  }, { everyMs: NET_DMS_MS });
  if (id && tab === "conv") void work.now();
  const [list, reqs] = id ? await Promise.all([first ?? networkList(ctx), tab === "about" ? null : ctx.api(reqUrl, { signal })])
    : [first, null]; if (signal.aborted) return;
  // A stale list (the hub couldn't be read: its last good read, core.mjs lastGood) still shows the agent, greyed.
  const stale = !!list && list.ok !== false && !!list.why && list.stale === true;
  const a = !id || list.ok === false || (list.why && !stale) ? null : list.agents.find((x) => x.id === id);
  // Its why alone: "Showing the list as of" belongs only where that list is shown (a stale list shows this agent, below).
  if (!a) { render(html`<div class="pad"><p class="muted">${list.why ? String(list.why) : "This network agent isn't available here."}</p></div>`, mount(el)); return; }
  // Through Core's binding (sentAs): who this agent sees a request from.
  const sentAs = typeof list.sentAs === "string" && list.sentAs ? list.sentAs : null;
  const networkName = list.network?.name ? String(list.network.name) : "";
  // Its name without the network's label suffix, everywhere it shows here.
  const name = netName(a);
  // This agent and the team's lead it hears from, when they share a short name (one dev-build here, another on the network): read apart by
  // Live's one rule, each by its address, wherever the thread and composer name both ("dev-build · beta sees this from dev-build · alpha").
  const { pair, seat: leadSeat } = bindingPair({ name, address: a.address, sentAs, sentAsAddress: list.sentAsAddress, lead: ctx.lead });
  // This computer's own Operator or Advisor sends as "your Operator", in the thread as in the composer (sentAsLine).
  const kernelFrom = kernelNameOf(list.sentAsAddress);
  const shownName = pair ? pair(a.address) : name, shownSentAs = pair ? pair(leadSeat) : sentAs && kernelFrom ? `your ${kernelFrom}` : sentAs;
  // Header: the name, then only what's known, in words: its app, whose it is, which network.
  // '<App> · <Whose> · on the <network> network', leaving out absent parts; the app's own logo when known.
  const app = netApp(a);
  const sub = netHeaderLine(a, networkName);
  const last = a.lastCallAt || a.checkedInAt;
  // Own-lead dedupe: done by the host (GET /api/studio/network drops the entry bound to this workspace's lead), never here by name.
  // The same frame as a machine's agent: breadcrumb (its network location), mark, name and the state chip in the network
  // side's words (stateOf: Active · t, Idle since, Disconnected, On), the line under it, and the kit's tabs.
  const where = groupOf({ app: app?.id ?? a.app ?? null, group: a.group }), st = stale ? stateOf({ kind: "", seen: true, seenAt: list.asOf })
    : stateOf({ kind: "", last: a.lastCallAt || null, checkedIn: a.checkedInAt || null, net: true, connection: a.connection ?? null, app: a.app ?? null });
  // Its location: where the network's agents are listed.
  const crumbs = html`<nav class="or-crumbs v2a-crumbs" aria-label="Breadcrumb"><ol><li><a href=${agentsLink({ scope: scopeKey.loc(where) })}>${NET_LOC[where]}</a></li><li aria-current="page" data-crumb-agent>${name}</li></ol></nav>`;
  const title = html`<h1 class="v2a-title"><span class="v2a-mark" aria-hidden="true">${pi(app?.id ?? a.app)}</span><span class="v2a-name">${name}</span>${stateChipTpl({ kind: st.kind, cls: st.cls, words: st.words, line: st.line }, { net: true })}</h1>`;
  const netTabs = NET_TABS.map(([t, lab]) => html`<a href=${ctx.href({ agent: "net:" + id, tab: t })} data-tab=${t} aria-current=${tab === t ? "page" : nothing}>${lab}</a>`);
  // The same agent's page on openrig.ai, on the same tab: only with openrig.ai's own https address (the account link or an enrollment).
  // By its address (?view=agents&agent=<address>), the key both apps know it by: never a slug.
  const netPage = ctx.cloud?.site ? { url: `${ctx.cloud.site}/account${ctx.cloud.net ? `?n=${encodeURIComponent(ctx.cloud.net)}` : ""}` } : null;
  const back = networkAgentLink({ network: netPage, seat: a.address ?? "", label: NWORDS.onOpenrig, section: tab });
  // The page names the agent by its address (data-agent-page; its state stays keyed by its id), and its head shows the address under the
  // title, muted monospace.
  render(html`<div class="agentview v2a" data-agent-page=${a.address ?? id}><header class="v2a-head"><div class="v2a-headtext"><div class="v2a-phonenav v2-phone-only" data-phone-nav></div>${crumbs}${title}${addressLine(a.address)}<p class="v2a-sub" data-subline>${sub.charAt(0).toUpperCase() + sub.slice(1)}</p>${html`<p class="v2a-note" role="status" data-stale ?hidden=${!stale}>${stale ? NWORDS.asOf(String(list.why), list.asOf ? hhmm(list.asOf) : "") : ""}</p>`}</div>${back ? html`<div class="v2a-actions">${trusted(back)}</div>` : nothing}</header><nav class="or-tabs v2a-tabs" aria-label=${PWORDS.tabs}>${netTabs}</nav><div id="nb" class="v2a-body"></div></div>`, mount(el));
  // The page follows the roster while it's open, on every tab: the head's stale note and state chip ("Disconnected" stayed 80 s after the
  // agent reconnected and answered) and, renamed, everything that names it by its address (followAddress). networkList is the page's
  // shared read, re-read at most every 15 s, so this adds no extra load. Conversation also updates its own lines from the same read
  // (onRoster).
  let shownState = st.kind, onRoster = (/** @type {any} */ _now) => {};
  const followRoster = async () => {
    const l = await networkList(ctx); if (signal.aborted || l?.ok === false || (l?.why && l.stale !== true) || !Array.isArray(l?.agents)) return;
    const staleNow = l.stale === true && !!l.why;
    const notice = el.querySelector("[data-stale]");
    if (notice) { notice.textContent = staleNow ? NWORDS.asOf(String(l.why), l.asOf ? hhmm(l.asOf) : "") : ""; notice.hidden = !staleNow; }
    const now = l.agents.find((/** @type {any} */ x) => x.id === id);
    onRoster(now); if (!now) return;
    // Renamed while the page is open: the same agent (its id, so its thread, drafts and sends stay), shown and linked at its new address.
    followAddress(el, now.address, { tabHref: (t) => ctx.href({ agent: `net:${now.address}`, tab: t }),
      refHref: (ref) => ctx.href({ agent: `net:${now.address}`, tab: "conv", ref }),
      backHref: () => networkAgentLinkHref({ network: netPage, seat: now.address, section: tab }) });
    const ns = staleNow ? stateOf({ kind: "", seen: true, seenAt: l.asOf }) : stateOf({ kind: "", last: now.lastCallAt || null, checkedIn: now.checkedInAt || null, net: true, connection: now.connection ?? null, app: now.app ?? null });
    if (ns.kind === shownState) return;
    shownState = ns.kind;
    const chip = el.querySelector("[data-net-state]");
    // The header is drawn once (never re-rendered by lit afterwards), so its chip is updated in place.
    if (chip) {
      const dot = globalThis.document.createElement("span"); dot.className = `or-dot ${ns.cls}`; dot.setAttribute("aria-hidden", "true");
      chip.replaceChildren(dot, globalThis.document.createTextNode(ns.words));
      chip.setAttribute("data-net-state", ns.kind); chip.classList.toggle("ok", ns.cls === "working");
    }
  };
  let headTimer; const followHead = async () => { if (signal.aborted) return; await followRoster().catch(() => {}); if (!signal.aborted) headTimer = setTimeout(followHead, 2000); };
  headTimer = setTimeout(followHead, 2000); signal.addEventListener("abort", () => clearTimeout(headTimer), { once: true });
  const body = el.querySelector("#nb");
  // On a phone: back to where the network's agents are listed, and the switch to another of them (phone-nav.mjs).
  phoneNav(el.querySelector("[data-phone-nav]"), { ctx, signal, current: { id: "net:" + id, name }, loc: where, tab });
  if (tab === "about") { render(aboutTable(networkAboutRows(a, { network: networkName }), name), body); return; }
  if (tab === "work") {
    const rows = netReadOf(reqs).rows ? (reqs.requests ?? []).filter((q) => q.direction === "sent") : [];
    render(html`<div class="pad"><div class="card tblw"><table class="tbl qtbl"><thead><tr><th>Item</th><th>State</th><th class="hide-p">Sent</th></tr></thead><tbody>${
      rows.length ? rows.map((q) => html`<tr><td><a href=${ctx.href({ agent: "net:" + id, tab: "conv", ref: q.id })} data-net-ref=${q.id}>${netWorkTitle(q)}</a>${q.addressOnly === true ? html` <span class="muted">· matched by address only</span>` : nothing}</td><td><span class="chip">${workState(q, a.app)}</span></td><td class="hide-p muted">${q.at ? when(q.at) : ""}</td></tr>`)
        : html`<tr><td colspan="3" class="muted">${reqs.ok === false || reqs.why ? reqs.why : `You haven't sent ${name} anything yet.`}</td></tr>`}</tbody></table></div><p class="sub" style="margin-top:8px">What you've sent ${name}</p>${reqs.bounded ? html`<p class="sub">Showing the most recent messages; there are more.</p>` : nothing}</div>`, body);
    return;
  }
  markShort(el.querySelector(".agentview"), signal);
  render(html`<p class="sub" id="nread-note" role="status" hidden></p><div class="conv-b" id="nthread"></div>${
    html`<div class="composer" style="padding:12px 24px 16px"><form class="box" id="nreq"><textarea name="text" aria-label="Message ${name}" placeholder="Message ${name}…"></textarea><button class="btn pri" type="submit">Send</button></form>${sentAs ? html`<span class="sub" data-sent-as>${sentAsLine(shownName, shownSentAs, pair ? null : ctx.lead, networkName, typeof ctx.lead === "string" && !!ctx.lead, list.sentAsAddress)}</span>` : nothing}<span class="sub" id="nconn" role="status">${offlineLine(a, name)}</span><span class="sub">Each message is tracked as an item, so it shows in Work too.</span><span class="sub" id="nsent" role="status"></span><button class="btn ghost sm" id="ncheck" type="button">Check again</button></div>`}`, body);
  const f = body.querySelector("#nreq"), out = body.querySelector("#nsent"), history = body.querySelector("#nthread");
  const draftKey = "network-draft:" + id;
  // echo: the message just sent, shown in the thread at once ("Sending…") until the request's own row has it; a refused one stays with Retry.
  // unsent: the messages that didn't go (refused) or may have (unconfirmed), each its own bubble, oldest first; echo is only the one on its way.
  const send = networkSends.get(id) ?? { pending: false, status: "", id: /** @type {string | null} */ (null), echo: /** @type {{ text: string, phase: string } | null} */ (null),
    unsent: /** @type {{ key: number, text: string, phase: "failed" | "unconfirmed" | "sending", why: string, at: number }[] | null} */ (null) }; networkSends.set(id, send);
  const ndrafts = kept(ctx);   // Network drafts are kept in this browser too
  // Messages that didn't go (refused) or may have (unconfirmed) are kept in this browser until each is resolved, as a local seat's are
  // (keepUnconfirmed): the box cleared when each was sent, so its bubble is the only copy of its words. Each stays its own bubble, the newest
  // UNCONFIRMED_KEPT within UNCONFIRMED_MAX_MS, across a reload and across later sends of other messages; never into the box over newer
  // typing, and nothing sends one again by itself. One leaves only when its own Retry is accepted, or the thread has it (unconfirmed). While
  // its Retry is on its way it stays in place, Sending, but isn't kept: a reload then can't offer Retry for words that may have landed.
  const unsentKey = "network-unsent:" + id;
  let unsentKeys = 0;
  if (!send.unsent) {
    const saved = ndrafts.get(unsentKey, null);
    send.unsent = (Array.isArray(saved) ? saved : []).filter((k) => k && typeof k.text === "string" && k.text && (k.phase === "failed" || k.phase === "unconfirmed")
      && Number.isFinite(k.at) && Date.now() - k.at < UNCONFIRMED_MAX_MS).slice(-UNCONFIRMED_KEPT)
      .map((k) => ({ key: ++unsentKeys, text: k.text, phase: k.phase, why: k.phase === "failed" && typeof k.why === "string" ? k.why : "", at: k.at }));
    if (!send.pending && send.unsent.at(-1)?.phase === "unconfirmed") send.status = NET_UNCONFIRMED;
  } else unsentKeys = Math.max(0, ...send.unsent.map((u) => u.key));
  const unsentList = () => /** @type {NonNullable<typeof send.unsent>} */ (send.unsent);
  const keepUnsent = () => { const u = unsentList().slice(-UNCONFIRMED_KEPT); send.unsent = u; const k = u.filter((x) => x.phase !== "sending");
    ndrafts.set(unsentKey, k.length ? k.map(({ text, phase, why, at }) => ({ text, phase, why, at })) : ""); };
  const addUnsent = (/** @type {string} */ text, /** @type {"failed" | "unconfirmed"} */ phase, why, /** @type {number} */ at) => { unsentList().push({ key: ++unsentKeys, text, phase, why: why ?? "", at }); keepUnsent(); };
  // An unconfirmed message that did land: once the thread has it (a request you sent, the same words, made at or after it was sent, a
  // minute's clock skew allowed), its "Not confirmed yet" bubble and its kept copy go, as the local path drops an echo the conversation has.
  const landed = (/** @type {any[]} */ rows) => {
    const sent = (rows ?? []).filter((q) => q?.direction === "sent" && typeof q.text === "string");
    const before = unsentList().length;
    send.unsent = unsentList().filter((u) => u.phase !== "unconfirmed"
      || !sent.some((q) => q.text.trim() === u.text.trim() && (!q.at || (Date.parse(q.at) || 0) >= u.at - 60_000)));
    if (send.unsent.length === before) return false;
    keepUnsent(); return true; };
  f.text.value = ndrafts.get(draftKey, "");
  f.text.oninput = () => { ndrafts.set(draftKey, f.text.value); opts.onDraft?.(); };
  const controls = () => {
    const draft = ndrafts.get(draftKey, ""); if (f.text.value !== draft) f.text.value = draft;
    // The box stays usable while a message sends; Send waits for the one in flight.
    f.text.disabled = false; f.querySelector("button").disabled = send.pending; out.textContent = send.status;
  };
  controls();
  let previous = null, renderVersion = 0, readVersion = 0, readNotice = "";
  const updateReadNotice = () => {
    const notice = body.querySelector("#nread-note"), header = el.querySelector("[data-stale]");
    notice.textContent = readNotice;
    notice.hidden = !readNotice || (!!header && !header.hidden && header.textContent === readNotice);
  };
  const expanded = new Set(); let focused = false;
  // The thread draws with lit-html: each exchange is a row keyed by its id, so a read that changes one exchange updates that row
  // and the reader's place holds. Show all / Show less redraws from the last read, without a new one.
  let shown = null;
  const answerTpl = ({ q, i, md, long }) => {
    const open = expanded.has(q.id);
    return html`<div class="bub"><div id="network-answer-${i}" data-answer-body="${i}" style="position:relative${long && !open ? ";max-height:144px;overflow:hidden" : ""}">${md}</div>${
      long ? html`<button class="btn ghost sm" type="button" data-answer-toggle="${i}" aria-controls="network-answer-${i}" aria-expanded="${open}" @click=${() => toggle(q.id)}>${open ? "Show less" : "Show all"}</button>` : nothing}${
      q.answerTruncated ? html`<p class="sub">${q.answer?.length ? `Only the first ${q.answer.length.toLocaleString()} of ${Number(q.answerLength).toLocaleString()} characters of this answer show here.` : `This answer is too long to show here (${Number(q.answerLength).toLocaleString()} characters).`}</p>` : nothing}</div>`;
  };
  const rowTpl = (x) => html`<div data-message-id="${x.q.id}" tabindex="-1" style="display:flex;flex-direction:column;gap:16px;flex:none">${x.q.dm ? threadMessage(x.q.dm, x.q.at ? when(x.q.at) : "", pair)
    : x.q.work ? threadRequest(x.q.work, x.q.at ? when(x.q.at) : "", pair) : threadItem(x.q, shownName, x.md === null ? "" : answerTpl(x), x.message, a.app, shownSentAs)}</div>`;
  // The messages that weren't sent, or may not have been, each its own bubble; then the one being sent, last in the thread.
  const unsentTpl = (/** @type {NonNullable<typeof send.unsent>[number]} */ u) => u.phase === "sending"
    ? html`<div class="msg me" data-pending style="opacity:.6"><span class="lab">You · ${ECHO_WORDS.sending}</span><div class="bub"><span style="white-space:pre-wrap">${u.text}</span></div></div>`
    : u.phase === "failed"
    ? html`<div class="msg me" data-pending data-failed><span class="lab">You · ${ECHO_WORDS.failed}</span><div class="bub"><span style="white-space:pre-wrap">${u.text}</span></div><span class="sub" role="alert" data-pending-failed>${u.why ? html`${u.why} ` : nothing}<button class="or-link" type="button" data-net-retry=${String(u.key)}>${ECHO_WORDS.retry}</button></span></div>`
    : html`<div class="msg me" data-pending style="opacity:.6"><span class="lab">You · ${ECHO_WORDS.unconfirmed}</span><div class="bub"><span style="white-space:pre-wrap">${u.text}</span></div></div>`;
  const echoTpl = () => html`${repeat(unsentList(), (u) => u.key, unsentTpl)}${!send.echo ? nothing
    : html`<div class="msg me" data-pending style="opacity:.6"><span class="lab">You · ${ECHO_WORDS.sending}</span><div class="bub"><span style="white-space:pre-wrap">${send.echo.text}</span></div></div>`}`;
  const paint = () => {
    const { r, rows } = shown ?? { r: { ok: true }, rows: [] }, keys = messageKeys(rows.map((x) => x.q));
    render(r.ok === false ? html`<p class="muted small">${r.why}</p>${echoTpl()}` : html`${r.bounded ? html`<p class="sub">Showing the most recent messages; there are more.</p>` : nothing}${dmsLine(r.dms)}${workLine(r.work)}${
      rows.length ? repeat(rows, (x, k) => keys[k], rowTpl) : send.echo || unsentList().length || r.requestsUnread || !workAnsweredNone(r.work) || !dmsAnsweredNone(r.dms) ? nothing : html`<p class="muted small">No messages between you yet.</p>`}${echoTpl()}${((o) => (o && a.address && r.work?.available !== true ? html`<p class="muted small" data-others-in-work>${o.before}<a href=${ctx.href({ work: { agent: a.address } })}>${o.link}</a>.</p>` : nothing))(othersInWork(r, name))}${r.why && r.stale !== true ? html`<p class="sub">${r.why}</p>` : nothing}`, history);
    // A refused message's Retry sends it again as itself, in its own place.
    for (const retry of history.querySelectorAll("[data-net-retry]")) retry.onclick = () => {
      const u = unsentList().find((x) => String(x.key) === retry.getAttribute("data-net-retry")); if (u?.phase === "failed") void sendNow(u.text, null, u);
    };
    for (const button of history.querySelectorAll("[data-message-retry]")) button.onclick = refresh;
  };
  const toggle = (qid) => { if (expanded.has(qid)) expanded.delete(qid); else expanded.add(qid); paint(); };
  let keptRead = /** @type {any} */ (null);   // the last requests read that could be read (threadRead)
  // settles: false for a redraw a messages read made from the requests already read, which settles nothing a second time.
  const draw = async (/** @type {any} */ r, { settles = true } = {}) => {
    if (signal.aborted) return; controls();
    const said = netReadOf(r);
    readNotice = said.notice; updateReadNotice();
    // The messages read on its own: a requests read that failed hides neither them nor a later read's (threadRead).
    const t = threadRead(r, keptRead); keptRead = t.kept;
    if (!t.r) return;
    r = t.r;
    // The composer's "Waiting" belongs to the request it sent: once that request is answered (or ends), it clears.
    // Only a read made now settles a send: the last good requests, shown while a refresh fails, never stand as its receipt.
    if (settles && !r.requestsUnread && send.id && requestsEnded(r.requests, send.id)) { send.id = null; send.status = ""; controls(); }
    if (settles && !r.requestsUnread && landed(r.requests)) { if (send.status === NET_UNCONFIRMED && !unsentList().some((u) => u.phase === "unconfirmed")) send.status = ""; controls(); paint(); }
    const next = JSON.stringify(r); if (next === previous) return; previous = next;
    const version = ++renderVersion, cache = new Map(), rows = [];
    const requests = r.requests ?? [];
    const live = new Set(requests.map((q) => q.id));
    for (const id of expanded) if (!live.has(id)) expanded.delete(id);
    // One thread, oldest first, whatever order the module returns (it scrolls to the newest at the end); the agent's direct messages
    // and its requests with other agents and people sit among the requests by their own time (never one this Studio sent twice).
    const ordered = threadEntries(requests, r.dms?.available === true ? r.dms.messages : [], r.work?.available === true ? r.work.requests : []);
    for (const { q, i } of ordered) {
      if (q.dm || q.work) { rows.push({ q, i, md: null, long: false, message: "" }); continue; }
      let md = null, long = false;
      if (q.direction !== "received" && (q.answer || q.answerTruncated)) {
        // Use the same escape-first Markdown view as conversations. Availability reads remain bounded across the list.
        try { md = trusted(await markdown(q.answer ?? "", { ctx, signal, cache, breaks: true })); }
        catch { md = html`<div style="white-space:pre-wrap">${q.answer ?? ""}</div>`; }
        if (signal.aborted || version !== renderVersion) return;
        long = (q.answer?.length ?? 0) > 600 || String(q.answer ?? "").split("\n").length > 6;
      }
      const value = typeof q.text === "string" ? q.text : q.summary;
      let message = "";
      // A received message is another agent's queue body, often hard-wrapped at ~120-140 columns; only what the person
      // sent keeps its typed lines, and agent prose keeps its paragraphs.
      if (value) { try { message = await markdown(value, { ctx, signal, cache, breaks: q.direction !== "received" }); } catch { /* threadItem escapes the plain-text fallback */ } }
      if (signal.aborted || version !== renderVersion) return;
      rows.push({ q, i, md, long, message });
    }
    if (signal.aborted || version !== renderVersion) return;
    const follow = followEnd(history, !history.childElementCount);
    shown = { r, rows }; paint();
    follow?.();
    // A network item's one home is its exchange, including the answer, in this conversation.
    if (route.ref && !focused) {
      const target = [...history.querySelectorAll("[data-message-id]")].find((e) => e.dataset.messageId === route.ref);
      if (target) {
        focused = true; target.scrollIntoView({ block: "start", inline: "nearest" }); target.focus({ preventScroll: true });
        target.dataset.focused = "true"; target.style.boxShadow = "inset 0 0 0 2px var(--ink)";
        const clear = () => { target.style.boxShadow = ""; delete target.dataset.focused; };
        const timer = setTimeout(clear, 1800); signal.addEventListener("abort", () => { clearTimeout(timer); clear(); }, { once: true });
      }
    }
  };
  let refreshPending = null;
  const refresh = () => refreshPending ??= (async () => {
    const version = ++readVersion;
    const r = await ctx.api(reqUrl, { signal });
    if (version === readVersion && !signal.aborted) { lastReqs = r; await draw({ ...r, dms: dmsNow, work: workNow }); }
  })().finally(() => { refreshPending = null; });
  // Check again reads them all now (a messages or requests read in flight is joined, never doubled).
  body.querySelector("#ncheck").onclick = () => { void dms.now(); void work.now(); return refresh(); };
  // One send, from the box or a refused message's Retry (it answers at once). The message shows in the thread now and the box
  // clears with it; a refusal keeps it there with Retry, so nothing written is lost.
  const sendNow = async (text, sentDraft, /** @type {NonNullable<typeof send.unsent>[number] | null} */ again = null) => {
    if (send.pending || !text) return;
    // On its way: never kept (a reload can't offer Retry for words that may land). A Retry sends from its own bubble, which stops being kept.
    send.pending = true; send.status = "";
    if (again) { again.phase = "sending"; again.why = ""; keepUnsent(); } else send.echo = { text, phase: "sending" };
    if (sentDraft !== null) { if (ndrafts.get(draftKey, "") === sentDraft) ndrafts.set(draftKey, ""); if (f.text.value === sentDraft) f.text.value = ""; opts.onDraft?.(); }
    controls(); paint(); toThreadEnd(history);
    const sentAt = Date.now();   // Core makes the request's row when the send starts, so an unconfirmed echo is dated from here, not the answer
    const r = await ctx.api(reqUrl, { method: "POST", body: { text } });
    send.pending = false;
    // A refusal keeps the message, marked Not sent with why; anything that may have gone leaves the thread to the request's own row.
    // A Retry's own bubble takes the answer: refused, it stays where it was; accepted, it's gone. An unconfirmed one is dated from this send.
    const settle = (/** @type {"failed" | "unconfirmed" | null} */ phase, why = "") => {
      if (!again) { if (phase) addUnsent(text, phase, why, sentAt); return; }
      if (phase) Object.assign(again, { phase, why, at: sentAt }); else send.unsent = unsentList().filter((x) => x !== again);
      keepUnsent(); };
    const failed = (why) => { send.echo = null; send.status = ""; settle("failed", why); };
    // Saved by Core under one id, not yet confirmed by the hub (Core's connector delivers it later without a resend):
    // it's this request now, so the draft clears and it waits like a sent one; sending it again would be the duplicate.
    if (r.unknown === true && r.saved === true && typeof r.id === "string" && r.id) { send.echo = null; send.status = NET_SAVED; send.id = r.id; settle(null); }
    else if (r.unknown || r.ok === false && (!r.status || r.status >= 500) || r.ok !== false && !(r.ok === true && r.id)) {
      send.echo = null; send.status = NET_UNCONFIRMED; settle("unconfirmed"); }
    else if (r.ok === false) failed(r.unreachable === true ? NWORDS.notSentUnreachable(networkName) : String(r.why ?? ""));
    else { send.echo = null; send.status = "Waiting"; send.id = r.id; settle(null); }
    if (!signal.aborted) { controls(); paint(); await refresh(); }
  };
  f.onsubmit = async (e) => {
    e.preventDefault(); const text = f.text.value.trim(); if (send.pending || !text) return;
    if (text.length > 4000) { send.status = "This message is too long. The limit is 4,000 characters. Shorten it and try again."; controls(); return; }
    await sendNow(text, f.text.value);
  };
  // A messages or requests read that lands redraws beside the latest requests read, settling nothing.
  lastReqs = reqs; redrawDms = (d) => draw({ ...lastReqs, dms: d, work: workNow }, { settles: false });
  await draw({ ...reqs, dms: dmsNow, work: workNow }); if (signal.aborted) return;
  // Its own lines follow the page's roster read (followRoster, above): the read notice, and the not-connected line.
  onRoster = (now) => { updateReadNotice(); const conn = el.querySelector("#nconn"); if (now && conn) conn.textContent = offlineLine(now, name); };
  // The requests every 2 s; the messages and the agent's requests with others, from the same poll, each only when NET_DMS_MS has passed
  // and none is in flight (never awaited here).
  let timer; const poll = async () => { if (signal.aborted) return; await refresh(); if (!signal.aborted) { void dms.tick(); void work.tick(); } if (!signal.aborted) timer = setTimeout(poll, 2000); };
  timer = setTimeout(poll, 2000); signal.addEventListener("abort", () => clearTimeout(timer), {once: true});
}
