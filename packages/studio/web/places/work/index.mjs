// @ts-check
// Work: views over the agents' real items (in flight, by workstream, project → mission → slice, by agent) and each item's own page.
// Read only. An item has one home: the person's open
// items live in Needs you (this place redirects there), everything else lives here.
// Work draws through lit-html (shell/tpl.mjs): every value is escaped by default, lists are keyed, and a later
// draw into the same element updates only what changed (the sidebar redraws as each read answers).
import { liveClient, aboutItem } from "../../live.mjs";
import { liveMain } from "./live.mjs";
import { runLevel, isLive, newest, missionAt, missionRowAt, notYetTpl, liveParams, setLiveParams, viewOf, piecesTpl, piecesOf, unreadPiecesOf, placedOf, rowsTpl, boardTpl, diagramTpl, feedTpl, feedRows, latestOf, workspaceTpl, besideTpl, splitOf, onHold, agentsTpl, LW_WORDS, setPlaces, viewsOf, shownView, stepsRecorded } from "./live-work.mjs";   // Calm and Live: one page per level
import { SIDEBAR_KINDS, sidebarPeek } from "./live-sidebar.mjs";   // Live's readings in the drawer: a slice and an agent
import { filesTpl } from "./files.mjs";   // an item's files, where it has them (a network request's)
import { lastUpdated } from "../../shell/times.mjs";
import { html, nothing, render, trusted, mount, appIcon, live } from "../../shell/tpl.mjs";
import { waiting, WAIT_WORDS } from "../../kit/waiting.mjs";   // one way to say a view is waiting on a read
import { gi, table, stateChip, namedWords, actorWords, partiesOf, namesFor, itemAnswerHtml, when, age, textHtml, refc, historyRuns, styles, titleHtml, tourLine, tourChip, netFromWords, keyed, ORDER } from "./view.mjs";
import { busyTyping } from "../../shell/cache.mjs";   // an item's re-read waits while the person types
import { WKWORDS, unreadWhy, agentsOf, listModel, summaryWords, orderTpl, chipsTpl, noticeTpl, heldTpl, tableTpl, bookkeepingTpl, markTpl, progressOf, rowOf } from "./list.mjs";
import { icon } from "../../kit/icons.mjs";
import { installCopy } from "../../kit/copy.mjs";
import { installTree, setExpanded } from "../../kit/tree.mjs";   // the sidebar's folders open and close as Agents' do
import { updatedWords, dayClock } from "../../shell/times.mjs";
import { windowLine } from "../../shell/window.mjs";
import { olderUnlabelled, isProjected, whereWords, missionMap, fitMissionMap, fitOnResize, slicePage, spacePage, shippedPage, releasePage, stageWords, endedWord, endedBanner, missionIntent, endingHtml, itemEndingHtml } from "./plan.mjs";
import { blockerLabel, waitWords } from "./blocker.mjs";
import { workState, netName } from "../agents/index.mjs";   // the agent's own Work tab's words, so both tables read the same
import { hereName, hhmm } from "../agents/machines.mjs";
import { NWORDS } from "../agents/network-words.mjs";   // the outage line on Sent
import { addressAfter, nameWithAddress } from "../agents/address-view.mjs";   // a network agent's address: after its name, or in its tooltip
import { markdown } from "../../shell/markdown.mjs";
import { servicesOverview, servicePage, areaPage, missionsOverview, serviceRows, servicesTable, flagDot } from "./services.mjs";
import { decisionsMain, decisionPeek } from "./decisions.mjs";   // Work › Decisions; a decision in the one drawer
import { changeMain, changePeek } from "./change.mjs";   // Work › Change: a code result's change, read from a checkout here; and in the drawer
import { libraryHome, libraryMission, libraryThread, sessionPeek, followLibrary } from "./library.mjs";   // a person's library: cited lines, Not right?, a session
import { teachMissions, teachMissionsOpen, TEACH_MISSIONS } from "./teaching.mjs";
export { TEACH_MISSIONS, teachMissionsOpen } from "./teaching.mjs";
// Moved from Home when Home became the Press: Latest, then "How much reaches you" (decisions that reached
// you and Work shipped), under In flight, Work's opening view.
import { latest } from "./latest.mjs";
import { drawTrust, trustSlot } from "./trust.mjs";
import { pairedMachines, hasPaired, pairedNow } from "../../shell/paired.mjs";
import { fleetWorkSection, fleetReadable } from "./fleet.mjs";   // the fleet's work, read through home's Core   // this Studio's other machines, whose work isn't read here
import { machinesReading } from "./filling.mjs";   // which paired machines the sidebar is still reading (the MISSIONS head's spinner says them)

// "services" and "missions" are the two overviews (their value is always "all").
const KINDS = ["workspace", "missions", "services", "view", "stream", "project", "mission", "slice", "agent", "item", "decision", "change"];
const OVERVIEWS = ["workspace", "missions", "services"];
const kindOf = (r) => [...KINDS].reverse().find((k) => r[k] !== undefined);
// The empty In flight view's words.
export const IN_FLIGHT_EMPTY = "Nothing in flight. Conversations live in Agents. When your lead takes on a request that needs real work, it shows up here, from in flight to done.";
/** The line a Studio with other machines paired shows at the top of a list: this is only this machine's work, and where the rest is read. */
export const fleetWorkTpl = () => html`<p class="v2-none wk-note" role="note" data-fleet-work>${WKWORDS.fleetWork.lead}<code>${WKWORDS.fleetWork.command}</code>${WKWORDS.fleetWork.tail}</p>`;
// The frame a Work view draws into while other machines are paired: the line once, then the view's own element. Kept per page element, so
// a later view in the same page reuses it; without paired machines the views draw straight into the page as before.
const frames = new WeakMap();
/** @param {any} el @param {any} [ctx] @returns {any} the element the view draws into */
function framed(el, ctx) {
  let f = frames.get(el);
  if (!f || f.note.parentNode !== el) {
    const doc = el.ownerDocument, note = doc.createElement("div"), body = doc.createElement("div");
    note.style.display = "contents"; body.style.display = "contents";
    el.replaceChildren(note, body);
    f = { note, body }; frames.set(el, f);
    // The fleet's work, when it can be read from here: it takes the line's place (the line stays while no machine's work can be read).
    // While its read is on the way, the kit's waiting mark says so, never the line (which would read as "can't" before it's known).
    const frame = f;
    if (ctx && typeof ctx.api === "function") {
      render(html`<div data-fleet-reading>${trusted(waiting(WKWORDS.readingFleet))}</div>`, note);
      Promise.resolve(ctx.api("/api/places/fleetwork/")).catch(() => null).then((d) => {
        if (frames.get(el) !== frame) return;
        render(fleetReadable(d) ? fleetWorkSection(d) : fleetWorkTpl(), frame.note);
      });
    } else render(fleetWorkTpl(), note);
  }
  return f.body;
}
/** @param {any} el */
const unframed = (el) => { frames.delete(el); return el; };
// Decisions sits between Needs you and Done.
const VIEWS = [["in-flight", "In flight"], ["live", "Live"], ["needs-you", "Needs you"], ["decisions", "Decisions"], ["done", "Done"], ["not-in-a-slice", "Not in a mission or service"], ["sent-network", "Sent to network agents"]];
// What this workspace sent to network agents. One host read,
// memoised per page like the tree; a Studio without network agents (404) doesn't list the view.
const sentMemo = new WeakMap();
// A Studio without the network module answered 404 here on every visit. The host says
// network: true only when it's set up (ctx.has), so without it there's no read at all, and the answer is the same as that 404 (no Sent view).
const sentRead = (ctx, fresh = false) => {
  if (ctx.has && !ctx.has("network")) return Promise.resolve({ ok: false, status: 404 });
  if (fresh) sentMemo.delete(ctx);
  if (!sentMemo.has(ctx)) sentMemo.set(ctx, ctx.api("/api/studio/network/sent", fresh ? { fresh: true } : {}).catch((e) => ({ ok: false, status: e?.status ?? 0 }))); return sentMemo.get(ctx);
};
// A refused module read carries an empty array and why; only a successful empty read establishes an empty history. A stale one (the hub
// out of reach after a good read: this machine's own rows, read now) is known too.
const sentKnown = (s) => Array.isArray(s?.sent) && s.ok !== false && (s.stale === true || !(s.why && !s.sent.length));
// The page was full,
// so the list may be incomplete.
const SENT_MAYBE_OLDER = "Showing your most recent messages; older ones may not be listed.";
const SENT_NONE_RECENT = "No recent messages to network agents; older ones may not be listed.";
// A summary the module really cut (summaryTruncated) ends at a word, with '…'.
export const clipAtWord = (t) => { const s = String(t ?? "").trimEnd(), i = s.search(/\s\S*$/); return (i > s.length * 0.6 ? s.slice(0, i) : s).replace(/[\s,;:.\-–—]+$/, "") + "…"; };
const viewName = (v) => VIEWS.find((x) => x[0] === v)?.[1] ?? v;
const treeMemo = new WeakMap();
const tree = (ctx) => { if (!treeMemo.has(ctx)) treeMemo.set(ctx, ctx.api("/api/places/work/tree")); return treeMemo.get(ctx); };
// The recorded projects (a scan of every machine's folders, most of a minute cold): one read at a time, shared by whoever asks while it's
// out (the opening check, the sidebar and the overview each asked it, so two cold scans could run at once). Not kept once it lands.
// A Studio that just started answers its last good list at once (servedAt) while its scan runs; join: the current list, waiting for that
// scan (never a second one). Each is one read at a time.
const projectsOut = new WeakMap(), projectsJoin = new WeakMap();
export const projectsRead = (/** @type {any} */ ctx, { join = false } = {}) => {
  const out = join ? projectsJoin : projectsOut;
  if (!out.has(ctx)) out.set(ctx, Promise.resolve(ctx.api(`/api/places/work/projects${join ? "?join=1" : ""}`)).catch(() => null).finally(() => out.delete(ctx)));
  return out.get(ctx);
};
/** The list, then (when it was the last good one, served while the host's scan runs) the current one: each handed to take as it lands.
 *  @param {any} ctx @param {(r: any) => any} take @param {Promise<any>} [first] a read already asked (the overview asks before its tree) */
export const projectsThen = async (ctx, take, first = projectsRead(ctx)) => {
  const r = await first, was = take(r);   // its reads go on while the current list is asked (they take most of a minute cold)
  if (r?.servedAt) { const cur = await projectsRead(ctx, { join: true }); if (cur?.ok) await take(cur); }
  await was;
};
const showAll = new Set(), showId = new Set();
// plan.mjs's pages return templates (or ""), drawn as they are. Nothing here trusts a string: a builder that one
// day returned a string with data in it would have gone in as HTML. The one shell string, windowLine (its own escaping), is trusted where it's used.
const legacy = (x) => x ?? "";
// One render root per element: the first draw mounts it, later draws into the same element update it in place.
const roots = new WeakMap();
function rootOf(el) {
  let root = roots.get(el); const fresh = !root || root.parentNode !== el;
  if (fresh) { root = mount(el); roots.set(el, root); }
  return { root, fresh };
}
const draw = (el, tpl) => render(tpl, rootOf(el).root);
// The sidebar's tree opens and closes with the kit's one listener (tree.mjs), wired once per drawn tree; each choice is kept by its row's
// key, and a project's other row (it's drawn under Missions and under Services) follows it. The nav outlives a draw, so the listener reads
// the newest draw's ctx (each draw sets it): a choice is always kept under the workspace on screen now, never the first draw's.
const treeCtx = new WeakMap();
/** @param {any} el @param {any} ctx */
function wireTree(el, ctx) {
  const nav = typeof el?.querySelector === "function" ? el.querySelector(".wk-side > nav.or-tree") : null;
  if (!nav || typeof nav.addEventListener !== "function") return;
  const wired = treeCtx.has(nav);
  treeCtx.set(nav, ctx);
  if (wired) return;
  installTree(nav);
  nav.addEventListener("or-tree-toggle", (/** @type {any} */ e) => {
    const t = e.target, key = t?.dataset?.key; if (!key) return;
    const open = !!e.detail?.open;
    keepOpen(treeCtx.get(nav), key, open);
    for (const x of nav.querySelectorAll(".or-tree-toggle")) if (x !== t && x.dataset?.key === key) setExpanded(x, open);
  });
}
const itemsView = new Set();   // missions shown as their items table instead of the map (this session only)
// Work's find, "Find work, a ref or an agent" ("/" reaches it): it narrows the list on the page as you type (title, ref, workstream,
// agent). It isn't in the address; Enter on a page with no list opens In flight with it. The chosen chip is kept per list, this tab only.
const FIND = { q: "" }, chosen = new Map();
let listShown = false;
function findEvent() {
  const doc = globalThis.document; if (!doc?.querySelectorAll) return;
  for (const x of /** @type {NodeListOf<HTMLInputElement>} */ (doc.querySelectorAll("input[data-wk-find]"))) if (x.value !== FIND.q) x.value = FIND.q;
  if (typeof CustomEvent === "function") doc.dispatchEvent(new CustomEvent("work-find"));
}
function findField(ctx, id = "") {
  const onInput = (e) => { FIND.q = e.target.value; findEvent(); };
  const onKey = (e) => { if (e.key === "Enter" && !listShown && FIND.q.trim()) ctx.go(ctx.href({ work: { view: "in-flight" } })); };
  return html`<label class="or-search wk-find">${trusted(icon("search", { size: 14 }))}<input type="search" data-wk-find id=${id || nothing} placeholder=${id ? WKWORDS.find : WKWORDS.findShort} aria-label=${WKWORDS.find} autocomplete="off" spellcheck="false" .value=${live(FIND.q)} @input=${onInput} @keydown=${onKey}>${
    id ? html`<kbd class="or-key" aria-hidden="true">/</kbd>` : ""}</label>`;
}

// The item page's breadcrumb (the kit's .or-crumbs): Work, then its workstream, project, mission and slice as recorded.
function crumb(i, ctx, started = null, names = null) {
  const parts = [html`<a href="${ctx.href({ work: { view: "in-flight" } })}">Work</a>`];
  if (i.stream?.id) parts.push(html`<a href="${ctx.href({ work: { stream: i.stream.id } })}">${i.stream.name ?? i.stream.id}</a>`);
  if (i.project) parts.push(html`<a href="${ctx.href({ work: { project: i.project } })}">${names?.project ?? i.project}</a>`);
  if (i.mission) parts.push(html`<a href="${ctx.href({ work: { mission: i.mission, ...(i.project ? { project: i.project } : {}) } })}">${gi("mission")}${names?.mission ?? i.mission}</a>`);
  if (i.slice) parts.push(html`<a href="${ctx.href({ work: { slice: i.slice, ...(i.mission ? { mission: i.mission } : {}), ...(i.project ? { project: i.project } : {}) } })}">${gi("slice")}${names?.slice ?? i.slice}</a>`);
  // An item that is a slice's plan basis says which slice it started, in place of 'not in a slice'.
  if (!i.slice) parts.push(started ? html`<a href="${ctx.href({ work: { slice: started.slice, mission: started.mission, ...(started.project ? { project: started.project } : {}) } })}">Started: ${gi("slice")}${started.title} →</a>` : html`<span>not in a slice</span>`);
  return html`<nav class="or-crumbs" aria-label="Breadcrumb"><ol>${parts.map((x) => html`<li>${x}</li>`)}</ol></nav>`;
}
// The item's state in the kit's chip: Needs you (yours and open) and Stuck in their colours, In progress green, an ended one plain.
const stateTone = (i) => (i.assignee?.kind === "you" && !i.fyi && i.open ? "warn" : i.open && i.stuck ? "bad" : i.state === "in-progress" ? "ok" : "");
const itemChip = (i) => html`<span class=${`or-chip ${stateTone(i)}`} data-state=${i.state ?? ""}>${i.assignee?.kind === "you" && !i.fyi && i.open ? "Needs you" : i.stateWords ?? `“${i.state || "?"}” (unknown state)`}</span>`;

/** An open item reads itself again while it's on screen, so progress and its result appear on the same item
 *  without a reload: every everyMs, doubling to maxMs while nothing changes, never while the page is hidden. When its
 *  state, update time or open-ness moves, onChange redraws it, waiting while the person is typing (busy). It stops when the page is left.
 *  @param {string} id @param {any} i @param {any} ctx @param {AbortSignal} signal @param {() => void} onChange */
export const ITEM_AGAIN_MS = 15_000, ITEM_AGAIN_MAX_MS = 60_000;
/** Who took a Timeline step, worded as History words it: named only on proven provenance, Core's own daemon as OpenRig. */
export const timelineBy = (e) => actorWords(e.actor, e.provenance);
export const ITEM_EVENT_MS = 1_000;
export function followItem(id, i, ctx, signal, onChange, /** @type {{ win?: any, everyMs?: number, maxMs?: number, busy?: () => boolean, roster?: any, feed?: any }} */ { win = globalThis, everyMs = ITEM_AGAIN_MS, maxMs = ITEM_AGAIN_MAX_MS, busy = () => false, roster = null, feed = liveClient(win) } = {}) {
  if (!i?.open || signal?.aborted || typeof signal?.addEventListener !== "function") return;   // no page signal: nothing that could stop it
  const sig = (/** @type {any} */ x) => JSON.stringify([x?.state ?? null, x?.updatedAt ?? null, x?.open ?? null, x?.title ?? null]);
  const assignee = i.assignee?.kind === "agent" ? i.assignee.address : null;
  const agentSig = (r) => { const row = rowOf(i, agentsOf(r)); return JSON.stringify(row.held); };
  const was = sig(i), wasAgent = agentSig(roster); let wait = everyMs, timer = /** @type {any} */ (null), dueAt = 0, moved = false, reading = false;
  const after = (/** @type {number} */ ms) => { clearTimeout(timer); dueAt = Date.now() + ms; timer = setTimeout(tick, ms); timer?.unref?.(); };
  const tick = async () => {
    timer = null; if (signal.aborted || reading) return;
    if (moved) { if (!busy()) { onChange(); return; } }
    else if (win.document?.visibilityState !== "hidden") {
      reading = true;
      // ?timeline=0: the poll only compares state, so it never pays for the Timeline's chain reads.
      const [d, agents] = await Promise.all([
        ctx.api(`/api/places/work/item/${encodeURIComponent(id)}?timeline=0`, { signal, fresh: true }).catch(() => null),
        assignee ? ctx.api("/api/studio/agents", { signal, fresh: true }).catch(() => null) : null,
      ]).finally(() => { reading = false; });
      if (signal.aborted) return;
      const agentMoved = !!agents && agents.ok !== false && !agents.why && agents.partial !== true && Array.isArray(agents.agents) && agentSig(agents) !== wasAgent;
      if (agentMoved || (d && d.ok !== false && d.item && sig(d.item) !== was)) { moved = true; if (!busy()) { onChange(); return; } wait = everyMs; }
      else wait = Math.min(maxMs, wait * 2);
    }
    // The poll is the floor, stream or no stream: the read also refreshes the assignee's roster row (held at a prompt, paused), which
    // this machine's stream never carries.
    after(wait);
  };
  // Live (web/live.mjs): an event naming this item, or a gap, only brings the next read sooner (an event coalesced to a second).
  const soon = (/** @type {number} */ ms) => { if (signal.aborted || reading || (timer && dueAt <= Date.now() + ms)) return; after(ms); };
  const off = feed ? feed.listen((msg) => {
    if (msg.status === "gap") { soon(0); return; }
    if (msg.events?.some((e) => aboutItem(e, id))) soon(ITEM_EVENT_MS);
  }) : null;
  signal.addEventListener("abort", () => { clearTimeout(timer); off?.(); }, { once: true });
  // unref: in Node (tests) a page that's never left mustn't keep the process alive; a browser's timer has no unref and runs as it should.
  after(wait);
}

/**
 * A network item whose network agent shares its name with one of this Studio's own (anywhere flat,
 * "<agent> · <machine name>"): the network agent by the machine it runs on (the network module's match), this Studio's own by this machine.
 * Sent (`to`): the agent it went to. Received (`from`): the agent it came from. null when the names don't collide.
 * Its machine not known: the network one keeps its name, and ours still carries this machine.
 * @param {any} i the item @param {Map<string, { name: string }>} agents this Studio's agents (agentsOf) @param {any} ctx
 * @returns {Promise<{ name: string, net: string, here: string, dir: "to" | "from" } | null>}
 */
export async function sameNameOf(i, agents, ctx) {
  const n = i?.network, dir = n && "to" in n ? "to" : "from";
  const name = n ? (dir === "to" ? n.to : n.from) : null, id = n ? (dir === "to" ? n.toId : n.fromId) : null;
  if (typeof name !== "string" || !name || ![...agents.values()].some((a) => a.name === name)) return null;
  return { name, net: name, here: `${name} · ${hereName(ctx)}`, dir };
}
/** A history run's doer when two agents share a name (sameNameOf): the network's by its machine, ours by this machine; else as recorded.
 * @param {{ who: string, net?: boolean }} r @param {{ name: string, net: string, here: string, dir?: string } | null} same */
export const historyWho = (r, same) => (same && r.who === same.name ? (r.net ? same.net : same.here) : r.who);
async function itemPage(el, id, ctx, signal) {
  const d = await ctx.api(`/api/places/work/item/${encodeURIComponent(id)}?timeline=0`); if (signal.aborted) return;
  if (d.ok === false) { draw(el, html`<div class="wl"><p class="muted">${d.why ?? "This item isn't available here."} <code class="qid">${id}</code></p></div>`); return; }
  const i = d.item;
  // One home: the person's open item opens in Needs you (replace, so Back doesn't bounce).
  // One home: the server says whether it's in this person's Needs you and in which layer; then it opens there,
  // in that layer (replace, so Back doesn't bounce). Otherwise this page is its home.
  const h = await ctx.api(`/api/places/work/home/${encodeURIComponent(id)}`); if (signal.aborted) return;
  if (h?.home === "needs") { ctx.go(ctx.href({ needs: { open: i.id, layer: h.layer } }), { replace: true }); return; }
  // The item's body as safe Markdown (the shared renderer), plain text if the renderer can't run.
  let bodyMd = null;
  if (i?.body) { try { bodyMd = await markdown(i.body, { ctx, signal }); } catch { bodyMd = null; } if (signal.aborted) return; }
  // How it ended: the answer the item was closed with, as the same safe Markdown, with Studio paths as links where no file matches, so a
  // closing answer can link the app it made ([Candle stock](/apps/candle-stock)) or a file (relative to the first Files root, as in
  // Conversation). Plain text with its http(s) links if the renderer can't run.
  let endingMd = null;
  if (d.ending?.resolution) { try { endingMd = await markdown(d.ending.resolution, { ctx, signal, studioFallback: true }); } catch { endingMd = null; } if (signal.aborted) return; }
  const agent = i.assignee?.kind === "agent" ? i.assignee : null;
  // The lead by name, never "your lead"; with neither an agent nor a lead, just "Ask about this".
  const w = d.waitingOn;
  const waiting = (w) => html`<span class="ev3">${w.kind ? waitWords(w) : html`Waiting on ${w.unavailable ? "another item (not available here)" : html`<a class="lnk" href="${ctx.href({ item: w.id })}" style="font-size:13px;line-height:20px">${w.yours && w.reference ? `your decision ${w.reference.ref}` : w.title ?? "another item"} →</a>`}`}</span>`;
  // A run of the same step reads as one line
  // Dates day first ("Today, 1:53 AM", "3 Dec, 12:21 AM"); a step with no time recorded says so, as before.
  const at = (x) => dayClock(x) || when(x);
  let same = /** @type {{ name: string, net: string, here: string, dir: "to" | "from" } | null} */ (null);
  const whoOf = (r) => historyWho(r, same);
  const step = (r) => html`<span class="ev3">${r.label}${r.who ? ` by ${whoOf(r)}` : ""}${r.count > 1 ? ` (${r.count} times)` : ""} · ${at(r.from)}${r.count > 1 && at(r.to) !== at(r.from) ? ` to ${at(r.to)}` : ""}</span>`;
  // An item, in the agent page's frame: crumbs; the title with its state chip and ref (copy); who has it, its
  // workstream and when it changed; where it is in its workflow and what holds it (the list's words); the "waiting at a prompt" notice.
  styles("/places/work/work-v2.css");
  const roster = await Promise.resolve(ctx.api("/api/studio/agents")).catch(() => null); if (signal.aborted) return;
  const agents = agentsOf(roster), row = rowOf(i, agents), p = row.progress, a = row.a, ref = i.reference?.ref ?? "";
  same = await sameNameOf(i, agents, ctx); if (signal.aborted) return;
  // The item page's one set of names (Live's rule): the item's parties (a network agent by its network address), its history's actors, the
  // network sender's address, and a same-named agent in this machine's roster (sameNameOf), so two agents with one short name read apart
  // on every line here (Assigned to, Ask, History, the answer, the ending).
  const named = namesFor([...partiesOf(i, d.history ?? []), i.network?.fromAddress, i.network?.toAddress,
    ...(same ? [...agents.keys()].filter((/** @type {string} */ k) => agents.get(k)?.name === same.name) : [])].filter(Boolean));
  const askTo = agent ? namedWords(agent, named) : ctx.lead ? ctx.lead.split("@")[0] : "";   // apart from a namesake on the item
  const u = updatedWords(i.updatedAt);
  const showProg = i.open && (p.bar || row.paused || row.held || row.stuck || i.step);
  // A sent request's agent is the network's (no local address): its link opens that agent's own page by its network id, never bare Agents.
  const agentHrefId = agent?.address || (i.network && "to" in i.network && typeof i.network.toId === "string" ? `net:${i.network.toId}` : "");
  const paint = (tl, src) => { const s = src ?? d; const i = src ? src.item : s.item; const tlLink = (row, label) => tl.timelineOn ? html`${label}` : html`<a class="lnk" href="${ctx.href({ item: row })}">${label}</a>`; draw(el, html`<div class="v2-page wk-page wk-item">${crumb(i, ctx, s.startedSlice, s.names)}${[
    html`<div class="v2-headtext"><div class="wk-ititle"><h1 class="v2-title">${i.title ?? "(no summary)"}</h1>${itemChip(i)}${
      ref ? html`<button class="or-ref" type="button" data-copy=${ref} aria-label=${`Copy ref ${ref}`}>${ref} ${trusted(icon("copy", { size: 11 }))}</button>` : ""}</div>${
      s.startedSlice?.ending && !s.ending ? legacy(endingHtml(s.startedSlice.ending, ctx, named)) : ""}${i.network ? html`<p class="wk-iline" data-network-line>${netFromWords(same ? { ...i.network, [same.dir]: same.net } : i.network)}${
        addressAfter("to" in i.network ? i.network.toAddress : i.network.fromAddress)}</p>` : ""}${tourLine(i)}${
      html`<p class="wk-iline">Assigned to ${agent ? html`<a href="${ctx.href({ agent: agentHrefId })}">${markTpl(a?.app ?? "")}${namedWords(agent, named)}</a>` : html`<b>${namedWords(i.assignee, named)}</b>`}${
        i.stream ? ` · ${i.stream.name}` : ""} · ${u ? html`Updated <span title=${dayClock(i.updatedAt)}>${u}</span>` : "Last updated not recorded"}</p>`}</div>`,
    showProg ? html`<div class=${`wk-iprog wk-prog ${p.tone}`}>${p.bar ? html`<span class=${`or-steps ${p.tone === "warn" || p.tone === "bad" ? p.tone : ""}`} aria-hidden="true">${Array.from({ length: p.bar.n }, (_, j) => html`<i class=${j < p.bar.k ? "on" : ""}></i>`)}</span>` : ""}<span class="wk-progw">${p.words}</span></div>` : "",
    row.paused ? html`<div class="or-notice warn band wk-notice" role="status" data-work-prompt><p><span class="or-dot waiting" aria-hidden="true"></span><span><b>${a?.name ?? agent?.name}</b>${WKWORDS.noticeOne("this item")}</span></p>${
      a?.terminal ? html`<a class="v2a-go" href=${ctx.href({ agent: agent.address, tab: "term" })}>Open its terminal →</a>` : ""}</div>` : "",
    // The held agent is one of this Studio's own: where a network agent shares its name, it reads "<agent> · <this machine>".
    row.held ? heldTpl([{ id: agent?.address ?? "", a: same && a?.name === same.name ? { ...a, name: same.here } : a, rows: [row] }], ctx) : "",
    html`<div class="or-acts"><button class="or-btn small secondary" type="button" data-ask>${askTo ? `Ask ${askTo} about this` : "Ask about this"}</button><button class="or-act" type="button" data-qid aria-expanded="${showId.has(i.id)}">Item id</button></div>`,
    showId.has(i.id) ? html`<div class="row"><code class="qid">${i.id}</code><button class="or-act" type="button" data-copy-id>Copy</button><span class="sub">The id agents use. You rarely need it.</span></div>` : "",
    w ? waiting(w) : "",
    s.ending ? legacy(itemEndingHtml(s.ending, ctx, (t) => (endingMd != null ? trusted(endingMd) : textHtml(t)), { open: showAll.has(`answer:${i.id}`), named: named })) : "",
    // Between agents, the body is one agent's brief to another: the title and
    // How it ended are the person's summary, so the brief stays folded behind its own name.
    i.body && i.assignee?.kind === "agent" && !showAll.has(i.id) ? html`<button class="lnk" type="button" data-full style="align-self:flex-start">${WKWORDS.briefShow(namedWords(agent, named) || agent?.name || i.assignee.name || "the agent")}</button>` :
    i.body ? html`<div class="qbody ${showAll.has(i.id) || i.assignee?.kind === "agent" ? "" : "clip"}">${bodyMd != null ? trusted(bodyMd) : textHtml(i.body)}</div><button class="lnk" type="button" data-full style="align-self:flex-start">${showAll.has(i.id) ? (i.assignee?.kind === "agent" ? WKWORDS.briefHide : "Show less") : "Show all"}</button>` : html`<p class="muted">The full text can't be read right now.</p>`,
    i.ask?.recorded || i.ask?.answers || i.delegatedDecision ? itemAnswerHtml(i, s, named) : "",
    filesTpl(s.files, named),
    html`<section class="wk-isec hist"><h2>History</h2><div class="wk-hist">${s.history ? html`${historyRuns(s.history, i, s.ending, named).map(step)}${s.historyBounded ? html`<span class="sub">The 50 most recent.</span>` : ""}` : html`<span class="sub">${s.historyWhy ?? "The history can't be read right now."}</span>`}</div></section>`,
    // Timeline: the item's whole chain as one record — every transition in time order, each linking to its row.
    (tl === undefined ? html`<section class="wk-isec hist"><h2>Timeline</h2><div class="wk-hist"><span class="sub">Loading…</span></div></section>` : tl === null ? html`<section class="wk-isec hist"><h2>Timeline</h2><div class="wk-hist"><span class="sub">The Timeline couldn't be read.</span></div></section>` : (tl.timeline || tl.related?.length) ? html`<section class="wk-isec hist"><h2>Timeline</h2><div class="wk-hist"><span class="sub">From the item's recorded links — activity as recorded, not independently verified handoffs.</span>${tl.timeline ? tl.timeline.map((e) => e.kind === "remote" ? html`<span class="ev3">${e.id} · ${e.via === "pushed" ? html`on ${e.on}` : html`pulled from another host through entry ${e.entry}`}</span>` : e.kind === "gap" ? html`<span class="ev3">${e.id} · ${e.gap === "unread" ? "couldn't be read just now" : e.gap === "erased" ? "content erased" : "not on this host: missing, archived or erased"}</span>` : html`<span class="ev3">${tlLink(e.row, e.rowLabel ?? e.row)} · ${e.state ? e.state[0].toUpperCase() + e.state.slice(1).replaceAll("-", " ") : "Updated"}${e.by && !(e.net && timelineBy(e) === "OpenRig") ? ` by ${timelineBy(e)}` : ""} · ${at(e.at)}</span>`) : ""}${tl.timelineOrderFuzzy ? html`<span class="sub">Clock times may not give an exact order.</span>` : ""}${tl.related?.length ? html`<span class="sub">Related: ${tl.related.map((x) => tlLink(x.id, x.label ?? x.id))} — this item's updates post into its thread.</span>` : ""}${tl.timelineOn ? html`<span class="sub">These items are on ${tl.timelineOn}, so they aren't linked: a link here would open this machine's item of that id.</span>` : ""}${tl.timelineBounded ? html`<span class="sub">The 300 most recent.</span>` : ""}${tl.timelineRowsTrimmed ? html`<span class="sub">Only the 30 most recent chain rows are shown.</span>` : ""}</div></section>` : ""),
  ]}</div>`); };
  paint();
  // The item opens before the chain walk finishes: the walk's reads have timeouts and later hops wait on earlier ones.
  ctx.api(`/api/places/work/item/${encodeURIComponent(id)}`, { fresh: true, signal }).then((t) => { if (!signal.aborted) paint(t.ok === false ? null : t, t.ok !== false && t.item && JSON.stringify(t.item) !== JSON.stringify(d.item) ? t : undefined); }).catch(() => { if (!signal.aborted) paint(null); });
  followItem(id, i, ctx, signal, () => ctx.go(location.pathname + location.search, { replace: true }), { busy: () => busyTyping(el, globalThis.document?.activeElement), roster });
  if (globalThis.document?.createElement && typeof el.addEventListener === "function") { const off = installCopy(el); signal.addEventListener?.("abort", off, { once: true }); }
  el.addEventListener("click", (e) => {
    const t = e.target.closest("button"); if (!t) return;
    if (t.hasAttribute("data-ask")) ctx.askAbout({ item: i.id, agent: agent?.address ?? null, ref: i.reference?.ref ?? null, title: i.title ?? "" });
    else if (t.hasAttribute("data-qid")) { showId.has(i.id) ? showId.delete(i.id) : showId.add(i.id); ctx.go(location.pathname + location.search, { replace: true }); }
    else if (t.hasAttribute("data-full-answer")) { const k = `answer:${i.id}`; showAll.has(k) ? showAll.delete(k) : showAll.add(k); ctx.go(location.pathname + location.search, { replace: true }); }
    else if (t.hasAttribute("data-full")) { showAll.has(i.id) ? showAll.delete(i.id) : showAll.add(i.id); ctx.go(location.pathname + location.search, { replace: true }); }
    else if (t.hasAttribute("data-copy-id")) navigator.clipboard?.writeText(i.id).then(() => { t.textContent = "Copied"; }, () => { t.textContent = "Couldn't copy"; });
  }, { signal });
}

const listNotes = (d) => [d.why, d.bounded && "Showing the newest 2,000 items.", d.unreadable && `${d.unreadable} item${d.unreadable === 1 ? "" : "s"} couldn't be read.`, ...(d.notices ?? [])].filter(Boolean);

// A health table's rows open their service, area or item (the name cell is also a real link for keyboards).
function rowLinks(el, ctx, signal) {
  el.addEventListener("click", (e) => { if (e.target.closest("a,button,summary")) return; const tr = e.target.closest("tr[data-href]"); if (tr) ctx.go(tr.dataset.href); }, { signal });
}

/** A mission, Calm or Live (live-work.mjs): today's page with its step board, each card carrying its requests as pieces; By agent, the
 *  Diagram in the board's place. Live re-reads its records when something in it happened, and a card that changed step glides there. */
function missionLevel(el, r, d, plan, ctx, signal, planQ) {
  const m = plan.mission, names = [m.id, m.recordedId].filter(Boolean).map(String);
  /** @type {any} */ let cur = plan, last = null;
  const paint = (/** @type {HTMLElement} */ body, /** @type {any} */ o) => {
    last = { body, o };
    // A past moment: each slice where the log puts it then (missionAt), never today's step; the present is today's records.
    const then = o.past ? missionAt({ id: m.id, recordedId: m.recordedId, project: r.project ?? m.project ?? "", slices: cur.slices }, o.requests).slices : cur.slices, shown = o.past ? { ...cur, slices: then, past: true } : cur;
    shown.lwPieces = (/** @type {any} */ sl) => piecesTpl(piecesOf(o.requests, { mission: names, slice: [sl.key, sl.id, ...(sl.aliases ?? [])].filter(Boolean), project: r.project }), { now: o.now });
    const one = [{ ...shown.mission, slices: shown.slices }], v = shownView(r, head.views);
    setPlaces(one, r.project ?? "");
    // Rows, Board (today's step board, the default), Diagram (only with recorded steps) or Agents, in the board's place; Live's slices
    // table is the feed (Calm keeps today's).
    shown.lwUnder = true;   // the sentence and the time bar go under the mission's title
    shown.lwVisual = v === "rows" ? rowsTpl({ missions: one, services: [], requests: o.requests, project: r.project ?? "", r, ctx, now: o.now })
      : v === "diagram" ? diagramTpl({ missions: one, requests: o.requests, project: r.project ?? "", ctx, now: o.now, r })
      : v === "agents" ? agentsTpl({ requests: o.requests, r, ctx, now: o.now, scope: new Set(names), missions: one, read: o.read }) : null;
    // Live: the slices table is the feed, beside the page on a wide window (live-work.css's one width), after it on a narrow one.
    shown.lwAside = o.live;
    if (!o.live) { missionMain(body, r, d, shown, ctx, signal); return; }
    const sp = splitOf(body);
    missionMain(sp.work, r, d, shown, ctx, signal);
    if (sp.side) render(html`<h3 class="h3s">${LW_WORDS.latest}</h3>${feedTpl({ rows: feedRows(one, r.project ?? ""), latest: latestOf(o.steps, o.now), live: true, ctx, project: r.project ?? "", key: body, now: o.now, compact: true, r, within: one })}`, sp.side);
  };
  const headOf = (/** @type {any} */ p) => ({ missionTitle: p.mission?.title ?? m.id, views: viewsOf(r, stepsRecorded([{ slices: p.slices }])) });
  const head = { at: 2, project: r.project ?? m.project ?? "", mission: m.id, ...headOf(plan) };
  // Live isn't redrawn by the shell (it keeps the feed's scroll): after the instant draw from the page cache, the plan (it carries the
  // mission's items) is read fresh once and with each reread, and painted in place with the heading and views it gives, unless a later
  // read was painted already.
  const freshPlan = newest(signal);
  let drawTop = () => {};
  const reread = () => freshPlan(() => ctx.api(`/api/places/work/plan?${new URLSearchParams(planQ)}`, { signal, fresh: true }).then((/** @type {any} */ p) => (p?.ok ? p : null)),
    (p) => { cur = p; Object.assign(head, headOf(p)); if (last) paint(last.body, last.o); drawTop(); });
  const run = runLevel(el, { r, ctx, signal, head, paint, scope: () => new Set(names), missions: () => [{ id: m.id, recordedId: m.recordedId, project: r.project ?? m.project ?? "", slices: cur.slices }], reread, onTop: (f) => { drawTop = f; } });
  if (isLive(r)) void reread();
  return run;
}
function missionMain(el, r, d, plan, ctx, signal) {
  const m = plan.mission, scope = JSON.stringify([r.project ?? "", r.mission]), asItems = itemsView.has(scope);
  // The items couldn't be read; or they were, but whether a waiting one is past its pickup deadline couldn't be checked (plan.stuckWhy).
  const why = (words) => (plan.itemsKnown ? plan.stuckWhy ? html`<p class="sub" role="note">${plan.stuckWhy}</p>` : "" : html`<p class="sub" role="note">${plan.itemsWhy || words}</p>`);
  // A service (its SPEC says workshape: service, or it carries a service record: owner/standby, POLICY or
  // RUNBOOK) opens on its health view.
  if (m.workshape === "service") { styles("/places/work/services.css"); draw(el, html`<div class="wl" style="max-width:1040px">${servicePage(plan, ctx)}${relatedWork(plan, ctx)}</div>`); rowLinks(el, ctx, signal); return; }
  // A space's own record makes its page ongoing and calm (no map switch, stage or proof counts).
  // A shipped release reads as what went out (its own ledger), not as live work.
  if (m.shape?.shape === "release" && m.shape.statusWords === "Shipped") { draw(el, html`<div class="wl" style="max-width:980px">${legacy(shippedPage(plan, ctx))}${relatedWork(plan, ctx)}</div>`); return; }
  // A release in progress: its record, its lifecycle when one is bound, and its slices as the map (no Items switch).
  if (m.shape?.shape === "release" && !m.ended) {
    // Its map takes the width the page has (a four-slice row needs 1,032px; the 980px frame cut the fourth box off at 1440px), and fits
    // again when the window changes.
    draw(el, html`<div class="wl" style="max-width:1180px">${legacy(releasePage(plan, ctx))}${why("The work couldn't be read, so item counts aren't shown.")}${relatedWork(plan, ctx)}</div>`);
    const fit = () => { if (el.isConnected) fitMissionMap(el); }; fit(); document.fonts?.ready.then(fit);
    fitOnResize(signal, fit);
    const css = /** @type {HTMLLinkElement | null} */ (document.querySelector('link[data-place-css="/places/work/work.css"]')); if (css && !css.sheet) css.addEventListener("load", fit, { once: true });
    return;
  }
  if (m.shape?.shape !== "release") {
    // A space, or a mission whose record names no shape: the calm page; the latter keeps its slices as the map.
    const kind = m.shape?.shape === "space" ? "space" : "mission";
    draw(el, html`<div class="wl" style="max-width:980px">${legacy(spacePage(plan, ctx, { table, items: plan.mission?.identityWhy ? [] : plan.items ?? d.items ?? [], kind }))}${why("The work couldn't be read, so item counts aren't shown.")}${relatedWork(plan, ctx)}</div>`);
    if (kind === "mission") { const fit = () => { if (el.isConnected) fitMissionMap(el); }; fit(); document.fonts?.ready.then(fit);
      const css = /** @type {HTMLLinkElement | null} */ (document.querySelector('link[data-place-css="/places/work/work.css"]')); if (css && !css.sheet) css.addEventListener("load", fit, { once: true }); }
    return;
  }
  draw(el, html`<div class="wl" style="max-width:980px">${[
    html`<div class="row sb"><div><span class="lab">${m.shape?.shape === "release" ? "Release" : "Mission"}</span><h2 class="t" style="margin-top:4px">${m.title ?? m.id}</h2>${legacy(missionIntent(m, ctx))}</div>${
      html`<div class="seg" role="group" aria-label="Show"><button type="button" data-mview="map" aria-pressed="${!asItems}">Map</button><button type="button" data-mview="items" aria-pressed="${asItems}">Items</button></div>`}</div>`,
    asItems ? html`${legacy(endedBanner(m.ended))}${why("The work couldn't be read.")}${plan.mission?.identityWhy ? "" : table(plan.items ?? d.items ?? [], ctx, { empty: pairedNow(ctx) ? "" : "Nothing here." })}`
      : html`${legacy(missionMap(plan, ctx))}${why("The work couldn't be read, so item counts aren't shown.")}`,
    relatedWork(plan, ctx)]}</div>`);
  if (!asItems) {
    const fit = () => { if (el.isConnected) fitMissionMap(el); };
    fit();
    const css = /** @type {HTMLLinkElement | null} */ (document.querySelector('link[data-place-css="/places/work/work.css"]'));
    if (css && !css.sheet) css.addEventListener("load", fit, { once: true });
    document.fonts?.ready.then(fit);
  }
  el.querySelectorAll("[data-mview]").forEach((b) => b.addEventListener("click", () => {
    b.dataset.mview === "items" ? itemsView.add(scope) : itemsView.delete(scope); ctx.go(location.pathname + location.search, { replace: true });
  }, { signal }));
}

/** The work under a slice OpenRig projects (the old table didn't show the work or how it's being done):
 *  the table In flight uses (what it is, its step and progress, who has it, when it moved), open work first by what needs a person
 *  (you, stuck, waiting, moving, not started), done work folded under it. Rows don't repeat this slice's own name. @param {any[]} items */
function sliceWorkTpl(items, ctx) {
  styles("/places/work/work-v2.css");
  const m = listModel(items.map((i) => ({ ...i, slice: null })));
  const rank = (/** @type {any} */ x) => (x.you ? 0 : x.stuck ? 1 : x.i.state === "blocked" ? 2 : x.i.state === "in-progress" ? 3 : 4);
  const open = m.shown.filter((x) => x.i.open).sort((a, b) => rank(a) - rank(b)), done = m.shown.filter((x) => !x.i.open);
  const t = (/** @type {any[]} */ rows) => tableTpl({ ...m, rows, shown: rows }, ctx, { me: ctx.me?.name ?? "" });
  if (!items.length) return pairedNow(ctx) ? "" : html`<p class="sub">No linked work recorded.</p>`;
  return html`<div class="wk-swork">${open.length ? t(open) : html`<p class="sub">${WKWORDS.sliceNothingOpen}</p>`}${done.length ? html`<details class="wk-done wk-sdone"><summary class="h3s">${WKWORDS.sliceDone(done.length)}</summary>${t(done)}</details>` : ""}</div>`;
}
function slicePageMain(el, r, d, plan, ctx) {
  const note = (t) => html`<p class="sub" role="note">${t}</p>`;
  const projected = isProjected(plan.slice);   // the slice page's own test (plan.mjs), so its header and its work table agree
  draw(el, html`<div class="wl" style="max-width:980px">${legacy(slicePage(plan, ctx))}${[
    // Whether a waiting item is past its pickup deadline couldn't be checked (the mission page says it the same way).
    plan.stuckWhy && !plan.slice.possibleOnly ? note(plan.stuckWhy) : "",
    // The table shows the same items the plan derived from (every binding, folder key or stable SPEC id), not a second query.
    plan.slice.possibleOnly ? note(plan.slice.itemsWhy)   // the anomaly rule: its work is possible, never assigned
      : Array.isArray(plan.slice.items) && projected ? html`${plan.itemsWhy ? note(plan.itemsWhy) : ""}${sliceWorkTpl(plan.slice.items, ctx)}`
      : Array.isArray(plan.slice.items) ? html`${plan.itemsWhy ? note(plan.itemsWhy) : ""}${table(plan.slice.items, ctx, { empty: pairedNow(ctx) ? "" : "No linked work recorded." })}`
      : d.ok === false ? html`<p class="muted">${d.why}</p>` : html`${listNotes(d).map(note)}${table(d.items ?? [], ctx, { empty: pairedNow(ctx) ? "" : "No linked work recorded." })}`,
    // No sentence under an empty table.
    plan.slice.items?.length && !projected ? html`<p class="sub" style="margin-top:8px">The items that do the work, and the decisions it needs from you.</p>` : "", relatedWork(plan, ctx)]}</div>`);
}

// The project's missions from its own folder, each a link to its map, so a planned
// mission with no work yet is reachable. '2 slices · 1 Building · 1 Not known'; 'No work yet'; 'Can't be read (<why>)'.
// The mission line: '2 slices · 1 Building · 1 Not known', proposals after the totals.
function missionLine(m) {
    // Proposals are outside the slice and stage totals; they're named after them.
    const chosen = m.slices.filter((s) => !s.proposed), proposed = m.slices.length - chosen.length;
    const tally = new Map(); for (const s of chosen) { const w = stageWords(s); tally.set(w, (tally.get(w) ?? 0) + 1); }
    // Unlabelled rows from before the guidance are history: a quiet count, never Not known for it.
    const older = chosen.reduce((n, s) => n + (s.unlabelled ?? 0), 0);
    return [`${chosen.length} slice${chosen.length === 1 ? "" : "s"}`, ...[...tally].map(([w, n]) => `${n} ${w}`), ...(proposed ? [`${proposed} proposed`] : []), ...(m.noWork ? ["No work yet"] : []), ...(older ? [olderUnlabelled(older)] : [])].join(" · ");
}
export function projectMissionsHtml(plan, project, ctx, lw = /** @type {any} */ (null)) {
  if (!plan) return "";
  // A project with no folder here (a tag-only project, or no Files roots) shows just its items, as before; only real doubt is said.
  // A project with no project folder says plainly what's missing (its items are in the views), never an empty page.
  if (plan.ok === false) return plan.notFound || plan.noRoots ? html`<p class="sub" role="note">This project has no project folder, so Studio can't show its missions and services. Its items are in the views.</p>`
    : plan.why ? html`<p class="sub" role="note">${plan.why}</p>` : "";
  if (!plan.missions?.length) return "";
  const line = (m) => (m.ok ? missionLine(m) : `Can't be read (${m.why})`);
  // Current missions first; ended ones (their own record) in a collapsed 'Closed (n)' group, each with the record's word.
  const li = (m, extra = /** @type {unknown} */ ("")) => html`<li><a class="lnk row" style="gap:5px" href="${ctx.href({ work: { mission: m.id, project } })}">${gi("mission")}${m.title ?? m.id}</a>${tourChip(m)}${m.ended ? html` <span class="chip">${endedWord(m.ended.word)}</span>` : html`<span class="sub">${line(m)}</span>`}${extra}</li>`;
  const list = (ms, row = (m) => li(m)) => keyed(ms, (m) => m.id, row);
  const live = plan.missions.filter((m) => !m.ended), ended = plan.missions.filter((m) => m.ended);
  // A project's Missions (today's release train and list) and its Services (the overview's health rows,
  // this project only). A service is its SPEC's workshape, or a legacy recorded space; everything else is a mission, as before.
  const services = live.filter((m) => m.workshape === "service"), missions = live.filter((m) => m.workshape !== "service");
  // Each mission's own record says release or space; anything else is Other missions.
  const releases = missions.filter((m) => m.shape?.shape === "release");
  const other = missions.filter((m) => m.shape?.shape !== "release");
  const closed = ended.length ? html`<details class="wk-more"><summary class="lnk">Closed (${ended.length})</summary><ul class="outl">${list(ended)}</ul></details>` : "";
  const svc = services.length ? html`<h3 class="h3s">Services</h3>${servicesTable(serviceRows(services.map((m) => ({ m, project })), ctx, { intent: false }))}` : "";
  // The project's work: Rows (the default), Board or Diagram, then its slices table, the live feed (five, then Show all).
  const v = lw ? shownView(lw.r, lw.views ?? viewsOf(lw.r)) : "rows", readable = (/** @type {any[]} */ ms) => ms.filter((m) => m.ok !== false);
  if (lw) setPlaces(readable(missions), project);
  // A mission whose records can't be read stays on the page, said as before Live ("Can't be read (why)"), with its open requests beside
  // it. The views draw only what they can read, and its requests aren't theirs to place, so none reads as "Not in a mission or service".
  // Agents takes every request: its own scope counts one outside the readable missions as Elsewhere, never as nothing.
  // The ids readable missions and services own (their id and recorded id): an unreadable mission that records one of them never takes its requests.
  const readableIds = [...missions, ...services].filter((m) => m.ok !== false).flatMap((m) => [m.id, m.recordedId]).filter(Boolean).map(String);
  const placed = lw ? placedOf(lw.requests, missions.filter((m) => m.ok === false), readableIds) : null;
  const visual = (/** @type {any[]} */ ms) => (v === "board" ? boardTpl({ missions: readable(ms), requests: placed, project, r: lw.r, ctx, now: lw.now, all: lw.all, end: lw.end })
    : v === "diagram" ? diagramTpl({ missions: readable(ms), requests: placed, project, ctx, now: lw.now, r: lw.r })
    : v === "agents" ? agentsTpl({ requests: lw.requests, r: lw.r, ctx, now: lw.now, scope: new Set(readable(ms).flatMap((m) => [m.id, m.recordedId].filter(Boolean).map(String))), missions: readable(ms), read: lw.read })
    : rowsTpl({ missions: readable(ms), services: [], requests: placed, project, r: lw.r, ctx, now: lw.now }));
  const unreadTpl = (/** @type {any[]} */ ms) => ((xs) => (xs.length ? html`<ul class="outl">${list(xs, (m) => li(m, piecesTpl(unreadPiecesOf(lw.requests, m, project, readableIds), { now: lw.now })))}</ul>` : ""))(ms.filter((m) => m.ok === false));
  const feed = (/** @type {any[]} */ ms) => html`<h3 class="h3s">${lw.live ? LW_WORDS.latest : "Slices"}</h3>${feedTpl({ rows: feedRows(readable(ms), project), latest: latestOf(lw.steps, lw.now), live: lw.live, ctx, project, cap: 5, key: lw.key, within: readable(ms),
    now: lw.now, more: lw.more?.(), onMore: lw.onMore, many: ms.length > 1, r: lw.r })}`;
  // Live: the feed goes beside the whole page (drawList); Calm: it follows the work here.
  const rows = (/** @type {any[]} */ ms) => (lw ? html`${visual(ms)}${unreadTpl(ms)}${lw.live ? "" : feed(ms)}` : html`<ul class="outl">${list(ms)}</ul>`);
  if (!releases.length) return html`${other.length ? html`<h3 class="h3s">Missions</h3>${rows(other)}` : ""}${svc}${closed}`;
  return html`${trainHtml(releases, project, ctx)}${other.length ? html`<h3 class="h3s">Other missions</h3>${lw ? rows(other) : html`<ul class="outl">${list(other, (m) => li(m, m.shape?.shape === "unknown" ? html` <span class="sub" style="display:inline">Recorded as “${m.shape.shapeRaw}”</span>` : ""))}</ul>`}` : ""}${svc}${closed}`;
}
// The release train: unique recorded orders in order, with an arrow between positions; a shared order is one position ('Same order recorded');
// releases without an order sit apart ('Order not recorded'), with no arrows. Ids sort within a position for a stable page only.
function trainHtml(releases, project, ctx) {
  if (!releases.length) return "";
  const byId = (a, b) => String(a.id).localeCompare(String(b.id));
  const orders = [...new Set(releases.filter((m) => m.shape.order !== null).map((m) => m.shape.order))].sort((a, b) => a - b);
  const lead = ctx.lead ? ctx.lead.split("@")[0] : null;
  const card = (m) => {
    const sh = m.shape, prop = sh.proposed;
    // A proposed release opens the lead's conversation about it ('proposed release: <title>') by its folder.
    const to = prop && ctx.lead ? (m.folder ? ctx.href({ agent: ctx.lead, folder: `${m.folder.root}:${m.folder.path}`, kind: "release", title: m.title ?? m.id }) : ctx.href({ agent: ctx.lead })) : ctx.href({ work: { mission: m.id, project } });
    const k = sh.statusWords === "Shipped" ? "ok" : sh.statusWords === "In progress" ? "hot" : "";
    const sub = prop ? html`<span class="sub">${`${sh.proposedBy ? `Proposed by ${sh.proposedBy}.` : "Proposed."}${m.intent ? ` ${m.intent}` : ""}`}</span>${m.open ? html`<span class="sub">${`Proposed, but ${m.open === 1 ? "1 item is" : `${m.open} items are`} open.`}</span>` : ""}<span class="sub">${lead ? `Ask ${lead} to plan this →` : "No lead is recorded, so there's no one to ask here."}</span>`
      : sh.statusWords === "Shipped" ? (sh.shippedOn ? html`<span class="sub">Shipped ${new Date(`${sh.shippedOn}T00:00:00Z`).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" })}</span>` : "")
      : m.ok ? html`<span class="sub">${missionLine(m)}</span>` : html`<span class="sub">Can't be read (${m.why})</span>`;
    return html`<a class="rel${prop ? " propd" : ""}${k === "hot" ? " now" : ""}" href="${to}"><b>${m.title ?? m.id}</b>${tourChip(m)}${!prop && sh.statusWords ? html`<span class="chip ${k}">${sh.statusWords}</span>` : ""}${sub}</a>`;
  };
  const arrow = html`<span class="relarw" aria-hidden="true">→</span>`;
  const pos = orders.map((o) => { const g = releases.filter((m) => m.shape.order === o).sort(byId);
    return g.length > 1 ? html`<span class="relgrp"><span class="lab">These share a place in the order</span><span class="reltrain">${g.map(card)}</span></span>` : card(g[0]); });
  const loose = releases.filter((m) => m.shape.order === null).sort(byId);
  return html`<h3 class="h3s">Releases</h3>${pos.length ? html`<div class="reltrain">${pos.map((x, n) => html`${n ? arrow : ""}${x}`)}</div>` : ""}${
    loose.length ? html`<p class="sub">Order not recorded</p><div class="reltrain">${loose.map(card)}</div>` : ""}${
    // The dashed sentence only when a dashed (proposed) release is on the train.
    html`<p class="sub">Releases run in order, each through the same steps, from plan to publish.${releases.some((m) => m.shape?.proposed) ? " A dashed one is proposed: nothing is planned until you ask." : ""}</p>`}`;
}

// 'Sent to network agents' : Item, State, Agent, Sent; each row opens the
// message in that agent's conversation (its one home). The 12 newest show their first line; older ones read 'Message to <agent> · <date>'.
const sentNetworkWaits = new WeakSet();
async function sentMain(el, ctx, signal, fresh = false) {
  styles("/places/work/sent.css");
  if (!sentNetworkWaits.has(signal) && globalThis.document?.addEventListener) {
    sentNetworkWaits.add(signal);
    document.addEventListener("studio-network", () => { sentMain(el, ctx, signal, true).catch(() => {}); }, { signal });
  }
  if (fresh) { sentRead(ctx, true); await ctx.refreshSidebar?.(); }
  const s = await sentRead(ctx); if (signal.aborted) return;
  const head = html`<div class="row sb"><div><span class="lab">View</span><h2 class="t" style="margin-top:4px">Sent to network agents</h2></div></div>`;
  if (!sentKnown(s)) {
    draw(el, html`<div class="wl" style="max-width:980px">${head}<p class="muted">Messages to network agents can't be loaded right now.</p><button class="btn ghost sm" type="button" id="sent-again">Check again</button></div>`);
    el.querySelector("#sent-again")?.addEventListener("click", () => sentMain(el, ctx, signal, true), { signal, once: true });
    return;
  }
  const rows = s.sent;
  const row = (q) => {
    const name = netName({ name: q.agentName, address: q.agentAddress }) || q.agentName || "a network agent";
    const title = q.summary ? (q.summaryTruncated === true ? clipAtWord(q.summary) : q.summary) : `Message to ${name}${q.at && when(q.at) !== "not stated" ? " · " + when(q.at) : ""}`;
    const href = q.agentId ? ctx.href({ agent: "net:" + q.agentId, tab: "conv", ref: q.id }) : "";
    const link = href ? html`<a href="${href}"><b style="font-weight:500">${title}</b></a>` : html`<b style="font-weight:500">${title}</b>`;
    // The whole row opens it, as the line under the table says (it used to be only the link's own text); the link stays the
    // keyboard path (rowLinks).
    // The agent it went to: its name, with its address (while the network lists it) in the tooltip.
    return html`<tr data-href=${href || nothing}><td>${link}<span class="sent-agent-phone">${appIcon(q.agentApp)}${nameWithAddress(name, q.agentAddress)}</span></td><td><span class="chip">${workState({ state: q.state, claimedAt: q.claimedAt, closureReason: q.closureReason, answer: q.answered ? "1" : "" }, q.agentApp)}</span></td>${
      html`<td class="hide-p"><span class="row" style="gap:8px;flex-wrap:nowrap">${appIcon(q.agentApp)}${nameWithAddress(name, q.agentAddress)}</span></td><td class="hide-p muted">${q.at ? when(q.at) : ""}</td>`}</tr>`;
  };
  // The hub out of reach: the line at the top of this section, with the last good read's time; nothing at the bottom.
  const outage = s.stale === true ? html`<p class="sub" role="status" data-net-outage>${NWORDS.asOf(String(s.why ?? ""), s.asOf ? hhmm(s.asOf) : "")}</p>` : "";
  // With other machines paired and nothing sent from here, no empty table that would read as the fleet's history.
  draw(el, html`<div class="wl" style="max-width:980px">${head}${[outage,
    !rows.length && pairedNow(ctx) ? "" : html`<div class="card tblw"><table class="tbl qtbl sent-network"><thead><tr><th>Item</th><th>State</th><th class="hide-p">Agent</th><th class="hide-p">Sent</th></tr></thead><tbody>${
    // 'bounded' means the 100 newest network items (sent AND received) filled the page, so older sent messages MAY
    // exist; it never proves them, and an empty page then doesn't prove an empty history.
    rows.length ? keyed(rows, (q) => q.id, row) : html`<tr><td colspan="4" class="muted">${s.bounded ? SENT_NONE_RECENT : "You haven't sent anything to a network agent yet."}</td></tr>`}</tbody></table></div>`,
    rows.length ? html`<p class="sub" style="margin-top:8px">Each row opens the message in that agent's conversation.</p>` : "",
    s.bounded && rows.length ? html`<p class="sub">${SENT_MAYBE_OLDER}</p>` : "",
    s.why && s.stale !== true ? html`<p class="sub" role="note">${s.why}</p>` : ""]}</div>`);
  if (!sentRowLinks.has(signal)) { sentRowLinks.add(signal); rowLinks(el, ctx, signal); }   // once per view, however often it redraws
}
const sentRowLinks = new WeakSet();

function relatedWork(plan, ctx) {
  const rows = plan.mayBeRelated ?? [];
  if (!rows.length) return "";
  // A projectless row carries a muted 'No project label' mark; the others carry nothing new.
  // 'Mission <id> · <state>', the 'No project label' chip, one optional line.
  const li = (i) => html`<li><a class="lnk" href="${ctx.href({ item: i.id })}">${i.title ? titleHtml(i.title) : "(no summary)"}</a>${i.noProject ? html` <span class="sub" style="display:inline">· no project label</span>` : ""}<span class="sub">${i.missions.map((m) => `Mission ${m}`).join(" · ")} · ${i.stateWords}</span></li>`;
  const ask = rows.some((i) => i.noProject) ? html`<p class="sub">Adding a project label lets Studio count these; earlier work can stay as it is.</p>` : "";
  // '<n> more' opens the rest (a native disclosure: keyboard and screen readers work), never a dead end.
  // Folded behind its count (an open list of a thousand unlabelled items ran to the page's end); one click opens it.
  return html`<details class="wk-related"><summary class="h3s">May be related (${rows.length})</summary>${ask}<ul class="outl">${keyed(rows.slice(0, 20), (i) => i.id, li)}</ul>${
    rows.length > 20 ? html`<details class="wk-more"><summary class="lnk">${rows.length - 20} more</summary><ul class="outl">${keyed(rows.slice(20), (i) => i.id, li)}</ul></details>` : ""}</details>`;
}

// The Work sidebar's project branch . `p` is the items' tags with counts
// (server tree()), used ONLY for counts; `listed` is the project's own missions read (the project page's). Nothing is drawn from raw tags
// (they can be proposed, and they show ids): until the read answers the project isn't drawn; a project with no folder (not found) is its
// name line only; a failed read draws nothing here (the sidebar says 'Projects can't be read right now.'). With the read: the project's
// recorded name, then its missions by title, releases in their recorded order, then spaces, then the rest, with ended ones in a collapsed
// 'Closed (n)' (as on the project page); counts are the open items tagged with the mission's recorded id or folder.
// Slices are listed where they have open items, by title, never a proposed one. Work outside a project's records stays in the views.
const projectMemo = new WeakMap();
// served: the host answers from its last good read at once and refreshes behind (a project's missions are many Core reads). The sidebar
// and the overviews draw that answer at once and then the current one (projectRefreshed); the library's opening reads current only.
const missionsUrl = (/** @type {string} */ id, /** @type {Record<string, string>} */ more = {}) => `/api/places/work/plan?${new URLSearchParams({ project: id, missions: "1", ...more })}`;
// A project on more than one paired machine is listed once per machine, by its key "<id>@<machine>", and
// named with its machine; the host reads that machine's copy for the key. recordedKeys: the projects answer's ids, a split one as its keys.
const machineOfKey = new Map(), titleOfKey = new Map();
/** @param {any} rec @returns {string[]} */
const recordedKeys = (rec) => {
  // Each project's recorded name from the projects answer, so it's named before its own read lands.
  for (const [k, t] of Object.entries(rec?.ok && rec.titles && typeof rec.titles === "object" ? rec.titles : {})) if (typeof t === "string" && t) titleOfKey.set(k, t);
  return recordedIds(rec);
};
/** @param {any} rec @returns {string[]} */
const recordedIds = (rec) => (rec?.ok && Array.isArray(rec.projects) ? rec.projects : []).filter((id) => typeof id === "string" && id).flatMap((id) => {
  const copies = rec.perMachine?.[id];
  if (!Array.isArray(copies) || copies.length < 2) return [id];
  return copies.filter((x) => typeof x?.key === "string" && x.key).map((x) => { machineOfKey.set(x.key, String(x.machine || x.key.slice(x.key.lastIndexOf("@") + 1))); return x.key; });
});
/** A project's name as Work shows it: its recorded title (else its id), with its machine when it's one of several copies.
 *  @param {string} key @param {unknown} title */
const projectBase = (/** @type {string} */ key, /** @type {unknown} */ title) => (typeof title === "string" && title) || titleOfKey.get(key) || titleOfKey.get(key.replace(/@[^@]*$/, "")) || key.replace(/@[^@]*$/, "") || key;
const projectLabel = (key, title) => { const base = projectBase(key, title), m = machineOfKey.get(key);
  return m ? `${base} · ${m}` : base; };
// A project's missions, asked bounded: the host answers within its wait ("still reading", 202, while a large project's first read goes on
// through a paired machine) and Work asks again, joining that same read, rather than one request the web front in front of a Studio cuts
// at 100 s (a large project on another machine can take minutes for its first read). At most MISSIONS_ASKS asks (about six minutes).
const MISSIONS_ASKS = 8;
/** @param {any} ctx @param {string} id @param {Record<string, string>} [more] @param {any} [init] */
async function askMissions(ctx, id, more = {}, init) {
  let q = /** @type {Record<string, string>} */ ({ ...more, bounded: "1" }), y = null;
  for (let i = 0; i < MISSIONS_ASKS; i++) {
    y = await ctx.api(missionsUrl(id, q), init);
    if (!y?.reading || init?.signal?.aborted) return y;
    q = { ...q, join: "1" };
  }
  return { ok: false, why: "This project's missions are taking too long to read." };
}
// One page's reads of a project, two at most: its served answer (s:, the last good one at once) and its current one (n:). The overview,
// the sidebar and the sidebar's refresh all share them, so a project is asked by one loop of bounded asks, not three side by side
// (one project could be asked dozens of times, each ask holding its request up to MISSIONS_WAIT_MS).
const projectMemoOf = (ctx) => { let m = projectMemo.get(ctx); if (!m) projectMemo.set(ctx, (m = new Map())); return m; };
const projectRead = (ctx, id, served = false) => { const m = projectMemoOf(ctx);
  const k = `${served ? "s" : "n"}:${id}`;
  // The current read is never a body the shell kept (fresh): the sidebar's refresh may settle on it as current.
  if (!m.has(k)) m.set(k, askMissions(ctx, id, served ? { served: "1" } : {}, served ? undefined : { fresh: true }).catch(() => null)); return m.get(k); };
// ctx.api never throws: a failed refresh comes back as { ok: false, status, why }, so anything but a project read well (or one now
// gone) counts as failed and keeps the served answer, never replacing it.
/** After a served answer (it carries servedAt): the current answer, the same read the overview waits on (the host joins its refresh);
 *  null when it fails. */
/** How long a settled current read is shared (the overview's and the sidebar's asks for one load); a later ask (a Live reread) reads
 *  again, and a failed read is dropped at once so the next ask retries. */
export let REFRESH_SHARE_MS = 5_000;
/** Tests: a shorter share window. @param {number} ms */
export const setRefreshShare = (ms) => { REFRESH_SHARE_MS = ms; };
export const projectRefreshed = (ctx, id) => { const m = projectMemoOf(ctx), k = `n:${id}`;
  if (!m.has(k)) {
    const q = askMissions(ctx, id, { served: "1", join: "1" }, { fresh: true }).catch(() => null); m.set(k, q);
    q.then((y) => { const drop = () => { if (m.get(k) === q) m.delete(k); };
      if (projectState(y) === "failed") drop(); else { const t = /** @type {any} */ (setTimeout(drop, REFRESH_SHARE_MS)); t?.unref?.(); } });
  }
  const p = m.get(k).then((y) => (projectState(y) === "failed" ? null : y));
  p.then((y) => { if (y) m.set(`s:${id}`, Promise.resolve(y)); }); return p; };
const projectState = (x) => (x?.ok === true && Array.isArray(x.missions)
  && x.missions.every((m) => typeof m?.id === "string" && m.id && (m.slices == null || (Array.isArray(m.slices) && m.slices.every((s) => typeof s?.key === "string" && s.key))))
  ? "ok" : x?.ok === false && (x.notFound || x.noRoots) ? "none" : "failed");
/** Plain Work opens the one recorded library, including while its first pass is empty. An unread or ambiguous inventory keeps the
 * usual view. Explicit views and paired machines never use this choice. @param {any} ctx @param {AbortSignal} signal */
async function openingLibrary(ctx, signal) {
  // The current list decides (a list kept from before a restart may miss a project added since); here it's this machine's own folders,
  // so the current read is quick.
  let rec = await projectsRead(ctx);
  if (rec?.servedAt && !signal.aborted) rec = await projectsRead(ctx, { join: true });
  if (signal.aborted || rec?.ok !== true || !Array.isArray(rec.projects) || rec.projects.length !== 1) return null;
  const id = rec.projects[0];
  if (typeof id !== "string" || !id) return null;
  const plan = await projectRead(ctx, id);
  return !signal.aborted && projectState(plan) === "ok" && plan.library ? id : null;
}
// The branch is drawn twice, once under Missions (the project's SDLC missions, as before) and once under
// Services (its services, each with its dot and open count; the selected service unfolds its areas). A project with both appears in both.
/** A mission's, service's or slice's title as the tree says it: the kind is the tree's glyph and section, so a SPEC heading's "Mission — " or
 *  "Service: " prefix (rig scope writes "# Mission — Getting started") isn't repeated ("⚑Mission — Getting started"). */
export const bareTitle = (/** @type {unknown} */ t) => (typeof t === "string" ? t.replace(/^(?:Mission|Service|Slice)\s*(?:—|–|:)\s*/i, "") || t : t);
// The tree folds as Agents' does (the kit's tree.mjs): a project's row opens and closes its missions and services, a mission's its slices,
// a service's its areas. A row's default: the page's own project and mission are always open; otherwise a project is open while it holds
// FOLD_AT missions and services or fewer, a mission while it lists FOLD_AT slices or fewer, a service only while it's the page's.
const FOLD_AT = 6;
/** A folder's place, as the key the person's own open or closed choice is kept by: its machine and its path. A paired machine's folders
 *  are read as "m:<machine>:<folder>"; this machine's by their own root. Never a name: two machines can each hold a project of one name.
 *  up = 2 is a mission folder's project (<project>/missions/<mission>). "" when the folder isn't known (the row isn't remembered).
 *  @param {any} f the read's { root, path } @param {number} [up] */
export const placeKey = (f, up = 0) => {
  if (!f || typeof f.root !== "string" || !f.root || typeof f.path !== "string") return "";
  const m = /^m:([^:]+):(.+)$/.exec(f.root), segs = f.path.split("/").filter(Boolean);
  if (up && (segs.length < up || segs[segs.length - up] !== "missions")) return "";
  return `${m ? m[1] : "here"}|${m ? m[2] : f.root}/${segs.slice(0, segs.length - up).join("/")}`;
};
// The rows the person opened or closed, kept per workspace in THIS browser (localStorage, as Agents keeps its tree), else the tab's store,
// and this page's memory so a redraw keeps a choice when storage is off. Every read and write may throw; the tree draws without them.
const treeOpenKey = (/** @type {any} */ ctx) => `studio:${(ctx?.workspaceKey ?? ctx?.workspace) || "-"}:work:tree.open`;
const openMem = new Map();
const asMap = (/** @type {unknown} */ o) => (o && typeof o === "object" && !Array.isArray(o) ? /** @type {Record<string, boolean>} */ (o) : null);
/** @param {any} ctx @returns {Record<string, boolean>} */
export function keptOpen(ctx) {
  const k = treeOpenKey(ctx); let o = null;
  try { const v = globalThis.localStorage?.getItem(k); if (v != null) o = asMap(JSON.parse(v)); } catch { o = null; }
  if (!o) try { o = asMap(ctx?.store?.get?.("tree.open", null)); } catch { o = null; }
  return { ...(o ?? {}), ...(openMem.get(k) ?? {}) };
}
/** @param {any} ctx @param {string} key @param {boolean} open */
export function keepOpen(ctx, key, open) {
  const k = treeOpenKey(ctx), o = { ...keptOpen(ctx), [key]: !!open };
  openMem.set(k, { ...(openMem.get(k) ?? {}), [key]: !!open });
  try { globalThis.localStorage?.setItem(k, JSON.stringify(o)); } catch { /* storage off: the tab's store, then this page */ }
  try { ctx?.store?.set?.("tree.open", o); } catch { /* the same */ }
}
/** Tests: forget this page's memory of the person's choices, as a reload does. */
export const _forgetOpen = () => openMem.clear();
/** A row's disclosure: undefined draws none (a top row with nothing under it), null the kit's spacer (a leaf under rows that open, so names
 *  line up), else the kit's toggle naming its group. @param {{ open: boolean, controls: string, key?: string, label: string } | null | undefined} t */
const toggleTpl = (t, lead = "") => {
  const ic = lead ? html`<span class="wk-ic" data-ic=${lead} aria-hidden="true">${LEAD[lead] ?? ""}</span>` : nothing;
  if (t === undefined) return lead ? html`<span class="wk-lead">${ic}</span>` : nothing;
  if (t === null) return html`<span class="or-tree-spacer wk-lead">${ic}</span>`;
  return html`<button class=${lead ? "or-tree-toggle wk-lead wk-ict" : "or-tree-toggle wk-lead"} type="button" data-key=${t.key || nothing} aria-expanded=${String(t.open)} aria-controls=${t.controls} aria-label=${t.label}>${ic}</button>`;
};
// "What's a mission?" (the teaching line): open under MISSIONS on this browser's first look, then behind the heading's ?. Kept for the
// page's life so a background redraw never folds it while the person reads it.
let teachMem = /** @type {boolean | null} */ (null);
const teachShown = () => (teachMem ??= teachMissionsOpen());
/** Tests: forget the teaching line's state, as a reload does. */
export const _forgetTeach = () => { teachMem = null; };
/** The MISSIONS head's ?: opens and closes the line under it; the choice holds through redraws (teachMem). @param {any} e */
const onHelp = (e) => {
  e.preventDefault(); teachMem = !teachShown();
  const b = e.currentTarget; b?.setAttribute?.("aria-expanded", String(teachMem));
  const line = b?.closest?.("nav")?.querySelector?.("#wk-teachline"); if (line) line.hidden = !teachMem;
};
/** The sidebar's first look while its first read is on the way: the tree's own shape, shimmering; its words for a screen reader; the kit's
 *  "Still waiting" line if it takes long (WAIT.longMs). */
const skeleton = () => html`<div class="wk-skel" role="status" aria-live="polite"><span class="vh">Reading the work…</span>${
  [[0, 62], [1, 78], [1, 54], [1, 70], [0, 48], [1, 66], [1, 58]].map(([l, w]) => html`<i data-level=${l} style=${`--w:${w}%`}></i>`)}<span class="or-wait-long">${WAIT_WORDS.long}</span></div>`;
/** The tree's lead column: one glyph per kind, the flag a mission, the pie a slice (a service's areas too), the loop a service;
 *  "warn" a row that couldn't be read; "spin" a project still being read. */
const LEAD = { mission: "⚑", slice: "◔", service: "↻", warn: "!", spin: "" };
/** A slice's recorded title as the tree says it: "Slice 02 — The first iPad try" reads "02 The first iPad try", its number quiet. */
const sliceTitle = (/** @type {unknown} */ t) => { const m = typeof t === "string" ? /^Slice\s+(\d+[a-z]?)\s*(?:—|–|:|-)\s*(.+)$/i.exec(t) : null;
  return m ? html`<span class="wk-num">${m[1]}</span>${m[2]}` : t; };
const groupTpl = (/** @type {string} */ id, /** @type {boolean} */ open, /** @type {unknown} */ rows) => html`<div class="or-tree-group" id=${id} ?hidden=${!open}>${rows}</div>`;
/** @param {any} p @param {any} listed @param {any} a @param {any} [r] @param {{ solo?: boolean, open?: Record<string, boolean>, gid?: () => string, asOf?: string }} [o] */
function projectTreeHtml(p, listed, a, r = {}, { solo = false, open = {}, gid = () => "", asOf = "" } = {}) {
  const none = { missions: "", services: "", nMissions: 0, nServices: 0 };
  if (!p.id || !listed) return none;
  const P = { project: p.id }, state = projectState(listed);
  // A project that couldn't be read says so on its own row, never as a paragraph at the sidebar's foot.
  // Its reason under it when the host gave one: the row says what to fix, not only that it failed.
  // A copy on one of several machines (call A): the sidebar's label truncates, so the machine is said in the reason line, never only in
  // the name (two "Computer 1 (…)" copies read the same).
  if (state === "failed") { const u = unreadWhy(listed), mach = machineOfKey.get(p.id), why = mach ? (u.why ? `On ${mach}: ${u.why}` : `On ${mach}`) : u.why;
    return { ...none, missions: html`${a(P, "project", p.id, html`<b>${projectBase(p.id)}</b>`, "", "tn", html`<span class="or-tree-meta">${WKWORDS.cantRead}</span>`, { lead: "warn" })}${
      why ? html`<p class="wk-rowwhy" title=${[why, ...u.places].join("\n")}>${why}</p>` : ""}` }; }
  const titled = state === "ok" && typeof listed.title === "string" && listed.title;
  const name = html`<b>${projectBase(p.id, titled)}</b>`, label = projectLabel(p.id, titled), mach = machineOfKey.get(p.id);
  // Its missions shown as of an earlier read (its refresh failed): the time on its row; the whole sentence in its title. A copy on one of
  // several machines names its machine in the row's meta (which never truncates), its whole label in the title.
  const stale = asOf ? html`<span class="or-tree-meta wk-stale" data-project-asof title=${WKWORDS.projectAsOf(label, asOf)}>${asOf}</span>`
    : mach ? html`<span class="or-tree-meta" title=${label}>${mach}</span>` : "";
  // A mission's one-glance health beside its name: stuck first, then waiting on a person (the host's mission health, when it sends it).
  const health = (/** @type {any} */ m) => { const h = m?.health; if (!h || typeof h !== "object") return "";
    return h.stuck ? html`<span class="dot bad" title=${WKWORDS.healthStuck(h.stuck)}></span>` : h.needsYou ? html`<span class="dot hot" title=${WKWORDS.healthNeeds(h.needsYou)}></span>` : ""; };
  // The only project, read, with no name of its own (an install's default project): no row with its id; its missions sit under the section's
  // head, which opens the same overview (no internal ids on a buyer's screens). A named one, one of several, or one with no
  // project folder (state "none": its name line is the only way to its page, which says why) keeps its row.
  const quiet = solo && !titled && state === "ok";
  // A name in the items' tags with no project folder: nothing to show under it, so it isn't listed unless open work
  // carries it, and then it says it was never set up. Its work is still in the views.
  if (state === "none") return p.count ? { ...none, missions: a(P, "project", p.id, name, "", "tn", html`<span class="or-tree-meta" title=${WKWORDS.notSetUpWhy(p.id)}>${WKWORDS.notSetUp}</span>`) } : none;
  const isOpen = (/** @type {string} */ key, /** @type {boolean} */ dflt) => (key && key in open ? !!open[key] : dflt);
  // A mission's slices as the tree lists them: one canonical entry per recorded slice, counting the open work tagged with ANY of its
  // recorded addresses (folder, SPEC id, the manifest's alias).
  const tagsOf = (lm) => p.missions.filter((m) => m.id && (m.id === lm.recordedId || m.id === lm.id));
  const slicesOf = (lm) => {
    // Only slices the mission's own records name, never a proposed one. Each recorded
    // address (folder, SPEC id, alias) maps to its one slice; an address two slices share joins neither (the existing ambiguity rule).
    const canon = new Map(), shared = new Set();
    for (const s of lm.slices ?? []) for (const x of new Set([s.key, s.id, ...(Array.isArray(s.aliases) ? s.aliases : [])].filter((v) => typeof v === "string" && v))) {
      if (canon.has(x) && canon.get(x) !== s) shared.add(x); else canon.set(x, s); }
    for (const x of shared) canon.delete(x);
    // Every recorded slice is listed, in the mission's own order, with nothing open as much as with work open (a mission's
    // slices show under it as a service's areas do); the open work tagged to each is its count.
    const agg = new Map((lm.slices ?? []).filter((s) => !s.proposed).map((s) => [s, { s, count: 0 }]));
    for (const t of tagsOf(lm).flatMap((x) => x.slices)) { const s = canon.get(t.id); if (!s || s.proposed) continue;
      const e = agg.get(s) ?? { s, count: 0 }; e.count += t.count; agg.set(s, e); }
    return [...agg.values()];
  };
  // The page's own mission (a slice's page may name only its slice), and so the page's own project.
  const slicesMemo = new Map(), listedSlices = (lm) => { if (!slicesMemo.has(lm)) slicesMemo.set(lm, slicesOf(lm)); return slicesMemo.get(lm); };
  const curMission = (lm) => (r.mission ? r.mission === lm.id && (!r.project || r.project === p.id)
    : !!r.slice && (!r.project || r.project === p.id) && listedSlices(lm).some(({ s }) => (s.id ?? s.key) === r.slice));
  // A mission whose own read failed isn't drawn under its folder name; the sidebar says the Projects can't be read.
  const readable = listed.missions.filter((m) => m.ok !== false);
  const hereProject = r.project === p.id || (!r.project && readable.some(curMission));
  // A slice's one-glance state beside its name ("stuck or dropped?"): stuck in the danger tone, waiting on a person in
  // amber, and "No one on this" (it moved, then went quiet) as a hollow dot; the words in its title, the same as the overview's (whereWords).
  const sliceDot = (/** @type {any} */ s) => { const r = s.run; if (!r) return "";
    return r.stuck ? html`<span class="dot bad" title=${WKWORDS.healthStuck(r.stuck)}></span>` : r.needsYou ? html`<span class="dot hot" title=${WKWORDS.healthNeeds(r.needsYou)}></span>`
      : r.noOne ? html`<span class="dot off" title=${WKWORDS.noOne}></span>` : ""; };
  const sliceRow = (/** @type {string} */ m, /** @type {any} */ { s, count }) => { const v = s.id ?? s.key;
    return a({ ...P, mission: m, slice: v, ...(s.id ? {} : { folder: true }) }, "slice", v, html`<span class="nm">${sliceTitle(s.title ?? v)}</span>${sliceDot(s)}`, count || "", "tn i2", "", { toggle: null, lead: "slice" }); };
  // Done and closed slices (proven, or their SPEC's status says done or closed) fold under the live ones, one click away.
  const finished = (/** @type {any} */ s) => { const w = whereWords(s); return w === "Proven" || /^(done|shipped)$/i.test(w) || /done|ship|close/i.test(String(s.scope?.status ?? "")); };
  const sliceLinks = (m, entries, loose = 0) => { const live = entries.filter(({ s }) => !finished(s)), done = entries.filter(({ s }) => finished(s));
    return html`${keyed(live, ({ s }) => s.id ?? s.key, (e) => sliceRow(m, e))}${
      loose ? a({ ...P, mission: m }, "loose", m, html`<span class="wk-quietw">${WKWORDS.notInSliceN(loose)}</span>`, "", "tn i2", "", { toggle: null, lead: "warn" }) : ""}${
      done.length ? html`<details class="or-tree-fold tclosed wk-done"><summary class="or-tree-row wk-treesum" data-level="2"><span class="or-tree-label">${WKWORDS.doneN(done.length)}</span></summary>${keyed(done, ({ s }) => s.id ?? s.key, (e) => sliceRow(m, e))}</details>` : ""}`; };
  const one = (lm) => {
    const count = tagsOf(lm).reduce((n, x) => n + x.count, 0) || "", entries = listedSlices(lm), title = bareTitle(lm.title) ?? lm.id;
    const inner = html`<span class="nm">${title}</span>${health(lm)}`;   // its dot beside its name, as a slice's and a service's; its count stays
    if (!entries.length) return a({ ...P, mission: lm.id }, "mission", lm.id, inner, count, "tn i1", "", { toggle: null, lead: "mission" });
    // Open by default while it has open work (its slices are where that work is) or is the page's; a quiet mission keeps its slices folded.
    const g = gid(), on = curMission(lm) || isOpen(placeKey(lm.folder), !!count && entries.length <= FOLD_AT);
    return html`${a({ ...P, mission: lm.id }, "mission", lm.id, inner, count, "tn i1", "", { toggle: { open: on, controls: g, key: placeKey(lm.folder), label: String(title) }, lead: "mission" })}${
      groupTpl(g, on, sliceLinks(lm.id, entries, lm.notInSlice || 0))}`;
  };
  const isSvc = (m) => m.workshape === "service";
  const live = readable.filter((m) => !m.ended && !isSvc(m)), ended = readable.filter((m) => m.ended && !isSvc(m));
  const order = (m) => (m.shape?.shape === "release" ? 0 : 2);
  const byTrain = (x, y) => order(x) - order(y) || (order(x) === 0 ? (x.shape.order ?? Infinity) - (y.shape.order ?? Infinity) : 0) || String(x.title ?? x.id).localeCompare(String(y.title ?? y.id));
  const unreadable = listed.missions.length - readable.length;
  const body = html`${keyed(live.sort(byTrain), (m) => m.id, one)}${unreadable ? a(P, "unread", p.id, html`<span class="wk-quietw">${WKWORDS.missionsUnread(unreadable)}</span>`, "", "tn i1", "", { toggle: null, lead: "warn" }) : ""}`;
  const closed = ended.length ? html`<details class="or-tree-fold tclosed"><summary class="or-tree-row wk-treesum" data-level="1">Closed (${ended.length})</summary>${keyed(ended, (m) => m.id, one)}</details>` : "";
  const byTitle = (x, y) => String(x.title ?? x.id).localeCompare(String(y.title ?? y.id));
  const svcs = readable.filter((m) => isSvc(m) && !m.ended), liveSvc = svcs.filter((m) => m.service?.status !== "retired").sort(byTitle), retired = svcs.filter((m) => m.service?.status === "retired").sort(byTitle);
  const svcLink = (m) => { const h = m.service, open = h?.known !== false && h?.open ? String(h.open) : "", title = bareTitle(m.title) ?? m.id;
    const areas = (m.slices ?? []).filter((x) => !x.proposed), inner = html`<span class="nm">${title}</span>${flagDot(h)}`;
    if (!areas.length) return a({ ...P, mission: m.id }, "mission", m.id, inner, open, "tn i1", "", { toggle: null, lead: "service" });
    // A service's areas, each with its open count: open on the service's own page (or one of its areas), else as the person left them.
    const g = gid(), on = r.mission === m.id || isOpen(placeKey(m.folder), false);
    return html`${a({ ...P, mission: m.id }, "mission", m.id, inner, open, "tn i1", "", { toggle: { open: on, controls: g, key: placeKey(m.folder), label: String(title) }, lead: "service" })}${
      groupTpl(g, on, keyed(areas, (x) => x.id ?? x.key, (x) => { const v = x.id ?? x.key, ar = x.area;
        return a({ ...P, mission: m.id, slice: v, ...(x.id ? {} : { folder: true }) }, "slice", v, html`<span class="nm">${sliceTitle(x.title ?? v)}</span>${flagDot(ar)}`, ar?.known !== false && ar?.open ? String(ar.open) : "", "tn i2", "", { toggle: null, lead: "slice" }); }))}`;
  };
  // The project's row opens and closes what's under it in each section; both rows are one choice (one key), kept by the project's folder.
  const pKey = placeKey(readable.find((m) => m.folder)?.folder, 2);
  const pOn = hereProject || isOpen(pKey, live.length + liveSvc.length <= FOLD_AT);
  const branch = (/** @type {string} */ cls, /** @type {unknown} */ count, /** @type {unknown} */ rows, has = true) => {
    if (quiet) return rows;
    if (!has) return a(P, "project", p.id, name, count, cls, stale);
    const g = gid();
    return html`${a(P, "project", p.id, name, count, cls, stale, { toggle: { open: pOn, controls: g, key: pKey, label } })}${groupTpl(g, pOn, rows)}`;
  };
  const services = liveSvc.length || retired.length ? branch("tn pj", "", html`${keyed(liveSvc, (m) => m.id, svcLink)}${
    retired.length ? html`<details class="or-tree-fold tclosed"><summary class="or-tree-row wk-treesum" data-level="1">Retired (${retired.length})</summary>${keyed(retired, (m) => m.id, svcLink)}</details>` : ""}`) : "";
  // A project that reads but records nothing yet (no missions, no services): no bold name with nothing under it.
  // It's listed only while it's the page's own or open work carries its name, and then it says so.
  if (!live.length && !ended.length && !unreadable && !svcs.length)
    return hereProject || p.count ? { ...none, missions: a(P, "project", p.id, name, "", "tn", html`<span class="or-tree-meta">${WKWORDS.nothingYet}</span>`) } : none;
  // A project with only services still lists its name under Missions only when it has missions; its page is one click from either.
  return { missions: live.length || ended.length || unreadable || !svcs.length ? branch("tn", p.count || "", html`${body}${closed}`, !!(live.length || ended.length || unreadable)) : "", services, nMissions: live.length, nServices: liveSvc.length };
}

/** What the overview is still reading: one or two projects by name, more as a count (many names would run lines above the page).
 *  @param {string[]} names */
export const stillReading = (names) => (names.length > 2 ? `${names.length} projects` : names.join(" and "));
// Every project's own read (the sidebar's, memoised per page), grouped into Services or Missions.
/** How long the overview waits for every project before drawing the ones read so far. */
export let OVERVIEW_FIRST_MS = 6_000;
/** Tests: a shorter first wait. @param {number} ms */
export const setOverviewFirst = (ms) => { OVERVIEW_FIRST_MS = ms; };
async function overviewMain(el, k, ctx, signal, r = /** @type {any} */ ({})) {
  styles("/places/work/work.css"); styles("/places/work/services.css");
  // The tree and the recorded projects are independent reads; ask both at once. The tree's projects start reading as soon as it's in; the
  // recorded projects join when their scan lands, which reads every machine's folders and takes most of a minute cold, with nothing
  // drawn until then.
  const recP = projectsRead(ctx);
  const d = await tree(ctx).catch(() => null); if (signal.aborted) return;
  const ids = new Set((d?.tree?.projects ?? []).map((p) => p.id).filter(Boolean));
  let listing = true;
  // Each project's read lands on its own; the page draws once the first ones are in (or after OVERVIEW_FIRST_MS) and again as each of the
  // rest lands, saying which are still being read. Waiting for every project would let one slow cold read on another machine keep the
  // whole overview blank.
  // A project with a served answer (its last good one, kept by the host) is drawn from it at once and counts as updating until its
  // current read lands, so a project whose read takes minutes through a paired machine shows meanwhile.
  let ordered = [...ids].sort();
  const got = new Map(), updating = new Set(), kept = /** @type {Map<string, string>} */ (new Map());
  const card = (m, project) => { const sh = m.shape ?? {}, kk = sh.statusWords === "Shipped" ? "ok" : sh.statusWords === "In progress" ? "hot" : "";
    return html`<a class="rel" href="${ctx.href({ work: { mission: m.id, project } })}"><b>${m.title ?? m.id}</b>${tourChip(m)}${sh.shape === "release" && sh.statusWords ? html`<span class="chip ${kk}">${sh.statusWords}</span>` : ""}<span class="sub">${m.ok ? missionLine(m) : `Can't be read (${m.why})`}</span></a>`; };
  const paint = () => {
    if (signal.aborted) return;
    let failed = false; const groups = [], unread = /** @type {{ id: string, why: string, places: string[] }[]} */ ([]);
    for (const id of ordered) {
      if (!got.has(id)) continue;
      const x = got.get(id), st = projectState(x);
      if (st === "failed" || (st === "ok" && x.missions.some((/** @type {any} */ m) => m.ok === false))) failed = true;
      if (st === "failed") { const u = unreadWhy(x); if (u.why) unread.push({ id: projectLabel(id), ...u }); }
      if (st !== "ok") continue;
      const ok = x.missions.filter((/** @type {any} */ m) => m.ok !== false);
      groups.push({ project: id, title: projectLabel(id, x.title), missions: ok.filter((/** @type {any} */ m) => m.workshape !== "service"), services: ok.filter((/** @type {any} */ m) => m.workshape === "service" && !m.ended) });
    }
    groups.sort((a, b) => String(a.title).localeCompare(String(b.title)));
    const pending = ordered.filter((id) => !got.has(id)).map((id) => projectLabel(id));
    const behind = ordered.filter((id) => got.has(id) && updating.has(id)).map((id) => projectLabel(id));
    // Plain words, never the kit's waiting mark: the page redraws as each project lands, and the mark's words appear only after a CSS delay
    // that each redraw restarts, so with several machines only its dots were ever seen.
    const still = pending.length ? html`<p class="sub wk-still" role="status" data-overview-reading title=${pending.join(", ")}>Still reading ${stillReading(pending)}…</p>`
      : listing ? html`<p class="sub wk-still" role="status" data-overview-listing>Finding this Studio's other projects…</p>`
      : behind.length ? html`<p class="sub wk-still" role="status" data-overview-updating title=${behind.join(", ")}>Updating ${stillReading(behind)}…</p>`
      : kept.size ? html`<p class="sub wk-still" role="status" data-overview-kept>${stillReading(ordered.filter((id) => kept.has(id)).map((id) => projectLabel(id)))}: shown as read at ${hhmm(String([...kept.values()].sort()[0]))}; this update couldn't be read.</p>` : "";
    // Nothing read yet and the project list still being found: only the line, never an empty overview that reads as "no projects".
    if (listing && !groups.length && !unread.length) { draw(lw?.body ?? el, html`${still}`); return; }
    // All work, Calm or Live (live-work.mjs): the Missions table, each mission's open requests as pieces.
    const moving = lw ? (/** @type {any} */ m) => piecesTpl(piecesOf(lw.requests, { mission: [m.id, m.recordedId].filter(Boolean), project: m.project }).concat(
      (m.slices ?? []).flatMap((/** @type {any} */ s) => piecesOf(lw.requests, { mission: [m.id, m.recordedId].filter(Boolean), slice: [s.key, s.id].filter(Boolean), project: m.project }))).filter((q) => q.st !== "done" && !onHold(q, lw.now)), { now: lw.now }) : null;
    allMissions = k === "workspace" ? groups.flatMap((g) => g.missions.map((/** @type {any} */ m) => ({ ...m, project: m.project ?? g.project }))) : [];
    // A past moment: every slice where the log puts it then (missionAt); the present is today's records.
    if (k === "workspace" && lw?.past) for (const g of groups) g.missions = g.missions.map((/** @type {any} */ m) => missionAt({ ...m, project: m.project ?? g.project }, lw.requests));
    if (k === "workspace") setPlaces(groups.flatMap((g) => g.missions.map((/** @type {any} */ m) => ({ ...m, project: m.project ?? g.project }))));
    const wsView = shownView(r, ["work", "agents"]);
    const body = k === "workspace" && lw ? html`<h2 class="t lw-wst">${hereName(ctx)}</h2><div data-lw-under></div>${besideTpl(wsView === "agents" ? agentsTpl({ requests: lw.requests, r, ctx, now: lw.now, missions: groups.flatMap((g) => [...g.missions, ...g.services].map((/** @type {any} */ m) => ({ ...m, project: m.project ?? g.project }))) , read: lw.read }) : workspaceTpl({ groups, requests: lw.requests, r, ctx, now: lw.now, all: lw.all, end: lw.end }),
        feedTpl({ rows: feedRows(groups.flatMap((g) => g.missions.filter((/** @type {any} */ m) => !m.ended).map((/** @type {any} */ m) => ({ ...m, project: m.project ?? g.project })))), latest: latestOf(lw.steps, lw.now), live: lw.live, ctx, cap: 8, key: el, now: lw.now,
          more: wsMore, onMore: () => { wsMore = !wsMore; paint(); }, many: true, compact: true, r, within: groups.flatMap((g) => [...g.missions, ...g.services]), everywhere: true }))}`
      : k === "services" ? servicesOverview(groups.filter((g) => g.services.length), ctx, { failed, unread }) : k === "missions" && lw?.past ? html`${missionsOverview(groups, ctx, card, { failed, unread, moving, at: (/** @type {any} */ m) => missionRowAt(m, lw.requests) })}${
        notYetTpl(groups.flatMap((g) => g.missions.filter((/** @type {any} */ m) => !m.ended).map((/** @type {any} */ m) => missionAt({ ...m, project: m.project ?? g.project }, lw.requests))))}`
      : missionsOverview(groups, ctx, card, { failed, unread, moving });
    draw(lw?.body ?? el, html`${still}${body}`);
  };
  /** @type {any} */ let lw = null, shown = false, wsMore = false, allMissions = /** @type {any[]} */ ([]);
  if (k === "missions" || k === "workspace") void runLevel(el, { r, ctx, signal, head: { at: 0 }, missions: () => allMissions, paint: (body, o) => { lw = { body, ...o }; if (shown) paint(); },
    // A current read clears that project's "couldn't be read" line; a failed one leaves it.
    reread: async () => { await Promise.all(ordered.map((id) => projectRefreshed(ctx, id).then((x) => { if (x) { got.set(id, x); kept.delete(id); } }))); paint(); } });
  // Its served answer first (the sidebar's same read): with a servedAt it's the last good answer, drawn while the current read (the
  // sidebar's same refresh) goes on and then replaced by it; a current read that fails keeps it. Without one it's already current. One
  // read of each project at a time, never two loops beside each other.
  const live = (/** @type {string} */ id) => ordered.includes(id);   // a project dropped from the list (split per machine) is never drawn
  const readOne = (/** @type {string} */ id) => projectRead(ctx, id, true).then((x) => {
    if (!live(id)) return;
    got.set(id, x);
    if (!x?.servedAt || projectState(x) !== "ok") { if (shown) paint(); return; }
    updating.add(id); if (shown) paint();
    return projectRefreshed(ctx, id).then((y) => { if (!live(id)) return; if (y) got.set(id, y); else kept.set(id, x.servedAt); updating.delete(id); if (shown) paint(); });
  });
  const reads = ordered.map(readOne);
  // The recorded projects, when their scan lands: each new one starts reading; one listed per machine replaces its single id.
  // A served list's projects the tree didn't name (servedOnly) leave once the current list (read in full: no machine unread, the scan not
  // incomplete) doesn't name them.
  const fromTree = new Set(ids), servedOnly = new Set();
  const listed = projectsThen(ctx, (rec) => {
    listing = false; if (signal.aborted) return;
    const keys = recordedKeys(rec), next = new Set(ordered);
    if (rec?.servedAt) { for (const id of keys) if (!fromTree.has(id) && !next.has(id)) servedOnly.add(id); }
    else if (rec?.ok && !rec.machinesUnread?.length && !rec.incomplete) { const now = new Set(keys); for (const id of servedOnly) if (!now.has(id)) next.delete(id); servedOnly.clear(); }
    for (const id of keys) next.add(id);
    for (const [id, copies] of Object.entries(rec?.ok ? rec.perMachine ?? {} : {})) if (Array.isArray(copies) && copies.length > 1) next.delete(id);   // listed per machine instead
    const added = [...next].filter((id) => !ordered.includes(id));
    ordered = [...next].sort();
    for (const id of [...got.keys()]) if (!next.has(id)) { got.delete(id); updating.delete(id); kept.delete(id); }
    if (shown) paint();
    return Promise.all(added.map(readOne));
  }, recP);
  let timer; await Promise.race([Promise.all(reads), new Promise((r) => { timer = setTimeout(r, OVERVIEW_FIRST_MS); })]); clearTimeout(timer); if (signal.aborted) return;
  shown = true; paint();
  rowLinks(el, ctx, signal);
  await Promise.all([...reads, listed]); paint();
}

export default /** @satisfies {import("../../types").Place} */ ({
  id: "work", label: "Work", glyph: "work", order: 30, sideButton: "Views",
  // The one drawer: a decision opens beside any page with ctx.peek({ kind: "decision", ref: <id> }) (Files has 'file'); a library line's
  // Code session with { kind: "session", ref: "<session file>#<byte offset>" }.
  // Live's readings (live-sidebar.mjs): a slice's (who asked whom) and an agent's (now, waiting, when it worked, earlier), linking each other.
  peekKinds: ["decision", "session", "change", ...SIDEBAR_KINDS],
  peek(el, target, ctx, signal) {
    return SIDEBAR_KINDS.includes(target?.kind) ? sidebarPeek(el, target, ctx, signal) : target?.kind === "session" ? sessionPeek(el, target, ctx, signal)
      : target?.kind === "change" ? changePeek(el, target, ctx, signal) : decisionPeek(el, target, ctx, signal);
  },
  parse(segments, params = {}) {
    if (!segments.length) return { view: "in-flight", ...(!params.peek ? { opening: true } : {}) };
    const [k, ...v] = segments;
    if (OVERVIEWS.includes(k)) return v.length ? null : { [k]: "all", ...(k !== "services" ? liveParams(params) : {}) };
    if (!KINDS.includes(k) || !v.length) return null;
    return { ...((k === "mission" || k === "slice") && params.project ? { project: params.project } : {}),
      ...(k === "slice" && params.mission ? { mission: params.mission } : {}), ...(k === "slice" && params.folder === "1" ? { folder: true } : {}),
      ...(["90", "all"].includes(params.window) ? { window: params.window } : {}), ...(k === "project" || k === "mission" ? liveParams(params) : {}),
      ...(k === "change" && /^[A-Za-z0-9][\w.-]{0,80}$/.test(params.machine ?? "") ? { machine: params.machine } : {}), [k]: v.join("/") };   // a wider window, on demand
  },
  href(r = {}) {
    const k = kindOf(r); if (!k) return "";
    if (OVERVIEWS.includes(k)) { const q = k !== "services" ? setLiveParams(r, new URLSearchParams()) : new URLSearchParams(); return `/${k}${q.size ? "?" + q : ""}`; }
    const q = new URLSearchParams();
    if ((k === "mission" || k === "slice") && r.project) q.set("project", r.project);
    if (k === "slice" && r.mission) q.set("mission", r.mission);
    if (k === "slice" && r.folder === true) q.set("folder", "1");
    if (["90", "all"].includes(r.window)) q.set("window", r.window);
    if (k === "change" && r.machine) q.set("machine", r.machine);
    if (k === "project" || k === "mission") setLiveParams(r, q);
    return `/${k}/${encodeURIComponent(r[k])}${q.size ? "?" + q : ""}`;
  },

  async sidebar(el, r, ctx, signal) {
    styles("/places/work/work-v2.css");
    // The whole Work page stayed blank while it read. The sidebar says it's reading until its first draw.
    // A later call into the same element (refreshSidebar) keeps what's drawn and updates it in place.
    // "Find work, a ref or an agent", then the kit's tree: Views, Workstreams, Missions, Services, By agent.
    const findTpl = findField(ctx, "v2find");
    // Until the first answer: the tree's own shape, shimmering (a quiet sign that it's still loading, no words taking room), with
    // the words for a screen reader, and the kit's "Still waiting" line if it takes long.
    if (rootOf(el).fresh) draw(el, html`<div class="v2-side wk-side">${findTpl}<nav class="or-tree" aria-label="Work"><h3 class="or-tree-head">Missions</h3>${skeleton()}</nav></div>`);
    const d = await tree(ctx); if (signal.aborted) return;
    if (d.ok === false) { draw(el, html`<div class="v2-side wk-side">${findTpl}<nav class="or-tree" aria-label="Work"><h3 class="or-tree-head">${WKWORDS.views}</h3><p class="v2-none">${d.why}</p></nav></div>`); return; }
    // One current row: the page's own kind (a mission's page carries its project too, which isn't the page).
    const t = d.tree, cur = (k, v) => (kindOf(r) === k && r[k] === v ? "page" : nothing);
    // One kit tree row: cls "tn" is the top level; "i1" / "i2" one and two levels in (a project's missions and slices). o.toggle: its
    // disclosure (toggleTpl); o.dim: a view with nothing in it, kept in its place and greyed (as Agents greys a quiet row).
    const a = (target, k, v, inner, count, cls = "tn", meta = /** @type {unknown} */ (""), o = /** @type {{ toggle?: any, dim?: boolean, lead?: string }} */ ({})) => html`<div class=${o.dim ? "or-tree-row wk-zero" : "or-tree-row"} data-level=${/\bi2\b/.test(cls) ? "2" : /\bi1\b/.test(cls) ? "1" : "0"}>${toggleTpl(o.toggle, o.lead)}<a class="or-tree-item" href="${ctx.href({ work: target })}" aria-current="${cur(k, v)}"><span class="or-tree-label">${inner}</span>${
      meta ? meta : html`<span class="or-tree-count">${count ?? ""}</span>`}</a></div>`;
    // The tree never waits on another read. The host's hub read for 'Sent to network agents' took ~5.5 s
    // on a slow box and has no time limit, and the sidebar used to wait for it, so it stayed blank. Now the tree is drawn at
    // once with the view listed and no count; the count fills in when that read answers, and the view goes away only when this Studio
    // has no network module (404). Each project's own folder (the project page's read) then gives its name and every
    // mission by title, spaces and missions without open items included; until it answers (or when it can't), the items' tags show.
    // The sidebar redraws as each answer arrives; this call settles once all have (nothing waits on that to show the tree).
    let sent = null, decs = null, roster = null, needsBadge = null, unread = /** @type {any[]} */ ([]), homes = /** @type {any[]} */ ([]); const listed = new Map();
    // A served answer is drawn at once and counts as still reading until its refresh lands (then redrawn); a refresh that fails keeps
    // the served answer and says when it's from (refreshFailed: project -> servedAt).
    const refreshFailed = new Map();
    const answered = (/** @type {string} */ id) => listed.has(id) && (!listed.get(id)?.servedAt || refreshFailed.has(id));
    const sideRead = (/** @type {any} */ p) => projectRead(ctx, p.id, true).then((x) => {
      listed.set(p.id, x ?? { ok: false }); drawTree();
      if (!x?.servedAt || signal.aborted) return;
      return projectRefreshed(ctx, p.id).then((y) => { if (signal.aborted) return;
        if (y) { listed.set(p.id, y); refreshFailed.delete(p.id); } else refreshFailed.set(p.id, x.servedAt);
        drawTree(); }); });
    // Every recorded project (its own project.yaml), not only those with open items, so a project stays reachable from
    // Work when everything is done. That list is its own read, after Views are drawn. Counts come from the tags.
    const projects = t.projects.filter((p) => p.id);
    const servedOnly = new Set();   // projects only a served (last good) list named, until the current list says
    const addRecorded = (ids) => { for (const id of Array.isArray(ids) ? ids : []) if (typeof id === "string" && id && !projects.some((p) => p.id === id)) projects.push({ id, count: 0, missions: [] }); };
    // Views draw immediately; Projects only from each project's own read; 'Projects can't be read right now.' when one fails.
    // Two sections, Missions and Services, each grouped by project; each heading opens its overview.
    const projectsHtml = () => {
      const own = projects.filter((p) => p.id && listed.has(p.id));
      // A project still being read shows by its name with a small spinner in its lead column, in place, so the list never looks finished
      // while it isn't; after the kit's long wait it says it's still reading (loading said quietly, where it happens).
      // A project on a machine that didn't answer isn't "still reading": that machine's own row says so.
      const down = new Set(unread.flatMap((/** @type {any} */ u) => [u?.id, u?.name]).filter(Boolean));
      const offline = new Set(homes.filter((/** @type {any} */ m) => down.has(m?.id) || down.has(m?.name)).flatMap((/** @type {any} */ m) => (Array.isArray(m.projects) ? m.projects : [])));
      const pending = projects.filter((p) => p.id && !listed.has(p.id) && !offline.has(p.id));
      // Each draw names its groups afresh, in the same order, and reads the person's choices again.
      let n = 0; const gid = () => `wkg${n++}`, open = keptOpen(ctx);
      const parts = own.map((p) => projectTreeHtml(p, listed.get(p.id), a, r, { solo: own.length === 1 && !pending.length, open, gid,
        asOf: refreshFailed.has(p.id) ? hhmm(refreshFailed.get(p.id)) : "" }));
      const mis = parts.map((x) => x.missions), svc = parts.map((x) => x.services);
      const sum = (k) => parts.reduce((n, x) => n + x[k], 0);
      const reading = machinesReading(homes, answered, unread), readingWords = reading.length ? WKWORDS.reading(reading) : "Reading…";
      const spin = pending.length || reading.length ? html`<span class="wk-spin" role="status" data-work-filling title=${readingWords}><span class="vh">${readingWords}</span></span>` : "";
      // A copy on one of several machines reads by its title while it's read, never its key ("openrig@<host>…").
      const pendingRows = keyed(pending, (p) => p.id, (p) => a({ project: p.id }, "project", p.id, html`<b>${projectBase(p.id)}</b>`, "", "tn",
        // A copy on one of several machines keeps its machine in the meta while it's read (the spinning lead says it's reading), so two
        // copies never read as the same plain row.
        machineOfKey.has(p.id) ? html`<span class="or-tree-meta wk-late" title=${`${projectLabel(p.id)}: ${WKWORDS.stillReading}`}>${machineOfKey.get(p.id)}</span>`
          : html`<span class="or-tree-meta wk-late">${WKWORDS.stillReading}</span>`, { lead: "spin" }));
      // A machine that didn't answer: one short row where its projects would be, the whole sentence in its title. Its location's name alone
      // ("Harbor" of "Harbor — box-a") so the row never ends mid-word.
      const shortName = (/** @type {unknown} */ n) => String(n).split(" — ")[0];
      const machineRows = keyed(unread, (u) => u.id || u.name, (u) => { const at = u.asOf && !u.older ? hhmm(u.asOf) : "";
        return html`<div class="or-tree-row wk-note" data-level="0" data-machine-unread title=${u.older ? WKWORDS.machineOlder(u.name) : WKWORDS.machineUnread(u.name, at)}>${
          toggleTpl(undefined, "warn")}<span class="or-tree-label">${u.older ? WKWORDS.machineOlderShort(shortName(u.name)) : WKWORDS.machineShort(shortName(u.name))}</span>${at ? html`<span class="or-tree-meta">${at}</span>` : ""}</div>`; });
      // "What's a mission?" is the heading's own ?: open under the heading on a browser's first look, then folded into the ?.
      const help = html`<button class="wk-help" type="button" @click=${onHelp} aria-expanded=${String(teachShown())} aria-controls="wk-teachline" aria-label=${WKWORDS.whatMission} title=${WKWORDS.whatMission}>?</button>`;
      // A section's head opens its overview (the Agents sidebar's head links: the kit's mono head, the count at its end).
      const section = (k, words, rows, n, extra = /** @type {unknown} */ ("")) => html`<h3 class="or-tree-head wk-sechead"><a class="v2-headlink" href="${ctx.href({ work: { [k]: "all" } })}" aria-current="${cur(k, "all")}"><span>${words}</span></a>${extra}<span class="or-tree-count">${n || ""}</span></h3>${rows}`;
      const hasMissions = mis.some(Boolean) || pending.length || unread.length;
      return html`${hasMissions ? section("missions", "Missions", html`<p id="wk-teachline" class="wk-teachline" ?hidden=${!teachShown()}>${TEACH_MISSIONS}</p>${mis}${pendingRows}${machineRows}`,
        sum("nMissions"), html`${help}${spin}`) : ""}${svc.some(Boolean) ? section("services", "Services", svc, sum("nServices")) : ""}`;
    };
    // By agent, a filter, so it folds under the views (filters aren't siblings of the spine): each agent with open work,
    // its app's mark, and on the right "at a prompt" when Core says it needs input in its terminal, "stuck" when one of its items is (Core's
    // pickup record), else its count. Those two first. The fold opens on an agent's own page; closed, a dot says one of them waits.
    const agentsHtml = () => {
      if (!t.agents.length) return "";
      const ag = agentsOf(roster), rank = (g) => (ag.get(g.id)?.prompt ? 0 : g.stuck ? 1 : 2);
      const list = t.agents.map((g, n) => ({ g, n })).sort((x, y) => rank(x.g) - rank(y.g) || x.n - y.n).map((x) => x.g);
      const row = (g) => { const x = ag.get(g.id);
        return a({ agent: g.id }, "agent", g.id, html`${x ? markTpl(x.app) : ""}<span>${x?.name ?? g.name}</span>`, g.count, "tn i1",
          x?.prompt ? html`<span class="or-tree-meta wk-warn">${WKWORDS.atPrompt}</span>` : g.stuck ? html`<span class="or-tree-meta wk-bad">${WKWORDS.stuck}</span>` : ""); };
      const waits = list.some((g) => ag.get(g.id)?.prompt || g.stuck);
      return html`<details class="or-tree-fold wk-fold" ?open=${list.some((g) => g.id === r.agent)}><summary class="or-tree-row wk-treesum" data-level="0"><span class="or-tree-label">${WKWORDS.byAgent}</span>${
        waits ? html`<span class="dot hot" title=${WKWORDS.atPrompt}></span>` : ""}<span class="or-tree-count">${list.length}</span></summary>${keyed(list, (g) => g.id, row)}</details>`;
    };
    const drawTree = () => {
      if (signal.aborted) return;
      const sentView = !(sent?.ok === false && sent.status === 404);   // no network module here: no view
      // The count is the sent messages actually loaded; completeness is qualified on the page, never as '100+'.
      const sentCount = sentKnown(sent) ? String(sent.sent.length) : "";   // never a guessed total
      // The active decisions, from their own read (no count until it answers, none when it can't).
      const decCount = decs?.ok !== false && Number.isInteger(decs?.active) ? String(decs.active) : "";
      // Needs you's count is Needs you's own (the rail's badge read: items for you AND an agent waiting at a prompt), so Work never says
      // "Needs you 0" beside the rail's "1 waiting". Until it answers, Work's own count.
      const needsCount = needsBadge && typeof needsBadge.count === "number" && needsBadge.unread !== true ? String(needsBadge.count || "") : null;
      const countOf = (v) => v === "done" ? "" : v === "sent-network" ? sentCount : v === "decisions" ? decCount : v === "needs-you" && needsCount !== null ? needsCount : t.views[v];
      // Views are filters, so they sit under the spine. In flight and Done always show; the rest only while they hold something
      // (or are the page's own), so an empty bucket never reads as unwired (six buckets, most of them empty).
      const shown = VIEWS.filter(([v]) => (v !== "sent-network" || sentView) && (v === "in-flight" || v === "live" || v === "done" || r.view === v || Number(countOf(v)) > 0));
      const streams = t.workstreams.filter((s) => s.count || r.stream === s.id);
      const streamsHtml = streams.length ? html`<details class="or-tree-fold wk-fold" ?open=${streams.some((s) => r.stream === s.id)}><summary class="or-tree-row wk-treesum" data-level="0"><span class="or-tree-label">${WKWORDS.streams}</span><span class="or-tree-count">${streams.length}</span></summary>${
        keyed(streams, (s) => s.id, (s) => a({ stream: s.id }, "stream", s.id, html`<span>${s.name}</span>`, s.count, "tn i1"))}</details>` : "";
      // The spine is the project, its missions and services; the views are filters,
      // so they fold under one Views entry, not siblings of the spine. It opens on its own when the page is one of them.
      const inViews = !!(r.view || r.stream || r.agent || r.sent);
      draw(el, html`<div class="v2-side wk-side">${findTpl}<nav class="or-tree" aria-label="Work">${[
        // The workspace: everything at once, Calm or Live (live-work.mjs workspaceTpl).
        html`<div class="or-tree-row lw-wsr" data-level="0"><a class="or-tree-item" href="${ctx.href({ work: { workspace: "all" } })}" aria-current="${cur("workspace", "all")}"><span class="or-tree-label"><span class="lab">Workspace</span> <b>${hereName(ctx)}</b></span></a></div>`,
        projectsHtml(),
        html`<details class="or-tree-fold wk-fold wk-views" ?open=${inViews} data-views><summary class="or-tree-head wk-viewssum">${WKWORDS.views}<span class="or-tree-count">${shown.length + (streams.length ? 1 : 0)}</span></summary>${[
          keyed(shown, ([v]) => v, ([v, n]) => a({ view: v }, "view", v, html`<span>${n}</span>`, countOf(v), "tn", "", { dim: v !== "done" && String(countOf(v)) === "0" })),
          streamsHtml,
          agentsHtml(),
          ctx.lead ? html`<a class="wk-newview" href="${ctx.href({ agent: ctx.lead })}">+ New view${agentsOf(roster).get(ctx.lead)?.name ? html`: ask ${agentsOf(roster).get(ctx.lead).name}…` : "…"}</a>` : ""]}</details>`,
        d.bounded ? html`<p class="v2-none">Counts cover the newest 2,000 open items.</p>` : ""]}</nav></div>`);
      wireTree(el, ctx);
    };
    drawTree();
    await Promise.all([
      Promise.resolve(ctx.api("/api/studio/agents")).catch(() => null).then((x) => { roster = x; drawTree(); }),   // the marks and "at a prompt"
      sentRead(ctx).then((x) => { sent = x; drawTree(); }),
      ctx.api("/api/places/decisions/?light=1").catch(() => null).then((x) => { decs = x; drawTree(); }),   // the count only: no actions reads
      Promise.resolve(ctx.api("/api/places/needs/badge")).catch(() => null).then((x) => { needsBadge = x; drawTree(); }),   // Needs you's own count
      ...projects.map(sideRead),
      // A served list (the last good one) then the current one: a project only the served list named, and the current one (read in
      // full: no machine unread, the scan not incomplete) doesn't, is gone, so its row goes too.
      projectsThen(ctx, (r) => { const ids = recordedKeys(r), had = new Set(projects.map((p) => p.id));
        let gone = false;
        if (r?.servedAt) { for (const id of ids) if (!had.has(id)) servedOnly.add(id); }
        else if (servedOnly.size && !r?.machinesUnread?.length && !r?.incomplete) { const now = new Set(ids); for (let i = projects.length - 1; i >= 0; i--) if (servedOnly.has(projects[i].id) && !now.has(projects[i].id)) { projects.splice(i, 1); gone = true; } servedOnly.clear(); }
        addRecorded(ids);
        unread = Array.isArray(r?.machinesUnread) ? r.machinesUnread.filter((/** @type {any} */ u) => typeof u?.name === "string") : [];
        homes = r?.ok && Array.isArray(r.machines) ? r.machines : []; if (gone || unread.length || homes.length) drawTree();
        return Promise.all(projects.filter((p) => !had.has(p.id)).map(sideRead)); }),
    ]);
  },

  async main(el0, r, ctx, signal) {
    // Never a blank page while it reads. A later call into the same element keeps the page and updates it in place (inside its frame,
    // when the last view had one).
    const was = frames.get(el0), at = was && was.note.parentNode === el0 ? was.body : el0;
    if (rootOf(at).fresh) draw(at, html`<div class="wl">${trusted(waiting("Reading the work…"))}</div>`);
    listShown = false;
    // With other machines paired, every Work view reads only this machine: the line says so once, above whichever view is drawn, and no
    // view draws an empty-success line as if it were the fleet's (pairedNow). A list that couldn't be read: as before, no line.
    const machines = await pairedMachines(ctx), fleet = hasPaired(machines); if (signal.aborted) return;
    if (r.opening && machines !== null && !fleet) {
      const project = await openingLibrary(ctx, signal); if (signal.aborted) return;
      if (project) return ctx.go(ctx.href({ work: { project } }), { replace: true });
    }
    // Work opens on the missions overview whenever there's a project to run, on a primary machine too (its
    // per-machine tables weren't the Work a person wanted); a Studio with no project keeps In flight.
    if (r.opening && machines !== null) {
      // A project counts when the work names one OR its folder is recorded: on a primary machine the projects live on its machines, so its
      // own queue names none and the tree alone kept Work on the machines' table.
      // The tree (a few seconds) decides when it names a project; the recorded projects' scan is waited for only when it names none, so the
      // overview never waits on a scan the tree didn't need.
      const t = await tree(ctx).catch(() => null); if (signal.aborted) return;
      if ((t?.tree?.projects ?? []).some((p) => p?.id)) return ctx.go(ctx.href({ work: { missions: "all" } }), { replace: true });
      const pj = await projectsRead(ctx); if (signal.aborted) return;
      if (pj?.ok && (pj.projects ?? []).length) return ctx.go(ctx.href({ work: { missions: "all" } }), { replace: true });
    }
    // A mission's or slice's own page is that mission's, read from its own machine's folder and queue: the machines' work isn't drawn above
    // it (on a primary machine it filled the top of the page, so the mission sat below it, or seemed not to be there while it was read).
    // The machines' work shows in In flight only (it sat on top of every Work view, so Work read as per-machine tables).
    // The missions overview reads every machine's projects itself; a mission's or slice's page is that mission's.
    const k = kindOf(r), withFleet = fleet && r.view === "in-flight";
    const el = withFleet ? framed(el0, ctx) : unframed(el0);
    if (withFleet && rootOf(el).fresh) draw(el, html`<div class="wl">${trusted(waiting("Reading the work on your machines…"))}</div>`);
    if (r.item) return itemPage(el, r.item, ctx, signal);
    if (r.decision) return decisionsMain(el, r.decision, ctx, signal);   // one decision, beside the list
    if (r.change) return changeMain(el, r.change, ctx, signal, r.machine ?? null);
    if (OVERVIEWS.includes(k)) return overviewMain(el, k, ctx, signal, r);
    // A mission opens on its map and a slice on its plan → work → proof, read from their own files; when those can't be
    // read, the page says why and the items table below still shows the work.
    const parents = { ...(r.project ? { project: r.project } : {}), ...(r.mission ? { mission: r.mission } : {}) };
    const planQ = k === "mission" ? parents : k === "slice" ? { ...parents, slice: r.slice, ...(r.folder ? { folder: "1" } : {}) } : k === "project" && r.project ? { project: r.project, missions: "1" } : null;
    if (planQ) styles("/places/work/work.css");
    // Live (live.mjs): the work in motion, one level below Work's calm top; its own reads and the host's one stream, no Core list.
    if (k === "view" && r.view === "live") return liveMain(el, ctx, signal);
    if (k === "view" && r.view === "sent-network") return sentMain(el, ctx, signal);   // its own read (the host's network route), no Core list
    if (k === "view" && r.view === "decisions") return decisionsMain(el, null, ctx, signal);   // its own read (Core's stream)
    // The roster beside the list: each agent's app mark, and whether Core says it waits at a prompt (the notice, "paused").
    const rosterRead = Promise.resolve(ctx.api("/api/studio/agents")).catch(() => null);
    // In flight also carries Latest and the trust chart (from Home): each its own read, never holding up the list.
    const opening = k === "view" && r.view === "in-flight";
    const latestRead = opening ? Promise.resolve(ctx.api("/api/places/work/latest")).catch(() => null) : null;
    // The trust chart counts only this machine's answers and shipped work: with other machines paired its claim ("Nothing has reached
    // you") would be false, so it isn't drawn at all.
    const ts = opening && !fleet ? trustSlot(el) : null;
    let latestTpl = /** @type {any} */ (nothing);
    if (opening) styles("/places/home/home.css");   // the shared places' sheet: Latest's rows and the trust chart
    const listUrl = `/api/places/work/list?${new URLSearchParams({ ...parents, [k]: r[k], ...(r.window ? { window: r.window } : {}) })}`;
    const [d0, plan] = await Promise.all([ctx.api(listUrl),
      planQ ? (k === "project" && r.project ? askMissions(ctx, String(r.project), {}, { signal }) : ctx.api(`/api/places/work/plan?${new URLSearchParams(planQ)}`)).catch(() => null) : null]); if (signal.aborted) return;
    let d = d0;   // Live replaces it in place with a fresh read (liveFresh below)
    // A person's library (its project folder keeps SOURCES.md's status): the library, a project in it, or a thread, with their cited lines.
    if (plan?.ok && (plan.library || plan.mission?.library) && planQ)
      followLibrary(`/api/places/work/plan?${new URLSearchParams(planQ)}`, plan, ctx, signal);
    // A library's thread or project is drawn as the library draws it (the Operator's cited lines and "Not right?") when it's the first
    // pass's: cited lines and no work items. One with work items is a goal being worked (the Advisor's, handed to a team), so it gets Work's
    // mission and slice pages even after the Operator files the person's session lines into it (that filing adds Done/Open/Next to the
    // goal's slice, which must not turn its work items back into a folder view).
    const cites = (/** @type {any} */ s) => ["done", "open", "next"].some((x) => (Array.isArray(s?.cited?.[x]) ? s.cited[x].length : Number(s?.cited?.[x]) || 0) > 0);
    // A thread whose work items couldn't be read (itemsKnown false) may be worked: it keeps Work's pages, never the library's "Nothing
    // filed here yet." over work that's there.
    const worked = (/** @type {any} */ s) => (Array.isArray(s?.items) ? s.items.length : 0) > 0 || Number(s?.itemCount) > 0 || s?.itemsKnown === false;
    const thread = (/** @type {any} */ s) => cites(s) && !worked(s);
    if (plan?.ok && plan.mission?.library && k === "slice" && plan.slice && thread(plan.slice)) return libraryThread(el, r, d, plan, ctx, draw);
    if (plan?.ok && plan.mission?.library && k === "mission" && plan.itemsKnown !== false && (plan.slices ?? []).some(cites) && !(plan.slices ?? []).some(worked)) return libraryMission(el, r, d, plan, ctx, draw);
    if (plan?.ok && plan.library && k === "project") return libraryHome(el, r, d, plan, ctx, draw, signal);
    // A slice of a service is an area.
    if (plan?.ok && k === "slice" && plan.mission?.workshape === "service" && plan.slice?.area) {
      styles("/places/work/services.css"); draw(el, html`<div class="wl" style="max-width:1040px">${areaPage(plan, ctx)}${relatedWork(plan, ctx)}</div>`); rowLinks(el, ctx, signal); return;
    }
    if (plan?.ok && k === "slice") {
      const apps = plan.slice.resultLinks?.filter((e) => e.kind === "app") ?? [];
      if (apps.length) {
        const registry = await ctx.api("/api/studio/apps").catch(() => null); if (signal.aborted) return;
        // True / false only from a registry that answered; null when it couldn't be read (never reported as absent).
        const known = registry && registry.ok !== false && Array.isArray(registry.apps)
          && registry.apps.every((a) => a && typeof a.id === "string");
        for (const e of apps) e.registered = known ? registry.apps.some((a) => a.id === e.ref) : null;
      }
      return slicePageMain(el, r, d, plan, ctx);
    }
    if (plan?.ok && k === "mission") return missionLevel(el, r, d, plan, ctx, signal, planQ);
    if (k === "project") styles("/places/work/services.css");
    // A workstream's page is titled by its recorded name (its items carry it), else its id as before.
    const title = k === "view" ? viewName(r.view) : k === "agent" ? `Assigned to ${namesFor([r.agent, ...(d.items ?? []).flatMap((/** @type {any} */ i) => [i.assignee, i.from])])(r.agent)}`
      : k === "stream" ? (d.items ?? []).find((i) => i.stream?.id === r.stream)?.stream?.name ?? r[k] : r[k];
    // Core's project level shows by its own name only (no kind label); missions, slices and the rest by their product term.
    const kind = { view: "View", stream: "Workstream", project: "", mission: "Mission", slice: "Slice", agent: "Agent" }[k];
    if (d.ok === false) { draw(el, html`<div class="v2-page wk-page"><div class="v2-headtext">${k !== "view" && kind ? html`<p class="v2-kicker">${kind}</p>` : ""}<h1 class="v2-title">${title}</h1></div><p class="v2-none">${d.why}</p></div>`); return; }
    const sub = k === "slice" ? "Slice · a shared space for this piece of work" : k === "stream" ? "A theme across missions" : "";
    // The list's notes come from the list drawn (Live replaces it with a fresh read); why the map or plan isn't shown is said too, and the
    // ordinary work table still follows.
    const planNotes = [];
    if (plan && plan.ok === false && plan.why && k !== "project") planNotes.push(plan.why);   // the project page says its own (projectMissionsHtml)
    if (plan?.ok === false && plan.anomaly) planNotes.push(`Ask ${ctx.lead ? ctx.lead.split("@")[0] : "your lead"} to fix the slice's records.`);
    const notesOf = () => [d.why, d.bounded && !d.window && "Showing the newest 2,000 items.", d.unreadable && `${d.unreadable} item${d.unreadable === 1 ? "" : "s"} couldn't be read.`, ...(d.notices ?? []), ...planNotes].filter(Boolean);
    const first = k === "slice" ? d.items[0] : null;
    // The title and its summary with the Order select, the chips with live counts, the "waiting at a prompt"
    // notice, then the kit's table. The chip and the find narrow the list on the page; the order is this tab's (view.mjs ORDER).
    styles("/places/work/work-v2.css");
    const roster = await rosterRead; if (signal.aborted) return;
    let items = d.items ?? [], agents = agentsOf(roster); const me = String(/** @type {any} */ (ctx.me)?.name ?? ""), key = JSON.stringify(r);
    // With other machines paired, an empty list draws no "Nothing in flight" (nor Latest's empty line) that would read as the fleet's.
    // An empty In flight says where conversations live and what shows up here; the lead tracks real work.
    const empty = fleet ? "" : k === "view" && r.view === "in-flight" ? IN_FLIGHT_EMPTY : "Nothing here.";
    listShown = true;
    /** @type {any} */ let lwBody = null, lwP = null, planNow = plan, lwMore = false; const lwKey = {};
    const drawList = () => {
      if (signal.aborted) return;
      const m = listModel(items, { agents, show: chosen.get(key) ?? "all", find: FIND.q, oldest: ORDER.oldest });
      const onShow = (s) => { chosen.set(key, s); drawList(); };
      // The Order select: beside the title at desk width; on a phone beside the find (the page's only find there).
      const order = (cls) => (items.length > 1 ? html`<span class=${cls}>${orderTpl(ORDER.oldest, (o) => { ORDER.oldest = o; drawList(); })}</span>` : "");
      const then = lwP?.past && Array.isArray(planNow?.missions) ? { ...planNow, missions: planNow.missions.map((/** @type {any} */ x) => missionAt({ ...x, project: x.project ?? r.project ?? "" }, lwP.requests)) } : planNow;   // a past moment, from the log
      const pageTpl = html`<div class="v2-page wk-page">${[
        k === "slice" ? html`<nav class="or-crumbs" aria-label="Breadcrumb"><ol>${first?.project ? html`<li><a href="${ctx.href({ work: { project: first.project } })}">${first.project}</a></li>` : ""}${first?.mission ? html`<li><a href="${ctx.href({ work: { mission: first.mission } })}">${gi("mission")}${first.mission}</a></li>` : ""}<li aria-current="page">${gi("slice")} ${r.slice}</li></ol></nav>` : "",
        html`<div class="v2-head wk-head"><div class="v2-headtext">${k !== "view" && (kind || sub) ? html`<p class="v2-kicker">${[kind, sub].filter(Boolean).join(" · ")}</p>` : ""}<h1 class="v2-title">${title}</h1>${
          items.length ? html`<p class="wk-sum" data-work-summary>${summaryWords(m)}</p>` : ""}</div>${order("wk-desk")}</div>${k === "project" && lwP ? html`<div data-lw-under></div>` : ""}`,
        html`<div class="v2-phone-only or-searchbar wk-findp">${findField(ctx)}${order("wk-phoneorder")}</div>`,
        notesOf().map((t) => html`<p class="v2-none wk-note" role="note">${t}</p>`),
        plan?.candidates?.length ? html`<ul class="outl">${plan.candidates.map((c) => html`<li><a class="lnk" href="${ctx.href({ work: { mission: c.mission, slice: c.slice, ...(c.folder ? { folder: true } : {}), ...(c.project ? { project: c.project } : {}) } })}">${c.path}</a></li>`)}</ul>` : "",
        k === "project" ? projectMissionsHtml(then, r.project, ctx, lwP ? { ...lwP, r, views: projectViews, key: lwKey, more: () => lwMore, onMore: () => { lwMore = !lwMore; drawList(); } } : null) : "",
        items.length ? chipsTpl(m, onShow) : "",
        noticeTpl(m, ctx, onShow), heldTpl(m.helds, ctx),
        !items.length ? (empty ? html`<p class="v2-none wk-empty">${empty}</p>` : "")
          : m.shown.length ? tableTpl(m, ctx, { me }) : html`<p class="v2-none wk-empty">${WKWORDS.noMatch} <button class="or-link" type="button" @click=${() => { chosen.delete(key); FIND.q = ""; findEvent(); }}>${WKWORDS.clear}</button></p>`,
        bookkeepingTpl(d.bookkeeping, agents, ctx, { me }),
        trusted(windowLine(d.window)),   // the shared words (web/shell/window.mjs); the click below keeps the window in the URL
        k === "slice" ? html`<p class="v2-none">Every item in this slice: the work, and the decisions it needs from you.</p>` : "",
        opening ? html`<div class="wk-latest">${latestTpl}${ts ?? nothing}</div>` : ""]}</div>`;
      // A project in Live: its slices table, the feed, beside the page on a wide window (the same width as every level), after it otherwise.
      const liveMs = k === "project" && lwP?.live && then?.ok !== false ? (then?.missions ?? []).filter((/** @type {any} */ m) => m.ok !== false && !m.ended && m.workshape !== "service") : null;
      draw(lwBody ?? el, liveMs ? besideTpl(pageTpl, html`<h3 class="h3s">${LW_WORDS.latest}</h3>${feedTpl({ rows: feedRows(liveMs, r.project), latest: latestOf(lwP.steps, lwP.now), live: true, ctx, project: r.project, within: liveMs,
        cap: 5, key: lwKey, now: lwP.now, more: lwMore, onMore: () => { lwMore = !lwMore; drawList(); }, many: liveMs.length > 1, compact: true, r })}`) : pageTpl);
      const more = el.querySelector?.("[data-window]");
      if (more) more.onclick = () => ctx.go(ctx.href({ work: { ...r, window: more.dataset.window } }));
    };
    // A project, Calm or Live (live-work.mjs): its missions as Rows (or the Diagram, By agent), the level line and switches on top.
    const viewsNow = () => viewsOf(r, stepsRecorded((planNow?.missions ?? []).filter((/** @type {any} */ m) => m.ok !== false && !m.ended && m.workshape !== "service")));
    let projectViews = viewsNow();
    // Live isn't redrawn by the shell (it keeps the feed's scroll): after the instant draw from the page cache, the list and the roster are
    // read fresh once and with each reread (the reread waits only on the plan, as before), and each answer is drawn in place when it
    // arrives, unless a later read of the same thing was drawn already.
    const fresh = { list: newest(signal), roster: newest(signal), plan: newest(signal) }, usable = (/** @type {any} */ x) => (x && x.ok !== false ? x : null);
    const liveFresh = () => {
      void fresh.list(() => ctx.api(listUrl, { signal, fresh: true }).then(usable), (l) => { d = l; items = d.items ?? []; drawList(); });
      void fresh.roster(() => ctx.api("/api/studio/agents", { signal, fresh: true }).then(usable), (ro) => { agents = agentsOf(ro); drawList(); });
    };
    // A fresh plan also gives the heading its title and the views it offers (the Diagram once steps are recorded); a failed read keeps
    // what was drawn.
    const projectHead = { at: 1, project: r.project, projectTitle: planNow?.title ?? "", views: projectViews };
    let drawTop = () => {};
    if (k === "project" && r.project) void runLevel(el, { r, ctx, signal, head: projectHead, missions: () => (planNow?.missions ?? []).map((/** @type {any} */ x) => ({ ...x, project: x.project ?? r.project ?? "" })),
      paint: (body, o) => { lwBody = body; lwP = o; drawList(); }, onTop: (f) => { drawTop = f; },
      reread: () => { liveFresh(); return fresh.plan(() => askMissions(ctx, String(r.project), {}, { signal, fresh: true }).then(usable), (p) => {
        planNow = p; projectViews = viewsNow(); Object.assign(projectHead, { projectTitle: planNow?.title ?? "", views: projectViews }); drawList(); drawTop(); }); } });
    else drawList();
    if (k === "project" && r.project && isLive(r)) liveFresh();
    globalThis.document?.addEventListener?.("work-find", drawList, { signal });
    if (ts) drawTrust(ts, ctx, signal).catch(() => {});
    if (latestRead) { const x = await latestRead; if (signal.aborted) return; latestTpl = latest(x, ctx, { fleet }); drawList(); }
  },
});
