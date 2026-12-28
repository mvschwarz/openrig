// @ts-check
// The Agents wall's rules. Studio retired the wall's own page: its
// live tiles are the Agents page's Cards (views.mjs), reading the same GET /api/studio/agents/latest. What stays here are the wall's pure
// rules that their tests still pin (tile text, exchange and status words, Needs-me seats, the read batch); views.mjs doesn't draw them.
import { html, render, nothing, repeat, mount, appIcon } from "../../shell/tpl.mjs";
import { APP, stateWord, conversation, pinsOf, kept, ago2, chatLabel, networkAgent, noNetwork, netName, netApp, sentStatus, CONN, raceTimeout, NET_WAIT_MS, networkList, distinctNames, rigGroups, messageKeys, byAddressOnly } from "./index.mjs";
import { otherMachinesAgents, MWORDS, hereName, hhmm } from "./machines.mjs";
import { rowOf, stateLine } from "./everything.mjs";

export const POLL_MS = 3000, NET_POLL_MS = 15000, TILE_MESSAGES = 6, MAX_IDS = 24, MAX_NET = 8;
// The Wall across machines. Another machine's agents are
// tiles from the kept machine reads only (the sidebar's and Everything's, ~30 s): never a per-tile read, never its live output.
export const WWORDS = Object.freeze({
  allMachines: "All machines", thisMachine: "This machine", machines: "Machines",
  /** '<n> agents on all <M> machines and your network'; a one-machine Studio keeps today's '<n> agents'. */
  subtitle: (/** @type {number} */ n, /** @type {number} */ m, /** @type {boolean} */ net) => (m > 1 ? `${n} agents on all ${m} machines${net ? " and your network" : ""}` : `${n} agents`),
  remote: (/** @type {string} */ state, /** @type {string} */ machine) => `${state} · on ${machine}`,
  needsFirst: "Needs you first",
  // By rig's section heads ('.wrig' sets them in capitals): 'NEEDS YOU OR STUCK · <n>' (always first), '<RIG> · <n>'.
  needsHead: (/** @type {number} */ n) => `Needs you or stuck · ${n}`, always: "always first",
  rigHead: (/** @type {string} */ rig, /** @type {number} */ n) => `${rig} · ${n}`,
  rigMeta: (/** @type {number} */ m, /** @type {number} */ w) => `${m} machine${m === 1 ? "" : "s"} · ${w} working`,
});
/** Another machine's agent as a tile: its id is already per (machine, seat); it has no conversation here. */
export const remoteTile = (/** @type {any} */ o, /** @type {any} */ x) => ({ ...x, about: { activity: x.activity ?? null, lastActivity: x.lastActivity ?? null }, capabilities: {},
  remote: { id: o.machine.id, name: o.machine.name, page: o.machine.page ?? "", seen: o.lastSeen ?? null } });
/** Its words, as Everything says them ('Working · now', 'Idle since 13:02', 'Last seen 13:10' when its machine can't be reached). */
export const remoteWords = (/** @type {any} */ a, asks = new Map()) => WWORDS.remote(stateLine(rowOf(a, { machine: a.remote.name, machineId: a.remote.id, seen: a.remote.seen ?? undefined, asks })), a.remote.name);
/** Open it on its own machine's Studio: its About, where Restart and Remove are. */
export const remotePage = (/** @type {any} */ a) => (a.remote?.page ? `${a.remote.page.replace(/\/+$/, "")}/agents/${encodeURIComponent(a.seat)}?tab=about` : "");
// The minimum readable tile per size setting, and the preferred tile shape.
export const SIZES = Object.freeze({ smaller: [300, 220], default: [380, 300], larger: [500, 400] });
export const SIZE_WORDS = Object.freeze([["smaller", "Smaller"], ["default", "Default"], ["larger", "Larger"]]);
const GAP = 12, ASPECT = 1.35;

/** Fit n tiles into w x h: every column count whose tiles are at least the floor and fit all n; the one with the tile shape nearest 1.35.
 *  If none fits, as many columns as the floor allows and the rows that fit; the rest are 'more below'. */
export function fit(n, w, h, size = "default") {
  const [fw, fh] = SIZES[size] ?? SIZES.default;
  if (n <= 0 || w <= 0) return { cols: 1, tileW: fw, tileH: fh, fits: n, more: 0 };
  let best = null;
  for (let cols = 1; cols <= n; cols++) {
    const rows = Math.ceil(n / cols), tw = (w - GAP * (cols - 1)) / cols, th = (h - GAP * (rows - 1)) / rows;
    if (tw < fw || th < fh) continue;
    const score = Math.abs(Math.log((tw / th) / ASPECT));
    if (!best || score < best.score) best = { cols, tileW: Math.floor(tw), tileH: Math.floor(th), score };
  }
  if (best) return { cols: best.cols, tileW: best.tileW, tileH: best.tileH, fits: n, more: 0 };
  const cols = Math.max(1, Math.floor((w + GAP) / (fw + GAP))), rows = Math.max(1, Math.floor((h + GAP) / (fh + GAP)));
  const tileW = Math.floor((w - GAP * (cols - 1)) / cols), fits = Math.min(n, cols * rows);
  return { cols, tileW, tileH: fh, fits, more: n - fits };
}

/** Needs me: an agent qualifies when it's the recorded sender (from) or asker of an item waiting on this person.
 *  Recorded addresses only, never names. */
// An item from another machine (i.machine, its id in home's list) names that machine's tile, 'm:<machine>:<seat>'.
export const needsSeats = (items, networkIds = []) => new Set([...(items ?? []).filter((i) => i.layer === "current").flatMap((i) => [i.from, i.asker].filter((x) => x?.kind === "agent" && x.address).map((x) => (typeof i.machine === "string" && i.machine ? `m:${i.machine}:${x.address}` : x.address))), ...networkIds.map((id) => "net:" + id)]);
/** Needs me: it asked this person (an item waiting on them), or it's waiting at a prompt (Core's own report), as Everything counts it. */
export const needsMe = (a, needs) => needs.has(a.id) || a.about?.activity === "needs-input";
/** By rig: 'Needs you or stuck' first, always, whatever rig; then each rig with how many machines it spans and
 *  how many of its agents work now. Stuck isn't reported by Core yet, so it's never guessed. */
export function rigSections(agents, needs = new Set(), lead = null) {
  const first = agents.filter((a) => needsMe(a, needs)), rest = agents.filter((a) => !needsMe(a, needs));
  const where = (a) => a.remote?.id ?? (a.net ? "net" : "here");
  return [...(first.length ? [{ key: "needs", title: WWORDS.needsHead(first.length), meta: WWORDS.always, list: first }] : []),
    ...rigGroups(rest, lead).map((g) => { const all = agents.filter((a) => (a.rig || "") === g.rig);
      // Its action: 'Open all terminals' when the rig runs on this machine, else 'Open on <machine> ↗' to a machine it runs on.
      const there = all.find((a) => a.remote?.page)?.remote ?? null;
      // The team by its spec's own name where Core reports one (an agent's rigLabel), else its rig name.
      const team = all.find((a) => typeof a.rigLabel === "string" && a.rigLabel)?.rigLabel || g.rig;
      return { key: `rig:${g.rig}`, title: WWORDS.rigHead(team || "Unknown rig", g.list.length), meta: WWORDS.rigMeta(new Set(all.map(where)).size, all.filter(working).length), list: g.list,
        rig: g.rig, here: all.some((a) => !a.remote && !a.net), there: there ? { name: there.name, page: there.page } : null }; })];
}
/** 'Asked you · <age>' for a remote tile, keyed as Everything keys it (id at home, '<machine>/<seat>'). */
export function asksOf(items) {
  const out = new Map();
  for (const it of Array.isArray(items) ? items : []) {
    const seat = it?.from?.address, key = it?.machine ? `${it.machine}/${seat}` : seat;
    if (typeof seat === "string" && seat && (!out.has(key) || String(it.updatedAt ?? "") < String(out.get(key)))) out.set(key, it.updatedAt ?? it.createdAt ?? null);
  }
  return out;
}
// 'Follow the work' shows only when the wall was opened from a piece of work.
// 'Needs me' becomes 'Needs me first', a sort that brings them to the top and hides nothing; its count
// is still how many need me ('Needs me first 0' keeps the order unchanged, with no extra line).
const FILTERS = Object.freeze([["all", "All"], ["working", "Working now"], ["needs", WWORDS.needsFirst], ["follow", "Follow the work"], ["rig", "By rig"], ["pinned", "Pinned"]]);
function working(a) { return (a.about?.activity ?? a.state) === "working"; }
export function filterAgents(agents, filter, pins, needs = new Set(), team = null, lead = null) {
  if (filter === "follow") return team ? agents.filter((a) => team.has(a.id)) : [];
  if (filter === "working") return agents.filter(working);
  if (filter === "needs") return [...agents.filter((a) => needsMe(a, needs)), ...agents.filter((a) => !needsMe(a, needs))];
  if (filter === "pinned") return agents.filter((a) => pins.includes(a.id));
  // All rigs: By rig keeps the lead's rig first, then rigs by name; the grid draws a heading per section.
  if (filter === "rig") return rigSections(agents, needs, lead).flatMap((g) => g.list);
  return agents;
}
/** A chip's count: for 'Needs me first', how many need me (the sort shows everyone). */
export const filterCount = (agents, filter, pins, needs = new Set(), team = null, lead = null) => (filter === "needs" ? agents.filter((a) => needsMe(a, needs)).length : filterAgents(agents, filter, pins, needs, team, lead).length);

/** A tile's body: the newest messages, oldest first so the newest sits at the bottom; plain text (no file lookups on tiles). */
/** Tile text is drawn as light Markdown, not raw punctuation. Drawn here without any file lookups:
 *  headings as bold lines, **bold**, `code`, fenced code (clipped by CSS), list markers kept; a pasted_content wrapper shows its text
 *  only. Returns template parts: every character of the message is text (lit-html escapes it); no HTML from the message survives. */
// The rules run on the raw text with private-use characters standing in for <b>, the list item and <code>; the marked text is then drawn as
// nested template parts. Those characters are taken out of the message first, so a message can't fake a mark.
const B0 = "\uE000", B1 = "\uE001", LI0 = "\uE002", LI1 = "\uE003", C0 = "\uE004", C1 = "\uE005";
export function tileText(text) {
  const t = String(text ?? "").replace(/[\uE000-\uE005]/g, "").replace(/<pasted_content id="[^"]*">\r?\n?([\s\S]*?)\r?\n?<\/pasted_content(?: id="[^"]*")?>/g, "$1").slice(0, 1200);
  // A fence is a whole delimiter line only, so an inline triple backtick stays text:
  // a delimiter line is the backticks plus an optional language word and nothing else, so a line STARTING with a closed inline span stays text.
  const parts = t.split(/^```[A-Za-z0-9_+-]*[ \t]*(?:\n|$)/m);
  return parts.map((part, i) => {
    if (i % 2) return html`<pre class="wcode">${part.replace(/\n$/, "")}</pre>`;
    const marked = part
      // Resolve a whole link before splitting its code label; Markdown inside literal code stays literal.
      .replace(/`[^`\n]+`|\[([^\]\n]+)\]\((?:[^)\s]+)\)/g, (whole, label) => label ?? whole)
      .replace(/^#{1,6}\s+(.+)$/gm, `${B0}$1${B1}`)
      // Lists: '- ', '* ' or '+ ' items become bullets; numbered items keep their numbers.
      .replace(/^(\s*)[-*+]\s+(.+)$/gm, `$1${LI0}• $2${LI1}`)
      .split(/(`[^`\n]+`)/g)
      .map((s) => s.startsWith("`") && s.endsWith("`") && s.length > 2 ? C0 + s.slice(1, -1) + C1
        : s.replace(/\*\*([^*\n]+)\*\*/g, `${B0}$1${B1}`)
          // Links read as their text (the drawer has the real link); a ** left open by the 1,200-char clip is dropped, never shown.
          .replace(/\*\*/g, ""))
      .join("");
    return marks(marked);
  });
}
function marks(s) {
  const top = { kids: [] }, stack = [top];
  for (const tok of s.split(/([\uE000-\uE005])/)) {
    if (tok === B0 || tok === LI0 || tok === C0) { const n = { mark: tok, kids: [] }; stack.at(-1).kids.push(n); stack.push(n); }
    // A close mark closes its own open mark (and anything opened inside it); one with nothing to close is dropped.
    else if (tok === B1 || tok === LI1 || tok === C1) { const i = stack.findLastIndex((n) => n.mark === String.fromCharCode(tok.charCodeAt(0) - 1)); if (i > 0) stack.length = i; }
    else if (tok) stack.at(-1).kids.push(tok);
  }
  const draw = (k) => typeof k === "string" ? k : k.mark === B0 ? html`<b>${k.kids.map(draw)}</b>` : k.mark === LI0 ? html`<span class="wli">${k.kids.map(draw)}</span>` : html`<code>${k.kids.map(draw)}</code>`;
  return top.kids.map(draw);
}
// One rule with the Conversation: "You" only for this viewer's own marked sends, a person's name for theirs, and "To <agent>"
// when unmarked: the wall never claims you typed something you didn't.
// Keyed rows (the conversation's messageKeys), so a read that adds a message adds one row and the others stay in place.
export function tileMessages(a, messages) {
  const shown = (messages ?? []).slice(-TILE_MESSAGES), keys = messageKeys(shown);
  // A network exchange matched to this agent by address alone says so on its agent's lines (exchangeMessages' addressOnly).
  return repeat(shown, (m, i) => keys[i], (m) => html`<div class="wmsg ${m.from === "me" ? "me" : ""} ${m.from === "other" ? "other" : ""}"><span class="lab lab2">${chatLabel(m, m.addressOnly ? byAddressOnly(a.name) : a.name, `To ${a.name}`)}${m.at ? " · " + ago2(m.at) : ""}</span><div class="wtx">${tileText(m.text)}</div></div>`);
}
/** An agent with no Chat record. Pi gets its own words; the link goes to the agent's own Terminal when it has one. */
export function noChatHtml(a, ctx) {
  const lead = a.app === "pi" ? "No chat to show. Pi agents don't keep a conversation Studio can read yet" : "This agent doesn't keep a conversation Studio can read yet";
  return a.capabilities?.terminal
    ? html`<p class="wnochat">${lead}, so follow this one in its terminal.</p><a class="btn ghost sm" href=${ctx.href({ agent: a.id, tab: "term" })}>Terminal →</a>`
    : html`<p class="wnochat">${lead}, so follow this one in the Terminal app.</p>`;
}

/** A network agent's exchanges as tile lines, oldest first: your request, then its answer; a request it sent you is its own line.
 *  An exchange matched to the agent by address alone (addressOnly) marks the agent's lines, so the tile doesn't say this agent
 *  wrote them. */
export function exchangeMessages(requests, previous = [], observedAt = Date.now()) {
  const old = new Map(previous.map((m) => [m.key, m])), events = [];
  const add = (key, from, text, at, addressOnly = false) => {
    const before = old.get(key), recorded = Date.parse(at);
    // Observation orders undated text only; it is never displayed as the answer's time.
    const orderAt = Number.isFinite(recorded) ? recorded : before?.text === text && Number.isFinite(before.orderAt) ? before.orderAt : observedAt;
    events.push({ key, from, text, at: Number.isFinite(recorded) ? at : "", orderAt, ...(addressOnly && from === "agent" ? { addressOnly: true } : {}) });
  };
  // The publisher lists newest updated exchanges first. This is the tie order when event times are unknown.
  for (const q of [...(requests ?? [])].reverse()) {
    const byAddress = q.addressOnly === true;
    add(`${q.id}:request`, q.direction === "received" ? "agent" : "me", typeof q.text === "string" ? q.text : q.summary ?? "", q.at ?? "", byAddress);
    if (q.direction !== "received" && q.answer) add(`${q.id}:answer`, "agent", q.answer, q.answeredAt ?? "", byAddress);
  }
  return events.sort((a, b) => a.orderAt - b.orderAt);
}
/** A network tile's status: the hub's recorded connection caveat, else the newest sent exchange's recorded state, else its check-in. */
export function netStatus(n, requests, now = Date.now()) {
  if (CONN[n.connection]) return CONN[n.connection];
  const sent = [...(requests ?? [])].filter((q) => q.direction !== "received").sort((x, y) => (Date.parse(y.at) || 0) - (Date.parse(x.at) || 0))[0];
  const st = sent ? sentStatus(sent, sent.addressOnly === true ? byAddressOnly(n.name) : n.name, n.app) : "";
  if (st) return st;
  if (sent?.answer) return Number.isFinite(Date.parse(sent.answeredAt)) ? `Done · ${ago2(sent.answeredAt, now)}` : "Done";
  return n.checkedInAt ? `Checked in · ${ago2(n.checkedInAt, now)}` : "Not known";
}
/** The line under the drawer's reply box: only recorded facts. A draft says it's kept; a network agent shows when
 *  it last checked in; otherwise the keys. Pickup is never inferred from the kind. */
export function replyHint(a, draft, now = Date.now()) {
  if (draft) return "Your text is kept here.";
  if (a.net?.checkedInAt) return `It last checked in ${ago2(a.net.checkedInAt, now) === "just now" ? "just now" : ago2(a.net.checkedInAt, now) + (/min$| h$/.test(ago2(a.net.checkedInAt, now)) ? " ago" : "")}.`;
  return "Enter for a new line · ⌘↵ sends";
}
/** The status line: Core's arbitrated activity first. 'Working · active <ago>' and 'Idle since
 *  <time>' come from the last observed activity (no working-span duration is recorded, so none is computed). Without activity: the
 *  process state. After a send: 'Sent · waiting for <agent>' until the recorded state changes. */
export function messageDelta(before, after) {
  if (!before?.length) return after.length;
  const old = before.map((m) => JSON.stringify(m)), next = after.map((m) => JSON.stringify(m));
  for (let overlap = Math.min(old.length, next.length); overlap > 0; overlap--)
    if (old.slice(-overlap).every((m, i) => m === next[i])) return next.length - overlap;
  return next.length;
}
export function statusLine(a, sent, now = Date.now()) {
  const text = currentStatus(a, sent, now), g = a.readAt ? ago2(a.readAt, now) : "";
  // A read under a minute old is current enough; "as of just now" flickered as a rig alternated fresh/stale.
  return g && g !== "just now" ? `${text} · as of ${/min$| h$/.test(g) ? g + " ago" : g}` : text;
}
function currentStatus(a, sent, now) {
  if (a.why) return stateWord(a);   // a failed rig read does not confirm its last observed activity
  if (sent) return `Sent · waiting for ${a.name}`;
  const job = a.working?.summary ? ` · ${a.working.summary}` : "";
  const act = a.about?.activity, at = a.about?.lastActivity;
  // 'active 14 min ago' (not 'active 14 min', which reads as a duration); 'active just now' under a minute.
  if (act === "working") { const g = at ? ago2(at, now) : ""; return g ? `Working${job} · active ${g === "just now" || !/min$| h$/.test(g) ? g : g + " ago"}` : `Working${job}`; }
  if (act === "idle") return (at ? `Idle since ${ago2(at, now) === "just now" ? "just now" : clock(at)}` : "Idle") + job;
  if (act === "needs-input") { const g = at ? ago2(at, now) : ""; return g && /min$| h$|^just now$/.test(g) ? `Needs input${job} · ${g}` : `Needs input${job}`; }
  return stateWord(a) + job;
}
const clock = (iso) => { const d = new Date(iso); return Number.isFinite(d.getTime()) ? (d.toDateString() === new Date().toDateString() ? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : d.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })) : ""; };

// Priority gets an immediate read; remaining slots go to the least recently selected IDs, with viewport preference only for ties.
export function readBatch(list, max, priority, visible, lastRead) {
  const ids = new Set(list.map((a) => a.id));
  for (const id of lastRead.keys()) if (!ids.has(id)) lastRead.delete(id);
  // With every rig
  // listed (224 agents), sorting ALL agents by least-recently-read put the visible tiles behind 214 never-read off-screen ones, so the page
  // never asked for them. A batch is only the open/focused tiles and the VISIBLE ones, rotating among them (visible-view reads);
  // before the first layout (nothing measured yet) it's the first tiles in wall order.
  const wanted = list.filter((a) => priority.has(a.id) || visible.has(a.id));
  const pool = wanted.length ? wanted : list.slice(0, max);
  const selected = [...pool].sort((a, b) => Number(priority.has(b.id)) - Number(priority.has(a.id))
    || (lastRead.get(a.id) ?? 0) - (lastRead.get(b.id) ?? 0)).slice(0, max);
  const stamp = Math.max(0, ...lastRead.values()) + 1;
  for (const a of selected) lastRead.set(a.id, stamp);
  return selected;
}

