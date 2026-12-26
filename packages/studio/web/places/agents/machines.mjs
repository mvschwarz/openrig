// @ts-check
// Agents place: your other machines' agents (multi-machine). The place itself is index.mjs, which
// calls these two. The sidebar shows one group per machine home's Core steers, under "This machine"; each group loads on its own, so a slow
// or unreachable machine never holds this machine's list. An agent on another machine opens with its state and About, and its
// Terminal where home's Core relays it (machine-term.mjs). Its conversation stays on that machine for now, and work for it goes through the
// lead (Core forwards it).
// The server side is server/places/machines.mjs (GET /api/places/machines/ and /<id>/agents).
import { stateChipTpl } from "./state-chip.mjs";   // a header's state: the boards' mono chip
import { html, render, nothing, repeat, mount, appIcon, trusted } from "../../shell/tpl.mjs";
import { waiting } from "../../kit/waiting.mjs";   // one way to say a view is waiting on a read
import { drawSeatWork, pairedConversationApi, PAIRED_STATE_MS, TWORDS, askOutcome, SWORDS } from "./machine-seat.mjs";   // the seat's real Work and its Conversation's reads and send, through home's Core
import { pairedTerminal, pairedTermInfo, pairedTypingAt, MTWORDS, terminalWhyNot } from "./machine-term.mjs";   // its Terminal, relayed by home's Core
import { SIGNIN_HINT } from "./signin-banner.mjs";
import { checkingLine, followLimit } from "./recovery.mjs";   // a sign-in the host is checking; the usage-limit note
import { linkForm, linkMachine, dialForm, KWORDS } from "./link.mjs";   // link a machine through Core's own pairing
import { installCopy } from "../../kit/copy.mjs";   // the step's Copy command button
import { knowsView, KWORDS as KNOWS } from "./knows.mjs";   // What it knows, the local page's own view, reading that machine's seat files

/** An agent route for another machine's agent: m:<machine id>:<seat>. */
const ROUTE = /^m:([A-Za-z0-9][A-Za-z0-9._-]{0,63}):([^\s@]{1,120}@[^\s@]{1,120})$/;
export const isMachineAgent = (agent) => ROUTE.test(String(agent ?? ""));
export const machineRoute = (machineId, seat) => `m:${machineId}:${seat}`;
export function parseMachineAgent(agent) { const m = ROUTE.exec(String(agent ?? "")); return m ? { machine: m[1], seat: m[2] } : null; }

// Words (the list line matches server/places/machines.mjs WORDS.list).
/** This Studio's own machine by its name; "This machine" only when it has none (one name per thing). @param {any} ctx */
export const hereName = (ctx) => (typeof ctx?.workspace === "string" && ctx.workspace.trim()) || MWORDS.thisMachine;
/** The paired page's tab names, the local page's own (index.mjs TABS). */
export const PWORDS = Object.freeze({ conversation: "Conversation", work: "Work" });
export const MWORDS = {
  loading: "Loading…",
  // A machine's group while its agents are read (say what it's waiting on, "Reading your Mac mini…").
  reading: (/** @type {string} */ machine) => `Reading ${machine}…`,
  // Where this Studio can't do it yet for an agent on another machine: the exact step there. The seat's own attach command as its Core
  // gives it (rig ps; it names that daemon's tmux server), after the machine's shell connection when its operator noted one ('ssh <host>').
  // No attach command from Core (an older Core, an unread machine, or none given): the command isn't available here; that never claims the
  // session doesn't exist. Nothing is guessed.
  // Its CURRENT conversation: the earlier sessions this Studio can read show below it, so the line never contradicts them.
  convGap: (/** @type {string} */ agent, /** @type {string} */ machine) => `${agent}'s current conversation doesn't show in this Studio yet: it runs on ${machine}.`,
  termGap: (/** @type {string} */ agent) => `Typing into ${agent}'s terminal doesn't work from this Studio yet.`,
  // One copy-ready command and one Copy button, never a sentence with commands inside it.
  runHere: "To use it now, run this in a terminal on your computer:",
  runOn: (/** @type {string} */ machine) => `To use it now, run this in a terminal on ${machine}:`,
  copyCommand: "Copy command",
  noAttach: (/** @type {string} */ agent, /** @type {string} */ machine) => `The command to attach to ${agent} on ${machine} isn't available here.`,
  // A machine whose read failed: the one way Agents says it (its row, its page, the wall), never a count or "no agents" from a failed read.
  cant: (name) => `Can't reach ${name} right now.`,
  // A machine that dials this Studio in: its own state when it isn't connected.
  dialWaiting: (/** @type {string} */ name) => `Waiting for ${name} to connect. Its OpenRig dials this Studio by itself once it's running.`,
  // What was seen (its connection was refused), not a cause: a refusal also comes from a forgotten entry or an unreadable key.
  dialRefused: (/** @type {string} */ name) => `${name} tried to connect, and this Studio refused its key. Link ${name} again.`,
  none: "No agents on this machine yet.",
  // The sidebar's words, now also Everything's when the list itself fails.
  listFailed: "Your other machines couldn't be listed just now. Check again in a moment.",
  again: "Check again",
  lastSeen: (name) => `${name} couldn't be reached just now. These are its agents as last seen.`,
  rigs: (rigs) => `Agents in ${rigs.join(", ")} couldn't be read just now.`,
  // A machine's last good agents, in the quiet grey, and the line under them.
  lastSeenAt: (t) => `Last seen ${t}`,
  asOf: (name, t) => `${name} couldn't be reached just now. Showing its agents as of ${t}.`,
  notHere: (name) => `This agent isn't on ${name} now.`,
  noMachine: "That machine isn't connected to your Studio.",
  // Its conversation is the Conversation tab now (live Talk through home's Core); only a terminal Core doesn't relay opens there.
  reach: (name) => `Its terminal opens on ${name} itself for now.`,
  // Never "ask your lead": name the lead, and where there's no lead, no hint.
  work: (/** @type {string} */ lead) => `To give it work, ask ${lead}: it can send work to agents on your other machines.`,
  // On the machine's own page: named when the name is known.
  signIn: (name) => (name ? `Sign in ${name}'s agents` : "Sign in this machine's agents"),
  openOn: (/** @type {string} */ name) => `Open on ${name}`,   // another machine's agent's Restart and Remove are on its page
  // 'Add a machine'.
  add: "Add a machine",
  // Both ways in, not Tailscale first. A computer without Tailscale links with one command (the form below).
  addWhat: "Link one of your computers: by its Tailscale name if it's on your tailnet, or with one command run on it if it isn't. Its agents show up here, and their questions reach Needs you.",
  needTs: "To link computers by their Tailscale name, join your Tailscale network from this machine first, in Sign-ins. A computer without Tailscale can link below.",
  tsElsewhere: (/** @type {string} */ lead) => `This machine joined Tailscale outside Studio, so Studio can't list your devices.${lead ? ` Ask ${lead} to add your computer by its Tailscale name.` : ""}`,
  noTs: "Tailscale isn't set up on this machine.",
  noPeers: "No other computers are on your Tailscale network yet. Install OpenRig on your computer and sign it in to Tailscale.",
  offline: "Offline",
  added: "Added",
  howTo: "Send this to your lead. It adds the computer, and its agents show here when it's done.",
  prompt: (p) => `Please add my computer ${p.name} to my Studio. On our Tailscale network it's ${p.dnsName}. Add it as a host at http://${p.dnsName}:7433 (no token: our tailnet is the boundary), turn on its feed so its questions reach me, and tell me when its agents show.`,
  copy: "Copy",
  copied: "Copied",
  openLead: "Open your lead's conversation",
  noDns: "Its Tailscale name isn't known, so it can't be added from here.",
  // The next step when Studio can't list the person's computers.
  orLead: (/** @type {string} */ lead) => `Or ask ${lead} to add a computer by its address. This machine needs to be able to reach it.`,
  toAccounts: "Open Sign-ins",
  // On a hosted Studio, Tailscale is Coming soon, so Add a machine leads with the address path and has no Accounts button. Both pages sit
  // under Add a location's "Connect a computer you run" title (views.mjs addLocationView), so neither has a heading of its own.
  hostedLead: (/** @type {string} */ lead) => `Ask ${lead} to add a computer by its address. This machine needs to be able to reach it.`,
  // The Tailscale route: with no Hosted machine in the network, your computers link to this Studio
  // over Tailscale. A normal route, said plainly: what it is, the one install on each computer, the name to type, what you see.
  tsGuideTitle: "Link your computers with Tailscale",
  tsGuideWhat: "Tailscale is a free app that puts your own computers on one private network. Put this computer and the other one on it, and Studio links them by name.",
  tsStepInstall: "Install Tailscale on both computers, and sign them in with the same Tailscale account.",
  tsMac: "Tailscale for Mac",
  tsLinux: "On a Linux server, run:",
  tsStepRestart: "If OpenRig was already running on the other computer, restart it once so Studio can reach it on Tailscale:",
  tsStepLink: "Type the other computer's Tailscale name, like box-a, and choose Link. Approve it on that computer when it asks.",
  tsSee: "Its agents then show in Locations, and their questions reach Needs you.",
  tsMore: "How to link your computers",
  tsLock: "Choose which computers can reach OpenRig",
  // A self-hosted Studio whose network also has a Hosted machine: the other route, named.
  tsOrHosted: (/** @type {string} */ name) => `Or link this computer from the Studio on ${name}, your Hosted machine.`,
  tsLater: "Joining by Tailscale",
  soon: "Coming soon",
  // Everything across machines (Studio is the whole place, a machine is one computer in it).
  allAgents: (n) => (n > 1 ? `All your agents, on ${n} machines` : "All your agents"),
  // An added machine's own Everything. The home Studio's name isn't in the machine page's config
  // (only its link), so 'your Studio' stands for it.
  onThis: (/** @type {number} */ n, /** @type {string} */ machine) => `${n} agent${n === 1 ? "" : "s"} on ${machine}`,
  allInStudio: "All your agents are in your Studio",
  thisMachine: "This machine", unnamed: "Unnamed machine", machineId: "ID",
  machineCol: "Machine",
};
/** Tailscale's install pages and the help pages the guide links. */
export const TS_MAC_URL = "https://tailscale.com/download/mac", TS_LINUX_CMD = "curl -fsSL https://tailscale.com/install.sh | sh && sudo tailscale up";
export const OPENRIG_RESTART_CMD = "rig daemon stop && rig daemon start";
export const ONE_STUDIO_URL = "https://openrig.ai/help/one-studio/", TS_LOCK_URL = "https://openrig.ai/help/tailscale/";
/** The guided Tailscale route's steps, above the link form. */
export function tailscaleGuideTpl(/** @type {string[]} */ hostedNames = []) {
  const cmd = (/** @type {string} */ c) => html`<div class="v2a-cmd"><code class="mono">${c}</code><button class="or-btn small" type="button" data-copy=${c}>${MWORDS.copy}</button></div>`;
  return html`<section class="v2a-guide" data-ts-guide><h3>${MWORDS.tsGuideTitle}</h3><p class="muted">${MWORDS.tsGuideWhat}</p><ol class="v2a-steps">
    <li data-ts-step="install">${MWORDS.tsStepInstall} <a class="or-link" href=${TS_MAC_URL} target="_blank" rel="noopener">${MWORDS.tsMac} ↗</a><p class="sub">${MWORDS.tsLinux}</p>${cmd(TS_LINUX_CMD)}</li>
    <li data-ts-step="restart">${MWORDS.tsStepRestart}${cmd(OPENRIG_RESTART_CMD)}</li>
    <li data-ts-step="link">${MWORDS.tsStepLink}</li></ol>
    <p class="sub" data-ts-see>${MWORDS.tsSee} <a class="or-link" href=${ONE_STUDIO_URL} target="_blank" rel="noopener">${MWORDS.tsMore} ↗</a> · <a class="or-link" href=${TS_LOCK_URL} target="_blank" rel="noopener">${MWORDS.tsLock} ↗</a></p>${
    hostedNames.length ? html`<p class="sub" data-ts-or-hosted>${MWORDS.tsOrHosted(hostedNames[0])}</p>` : nothing}</section>`;
}
export const ADD_ROUTE = "add-machine";
export const isAddMachine = (agent) => agent === ADD_ROUTE;
const RUNNING = ["running", "working", "waiting", "idle"];
// The shell redraws the sidebar on every route change, a tab switch included, and each redraw
// re-read every machine's agents (~235 ms each, proxied to that machine), costing the daemons more than the tab opened. So this page keeps
// each read for KEEP_MS across redraws and shares one in flight; 'Check again' reads afresh. A failed read isn't kept.
export const KEEP_MS = 30_000;
// A shared read ends on its own after this (a little past a refresh's own bound, views.mjs OTHERS_READ_MS), and a read still in flight that
// long is never handed out again: the next read asks afresh. A page leaving still never ends a read another page shares.
export const SHARED_READ_MS = 50_000;
// A machine's id in its network's directory (Core's machine-directory contract): up to 128 characters.
const DIRECTORY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** When the server read a machine's agents (its readTime), on a good read; a symbol, so the redraws' JSON comparisons never see it. */
export const READ_TIME = Symbol("read time");
const kept = new Map();
export const forgetMachines = () => kept.clear();
function readKept(/** @type {any} */ ctx, /** @type {string} */ path, /** @type {AbortSignal} */ signal, fresh = false) {
  const k = kept.get(path);
  if (!fresh && k && Date.now() - k.at < (k.pending ? SHARED_READ_MS : KEEP_MS)) return k.flight;
  // The flight isn't tied to one page's signal: a redraw that aborts the page shouldn't throw away a read the next redraw wants. It has its
  // own end instead, and only the newest flight for a path is kept: a late answer from one given up leaves the newer one in place.
  const end = new AbortController(), timer = setTimeout(() => end.abort(), SHARED_READ_MS);
  const entry = { at: Date.now(), flight: /** @type {Promise<any>} */ (Promise.resolve(null)), pending: true };
  const flight = Promise.resolve(ctx.api(path, { signal: end.signal })).then((v) => {
    const good = v && v.ok !== false && !v.why && !v.readAt;
    if (kept.get(path) === entry) { if (good) kept.set(path, { at: Date.now(), flight, pending: false }); else kept.delete(path); }
    return v;
  }, (e) => { if (kept.get(path) === entry) kept.delete(path); throw e; }).finally(() => clearTimeout(timer));
  entry.flight = flight; kept.set(path, entry);
  return signal?.aborted ? Promise.resolve(null) : flight;
}
const roots = new WeakMap(), rootOf = (el) => { let r = roots.get(el); if (!r || r.parentNode !== el) roots.set(el, (r = mount(el))); return r; };
const dot = (a) => html`<span class="dot ${a.state === "working" ? "ok" : a.state === "waiting" ? "wait" : ""}"></span>`;

/** The groups for every other machine, drawn into el (the sidebar's #mcg). Nothing at all when home's Core lists no other machine. */
export async function machineGroups(el, route, ctx, signal) {
  if (!el) return 0;
  const list = await readKept(ctx, "/api/places/machines/", signal); if (signal.aborted) return;
  const ms = list && list.ok !== false && Array.isArray(list.machines) ? list.machines : [];
  // A list that couldn't be read is said once; with none listed, nothing is drawn (a one-machine Studio looks as it always has).
  // An added machine's own page isn't where machines are added (that's the account's Studio), so it offers none.
  const onMachinePage = typeof ctx.has === "function" && ctx.has("onMachinePage");
  const addLink = onMachinePage ? nothing : html`<a class="tn" data-add-machine href=${ctx.href({ agent: ADD_ROUTE })} aria-current=${route.agent === ADD_ROUTE ? "true" : nothing}><span class="sub" style="display:inline">+ ${MWORDS.add}</span></a>`;
  if (!ms.length) { render(html`${list?.why || list?.ok === false ? html`<p class="sub" style="padding:8px">${list.why || MWORDS.listFailed}</p>` : nothing}${addLink}`, rootOf(el)); return; }
  render(html`${repeat(ms, (m) => m.id, (m) => html`<div class="mcg" data-machine=${m.id}></div>`)}${addLink}`, rootOf(el));
  const slots = [...el.querySelectorAll(".mcg")];
  const counts = await Promise.all(ms.map((m) => machineGroup(/** @type {HTMLElement} */ (slots.find((x) => /** @type {HTMLElement} */ (x).dataset.machine === m.id)), m, route, ctx, signal)));
  return counts.reduce((a, b) => a + (b || 0), 0);   // the other machines' agents listed, for Everything's count
}

async function machineGroup(el, m, route, ctx, signal, fresh = false) {
  if (!el) return;
  const head = (count = /** @type {unknown} */ (nothing)) => html`<div class="tg nm"><span>${m.name}</span>${count}</div>${
    m.page ? html`<a class="tn i1" data-machine-page href=${m.page} target="_blank" rel="noopener"><span class="sub" style="display:inline">${MWORDS.signIn(m.name)} ↗</span></a>` : nothing}`;
  if (!roots.has(el)) render(html`${head()}<div style="padding:0 8px">${trusted(waiting(MWORDS.reading(m.name || "this machine")))}</div>`, rootOf(el));
  const r = await readKept(ctx, `/api/places/machines/${encodeURIComponent(m.id)}/agents`, signal, fresh); if (signal.aborted) return;
  const agents = r && r.ok !== false && Array.isArray(r.agents) ? r.agents : null;
  const retry = () => { render(html`${head()}<div style="padding:0 8px">${trusted(waiting(MWORDS.reading(m.name || "this machine")))}</div>`, rootOf(el)); machineGroup(el, m, route, ctx, signal, true); };
  if (!agents || (!agents.length && r.why)) {
    const said = m.link === "refused" ? MWORDS.dialRefused(m.name) : m.link === "never-connected" ? MWORDS.dialWaiting(m.name) : r?.why || MWORDS.cant(m.name);
    render(html`${head()}<p class="sub" style="padding:0 8px 8px" data-machine-link=${m.link ?? nothing}>${said}</p><button class="btn ghost sm" type="button" data-machine-retry style="margin:0 8px 8px" @click=${retry}>${MWORDS.again}</button>`, rootOf(el));
    return;
  }
  // Agents shown as last seen (the machine can't be reached now) aren't counted as running, and the group
  // offers Check again like any machine it can't reach.
  const lastSeen = !!r.readAt;
  const n = agents.filter((a) => RUNNING.includes(a.state)).length;
  render(html`${head(lastSeen ? html`<span title="${agents.length} agents as last seen">${agents.length}</span>` : html`<span title="${n} of ${agents.length} agents running">${n} / ${agents.length}</span>`)}${
    agents.length ? repeat(agents, (a) => a.id, (a) => html`<a class="tn" href=${ctx.href({ agent: a.id })} aria-current=${route.agent === a.id ? "true" : nothing}>${appIcon(a.app)}<span>${a.name}</span>${dot(a)}</a>`)
      : html`<p class="sub" style="padding:0 8px 8px">${MWORDS.none}</p>`}${
    r.why ? html`<p class="sub" style="padding:0 8px 8px">${lastSeen && hhmm(r.readAt) ? MWORDS.asOf(m.name, hhmm(r.readAt)) : r.why}</p>` : nothing}${
    lastSeen ? html`<button class="btn ghost sm" type="button" data-machine-retry style="margin:0 8px 8px" @click=${retry}>${MWORDS.again}</button>` : nothing}${
    r.unreadRigs?.length ? html`<p class="sub" style="padding:0 8px 8px">${MWORDS.rigs(r.unreadRigs)}</p>` : nothing}`, rootOf(el));
  return agents.length;
}

/** One agent on another machine: its state and About, drawn into the place's main slot, and its Terminal as a tab where home's Core
 *  relays it (ui.terminal: index.mjs terminal()). */
export async function machineAgent(el, route, ctx, signal, ui) {
  const { machine, seat } = /** @type {{ machine: string, seat: string }} */ (parseMachineAgent(route.agent));
  // One-click copy for the step's command (the kit's copy.mjs), wired once per page element.
  if (globalThis.document && typeof el?.querySelector === "function" && !el.dataset?.copyWired) {
    el.dataset.copyWired = "1"; const off = installCopy(el);
    signal.addEventListener("abort", () => { off(); delete el.dataset.copyWired; }, { once: true });
  }
  // The state words and the machine's name are the Agents pages' own (locations.mjs stateOf over everything.mjs rowOf, pairedName), loaded
  // here because those modules import this one.
  const [r, { rowOf }, { stateOf, asksFrom, pairedName }] = await Promise.all([readKept(ctx, `/api/places/machines/${encodeURIComponent(machine)}/agents`, signal),
    import("./everything.mjs"), import("./locations.mjs")]);
  if (signal.aborted) return;
  const list = r && r.ok !== false && Array.isArray(r.agents) ? r.agents : null;
  // The name the tree uses Core's name, else its one rig, else the id it was paired under; never "Unnamed machine".
  const name = pairedName(r?.machine ?? { id: machine }, list ?? undefined);
  const a = list ? list.find((x) => x.seat === seat) : null;
  if (!a) {
    render(html`<div class="pad"><h2 class="t">${seat}</h2><p class="muted">${r?.ok === false ? r.why || MWORDS.noMachine : r?.why || MWORDS.notHere(name)}</p><p><a class="lnk" href="/agents">See every agent</a></p></div>`, mount(el));
    return;
  }
  const known = (v) => v || ui.missing("Not known");
  const rows = [["Machine", name], ["Seat", a.seat], ["Rig", known(a.rig)], ["Pod", known(a.pod)], ["App", known(ui.APP[a.app] ?? a.app)], ["Model", known(a.model)], ["State", ""]];
  // Capability keeps the tab visible through an outage. Its info read and socket still require a current seat at the host, so a last-seen
  // agent gets the unavailable words and Reconnect, never a socket based on the old roster.
  const canTerm = pairedTerminal(r.machine, ctx) && typeof ui.terminal === "function";
  // The local page's tabs, in its order (index.mjs TABS): Conversation (live Talk), Terminal where home's Core relays it,
  // Work (its real queue there, what it needs from you, and Ask), About. Conversation first, as on this machine's own agents.
  // The Terminal tab is always there: where this Studio can't open it, the tab says so with the exact step on that machine (never hidden).
  // What it knows: the seat's LEARNED.md and RECAP.md are kept on its machine; places/machineknows.mjs says where they show (the local page's view).
  const TAB_LIST = [["conv", PWORDS.conversation], ["term", MTWORDS.terminal], ["work", PWORDS.work], ["knows", KNOWS.label], ["about", MTWORDS.about]];
  const tab = TAB_LIST.some(([id]) => id === route.tab) ? route.tab : "conv";
  const whyNot = canTerm ? "" : terminalWhyNot(r.machine, name);
  if (whyNot) rows.push([MTWORDS.terminal, whyNot]);
  const tabs = html`<nav class="or-tabs v2a-tabs" aria-label=${ui.tabsLabel ?? "Agent"} data-machine-tabs>${TAB_LIST.map(([id, lab]) =>
    html`<a href=${ctx.href({ agent: route.agent, tab: id })} data-tab=${id} aria-current=${tab === id ? "page" : nothing}>${lab}</a>`)}</nav>`;
  // The look: "Claude Code · main · Lane P" (app · pod · machine), as on every agent card; the state in THE one
  // set of words (Working · t, Waiting at a prompt · t, Needs you · t, Idle since, Running, Last seen t); the agent page has room for the
  // detail ("Running · activity isn't reported").
  const sub = [ui.APP[a.app] ?? a.app, a.pod, name].filter(Boolean).join(" · ");
  /** @type {Map<string, string>} */ let asks = new Map();
  const stateNow = () => {
    const row = rowOf(a, { machine: name, machineId: machine, seen: typeof r.readAt === "string" ? r.readAt : undefined, asks });
    return stateOf({ kind: row.kind, last: row.last, askAt: row.ask, seen: !!row.seen, seenAt: row.seen });
  };
  for (const row of rows) if (row[0] === "State") row[1] = stateNow().words;   // About's State row: the same words as the chip
  const chip = () => {
    const c = el.querySelector("[data-machine-chip]"); if (!c) return;
    const st = stateNow();
    // The boards' mono chip, as every header draws a state (state-chip.mjs).
    render(stateChipTpl(st), c);
  };
  render(html`<div class="agentview"><div class="ahead2"><div class="row sb"><span class="who">${appIcon(a.app)}<span><b style="font-size:20px;line-height:24px">${a.name}</b><span class="sub" data-machine-sub>${sub}</span></span></span>${
    html`<span class="row" data-machine-chip></span>`}</div>${
    r.why ? html`<p class="sub" role="status" style="padding:0 24px">${r.readAt && hhmm(r.readAt) ? MWORDS.asOf(name, hhmm(r.readAt)) : r.why}</p>` : nothing}${
    // Waiting at its sign-in (Core's startup state, server signinNeeded): the local page's words; 'Sign in …'s agents' below opens its machine.
    (a.signinNeeded === "claude" || a.signinNeeded === "codex") && a.signinChecking === true ? html`<p class="v2a-note" role="status" data-signin-hint data-signin-checking style="padding:0 24px">${checkingLine(a.signinNeeded, name)}</p>`
    : a.signinNeeded === "claude" || a.signinNeeded === "codex" ? html`<p class="v2a-note" role="status" data-signin-hint style="padding:0 24px">${SIGNIN_HINT[a.signinNeeded]}</p>` : nothing}${
    // Out of usage on its plan: the local page's line (followLimit draws it, below).
    html`<div data-limit-slot></div>`}</div>${tabs}${
    tab === "term" && canTerm ? html`<div class="v2a-body" data-machine-term></div>`
    : tab === "term" ? html`<div class="pad"><div data-term-gap-slot></div>${
      whyNot ? html`<p class="sub">${whyNot}</p>` : nothing}</div>`
    : tab === "conv" ? html`<div data-conv-slot></div>`
    : tab === "work" ? html`<div class="pad" data-seat-work-slot></div>`
    : tab === "knows" ? html`<div data-knows-slot></div>`
    : html`<div class="pad"><div class="card tblw"><table class="tbl"><tbody>${rows.map(([k, v]) => html`<tr><td class="muted" style="width:176px;white-space:nowrap">${k}</td><td>${v}</td></tr>`)}</tbody></table></div>${
      // The Ask card below replaces "ask your lead" here, so one Ask, not three.
      canTerm ? nothing : html`<p class="sub" style="margin-top:12px">${MWORDS.reach(name)}</p>`}${
      html`<p class="row">${
        r.machine?.page ? html`<a class="btn ghost sm" data-machine-page href=${r.machine.page} target="_blank" rel="noopener">${MWORDS.signIn(name)} ↗</a>` : nothing}${
        // Restart and Remove are Core's verbs on that machine (they don't forward from home), so this agent's
        // own page there has them: one link to it, never hidden silently.
        r.machine?.page ? html`<a class="btn ghost sm" data-open-there href=${`${r.machine.page.replace(/\/+$/, "")}/agents/${encodeURIComponent(a.seat)}?tab=about`} target="_blank" rel="noopener">${MWORDS.openOn(name)} ↗</a>` : nothing}</p>`}</div>`}</div>`, mount(el));
  // The chip now, again when Needs you answers (an open ask from it is "Needs you"), and when the Terminal hears Core say its session is
  // gone (machine-term.mjs: it sets the agent exited and says 'agent-state').
  chip();
  // Out of usage on its plan, as on its card and the local page (limitLine says nothing for a sign-in or a stop); kept current as its
  // state is read again (freshState) and when its stated reset passes.
  const limitSlot = el.querySelector("[data-limit-slot]");
  const drawLimit = followLimit(a, (line) => { if (limitSlot) render(line ? html`<p class="v2a-note" role="status" data-limit style="padding:0 24px">${line}</p>` : nothing, limitSlot); }, signal);
  Promise.resolve(ctx.api("/api/places/needs/items", { signal })).then((d) => { if (signal.aborted) return; asks = new Map([...asksFrom(d)].map(([k, v]) => [k, v?.at ?? ""])); chip(); }).catch(() => {});
  // A stop the Terminal hears changes what the note may say (limitLine says nothing for a stop), so both follow it.
  el.addEventListener("agent-state", () => { chip(); drawLimit(); }, { signal });
  // Its state (the chip and the usage-limit note) is read again, fresh, every PAIRED_STATE_MS while the page is visible, on every tab, as a
  // local agent's follows its seat (the chip kept 'Idle' through a 45 s task, a stop or start showed only after a reload, and a limit with no
  // stated reset stayed after the agent resumed).
  const freshState = () => Promise.resolve(ctx.api(`/api/places/machines/${encodeURIComponent(machine)}/agents`, { signal, fresh: true })).then((/** @type {any} */ d) => {
    const now = !signal.aborted && d?.ok !== false && Array.isArray(d?.agents) ? d.agents.find((/** @type {any} */ x) => x?.seat === seat) : null;
    // A limit that's over is absent from the new read, so it's taken off too (assigning the new read alone would keep it).
    if (now) { if (!Object.hasOwn(now, "usageLimit")) delete a.usageLimit; Object.assign(a, now); chip(); drawLimit(); }
  }).catch(() => {});
  const stateTick = setInterval(() => { if (globalThis.document?.visibilityState !== "hidden") void freshState(); }, PAIRED_STATE_MS);
  signal.addEventListener("abort", () => clearInterval(stateTick), { once: true });
  // Watch by default, Type on choice, as a local terminal; no size poll (its pane size isn't known here, and the view says so).
  if (tab === "term" && canTerm) return ui.terminal(el.querySelector("[data-machine-term]"), a, ctx, signal, null, { info: pairedTermInfo(r.machine?.id ?? machine, a.seat), typingAt: pairedTypingAt(r.machine?.id ?? machine, a.seat), machine: name, typed: ui.typed === true });
  // An agent this Studio never types into (its machine's list): the Terminal tab says typing is off here, not "yet", with the same
  // step. Read from the same list Talk reads.
  if (tab === "term" && !canTerm) {
    const slot = el.querySelector("[data-term-gap-slot]");
    const gap = (/** @type {boolean} */ off) => html`<div class="v2a-note" role="status" data-term-gap ?data-typing-off=${off}><p>${off ? TWORDS.typingOff(a.name, name) : MWORDS.termGap(a.name)}</p>${stepThere(a, r.machine, name)}</div>`;
    if (slot) render(gap(false), slot);
    Promise.resolve(ctx.api(pairedTypingAt(r.machine?.id ?? machine, a.seat), { signal })).then((t) => { if (!signal.aborted && t?.typing === "off" && slot) render(gap(true), slot); }).catch(() => {});
  }
  if (tab === "knows") {
    const slot = el.querySelector("[data-knows-slot]");
    if (slot) return knowsView(/** @type {HTMLElement} */ (slot), { id: a.id, name: a.name,
      knowsApi: `/api/places/machineknows/${encodeURIComponent(r.machine?.id ?? machine)}/${encodeURIComponent(a.seat)}/knows` }, ctx, signal);
  }
  const who = { machine, seat, agent: a.name, machineName: name, app: a.app };
  if (tab === "conv") {
    // One Conversation (one codebase, differing only where chosen): the same page as a local agent's, its reads and send
    // through home's Core. Where that machine's OpenRig can't serve its conversation here (an older one, or none read), the one line and the
    // command to open it on that machine.
    const slot = el.querySelector("[data-conv-slot]");
    const gap = () => { if (slot) render(html`<div class="v2a-note" role="status" data-conv-gap><p>${MWORDS.convGap(a.name, name)}</p>${stepThere(a, r.machine, name)}</div>`, mount(slot)); };
    const probe = await Promise.resolve(ctx.api(`/api/studio/machines/${encodeURIComponent(machine)}/agents/${encodeURIComponent(seat)}/sessions`, { signal })).catch(() => null);
    if (signal.aborted) return;
    if (!probe || probe.ok === false || probe.supported !== true || typeof ui?.conversation !== "function") { gap(); return; }
    // The seat stopping or starting while the tab is open enters the page again: its chip, its conversation and its earlier sessions are
    // read anew (a stopped seat's last conversation is its newest earlier one). Drafts are kept across the entry.
    const onSession = () => { if (!signal.aborted) ctx.go(ctx.href({ agent: route.agent, ...(route.tab ? { tab: route.tab } : {}) }), { replace: true }); };
    // Read its state at once as the Conversation opens (it's followed on every tab, above).
    void freshState();
    // One place to write (an Ask box under Work beside the Conversation's box left people guessing which to use): the chat box
    // can send as a tracked request too, the same request Work's Ask made (machineask); its answer shows in Work.
    const request = { hint: SWORDS.askHint(a.name, name || "that machine"), send: async (/** @type {string} */ text) => {
      const r = await Promise.resolve(ctx.api(`/api/places/machineask/${encodeURIComponent(machine)}`, { method: "POST", body: { seat, text } })).catch(() => null);
      const o = askOutcome(r);
      return o === "sent" ? { ok: true } : { ok: false, unknown: o === "unknown", why: o === "refused" ? r.why : o === "unknown" ? SWORDS.unknown(a.name) : SWORDS.failed }; } };
    return ui.conversation(slot, { ...a, id: route.agent, seat }, route, ctx, signal, { canSend: false, api: pairedConversationApi(ctx, who, { onSession }), request });
  }
  if (tab === "work") return drawSeatWork(el.querySelector("[data-seat-work-slot]"), who, ctx, signal);
}

/** A shell word in single quotes (a ' inside becomes '\''), for the remote command after ssh -t. @param {string} s */
const shellWord = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
/** The one command that opens the agent's terminal from a terminal: with the machine's shell connection noted ('ssh <host>'), that
 *  connection running the seat's attach command (ssh -t, so tmux gets a terminal); without one, the attach command, run on the machine.
 *  "" when Core gave no attach command. @param {any} a @param {any} m */
export function commandThere(a, m) {
  const attach = typeof a?.attach === "string" && a.attach ? a.attach : "";
  if (!attach) return "";
  return typeof m?.ssh === "string" && m.ssh ? `${m.ssh} -t ${shellWord(attach)}` : attach;
}
/** The exact step on the agent's own machine: where to run it in
 *  one line, then the whole command in a block with one Copy button (the kit's copy.mjs).
 *  @param {any} a the agent @param {any} m its machine (Studio's list) @param {string} name */
export function stepThere(a, m, name) {
  const cmd = commandThere(a, m);
  if (!cmd) return html`<p>${MWORDS.noAttach(a?.name ?? "", name)}</p>`;
  return html`<div class="v2a-step" data-step-there><p>${typeof m?.ssh === "string" && m.ssh ? MWORDS.runHere : MWORDS.runOn(name)}</p><div class="v2a-cmd"><code class="mono" data-attach>${cmd}</code><button class="or-btn small" type="button" data-copy=${cmd}>${MWORDS.copyCommand}</button></div></div>`;
}

/** 'Add a machine' (the person's own computer): their Tailscale devices, from the Sign in provider (peers only when this Studio joined that tailnet, names only, at most 100), each with a Link button, plus a form to link any
 *  address this machine can reach. Linking is Core's own pairing (link.mjs): the machine being linked approves it
 *  there, and Core keeps the credential. No more words to paste to the lead. */
export async function addMachineView(el, route, ctx, signal) {
  // Anyone admitted links machines here (the place records who did it).
  const [ts, list] = await Promise.all([ctx.api("/api/signin/tailscale", { signal }), ctx.api("/api/places/machines/", { signal })]);
  if (signal.aborted) return;
  const added = new Set((list?.machines ?? []).map((m) => String(m.id).toLowerCase()));
  const again = () => { if (!signal.aborted) addMachineView(el, route, ctx, signal); };
  // Once linked, open the machine's own location, read fresh (forgetMachines, then a navigation re-reads the machine list,
  // as retryPaired does). Redrawing this page wiped "<machine> is linked" at once and left Locations without it until a reload.
  const linked = (/** @type {string | null} */ id) => { if (signal.aborted) return; forgetMachines(); if (id) ctx.go(`/agents?in=${encodeURIComponent(`loc:m:${id}`)}`); else again(); };
  // One orange per view: the way this machine can complete is the primary; Link needs Tailscale connected here.
  const tsUp = !!ts && ts.ok !== false && ts.state === "connected";
  // The Tailscale route: the guide, then Link by Tailscale name first. From a Studio opened at its own address, Tailscale is the way a
  // link completes (the command route needs a reverse channel a normal install doesn't open). The person installs Tailscale themselves, so
  // Studio's own sign-in provider not having joined says nothing about whether the other computer is reachable.
  const linkForms = () => html`${linkForm(ctx, signal, linked, true)}${dialForm(ctx, signal, linked, false)}`;
  if (!(tsUp && ts.managedHere === true && Array.isArray(ts.peers) && ts.peers.length)) {
    // The guide's Copy buttons (the kit's copy.mjs), wired once per page element, as the machine step's.
    if (globalThis.document && typeof el?.querySelector === "function" && !el.dataset?.copyWired) {
      el.dataset.copyWired = "1"; const off = installCopy(el);
      signal.addEventListener("abort", () => { off(); delete el.dataset.copyWired; }, { once: true });
    }
    const hostedNames = Array.isArray(list?.hostedInNetwork) ? list.hostedInNetwork.filter((/** @type {any} */ n) => typeof n === "string" && n) : [];
    return render(html`<div class="pad" data-add-own data-ts-route>${tailscaleGuideTpl(hostedNames)}${linkForms()}</div>`, mount(el));
  }
  const page = (body) => render(html`<div class="pad" data-add-own><p class="muted">${MWORDS.addWhat}</p>${body}${linkForms()}</div>`, mount(el));
  // Studio itself is on the tailnet and lists its devices: each one, with Link.
  const peers = ts.peers.filter((p) => p && typeof p.name === "string").slice(0, 100).sort((a, b) => Number(b.online === true) - Number(a.online === true) || a.name.localeCompare(b.name));
  const isAdded = (p) => added.has(p.name.toLowerCase()) || (p.dnsName && added.has(String(p.dnsName).split(".")[0].toLowerCase()));
  const linkPeer = (/** @type {any} */ p) => (/** @type {Event} */ e) => {
    const b = /** @type {HTMLButtonElement} */ (e.currentTarget), out = /** @type {HTMLElement | null} */ (b.closest("tr")?.querySelector("[data-link-out]") ?? null);
    if (!out) return;
    b.disabled = true;
    // No port: the server tries Core's two defaults, a person's machine (7433) and a Hosted one (7470).
    linkMachine(out, `http://${p.dnsName}`, ctx, signal, linked).finally(() => { b.disabled = false; });
  };
  page(html`<p class="sub" style="margin-top:12px">${KWORDS.linkWhat}</p><div class="card tblw" style="margin-top:12px"><table class="tbl"><tbody>${peers.map((p) => html`<tr data-peer=${p.name}><td style="width:200px"><b>${p.name}</b><span class="sub">${p.dnsName ?? ""}</span></td><td>${
      isAdded(p) ? html`<span class="chip ok">${MWORDS.added}</span>`
      : !p.dnsName ? html`<span class="muted">${MWORDS.noDns}</span>`
      : html`${p.online === true ? nothing : html`<span class="chip">${MWORDS.offline}</span> `}<span class="row"><button class="btn sm" type="button" data-link-peer @click=${linkPeer(p)}>${KWORDS.linkPeer}</button></span><div data-link-out></div>`}</td></tr>`)}</tbody></table></div>`);
}

/** Every other machine's agents, for Everything: [{ machine: { id, name }, agents, why?, lastSeen?, unreadRigs? }], in
 *  home's list order. A machine that can't be read comes back with its why and no agents, never left out. Its last good agents (lastSeen,
 *  the read time) or a partial read (unreadRigs) keep their qualifier, so Everything never shows them as a plain current list. */
/** A time of day in the viewer's own locale and clock, as the agent page, the Wall and the drawer write it (one time
 *  format everywhere): 'Last seen', 'as of', 'Idle since'. */
export const hhmm = (iso) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? "" : d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }); };
/** The Wall: onMachine(o) gets each machine as its own read lands, so a slow machine never holds the others; onList(ms,
 *  why, unrouted) gets the list first, with the network-only machines (nothing to read for them). The machine carries its page (its own Studio) when home's host entry names one. Reads are the kept ones (KEEP_MS).
 *  @returns {Promise<any[] & { listWhy?: string }>} */
export async function otherMachinesAgents(ctx, signal, /** @type {((o: any) => void) | undefined} */ onMachine = undefined, /** @type {((ms: any[], why: string, unrouted: any[]) => void) | undefined} */ onList = undefined) {
  // With a signal, each read ends when it aborts (a refresh bounds its reads, so one machine that never answers can't hold it): an aborted
  // machine read comes back as can't reach, never as a good read with no agents.
  const read = (/** @type {string} */ path) => {
    const f = readKept(ctx, path, signal);
    if (!signal) return f;
    if (signal.aborted) return Promise.resolve(null);
    return new Promise((res, rej) => {
      const off = () => res(null);
      signal.addEventListener("abort", off, { once: true });
      f.then((v) => { signal.removeEventListener("abort", off); res(v); }, (e) => { signal.removeEventListener("abort", off); rej(e); });
    });
  };
  const list = await read("/api/places/machines/");
  // A list that failed (no answer, ok:false, no array, or the server's own 'why') is said with the local rows, never dropped.
  const failed = !list || list.ok === false || !Array.isArray(list.machines) || (typeof list.why === "string" && list.why !== "");
  const ms = !failed ? list.machines : Array.isArray(list?.machines) ? list.machines : [];
  const listWhy = failed ? (typeof list?.why === "string" && list.why) || MWORDS.listFailed : "";
  // The network's machines this Core has no route to yet (the server's unrouted list): each a machine with nothing read from it, so Agents
  // shows it with what the network knows, never as unreachable (nothing tried to reach it). No read is made for them, so they go out with the
  // list (onList), never held behind a paired machine's slow read. Their ids live under directory: (Core's prefix for directory-only
  // entries), which no paired machine's alias can be, so the two never share a location.
  const unrouted = [];
  for (const m of !failed && Array.isArray(list.unrouted) ? list.unrouted : []) {
    if (!m || typeof m.id !== "string" || !DIRECTORY_ID.test(m.id) || typeof m.name !== "string" || !m.name) continue;
    unrouted.push({ machine: { id: `directory:${m.id}`, name: m.name.slice(0, 60), machineId: m.id, kind: m.kind === "hosted" ? "hosted" : "own", ...(m.unnamed === true ? { unnamed: true } : {}),
      // Its name is another of the network's machines' too (perhaps one past the list's limit): never matched by name (locations.mjs).
      ...(m.sharedName === true ? { sharedName: true } : {}) }, agents: [], unrouted: true });
  }
  onList?.(ms, listWhy, unrouted);
  const out = await Promise.all(ms.map(async (m) => {
    const r = await read(`/api/places/machines/${encodeURIComponent(m.id)}/agents`), cut = r === null && !!signal?.aborted;
    // A read that answered without an agents list is a failed read (said, so the agents shown before are kept), never a good empty one.
    const noList = !!r && !r.why && r.ok !== false && !Array.isArray(r.agents);
    const agents = r && r.ok !== false && Array.isArray(r.agents) ? r.agents : [];
    const rigs = Array.isArray(r?.unreadRigs) ? r.unreadRigs.filter((x) => typeof x === "string" && x).slice(0, 20) : [];
    // Its services (terminal and infrastructure seats): the tree shows them, never counted or listed as agents.
    const services = r && r.ok !== false && Array.isArray(r.services) ? r.services.filter((x) => x && typeof x.seat === "string") : [];
    // The link's own state rides along: without it the location page never said a refused machine's reason, only "couldn't
    // read it" over its last-seen agents for the ten minutes they're kept.
    const link = typeof m.link === "string" && /^[a-z-]{1,24}$/.test(m.link) ? { link: m.link } : {};
    // Its own host id (Core's machineId) rides along too: the network names its seats by it (<seat>@<host id>), so the same seat isn't
    // listed twice, once from this read and once from the network's.
    const own = typeof m.machineId === "string" && DIRECTORY_ID.test(m.machineId) ? { machineId: m.machineId } : {};
    const o = { machine: { id: m.id, name: m.name, ...(typeof m.page === "string" && /^https:\/\/[^\s"'<>]+$/.test(m.page) ? { page: m.page } : {}), ...link, ...own }, agents, ...(r?.why || r?.ok === false || cut || noList ? { why: r?.why || MWORDS.cant(m.name) } : {}),
      ...(agents.length && typeof r?.readAt === "string" ? { lastSeen: r.readAt } : {}), ...(rigs.length ? { unreadRigs: rigs } : {}), ...(services.length ? { services } : {}),
      ...(r && !r.why && r.ok !== false && typeof r.readTime === "string" && Number.isFinite(Date.parse(r.readTime)) ? { [READ_TIME]: r.readTime } : {}) };
    if (!signal?.aborted) onMachine?.(o);
    return o;
  }));
  out.push(...unrouted);
  return failed ? Object.assign(out, { listWhy }) : out;
}
