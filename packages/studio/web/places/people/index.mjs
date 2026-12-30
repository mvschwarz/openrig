// @ts-check
// People. A network shows its people: you (with your role),
// then each person whose agents the network lists, with their locations and agents, and the network's machines; Invite people is
// everyone's (openrig.ai's own page, opened in this same tab: frame.mjs siteLinks). A machine shows the people who use it, the one you're
// viewing as marked. Nothing is invented: a count appears only when every part of it is known, a machine is never said to be a person's
// without a read saying so, and a list that can't be read says so.
import { html, render, nothing, mount, trusted, repeat } from "../../shell/tpl.mjs";
import { icon } from "../../kit/icons.mjs";
import { logoParts } from "../../kit/logos.mjs";
import { peopleOutcome, PEOPLE_WORDS, personSub } from "../../shell/people.mjs";
import { buildModel, hereSubOf, agentsLink, scopeKey, LWORDS } from "../agents/locations.mjs";
import { hereName } from "../agents/machines.mjs";

/** "Add me": a local Studio with no one set up names its person here. */
export const ADD_ME_WORDS = Object.freeze({
  ask: "Who uses this Studio? Add your name so your agents know who they're asking.",
  field: "Your name", button: "Add me", adding: "Adding…",
  done: (/** @type {string} */ name) => `You're on People as ${name}. When your agents need you, it shows in Needs you.`,
  failed: "That didn't go through. Try again.",
  // Someone was set up first (another tab): People shows them, and with one person Studio views as them.
  someone: "Someone is already set up on this Studio.",
});
/** The "Add me" form, in place of the Viewing as line while no one is set up: what was typed stays in the field (lit keeps it).
 * @param {{ suggest: string, adding: boolean, line: string }} o */
export function addMeTpl({ suggest, adding, line }) {
  return html`<p class="v2-sub" data-add-me-ask>${ADD_ME_WORDS.ask}</p><form class="or-form" data-add-me novalidate>
    <div class="or-field"><label for="pp-add-me-name">${ADD_ME_WORDS.field}</label><input class="or-input" id="pp-add-me-name" name="name" type="text" autocomplete="name" maxlength="60" required value=${suggest}></div>
    <button class="or-btn primary" type="submit" ?disabled=${adding} aria-busy=${adding ? "true" : nothing}>${adding ? ADD_ME_WORDS.adding : ADD_ME_WORDS.button}</button>
    ${line ? html`<p class="or-notice bad" role="status" data-add-me-said>${line}</p>` : nothing}</form>`;
}
/** A removal refused because the list is out of date: the person isn't here any more (the host's 404: someone removed them first), or
 *  someone else is under that id now (409 changed).
 *  @param {any} r the host's answer */
export const goneAlready = (r) => r?.ok === false && (r.status === 404 || (r.status === 409 && r.code === "changed"));

export const PWORDS = Object.freeze({
  title: "People", all: "All people", find: "Find a person", noMatch: "No one matches.",
  lede: (/** @type {string} */ network) => `Everyone in ${network || "your network"} can ask any connected agent for help. People bring their own agents.`,
  // One line under the title; the Viewing as pointer goes under "On this machine", where the choice is, and only with a choice.
  ledeHere: "The people who use this machine.",
  viewingHow: "Choose whose Needs you to see, under Viewing as in the account menu.",
  // One person: nobody to choose between, so no pointer to a Viewing as the account menu doesn't show.
  ledeOne: "The person who uses this machine.",
  invite: "Invite people",
  // The network's computers and Hosted machines, as openrig.ai lists them to a member: whose each one is isn't in that list, so no person.
  networkMachines: "Machines on the network",
  // The human bar: the Viewing as pointer only where there is a choice (two or more people); an empty machine list
  // never contradicts a person shown above it, so it says what the list is, not that no one is here.
  here: "On this machine", hereWhat: "The people who use this machine.", hereEmpty: "No one has been added to this machine yet.",
  // Remove a person this machine holds (anyone here; the host notes when and whom the page was viewing as). The host's answer is the line after.
  remove: "Remove", removeYes: "Remove", removeNo: "Keep them", removing: "Removing…", removeName: (/** @type {string} */ name) => `Remove ${name}`,
  removeConfirm: (/** @type {string} */ name) => `Remove ${name} from this machine? Agents here can't reach them, and nothing they send gets through. Adding them back later means setting them up again with rig gateway human add.`,
  removeFailed: "That didn't work just now. Try again in a moment.",
  netLink: "See them on openrig.ai →",
  inNetwork: (/** @type {string} */ network) => `In ${network || "your network"}`,
  you: "You", youMark: (/** @type {string} */ name) => `${name} (you)`, viewingAs: "Viewing as",
  hereOwner: "This machine's owner",
  role: { owner: "Owner", member: "Member" },
  locations: "Locations", agents: "Agents",
  count: (/** @type {number} */ n) => `${n} agent${n === 1 ? "" : "s"}`,
  more: (/** @type {number} */ n) => `and ${n} more in the locations`,
  stuck: "Setting up or stuck?", setupHelp: "Setup help →",
  // The network's part of People says the one outage line; nothing is kept here, so no time.
  netCant: "Can't reach the network right now.",
  // This Studio has no network module (a hosted Studio): its network's people are listed on openrig.ai, never a failure here.
  netElsewhere: (/** @type {string} */ name) => `${name ? `${name}'s` : "The network's"} people are listed on openrig.ai, not in this Studio.`,
  // The network names an agent's owner "the network owner" when it has no name for them: People says whose they are in words, never as
  // if it were a person's name.
  networkOwner: (/** @type {string} */ network) => `${network ? `${network}'s` : "The network's"} owner`,
});
const ROLE = /** @type {Record<string, string>} */ (PWORDS.role);

/** @typedef {{ key: string, name: string, sub: string, kind: string, count: number | null }} PLoc */
/** @typedef {{ key: string, name: string, you: boolean, role: string, email: string, count: number | null, locations: PLoc[], agents: any[] }} Person */

const NET = new Set(["chat", "coding", "personal", "elsewhere", "internet"]);
/**
 * The network's people, from the Agents page's own model (locations.mjs buildModel), so a person's agents are the ones the Agents page shows.
 * You: this machine's agents when it's yours (`owns`), the network's computers and hosted machines when you own the network (its list is
 * yours), and the network agents that are yours. Anyone else: the network agents listed as theirs. A member sees the network's computers
 * and hosted machines too, on one card of their own (the list doesn't say whose each one is). A count is given only when every location in
 * it has one.
 * @param {{ model: { locations: any[] } | null, role?: string, owns?: boolean, you?: { name?: string, email?: string } | null, hereKnown?: boolean, networkKnown?: boolean, placed?: boolean , here?: { name?: string, owner?: boolean } | null}} o
 *   here: this machine's owner, never the viewer (owner: they own the network). The card takes their name only when it's known for sure.
 *   placed: the network's agents were placed on their machines (the host's match answered), so a machine's count is known.
 * @returns {Person[]}
 */
export function peopleOf({ model, role = "", owns = false, you = null, here = null, hereKnown = true, networkKnown = true, placed = false }) {
  const locs = model?.locations ?? [];
  // A network agent the network calls "yours" is this machine's owner's (the bound seat's own person), never the viewer's: a member who
  // opens the owner's Studio sees them on the owner's card, not their own. An agent's card follows who brought it, never who's looking.
  /** @type {{ l: PLoc, rows: any[] }[]} */ const mine = [], machines = [], owners = [];
  const loc = (/** @type {any} */ l, /** @type {number | null} */ count) => ({ key: l.key, name: l.name, sub: l.sub ?? "", kind: l.kind, count });
  for (const l of locs) {
    if (l.kind === "here" && owns) mine.push({ l: loc(l, hereKnown ? l.rows.length : null), rows: l.rows });
    // The network's computers and hosted machines, with the network agents placed on them, so they aren't listed empty with the agents
    // under "Other agents". The network's owner's are theirs; a member's go on the network's machines card. Counted only when the
    // placement is known; a machine whose agents couldn't be read stays uncounted.
    else if (l.kind === "rig" || l.kind === "hosted") (role === "owner" ? mine : machines).push({ l: loc(l, placed && !l.why ? l.rows.length : null), rows: l.rows });
    else if (NET.has(l.kind)) { const rows = l.rows.filter((/** @type {any} */ r) => r.whose === "yours"); if (rows.length) (owns ? mine : owners).push({ l: loc(l, rows.length), rows }); }
  }
  const total = (/** @type {{ l: PLoc, rows: any[] }[]} */ ls) => (networkKnown && ls.every((x) => x.l.count !== null) ? ls.reduce((n, x) => n + (x.l.count ?? 0), 0) : null);
  // The agents shown first: the network's (named and personal), then this machine's, as the board lists them.
  // Two of one name read "<agent> · <where it runs>" (flat lists name the machine: "workshop-lead | workshop-lead" is ambiguous).
  const agentsOf = (/** @type {{ l: PLoc, rows: any[] }[]} */ ls) => {
    const all = [...ls.filter((x) => NET.has(x.l.kind)), ...ls.filter((x) => !NET.has(x.l.kind))].flatMap((x) => x.rows.map((r) => ({ r, where: x.l.name })));
    const n = new Map(); for (const { r } of all) n.set(r.name, (n.get(r.name) ?? 0) + 1);
    return all.map(({ r, where }) => ((n.get(r.name) ?? 0) > 1 ? { ...r, name: `${r.name} · ${where}` } : r));
  };
  /** @type {Person[]} */
  const out = [{ key: "you", name: you?.name || PWORDS.you, you: true, role: ROLE[role] ?? "", email: you?.email ?? "", count: total(mine), locations: mine.map((x) => x.l), agents: agentsOf(mine) }];
  /** @type {Map<string, { l: PLoc, rows: any[] }[]>} */ const byWho = new Map();
  for (const l of locs) if (NET.has(l.kind)) {
    /** @type {Map<string, any[]>} */ const here = new Map();
    for (const r of l.rows) if (r.whose && r.whose !== "yours" && r.whose !== "shared") { if (!here.has(r.whose)) here.set(r.whose, []); here.get(r.whose)?.push(r); }
    for (const [who, rows] of here) { if (!byWho.has(who)) byWho.set(who, []); byWho.get(who)?.push({ l: loc(l, rows.length), rows }); }
  }
  // The owner's own agents, seen by someone else: on the network owner's one card when this machine's owner owns the network (renamed as
  // that card is, below), else on a card of the owner's own name.
  const ownerKey = here?.owner ? "the network owner" : "";
  if (owners.length && ownerKey) { if (!byWho.has(ownerKey)) byWho.set(ownerKey, []); byWho.get(ownerKey)?.push(...owners); }
  for (const [who, ls] of [...byWho].sort(([a], [b]) => a.localeCompare(b)))
    out.push({ key: `n:${who}`, name: who, you: false, role: "", email: "", count: null, locations: ls.map((x) => x.l), agents: agentsOf(ls) });
  if (owners.length && !ownerKey) out.push({ key: "here-owner", name: here?.name || PWORDS.hereOwner, you: false, role: "", email: "", count: total(owners), locations: owners.map((x) => x.l), agents: agentsOf(owners) });
  if (machines.length) out.push({ key: "machines", name: PWORDS.networkMachines, you: false, role: "", email: "", count: total(machines), locations: machines.map((x) => x.l), agents: agentsOf(machines) });
  return out;
}

const roots = new WeakMap(), rootOf = (/** @type {any} */ el) => { let r = roots.get(el); if (!r || r.parentNode !== el) roots.set(el, (r = mount(el))); return r; };
const initial = (/** @type {string} */ name) => String(name ?? "?").trim().charAt(0).toUpperCase() || "?";
const LOC_ICON = /** @type {Record<string, string>} */ ({ hosted: "hosts", rig: "computer", machine: "computer", chat: "chat", coding: "terminal", personal: "agents", elsewhere: "computer", internet: "internet" });
const locIcon = (/** @type {PLoc} */ l) => (l.kind === "here" ? (l.sub === LWORDS.hosted ? "hosts" : "computer") : LOC_ICON[l.kind] ?? "computer");
const mark = (/** @type {string} */ app) => { const p = logoParts(app, { brand: true }); return trusted(`<span class="or-person-ic" aria-hidden="true">${p.html ? p.html : icon("agents", { size: 13 })}</span>`); };
const AGENTS_SHOWN = 5;

/** One person's card (the board's): who, their role, their locations and their agents. @param {Person} p @param {any} ctx */
export function personCard(p, ctx) {
  const shown = p.agents.slice(0, AGENTS_SHOWN), more = p.agents.length - shown.length;
  const sub = [p.email, p.count !== null && p.locations.length ? PWORDS.count(p.count) : ""].filter(Boolean).join(" · ");
  return html`<article class="or-card compact or-person" data-person=${p.key}><div class="or-person-head"><span class="or-avatar" aria-hidden="true">${initial(p.name)}</span><div class="or-person-who"><b class="or-person-name">${
      p.you ? PWORDS.youMark(p.name) : p.name}</b>${sub ? html`<span class="or-person-sub">${sub}</span>` : nothing}</div>${p.role ? html`<span class="or-chip or-person-role">${p.role}</span>` : nothing}</div>${
    p.locations.length ? html`<div class="or-person-row"><span class="or-person-lab">${PWORDS.locations}</span><div class="or-person-chips">${p.locations.map((l) => html`<a class="or-chip" href=${agentsLink({ scope: scopeKey.loc(l.key) })}>${
      trusted(`<span class="or-person-ic" aria-hidden="true">${icon(locIcon(l), { size: 13 })}</span>`)}${[l.name, l.sub, l.count !== null ? String(l.count) : ""].filter(Boolean).join(" · ")}</a>`)}</div></div>` : nothing}${
    shown.length ? html`<div class="or-person-row"><span class="or-person-lab">${PWORDS.agents}</span><div class="or-person-chips">${shown.map((a) => html`<a class="or-chip" href=${ctx.href({ agent: a.id })} title=${a.address || nothing} data-agent-address=${a.address || nothing}>${mark(a.app)}${a.name}</a>`)}${
      more > 0 ? html`<span class="or-person-more">${PWORDS.more(more)}</span>` : nothing}</div></div>` : nothing}</article>`;
}

/** The people who use this machine (Core's people; the account menu's Viewing as list), the one being viewed as marked, each with their
 *  address under the name where the host sends it, or their id when two share a name (personSub: two people of one name read apart).
 *  @param {{ state: string, people: any[], bound?: string[] } | null} people @param {string | null} [viewing] @param {string} [empty] */
/** @param {any} people @param {string | null} [viewing] @param {string} [empty]
 *  @param {{ asking: string | null, askName?: string | null, busy: string | null } | null} [rm] Remove: the person being confirmed and the
 *  name it asks about, the one being removed (none: no Remove) */
export function machineList(people, viewing = null, empty = /** @type {string} */ (PEOPLE_WORDS.empty), rm = null) {
  // On everyone this machine holds, the person viewed as too (no guards; Core's own remove decides).
  // Each Remove names whom it removes; while one removal runs, the others wait (disabled). Being confirmed: its question is its own row below.
  const removeCell = (/** @type {any} */ p) => !rm ? nothing : rm.busy === p.id ? html` <span class="muted" data-person-removing>${PWORDS.removing}</span>`
    : rm.asking === p.id ? nothing
    : html` <button class="or-link" type="button" data-person-remove=${p.id} aria-label=${PWORDS.removeName(String(p.name || p.id))} ?disabled=${!!rm.busy}>${PWORDS.remove}</button>`;
  // The confirm, its own full-width row under the person (in the actions cell its long line squeezed every name out of view), one group a
  // screen reader reads with its question. The way out first, the red verb last, which names whom it removes: the name it asked about
  // when it opened, so a refresh meanwhile can't change whom it names.
  const askRow = (/** @type {any} */ p) => !rm || rm.asking !== p.id ? nothing : ((/** @type {string} */ asked) => html`<tr class="pp-remove-row"><td class="wrap" colspan="2"><div class="pp-remove-ask" role="group" aria-labelledby=${`pp-remove-q-${p.id}`} data-person-remove-ask=${p.id}><span id=${`pp-remove-q-${p.id}`}>${PWORDS.removeConfirm(asked)}</span> <button class="or-btn small" type="button" data-person-remove-no=${p.id}>${PWORDS.removeNo}</button> <button class="or-btn danger small" type="button" data-person-remove-yes=${p.id} aria-label=${PWORDS.removeName(asked)}>${PWORDS.removeYes}</button></div></td></tr>`)(String(rm.askName || p.name || p.id));
  return !people ? html`<p class="v2-sub">${PEOPLE_WORDS.loading}</p>` : people.state === "failed" ? html`<p class="v2-sub">${PEOPLE_WORDS.failed}</p>`
    : people.people.length ? html`<div class="or-table-wrap"><table class="or-table dense"><tbody>${people.people.map((p) => html`<tr data-person=${`m:${p.id}`}><td><span class="v2-who"><span class="or-avatar" aria-hidden="true">${initial(p.name)}</span>${p.name}</span>${
      personSub(p, people.people, { ids: !!people.bound }) ? html`<span class="or-person-sub">${personSub(p, people.people, { ids: !!people.bound })}</span>` : nothing}</td><td class="actions">${
      viewing && p.id === viewing ? html`<span class="or-chip">${PWORDS.viewingAs}</span>` : nothing}${removeCell(p)}</td></tr>${askRow(p)}`)}</tbody></table></div>`
    : html`<p class="v2-sub">${empty}</p>`;
}

/** The People page's own refresh: every 30 s while visible; the sidebar redraws on PEOPLE_FRESH. */
export const PEOPLE_POLL_MS = 30_000, PEOPLE_FRESH = "studio-people-fresh";
/** The page, as a template.
 * @param {{ network: string, invite: string, people: { state: string, people: any[], addSelf?: { suggest: string } } | null, persons?: Person[] | null, notes?: string[],
 *   help?: string, viewing?: string | null, only?: string, ctx?: any,
 *   netLink?: string, addMe?: { adding: boolean, line: string }, added?: string, someone?: boolean,
 *   remove?: { asking: string | null, busy: string | null, line: string, bad: boolean } | null }} o */
// addMe: "Add me" on a local Studio with no one set up (the host's addSelf): { adding, line }; added: the name just added, for its line.
export function peopleTpl({ network, invite, people, persons = null, notes = [], help = "", viewing = null, only = "", ctx = { href: () => "" }, netLink = "",
  addMe = { adding: false, line: "" }, added = "", someone = false, remove = /** @type {{ asking: string | null, busy: string | null, line: string, bad: boolean } | null} */ (null) }) {
  const cards = persons ? persons.filter((p) => !only || p.key === only) : [];
  const one = (people?.people?.length ?? 0) === 1;
  const choice = (people?.people?.length ?? 0) >= 2;
  // No one set up: "Add me" stands where the list and its Viewing as line go (there's no one to choose yet).
  const asking = !!people?.addSelf && people.state === "ok" && !people.people.length;
  const machine = html`<section class="v2-panel"><h2 class="v2-panelh">${PWORDS.here}</h2>${added ? html`<p class="or-notice" role="status" data-add-me-done>${ADD_ME_WORDS.done(added)}</p>` : someone ? html`<p class="or-notice" role="status" data-add-me-someone>${ADD_ME_WORDS.someone}</p>` : nothing}${
    network ? html`<p class="v2-sub">${one ? PWORDS.ledeOne : PWORDS.hereWhat}</p>` : nothing}${
    // The removal's line stands above both: removing the last person here turns this panel to Add me, and that line is the one for it.
    remove?.line ? html`<p class=${remove.bad ? "or-notice bad" : "or-notice"} role=${remove.bad ? "alert" : "status"} tabindex="-1" data-person-removed>${remove.line}</p>` : nothing}${asking ? addMeTpl({ suggest: people.addSelf.suggest ?? "", adding: addMe.adding, line: addMe.line })
    : html`${choice ? html`<p class="v2-sub">${PWORDS.viewingHow}</p>` : nothing}${machineList(people, viewing, PWORDS.hereEmpty, remove)}`}</section>`;
  return html`<div class="v2-page pp-page" data-people><header class="v2-head"><div class="v2-headtext"><h1 class="v2-title">${PWORDS.title}</h1><p class="v2-sub">${network ? PWORDS.lede(network) : one ? PWORDS.ledeOne : PWORDS.ledeHere}</p></div>${
    invite ? html`<div class="v2-switches"><a class="or-btn primary" href=${invite} data-invite>${trusted(icon("add", { size: 14 }))}${PWORDS.invite}</a></div>` : nothing}</header>${
    // One notice for the page's status lines (four loose sentences read as a wall), with the way to the network's people.
    notes.length ? html`<div class="or-notice pp-notes" role="note">${notes.map((n) => html`<p>${n}${netLink && n.includes("openrig.ai") ? html` <a href=${netLink}>${PWORDS.netLink}</a>` : nothing}</p>`)}</div>` : nothing}${repeat(cards, (p) => p.key, (p) => personCard(p, ctx))}${
    !only || only.startsWith("m:") ? machine : nothing}${help ? html`<p class="or-help-line">${PWORDS.stuck} <a href=${help}>${PWORDS.setupHelp}</a></p>` : nothing}</div>`;
}

/** The sidebar: Find a person, All people, the network's people (your role, and a count only where it's whole), and the machine's people.
 * @param {{ network: string, persons: Person[] | null, people: { state: string, people: any[], bound?: string[] } | null, only: string, query: string, viewing?: string | null }} o */
export function sideTpl({ network, persons, people, only, query, viewing = null }) {
  const q = query.trim().toLowerCase(), hit = (/** @type {string} */ n) => !q || n.toLowerCase().includes(q);
  const row = (/** @type {string} */ key, /** @type {string} */ name, /** @type {string} */ meta, /** @type {string} */ count) =>
    html`<div class="or-tree-row" data-level="0" data-key=${key}><a class="or-tree-item" href=${`/people/${encodeURIComponent(key)}`} aria-current=${only === key ? "page" : nothing}><span class="or-tree-label">${name}${
      meta ? html` <span class="or-tree-sub">· ${meta}</span>` : nothing}</span>${count ? html`<span class="or-tree-count">${count}</span>` : nothing}</a></div>`;
  const net = (persons ?? []).filter((p) => hit(p.name)), here = (people?.people ?? []).filter((p) => hit(String(p.name ?? "")));
  const all = (persons?.length ?? 0) + (persons ? 0 : people?.people.length ?? 0);
  return html`<nav class="or-tree pp-tree" aria-label=${PWORDS.title}><div class="or-tree-row" data-level="0" data-key="all"><a class="or-tree-item" href="/people" aria-current=${only ? nothing : "page"}><span class="or-tree-icon" aria-hidden="true">${
      trusted(icon("people", { size: 14 }))}</span><span class="or-tree-label"><b>${PWORDS.all}</b></span>${all ? html`<span class="or-tree-count">${all}</span>` : nothing}</a></div>${
    persons ? html`<h3 class="or-tree-head">${PWORDS.inNetwork(network)}</h3>${net.map((p) => row(p.key, p.you ? PWORDS.youMark(p.name) : p.name, p.role, p.count !== null && p.locations.length ? String(p.count) : ""))}` : nothing}${
    people?.people.length ? html`<h3 class="or-tree-head">${PWORDS.here}</h3>${here.map((p) => row(`m:${p.id}`, String(p.name ?? ""), [personSub(p, people.people, { ids: !!people.bound }), viewing && p.id === viewing ? PWORDS.viewingAs : ""].filter(Boolean).join(" · "), ""))}` : nothing}${
    q && !net.length && !here.length ? html`<p class="v2-sub pp-none">${PWORDS.noMatch}</p>` : nothing}</nav>`;
}

// One set of reads per render, shared by the sidebar and the main area (keyed by the render's reader, as the Agents page does).
const shared = new WeakMap();
/** @param {any} ctx */
function dataOf(ctx) {
  let d = shared.get(ctx.api); if (d) return d;
  d = {
    people: Promise.resolve(ctx.api("/api/studio/people")).then(peopleOutcome, () => peopleOutcome(null)),
    networkRead: null,
    /** Read everything again (the page's 30 s refresh): a colleague who just opened this Studio shows without a reload. */
    again() {
      d.people = Promise.resolve(ctx.api("/api/studio/people")).then(peopleOutcome, () => peopleOutcome(null));
      d.networkRead = null;
    },
    // The network's reads, shared between both panes.
    network() {
      if (typeof ctx.has === "function" && !ctx.has("network")) return Promise.resolve([null, null]);
      return d.networkRead ??= Promise.all([
        Promise.resolve(ctx.api("/api/studio/agents")).catch(() => ({ ok: false })),
        Promise.resolve(ctx.api("/api/studio/network")).catch(() => ({ ok: false })),
      ]);
    },
  };
  shared.set(ctx.api, d);
  return d;
}
/** The name of the network this Studio is on: the one Core's binding names. @param {any} _ctx @param {any} net */
const netNameOf = (_ctx, net) => (net && net.ok !== false && typeof net.network?.name === "string" ? net.network.name.slice(0, 120) : "");
/** Invite people: openrig.ai's own page for the network (the shell's siteLinks), or "" when none is known. @param {any} ctx */
export function inviteFor(ctx) {
  return ctx.cloud?.invite ?? "";
}
/** The network's people now, from the reads. null with no network. @param {any} ctx @param {any} roster @param {any} net */
function personsNow(ctx, roster, net) {
  if (!net || net.ok === false) return null;
  const owns = typeof ctx.has === "function" && ctx.has("owner");
  const hereKnown = !!roster && roster.ok !== false && Array.isArray(roster.agents) && !roster.partial && !roster.unreadRigs?.length;
  const networkKnown = !!net && net.ok !== false && Array.isArray(net.agents) && !net.membersIncomplete && !net.bounded;
  const model = buildModel({ hereName: hereName(ctx), hereSub: hereSubOf(ctx), agents: roster && roster.ok !== false ? roster.agents ?? [] : [], net: net?.notSetUp === true ? null : net, roster });
  const v = ctx.viewer ?? null, me = /** @type {any} */ (ctx.me);
  // Through Core's binding the network's agents are known; its people are listed on openrig.ai.
  const peopleNote = networkKnown ? [PWORDS.netElsewhere(net?.network?.name ?? "")] : [];
  const name = netNameOf(ctx, net);
  // Someone who doesn't own this machine and has no agents on the network gets no "(you)" card. The network's "the network owner" is
  // named as the owner, in words.
  // This machine's owner, as a member viewing it reads them: the network's owner (the hub labels the owner's own seats "The owner's …"),
  // else their own name.
  const ownsNetwork = Array.isArray(net?.agents) && net.agents.some((/** @type {any} */ a) => a?.owner?.role === "yours" && /^The (?:network )?owner's /.test(String(a?.label ?? "")));
  const persons = peopleOf({ model, owns, hereKnown, networkKnown, you: { name: v?.name || me?.name || "", email: v?.email ?? "" },
    here: { ...(ownsNetwork ? { owner: true } : {}) } })
    .filter((p) => !(p.you && !owns && !p.locations.length && !p.agents.length))
    .map((p) => (!p.you && /^the network owner$/i.test(p.name) ? { ...p, name: PWORDS.networkOwner(name), role: ROLE.owner } : p));
  return { network: name, persons,
    notes: [...new Set([...model.notes.map((n) => (typeof n === "string" ? n : n.words)).filter((n) => n !== roster?.why), ...(!hereKnown && (owns || roster?.why) ? ["The agents on this machine can't be read right now."] : [])   /* never a server reason as page text: the roster's why is the host's, not the person's */, ...(!networkKnown ? [net?.notSetUp === true ? PWORDS.netElsewhere("") : PWORDS.netCant] : []), ...peopleNote])] };
}

export default /** @satisfies {import("../../types").Place} */ ({
  id: "people", label: "People", glyph: "people", order: 35, sideButton: "People",
  parse(segments) { return segments.length > 1 ? null : segments.length ? { who: segments[0] } : {}; },
  href(r = {}) { return r.who ? `/${encodeURIComponent(r.who)}` : ""; },
  async sidebar(el, route, ctx, signal) {
    const root = rootOf(el), d = dataOf(ctx);
    let query = "", persons = /** @type {Person[] | null} */ (null), people = /** @type {any} */ (null), netName = "";
    const draw = () => {
      if (signal.aborted) return;
      render(html`<div class="v2-side"><label class="or-search">${trusted(icon("search", { size: 14 }))}<input type="search" placeholder=${PWORDS.find} aria-label=${PWORDS.find} autocomplete="off" .value=${query}
        @input=${(/** @type {any} */ e) => { query = e.target.value; draw(); }}></label>${sideTpl({ network: netName, persons, people, only: route.who ?? "", query, viewing: ctx.person ?? null })}</div>`, root);
    };
    const read = async () => {
      const [p, [r, n]] = await Promise.all([d.people, d.network()]); if (signal.aborted) return;
      people = p; netName = netNameOf(ctx, n); persons = personsNow(ctx, r, n)?.persons ?? null; draw();
    };
    globalThis.document?.addEventListener(PEOPLE_FRESH, read, { signal });
    draw(); await read();
  },
  async main(el, route, ctx, signal) {
    const root = rootOf(el), d = dataOf(ctx);
    let people = /** @type {any} */ (null), roster = /** @type {any} */ (null), net = /** @type {any} */ (null), read = false;
    // "Add me" (a local Studio with no one set up): pressed, the host's refusal, and the name once added.
    const me = { adding: false, line: "", added: "", someone: false };
    // Remove: the person being confirmed and the name it asks about, the one being removed, and the host's line for the last one.
    const rm = { asking: /** @type {string | null} */ (null), askName: /** @type {string | null} */ (null), busy: /** @type {string | null} */ (null), line: "", bad: false };
    const draw = () => {
      if (signal.aborted) return;
      const now = read ? personsNow(ctx, roster, net) : null;
      const shownNet = now?.network || "";
      render(peopleTpl({ network: shownNet, invite: inviteFor(ctx), people, persons: now?.persons ?? null, notes: now?.notes ?? [],
        help: ctx.cloud?.help ?? "", viewing: ctx.person ?? null, only: route.who ?? "", ctx,
        netLink: ctx.cloud?.site && ctx.cloud?.net ? `${ctx.cloud.site}/account?n=${encodeURIComponent(ctx.cloud.net)}&view=people` : "", addMe: me, added: me.added, someone: me.someone, remove: rm }), root);
    };
    root.addEventListener?.("click", async (e) => {
      const t = /** @type {any} */ (e.target);
      const ask = t?.closest?.("[data-person-remove]"), yes = t?.closest?.("[data-person-remove-yes]"), no = t?.closest?.("[data-person-remove-no]");
      // Focus follows the confirm: into it on Remove, back to that person's Remove on Keep them, to the host's line once it answers.
      const focus = (/** @type {string} */ sel) => /** @type {HTMLElement | null} */ (root.querySelector?.(sel) ?? null)?.focus?.();
      const esc = (/** @type {string} */ v) => (globalThis.CSS?.escape ? CSS.escape(v) : v.replace(/["\\]/g, "\\$&"));
      // The name is taken as the confirm opens: Yes sends the person it asked about, and the host refuses anyone else listed under that id.
      if (ask) { if (rm.busy) return; const id = ask.getAttribute("data-person-remove"); rm.asking = id; rm.askName = String(/** @type {any} */ (people)?.people?.find?.((/** @type {any} */ p) => p?.id === id)?.name || id); rm.line = ""; draw(); focus(`[data-person-remove-no="${esc(id)}"]`); return; }
      if (no) { const id = no.getAttribute("data-person-remove-no"); rm.asking = null; rm.askName = null; draw(); focus(`[data-person-remove="${esc(id)}"]`); return; }
      if (!yes || rm.busy) return;
      const id = yes.getAttribute("data-person-remove-yes"), name = rm.askName; rm.asking = null; rm.askName = null; rm.busy = id; rm.line = ""; draw();
      const r = await Promise.resolve(ctx.api("/api/studio/people/remove", { method: "POST", body: { person: id, name } })).catch(() => null);
      rm.busy = null;
      if (!r || r.ok === false) {
        rm.line = typeof r?.why === "string" && r.why ? r.why : PWORDS.removeFailed; rm.bad = true;
        // Already gone (another tab or person removed them first): People reads again, so the list stops showing them.
        if (goneAlready(r)) { d.again(); await refresh(); globalThis.document?.dispatchEvent(new Event(PEOPLE_FRESH)); } else draw();
        focus("[data-person-removed]"); return;
      }
      rm.line = typeof r.said === "string" ? r.said : ""; rm.bad = false;
      // Removed: People reads again, and the shell re-reads who's viewing.
      globalThis.document?.dispatchEvent(new Event("studio-person-changed"));
      d.again(); await refresh(); globalThis.document?.dispatchEvent(new Event(PEOPLE_FRESH));
      focus("[data-person-removed]");
    }, { signal });
    // Escape in the confirm is Keep them: it closes, and focus goes back to that person's Remove.
    root.addEventListener?.("keydown", (e) => {
      const ask = /** @type {any} */ (e).key === "Escape" ? /** @type {any} */ (e.target)?.closest?.("[data-person-remove-ask]") : null;
      if (!ask || rm.busy) return;
      const id = ask.getAttribute("data-person-remove-ask"); rm.asking = null; rm.askName = null; draw();
      /** @type {HTMLElement | null} */ (root.querySelector?.(`[data-person-remove="${globalThis.CSS?.escape ? CSS.escape(id) : id}"]`) ?? null)?.focus?.();
    }, { signal });
    // "Add me": the host adds the person in Core and makes them this browser's Viewing as; People reads again and the shell re-reads who's
    // viewing (the "studio-person-changed" event), so Needs you shows them.
    root.addEventListener?.("submit", async (e) => {
      const form = /** @type {HTMLFormElement | null} */ (/** @type {any} */ (e.target)?.closest?.("[data-add-me]"));
      if (!form) return;
      e.preventDefault();
      if (me.adding) return;
      const name = String(/** @type {HTMLInputElement | null} */ (form.querySelector("input[name=name]"))?.value ?? "").trim();
      me.adding = true; me.line = ""; draw();   // pressed: Adding… at once
      const r = await Promise.resolve(ctx.api("/api/studio/people/self", { method: "POST", body: { name } })).catch(() => null);
      me.adding = false;
      // Someone was set up first (another tab): read People again, so the form goes and they show, with the line that says so.
      if (r?.reason === "someone") { me.someone = true; globalThis.document?.dispatchEvent(new Event("studio-person-changed")); d.again(); await refresh(); globalThis.document?.dispatchEvent(new Event(PEOPLE_FRESH)); return; }
      if (!r || r.ok === false) { me.line = typeof r?.why === "string" && r.why ? r.why : ADD_ME_WORDS.failed; draw(); return; }
      me.added = typeof r.name === "string" && r.name ? r.name : name;
      globalThis.document?.dispatchEvent(new Event("studio-person-changed"));
      d.again(); await refresh(); globalThis.document?.dispatchEvent(new Event(PEOPLE_FRESH));
    }, { signal });
    const refresh = async () => {
      [people, [roster, net]] = await Promise.all([d.people, d.network()]); if (signal.aborted) return;
      read = true; draw();
    };
    draw(); await refresh();
    // The people here change while it's open (a colleague becomes a person here on their first visit): read again
    // every 30 s while the page is visible, and tell the sidebar, which shares the reads.
    let timer = /** @type {any} */ (null);
    const tick = () => { timer = setTimeout(async () => {
      if (signal.aborted) return;
      if (globalThis.document?.visibilityState !== "hidden") { d.again(); await refresh(); globalThis.document?.dispatchEvent(new Event(PEOPLE_FRESH)); }
      if (!signal.aborted) tick();
    }, PEOPLE_POLL_MS); timer?.unref?.(); };
    signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    tick();
  },
});
