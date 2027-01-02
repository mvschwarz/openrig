// @ts-check
// Work's list: the page head and its summary line, the filter chips with live counts, the
// "waiting at a prompt" notice, and the kit's table (ITEM, PROGRESS, WHO, UPDATED). A pure model and its templates; index.mjs draws them.
// Honest data only: a step bar only where Core's workflow numbers the step (item.step, k of n, server wfstep.mjs);
// "paused at a prompt" only when Core says the item's agent needs input in its terminal (the roster's activity, the agent page's own
// test); "Stuck" only from Core's own pickup record (server stuckOf). No estimates, invented steps or people are drawn.
// The state words are the agent page's Work tab's (agent-work.mjs WWORDS), so both tables read the same.
import { html, nothing, repeat, trusted } from "../../shell/tpl.mjs";
import { icon } from "../../kit/icons.mjs";
import { logoParts } from "../../kit/logos.mjs";
import { blockerOf, blockerLabel, isOwnerHold, waitWords } from "./blocker.mjs";
import { stepWords } from "./step.mjs";
import { namesOf } from "../../live-log.mjs";   // the one naming rule (Live's)
import { stuckWords } from "./services.mjs";
import { whoCell, listNames, titleHtml, tourChip, netFromHtml, whoWords, rowKeys, gi, WHERE_WORDS } from "./view.mjs";
import { WWORDS } from "../agents/agent-work.mjs";
import { updatedWords, dayClock, byNewest } from "../../shell/times.mjs";
import { recoveryOf, PROVIDER } from "../agents/recovery.mjs";   // team recovery: the one reason an agent can't work

export const WKWORDS = Object.freeze({
  find: "Find work or an agent", findShort: "Find work…",
  views: "Views", streams: "Workstreams", byAgent: "By agent", allAgents: "All agents",
  // A paired machine Work couldn't read just now (a fleet primary): its projects as last read, or said missing, never silently gone.
  projectAsOf: (/** @type {string} */ name, /** @type {string} */ at) => `Couldn't refresh ${name} just now. Its missions are shown as of ${at}.`,
  machineUnread: (/** @type {string} */ name, /** @type {string} */ at) => at ? `Couldn't read ${name} just now. Its projects are shown as of ${at}.` : `Couldn't read ${name} just now, so its projects aren't shown.`,
  machineOlder: (/** @type {string} */ name) => `${name} needs a newer OpenRig to show its projects here.`,
  // The sidebar's short forms (each said on its own row, the whole sentence in the row's title).
  machineShort: (/** @type {string} */ name) => `${name} didn't answer`,
  machineOlderShort: (/** @type {string} */ name) => `${name} needs a newer OpenRig`,
  cantRead: "couldn't be read",
  missionsUnread: (/** @type {number} */ n) => `${n} mission${n === 1 ? "" : "s"} couldn't be read`,
  notSetUp: "not set up",
  nothingYet: "no missions yet",
  notSetUpWhy: (/** @type {string} */ id) => `Work is tagged ${id}, but ${id} has no project folder yet.`,
  // A project OpenRig registers with its folder outside the folders this Studio reads (its folder by name, never its path).
  outside: "outside Studio's folders",
  outsideWhy: (/** @type {string} */ id, /** @type {string} */ folder) => `${id} is registered with OpenRig, but its folder, ${folder}, isn't one of the folders this Studio reads, so its missions and services can't be shown here.`,
  outsideAdd: (/** @type {string | null} */ config) => config
    ? `To show them, add that folder to "roots" in ${config} (a name and the folder's full path), then restart OpenRig: rig daemon stop, then rig daemon start.`
    : `To show them, add that folder to "roots" in this Studio's config file (a name and the folder's full path).`,
  outsideAsOf: (/** @type {string} */ at) => `(As of OpenRig's list of projects at ${at}; it couldn't be read just now.)`,
  stillReading: "still reading",
  healthStuck: (/** @type {number} */ n) => `${n} stuck`,
  healthNeeds: (/** @type {number} */ n) => `${n} need${n === 1 ? "s" : ""} you`,
  whatMission: "What's a mission?",
  // A slice nobody is on (it moved, then went quiet), and a mission's work in none of its slices: the drift, said in the tree.
  noOne: "No one on this",
  notInSliceN: (/** @type {number} */ n) => `${n} not in a slice`,
  doneN: (/** @type {number} */ n) => `Done (${n})`,
  // The work under a slice (its page): open first; done folded.
  sliceNothingOpen: "Nothing open in this slice.",
  sliceDone: (/** @type {number} */ n) => `Done (${n})`,
  // Paired machines whose projects are still being read (a fleet primary): one or two by name, more by how many.
  reading: (/** @type {string[]} */ names) => names.length > 2 ? `Reading ${names.length} more machines…` : `Reading ${names.join(" and ")}…`,
  // The fleet's work while its one read is on the way.
  readingFleet: "Reading what's in flight on your machines…",
  quiet: (/** @type {number} */ n) => `${n} more workstream${n === 1 ? "" : "s"}, nothing in flight`,
  atPrompt: "at a prompt", stuck: "stuck",
  items: (/** @type {number} */ n, /** @type {number} */ s) => `${n} item${n === 1 ? "" : "s"}${s > 1 ? ` in ${s} workstreams` : ""}`,
  onYou: (/** @type {number} */ n) => `${n} waiting on you`,
  agentsAtPrompt: (/** @type {number} */ n) => `${n} agent${n === 1 ? "" : "s"} waiting at a prompt`,
  stuckN: (/** @type {number} */ n) => `${n} stuck`,
  // An item the person put on hold reads as theirs, apart from waits and active work.
  onHold: "On hold at your request", holdN: (/** @type {number} */ n) => `${n} on hold`,
  chips: { all: "All", you: "Waiting on you", prompt: "At a prompt", stuck: "Stuck", hold: "On hold" }, filter: "Filter",
  order: "Order", newest: "Newest first", oldest: "Oldest first",
  cols: { item: "Item", progress: "Progress", who: "Who", updated: "Updated" },
  you: "you", noSummary: "(no summary)", notRecorded: "Not recorded",
  // An item between agents: its body is one agent's brief to another, folded under this name (the title and How it ended come first).
  briefShow: (/** @type {string} */ name) => `What ${name} was asked · Show`,
  briefHide: "Hide what it was asked",
  // Work's row button: the one action on a row, under its progress.
  answer: "Answer", answerThere: "Answer in its terminal",
  noticeOne: (/** @type {string} */ what, many = false) => ` is waiting at a prompt in its terminal, so ${what} ${many ? "are" : "is"} paused.`,
  noticeMany: (/** @type {number} */ n, /** @type {number} */ k) => `${n} agents are waiting at a prompt in their terminals, so ${k} items are paused.`,
  oneItem: "one item", nItems: (/** @type {number} */ n) => `${n} items`,
  showThem: "Show them →",
  // Team recovery: an open item whose
  // agent has stopped, or can't work until a sign-in, says so where it's listed, with the one action.
  pausedStopped: "paused: its agent has stopped", pausedSignin: "paused: its agent needs a sign-in",
  heldStopped: (/** @type {string} */ what, many = false) => ` has stopped, so ${what} ${many ? "are" : "is"} paused.`,
  heldSignin: (/** @type {string} */ p, /** @type {boolean} */ lost, /** @type {string} */ what, many = false) =>
    ` can't work until ${lost ? `you sign in to ${p} again` : `${p} is signed in`}, so ${what} ${many ? "are" : "is"} paused.`,
  restartIt: (/** @type {string} */ n) => `Restart ${n} →`, signIn: "Sign in from Sign-ins →",
  noMatch: "Nothing here matches.", clear: "Clear the filter",
  // "N bookkeeping entries · Show": Core's records of how work moved, folded under the work.
  // In the person's words, never "bookkeeping".
  bookkeeping: (/** @type {number} */ n) => `${n} behind-the-scenes update${n === 1 ? "" : "s"}`, showFold: "Show",
  // With other machines paired, Work still reads only this machine's queue: the page says so at the top, with the step on the machine
  // itself (the command drawn as code), and never shows this machine's empty lines as if they were the fleet's.
  fleetWork: { lead: "This Studio can't read work from your other machines yet, so this isn't the fleet's work. Meanwhile: run ",
    command: "rig queue list", tail: " on the machine, or open its TUI." },
});

/** The roster (/api/studio/agents) as what Work needs of each agent: its app, whether Core says it needs input in its terminal, and
 *  whether Studio can open its terminal. @param {any} roster @returns {Map<string, { name: string, app: string, prompt: boolean, terminal: boolean }>} */
export function agentsOf(roster) {
  const m = new Map();
  for (const a of Array.isArray(roster?.agents) ? roster.agents : []) if (a && typeof a.id === "string")
  {
    const r = recoveryOf(a);
    m.set(a.id, { name: String(a.name ?? a.id.split("@")[0]), app: String(a.app ?? ""), prompt: (a.about?.activity ?? a.activity) === "needs-input" && a.state !== "stopped", terminal: a.capabilities?.terminal === true, conversation: a.capabilities?.conversation === true,
      held: r?.reason === "stopped" || (r?.reason === "signin" && !r.checking) ? r : null });   // a sign-in being checked holds nothing
  }
  // Two seats of this machine's rigs with one short name read apart (Live's one rule), in the notices and wherever the roster names them.
  const nm = namesOf([...m.keys()]); for (const [id, a] of m) { const n = nm(id); if (n.includes(" · ")) a.name = n; }
  return m;
}

const lower = (/** @type {string} */ s) => (s ? s[0].toLowerCase() + s.slice(1) : s);
/** A step Core numbered (k of n), or null. @param {any} st */
const numbered = (st) => (Number.isInteger(st?.k) && Number.isInteger(st?.n) && st.k >= 1 && st.k <= st.n && st.n <= 12 ? { k: st.k, n: st.n } : null);
/** "Stuck · claimed 5 h ago, no progress since": services' words for Core's own record, as a progress line. @param {any} st */
export const stuckLine = (st) => stuckWords(st).replace(/^Stuck: /, "Stuck · ");

/**
 * The PROGRESS cell's words, tone and bar: where the item is in its workflow (when Core numbers it), then what holds it. Only what's known.
 * @param {any} i the item @param {{ you?: boolean, paused?: boolean, stuck?: boolean, held?: any }} o
 * @returns {{ words: string, tone: "" | "off" | "warn" | "bad" | "done", bar: { k: number, n: number } | null }}
 */
export function progressOf(i, { you = false, paused = false, stuck = false, held = /** @type {any} */ (null) } = {}) {
  if (!i?.open) return { words: i?.stateWords ?? (i?.state ? `“${i.state}” (unknown state)` : WWORDS.state.done), tone: "done", bar: null };
  const step = stepWords(i.step), bar = numbered(i.step);
  const then = (/** @type {string} */ x) => (step ? `${step} · ${lower(x)}` : x);
  if (stuck) return { words: stuckLine(i.stuck), tone: "bad", bar };
  // An update to a person is something to read (items.mjs fyi): "For you · FYI", never "Waiting to start" as if someone would.
  if (i.fyi) return { words: i.stateWords ?? "For you · FYI", tone: "", bar: null };
  if (you) return { words: then(WWORDS.onYou), tone: "warn", bar };
  if (held) return { words: `${step || WWORDS.state[i.state === "pending" ? "pending" : "in-progress"]} · ${held.reason === "signin" ? WKWORDS.pausedSignin : WKWORDS.pausedStopped}`, tone: held.onPurpose ? "off" : "warn", bar };
  if (i.state === "in-progress") return paused ? { words: `${step || WWORDS.state["in-progress"]} · ${WWORDS.pausedAt}`, tone: "warn", bar } : { words: step || WWORDS.state["in-progress"], tone: "", bar };
  if (i.state === "blocked" && isOwnerHold(i.blockedOn)) return { words: then(WKWORDS.onHold), tone: "", bar };
  if (i.state === "blocked") {
    const b = blockerOf(i.blockedOn);
    return { words: then(b?.kind === "item" ? "Waiting on another item" : b ? waitWords(b) : WWORDS.state.blocked), tone: "", bar };
  }
  // A result handed back to the person's own coding-agent conversation (Core's ask return) has been sent; it never "waits to start"
  // (a finished menu page read "Waiting to start", to "your conversation").
  if (i.state === "pending" && i.assignee?.kind === "conversation") return { words: WWORDS.sentToConversation, tone: "", bar: null };
  // A pending item addressed to a person reads "Waiting on <name>" (the server's words); otherwise it waits to start.
  if (i.state === "pending") return { words: /^Waiting on /.test(i.stateWords ?? "") ? then(i.stateWords) : step || WWORDS.state.pending, tone: "", bar };
  return { words: i.stateWords ?? `“${i.state || "?"}” (unknown state)`, tone: "", bar };
}

/** One row's model. @param {any} i @param {Map<string, any>} agents */
export function rowOf(i, agents) {
  const a = i?.assignee?.kind === "agent" ? agents.get(i.assignee.address) ?? null : null;
  // The person paused it (external:owner-hold): that outranks stuck and its agent's stop or sign-in.
  const onHold = !!(i?.open && i.state === "blocked" && isOwnerHold(i.blockedOn));
  const you = i?.assignee?.kind === "you" && !i.fyi && !!i.open, stuck = !onHold && !!(i?.open && i.stuck), paused = !!(a?.prompt && i.state === "in-progress");
  // Its agent stopped or can't work until a sign-in, while the item is still open with it: it's held, never "In progress".
  const held = !onHold && !you && !stuck && i?.open && ["in-progress", "pending", "blocked"].includes(i.state) && a?.held ? a.held : null;
  return { i, a, you, paused, stuck, held, onHold, progress: progressOf(i, { you, paused, stuck, held }) };
}
/** A ref as typed ("pay-212", "PAY-0212"), for matching. @param {string} s */
const refKey = (s) => s.toLowerCase().replace(/-0+(\d)/g, "-$1");

/**
 * The list's model: every row, the rows shown (the chip and the find, then the order), the counts the summary and chips say.
 * @param {any[]} items @param {{ agents?: Map<string, any>, show?: string, find?: string, oldest?: boolean }} o
 */
export function listModel(items, { agents = new Map(), show = "all", find = "", oldest = false } = {}) {
  const rows = (items ?? []).map((i) => rowOf(i, agents));
  const streams = new Map();
  for (const r of rows) { const s = r.i.stream; if (s?.id) { const e = streams.get(s.id) ?? { id: s.id, name: String(s.name ?? s.id), count: 0 }; e.count++; streams.set(s.id, e); } }
  const paused = rows.filter((r) => r.paused);
  const counts = { all: rows.length, you: rows.filter((r) => r.you).length, prompt: paused.length, stuck: rows.filter((r) => r.stuck).length, hold: rows.filter((r) => r.onHold).length,
    promptAgents: new Set(paused.map((r) => r.i.assignee.address)).size, streams: streams.size };
  const q = String(find ?? "").trim().toLowerCase();
  const hay = (/** @type {any} */ r) => [r.i.title, whoWords(r.i.assignee), r.i.stream?.name, r.i.slice, r.i.mission].filter((x) => typeof x === "string").map((x) => x.toLowerCase());
  const match = (/** @type {any} */ r) => !q || hay(r).some((x) => x.includes(q)) || (!!r.i.reference?.ref && refKey(r.i.reference.ref).includes(refKey(q)));
  const pass = (/** @type {any} */ r) => (show === "you" ? r.you : show === "prompt" ? r.paused : show === "stuck" ? r.stuck : show === "hold" ? r.onHold : show.startsWith("ws:") ? r.i.stream?.id === show.slice(3) : true);
  const shown = rows.filter((r) => pass(r) && match(r)).sort((a, b) => byNewest(a.i.updatedAt, b.i.updatedAt));
  // Oldest first turns the timed rows round; a row whose time isn't recorded stays last either way.
  if (oldest) { const timed = shown.filter((r) => Number.isFinite(Date.parse(r.i.updatedAt ?? ""))); shown.splice(0, timed.length, ...timed.reverse()); }
  const byAgent = new Map();
  for (const r of paused) { const k = r.i.assignee.address, e = byAgent.get(k) ?? { id: k, a: r.a, rows: [] }; e.rows.push(r); byAgent.set(k, e); }
  const byHeld = new Map();
  for (const r of rows.filter((x) => x.held)) { const k = r.i.assignee.address, e = byHeld.get(k) ?? { id: k, a: r.a, rows: [] }; e.rows.push(r); byHeld.set(k, e); }
  return { rows, shown, counts, streams: [...streams.values()].sort((x, y) => y.count - x.count || x.name.localeCompare(y.name)), prompts: [...byAgent.values()], helds: [...byHeld.values()].filter((h) => !h.a?.held?.onPurpose), show, find: q };
}

/** The summary under the title: "11 items in 4 workstreams · 2 waiting on you · 1 agent waiting at a prompt · 1 stuck" (only what's > 0). */
export function summaryWords(/** @type {ReturnType<typeof listModel>} */ m) {
  const c = m.counts;
  return [WKWORDS.items(c.all, c.streams), c.you ? WKWORDS.onYou(c.you) : "", c.promptAgents ? WKWORDS.agentsAtPrompt(c.promptAgents) : "", c.stuck ? WKWORDS.stuckN(c.stuck) : "", c.hold ? WKWORDS.holdN(c.hold) : ""].filter(Boolean).join(" · ");
}

/** An agent's app mark (the Agents pages' own), 14px. @param {string} app */
export const markTpl = (app) => { const p = logoParts(app, { brand: true }); return html`<span class="v2-mark" aria-hidden="true">${trusted(p.html || icon("agents", { size: 14 }))}</span>`; };

/** The Order select (the kit's .or-select). @param {boolean} oldest @param {(oldest: boolean) => void} onOrder */
export const orderTpl = (oldest, onOrder) => html`<select class="or-select" aria-label=${WKWORDS.order} data-wk-sort .value=${oldest ? "oldest" : "newest"} @change=${(/** @type {any} */ e) => onOrder(e.target.value === "oldest")}><option value="newest">${WKWORDS.newest}</option><option value="oldest">${WKWORDS.oldest}</option></select>`;

/** The chips (the kit's .or-chip-row with live counts): All, then Waiting on you, At a prompt, Stuck (each when it has any, or is chosen),
 *  then the workstreams in the list (when it spans more than one). @param {ReturnType<typeof listModel>} m @param {(s: string) => void} onShow */
export function chipsTpl(m, onShow) {
  const c = m.counts, chip = (/** @type {string} */ key, /** @type {string} */ words, /** @type {number} */ n, tone = "") => html`<button class=${`or-chip${tone ? ` ${tone}` : ""}`} type="button" data-show=${key} aria-pressed=${String(m.show === key)} @click=${() => onShow(m.show === key ? "all" : key)}>${words} <span class="or-chip-count">${n}</span></button>`;
  const want = (/** @type {string} */ k, /** @type {number} */ n) => n > 0 || m.show === k;
  return html`<div class="or-chip-row wk-chips" role="group" aria-label=${WKWORDS.filter}>${chip("all", WKWORDS.chips.all, c.all)}${
    want("you", c.you) ? chip("you", WKWORDS.chips.you, c.you, "warn") : nothing}${want("prompt", c.prompt) ? chip("prompt", WKWORDS.chips.prompt, c.prompt, "warn") : nothing}${
    want("stuck", c.stuck) ? chip("stuck", WKWORDS.chips.stuck, c.stuck, "bad") : nothing}${want("hold", c.hold) ? chip("hold", WKWORDS.chips.hold, c.hold) : nothing}${
    m.streams.length > 1 || m.show.startsWith("ws:") ? m.streams.map((s) => chip(`ws:${s.id}`, s.name, s.count)) : nothing}</div>`;
}

/** The "waiting at a prompt" notice: one agent by name with what it holds up and "Open its terminal →"; several in one line that shows them.
 *  @param {ReturnType<typeof listModel>} m @param {any} ctx @param {(s: string) => void} onShow */
export function noticeTpl(m, ctx, onShow) {
  if (!m.prompts.length) return nothing;
  const dot = html`<span class="or-dot waiting" aria-hidden="true"></span>`;
  if (m.prompts.length === 1) {
    const [{ id, a, rows }] = m.prompts, ref = rows.length === 1 ? rows[0].i.reference?.ref : "";
    const what = rows.length === 1 ? ref || WKWORDS.oneItem : WKWORDS.nItems(rows.length);
    return html`<div class="or-notice warn band wk-notice" role="status" data-work-prompt><p>${dot}<span><b>${a?.name ?? id.split("@")[0]}</b>${WKWORDS.noticeOne(what, rows.length > 1)}</span></p>${
      a?.terminal ? html`<a class="v2a-go" href=${ctx.href({ agent: id, tab: "term" })}>${WWORDS.openTerminal}</a>` : nothing}</div>`;
  }
  return html`<div class="or-notice warn band wk-notice" role="status" data-work-prompt><p>${dot}<span>${WKWORDS.noticeMany(m.prompts.length, m.counts.prompt)}</span></p>${
    m.show === "prompt" ? nothing : html`<button class="or-act main" type="button" @click=${() => onShow("prompt")}>${WKWORDS.showThem}</button>`}</div>`;
}

/** Team recovery: one line per agent that holds open items because it stopped (not on purpose: listModel leaves those out) or can't work until a sign-in, with its one action: Restart
 *  (its page, the confirm open) or Sign in. Same notice as the prompt's. @param {{ id: string, a: any, rows: any[] }[]} helds @param {any} ctx */
export function heldTpl(helds, ctx) {
  if (!helds?.length) return nothing;
  return helds.slice(0, 3).map(({ id, a, rows }) => {
    const ref = rows.length === 1 ? rows[0].i.reference?.ref : "", what = rows.length === 1 ? ref || WKWORDS.oneItem : WKWORDS.nItems(rows.length), many = rows.length > 1;
    const h = a?.held, name = a?.name ?? id.split("@")[0];
    const words = h?.reason === "signin" && h.provider ? WKWORDS.heldSignin(PROVIDER[/** @type {"claude" | "codex"} */ (h.provider)], !!h.lost, what, many) : WKWORDS.heldStopped(what, many);
    const go = h?.reason === "signin" ? html`<a class="v2a-go" href="/accounts">${WKWORDS.signIn}</a>` : html`<a class="v2a-go" href=${ctx.href({ agent: id, restart: "1" })}>${WKWORDS.restartIt(name)}</a>`;
    return html`<div class=${`or-notice ${h?.onPurpose ? "" : "warn "}band wk-notice`} role="status" data-work-held=${h?.reason ?? ""}><p><span class=${`or-dot ${h?.onPurpose ? "offline" : "waiting"}`} aria-hidden="true"></span><span><b>${name}</b>${words}</span></p>${go}</div>`;
  });
}

/** The steps a workflow numbers, as a bar: one segment a step, the ones up to this step filled. Decoration: the words say it. */
const barTpl = (/** @type {{ k: number, n: number }} */ b, /** @type {string} */ tone) => html`<span class=${`or-steps ${tone === "warn" || tone === "bad" ? tone : ""}`} aria-hidden="true">${Array.from({ length: b.n }, (_, j) => html`<i class=${j < b.k ? "on" : ""}></i>`)}</span>`;

/** A row's one action, under its progress (the same rule as openrig.ai's Work): "Answer"
 *  on a row waiting on the person's answer opens that question in Needs you; "Answer in its terminal" on a row whose agent waits at a prompt
 *  opens that agent's terminal. An update for the person (FYI) has none: the row itself opens it. Another machine's item has none here.
 *  A link styled as a small secondary button, above the row's own link (its stretched ::after), so a click opens only it.
 *  @param {any} r a row (rowOf) @param {any} ctx */
export function rowActTpl(r, ctx) {
  const q = r?.i;
  if (!q?.open || q.machine) return nothing;
  if (r.you && !r.onHold) return html`<a class="or-btn small secondary wk-act" data-row-act href=${ctx.href({ needs: { open: q.id } })}>${WKWORDS.answer}</a>`;
  if (r.paused && typeof q.assignee?.address === "string" && q.assignee.address) return html`<a class="or-btn small secondary wk-act" data-row-act href=${ctx.href({ agent: q.assignee.address, tab: "term" })}>${WKWORDS.answerThere}</a>`;
  return nothing;
}

/** The table (the kit's .or-table, stacked on a phone): one row per item, the whole row a link to the item.
 *  @param {ReturnType<typeof listModel>} m @param {any} ctx @param {{ me?: string }} o */
export function tableTpl(m, ctx, { me = "" } = {}) {
  const byId = new Map(m.rows.map((r) => [r.i.id, r.i])), named = listNames(m.rows.map((r) => r.i));
  const youTpl = html`<span class="v2-who">${me ? html`<span class="or-avatar wk-av" aria-hidden="true">${me[0].toUpperCase()}</span>` : nothing}<b class="wk-you">${WKWORDS.you}</b></span>`;
  const where = (/** @type {any} */ q) => { if (q.slice) return html`<span class="wk-in">${gi("slice")}${q.slice}</span>`;
    const next = q.nextItem ? byId.get(q.nextItem) : null;   // a handed-on item says where the work continued (the old Where column's rule)
    return next?.slice ? html`<span class="wk-in">${WHERE_WORDS.continued} ${gi("slice")}${next.slice}</span>` : nothing; };
  const sep = (/** @type {unknown[]} */ xs) => xs.filter((x) => x && x !== nothing).map((x, n) => html`${n ? " · " : ""}${x}`);
  const tr = (/** @type {any} */ r) => {
    const q = r.i, p = r.progress, u = updatedWords(q.updatedAt);
    const who = q.assignee?.kind === "agent" && q.open && !q.nextItem ? html`<span class="v2-who">${markTpl(r.a?.app ?? "")}${whoCell(q, byId, undefined, named)}</span>` : whoCell(q, byId, youTpl, named);
    return html`<tr data-item=${q.id} class=${r.stuck ? "wk-stuck" : ""}><td data-label=${WKWORDS.cols.item}><a class="or-row-link wk-title" href=${ctx.href({ item: q.id })}>${q.title ? titleHtml(q.title) : WKWORDS.noSummary}</a>${q.tour ? html` ${tourChip(q)}` : nothing}<span class="wk-meta">${
      q.reference?.ref ? html`<span class="wk-ref">${q.reference.ref}</span>` : nothing}${sep([q.stream?.name, where(q), q.from?.kind === "person" ? `from ${whoWords(q.from)}` : "", q.network ? netFromHtml(q.network, named) : ""])}</span></td>${
      html`<td data-label=${WKWORDS.cols.progress} class=${`wk-prog ${p.tone}`}>${p.bar ? barTpl(p.bar, p.tone) : nothing}<span class="wk-progw">${p.words}</span>${rowActTpl(r, ctx)}</td>`}${
      html`<td data-label=${WKWORDS.cols.who} class="wk-who">${who}</td><td data-label=${WKWORDS.cols.updated} class="muted nowrap wk-upd">${u ? html`<span title=${dayClock(q.updatedAt)}>${u}</span>` : html`<span data-untimed>${WKWORDS.notRecorded}</span>`}</td></tr>`}`;
  };
  const keys = rowKeys(m.shown.map((r) => r.i));
  return html`<div class="or-table-wrap"><table class="or-table stack wk-table"><thead><tr><th>${WKWORDS.cols.item}</th><th>${WKWORDS.cols.progress}</th><th>${WKWORDS.cols.who}</th><th>${WKWORDS.cols.updated}</th></tr></thead><tbody>${
    repeat(m.shown, (_, n) => keys[n], tr)}</tbody></table></div>`;
}

/** Core's bookkeeping beside the work (server work.mjs, lib/housekeeping.mjs workBookkeeping): a team notice, a permission ask, a person's
 *  answer row, a stream intake. One closed line under the table, "N bookkeeping entries · Show", that opens the same table; never counted
 *  with the work. Nothing when there are none. @param {any[]} items @param {Map<string, any>} agents @param {any} ctx @param {{ me?: string }} o */
export function bookkeepingTpl(items, agents, ctx, { me = "" } = {}) {
  if (!Array.isArray(items) || !items.length) return nothing;
  return html`<details class="wk-more wk-bookkeeping" data-work-bookkeeping><summary class="lnk">${WKWORDS.bookkeeping(items.length)}<span class="wk-showfold"> · ${WKWORDS.showFold}</span></summary>${
    tableTpl(listModel(items, { agents }), ctx, { me })}</details>`;
}

/** Why a project couldn't be read, as the host said it (its project read's own answer: why, and places when the host names them), or "" when
 *  it gave none (no answer keeps plain "couldn't be read"). "openrig is in more than one folder…" was dropped, so nobody could act.
 *  @param {any} x the project read's answer @returns {{ why: string, places: string[] }} */
export function unreadWhy(x) {
  const why = typeof x?.why === "string" ? x.why.trim().slice(0, 400) : "";
  const place = (/** @type {any} */ p) => typeof p === "string" ? p : p && typeof p === "object" ? [p.machineName ?? p.machine ?? p.name, [p.root, p.path].filter(Boolean).join("/")].filter(Boolean).join(": ") : "";
  const places = Array.isArray(x?.places) ? x.places.map(place).map((t) => String(t).trim().slice(0, 200)).filter(Boolean).slice(0, 6) : [];
  return { why, places };
}
