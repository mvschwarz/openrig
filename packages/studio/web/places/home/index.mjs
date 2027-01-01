// @ts-check
// Home is the Press.
// Agents write pages and posts as files by convention (server/places/lib/press.mjs); Studio only reads, checks and shows them.
// The sidebar is the day spine: days newest first, today open, the rest of this week one row each, then "Last week", then months. Inside a
// day: the front page, each "<Workstream> journal" with the posts it drew on, "Other posts", and any file that can't be read.
// The main area shows one piece with its breadcrumb and "Made by <author> · <time>": a front page or a journal in a sandboxed frame (no
// scripts, no Studio origin; a click on a Studio link moves this page), a post as Markdown in Studio's style, an older JSON edition drawn
// the way Home drew it. Opening Home shows today's front page, else the newest journal, else the newest post.
// Search, the Kind / Workstream / Author filters and "Read these days" are ./find.mjs: the sidebar's search and menus sit in its
// press-find slot, a filtered spine and the results replace the spine and the piece while a search or a filter is on, and the stepper sits
// over a piece while reading.
// Page | Cards: a front page whose story marks name at least one story gets Studio's switch in the piece bar, beside Made by.
// Cards is the same day laid out as cards (server/places/lib/press-read.mjs cardsHtml), drawn in the same sandboxed frame as Page, never in
// Studio's own origin. The choice is in the address (?view=cards), so Back and a shared link keep it; Page is the default. Marks the page's
// checker left out show as one quiet line under the switch in Cards: the count, with the reasons when it's opened.
import { html, render, nothing, mount, trusted, repeat } from "../../shell/tpl.mjs";
import { waiting } from "../../kit/waiting.mjs";   // the kit's one waiting mark
import { styles, titleHtml } from "../work/view.mjs";
import { qs } from "../../shell/html.mjs";
import { markdown } from "../../shell/markdown.mjs";
import { icon } from "../../kit/icons.mjs";
import { agentsOf, markTpl } from "../work/list.mjs";
import { namesOf } from "../../live-log.mjs";   // Live's one naming rule: namesakes read apart by their rig
import { olderFront, olderJournal, olderPost, olderWelcome } from "./older.mjs";
import { setConversationDraft } from "../agents/index.mjs";
import { parseStreams, streamsHref, streamsMain, SWORDS } from "./streams.mjs";
import { nextSignin, waitsToPlace, providersUsed } from "../accounts/index.mjs";
import { treeName, FWORDS, parseFind, findParams, finding, findOnly, carry, seatsOf, authorQuery, findUrl, findBarTpl, findSpineTpl, resultsTpl, stepperTpl, needsCount } from "./find.mjs";

/** The frame's sandbox: links may move this page on a click and open new tabs; never scripts, never Studio's origin (press-read.mjs). */
export const FRAME_SANDBOX = "allow-top-navigation-by-user-activation allow-popups allow-popups-to-escape-sandbox";
/** The words Home shows. */
// A Press day's short words, day first ("5 Dec"; the year when it isn't this year's), and a run's ("5 to 7 Dec", "30 Nov to 2 Dec").
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const ymd = (/** @type {string} */ d) => ({ y: d.slice(0, 4), m: MON[Number(d.slice(5, 7)) - 1] ?? "", n: String(Number(d.slice(8, 10))) });
const yearOf = (/** @type {string} */ y) => (y !== String(new Date().getFullYear()) ? ` ${y}` : "");
export const shortDay = (/** @type {string} */ d) => { const x = ymd(d); return `${x.n} ${x.m}${yearOf(x.y)}`; };
export const fromTo = (/** @type {string} */ a, /** @type {string} */ b) => {
  const x = ymd(a), y = ymd(b);
  return x.y === y.y && x.m === y.m ? `${x.n} to ${y.n} ${y.m}${yearOf(y.y)}` : `${x.n} ${x.m}${x.y !== y.y ? ` ${x.y}` : ""} to ${y.n} ${y.m}${yearOf(y.y)}`;
};
export const PWORDS = Object.freeze({
  frontPage: "Front page",
  journal: (/** @type {string} */ name) => `${name} journal`,
  otherPosts: "Other posts",
  today: "today",
  madeBy: "Made by",
  /** The author link's accessible name: where it goes. */
  authorConv: (/** @type {string} */ name) => `${name}'s conversation`,
  // Beside Made by: the author's conversation, with this piece named in its box (barTpl).
  askAbout: (/** @type {string} */ name) => `Ask ${name} about this`,
  // The box's first words, the person's own to send or change: which piece, and its Press file (the agent's own words for it).
  aboutPiece: (/** @type {string} */ kind, /** @type {string} */ title, /** @type {string} */ rel) =>
    `About your ${kind === "front-page" ? "front page" : kind === "journal" ? "journal" : "post"}${title ? ` “${title}”` : ""}${rel ? ` (${rel})` : ""}: `,
  alsoIn: (/** @type {string} */ journal) => `Also in the ${journal} →`,
  alsoInRow: (/** @type {string} */ journal) => `also in ${journal}`,
  // The Press by default: one team has the daily post and the
  // morning front page, so nothing here waits for more teams.
  firstLine: "Your team's posts land here by day.",
  frontEach: (/** @type {string} */ time) => `A new front page comes each morning at ${time}, covering the last 24 hours.`,
  // Under the before-first line: what the duties need, plainly (a 07:00 duty isn't a promise of a page at 07:00).
  needs: (/** @type {string} */ lead, /** @type {boolean} */ both) => `${both ? "Both need" : "It needs"} OpenRig running on this computer and ${lead} signed in.`,
  // On a machine that isn't the viewer's own computer (a Hosted machine), "this computer" is wrong: what the lead
  // needs is its coding agent signed in on that machine, from Sign-ins.
  needsOn: (/** @type {string} */ lead, /** @type {string} */ app, /** @type {string} */ machine) =>
    `${lead} needs ${app || "its coding agent"} signed in${machine ? ` on ${machine}` : ""}.`,
  signins: "Sign-ins",
  off: "The Press is off for this team.",
  turnOn: "Turn it on",
  turningOn: "Turning it on…",
  // The Press used to sit empty with no word of when anything would come: before the first piece, when the registered duties say.
  firstDue: (/** @type {string} */ lead, /** @type {string} */ post, /** @type {string} */ front) => `${lead}'s first post comes ${post}, and the first front page ${front}.`,
  firstPost: (/** @type {string} */ lead, /** @type {string} */ post) => `${lead}'s first post comes ${post}.`,
  firstFront: (/** @type {string} */ front) => `The first front page comes ${front}.`,
  explainer: "This is the Press. Your team writes posts here about its work.",
  cantRead: "can't be read",
  because: (/** @type {string} */ file) => `${file} can't be read, because:`,
  newerBroken: (/** @type {string} */ file) => `A newer version, ${file}, can't be read, because:`,
  // The one next step under a file that can't be read: its author, else this Studio's lead (named, never "your lead").
  askFix: (/** @type {string} */ who) => `Ask ${who} to write a corrected file.`, askLead: (/** @type {string} */ lead) => `Ask ${lead} to fix it.`,
  corrected: "Corrected. Earlier versions:",
  version: (/** @type {number} */ n) => `version ${n}`,
  olderVersion: (/** @type {number} */ n, /** @type {number} */ of) => `This is version ${n} of ${of}.`,
  readNewest: "Read the newest →",
  olderSlot: "Written here before the Press:",
  olderOpen: "Read it →",
  pressOne: "The Press's page for this day →",
  reading: "Reading the Press…",
  notHere: "That piece isn't in the Press.",
  // A day or run of days with nothing published, between the first and the newest day: a fact, never a skip.
  nothingPublished: "nothing published",
  nothingOn: (/** @type {string} */ from, /** @type {string} */ to = from) => (from === to ? `Nothing was published on ${shortDay(from)}.` : `Nothing was published from ${fromTo(from, to)}.`),
  home: "Home",
  // Page | Cards.
  page: "Page", cards: "Cards", view: "View",
  marksLeft: (/** @type {number} */ n) => `${n} ${n === 1 ? "mark" : "marks"} couldn't be used`,
});
// Home's Welcome: what this Studio is and the one way to start, until the team's first Press post; then the Press, with the Welcome kept
// in Home's list. One page for every Studio (Core and Hosted).
export const WWORDS = Object.freeze({
  heading: "Welcome to your Studio",
  row: "Welcome",
  // What Studio is, the one way to start, and where things are: the first thing a person sees.
  intro: "Your team of agents works here. Ask it for things, answer what it asks you, and read what it did.",
  line: (/** @type {string} */ lead) => `${lead} leads your team. Tell it what you want built, fixed or figured out, and it gets the team on it.`,
  talk: (/** @type {string} */ lead) => `Talk to ${lead} →`,
  // Each starts the lead's Conversation with it filled in.
  asks: Object.freeze(["Build a page that lists this week's classes", "Find out why sign-up fails on phones", "Tell me what changed in this project this week"]),
  noLead: "No agent is set as this team's lead yet. Any agent takes requests in its Conversation.",
  toAgents: "Open your agents →",
  today: "Today's front page",
  how: "How it works",
  // The places as cards: [icon, name, what it's for, where it goes].
  cards: Object.freeze([
    ["needs-you", "Needs you", "Questions your team asks you, and anything waiting on you.", "needs"],
    ["agents", "Agents", "Your team, where each agent is and what it's doing. Talk to any of them.", "agents"],
    ["work", "Work", "What's being worked on, what's done and what's stuck.", "work"],
    ["files", "Files", "What your team made. A page opens as a page.", "files"],
  ]),
  pressCard: "Your team posts what it did, and each morning a front page sums up the last 24 hours. It's all here on Home, by day.",
});

// Home before the Press exists: it opens on what the team did and made, with one way to ask, instead of
// a Welcome that said nothing about a team that built an app that day. The Press takes over Home once its first piece exists.
/** How long Home goes on showing nothing in the lead's line while Core's readiness can't be read, before saying it's checking. */
export const CHECKING_AFTER_MS = 15_000;
export const TWORDS = Object.freeze({
  heading: "Your Studio",
  // While Core's readiness still can't be read after CHECKING_AFTER_MS: in the lead's line, so it never stays blank; the page keeps checking.
  checking: "Checking on your team…",
  line: "Your team's lead is ready. Ask it for anything.",
  // Until the lead is ready (the host's leadUp false: the kernel booting or partly ready, or the lead's seat still starting): never
  // "ready" above a box nobody can answer yet.
  starting: "Starting your team, about a minute per agent.",
  // Core's kernel boot failed (bootstrap_failed, spec_missing or degraded): neither starting nor ready. Core checks only when OpenRig
  // starts, so starting it again is the step. With no terminal (noShell), nothing restarts a failed boot on its own (Core keeps running),
  // so the step is asking whoever runs the machine.
  failed: "Your team couldn't start on this computer.", retry: "To try again, restart OpenRig:",
  failedNoShell: "Ask whoever looks after this computer to restart OpenRig.",
  noLead: "This machine has no team lead set up yet, so there's no one to ask.",
  box: "Ask your team for something…",
  ask: "Ask your team",
  tryLabel: "Or try",
  today: "Today", lately: "Lately",
  made: (/** @type {string} */ name) => `${name}, made by your team`,
  open: "Open",
  nothing: "Nothing finished yet. Ask your team for something above, and what it makes and finishes shows here.",
  nothingYet: "Nothing finished yet. What your team makes and finishes shows here.",
  // An empty Home, while no workstream exists yet: the product term, taught once where it first shows.
  // It names the lead the person asks: their Advisor on a kernel team, else the lead by name (a general team's own lead).
  streamsTeach: (/** @type {string} */ who) => `A workstream gathers the posts about one line of work into a daily journal. Ask ${who} to start one.`,
  cantRead: "What your team did couldn't be read just now.",
  needsNone: "Nothing needs you right now.",
  // The lead can't run until its sign-in is done: one plain sentence and the one link, never "ready" above a box that can't be answered.
  needsSignin: (/** @type {string} */ app) => `Your team's lead needs ${app} signed in first.`,
  signIn: (/** @type {string} */ app) => `Sign in to ${app}`,
  // Neither the team's list nor Core could say which coding agent the lead runs: no app is named (never a guess), and Sign-ins shows both.
  needsSigninAny: "Your team's lead needs to be signed in first.", openSignins: "Go to Sign-ins",
  // Sign-ins saved a Claude sign-in that isn't the agents' yet (placingOf): not "needs Claude signed in", which it is. Sign-ins has the retry.
  placing: "Your Claude sign-in worked, but your agents aren't using it yet.",
  // Core couldn't start the team because no coding agent is signed in (its kernel status, auth_blocked). Core checks only when OpenRig
  // starts, so a sign-in alone doesn't start the team: the next step is starting OpenRig again, in Core's own commands.
  signedOut: Object.freeze({
    // The coding agents chosen at setup (Core counts only those); none chosen: both.
    line: (/** @type {string} */ apps) => `Your team hasn't started: OpenRig needs ${apps} signed in on this computer.`,
    commands: "Sign in on this computer: run", or: "or",
    // Signed in since (Sign-ins says so), but Core checks only when OpenRig starts: the restart is all that's left.
    signedIn: (/** @type {string[]} */ apps) => `${apps.join(" and ")} ${apps.length > 1 ? "are" : "is"} signed in, so your team can start now.`,
    restart: "Then start OpenRig again, and your team starts:", then: "then",
    // Where the person has no terminal (the host's noShell): no command to run, only what happens and who to tell.
    restartNoShell: "Your machine restarts it on its own. If it doesn't within a few minutes, contact whoever runs this machine.",
    // Which coding agents were chosen couldn't be read: none is named as the fix (signing in to one not chosen wouldn't start the team).
    // The person reads the choice themselves, then signs in that one.
    unread: "Your team hasn't started: OpenRig needs the coding agent chosen at setup signed in on this computer, and Studio can't tell which one from here.",
    which: "To see which, run", thenSignIn: "then sign that one in.",
    // Where the person has no terminal (the host's noShell): no command, only Studio's own Sign-ins page.
    signinNoShell: "Sign in on the Sign-ins page.",
    whichNoShell: "Sign in on the Sign-ins page, or ask whoever runs this machine which one it uses.",
  }),
  // Before any team runs, Home's ask goes to the kernel (Core's default receiver, its Operator): the words name the Advisor and Operator,
  // never a "team's lead" that doesn't exist yet.
  kernel: Object.freeze({ line: "Your Advisor and Operator are ready. Ask them for anything.", box: "Ask them for something…", ask: "Ask",
    needsSignin: (/** @type {string} */ app) => `Your Advisor and Operator need ${app} signed in first.`,
    needsSigninAny: "Your Advisor and Operator need to be signed in first.",
    nothing: "Nothing finished yet. Ask them for something above, and what gets made and finished shows here." }),
  needsSome: (/** @type {number | string} */ n) => `${n} ${n === 1 ? "thing needs" : "things need"} you →`,
});

/** The coding agents chosen at setup, from the host's agents answer: null when the choice couldn't be read (kernelProvidersUnread), kept
 *  apart from none chosen ([]: no kernelProviders), which offers both. @param {any} ro /api/studio/agents @returns {string[] | null} */
export const kernelProvidersOf = (ro) => (ro?.kernelProvidersUnread === true ? null
  : Array.isArray(ro?.kernelProviders) ? ro.kernelProviders.filter((/** @type {unknown} */ x) => x === "claude" || x === "codex") : []);
/** Who Home's Ask goes to: the kernel's Advisor (the one the person talks to) when the host's agents answer lists it and it isn't offline
 *  (stopped, exited or detached: the first ask would reach nobody while the lead could answer), else the lead. Only Home's ask; the lead
 *  stays the lead everywhere else. @param {any} ro /api/studio/agents @param {string} lead @returns {string} */
const ASK_OFFLINE = new Set(["offline", "stopped", "exited", "detached", "released"]);
export function askTargetOf(ro, lead) {
  const a = (Array.isArray(ro?.agents) ? ro.agents : []).find((/** @type {any} */ x) => x && typeof x.id === "string" && x.id
    && x.rig === "kernel" && x.about?.logicalId === "advisor.lead");
  return a && !ASK_OFFLINE.has(a.state) ? a.id : lead;
}
/** The apps the team made: live ones, never Studio's own setup apps. @param {any} r /api/studio/apps */
export const madeApps = (r) => (Array.isArray(r?.apps) ? r.apps : []).filter((/** @type {any} */ a) => a && !a.archived && a.folder !== "studio" && !["setup", "sign-in", "connections"].includes(a.id));
// A "Not right?" correction (Studio's own row to the Operator, summary "Not right: <choice> · <line>", server/places/library.mjs) reads on
// Today as what happened to the line, in the person's words; the row's own summary stays as the Operator reads it (the raw
// summary showed on Home). Any other title is shown as it is.
const CORRECTED = Object.freeze({ "Already done": "filed as done", "Not mine": "taken off your list", "Wrong project": "moved to its project", Edit: "reworded" });
export const todayTitle = (/** @type {string} */ title) => {
  const m = /^Not right: (Already done|Not mine|Wrong project|Edit) · (.+)$/s.exec(String(title ?? ""));
  return m ? `${m[2].trim()}: ${CORRECTED[/** @type {keyof typeof CORRECTED} */ (m[1])]}, as you said` : String(title ?? "");
};
/**
 * What the team finished, newest first: closed and not canceled, and one line per result. A request and the answer that carried it back show
 * once, under the request's (older) title (never twice). @param {any} d /api/places/work/latest
 */
// A machine's own "sign in" ask ("<machine>: sign in to Claude"; server/places/recovery.mjs signinAskFolded's rule): the machine closes it
// once the sign-in is done, and that's housekeeping, never something the team finished.
const SIGNIN_ASK_TITLE = /^.{1,160}: sign in to (?:Claude|Codex)$/;
export function doneOf(d) {
  if (!d || d.ok === false) return null;
  const items = (Array.isArray(d.items) ? d.items : []).filter((/** @type {any} */ i) => i && !i.open && !i.canceled && i.title && !SIGNIN_ASK_TITLE.test(String(i.title)));
  const t = (/** @type {any} */ i) => { const v = Date.parse(i.updatedAt ?? ""); return Number.isFinite(v) ? v : 0; };
  const byTitle = new Map();
  for (const i of [...items].sort((a, b) => t(a) - t(b))) { const k = String(i.title).trim().toLowerCase(); if (!byTitle.has(k)) byTitle.set(k, { ...i, at: t(i) }); else byTitle.get(k).at = Math.max(byTitle.get(k).at, t(i)); }
  return [...byTitle.values()].sort((a, b) => b.at - a.at);
}
/** Whether a time is today on this browser's clock. @param {number} at @param {number} [now] */
const isToday = (at, now = Date.now()) => !!at && new Date(at).toDateString() === new Date(now).toDateString();
// Home's line per linked machine: under the network's Press, each of this Studio's
// other machines with what it finished today and what's waiting, read live (GET /api/places/fleetwork/today, Work's own read). A machine that
// can't be read says so; it's never a zero.
export const MWORDS = {
  heading: "Your other machines",
  finished: (/** @type {number} */ n, /** @type {boolean} */ more) => (n === 0 ? "nothing finished yet today" : `${n}${more ? "+" : ""} finished today`),
  waiting: (/** @type {number} */ n, /** @type {boolean} */ more) => (n === 0 ? "nothing waiting" : `${n}${more ? "+" : ""} waiting`),
  down: "can't be reached right now",
  older: "can't be read from here yet: its OpenRig needs an update",
  asOf: (/** @type {string} */ t) => `as of ${t}`,
};
/** @param {any} m the /today answer, or null before it's read (nothing is drawn then) @param {number} [now] */
export function machinesTodayTpl(m, now = Date.now()) {
  const list = m && m.ok !== false && Array.isArray(m.machines) ? m.machines.filter((/** @type {any} */ x) => x && typeof x.id === "string") : [];
  if (!list.length) return nothing;
  const line = (/** @type {any} */ x) => {
    if (x.state === "unreadable") return MWORDS.down;
    if (x.state === "older") return MWORDS.older;
    const parts = [...(typeof x.finished === "number" ? [MWORDS.finished(x.finished, x.finishedBounded === true)] : []), MWORDS.waiting(Number(x.waiting) || 0, x.waitingBounded === true)];
    const at = x.state === "stale" && x.readAt ? new Date(x.readAt) : null;
    return `${parts.join(" · ")}${at && Number.isFinite(at.getTime()) && now - at.getTime() > 60_000 ? ` (${MWORDS.asOf(at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }))})` : ""}`;
  };
  return html`<section class="press-today-done press-machines" data-home-machines><h3>${MWORDS.heading}</h3><ul class="press-today-list">${list.map((/** @type {any} */ x) =>
    html`<li data-home-machine=${x.id}><b>${String(x.name ?? x.id)}</b> · <span>${line(x)}</span></li>`)}</ul></section>`;
}

/**
 * Home before the Press: the team's name, one ask, Today (what it made, then what it finished), one Needs you line, and the Press's line at
 * the foot. While the lead's sign-in is still needed (signin: "claude" | "codex", from Sign-ins' own nextSignin), the line and the ask give way to
 * one sentence and the one sign-in link. signinSure false: which app the lead runs isn't known, so the sentence names none and the
 * link opens Sign-ins without starting one. askTo: who the Ask goes to (askTargetOf; talk is its Conversation), else the lead.
 * leadUp (the host's, from Core's readiness): true, the line and the box; false, the lead (or the kernel) is still starting, so only
 * "Starting your team"; null, nobody can say, so the box without "ready". askReading: the agents answer isn't back yet, so neither is drawn;
 * checking: it still couldn't be read after CHECKING_AFTER_MS, so the lead's line says the page is checking. noShell: the person has no terminal
 * here (the host's noShell), so no step is a command: the restart is what happens on its own, never "rig daemon stop / start", and a
 * sign-in is on Studio's Sign-ins page, never "claude auth login", "codex login" or "rig config get provider.selected".
 * @param {{ name: string, lead: string, talk: string, askTo?: string, leadUp?: boolean | null, askReading?: boolean, checking?: boolean, noShell?: boolean, apps: any[] | null, done: any[] | null, needs: number | string | null, foot: any, ctx: any, now?: number, signin?: string, signinSure?: boolean, missed?: any, tour?: any, machines?: any, blocked?: boolean, signinOk?: boolean, providers?: string[] | null, signedIn?: string[], kernelStarting?: boolean, kernelFailed?: boolean, streamsNone?: boolean, streamsWho?: string, placing?: boolean }} o
 */
export function todayTpl({ name, lead, talk, askTo = lead, leadUp = /** @type {boolean | null} */ (true), askReading = false, checking = false, noShell = false, apps, done, needs, foot, ctx, now = Date.now(), signin = "", signinSure = true, missed = /** @type {any} */ (nothing), machines = /** @type {any} */ (null), blocked = false, signinOk = false, providers = /** @type {string[] | null} */ ([]), signedIn = /** @type {string[]} */ ([]), kernelStarting = false, kernelFailed = false, streamsNone = false, streamsWho = "", placing = false }) {
  // A Claude sign-in that worked but isn't the agents' yet: its own line on top, in place of Claude's "needs ... signed in" lines (it is
  // signed in). Another provider the team waits on (a Codex team) keeps its own step below it; a team whose lead already runs keeps its Ask box.
  if (placing && signin === "claude") signin = "";
  const W = /@kernel$/.test(String(lead ?? "")) ? { ...TWORDS, ...TWORDS.kernel } : TWORDS;
  const allToday = !!done?.length && done.every((/** @type {any} */ i) => isToday(i.at, now));
  const rows = [...(apps ?? []).map((/** @type {any} */ a) => html`<li data-today-app=${a.id}><span>${TWORDS.made(a.name)}</span> <a class="or-link" href=${ctx.href({ app: a.id })}>${TWORDS.open}</a></li>`),
    ...(done ?? []).map((/** @type {any} */ i) => html`<li data-today-item=${i.id}><a class="or-link" href=${ctx.href({ item: i.id })}>${titleHtml(todayTitle(i.title))}</a></li>`)];
  // A read that failed says so, never "nothing": what was read is listed, and the line says the rest couldn't be.
  const failed = done === null || apps === null;
  const list = html`${rows.length ? html`<ul class="press-today-list">${rows}</ul>` : failed ? nothing : html`<p class="v2-none">${lead && !signin && leadUp !== false && !askReading ? W.nothing : TWORDS.nothingYet}</p>`}${failed ? html`<p class="v2-none" data-today-cant>${TWORDS.cantRead}</p>` : nothing}`;
  const needsLink = ctx.href({ needs: {} });
  const app = signin === "codex" ? "ChatGPT" : signin === "claude" ? "Claude" : "";
  // No coding agent signed in, so Core's team couldn't start (Core's kernel status): the reason, the one way to sign in (Sign-ins when this
  // Studio has it, else the two commands) and Core's restart step. Before any ask or lead line, which would lead nowhere.
  const S = TWORDS.signedOut, cmd = (/** @type {string} */ c) => html`<code class="mono">${c}</code>`;
  // providers null: the choice couldn't be read (never the same as none chosen, which is both).
  const unread = providers === null;
  const chosen = unread ? [] : ["claude", "codex"].filter((p) => (!providers.length || providers.includes(p)) && !(placing && p === "claude"));
  // Blocked with nothing left to say: Claude alone, and its placing line says it.
  const blockedSays = blocked && (unread || chosen.length > 0);
  const names = chosen.map((p) => (p === "claude" ? "Claude Code" : "Codex")).join(` ${S.or} `);
  const cmds = chosen.map((p) => cmd(p === "claude" ? "claude auth login" : "codex login"));
  // One of the chosen agents is signed in already (Sign-ins' own read): never "needs ... signed in" then, only the restart.
  const nowIn = chosen.filter((p) => signedIn.includes(p)), inNames = nowIn.map((p) => (p === "claude" ? "Claude Code" : "Codex"));
  const restart = noShell ? html`<p data-today-restart>${S.restartNoShell}</p>` : html`<p data-today-restart>${S.restart} ${cmd("rig daemon stop")}, ${S.then} ${cmd("rig daemon start")}.</p>`;
  const placingTpl = placing ? html`<p class="press-welcome-line" data-today-placing>${TWORDS.placing}</p>
    <p><a class="or-btn primary" href="/accounts" data-today-signin-go>${TWORDS.openSignins}</a></p>` : nothing;
  const out = blockedSays && nowIn.length ? html`<p class="press-welcome-line" data-today-signedout data-today-signedin>${S.signedIn(inNames)}</p>
    ${restart}`
    : blockedSays && unread ? html`<p class="press-welcome-line" data-today-signedout data-today-unread>${S.unread}</p>
    ${noShell ? html`<p data-today-which>${S.whichNoShell}</p>` : html`<p data-today-which>${S.which} ${cmd("rig config get provider.selected")}, ${S.thenSignIn}</p>`}${
    signinOk || noShell ? html`<p><a class="or-btn primary" href="/accounts" data-today-signin-go>${TWORDS.openSignins}</a></p>` : nothing}
    ${restart}`
    : blockedSays ? html`<p class="press-welcome-line" data-today-signedout>${S.line(names)}</p>${signinOk
    ? html`<p><a class="or-btn primary" href="/accounts" data-today-signin-go>${TWORDS.openSignins}</a></p>`
    : noShell ? html`<p data-today-signin-cmd>${S.signinNoShell}</p><p><a class="or-btn primary" href="/accounts" data-today-signin-go>${TWORDS.openSignins}</a></p>`
    : html`<p data-today-signin-cmd>${S.commands} ${cmds.length === 2 ? html`${cmds[0]} ${S.or} ${cmds[1]}` : cmds[0]}.</p>`}
    ${restart}` : null;
  return html`<div class="press-page press-today" data-today><h2>${name || TWORDS.heading}</h2>${missed}${placingTpl}${out ? out : blocked ? nothing : lead && app && !signinSure ? html`<p class="press-welcome-line" data-today-signin>${W.needsSigninAny}</p>
    <p><a class="or-btn primary" href="/accounts" data-today-signin-go>${TWORDS.openSignins}</a></p>` : lead && app ? html`<p class="press-welcome-line" data-today-signin>${W.needsSignin(app)}</p>
    <p><a class="or-btn primary" href=${`/accounts?start=${signin}`} data-today-signin-go>${TWORDS.signIn(app)}</a></p>` : lead && askReading ? (checking ? html`<p class="press-welcome-line" data-today-checking>${TWORDS.checking}</p>` : nothing)
    : kernelFailed ? html`<p class="press-welcome-line" data-today-failed>${TWORDS.failed}</p>${noShell ? html`<p data-today-restart>${TWORDS.failedNoShell}</p>`
      : html`<p data-today-restart>${TWORDS.retry} ${cmd("rig daemon stop")}, ${S.then} ${cmd("rig daemon start")}.</p>`}`
    : lead && leadUp === false ? html`<p class="press-welcome-line" data-today-starting>${TWORDS.starting}</p>` : lead ? html`${leadUp === true ? html`<p class="press-welcome-line">${W.line}</p>` : nothing}
    <form class="press-ask" data-today-ask action=${talk} data-ask-to=${askTo || nothing}><label class="or-sr" for="press-ask-box">${W.box}</label><textarea id="press-ask-box" class="or-input" rows="2" name="ask" placeholder=${W.box}></textarea>
      <button class="or-btn primary" type="submit">${W.ask}</button></form>
    <p class="press-try"><span class="v2-none">${TWORDS.tryLabel}:</span> ${WWORDS.asks.map((x, n) => html`${n ? " · " : ""}<a class="or-link" href=${talk} data-welcome-ask=${x} data-ask-to=${askTo || nothing}>“${x}”</a>`)}</p>`
    : askReading ? (checking ? html`<p class="press-welcome-line" data-today-checking>${TWORDS.checking}</p>` : nothing) : kernelStarting ? html`<p class="press-welcome-line" data-today-starting>${TWORDS.starting}</p>` : html`<p>${TWORDS.noLead}</p>`}
    <p class="press-today-needs" data-today-needs>${needs === null ? nothing : needs === 0 ? TWORDS.needsNone : html`<a class="or-link" href=${needsLink}>${TWORDS.needsSome(needs)}</a>`}</p>
    <section class="press-today-done"><h3>${allToday || !done?.length ? TWORDS.today : TWORDS.lately}</h3>${list}</section>${machinesTodayTpl(machines, now)}
    ${streamsNone ? html`<p class="v2-none" data-today-streams>${TWORDS.streamsTeach(!askTo || /@kernel$/.test(String(askTo)) ? "your Advisor" : streamsWho || "your team's lead")}</p>` : nothing}
    <div class="press-today-foot">${foot}</div></div>`;
}

/** How often Home reads the agents answer again while the lead is starting. */
export const READY_MS = 5000;
/** Home, opened while the lead is starting ("Starting your team"), follows it on the same open page: the agents answer is read again,
 *  fresh, every everyMs while the page is visible (at once when it's shown again), and each complete answer goes to onRoster, which
 *  redraws and says whether it's still starting. It stops for good once onRoster says it isn't (ready, failed, or a state Core states as neither), and
 *  when the page is left (its signal). A failed read changes nothing and is tried again. The page's own reads and abort, as
 *  followReturn's on an agent's page.
 *  @param {any} ctx @param {AbortSignal} signal @param {(roster: any) => boolean} onRoster
 *  @param {{ everyMs?: number, win?: any }} [o] */
export function followReady(ctx, signal, onRoster, { everyMs = READY_MS, win = globalThis } = {}) {
  if (signal.aborted) return;
  let timer = /** @type {any} */ (null), reading = false, done = false;
  const visible = () => win.document?.visibilityState !== "hidden";
  const stop = () => { done = true; clearTimeout(timer); timer = null; };
  const schedule = () => { clearTimeout(timer); timer = setTimeout(read, everyMs); timer?.unref?.(); };
  const read = async () => {
    timer = null;
    if (done || signal.aborted || reading) return;
    if (visible()) {
      reading = true;
      const r = await Promise.resolve(ctx.api("/api/studio/agents", { signal, fresh: true })).catch(() => null);
      reading = false;
      if (done || signal.aborted) return;
      if (r && typeof r === "object" && r.ok !== false && !onRoster(r)) { stop(); return; }
    }
    schedule();
  };
  signal.addEventListener("abort", stop, { once: true });
  win.document?.addEventListener?.("visibilitychange", () => { if (!done && !signal.aborted && visible() && !reading) { clearTimeout(timer); read(); } }, { signal });
  schedule();
}

// ---- the route: /home, /home?days=1 (a phone's day list), /home/<date>, /home/<date>/front-page, /home/<date>/journals/<ws>, /home/<date>/posts/<id> ----
const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/, DAY = /^\d{4}-\d{2}-\d{2}$/;
/** @typedef {{ date?: string, kind?: "front-page" | "journal" | "post", slug?: string, rev?: number, older?: boolean, broken?: string, show?: string, days?: boolean, view?: "cards", welcome?: boolean } & import("./find.mjs").FindRoute & import("./streams.mjs").StreamsRoute} PressRoute */
/** @param {string[]} segments @param {Record<string, string>} [params] @returns {PressRoute | null} */
export function parseRoute(segments, params = {}) {
  /** @type {PressRoute} */ const r = { ...parseFind(params) };   // the search, filters and reading, on any address
  if (/^(lastweek|\d{4}-\d{2})$/.test(params.show ?? "")) r.show = params.show;
  if (segments[0] === "workstreams") return parseStreams(segments, params);   // Workstreams (streams.mjs)
  if (!segments.length) { if (params.days === "1") r.days = true; if (params.welcome === "1") r.welcome = true; return r; }
  const [date, a, b] = segments;
  if (!DAY.test(date) || segments.length > 3) return null;
  r.date = date;
  if (segments.length === 1) { if (typeof params.broken === "string" && params.broken.length <= 300) r.broken = params.broken; return r; }
  if (a === "front-page" && segments.length === 2) r.kind = "front-page";
  else if ((a === "journals" || a === "posts") && segments.length === 3 && SLUG.test(b ?? "")) { r.kind = a === "journals" ? "journal" : "post"; r.slug = b; }
  else return null;
  if (/^[1-9]\d{0,3}$/.test(params.r ?? "")) r.rev = Number(params.r);
  if (params.older === "1") r.older = true;
  if (params.view === "cards" && r.kind === "front-page") r.view = "cards";
  return r;
}
/** @param {PressRoute} [r] */
export function routeHref(r = {}) {
  if (r.streams) return streamsHref(r);
  const path = !r.date ? "" : !r.kind ? `/${r.date}` : r.kind === "front-page" ? `/${r.date}/front-page` : `/${r.date}/${r.kind === "journal" ? "journals" : "posts"}/${r.slug}`;
  return path + qs({ r: r.kind && r.rev ? r.rev : "", older: r.kind && r.older ? "1" : "", view: r.kind === "front-page" && r.view === "cards" ? "cards" : "", broken: !r.kind && r.date ? r.broken ?? "" : "", show: r.show ?? "", days: !r.date && r.days ? "1" : "", welcome: !r.date && r.welcome ? "1" : "", ...findParams(r) });
}
/** The same route as a whole Studio address (/home/...), for the page's own links. @param {PressRoute} [r] */
export const homeHref = (r = {}) => `/home${routeHref(r)}`;
/** A piece's link from the server (/home/...) as a route. @param {string | null | undefined} link */
export const routeOf = (link) => { if (!link) return null; const u = new URL(link, "http://x"); const segs = u.pathname.split("/").filter(Boolean); return segs[0] === "home" ? parseRoute(segs.slice(1), Object.fromEntries(u.searchParams)) : null; };

// ---- reading: one read per address per render (the sidebar and the main area ask at the same moment) ----
let memo = new WeakMap();
/** @param {any} ctx @param {string} url */
const read = (ctx, url) => { let m = memo.get(ctx); if (!m) memo.set(ctx, (m = new Map())); if (!m.has(url)) m.set(url, Promise.resolve(ctx.api(url)).catch(() => null)); return m.get(url); };
/** Older groups the person opened (Last week, a month), read once each; kept for this tab. */
const openedGroups = new Set();
/** Rows the person opened or closed by hand: key -> open. */
const toggled = new Map();
export function _resetHome() { openedGroups.clear(); toggled.clear(); }
/** The Press for this route: today and this week, the route's own day, and the older groups opened; their days merged by date. @param {any} ctx @param {PressRoute} r */
async function loadPress(ctx, r) {
  const base = await read(ctx, `/api/places/home/press${qs({ day: r.date ?? "" })}`);
  if (!base || base.ok === false) return base ?? { ok: false, why: "The Press can't be read right now." };
  const wants = [...openedGroups, ...(r.show ? [r.show] : [])].filter((k) => base.groups?.some((/** @type {any} */ g) => g.key === k));
  const more = await Promise.all([...new Set(wants)].map((k) => read(ctx, `/api/places/home/press${qs(k === "lastweek" ? { week: "last" } : { month: k })}`)));
  const days = new Map();
  for (const x of [base, ...more]) for (const g of x?.groups ?? []) for (const d of g.days) if (d.day) days.set(d.date, d.day);
  return { ...base, groups: base.groups.map((/** @type {any} */ g) => ({ ...g, days: g.days.map((/** @type {any} */ d) => ({ ...d, day: days.get(d.date) ?? d.day })) })) };
}
const allDays = (/** @type {any} */ p) => (p?.groups ?? []).flatMap((/** @type {any} */ g) => g.days);
const dayIn = (/** @type {any} */ p, /** @type {string} */ date) => allDays(p).find((/** @type {any} */ d) => d.date === date) ?? null;
const postsOf = (/** @type {any} */ day) => [...day.journals.flatMap((/** @type {any} */ j) => j.posts.map((/** @type {any} */ x) => x.piece)), ...day.other];
const stamp = (/** @type {any} */ p) => Date.parse(p?.at ?? "") || 0;
/** A day's own opening piece: its front page, else its newest journal, else its newest post. @param {any} day */
export function dayOpening(day) {
  if (!day) return null;
  const newest = (/** @type {any[]} */ ps) => [...ps].sort((a, b) => stamp(b) - stamp(a))[0] ?? null;
  return (day.front ?? newest(day.journals.map((/** @type {any} */ j) => j.piece)) ?? newest(postsOf(day)))?.link ?? null;
}

// ---- words ----
const lname = (/** @type {any} */ a) => String(a ?? "").split("@")[0];
/** An author as people know it: the roster's name for that agent (the kernel's members are "Advisor" and "Operator", their pod's name, never
 *  a title or an address). An author off this machine's roster reads by Live's one naming rule (namesOf) over the roster and the page's
 *  authors, so it reads apart from a namesake on the roster or on the same page ("builder1 · lab"), and alone by its short name.
 *  @param {Map<string, any> | null | undefined} agents @param {any} a @param {Iterable<string>} [authors] the page's authors */
export const authorName = (agents, a, authors = []) => agents?.get?.(a)?.name || (a ? namesOf([...(agents?.keys?.() ?? []), ...authors, String(a)])(a) : lname(a));
/** Every author on a page's Press (its pieces at any depth): the set authorName reads namesakes apart in. @param {any} x */
export function authorsOf(x, out = new Set(), depth = 0) {
  if (depth > 8 || !x || typeof x !== "object") return out;
  if (Array.isArray(x)) { for (const y of x) authorsOf(y, out, depth + 1); return out; }
  if (typeof x.author === "string" && x.author) out.add(x.author);
  for (const v of Object.values(x)) if (v && typeof v === "object") authorsOf(v, out, depth + 1);
  return out;
}
/** When it was written, in this browser's time ("6:30 AM"); with the day first when that isn't the piece's own day ("2 Dec, 11:40 PM"). */
export function madeAt(/** @type {string | null | undefined} */ iso, /** @type {string} */ date) {
  const t = Date.parse(iso ?? ""); if (!Number.isFinite(t)) return "";
  const w = new Date(t), local = `${w.getFullYear()}-${String(w.getMonth() + 1).padStart(2, "0")}-${String(w.getDate()).padStart(2, "0")}`;
  const time = w.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  return local === date ? time : `${w.getDate()} ${w.toLocaleDateString("en-GB", { month: "short" })}${local.slice(0, 4) !== date.slice(0, 4) ? ` ${local.slice(0, 4)}` : ""}, ${time}`;
}
/**
 * When a duty comes, in the owner's zone, said from today there: "tonight at 10 PM" (today, from 6 PM), "today at 6:30 AM", "tomorrow at
 * 6:30 AM", else "on 10 Dec at 6:30 AM". The time as Made by says it, without ":00" on the hour beside AM or PM. "" when it can't be said.
 * @param {string} iso @param {string | null | undefined} tz @param {{ now?: number, locale?: string }} [o]
 */
export function dueWords(iso, tz, { now = Date.now(), locale = undefined } = {}) {
  const t = Date.parse(iso ?? ""); if (!Number.isFinite(t)) return "";
  try {
    const zone = tz || undefined;
    const day = (/** @type {number} */ x) => new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(x));
    const hour = Number(new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", hourCycle: "h23" }).format(new Date(t)));
    const parts = new Intl.DateTimeFormat(locale, { timeZone: zone, hour: "numeric", minute: "2-digit" }).formatToParts(new Date(t));
    const m = parts.findIndex((x) => x.type === "minute"), onHour = m > 0 && parts[m].value === "00" && parts.some((x) => x.type === "dayPeriod");
    const time = parts.filter((_x, i) => !(onHour && (i === m || (i === m - 1 && parts[i].type === "literal")))).map((x) => x.value).join("");
    const d = day(t), today = day(now), [y, mo, dd] = today.split("-").map(Number), tomorrow = new Date(Date.UTC(y, mo - 1, dd + 1)).toISOString().slice(0, 10);
    return d === today ? `${hour >= 18 ? "tonight" : "today"} at ${time}` : d === tomorrow ? `tomorrow at ${time}` : `on ${shortDay(d)} at ${time}`;
  } catch { return ""; }
}
/**
 * The empty Press's line from the registered duties (the server's firstDue), or "" when they say nothing (Home keeps firstLine then).
 * @param {any} due @param {{ name?: (seat: string) => string, now?: number, locale?: string }} [o]
 */
export function firstDueLine(due, { name = (s) => s.split("@")[0], now = Date.now(), locale = undefined } = {}) {
  if (!due || typeof due !== "object") return "";
  const post = due.post && typeof due.post.lead === "string" && due.post.lead ? dueWords(due.post.at, due.tz, { now, locale }) : "";
  const front = due.front ? dueWords(due.front.at, due.tz, { now, locale }) : "";
  const lead = post ? name(due.post.lead) : "";
  return post && front ? PWORDS.firstDue(lead, post, front) : post ? PWORDS.firstPost(lead, post) : front ? PWORDS.firstFront(front) : "";
}
/** A time of day in the owner's zone and the page's clock style ("6:30 AM", "06:30"), or "" when it can't be said. */
export function clockOf(iso, tz, { locale = undefined } = {}) {
  const t = Date.parse(iso ?? ""); if (!Number.isFinite(t)) return "";
  try { return new Intl.DateTimeFormat(locale, { timeZone: tz || undefined, hour: "numeric", minute: "2-digit" }).format(new Date(t)); } catch { return ""; }
}
/** Who the before-first line's duties need signed in: the post's lead, else the front page's. */
const dueLead = (/** @type {any} */ due) => (typeof due?.post?.lead === "string" && due.post.lead) || (typeof due?.front?.lead === "string" && due.front.lead) || "";
/** The line under the before-first line: "Both need OpenRig running … and <lead> signed in." "" when no duty names a lead. */
export function needsLine(due, { name = (/** @type {string} */ s) => s.split("@")[0], away = null } = {}) {
  const lead = dueLead(due); if (!lead) return "";
  // away: { app, machine, needed } on a machine that isn't the viewer's own computer (the lead's coding agent, as Sign-ins names it). There
  // it's said only while the lead really needs that sign-in (needed: Core says so: the roster's held, from recoveryOf, the agent page's rule): "<lead> needs Claude signed in" under a lead
  // that's signed in and answering read as a problem.
  if (away) return away.needed ? PWORDS.needsOn(name(lead), away.app ?? "", away.machine ?? "") : "";
  return PWORDS.needs(name(lead), !!(due.post && due.front));
}
/** The coding agent a roster entry runs, as Sign-ins names it ("Claude", "Codex"), or "". @param {any} a */
const appOf = (a) => ({ "claude-code": "Claude", claude: "Claude", codex: "Codex" })[String(a?.runtime || a?.app || "")] ?? "";
/** Home's footer under a post while the Press has only posts: when the next front page comes, or nothing about one when none is set. */
export function frontLine(schedule, { locale = undefined } = {}) {
  const time = schedule?.front ? clockOf(schedule.front.at, schedule.tz, { locale }) : "";
  return time ? PWORDS.frontEach(time) : "";
}
/** The whole Press a person stopped: every post they turned off, and the front page off or never set. */
/** A missed Press piece's name, from when it was tried, in the owner's zone: "This morning's front page", "Yesterday's front page",
 *  "Today's post", "Yesterday's post" (the teams post at 05:00, telling the night). @param {{ piece: string, at: string, tz?: string | null }} m */
export function missedPiece(m, now = Date.now()) {
  const day = (/** @type {number} */ t) => { try { return new Intl.DateTimeFormat("en-CA", { timeZone: m.tz || undefined, year: "numeric", month: "2-digit", day: "2-digit" }).format(t); } catch { return new Date(t).toISOString().slice(0, 10); } };
  const same = day(Date.parse(m.at)) === day(now);
  return m.piece === "front" ? (same ? "This morning's front page" : "Yesterday's front page") : same ? "Today's post" : "Yesterday's post";
}
export const MISSED_WORDS = Object.freeze({
  line: (/** @type {string} */ piece, /** @type {boolean} */ ended) => `${piece} ${ended ? "wasn't written" : "hasn't been written yet"}`,
  prompt: (/** @type {string} */ name) => `${name} is waiting at a prompt in its terminal.`,
  // The reason is from when it was tried: once that occurrence is over, the agent may have moved on, so it's said in the past.
  wasPrompt: (/** @type {string} */ name) => `${name} was waiting at a prompt in its terminal.`,
  down: (/** @type {string} */ name) => `${name} wasn't running.`,
  unknown: (/** @type {string} */ name) => `${name} couldn't be reached.`,
  seeNeeds: "See it in Needs you", seeAgent: (/** @type {string} */ name) => `Open ${name}`,
});
/**
 * One line per Press piece that didn't reach its writer (the server's missed, from Core's watchdog record), so a missed front page is
 * never silent: what was missed, what its writer is waiting on, and where the person can act (Needs you holds a waiting prompt; otherwise
 * the writer's page). @param {any} p the Press read @param {any} ctx @param {(seat: string) => string} name
 */
export function missedTpl(p, ctx, name = (s) => s.split("@")[0], now = Date.now()) {
  const list = Array.isArray(p?.missed) ? p.missed.filter((/** @type {any} */ m) => m && (m.piece === "front" || m.piece === "post") && typeof m.seat === "string" && m.seat) : [];
  if (!list.length) return nothing;
  return html`${list.map((/** @type {any} */ m) => {
    // Only a miss still being retried says the agent IS at a prompt and points at Needs you; an ended one says it was, and opens the agent.
    const now2 = m.why === "prompt" && m.ended === false;
    const who = name(m.seat), why = m.why === "prompt" ? (now2 ? MISSED_WORDS.prompt(who) : MISSED_WORDS.wasPrompt(who)) : m.why === "down" ? MISSED_WORDS.down(who) : MISSED_WORDS.unknown(who);
    const to = now2 ? html`<a class="lnk" href=${ctx.href({ needs: {} })}>${MISSED_WORDS.seeNeeds} →</a>` : html`<a class="lnk" href=${ctx.href({ agent: m.seat })}>${MISSED_WORDS.seeAgent(who)} →</a>`;
    return html`<p class="press-missed" role="status" data-press-missed=${m.piece}>${MISSED_WORDS.line(missedPiece(m, now), m.ended !== false)}: ${why} ${to}</p>`;
  })}`;
}
/** The owner's day's front page ({ title, link }), for the Welcome's "Today's front page", or null. @param {any} p */
export function latestFront(p) {
  for (const g of p?.groups ?? []) for (const d of g?.days ?? []) {
    if (d?.date !== p?.today) continue;
    const f = d?.day?.front; if (f?.title && f?.link) return { title: f.title, link: f.link };
  }
  return null;
}
export const pressOff = (/** @type {any} */ p) => !!(p?.off?.posts?.length && (p.off.front || !p.schedule?.front) && !p.schedule?.post);
/** "The Press is off for this team." with Turn it on where this Studio makes changes. */
/** A Welcome card's icon: the kit's own SVG for a fixed place name (sized up in home.css). */
const wic = (/** @type {string} */ name) => trusted(icon(name, { size: 14 }));
/**
 * Home's Welcome, in the Press's look: what Studio is, today's front page when there is one, the one way to start, then the places as
 * cards. Before the first post it carries the Press's own line (when the first post and front page come, or that the Press is off, with
 * Turn it on); after it, only what the Welcome says.
 * @param {{ lead: string, leadName: string, under: any, ctx: any, front?: { title: string, link: string } | null }} o
 */
export function welcomeTpl({ lead, leadName, under, ctx, front = null }) {
  const talk = lead ? ctx.href({ agent: lead, tab: "conv" }) : "";
  const to = (/** @type {string} */ where) => (where === "needs" ? ctx.href({ needs: {} }) : `/${where}`);
  return html`<div class="press-page press-welcome" data-welcome><h2>${WWORDS.heading}</h2><p class="press-welcome-intro">${WWORDS.intro}</p>
    ${front ? html`<a class="press-welcome-today" href=${front.link} data-welcome-today><span class="press-welcome-k">${WWORDS.today}</span><b>${front.title}</b></a>` : nothing}
    <div class="press-welcome-start">${lead ? html`<p class="press-welcome-line">${WWORDS.line(leadName)}</p>
    <p><a class="or-btn primary" href=${talk} data-welcome-talk>${WWORDS.talk(leadName)}</a></p>
    <ul class="press-welcome-asks">${WWORDS.asks.map((x) => html`<li><a class="or-link" href=${talk} data-welcome-ask=${x}>“${x}”</a></li>`)}</ul>`
      : html`<p class="press-welcome-line">${WWORDS.noLead}</p><p><a class="or-btn" href="/agents" data-welcome-agents>${WWORDS.toAgents}</a></p>`}</div>${under}
    <ul class="press-welcome-cards" aria-label=${WWORDS.how}>${WWORDS.cards.map(([i, k, v, where]) => html`<li><a href=${to(where)} data-welcome-place=${where}><span class="press-welcome-ic" aria-hidden="true">${wic(i)}</span><b>${k}</b><span>${v}</span></a></li>`)}
      <li class="press-welcome-press"><span class="press-welcome-ic" aria-hidden="true">${wic("home")}</span><b>The Press</b><span>${WWORDS.pressCard}</span></li></ul></div>`;
}
const offTpl = (/** @type {any} */ p) => html`<p class="press-off">${PWORDS.off}${p.off?.canTurnOn ? html` <button class="or-link" type="button" data-press-on>${PWORDS.turnOn}</button><span class="v2-none" data-press-on-why role="status"></span>` : nothing}</p>`;
const ic = (/** @type {string} */ name) => trusted(`<span class="or-tree-icon" aria-hidden="true">${icon(name, { size: 14 })}</span>`);
/** "Read from here" on a day folder: "Read these days" from that day through today. @param {string} date */
const readFromTpl = (date) => html`<a class="press-readfrom" href=${homeHref({ date, read: date })} data-pfind-area>${FWORDS.readFrom}</a>`;
const fileOf = (/** @type {string} */ rel) => String(rel).split("/").slice(1).join("/") || rel;

// ---- the sidebar: the day spine ----
/**
 * @param {any} p the Press read @param {PressRoute} r @param {any} ctx @param {Map<string, any>} agents @param {any} [find] the search and
 * menus for the press-find slot
 */
export function spineTpl(p, r, ctx, agents, find = nothing) {
  const authors = authorsOf(p);
  // The Welcome open (or the Press still empty): no piece of the Press is the current row.
  const cur = r.welcome || r.streams || p.empty ? {} : r.kind ? r : r.broken ? {} : r.date ? routeOf(dayOpening(dayIn(p, r.date)?.day)) ?? {} : routeOf(p.opening) ?? {};
  const isCur = (/** @type {any} */ piece) => !!piece && cur.date === piece.date && cur.kind === piece.kind && (cur.slug ?? null) === (piece.slug ?? null);
  const open = (/** @type {string} */ key, /** @type {boolean} */ dflt) => (toggled.has(key) ? toggled.get(key) : dflt);
  const mark = (/** @type {any} */ who) => { const a = agents.get(who); return a ? html`<span class="or-tree-icon">${markTpl(a.app)}</span>` : ic("chat"); };
  /** One kit tree row. @param {{ level: number, key: string, toggle?: boolean, isOpen?: boolean, href?: string, current?: boolean, icon?: any, label: any, count?: any, two?: any, cls?: string, button?: boolean, plain?: boolean, after?: any }} o */
  // Each row is { k, t }: drawn keyed (repeat), so a redraw (a disclosure, the roster's marks) keeps every row in place.
  const row = (o) => ({ k: o.key, t: html`<div class=${`or-tree-row${o.two ? " press-two" : ""}${o.cls ? ` ${o.cls}` : ""}`} data-level=${o.level} data-key=${o.key}>${
    o.toggle ? html`<button class="or-tree-toggle" type="button" aria-expanded=${String(!!o.isOpen)} aria-label=${o.isOpen ? "Close" : "Open"} data-ptoggle=${o.key}></button>` : html`<span class="or-tree-spacer"></span>`}${
    o.plain ? html`<span class="or-tree-item press-nothing" aria-disabled="true">${o.icon ?? nothing}<span class="or-tree-label">${o.label}</span></span>`
    : o.button ? html`<button class="or-tree-item" type="button" data-ptoggle=${o.key} aria-expanded=${String(!!o.isOpen)}>${o.icon ?? nothing}<span class="or-tree-label">${o.label}</span>${o.count ?? nothing}</button>`
      : html`<a class="or-tree-item" href=${o.href ?? "/home"} aria-current=${o.current ? "page" : nothing}>${o.icon ?? nothing}<span class="or-tree-label">${o.two ? html`<span class="press-row-main">${o.label}</span><span class="press-also-row">${o.two}</span>` : o.label}</span>${o.count ?? nothing}</a>`}${o.after ?? nothing}</div>` });
  const count = (/** @type {any} */ n) => (n || n === 0 ? html`<span class="or-tree-count">${n}</span>` : nothing);
  // A post two journals drew on is the current row only under the first (its breadcrumb's journal); the other row still opens it.
  const marked = new Set();
  const once = (/** @type {any} */ piece) => { if (!isCur(piece) || marked.has(piece.link)) return false; marked.add(piece.link); return true; };
  const postRow = (/** @type {any} */ piece, /** @type {number} */ level, /** @type {any[]} */ alsoIn = [], /** @type {string} */ under = "") => row({ level, key: `p:${piece.date}/${under}/${piece.slug}`, href: piece.link, current: once(piece), icon: mark(piece.author),
    label: html`${piece.title}<span class="or-tree-sub"> · ${authorName(agents, piece.author, authors)}</span>`, two: alsoIn.length ? PWORDS.alsoInRow(alsoIn.map((/** @type {any} */ j) => j.name).join(" and ")) : null });
  /** A day's pieces under its row. @param {any} day @param {number} lv */
  const dayRows = (day, lv) => {
    const out = [];
    if (day.front) out.push(row({ level: lv, key: `f:${day.date}`, href: day.front.link, current: isCur(day.front), icon: ic("document"), label: PWORDS.frontPage }));
    for (const j of day.journals) {
      const key = `j:${day.date}/${j.piece.slug}`, has = j.posts.length > 0;
      const o = open(key, isCur(j.piece) || j.posts.some((/** @type {any} */ x) => isCur(x.piece)));
      out.push(row({ level: lv, key, toggle: has, isOpen: o, href: j.piece.link, current: isCur(j.piece), icon: ic("app-library"), label: treeName(j.piece.name), count: count(j.posts.length) }));
      if (has && o) for (const x of j.posts) out.push(postRow(x.piece, lv + 1, x.alsoIn, j.piece.slug));
    }
    // A Studio with only posts (one team, a self-hosted Core): the posts sit in the day itself.
    if (!day.front && !day.journals.length) for (const x of day.other) out.push(postRow(x, lv));
    else if (day.other.length) {
      const key = `o:${day.date}`, o = open(key, day.other.some(isCur));
      out.push(row({ level: lv, key, toggle: true, isOpen: o, button: true, icon: nothing, label: PWORDS.otherPosts, count: count(day.other.length) }));
      if (o) for (const x of day.other) out.push(postRow(x, lv + 1));
    }
    for (const b of day.broken) out.push(row({ level: lv, key: `b:${b.rel}`, href: homeHref({ date: day.date, broken: b.rel }), current: r.broken === b.rel && r.date === day.date, icon: ic("failed"), cls: "press-broken",
      label: html`${fileOf(b.rel)}<span class="or-tree-sub"> · ${PWORDS.cantRead}</span>` }));
    return out;
  };
  /** A day's row and, when open, its pieces. @param {any} d @param {number} lv */
  const dayTpl = (d, lv) => {
    if (d.empty) return [row({ level: lv, key: `e:${d.date}`, plain: true, label: html`${d.label}<span class="or-tree-sub"> · ${PWORDS.nothingPublished}</span>` })];
    const key = `d:${d.date}`, loaded = !!d.day, isToday = d.date === p.today;
    const o = loaded && open(key, isToday || d.date === r.date || d.date === cur.date);
    const label = isToday ? html`<b>${d.label}</b><span class="or-tree-sub"> · ${PWORDS.today}</span>` : d.label;
    return [row({ level: lv, key, toggle: loaded && d.day.count > 0, isOpen: o, href: homeHref({ date: d.date }), current: false, label, count: !isToday && loaded ? count(d.day.count) : nothing, after: readFromTpl(d.date) }), ...(o ? dayRows(d.day, lv + 1) : [])];
  };
  const groups = p.groups ?? [];
  // The Welcome heads Home's list: what Home opens on before the first post, and always one click away after it.
  const welcomeRow = row({ level: 0, key: "w", href: homeHref({ welcome: true }), current: !!r.welcome || (!!p.empty && !r.date && !r.kind && !r.streams), icon: ic("home"), label: WWORDS.row });
  // Workstreams: the themes whose journals the front page draws on (streams.mjs), one click from the spine.
  const streamsRow = row({ level: 0, key: "ws", href: homeHref({ streams: true }), current: !!r.streams, icon: ic("app-library"), label: SWORDS.title });
  const rows = [welcomeRow, streamsRow, ...groups.flatMap((/** @type {any} */ g) => {
    if (g.key === "today" || g.key === "week") return g.days.flatMap((/** @type {any} */ d) => dayTpl(d, 0));
    const key = `g:${g.key}`, o = open(key, openedGroups.has(g.key) || g.days.some((/** @type {any} */ d) => d.date === r.date));
    return [row({ level: 0, key, toggle: true, isOpen: o, button: true, label: g.label }), ...(o ? g.days.flatMap((/** @type {any} */ d) => dayTpl(d, 1)) : [])];
  })];
  const postsOnly = !p.empty && !p.has?.front && !p.has?.journals;   // empty: the main area says the line
  const strays = (p.strays ?? []).length ? html`<p class="v2-none press-strays">${p.strays.map((/** @type {any} */ s) => html`<span>${PWORDS.because(s.rel)} ${s.reasons.join("; ")}.</span>`)}</p>` : nothing;
  // The search box and the Kind / Workstream / Author chips go in press-find; it's left empty until then.
  return html`<div class="v2-side press-side"><div class="press-find" data-press-find data-pfind-area>${find}</div><nav class="or-tree press-tree" aria-label="The Press, by day">${repeat(rows, (x) => x.k, (x) => x.t)}</nav>${
    pressOff(p) ? offTpl(p) : postsOnly ? html`<p class="press-first">${PWORDS.firstLine}${frontLine(p.schedule) ? ` ${frontLine(p.schedule)}` : ""}</p>` : nothing}${p.why ? html`<p class="v2-none">${p.why}</p>` : nothing}${strays}</div>`;
}

// ---- the phone: one level of rows, then the piece (as Agents on a phone) ----
/** @param {any} p @param {PressRoute} r @param {Map<string, any>} agents */
export function drillTpl(p, r, agents) {
  const authors = authorsOf(p);
  const mark = (/** @type {any} */ who) => { const a = agents.get(who); return a ? html`<span class="or-tree-icon">${markTpl(a.app)}</span>` : ic("chat"); };
  const chev = trusted(`<span class="v2-chev" aria-hidden="true">${icon("next", { size: 14 })}</span>`);
  const one = (/** @type {number} */ lv, /** @type {string} */ href, /** @type {any} */ i, /** @type {any} */ label, /** @type {any} */ n = null) => html`<div class="or-tree-row" data-level=${lv}><a class="or-tree-item" href=${href}>${i}<span class="or-tree-label">${label}</span>${n !== null ? html`<span class="or-tree-count">${n}</span>` : nothing}${chev}</a></div>`;
  const pieces = (/** @type {any} */ day) => [
    day.front ? one(0, day.front.link, ic("document"), PWORDS.frontPage) : nothing,
    ...day.journals.flatMap((/** @type {any} */ j) => [one(0, j.piece.link, ic("app-library"), treeName(j.piece.name), j.posts.length), ...j.posts.map((/** @type {any} */ x) => one(1, x.piece.link, mark(x.piece.author), html`${x.piece.title}<span class="or-tree-sub"> · ${authorName(agents, x.piece.author, authors)}</span>`))]),
    day.other.length && (day.front || day.journals.length) ? html`<div class="or-tree-row" data-level="0"><span class="or-tree-spacer"></span><span class="or-tree-label">${PWORDS.otherPosts}</span><span class="or-tree-count">${day.other.length}</span></div>` : nothing,
    ...day.other.map((/** @type {any} */ x) => one(day.front || day.journals.length ? 1 : 0, x.link, mark(x.author), html`${x.title}<span class="or-tree-sub"> · ${authorName(agents, x.author, authors)}</span>`)),
    ...day.broken.map((/** @type {any} */ b) => one(0, homeHref({ date: day.date, broken: b.rel }), ic("failed"), html`${fileOf(b.rel)}<span class="or-tree-sub"> · ${PWORDS.cantRead}</span>`)),
  ];
  const head = (/** @type {any} */ d) => html`<h4 class="or-tree-head">${d.label}${d.date === p.today ? ` · ${PWORDS.today}` : ""}${readFromTpl(d.date)}</h4>`;
  if (r.date) { const d = dayIn(p, r.date); return html`<nav class="or-tree v2-drill" aria-label="The Press, one day">${d?.day ? [head(d), ...pieces(d.day)] : nothing}</nav>`; }
  const groups = p.groups ?? [];
  const shown = r.show ? groups.filter((/** @type {any} */ g) => g.key === r.show) : groups.filter((/** @type {any} */ g) => g.key === "today" || g.key === "week");
  const rest = r.show ? [] : groups.filter((/** @type {any} */ g) => g.key !== "today" && g.key !== "week");
  return html`<nav class="or-tree v2-drill" aria-label="The Press, by day">${shown.flatMap((/** @type {any} */ g) => g.days.flatMap((/** @type {any} */ d) =>
    d.empty ? [html`<div class="or-tree-row" data-level="0"><span class="or-tree-spacer"></span><span class="or-tree-item press-nothing" aria-disabled="true"><span class="or-tree-label">${d.label}<span class="or-tree-sub"> · ${PWORDS.nothingPublished}</span></span></span></div>`]
      : d.day ? [head(d), ...pieces(d.day)] : [one(0, homeHref({ date: d.date }), nothing, d.label)]))}${
    rest.map((/** @type {any} */ g) => one(0, homeHref({ show: g.key }), nothing, g.label))}${r.show ? nothing : one(0, homeHref({ streams: true }), ic("app-library"), SWORDS.title)}</nav>`;
}

// ---- the main area: one piece ----
/** Does this piece have Cards? A front page in the Press whose marks name at least one story (never an older edition or a broken file). @param {any} d */
export const hasCards = (d) => !!d && d.kind === "front-page" && !!d.frame && !d.broken && !d.older && (d.marks?.stories ?? 0) > 0;
/** Is Cards showing? Asked for in the address, on a piece that has it (else Page). @param {any} d @param {PressRoute} [route] */
export const showsCards = (d, route = {}) => route.view === "cards" && hasCards(d);
/**
 * The Page | Cards switch (the kit's segmented control): two links, so the choice is in the address. The route is the piece's own, with
 * the search, filters and reading it carries. @param {any} d @param {PressRoute} route
 */
export function viewsTpl(d, route) {
  if (!hasCards(d)) return nothing;
  const on = showsCards(d, route), at = { ...route, date: d.date, kind: /** @type {"front-page"} */ ("front-page") };
  return html`<nav class="or-tabs segmented press-views" aria-label=${PWORDS.view}><a href=${homeHref({ ...at, view: undefined })} aria-current=${on ? nothing : "page"}>${PWORDS.page}</a><a href=${homeHref({ ...at, view: "cards" })} aria-current=${on ? "page" : nothing}>${PWORDS.cards}</a></nav>`;
}
/** Under the switch in Cards: how many marks the page's checker left out, one quiet line; the reasons (agent text, escaped) when opened. @param {any} d @param {PressRoute} route */
export function marksNoteTpl(d, route) {
  const why = showsCards(d, route) && Array.isArray(d.marks?.why) ? d.marks.why : [];
  return why.length ? html`<details class="press-marksnote"><summary>${PWORDS.marksLeft(why.length)}</summary><ul>${why.map((/** @type {string} */ w) => html`<li>${w}</li>`)}</ul></details>` : nothing;
}
/**
 * The bar over a piece: its breadcrumb (with "Home" first on a phone, to the day list), Made by, the Page | Cards switch on a front page
 * with stories, and "Also in the <X> journal →". @param {any} d @param {Map<string, any>} agents @param {PressRoute} [route]
 */
export function barTpl(d, agents, route = {}, /** @type {any} */ ctx = null) {
  const p = d.piece, a = p ? agents.get(p.author) : null, when = p ? madeAt(p.at, p.date) : "";
  const crumbs = html`<nav class="or-crumbs press-crumbs" aria-label="Breadcrumb"><ol><li class="v2-phone-only"><a href=${homeHref({ days: true })}>${PWORDS.home}</a></li>${(d.crumbs ?? []).map((/** @type {any} */ c, /** @type {number} */ i, /** @type {any[]} */ all) =>
    html`<li>${c.link && i < all.length - 1 ? html`<a href=${c.link}>${c.label}</a>` : html`<span aria-current=${i === all.length - 1 ? "page" : nothing}>${c.label}</span>`}</li>`)}</ol></nav>`;
  // An author this Studio can talk to (an agent on its roster with a conversation): its name opens that conversation, and "Ask <author>
  // about this" opens it with this piece named in the box (main's click: setConversationDraft, as the Welcome's asks do; a version that
  // can't be read is named by its own file). Anyone else (a
  // person, an agent not on this Studio's roster or removed, one on another machine) stays plain, with no Ask.
  const who = authorName(agents, p?.author), talk = p?.author && a?.conversation && ctx ? ctx.href({ agent: p.author, tab: "conv" }) : "";
  const made = p?.author ? html`<span class="press-made">${PWORDS.madeBy} ${a ? markTpl(a.app) : nothing}${talk ? html`<a class="or-link" href=${talk} data-author-link aria-label=${PWORDS.authorConv(who)}><b>${who}</b></a>` : html`<b>${who}</b>`}${when ? ` · ${when}` : ""}</span>${
    talk ? html`<a class="or-btn small" href=${talk} data-ask-author=${p.author} data-ask-about=${PWORDS.aboutPiece(p.kind ?? d.kind, p.title ?? "", d.broken?.rel || p.rel || "")}>${PWORDS.askAbout(who)}</a>` : nothing}` : nothing;
  const also = (d.alsoIn ?? []).length ? html`<span class="press-alsos">${d.alsoIn.map((/** @type {any} */ j) => html`<a class="press-also" href=${j.link}>${PWORDS.alsoIn(j.name)}</a>`)}</span>` : nothing;
  return html`<header class="press-bar">${crumbs}${made}${viewsTpl(d, route)}${also}</header>`;
}
/** Notes over a piece: a correction's earlier versions, an earlier version being read, a newer version that can't be read, the older piece
 *  a Press file displaced. @param {any} d */
export function notesTpl(d) {
  const p = d.piece, out = [];
  const link = (/** @type {number} */ n) => `${p.link}${n && n !== p.newest ? `?r=${n}` : ""}`;
  if (p?.source === "press" && (p.revs ?? []).length > 1) {
    if (p.rev !== p.newest) out.push(html`<p>${PWORDS.olderVersion(p.rev, p.revs.length)} <a class="lnkin" href=${p.link}>${PWORDS.readNewest}</a></p>`);
    else out.push(html`<p>${PWORDS.corrected} ${p.revs.filter((/** @type {number} */ n) => n !== p.rev).map((/** @type {number} */ n, /** @type {number} */ i) => html`${i ? " · " : ""}<a class="lnkin" href=${link(n)}>${PWORDS.version(n)}</a>`)}</p>`);
  }
  for (const b of d.brokenHere ?? []) if (!d.broken || b.rel !== d.broken.rel) out.push(html`<div class="or-notice warn"><p>${PWORDS.newerBroken(fileOf(b.rel))}</p><ul>${b.reasons.map((/** @type {string} */ w) => html`<li>${w}</li>`)}</ul></div>`);
  if (p?.olderLink) out.push(html`<p>${PWORDS.olderSlot} <a class="lnkin" href=${p.olderLink}>${PWORDS.olderOpen}</a></p>`);
  if (d.pressLink) out.push(html`<p><a class="lnkin" href=${d.pressLink}>${PWORDS.pressOne}</a></p>`);
  return out.length ? html`<div class="press-notes">${out}</div>` : nothing;
}
/** A file that can't be read: never shown as content; every reason. @param {string} rel @param {string[]} reasons */
export const brokenTpl = (rel, reasons, { author = "", lead = "" } = {}) => {
  const next = author ? PWORDS.askFix(author.split("@")[0]) : lead ? PWORDS.askLead(lead.split("@")[0]) : "";
  return html`<section class="press-sheet press-brokenmsg" role="status"><h1 class="press-title">${PWORDS.because(fileOf(rel))}</h1><ul>${reasons.map((w) => html`<li>${w}</li>`)}</ul>${next ? html`<p class="press-next">${next}</p>` : nothing}</section>`;
};
/** This browser's time zone (Cards shows its journals' times in it, as Made by does), or "". */
const browserZone = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone ?? ""; } catch { return ""; } };
/**
 * A front page or a journal, in its sandboxed frame; the search and reading context ride in its address (the frame's links carry them).
 * Cards is the same frame route with view=cards (and this browser's zone for its times). @param {any} d @param {PressRoute} [route]
 */
export const frameTpl = (d, route = {}) => {
  const url = new URL(d.frame, "http://studio.invalid");
  for (const [k, v] of Object.entries(findParams(parseFind(findParams(route))))) if (v) url.searchParams.set(k, v);
  const cards = showsCards(d, route);
  if (cards) { url.searchParams.set("view", "cards"); const tz = browserZone(); if (tz) url.searchParams.set("tz", tz); }
  return html`<div class="press-framed"><iframe class="press-frame" src=${url.pathname + url.search} sandbox=${FRAME_SANDBOX} referrerpolicy="no-referrer" title=${cards ? `${PWORDS.cards}: ${d.piece.title}` : d.piece.title}></iframe></div>`;
};
/** A post in Studio's style: kicker, title, summary, byline, then its Markdown (filled in when rendered). @param {any} d @param {any} body */
export function postTpl(d, body, /** @type {Map<string, any> | null} */ agents = null) {
  const p = d.piece, ws = p.workstream ? (d.streams ?? []).find((/** @type {any} */ s) => s.id === p.workstream)?.name ?? p.workstream : null;
  return html`<article class="press-sheet press-post"><p class="press-kicker">${ws ? `${ws} · Post` : "Post"}</p><h1 class="press-title">${p.title}</h1>${
    p.summary ? html`<p class="press-stand">${p.summary}</p>` : nothing}<p class="press-byline"><b>${authorName(agents, p.author)}</b>${madeAt(p.at, p.date) ? ` · ${madeAt(p.at, p.date)}` : ""}</p><div class="press-body">${body}</div></article>`;
}
/** An older JSON edition, drawn the way Home drew it. @param {any} d @param {any} ctx @param {Set<string>} journals */
export function olderTpl(d, ctx, journals) {
  const o = d.older ?? {};
  const body = o.digest ? olderPost(o.digest, ctx) : d.kind === "journal" && o.edition ? olderJournal(o.edition, o.teams ?? {}, ctx)
    : o.edition?.kind === "welcome" ? olderWelcome(o.edition, ctx) : o.edition ? olderFront(o.edition, { date: d.date, streams: d.streams, journals }, ctx) : nothing;
  return html`<div class="press-sheet press-older">${body}</div>`;
}

const roots = new WeakMap();
/** @param {any} el */
const rootOf = (el) => { let r = roots.get(el); const fresh = !r || r.parentNode !== el; if (fresh) roots.set(el, (r = mount(el))); return { r, fresh }; };
const rosterRead = (/** @type {any} */ ctx) => read(ctx, "/api/studio/agents").then((x) => agentsOf(x));

// ---- finding things (./find.mjs): one search read per route; typing redraws both slots in place ----
/** The sidebar's and the page's own redraw, for typing (the address changes without the shell drawing anew, so the search box keeps focus). */
const live = { /** @type {((r: PressRoute) => void) | null} */ side: null, /** @type {((r: PressRoute) => void) | null} */ main: null };
const ctrls = { /** @type {AbortController | null} */ side: null, /** @type {AbortController | null} */ main: null };
/** This draw's own signal: aborted by the shell's, or by the next in-place redraw of the same slot. @param {"side" | "main"} slot @param {AbortSignal} outer */
function slotSignal(slot, outer) {
  ctrls[slot]?.abort(); const ac = new AbortController(); ctrls[slot] = ac;
  if (outer.aborted) ac.abort(); else outer.addEventListener("abort", () => ac.abort(), { once: true });
  return ac.signal;
}
/** The spine's filtered groups the person opened; how many results each search shows (Show adds a page); counts once a menu was opened. */
const findOpened = new Set(), limits = new Map();
let wantCounts = false, typing = /** @type {any} */ (null);
export function _resetFind() { findOpened.clear(); limits.clear(); wantCounts = false; live.side = live.main = null; }
const PAGE = 50;
const limitKey = (/** @type {PressRoute} */ r) => JSON.stringify([r.q, r.fkind, r.ws, r.author, r.date]);
const seatsRead = (/** @type {any} */ ctx) => read(ctx, "/api/studio/agents").then(seatsOf);
/**
 * The search read for this route: the spine's groups (open) or a page of results (limit, day). null with nothing on (unless a menu wants
 * its counts). A pod nobody can resolve (the roster unread) is said, not searched as everyone.
 * @param {any} ctx @param {PressRoute} route @param {{ limit?: number, day?: string, open?: string[] }} [o]
 */
async function findRead(ctx, route, { limit = 0, day = "", open = [] } = {}) {
  if (!finding(route) && !wantCounts) return null;
  const pod = route.author?.startsWith("pod:");
  const seats = pod ? await seatsRead(ctx) : null;
  const author = route.author ? authorQuery(route.author, seats) : "";
  if (author === null) return { ok: false, podWhy: FWORDS.podUnknown(String(route.author).slice(4).split("@")[0]) };
  const f = await read(ctx, findUrl(route, { author, limit, day, open }));
  return f && f.ok !== false ? f : { ok: false, why: f?.why ?? PWORDS.notHere };
}
/** Typing in a search box: after a pause, the address takes the words (the first keystroke adds a Back step, the rest replace it) and both
 *  slots redraw in place. @param {string} value @param {PressRoute} route */
function typed(value, route) {
  clearTimeout(typing);
  typing = setTimeout(() => {
    const next = /** @type {PressRoute} */ ({ ...findOnly(route), q: value.replace(/\s+/g, " ").trim() || undefined, read: undefined });
    const url = homeHref(next);
    if (url === `${location.pathname}${location.search}`) return;
    // A repeated query is a new draw, not the first query's resolved answer. Both slots still share this draw's requests.
    memo = new WeakMap();
    try { history[route.q ? "replaceState" : "pushState"](history.state, "", url); } catch { /* no history (tests) */ }
    live.side?.(next); live.main?.(next);
  }, 250);
}
/** The search box's and the find controls' events, for either slot. @param {any} el @param {PressRoute} route */
function findEvents(el, route, ctx = null) {
  el.oninput = (/** @type {any} */ e) => { const t = e.target?.closest?.("input[data-pq]"); if (t && el.contains(t)) typed(t.value, route); };
  return (/** @type {any} */ e) => {
    const t = e.target?.closest?.("button,a"); if (!t || !el.contains(t)) return false;
    // Turn it on (the Press a person stopped): the host registers the stopped duties again; the page reads the Press again after.
    if (t.matches("[data-press-on]") && ctx) {
      e.preventDefault(); if (t.disabled) return true;
      t.disabled = true; t.textContent = PWORDS.turningOn;
      const why = t.parentElement?.querySelector?.("[data-press-on-why]");
      Promise.resolve(ctx.api("/api/studio/press/on", { method: "POST", body: {} })).catch(() => null).then((/** @type {any} */ r) => {
        if (r?.ok) { live.main?.(route); live.side?.(route); return; }
        t.disabled = false; t.textContent = PWORDS.turnOn;
        if (why) why.textContent = ` ${r?.why ?? "The Press couldn't be turned on just now. Try again in a minute."}`;
      });
      return true;
    }
    if (t.matches("[data-pclear]")) { e.preventDefault(); for (const i of el.querySelectorAll("input[data-pq]")) i.value = ""; clearTimeout(typing); typed("", route); return true; }
    if (t.matches("[data-pmore]")) { e.preventDefault(); const k = limitKey(route); limits.set(k, (limits.get(k) ?? PAGE) + PAGE); live.main?.(route); return true; }
    if (t.matches("[data-pwsmore]")) { e.preventDefault(); limits.set(`ws:${limitKey(route)}`, 1); live.main?.(route); return true; }
    // A Home link drawn on the page (the spine, a breadcrumb, Also in) keeps this page's search, filters and reading: its address is filled
    // in as it's clicked, and the shell's own link handling (or a new tab) follows it.
    if (t.matches("a[href^='/home']") && !t.closest("[data-pfind-area]")) {
      const h = t.getAttribute("href"), to = carry(h, route);
      if (to !== h) t.setAttribute("href", to);
    }
    return false;
  };
}
/** A draw that keeps the person typing: when the search box had focus and the draw replaced it (the spine became the matches, the rows
 *  the results), the new box takes the focus, the words and the caret back. @param {any} el @param {any} tpl @param {any} root */
function paint(el, tpl, root) {
  const a = /** @type {any} */ (globalThis.document?.activeElement);
  const was = a && el.contains?.(a) && a.matches?.("input[data-pq]") ? { v: a.value, s: a.selectionStart, e: a.selectionEnd } : null;
  render(tpl, root);
  if (!was) return;
  const i = el.querySelector?.("input[data-pq]");
  if (!i || globalThis.document.activeElement === i) return;
  i.value = was.v; i.focus({ preventScroll: true });
  try { i.setSelectionRange(was.s, was.e); } catch { /* not a text box */ }
}
/** A menu opened for the first time with nothing on: its counts are read, then both slots redraw. @param {PressRoute} route */
const menuToggle = (route) => (/** @type {any} */ e) => { if (e.target?.open && !wantCounts) { wantCounts = true; live.side?.(route); live.main?.(route); } };

const home = /** @satisfies {import("../../types").Place} */ ({
  id: "home", label: "Home", glyph: "home", order: 5,
  /** Home shows unless the host says this Studio has no Home folder (a network-only Studio, until the Press has something there). */
  shown: (/** @type {any} */ info) => info?.home !== false,
  parse(segments, params = {}) { return parseRoute(segments, params); },
  href(r = {}) { return routeHref(/** @type {PressRoute} */ (r)); },

  async sidebar(el, r, ctx, signal) {
    styles("/places/home/home.css");
    const { r: root, fresh } = rootOf(el);
    if (fresh) render(html`<div class="v2-side press-side"><div class="press-find" data-press-find></div><div style="padding:8px">${trusted(waiting(""))}</div></div>`, root);
    const route = /** @type {PressRoute} */ (r);
    const outer = signal;   // the shell's: a redraw in place (typing) is aborted by the next one, and every one by the shell's
    signal = slotSignal("side", outer);
    live.side = (r2) => { home.sidebar(el, r2, ctx, outer); };
    let agents = new Map(), seats = /** @type {any} */ (null);
    // With a search or a filter on, the spine is the matching days (find.mjs); otherwise the page's own, with the search and menus in its slot.
    const draw = async () => {
      const [p, f] = await Promise.all([loadPress(ctx, route), findRead(ctx, route, { open: [...findOpened] })]); if (signal.aborted) return;
      // An empty Press has nothing to filter: no search or Kind · Workstream · Author menus until the first piece (a filter a link brings
      // still shows, so it can be cleared).
      const bar = p?.empty && !finding(route) ? nothing : findBarTpl(route, f?.ok === false ? null : f?.counts ?? null, { hrefFor: homeHref, seats, onToggle: menuToggle(route) });
      const cur = (/** @type {any} */ x) => !!route.kind && x.date === route.date && x.kind === route.kind && (x.slug ?? null) === (route.slug ?? null);
      paint(el, p?.ok === false ? html`<div class="v2-side press-side"><p class="v2-none">${p.why ?? PWORDS.notHere}</p></div>`
        : finding(route) ? html`<div class="v2-side press-side"><div class="press-find" data-press-find data-pfind-area>${bar}</div><div data-pfind-area>${f?.ok === false ? html`<p class="v2-none">${f.podWhy ?? f.why}</p>`
          : findSpineTpl(f, route, { hrefFor: homeHref, agents, open: (k, dflt) => (toggled.has(k) ? toggled.get(k) : dflt), today: f?.today ?? p.today, current: cur })}</div></div>`
        : spineTpl(p, route, ctx, agents, bar), root);
    };
    await draw();
    const findClick = findEvents(el, route, ctx);
    // A row's disclosure opens or closes it; an older group (Last week, a month) is read when it's first opened.
    el.onclick = (/** @type {any} */ e) => {
      if (findClick(e)) return;
      const t = e.target?.closest?.("[data-ptoggle]"); if (!t) return;
      e.preventDefault();
      const key = t.getAttribute("data-ptoggle"), now = t.getAttribute("aria-expanded") === "true";
      toggled.set(key, !now);
      if (key.startsWith("g:") && !now) openedGroups.add(key.slice(2));
      if (key.startsWith("fg:") && !now) findOpened.add(key.slice(3));
      draw();
    };
    rosterRead(ctx).then((a) => { if (signal.aborted || !a.size) return; agents = a; draw(); });
    seatsRead(ctx).then((s) => { if (signal.aborted || !s) return; seats = s; draw(); });
  },

  async main(el, r, ctx, signal) {
    styles("/places/home/home.css");
    const route = /** @type {PressRoute} */ (r);
    const outer = signal;   // the shell's: a redraw in place (typing) is aborted by the next one, and every one by the shell's
    signal = slotSignal("main", outer);
    live.main = (r2) => { home.main(el, r2, ctx, outer); };
    if (route.streams) { el.onsubmit = null; el.onclick = null; return streamsMain(el, rootOf(el).r, route, ctx, signal, () => rosterRead(ctx)); }
    const findClick = findEvents(el, route, ctx);
    el.onclick = (/** @type {any} */ e) => {
      findClick(e);
      // Today's ask box: the words go to the lead's Conversation, which opens and sends them (its own send: the bubble, then Sent or why
      // not); the button says it asks, so it asks.
      // (Bound once per main(); submit doesn't bubble as a click, so it's its own handler.)
      // A Welcome ask: the lead's Conversation opens with it in the box (its link opens the Conversation; the words go in first).
      // Today's examples go where its Ask goes (data-ask-to, the Advisor when there is one); the Welcome's to the lead.
      const ask = e?.target?.closest?.("[data-welcome-ask]");
      const askTo = ask?.getAttribute?.("data-ask-to") || ctx.lead;
      if (ask && typeof askTo === "string" && askTo) setConversationDraft(ctx, askTo, ask.getAttribute("data-welcome-ask") ?? "");
      // "Ask <author> about this": its link opens the author's Conversation; the piece goes in its box first (barTpl).
      const about = e?.target?.closest?.("[data-ask-author]");
      if (about) setConversationDraft(ctx, about.getAttribute("data-ask-author") ?? "", about.getAttribute("data-ask-about") ?? "");
    };
    let asked = false;   // one Ask per page: a second press (or Enter) before the Conversation opens sends nothing more
    el.onsubmit = (/** @type {any} */ e) => {
      const f = e?.target?.closest?.("[data-today-ask]"); if (!f) return;
      e.preventDefault();
      const words = String(f.querySelector("textarea")?.value ?? "").trim();
      // To the Advisor when the page found one (askTargetOf), else the lead.
      const askTo = f.getAttribute("data-ask-to") || ctx.lead;
      if (asked || !words || typeof askTo !== "string" || !askTo) return;
      asked = true;
      setConversationDraft(ctx, askTo, words, { send: true });
      const to = f.getAttribute("action"); if (to) ctx.go(to);
    };
    const { r: root, fresh } = rootOf(el);
    if (fresh) render(html`<div class="press-page pad">${trusted(waiting(PWORDS.reading))}</div>`, root);
    const p = await loadPress(ctx, route); if (signal.aborted) return;
    let agents = new Map();
    if (!p || p.ok === false) { render(html`<div class="press-page"><p class="v2-none">${p?.why ?? PWORDS.notHere}</p></div>`, root); return; }
    // Before the first post, Home opens on the Welcome (what this Studio is, the one way to start), carrying the Press's line: when the
    // first post and front page come, or that the Press is off with Turn it on, and why when there's no folder for the Press.
    // After it, the Welcome is still in Home's list (?welcome=1), without the Press's line.
    if (p.empty || route.welcome) {
      let lead = typeof ctx.lead === "string" && ctx.lead ? ctx.lead : "";
      // The lead and the first post's author named as Agents names them.
      if (lead || dueLead(p.firstDue)) { agents = await rosterRead(ctx); if (signal.aborted) return; }
      const nameOf = (/** @type {string} */ seat) => agents.get(seat)?.name || seat.split("@")[0];
      // Off the viewer's own computer (ctx.has("rigs") is the host's own-computer check), the line names the machine and links Sign-ins.
      // Built from the names as they are now: a roster read later (the lead coming up) names the lead in these lines too, never its seat id.
      const firstLines = () => {
        const duty = agents.get(dueLead(p.firstDue));
        const away = typeof ctx.has === "function" && !ctx.has("rigs") ? { app: appOf(duty), machine: String(ctx.workspace ?? ""), needed: duty?.held?.reason === "signin" } : null;
        const due = p.empty ? firstDueLine(p.firstDue, { name: nameOf }) : "", needs = due ? needsLine(p.firstDue, { name: nameOf, away }) : "";
        const needsTpl = needs ? html`<p class="press-needs">${needs}${away ? html` <a class="lnk" href="/accounts">${PWORDS.signins} →</a>` : nothing}</p>` : nothing;
        return pressOff(p) ? html`${offTpl(p)}${p.why ? html`<p class="v2-none">${p.why}</p>` : nothing}`
          : html`<p>${due || PWORDS.firstLine}</p>${needsTpl}${p.why ? html`<p class="v2-none">${p.why}</p>` : nothing}`;
      };
      const under = !p.empty ? nothing : firstLines();
      if (!p.empty) { render(welcomeTpl({ lead, leadName: lead ? nameOf(lead) : "", under, ctx, front: latestFront(p) }), root); return; }
      // Before the first piece: Today, drawn at once and filled as its three reads come back.
      // Home's Ask goes to the kernel's Advisor once the agents answer lists it (askTargetOf), else the lead.
      let askTo = lead, leadUp = /** @type {boolean | null} */ (null), askReading = true;
      const talkTo = () => (askTo ? ctx.href({ agent: askTo, tab: "conv" }) : "");

      let apps = /** @type {any[] | null} */ ([]), done = /** @type {any[] | null} */ ([]), needsN = /** @type {number | string | null} */ (null), signin = "", signinSure = true;
      let kernelStarting = false;   // no lead configured yet, and Core says its kernel is starting (the host's kernelStarting)
      let kernelFailed = false;   // Core says the kernel's boot failed (the host's kernelFailed)
      let readinessKnown = false;   // an agents answer has read Core's readiness (not the host's kernelUnknown, and not a failed read)
      const readingSince = Date.now(), checking = () => !readinessKnown && Date.now() - readingSince >= CHECKING_AFTER_MS;
      let blocked = false, signinOk = false, providers = /** @type {string[] | null} */ ([]), signedIn = /** @type {string[]} */ ([]), placing = false;   // Core's team couldn't start for want of a sign-in (kernelBlocked), and whether Sign-ins works here
      let streamsNone = false;   // no workstream yet, read as such (an unread list says nothing): Home's one teaching line
      let machines = /** @type {any} */ (null);   // the other machines' lines: drawn when their read answers, never holding Today up
      Promise.resolve(ctx.api("/api/places/fleetwork/today")).catch(() => null).then((m) => { if (signal.aborted || !m) return; machines = m; drawToday(); });
      // The workstreams list is a hint (the one teaching line), read on its own like the other machines: the lead's readiness and the Ask box
      // never wait for it (a paired machine's Press may refresh first). The line appears when it answers.
      Promise.resolve(ctx.api("/api/places/needs/workstreams")).catch(() => null).then((ws) => { if (signal.aborted) return; streamsNone = Array.isArray(ws?.streams) && ws?.known !== false && ws.streams.length === 0; if (streamsNone) drawToday(); });
      const drawToday = () => { if (!signal.aborted) render(todayTpl({ name: String(ctx.workspace ?? ""), lead, talk: talkTo(), askTo, leadUp, askReading, checking: askReading && checking(), noShell: typeof ctx.has === "function" && ctx.has("noShell"), apps, done, needs: needsN, foot: firstLines(), ctx, signin, signinSure, missed: missedTpl(p, ctx, nameOf), machines, blocked, signinOk, providers, signedIn, kernelStarting, kernelFailed, streamsNone, streamsWho: askTo ? nameOf(askTo) : "", placing }), root); };
      drawToday();
      const [ar, wr, nb, si, ro] = await Promise.all([ctx.api("/api/studio/apps").catch(() => null), ctx.api("/api/places/work/latest").catch(() => null), ctx.api("/api/places/needs/badge").catch(() => null),
        Promise.resolve(ctx.api("/api/signin")).catch(() => null), Promise.resolve(ctx.api("/api/studio/agents")).catch(() => null)]);
      if (signal.aborted) return;
      apps = ar && ar.ok !== false ? madeApps(ar) : null; done = doneOf(wr); needsN = nb ? needsCount(nb) : null;
      signinOk = !!si && si.ok !== false;
      signedIn = signinOk ? ["claude", "codex"].filter((p) => si?.current?.[p]?.signedIn === true) : [];
      // A Claude sign-in that worked but isn't the agents' yet (Sign-ins' waitsToPlace: its placingOf while the agents' isn't read as in).
      placing = signinOk && waitsToPlace(si);
      /** What the agents answer says: Core's reason the team couldn't start, the Ask's target, the lead's readiness and its sign-in. */
      const fromRoster = (/** @type {any} */ ro) => {
        // A page drawn before the lead was configured takes it from the answer once the host names it; until then, Core's kernel status
        // says whether the team is starting.
        if (!lead && typeof ro?.lead === "string" && ro.lead) lead = ro.lead;
        // The names come from the same answer: a roster read empty while the lead was starting (the first read) takes its names now, so the
        // lines say the lead's name once it's up, never its seat id.
        const named = ro && ro.ok !== false ? agentsOf(ro) : null;
        if (named?.size) agents = named;
        // An answer that couldn't read Core's kernel status (the host's kernelUnknown), or no answer at all, changes none of what Core said
        // before: the page keeps its last state and looks again. Before any readable answer, it claims nothing (askReading).
        if (ro && ro.ok !== false && ro.kernelUnknown !== true) {
          readinessKnown = true;
          kernelStarting = !lead && ro.kernelStarting === true;
          kernelFailed = ro.kernelFailed === true;
          // Core's own reason, from the host's read of Core's kernel status (never guessed from an empty list); Sign-ins only where it answers.
          blocked = ro.kernelBlocked === "auth";
          providers = kernelProvidersOf(ro);
          // Whether the lead is ready (the host's leadUp, from Core's readiness): "ready" only then; a read that can't say claims nothing.
          leadUp = typeof ro.leadUp === "boolean" ? ro.leadUp : null;
        }
        if (lead) askTo = askTargetOf(ro, lead);
        // The lead's sign-in, by Sign-ins' own rule (one source). A read that failed, or a machine with no sign-in here, says nothing new.
        signin = si && si.ok !== false ? nextSignin({ signin: si, roster: ro }) : "";
        // Home's line is the LEAD's sign-in: where Core named the lead's app (leadApp, a roster listing no agent), only that one. Sign-ins
        // still counts the other app for the team's other agents.
        const leadApp = ro && (!Array.isArray(ro.agents) || !ro.agents.length) && (ro.leadApp === "claude" || ro.leadApp === "codex") ? ro.leadApp : "";
        if (leadApp && signin !== leadApp) signin = "";
        // Sure when the roster (or Core, through its leadApp) says which coding agent the team runs. Otherwise no app is named, and only
        // while nothing is signed in at all: with one app signed in and the lead's unknown, the usual line and box (the lead may well run it).
        const unsure = providersUsed(ro) === null;
        signinSure = !unsure;
        if (unsure && signin && ["claude", "codex"].some((p) => si?.current?.[p]?.signedIn === true)) signin = "";
      };
      fromRoster(ro);
      // Until an answer could read Core's readiness, the page claims nothing about the lead (the draw while the answer was on its way).
      askReading = !readinessKnown;
      drawToday();
      // While the lead is starting, or while nothing could be read yet, the same open page follows it: the box appears once it's ready,
      // without a reload (followReady).
      const starting = () => !readinessKnown || (!kernelFailed && (lead ? leadUp === false : kernelStarting));
      if (starting()) followReady(ctx, signal, (r) => { fromRoster(r); askReading = !readinessKnown; drawToday(); return starting(); });
      // A read that fails outright redraws nothing, so the lead's line is drawn again once CHECKING_AFTER_MS has passed with nothing read.
      if (!readinessKnown) {
        const t = /** @type {any} */ (setTimeout(() => { if (!signal.aborted && !readinessKnown) drawToday(); }, Math.max(0, readingSince + CHECKING_AFTER_MS - Date.now()) + 50));
        t?.unref?.(); signal.addEventListener("abort", () => clearTimeout(t), { once: true });
      }
      return;
    }
    // A search or a filter with nothing chosen: the results, grouped by day; on a day's address, that day's only.
    if (finding(route) && !route.kind && !route.broken) {
      const f = await findRead(ctx, route, { limit: limits.get(limitKey(route)) ?? PAGE, day: route.date ?? "" }); if (signal.aborted) return;
      let seats = /** @type {any} */ (null);
      const drawFound = () => { if (!signal.aborted) paint(el, html`<div data-pfind-area>${resultsTpl(f?.ok === false ? null : f, route, { hrefFor: homeHref, agents, seats, when: madeAt,
        allStreams: limits.has(`ws:${limitKey(route)}`), podWhy: f?.podWhy ?? (f?.ok === false ? f.why : "") })}</div>`, root); };
      drawFound();
      rosterRead(ctx).then((a) => { if (signal.aborted || !a.size) return; agents = a; drawFound(); });
      seatsRead(ctx).then((s) => { if (signal.aborted || !s) return; seats = s; drawFound(); });
      return;
    }
    const chosen = !!route.kind;
    // Reading these days, a day's address opens its piece on a phone too (the stepper leads; no list of rows in between).
    const alone = chosen || !!route.broken || !!route.read;
    // Home opens on its newest piece, on a phone as on a computer. On a phone, the day list (/home?days=1, the
    // "Home" crumb), a day and an older group open on a list of rows, with the search and menus over them; on a computer they open on the
    // piece itself (the sidebar is the list).
    const list = !alone && !!(route.days || route.date || route.show);
    const narrow = !!el.closest?.("openrig-shell")?.hasAttribute?.("narrow");
    const counts = !list || !wantCounts || !narrow ? null : await findRead(ctx, route); if (signal.aborted) return;
    const phoneFind = html`<div class="v2-phone-only press-pfind" data-pfind-area>${findBarTpl(route, counts?.counts ?? null, { hrefFor: homeHref, seats: null, onToggle: menuToggle(route) })}</div>`;
    const drill = list ? html`${phoneFind}${drillTpl(p, route, agents)}` : nothing;
    // "Read these days" on a run with nothing published: the step says so, with Next as usual.
    const nothingDay = !chosen && !route.broken && route.date ? dayIn(p, route.date) : null;
    const target = nothingDay?.empty ? /** @type {PressRoute} */ ({ date: nothingDay.date }) : chosen ? route : route.broken ? null : routeOf(route.date ? dayOpening(dayIn(p, route.date)?.day) : p.opening);
    /** @param {any} inner @param {boolean} [framed] a framed page fills the main area; only the page inside the frame scrolls */
    const wrap = (inner, framed = false) => html`${drill}<div class=${`press-page${framed ? " press-page-framed" : ""}${list ? " v2-desk-only" : ""}`}>${inner}</div>`;
    // "Read these days": the stepper over the piece, its last step with Needs you's own served count (the badge's read).
    let needs = /** @type {string | number | null} */ (null), centred = false;
    // Under the network's Press, the other machines' lines (the opening only, never a chosen piece); drawn when their read answers.
    let machines = /** @type {any} */ (null);
    const steps = () => route.read && target?.date ? html`<div data-pfind-area>${stepperTpl({ dates: allDays(p).filter((/** @type {any} */ x) => x.date <= p.today).map((/** @type {any} */ x) => ({ date: x.date, label: x.label })), cur: target.date, read: route.read, needs,
      hrefFor: homeHref, stopHref: homeHref({ ...target, ...findOnly(route), read: undefined }) })}</div>` : nothing;
    if (route.broken) {
      const d = dayIn(p, route.date ?? ""), b = d?.day?.broken.find((/** @type {any} */ x) => x.rel === route.broken);
      const crumbs = [{ label: d?.label ?? route.date, link: homeHref({ date: route.date }) }, { label: fileOf(route.broken) }];
      render(wrap(b ? html`${barTpl({ crumbs }, agents, {}, ctx)}${brokenTpl(b.rel, b.reasons, { author: b.author ?? "", lead: ctx.lead ?? "" })}` : html`<p class="v2-none">${PWORDS.notHere}</p>`), root);
      return;
    }
    if (nothingDay?.empty) {
      const drawNothing = () => { if (!signal.aborted) paint(el, wrap(html`${steps()}<p class="v2-none press-nothing-day">${PWORDS.nothingOn(nothingDay.date, nothingDay.to)}</p>`), root); };
      drawNothing();
      if (route.read) read(ctx, "/api/places/needs/badge").then((b) => { if (signal.aborted) return; needs = needsCount(b); drawNothing(); });
      return;
    }
    if (!target?.kind) { render(wrap(html`<p class="v2-none">${PWORDS.notHere}</p>`), root); return; }
    const url = `/api/places/home/press/piece/${routeHref(target).slice(1)}`;
    const d = await read(ctx, url); if (signal.aborted) return;
    const journals = new Set((dayIn(p, target.date ?? "")?.day?.journals ?? []).map((/** @type {any} */ j) => j.piece.slug));
    const postsOnly = !p.has?.front && !p.has?.journals;
    let body = /** @type {any} */ (nothing);
    const draw = () => {
      if (signal.aborted) return;
      if (!d || d.ok === false) { render(wrap(html`<p class="v2-none">${d?.why ?? PWORDS.notHere}</p>`), root); return; }
      const content = d.broken ? brokenTpl(d.broken.rel, d.broken.reasons, { author: d.broken.author ?? "", lead: ctx.lead ?? "" }) : d.older ? olderTpl(d, ctx, journals) : d.frame ? frameTpl(d, { ...route, view: target.view }) : d.kind === "post" ? postTpl(d, body, agents) : nothing;
      paint(el, wrap(html`${barTpl(d, agents, { ...target, ...findOnly(route) }, ctx)}${missedTpl(p, ctx, (s) => agents.get(s)?.name || s.split("@")[0])}${marksNoteTpl(d, target)}${steps()}${notesTpl(d)}${content}${!chosen ? machinesTodayTpl(machines) : nothing}${postsOnly && d.kind === "post" ? html`<p class="press-explainer">${trusted(icon("home", { size: 14 }))}<span>${PWORDS.explainer}${frontLine(p.schedule) ? ` ${frontLine(p.schedule)}` : ""}</span></p>` : nothing}`, !d.broken && !d.older && !!d.frame), root);
      // On a phone the day chips scroll sideways: the day being read is brought to the middle once they overflow (never up or down).
      const ol = el.querySelector?.(".press-steps ol"), at = ol?.querySelector?.('[aria-current="step"]');
      if (!centred && ol && at && ol.scrollWidth > ol.clientWidth) { ol.scrollLeft += at.getBoundingClientRect().left - ol.getBoundingClientRect().left - (ol.clientWidth - at.offsetWidth) / 2; centred = true; }
    };
    draw();
    rosterRead(ctx).then((a) => { if (signal.aborted || !a.size) return; agents = a; draw(); });
    if (!chosen) Promise.resolve(ctx.api("/api/places/fleetwork/today")).catch(() => null).then((m) => { if (signal.aborted || !m) return; machines = m; draw(); });
    if (route.read) read(ctx, "/api/places/needs/badge").then((b) => { if (signal.aborted) return; needs = needsCount(b); draw(); });
    if (d?.ok !== false && typeof d?.text === "string" && !d.broken) {
      // The post's own path rides its Studio links, so the page they open offers "← Back to <title> · <day>" (web/shell/back.mjs).
      // pathLinks: a server path in a post reads as its project's name, never the path
      const h = await markdown(d.text, { ctx, signal, studioLinks: true, pathLinks: true, back: d.kind === "post" && d.date && d.slug ? `/home/${d.date}/posts/${d.slug}` : null }).catch(() => ""); if (signal.aborted) return;
      body = trusted(h); draw();
    }
  },
});
export default home;
