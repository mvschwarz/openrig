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
import { bringMain, BRING_WORDS } from "./notes.mjs";

/** One invite for both, from inside the Studio (behind a door): the network and the Studio stay two relationships, each removed on its
 *  own. The box is CHECKED here; the result line comes from the door's answer (the network's own words). */
export const INVITE_WORDS = Object.freeze({
  button: "Invite people", email: "Email", name: "Name (optional)", sending: "Sending…",
  // A network's placeholder name reads lowercase mid-sentence; a real name stays as typed. Which one it is comes from the switcher's flag
  // (the network's unnamed flag); only without it (a door that sends none, or a Studio's deskName: "Your network", "A network on
  // <site>") by its words.
  alsoNetwork: (/** @type {string} */ n, /** @type {boolean | undefined} */ unnamed = undefined) =>
    `Also add them to ${(unnamed ?? /^(Your network$|A network on )/.test(n)) ? n[0].toLowerCase() + n.slice(1) : n}`,
  fullControl: (/** @type {string} */ m) => `They get full control of ${m}, as you have.`,
  // When the door couldn't ask the network, or the viewer's pass ended.
  signIn: "Sign in to this Studio again, then invite them.",
  failed: "That didn't go through. Nothing was sent. Try again.",
  // No answer, or one that doesn't say (a server error, a timeout): the invite may have gone, so never "Try again" outright.
  unknown: "That couldn't be confirmed, so it may have been sent. Check who can open this Studio before you send it again.",
});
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
  role: { owner: "Owner", member: "Member" },
  locations: "Locations", agents: "Agents",
  count: (/** @type {number} */ n) => `${n} agent${n === 1 ? "" : "s"}`,
  more: (/** @type {number} */ n) => `and ${n} more in the locations`,
  stuck: "Setting up or stuck?", setupHelp: "Setup help →",
  // The network's part of People says the one outage line; nothing is kept here, so no time.
  netCant: "Can't reach the network right now.",
  // This Studio has no network module (a hosted Studio): its network's people are listed on openrig.ai, never a failure here.
  netElsewhere: (/** @type {string} */ name) => `${name ? `${name}'s` : "The network's"} people are listed on openrig.ai, not in this Studio.`,
  // Everyone who can open this Studio: a person the workspace admitted, not yet a person here, is listed too.
  // Everyone admitted is a person here from their first visit: no setup step, so each row says what they can do.
  canOpen: "Can open this Studio", canOpenWhat: "Each one can answer what agents ask from the first time they open it.",
  canAnswer: "Can open this Studio and answer what agents ask", notYet: "Can open this Studio · hasn't opened it yet",
  // The viewer themselves, open now but not yet a person here: making them one didn't work this time; the host tries again after a minute.
  youNotYet: "Can open this Studio · not a person here yet. Reload in a minute to try again.",
  invited: "Invited · hasn't opened this Studio yet", ownerRole: "Owner",
  // The door answered but the list didn't come: never "everyone" over the viewer alone.
  canOpenUnread: "The full list of who can open this Studio couldn't be read right now. Reload to try again.",
  // The door's list came, but the people here didn't: who can open it is known, whether each is a person here yet isn't.
  canOpenHereUnread: "Who among them is already a person here couldn't be read right now. Reload to try again.",
  hereUnknown: "Can open this Studio",
  // The network's people, as the door's read gives them (the owner's view): a member with no name, and one invited but not joined yet.
  unnamedMember: "A member with no name yet", invitedMember: "Invited",
  // A Studio with no door (Core on its own, local only: it listens on this computer alone): who can open it, truthfully the computer, never
  // a person (another account on the same computer reaches it too).
  canOpenHere: "Only this computer. Studio opens here and nowhere else, so anyone using this computer can open it.",
  // Core also answers at an address other devices reach (a tailnet or a local network address), with no sign-in in front of it.
  // A door of the host's own (Core configured with one) that isn't the sign-in door: it decides who opens Studio, and doesn't say here.
  canOpenDoor: "Whoever this Studio's door lets in. The door decides who can open it, and its list isn't shown here.",
  canOpenReach: "Anyone who can reach this Studio's address. It has no sign-in in front of it, so this computer and the devices that reach it on your network can open it.",
  // The network's members with a role (the network sends it): the owner's is said beside their name, plain attribution.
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
 * @param {{ model: { locations: any[] } | null, role?: string, owns?: boolean, you?: { name?: string, email?: string } | null, hereKnown?: boolean, networkKnown?: boolean, placed?: boolean }} o
 *   placed: the network's agents were placed on their machines (the host's match answered), so a machine's count is known.
 * @returns {Person[]}
 */
export function peopleOf({ model, role = "", owns = false, you = null, hereKnown = true, networkKnown = true, placed = false }) {
  const locs = model?.locations ?? [];
  /** @type {{ l: PLoc, rows: any[] }[]} */ const mine = [], machines = [];
  const loc = (/** @type {any} */ l, /** @type {number | null} */ count) => ({ key: l.key, name: l.name, sub: l.sub ?? "", kind: l.kind, count });
  for (const l of locs) {
    if (l.kind === "here" && owns) mine.push({ l: loc(l, hereKnown ? l.rows.length : null), rows: l.rows });
    // The network's computers and hosted machines, with the network agents placed on them, so they aren't listed empty with the agents
    // under "Other agents". The network's owner's are theirs; a member's go on the network's machines card. Counted only when the
    // placement is known; a machine whose agents couldn't be read stays uncounted.
    else if (l.kind === "rig" || l.kind === "hosted") (role === "owner" ? mine : machines).push({ l: loc(l, placed && !l.why ? l.rows.length : null), rows: l.rows });
    else if (NET.has(l.kind)) { const rows = l.rows.filter((/** @type {any} */ r) => r.whose === "yours"); if (rows.length) mine.push({ l: loc(l, rows.length), rows }); }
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
  for (const [who, ls] of [...byWho].sort(([a], [b]) => a.localeCompare(b)))
    out.push({ key: `n:${who}`, name: who, you: false, role: "", email: "", count: null, locations: ls.map((x) => x.l), agents: agentsOf(ls) });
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
    // Your own card: what OpenRig learned to bring you (your Needs you notes), to read and change.
    p.you && ctx?.href ? html`<div class="or-person-row" data-bring-link><span class="or-person-lab">${BRING_WORDS.notesLab}</span><a class="or-link" href=${ctx.href({ people: { who: "you", notes: true } })}>${BRING_WORDS.title}</a></div>` : nothing}${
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
// The door's list of everyone who can open this Studio (the owner and collaborators, for THIS viewer's pass): GET /.openrig/signin/people,
// beside the switcher. Kept field by field as the door does; anything else, or no door, reads as not known (null), never as nobody.
export const PEOPLE_PATH = "/.openrig/signin/people";
/** @param {any} body @returns {{ email: string, role: "owner" | "collaborator", state: "admitted" | "pending" }[] | null} */
export function everyoneFrom(body) {
  if (!body || body.ok !== true || !Array.isArray(body.people)) return null;
  const out = [], seen = new Set();
  for (const x of body.people.slice(0, 500)) {
    const email = typeof x?.email === "string" && x.email.length <= 320 && x.email.includes("@") ? x.email.toLowerCase() : null;
    // Every role the door names is someone who can open it: Owner is marked, any other role is a plain row (never dropped).
    const role = typeof x?.role === "string" && /^[a-z][a-z_-]{0,31}$/.test(x.role) ? x.role : "member";
    if (!email || seen.has(email) || !["admitted", "pending"].includes(x.state)) continue;
    seen.add(email); out.push({ email, role, state: x.state });
  }
  return out;
}
/** The door's list: { list } when it answered with one; null when there's no door, so the viewer alone is all there is to show; { failed:
 *  true } when it was asked and the list didn't come (a refusal, a 502, an answer not in shape, no answer, or a door without the route: 404),
 *  so the page says it couldn't be read rather than implying nobody else (never the owner alone under "Everyone who can open
 *  this Studio" while a colleague is admitted).
 * @param {{ behindDoor: boolean, fetchImpl?: typeof fetch }} o @returns {Promise<{ list: ReturnType<typeof everyoneFrom> & any[] } | { failed: true } | null>} */
// A door read that hangs (the network not answering) ends after DOOR_READ_MS as "couldn't be read",
// never a page left loading.
export const DOOR_READ_MS = 8_000;
const doorSignal = () => (typeof AbortSignal?.timeout === "function" ? { signal: AbortSignal.timeout(DOOR_READ_MS) } : {});
export async function readEveryone({ behindDoor, fetchImpl = fetch }) {
  if (!behindDoor) return null;
  try {
    const r = await fetchImpl(PEOPLE_PATH, { credentials: "same-origin", cache: "no-store", headers: { accept: "application/json" }, ...doorSignal() });
    const list = r.status === 200 ? everyoneFrom(await r.json()) : null;
    return list ? { list } : { failed: true };
  } catch { return { failed: true }; }
}
// The network's people, for everyone admitted to this Studio: the door's GET
// /.openrig/signin/network-people (the network's members; a Studio's network otherwise comes from Core's binding, which carries agents only).
// No door, an older door without the route (404), or a pass the door won't take (403, a reviewer's): null, and People says the network's
// people are listed on the network's own page, as before. Asked and the list didn't come: { failed: true }.
export const NETWORK_PEOPLE_PATH = "/.openrig/signin/network-people";
/** @param {any} body @returns {{ network: { id: string, name: string } | null, people: { name: string, state: "joined" | "invited", role?: "owner" | "member" }[] } | null} */
export function networkPeopleFrom(body) {
  if (!body || body.ok !== true || !Array.isArray(body.people)) return null;
  const n = body.network, network = n && typeof n.id === "string" && n.id ? { id: n.id, name: typeof n.name === "string" ? n.name.slice(0, 120) : "" } : null;
  const people = [];
  for (const x of body.people.slice(0, 500)) if (x && typeof x.name === "string" && x.name.length <= 120 && (x.state === "joined" || x.state === "invited")) people.push({ name: x.name.trim(), state: x.state, ...(x.role === "owner" || x.role === "member" ? { role: x.role } : {}) });
  return { network, people };
}
// The network's members are their own read: a door, or a Studio whose host says it answers this path (info.networkPeople: the
// network profile, which has no door and no in-place invite). The same path either way.
/** @param {{ behindDoor: boolean, networkPeople?: boolean, fetchImpl?: typeof fetch }} o */
export async function readNetworkPeople({ behindDoor, networkPeople = false, fetchImpl = fetch }) {
  if (!behindDoor && !networkPeople) return null;
  try {
    const r = await fetchImpl(NETWORK_PEOPLE_PATH, { credentials: "same-origin", cache: "no-store", headers: { accept: "application/json" }, ...doorSignal() });
    if (r.status === 404 || r.status === 403) return null;
    const v = r.status === 200 ? networkPeopleFrom(await r.json()) : null;
    return v ?? { failed: true };
  } catch { return { failed: true }; }
}
/** The signed-in person is one card: theirs, with the agents the network lists under their name (an owner's, a member's), and Owner
 *  beside it when they own the network. Never "Rowan (you)" with no agents above "Rowan · Owner" holding Rowan's own chat, nor a collaborator
 *  behind a door shown as "Ben (you)" above "Ben" holding Ben's own agent.
 *  @param {Person[]} persons @param {string} ownerName the members list's owner, or ""
 *  @param {{ named?: boolean, mayOwn?: boolean }} [o] named: the viewer has a name of their own; mayOwn: they may be the owner here */
export function oneYou(persons, ownerName, { named = true, mayOwn = true } = {}) {
  const you = persons.find((p) => p.you), key = String(you?.name ?? "").trim().toLowerCase();
  // A viewer known by no name of their own (the card says "You") matches nobody: never another card, never the owner's.
  if (!you || !key || !named) return persons;
  // Behind a door only the door's owner is the owner: anyone else sharing the owner's name keeps their own card and role.
  const owner = mayOwn && !!ownerName && ownerName.trim().toLowerCase() === key;
  const theirs = persons.find((p) => !p.you && p.name.trim().toLowerCase() === key && (mayOwn || p.role !== ROLE.owner));
  if (!theirs) return owner ? persons.map((p) => (p === you ? { ...p, role: ROLE.owner } : p)) : persons;
  const keys = new Set(you.locations.map((l) => l.key));
  const merged = { ...you, role: owner || theirs.role === ROLE.owner ? ROLE.owner : you.role || theirs.role,
    locations: [...you.locations, ...theirs.locations.filter((l) => !keys.has(l.key))], agents: [...you.agents, ...theirs.agents],
    count: you.count === null || theirs.count === null ? null : you.count + theirs.count };
  return persons.filter((p) => p !== theirs).map((p) => (p === you ? merged : p));
}
/** The network's people as People cards, after the ones the agents already name: each member by name (an invited one says so), never twice.
 *  @param {Person[]} persons @param {ReturnType<typeof networkPeopleFrom>} np @returns {Person[]} */
export function withNetworkPeople(persons, np) {
  if (!np?.people?.length) return persons;
  // The viewer's own card counts by its name too: a member listed under the viewer's name is them (never "Rowan (you)" and "Rowan").
  const seen = new Set(persons.map((p) => p.name.toLowerCase())), out = [...persons];
  // One person listed twice (a joined membership beside an older invitation still pending): the joined one wins.
  const ordered = [...np.people].sort((a, b) => Number(b.state === "joined") - Number(a.state === "joined"));
  // Each card's key (it goes in the page's address) comes from the member, never their place in this read: the network sends no id, and a
  // named member is one card per name, so the name is the key. Members with no name yet have nothing of their own to key on; they're
  // keyed by their place among the unnamed ones of the same state only, so a named member joining or leaving never moves them.
  const unnamedSeen = new Map();
  ordered.forEach((m) => {
    const name = m.name || PWORDS.unnamedMember;
    if (m.name && seen.has(m.name.toLowerCase())) return;
    if (m.name) seen.add(m.name.toLowerCase());
    const u = m.name ? 0 : (unnamedSeen.get(m.state) ?? 0) + 1;
    if (!m.name) unnamedSeen.set(m.state, u);
    out.push({ key: m.name ? `nm:${m.name.toLowerCase()}` : `nm-unnamed:${m.state}:${u}`, name, you: false, role: m.state === "invited" ? PWORDS.invitedMember : m.role === "owner" ? ROLE.owner : ROLE.member, email: "", count: null, locations: [], agents: [] });
  });
  return out;
}
/** Who can open this Studio, each marked `here` when their e-mail is already a person here (they can answer what agents ask): the door's
 *  list; with no list (no door, a failed read), the viewer alone (always known from their own pass). The owner first, then by e-mail.
 *  When the people here couldn't be read (Core's read failed), the list still stands and `here` is null: unknown, never "not yet".
 * @param {{ everyone: { email: string, role: string, state: string }[] | null, bound: string[] | null | undefined, viewer?: { email?: string } | null, access?: string }} o */
export function canOpenRows({ everyone, bound, viewer = null, access = "" }) {
  const known = Array.isArray(bound) ? new Set(bound) : null, me = String(viewer?.email ?? "").toLowerCase();
  // The viewer alone when there's no list: anyone admitted, under their own role (a label: roles beyond Owner aren't walls).
  const self = me && ["owner", "collaborator", "evaluator"].includes(access) ? [{ email: me, role: access === "owner" ? "owner" : access === "evaluator" ? "reviewer" : "collaborator", state: "admitted" }] : [];
  // The admitted viewer is always one of them: added when the door's list leaves them out.
  const list = everyone ? [...everyone, ...self.filter((x) => !everyone.some((e) => e.email === x.email))] : self;
  return list.map((x) => ({ ...x, you: !!me && x.email === me, here: known ? known.has(x.email) : null }))
    .sort((a, b) => Number(b.role === "owner") - Number(a.role === "owner") || a.email.localeCompare(b.email));
}
/** The rows for those people: their e-mail (marked "(you)"), Owner where it is, and where they stand. With `unread` (the door was asked and
 *  the list didn't come) the heading says the full list couldn't be read, never "Everyone…", and any row shown is only what's known.
 * @param {ReturnType<typeof canOpenRows>} rows @param {{ unread?: boolean, here?: boolean | "reach" | "door", hereUnread?: boolean }} [o] */
export function canOpenList(rows, { unread = false, here = false, hereUnread = false } = {}) {
  // No door in front of this Studio (Core on its own): it opens on this computer only, said as the computer, never a person.
  if (here) return html`<h3 class="v2-panelh pp-subh">${PWORDS.canOpen}</h3><p class="v2-sub" data-can-open-here>${here === "reach" ? PWORDS.canOpenReach : here === "door" ? PWORDS.canOpenDoor : PWORDS.canOpenHere}</p>`;
  if (!rows.length && !unread) return nothing;
  return html`<h3 class="v2-panelh pp-subh">${PWORDS.canOpen}</h3><p class="v2-sub" role=${unread ? "note" : nothing}>${unread ? PWORDS.canOpenUnread : PWORDS.canOpenWhat}</p>${
    hereUnread ? html`<p class="v2-sub" role="note" data-can-open-here-unread>${PWORDS.canOpenHereUnread}</p>` : nothing}${rows.length ? html`<div class="or-table-wrap"><table class="or-table dense"><tbody>${
    rows.map((x) => html`<tr data-person=${`e:${x.email}`}><td><span class="v2-who"><span class="or-avatar" aria-hidden="true">${initial(x.email)}</span>${x.you ? PWORDS.youMark(x.email) : x.email}</span><span class="or-person-sub">${
      x.state === "pending" ? PWORDS.invited : x.here === null ? PWORDS.hereUnknown : x.here ? PWORDS.canAnswer : x.you ? PWORDS.youNotYet : PWORDS.notYet}</span></td><td class="actions">${x.role === "owner" ? html`<span class="or-chip">${PWORDS.ownerRole}</span>` : nothing}</td></tr>`)}</tbody></table></div>` : nothing}`;
}

/** The page, as a template.
 * @param {{ network: string, invite: string, people: { state: string, people: any[], addSelf?: { suggest: string } } | null, persons?: Person[] | null, notes?: string[],
 *   help?: string, viewing?: string | null, only?: string, ctx?: any,
 *   netLink?: string, addMe?: { adding: boolean, line: string }, added?: string, someone?: boolean, unnamed?: boolean,
 *   remove?: { asking: string | null, busy: string | null, line: string, bad: boolean } | null,
 *   canOpen?: ReturnType<typeof canOpenRows>, canOpenUnread?: boolean, canOpenHereUnread?: boolean, canOpenHere?: boolean | "reach" | "door",
 *   here?: { open: boolean, machine: string, sending: boolean, line: string, bad: boolean, alsoNetwork?: boolean } | null, onNetwork?: boolean }} o */
// onNetwork: a Studio that is the network itself (the host says it answers the members, with no door): the members ARE the people,
// and there's no machine, so no "On this machine" panel.
// addMe: "Add me" on a local Studio with no one set up (the host's addSelf): { adding, line }; added: the name just added, for its line.
// Behind a door: canOpen, the door's list of who can open this Studio; here, the in-Studio invite instead of the link.
// With no door: canOpenHere says this computer alone opens it.
export function peopleTpl({ network, invite, people, persons = null, notes = [], help = "", viewing = null, only = "", ctx = { href: () => "" }, netLink = "",
  addMe = { adding: false, line: "" }, added = "", someone = false, unnamed = undefined, canOpen = [], canOpenUnread = false, canOpenHereUnread = false, canOpenHere = false, here = null, onNetwork = false,
  remove = /** @type {{ asking: string | null, busy: string | null, line: string, bad: boolean } | null} */ (null) }) {
  const cards = persons ? persons.filter((p) => !only || p.key === only) : [];
  const one = (people?.people?.length ?? 0) === 1;
  const choice = (people?.people?.length ?? 0) >= 2;
  // No one set up: "Add me" stands where the list and its Viewing as line go (there's no one to choose yet).
  const asking = !!people?.addSelf && people.state === "ok" && !people.people.length;
  const machine = html`<section class="v2-panel"><h2 class="v2-panelh">${PWORDS.here}</h2>${added ? html`<p class="or-notice" role="status" data-add-me-done>${ADD_ME_WORDS.done(added)}</p>` : someone ? html`<p class="or-notice" role="status" data-add-me-someone>${ADD_ME_WORDS.someone}</p>` : nothing}${
    network ? html`<p class="v2-sub">${one ? PWORDS.ledeOne : PWORDS.hereWhat}</p>` : nothing}${
    // The removal's line stands above both: removing the last person here turns this panel to Add me, and that line is the one for it.
    remove?.line ? html`<p class=${remove.bad ? "or-notice bad" : "or-notice"} role=${remove.bad ? "alert" : "status"} tabindex="-1" data-person-removed>${remove.line}</p>` : nothing}${asking ? addMeTpl({ suggest: people.addSelf.suggest ?? "", adding: addMe.adding, line: addMe.line })
    : html`${choice ? html`<p class="v2-sub">${PWORDS.viewingHow}</p>` : nothing}${machineList(people, viewing, PWORDS.hereEmpty, remove)}`}${
    // What I bring you for the person viewed, where no "(you)" card carries it: a Core with no network has no cards, and this is
    // its way in besides a Needs you update.
    viewing && !cards.some((p) => p.you) ? html`<p class="v2-sub" data-bring-link>${BRING_WORDS.notesLab}: <a class="or-link" href=${ctx.href({ people: { who: "you", notes: true } })}>${BRING_WORDS.title}</a></p>` : nothing}${
    canOpenList(canOpen, { unread: canOpenUnread, here: canOpenHere, hereUnread: canOpenHereUnread })}</section>`;
  return html`<div class="v2-page pp-page" data-people><header class="v2-head"><div class="v2-headtext"><h1 class="v2-title">${PWORDS.title}</h1><p class="v2-sub">${network ? PWORDS.lede(network) : one ? PWORDS.ledeOne : PWORDS.ledeHere}</p></div>${
    here ? html`<div class="v2-switches"><button class="or-btn primary" type="button" data-invite-open aria-expanded=${here.open ? "true" : "false"}>${trusted(icon("add", { size: 14 }))}${PWORDS.invite}</button></div>`
    : invite ? html`<div class="v2-switches"><a class="or-btn primary" href=${invite} data-invite>${trusted(icon("add", { size: 14 }))}${PWORDS.invite}</a></div>` : nothing}</header>${
    here?.open ? inviteFormTpl({ network, unnamed, machine: here.machine, sending: here.sending, line: here.line, bad: here.bad, alsoNetwork: here.alsoNetwork }) : nothing}${
    // One notice for the page's status lines (four loose sentences read as a wall), with the way to the network's people.
    notes.length ? html`<div class="or-notice pp-notes" role="note">${notes.map((n) => html`<p>${n}${netLink && n.includes("openrig.ai") ? html` <a href=${netLink}>${PWORDS.netLink}</a>` : nothing}</p>`)}</div>` : nothing}${repeat(cards, (p) => p.key, (p) => personCard(p, ctx))}${
    !onNetwork && (!only || only.startsWith("m:")) ? machine : nothing}${help ? html`<p class="or-help-line">${PWORDS.stuck} <a href=${help}>${PWORDS.setupHelp}</a></p>` : nothing}</div>`;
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
    // Behind a door: who can open this Studio. The network's members: a door, or a host that says it answers them (info.networkPeople).
    everyone: readEveryone({ behindDoor: !!ctx.behindDoor }),
    netPeople: readNetworkPeople({ behindDoor: !!ctx.behindDoor, networkPeople: typeof ctx.has === "function" && ctx.has("networkPeople") }),
    networkRead: null,
    /** Read everything again (the page's 30 s refresh): a colleague who just opened this Studio shows without a reload. */
    again() {
      d.people = Promise.resolve(ctx.api("/api/studio/people")).then(peopleOutcome, () => peopleOutcome(null));
      d.everyone = readEveryone({ behindDoor: !!ctx.behindDoor }); d.netPeople = readNetworkPeople({ behindDoor: !!ctx.behindDoor, networkPeople: typeof ctx.has === "function" && ctx.has("networkPeople") }); d.networkRead = null;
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
/** The network's current entry in the chooser's list (name, role), or null. @param {any} ctx */
const currentNet = (ctx) => ctx.switcher?.networks?.find((/** @type {any} */ n) => n.current) ?? null;
/** The network People names, and whether that name is a placeholder: the switcher's own flag (the network's unnamed flag, kept by the door and readList)
 *  when the name shown is the switcher's; undefined when nothing says (the invite line then goes by the words).
 *  @param {any} ctx @param {string | undefined} read the network's name from People's own read, when it has one */
export function shownNetwork(ctx, read) {
  const cur = currentNet(ctx), network = read || cur?.name || "";
  return { network, unnamed: network && network === cur?.name && typeof cur?.unnamed === "boolean" ? cur.unnamed : undefined };
}
/** On a Studio behind a sign-in door, anyone admitted invites from here (the form below, through the door's /.openrig/signin/invite),
 *  never sent to another app; the network records who invited. @param {any} ctx */
export function inviteHere(ctx) {
  const list = ctx.switcher, here = list?.here;
  // Core's shell has no chooser list of machines (its chooser is the host's info.networks): there the door alone says it.
  if (!list) return !!ctx.behindDoor;
  const hosted = here && list.networks?.some((/** @type {any} */ n) => n.machines?.some((/** @type {any} */ m) => m.id === here && m.kind === "hosted"));
  return !!(hosted && ctx.behindDoor);
}
/** Send one invite through this Studio's door (POST /.openrig/signin/invite, its X-OpenRig-Request header and a JSON body; the door asks
 *  the network, which makes it). -> { ok, line }: the network's own line, or ours when it couldn't be asked.
 * @param {{ email: string, name: string, network: boolean }} o @param {typeof fetch} [fetchImpl] */
export async function inviteThroughDoor({ email, name, network }, fetchImpl = globalThis.fetch) {
  try {
    const r = await fetchImpl("/.openrig/signin/invite", { method: "POST", credentials: "same-origin", cache: "no-store",
      headers: { "content-type": "application/json", "x-openrig-request": "invite" }, body: JSON.stringify({ email, name, network }), ...doorSignal() });
    const j = await r.json().catch(() => null);
    if (r.status === 401 || (r.status === 403 && j?.why === "ended")) return { ok: false, line: INVITE_WORDS.signIn };
    if (r.status === 200 && j && typeof j.line === "string" && j.line) return { ok: j.ok === true, line: j.line };
    // The door's own refusal (a 4xx it answered): nothing left this Studio. Anything else may have gone, an unreadable 200 too (the
    // invite may have been accepted before its answer failed).
    if (r.status >= 400 && r.status < 500) return { ok: false, line: INVITE_WORDS.failed };
    return { ok: false, line: INVITE_WORDS.unknown };
  } catch { return { ok: false, line: INVITE_WORDS.unknown }; }
}
/** The invite form, open or not: what was typed stays in the fields (lit keeps them across draws).
 * @param {{ network: string, unnamed?: boolean, machine: string, sending: boolean, line: string, bad: boolean, alsoNetwork?: boolean }} o */
export function inviteFormTpl({ network, unnamed = undefined, machine, sending, line, bad, alsoNetwork = true }) {
  return html`<form class="v2-panel or-form pp-invite" data-invite-form novalidate><h2 class="v2-panelh">${INVITE_WORDS.button}</h2>
    <label>${INVITE_WORDS.email}<input name="email" type="email" autocomplete="off" required maxlength="320"></label>
    <label>${INVITE_WORDS.name}<input name="name" type="text" autocomplete="off" maxlength="80"></label>
    ${network ? html`<label class="pp-check"><input type="checkbox" name="network" ?checked=${alsoNetwork} data-invite-network> ${INVITE_WORDS.alsoNetwork(network, unnamed)}</label>` : nothing}
    <p class="pp-invite-go"><button class="or-btn primary" type="submit" ?disabled=${sending} aria-busy=${sending ? "true" : nothing}>${sending ? INVITE_WORDS.sending : INVITE_WORDS.button}</button></p>
    <p class="v2-sub" data-invite-control>${INVITE_WORDS.fullControl(machine)}</p>
    ${line ? html`<p class=${bad ? "or-notice bad" : "or-notice"} role="status" data-invite-said>${line}</p>` : nothing}</form>`;
}
/** Invite people: openrig.ai's own page for the network (the shell's siteLinks), or "" when none is known. @param {any} ctx */
export function inviteFor(ctx) {
  return ctx.cloud?.invite ?? "";
}
/** The network's people now, from the reads. null with no network. @param {any} ctx @param {any} roster @param {any} net
 *  @param {any} [np] the network's members (readNetworkPeople): null when not read (no door, no networkPeople), { failed } when asked and not come */
/** A Studio that is the network itself: the host answers the members read, and there's no door. @param {any} ctx */
const onNetworkOf = (ctx) => !ctx?.behindDoor && typeof ctx?.has === "function" && ctx.has("networkPeople") === true;
function personsNow(ctx, roster, net, np = null) {
  // On the network itself, its members are the people even when its agents can't be read: list them, and say the network couldn't be
  // reached, rather than a page with nobody on it.
  if ((!net || net.ok === false) && onNetworkOf(ctx)) {
    const listed = np && !np.failed ? np : null;
    // Its name from the members read, which names the network too: the page reads as the network's, not "the people who use this machine".
    return { network: String(listed?.network?.name ?? "").slice(0, 120), persons: withNetworkPeople([], listed), notes: [PWORDS.netCant] };
  }
  if (!net || net.ok === false) return null;
  const owns = typeof ctx.has === "function" && ctx.has("owner");
  const hereKnown = !!roster && roster.ok !== false && Array.isArray(roster.agents) && !roster.partial && !roster.unreadRigs?.length;
  const networkKnown = !!net && net.ok !== false && Array.isArray(net.agents) && !net.membersIncomplete && !net.bounded;
  const model = buildModel({ hereName: hereName(ctx), hereSub: hereSubOf(ctx), agents: roster && roster.ok !== false ? roster.agents ?? [] : [], net: net?.notSetUp === true ? null : net, roster });
  const v = ctx.viewer ?? null, me = /** @type {any} */ (ctx.me);
  const listed = np && !np.failed ? np : null;
  // Through Core's binding the network's agents are known; its people come from the members read (a door, or the network's own), and with
  // no list they're where they always were, on the network's own page.
  // On the network itself the members are the people: never "listed elsewhere, not in this Studio" there; a failed read says so.
  const peopleNote = (networkKnown || onNetworkOf(ctx)) && !listed ? [np?.failed || onNetworkOf(ctx) ? PWORDS.netCant : PWORDS.netElsewhere(net?.network?.name ?? "")] : [];
  // The hub's "the network owner" by the owner's name when the members list gives one (never listed twice: withNetworkPeople skips a name shown).
  const ownerName = listed?.people?.find((/** @type {any} */ m) => m.role === "owner" && m.name)?.name ?? "";
  const name = netNameOf(ctx, net);
  // Someone who doesn't own this machine and has no agents on the network gets no "(you)" card. The network's "the network owner" is
  // named as the owner, in words.
  // Behind a door the viewer is the door's, by their own name only: this Studio's own person (me) is someone else there. Any door, the
  // sign-in one or the host's own: either admits people other than this Studio's own person.
  const atDoor = !!ctx.behindDoor || !!ctx.ownDoor;
  const youName = atDoor ? String(v?.name ?? "") : String(v?.name || me?.name || "");
  const persons = peopleOf({ model, owns, hereKnown, networkKnown, you: { name: youName, email: v?.email ?? "" } })
    .filter((p) => !(p.you && !owns && !p.locations.length && !p.agents.length))
    .map((p) => (!p.you && /^the network owner$/i.test(p.name) ? { ...p, name: ownerName || PWORDS.networkOwner(name), role: ROLE.owner } : p));
  return { network: name, persons: withNetworkPeople(oneYou(persons, ownerName, { named: !!youName.trim(), mayOwn: !atDoor || ctx.access === "owner" }), listed),
    notes: [...new Set([...model.notes.map((n) => (typeof n === "string" ? n : n.words)).filter((n) => n !== roster?.why), ...(!hereKnown && (owns || roster?.why) ? ["The agents on this machine can't be read right now."] : [])   /* never a server reason as page text: the roster's why is the host's, not the person's */, ...(!networkKnown && !onNetworkOf(ctx) ? [net?.notSetUp === true ? PWORDS.netElsewhere("") : PWORDS.netCant] : []), ...peopleNote])] };
}

export default /** @satisfies {import("../../types").Place} */ ({
  id: "people", label: "People", glyph: "people", order: 35, sideButton: "People",
  parse(segments) {
    // What I bring you (notes.mjs): /people/<id>/notes, beside a person's page; /people/you/notes is one's own.
    if (segments.length === 2 && segments[1] === "notes" && segments[0]) return { who: segments[0], notes: true };
    return segments.length > 1 ? null : segments.length ? { who: segments[0] } : {};
  },
  href(r = {}) { return r.who ? `/${encodeURIComponent(r.who)}${r.notes ? "/notes" : ""}` : r.notes ? "/you/notes" : ""; },
  async sidebar(el, route, ctx, signal) {
    const root = rootOf(el), d = dataOf(ctx);
    let query = "", persons = /** @type {Person[] | null} */ (null), people = /** @type {any} */ (null), netName = "";
    const draw = () => {
      if (signal.aborted) return;
      render(html`<div class="v2-side"><label class="or-search">${trusted(icon("search", { size: 14 }))}<input type="search" placeholder=${PWORDS.find} aria-label=${PWORDS.find} autocomplete="off" .value=${query}
        @input=${(/** @type {any} */ e) => { query = e.target.value; draw(); }}></label>${sideTpl({ network: netName, persons, people, only: route.who ?? "", query, viewing: ctx.person ?? null })}</div>`, root);
    };
    const read = async () => {
      const [p, [r, n], np] = await Promise.all([d.people, d.network(), d.netPeople]); if (signal.aborted) return;
      people = p; netName = netNameOf(ctx, n); persons = personsNow(ctx, r, n, np)?.persons ?? null; draw();
    };
    globalThis.document?.addEventListener(PEOPLE_FRESH, read, { signal });
    draw(); await read();
  },
  async main(el, route, ctx, signal) {
    if (route.notes) return bringMain(el, route, ctx, signal);
    const root = rootOf(el), d = dataOf(ctx);
    let people = /** @type {any} */ (null), roster = /** @type {any} */ (null), net = /** @type {any} */ (null), read = false;
    let everyone = /** @type {any} */ (null), np = /** @type {any} */ (null);
    // The in-Studio invite (behind a door): open or not, sending, and the door's answer line for the last one.
    // alsoNetwork: the person's choice on "Also add them to the network", kept here so a redraw (a network read that failed and came
    // back) never checks a box they unchecked.
    const inv = { open: false, sending: false, line: "", bad: false, alsoNetwork: true };
    // "Add me" (a local Studio with no one set up): pressed, the host's refusal, and the name once added.
    const me = { adding: false, line: "", added: "", someone: false };
    // Remove: the person being confirmed and the name it asks about, the one being removed, and the host's line for the last one.
    const rm = { asking: /** @type {string | null} */ (null), askName: /** @type {string | null} */ (null), busy: /** @type {string | null} */ (null), line: "", bad: false };
    const draw = () => {
      if (signal.aborted) return;
      const now = read ? personsNow(ctx, roster, net, np) : null;
      const { network: shownNet, unnamed } = shownNetwork(ctx, now?.network);
      render(peopleTpl({ network: shownNet, unnamed, invite: inviteFor(ctx), people, persons: now?.persons ?? null, notes: now?.notes ?? [],
        help: ctx.cloud?.help ?? "", viewing: ctx.person ?? null, only: route.who ?? "", ctx,
        // Behind a door: its list. With none (Core on its own): this computer alone opens it. The network profile has
        // neither (no door; its own members page links from Invite).
        canOpen: read && ctx.behindDoor ? canOpenRows({ everyone: everyone?.list ?? null, bound: people?.bound, viewer: ctx.viewer ?? null, access: ctx.access ?? "" }) : [],
        canOpenUnread: read && !!ctx.behindDoor && everyone?.failed === true,
        canOpenHereUnread: read && !!ctx.behindDoor && !Array.isArray(people?.bound),
        // "Only this computer" only where the host says it answers on this computer alone (info.localOnly); else who can reach it.
        canOpenHere: !ctx.behindDoor && !(typeof ctx.has === "function" && ctx.has("networkPeople")) ? (ctx.ownDoor ? "door" : ctx.has?.("localOnly") ? true : "reach") : false,
        onNetwork: onNetworkOf(ctx),
        here: inviteHere(ctx) ? { ...inv, machine: hereName(ctx) || "this machine" } : null,
        netLink: ctx.cloud?.site && ctx.cloud?.net ? `${ctx.cloud.site}/account?n=${encodeURIComponent(ctx.cloud.net)}&view=people` : "", addMe: me, added: me.added, someone: me.someone, remove: rm }), root);
    };
    root.addEventListener?.("click", async (e) => {
      const t = /** @type {any} */ (e.target);
      // One click handler for the page: Invite opens or closes its form here; the rest is removing a person.
      if (t?.closest?.("[data-invite-open]")) {
        inv.open = !inv.open; inv.line = ""; draw();
        if (inv.open) /** @type {HTMLInputElement | null} */ (root.querySelector("[data-invite-form] input[name=email]"))?.focus();
        return;
      }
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
    root.addEventListener?.("change", (e) => {
      const box = /** @type {any} */ (e.target);
      if (box?.matches?.("[data-invite-network]")) inv.alsoNetwork = !!box.checked;
    }, { signal });
    root.addEventListener?.("submit", async (e) => {
      const form = /** @type {HTMLFormElement | null} */ (/** @type {any} */ (e.target)?.closest?.("[data-invite-form]"));
      if (!form) return;
      e.preventDefault();
      if (inv.sending) return;
      const email = String(new FormData(form).get("email") ?? "").trim(), name = String(new FormData(form).get("name") ?? "").trim();
      const network = !!form.querySelector("[data-invite-network]") && !!(/** @type {HTMLInputElement | null} */ (form.querySelector("[data-invite-network]"))?.checked);
      inv.sending = true; inv.line = ""; draw();   // pressed: Sending… at once
      const out = await inviteThroughDoor({ email, name, network });
      inv.sending = false; inv.line = out.line; inv.bad = !out.ok;
      if (out.ok) { form.reset(); d.again(); await refresh(); } else draw();
    }, { signal });
    const refresh = async () => {
      [people, [roster, net], everyone, np] = await Promise.all([d.people, d.network(), d.everyone, d.netPeople]); if (signal.aborted) return;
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
