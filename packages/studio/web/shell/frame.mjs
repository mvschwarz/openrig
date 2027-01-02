// Studio's pieces inside the <openrig-shell> (the one Studio shell: the kit's header, the chooser holding networks only).
// Each builder returns HTML whose top-level nodes carry their `slot`, for app.mjs to put in the shell. No DOM, no fetch: node tests read
// them as strings. The words are the same as the network side's.
import { esc } from "./html.mjs";
import { icon } from "../kit/icons.mjs";
import { SHELL_WORDS } from "../kit/shell-words.mjs";
import { PEOPLE_WORDS, personSub } from "./people.mjs";
import { shortAsOf, agoWords } from "./times.mjs";
import { doorLink } from "./session.mjs";

// The chrome's shared words (the header, the chooser, the account menu) are the kit's, one copy with openrig.ai's network shell
// (kit/shell-words.mjs); the rest are Studio's own.
export const WORDS = Object.freeze({
  ...SHELL_WORDS, places: SHELL_WORDS.networks, thisMachine: "This machine", rigUnlinked: "your computer · open it there",
  viewingAs: "Viewing as", mode: "Your mode", sections: "Sections", noNetwork: "Not on a network yet",
  // A self-hosted Studio's enrollments: the chooser's words and each list row's small state word.
  notConnected: "Not connected", connected: "Connected",
  onSite: (site) => `A network on ${site}`, yourNetwork: "Your network",   // openrig.ai's name for a network nobody has named yet
  // openrig.ai out of reach: the networks as last known, and when.
  deskKept: (at) => (at ? `Couldn't reach openrig.ai. Showing your networks as of ${at}.` : "Couldn't reach openrig.ai."),
  atDesk: "At my desk", away: "Away", soon: "Coming soon", backToDefault: "Back to this browser's default", browserDefault: "this browser's default",
  // Behind a door that names where people are invited (the host's info.invite).
  invitePeople: "Invite people",
  iconBadge: "Count on app icon",   // the account menu's opt-in for the app-icon badge; the tab title needs no switch
  needsAlerts: "Desktop alerts for new Needs-you items",   // the account menu's opt-in for the desktop alert
});

/** The header's label beside the O mark: "Studio · <machine>" on a machine's Studio, plain "Studio" when its name isn't known yet (openrig.ai,
 *  the Studio with no machine, says plain "Studio" too). The chooser holds networks only; this says which machine you're on. */
/** "OpenRig Studio · <its name>", so the narrow header can say which Studio you're in. @param {unknown} machine */
export const productLabel = (machine) => {
  const m = String(machine ?? "").trim();
  return m ? `${PRODUCT} · ${m}` : PRODUCT;
};
/** The product's whole name in the header: "OpenRig Studio", then the Studio location's name. */
export const PRODUCT = "OpenRig Studio";

export { agoWords };   // the footer's "<2 hours ago>": times.mjs owns the one age style


/** The tool strip: this place's sections (a section the Studio doesn't have isn't passed in), the open one marked, each with its badge. */
export function toolsHtml(places, cur, badges = {}, icon) {
  // The strip is icons only on a wide screen (it was 1.7-2x a normal tool strip's width); the label is the link's name and shows
  // beside it on hover or focus (the kit shell's, 1.33.0: the link's child after its icon). A phone's bottom bar still shows it under the icon.
  return places.map((p) => `<a slot="tools" href="/${esc(p.id)}" data-place="${esc(p.id)}"${cur === p.id ? ' aria-current="page"' : ""}>`
    + `${icon(p.glyph)}<span class="t">${esc(p.label)}</span>${badges[p.id] ? `<span class="badge">${esc(badges[p.id])}</span>` : ""}</a>`).join("");
}

/**
 * The chooser's list (slot "places"): networks only (a machine is a Location in Agents). This computer's own enrollments (the host's
 * info.networks, connected first), each with its state: a connected one can be chosen (this browser remembers it), a not-connected one is
 * shown, never chosen. Then "All networks →" when openrig.ai's address is known, and, when openrig.ai couldn't be reached, as of when.
 */
export function placesHtml({ networksHref = "", desk = null, chosen = "", stale = false, asOf = null, now = new Date() }) {
  const out = [];
  const deskShown = Array.isArray(desk) && desk.length > 0;
  if (deskShown) {
    const cur = deskCurrent(desk, chosen);
    out.push(`<h2 slot="places">${WORDS.places}</h2>`);
    for (const n of desk) {
      const body = `<span class="or-dot ${n === cur && !stale ? "working" : n.connected ? "idle" : "hollow"}" aria-hidden="true"></span><span>${esc(deskName(n))}</span><small>${n.connected ? WORDS.connected : WORDS.notConnected}</small>`;
      // A network the host gives an address for (a network-only Studio, where each network is its own page) is a link to it; else this
      // browser remembers the choice in place.
      const to = chooserHref(n.href);
      out.push(!n.connected ? `<a slot="places" aria-disabled="true" data-place="network">${body}</a>`
        : to ? `<a slot="places" href="${esc(to)}"${n === cur ? ' aria-current="page"' : ""} data-place="network" data-network-link="${esc(n.id)}">${body}</a>`
        : `<a slot="places" href="#"${n === cur ? ' aria-current="page"' : ""} data-place="network" data-choose-network="${esc(n.id)}">${body}</a>`);
    }
    if (networksHref) out.push(`<hr slot="places">`);   // only above "All networks →"; nothing follows otherwise
  }
  if (networksHref) out.push(`<a slot="places" href="${esc(networksHref)}" data-all-networks>${WORDS.allNetworks}</a>`);
  if (deskShown && stale) out.push(`<p slot="places" class="ors-foot" role="status" data-switcher-foot>${esc(WORDS.deskKept(shortAsOf(asOf, now)))}</p>`);
  return out.join("");
}

/** The network a self-hosted Studio's chooser names: the connected one last chosen in this browser, else the
 *  first connected one (the host lists connected first); null when none is connected. @param {any[] | null | undefined} networks @param {string} [chosen] */
export function deskCurrent(networks, chosen = "") {
  const on = (Array.isArray(networks) ? networks : []).filter((n) => n?.connected === true);
  // The host may say which one this page is (current: true): that wins over this browser's earlier choice.
  return on.find((n) => n.current === true) ?? on.find((n) => n.id === chosen) ?? on[0] ?? null;
}
/** A chooser entry's address, when the host gives one: a path on this origin or an https address with a host; anything else is no link.
 *  A control character refuses it: a browser drops tabs and line breaks from a URL, so "/\t/elsewhere" would leave this origin. @param {unknown} href */
export const chooserHref = (href) => {
  if (typeof href !== "string" || /[\u0000-\u001f\u007f]/.test(href)) return "";
  if (/^\/(?![\/\\])/.test(href)) return href;
  try { const u = new URL(href); return u.protocol === "https:" && !!u.hostname && /^https:\/\//.test(href) ? href : ""; } catch { return ""; }
};
/** A network's name, or "A network on <site>" when openrig.ai never named it. @param {{ name?: string, site?: string }} n */
export const deskName = (n) => (String(n?.name ?? "").trim() || (n?.unnamed ? WORDS.yourNetwork : WORDS.onSite(String(n?.site ?? "openrig.ai"))));

/** Info's network fields, as the periodic info read (update.mjs onInfo) brings them, onto the page's
 *  info. -> { info, changed }: changed when any of them moved, so the header redraws and the page reads its network again. Fields a new
 *  answer leaves out are cleared (the hub back: no "can't be reached" left behind). @param {any} old @param {any} next */
export const NETWORK_FIELDS = Object.freeze(["network", "networkName", "networkUnreachable", "networkAsOf", "networks", "networksStale", "networksAsOf", "networkUnknown"]);
// A part the host couldn't read in time (next.networkUnread: "desk", openrig.ai's enrollments; "core", Core's binding)
// keeps its kept fields, and `network` itself is never taken away on an unknown: one slow read never flips an open tab.
const UNREAD_FIELDS = Object.freeze({ desk: ["networks", "networksStale", "networksAsOf", "networkUnknown"], core: ["networkName", "networkUnreachable", "networkAsOf"] });
/** The Funnel exposure band's part of an info read: an accepted read (not { ok: false }) sets or clears `exposed` as it says, so an open
 *  page follows Core restarting the same Studio build with its funnels changed. -> { info, changed } (info unchanged when it didn't change). */
export function mergeExposed(old, next) {
  if (!next || typeof next !== "object" || next.ok === false) return { info: old, changed: false };
  if (JSON.stringify(old?.exposed ?? null) === JSON.stringify(next.exposed ?? null)) return { info: old, changed: false };
  const info = { ...(old ?? {}) };
  if (next.exposed === undefined) delete info.exposed; else info.exposed = next.exposed;
  return { info, changed: true };
}

/** What a door says on each info read: the person it admits (me: their e-mail, and Core's name for them), whether a door is in front,
 *  and its own links. */
const DOOR_FIELDS = ["me", "door", "signOut", "invite"];
/** A later info read's door fields over what the page has: the person the door admits NOW (another tab may have signed someone else in),
 *  and whether there's a door at all (a first read that failed left none). A field the read leaves out is dropped. The rest stays.
 *  @param {any} old @param {any} next */
export function mergeDoorInfo(old, next) {
  const info = { ...(old ?? {}) };
  let changed = false;
  for (const k of DOOR_FIELDS) {
    if (JSON.stringify(info[k] ?? null) === JSON.stringify(next?.[k] ?? null)) continue;
    changed = true;
    if (next?.[k] === undefined) delete info[k]; else info[k] = next[k];
  }
  return { info: changed ? info : old, changed };
}
export function mergeNetworkInfo(old, next) {
  const info = { ...(old ?? {}) };
  let changed = false;
  const unread = Array.isArray(next?.networkUnread) ? next.networkUnread : [];
  const keep = new Set(unread.flatMap((/** @type {string} */ u) => UNREAD_FIELDS[/** @type {"desk" | "core"} */ (u)] ?? []));
  if (unread.length) keep.add("network");
  for (const k of NETWORK_FIELDS) {
    if (keep.has(k) && (next?.[k] === undefined || (k === "network" && next[k] !== true))) continue;
    const was = JSON.stringify(info[k] ?? null), now = JSON.stringify(next?.[k] ?? null);
    if (was === now) continue;
    changed = true;
    if (next?.[k] === undefined) delete info[k]; else info[k] = next[k];
  }
  return { info, changed };
}

/** What the chooser button says: a network's name, or "Not on a network yet", never the machine's name. This Studio's enrollments
 *  (networks: never blank), else Core's binding, else, once it's known there's none, "Not on a network yet". While it isn't known yet
 *  (not read, or a network this Studio can't name), it says nothing.
 *  @returns {{ name: string, none: boolean, state: string }} */
export function chooserOf({ hasNetwork = false, read = false, networks = null, chosen = "", stale = false, bound = "", boundId = "", unreachable = false }) {
  // The hub can't be reached now: the network's name, with a hollow dot. Never "Not on a network yet" or "Not connected", which are other facts.
  if (unreachable && hasNetwork) return { name: (typeof bound === "string" && bound.trim()) || WORDS.yourNetwork, none: false, state: "off" };
  // A self-hosted Studio's enrollments (the host's info.networks): the connected one (chosen here, else the first), or "Not connected"
  // with a hollow dot when it joined some and none is connected ("Not on a network yet" would be untrue there).
  if (Array.isArray(networks) && networks.length) {
    const on = deskCurrent(networks, chosen);
    // Out of reach of openrig.ai: the last connected one's name, greyed (as of then); never known: "Not connected" (the host says so).
    // An enrollment that carries no name is the network Core's binding names, when it's that one (or the binding gives no id): its name, never
    // "Your network".
    const named = on && !String(on.name ?? "").trim() && typeof bound === "string" && bound.trim() && (!boundId || !on.id || on.id === boundId) ? bound.trim() : "";
    // The live binding wins over a list that has nothing connected, or that's stale: a Studio whose old enrollments read disconnected while
    // its team's binding (the one the network page reads) is live says that network, connected. The list in the menu stays as it is.
    if ((!on || stale) && hasNetwork && typeof bound === "string" && bound.trim()) return { name: bound.trim(), none: false, state: "ok" };
    return on ? { name: named || deskName(on), none: false, state: stale ? "idle" : "ok" } : { name: WORDS.notConnected, none: false, state: "off" };
  }
  // Core is bound to no network: WORDS.noNetwork.
  if (read && !hasNetwork) return { name: "", none: true, state: "" };
  // The network this Studio's team is bound to (the host's info.networkName, Core's binding): its name. On a network with no enrollment it
  // could name: "Not connected", never a blank pill.
  if (hasNetwork && typeof bound === "string" && bound.trim()) return { name: bound.trim(), none: false, state: "ok" };
  if (read && hasNetwork) return { name: WORDS.notConnected, none: false, state: "off" };
  return { name: "", none: false, state: "" };
}

// ---- the header's right side ------------------------------------------------------------------------------------------
/** openrig.ai's links for this Studio, from the host's account link (the origin Studio already knows) and the list. "" when unknown. */
export const OPENRIG_DOCS = "https://openrig.dev/docs";
export function siteLinks(info, desk = null) {
  let origin = "", net = "";
  // The Studio's own account link names openrig.ai's origin, and the network when it carries one.
  try { const u = new URL(info?.account?.href ?? ""); if (u.protocol === "https:") { origin = u.origin; net = u.searchParams.get("n") ?? ""; } } catch { /* no account link */ }
  // No account link: the host's own enrollments know openrig.ai's site but not the network's id (theirs is the enrollment's own), and
  // Core's binding knows the network's id and its hub. So: Core's network on the enrolled site that shares the hub's domain
  // (network-mcp.openrig.ai -> app.openrig.ai); else the connected enrollment's site with no network named (openrig.ai picks).
  if (!origin && Array.isArray(desk?.networks) && desk.networks.length) {
    const ns = desk.networks.filter((n) => n && typeof n.site === "string" && /^[a-z0-9.-]+(:\d+)?$/i.test(n.site));
    const domain = (/** @type {string} */ h) => String(h).replace(/:\d+$/, "").split(".").slice(-2).join(".").toLowerCase();
    const onHub = desk.boundId && desk.boundHub ? ns.find((n) => domain(n.site) === domain(desk.boundHub)) : null;
    const pick = onHub ?? deskCurrent(ns, desk.chosen ?? "");
    if (pick) { origin = `https://${pick.site}`; if (onHub && !net) net = String(desk.boundId); }
  }
  const withNet = (p) => (origin ? `${origin}${p}${net ? `${p.includes("?") ? "&" : "?"}n=${encodeURIComponent(net)}` : ""}` : "");
  // Plan & billing, Invite people and adding a hosted machine are openrig.ai's own pages, opened in this same tab, on the network's own
  // page (openrig.ai picks it when the link names none). Behind a door that names its own Invite people (info.invite), that is the link.
  const invite = doorLink(info?.invite);
  // Help on every page: openrig.ai's help once openrig.ai's address is known; before that the Studio is self-hosted
  // OpenRig, whose public home is openrig.dev, so its docs index.
  // site and net: openrig.ai's origin and the network's id, for a page that builds its own link there (Add a location).
  return { account: info?.account?.href ? String(info.account.href) : "", help: withNet("/account?view=help") || OPENRIG_DOCS, networks: origin ? `${origin}/networks` : "",
    plan: origin ? withNet("/account?view=plan") : "", invite: invite || (origin ? withNet("/account?view=people") : ""), addHosted: origin ? withNet("/account?view=places") : "",
    site: origin, net: origin ? net : "" };
}

/** Help, top right (slot "help": the shell shows it wide only; on a phone it's a row in the account menu). */
export const helpHtml = (href = "") => (href ? `<a slot="help" class="ors-help" href="${esc(href)}">${WORDS.help}</a>` : "");

/** "Viewing as": the people on this machine as rows in the account menu (only when there is more than one), the chosen one ticked.
 *  Choosing one picks whose items Needs you shows, in this browser only. */
export function peopleHtml({ people = [], state = "", cur = "", source = "", ids = false } = {}) {
  if (state === "loading" && !people.length) return `<p class="st-mnote">${esc(PEOPLE_WORDS.loading)}</p>`;
  if (state === "failed") return `<p class="st-mnote">${esc(PEOPLE_WORDS.failed)}</p><button role="menuitem" type="button" data-people-retry="1">${esc(PEOPLE_WORDS.retry)}</button>`;
  if (!people.length) return state === "ok" ? `<p class="st-mnote">${esc(PEOPLE_WORDS.empty)}</p>` : "";
  return people.map((h) => `<button role="menuitem" type="button" data-person="${esc(h.id)}"${h.id === cur ? ' aria-current="true"' : ""}><span class="st-mgrow">${esc(h.name)}${
    personSub(h, people, { ids }) ? `<small>${esc(personSub(h, people, { ids }))}</small>` : ""}${
    h.id === cur && source && source !== "chosen" ? `<small>${WORDS.browserDefault}</small>` : ""}</span>${h.id === cur ? `<span class="st-mcheck" aria-hidden="true">${icon("check", { size: 14 })}</span>` : ""}</button>`).join("")
    + (source === "chosen" ? `<button role="menuitem" type="button" data-person-default="1">${WORDS.backToDefault}</button>` : "");
}

/**
 * The account button and its menu: who (an e-mail, or a name), then Account, Plan & billing and
 * All networks, each opening openrig.ai in this same tab, and Invite people behind a door that names one; Viewing as (only with more than
 * one person); Your mode (At my desk, Away coming soon); Sign out behind a door that names one. The button is the kit's .or-avatar; the
 * menu is the kit's <or-menu> over a plain <details>, as the network side's.
 * invite: the door's own Invite people link (info.invite), "" for none. signOut: whether the door names a sign-out (info.signOut).
 */
export function accountHtml({ email = "", name = "", links = { account: "", help: "", networks: "", plan: "" }, choosable = false, viewing = "", mode = false, invite = "", signOut = false, iconBadge = null, needsAlerts = null }) {
  // Who: the admitted person's e-mail when the host names one (behind a door), else a name (this computer's owner, with no door).
  const who = String(email || name || "").trim(), first = (who[0] || "?").toUpperCase();
  const item = (href, words, extra = "", attrs = "") => (href ? `<a role="menuitem" href="${esc(href)}"${attrs}>${esc(words)}${extra}</a>` : "");
  const sep = `<div role="separator"></div>`;
  const links1 = item(links.account, WORDS.account) + item(links.plan, WORDS.plan) + item(doorLink(invite), WORDS.invitePeople, "", ` target="_self"`)
    + item(links.networks, WORDS.allNetworksMenu, `<span class="st-mend" aria-hidden="true">${icon("forward", { size: 14 })}</span>`);
  return `<span slot="header-actions" class="ors-actions">`
    + `<or-menu label="${WORDS.yourAccount}"><details class="or-menu st-acct" data-account-menu>`
    + `<summary class="or-avatar" id="youbtn" aria-label="${WORDS.yourAccount}"${email ? ` title="Signed in as ${esc(email)}"` : ""}>${esc(first)}</summary>`
    + `<div class="or-menu-panel" role="menu" aria-label="${WORDS.yourAccount}">`
    + (who ? `<div class="st-mhead"><span class="or-avatar" aria-hidden="true">${esc(first)}</span><span class="st-mgrow"><span class="st-mwho" data-menu-email>${esc(who)}</span></span></div>${sep}` : "")
    + links1 + (links1 ? sep : "")
    + (choosable ? `<span class="st-mlab">${WORDS.viewingAs}</span><div class="st-mpeople" data-viewing-list>${viewing}</div>` : "")
    + (mode ? `<span class="st-mlab">${WORDS.mode}</span><div class="st-mmode"><div class="or-tabs segmented" role="group" aria-label="${WORDS.mode}" data-mode><button type="button" aria-pressed="true">${WORDS.atDesk}</button><button type="button" aria-pressed="false" disabled>${WORDS.away} <small>· ${WORDS.soon}</small></button></div></div>` : "")
    + (iconBadge?.supported ? `<label class="st-mswitch"><input type="checkbox" role="menuitemcheckbox" data-icon-badge aria-label="${esc(WORDS.iconBadge)}"${iconBadge.on ? " checked" : ""}><span>${WORDS.iconBadge}</span></label>${iconBadge.why ? `<p class="st-mnote" data-icon-badge-note>${esc(iconBadge.why)}</p>` : ""}` : "")
    + (needsAlerts?.supported ? `<label class="st-mswitch"><input type="checkbox" role="menuitemcheckbox" data-needs-alerts aria-label="${esc(WORDS.needsAlerts)}"${needsAlerts.on ? " checked" : ""}><span>${WORDS.needsAlerts}</span></label>${needsAlerts.why ? `<p class="st-mnote" data-needs-alerts-note>${esc(needsAlerts.why)}</p>` : ""}` : "")
    + (links.help ? `<a role="menuitem" class="ors-narrow-only" href="${esc(links.help)}">${WORDS.help}</a>` : "")
    + (signOut ? `${sep}<button role="menuitem" type="button" data-signout>${WORDS.signOut}</button>` : "")
    + `</div></details></or-menu><span class="sub st-msg" id="youmsg" role="status"></span></span>`;
}
