// OpenRig Studio: the shell..
// The shell draws the top bar, the tool strip, each place's sidebar frame («, », ⌘B, click the current place again, the phone's
// full-screen sidebar), the right-hand viewer, and routes paths to places. A place draws only inside its two slots.
import { createScrolls, createBackRestore } from "./scrolls.mjs";
import { placeStore } from "./place-store.mjs";
import { backOf, backWords } from "./back.mjs";
import { PLACES } from "./registry.mjs";
import { esc } from "./html.mjs";
import { api } from "./api.mjs";
import { peopleOutcome } from "./people.mjs";
import { swrCache, busyTyping } from "./cache.mjs";
import { updateWatch, onReach, UPDATE_WORDS, TURN_ON_WORDS, TURNING_FRESH_MS, turningOf, bandOf, watchAdded, reloadKeepingTyped, resumeCarry } from "./update.mjs";
import { liveClient } from "../live.mjs";
import "../kit/or-icon.mjs";   // <or-icon>: the rail's icons, by name from the UI kit's registry
import "./openrig-shell.mjs";
import { wipBand, installWip } from "./wip.mjs";   // the work-in-progress line until launch (one switch there)  // <openrig-shell>: the one Studio shell's frame (header, switcher, tool strip, sidebar, drawer, phone bar)
import "../kit/drawer.mjs";     // <or-drawer>: the one drawer (beside for reading)
import "../kit/menu.mjs";       // <or-menu>: the account menu
import { installSearchKey } from "../kit/search-key.mjs";   // "/" to the page's search (kit 1.13.0)
import { WORDS, PRODUCT, toolsHtml, placesHtml, accountHtml, talkHtml, helpHtml, peopleHtml, chooserOf, siteLinks, mergeExposed, mergeNetworkInfo, productLabel } from "./frame.mjs";
import { TWORDS, lastAgent } from "./talk.mjs";   // talk to an agent from any page (the agent sidebar)
import { titleSync } from "./title.mjs";   // the Needs-you count in the tab title and the opt-in app-icon badge
import { needsWatch } from "./needs-watch.mjs";
import { needsAlerts } from "./needs-alerts.mjs";
import { needsPollMs } from "../places/needs/index.mjs";

const app = document.getElementById("studio");
// info comes from the host (server-side identity); me is null until and unless the host says who is signed in.
const S = { col: false, sideless: false, held: null, routeKey: "", info: { workspace: "", lead: null, me: null }, badges: {}, ctrl: null, read: null, badgesAt: -Infinity, iconBadgeWhy: "", needsAlertsWhy: "" };
// Taps feel instant: every place reads through one shared stale-while-revalidate cache (./cache.mjs), so a
// place it has seen draws at once from its last good answer, and a changed answer redraws the view, unless the person is typing there.
let redrawSoon = null;
let viewerAt = 0;   // the title read's view of who is viewing: bumped on every viewer change, so a read the previous viewer started commits nothing
const cache = swrCache(api, { onChange: (path) => {
  if (!S.read?.seen.has(path) || redrawSoon) return;
  // Never under the person's hands: not while they type or hold a draft, nor once they've touched the view since it drew.
  // A view that keeps itself current (the Agents wall) is never redrawn under it: each redraw aborted its reads and rebuilt its tiles
  // (the 4-5 s network read never finished).
  redrawSoon = setTimeout(() => { redrawSoon = null; if (S.touched || S.live || busyTyping(app.querySelector(".vmain"), document.activeElement)) return; render({ soft: true }); }, 60);
} });
// How long each tap took to draw: window.__studioNav, the last 50 navigations.
const navLog = (globalThis.__studioNav = []);
import { makeRouter } from "./router.mjs";
import { waiting } from "../kit/waiting.mjs";   // the kit's one waiting mark: any page or sidebar slow to draw shows it
import { machineName } from "./machine-name.mjs";
import { column } from "./column.mjs";
import { reportOwnerZone } from "./owner-zone.mjs";
const R = makeRouter(PLACES, location.origin);
const placeOf = R.placeOf;
export const parse = () => R.parse(location.href);
export const href = R.href;

// Back returns to the same place on the page (Back used to restore the story but reset its scroll to the top).
// The main area's scroll is kept per address for this tab, saved as the page is
// left (an in-app link, or a frame's link that loads a new document), and put back only when Back or Forward brings that address again,
// once the place has drawn. A new visit starts at the top. Storage that can't be used just means no restore.
// Named apart from render()'s own `scrolls` (a soft redraw's positions), which hid an earlier `scrolls` here.
const backScrollStore = createScrolls({ storage: (() => { try { return sessionStorage; } catch { return null; } })() });
const backRestore = createBackRestore({ store: backScrollStore, armed: (() => { try { return performance.getEntriesByType("navigation")[0]?.type === "back_forward"; } catch { return false; } })() });
function saveScroll() { const m = app.querySelector?.(".vmain"); if (m) backScrollStore.save(location.pathname + location.search, m.scrollTop); }

/** The back line's words, read once per piece from the Press (its kind, journal name or post title); the plain line while it reads. */
const backWordsCache = new Map();
function drawBack(el, back, signal, read) {
  if (!el) return;
  const date = back.slice(6, 16), paint = (piece) => { if (!signal.aborted) el.innerHTML = `<a class="or-link" href="${esc(back)}" data-back>${esc(backWords(piece, date))}</a>`; };
  const kind = back.includes("/front-page") ? "front-page" : back.includes("/journals/") ? "journal" : "post";
  const known = backWordsCache.get(back);
  paint(known ?? { kind, ...(kind === "front-page" ? {} : { name: "", title: "" }) });
  if (known || kind === "front-page") return;
  Promise.resolve(read(`/api/places/home/press/piece/${back.slice(6)}`)).then((d) => {
    const p = d && d.ok !== false ? { kind, name: d.piece?.name ?? "", title: d.piece?.title ?? "" } : null;
    if (p) { backWordsCache.set(back, p); paint(p); }
  }).catch(() => {});
}

export function go(to, { replace = false } = {}) {
  const cur = parse();
  const next = new URL(to, location.origin);
  if (next.origin !== location.origin) return;
  if (!replace) saveScroll();
  // An in-place swap of the address (Needs you's ref becoming its card's own) keeps "← Back to <piece>" (web/shell/back.mjs).
  const kept = replace ? backOf(location.search) : null;
  if (kept && !next.searchParams.has("back") && !/^\/home(?:\/|$)/.test(next.pathname)) next.searchParams.set("back", kept);
  // The hash stays: an app's deep link (/apps/herdr#rig=pm&seat=…) is read from it by the Apps place.
  const was = location.pathname + location.search;
  history[replace ? "replaceState" : "pushState"](null, "", next.pathname + next.search + next.hash);
  const n = parse();
  // Only the reading changed (a card opened in the drawer, or the drawer closed): the page stays as it is; only the drawer is drawn.
  // The same address again is a page asking to be drawn again (a terminal's Type or Watch, a Reconnect, a retry), so it is.
  if (S.page && S.page === pageOf(location.href) && location.pathname + location.search !== was) { drawDrawer(shell(), n.peek); return; }
  // Switching to another place opens its sidebar (design, "Default"); a fold held for a side-by-side view stays with the place it was on.
  if (n.place.id !== cur.place.id) { S.col = false; S.held = null; }
  render();
  if (!n.peek) app.querySelector(".vmain")?.focus({ preventScroll: true });
}

// ---------- the ctx every place gets ----------
// beside: a view in the drawer beside the page. It keeps itself current too, but it isn't the page: its live() leaves the page's own
// flag alone, or the page behind it would stop refreshing until the next navigation (closing the drawer isn't one).
function ctxFor(place, read = S.read ?? cache.reader(), { beside = false } = {}) {
  const at = viewerAt;   // the ctx belongs to the viewer it was built for
  return {
    api: read, go, href,
    /** This view keeps itself current; background changes never redraw it (it's redrawn by navigation only). */
    live: () => { if (!beside) S.live = true; },
    askAbout: ({ item, agent, ref, title }) => go(href({ agent: agent || S.info.lead || "everything", tab: "conv", about: item }) + (ref ? `&ref=${encodeURIComponent(ref)}` : "") + (title ? `&title=${encodeURIComponent(title)}` : "")),
    peek: (target) => go(withPeek(target)),
    get me() { return S.info.me; },
    // Who signed in, as the account menu shows them ({ email, name? }; null on a Studio with no sign-in): People's "(you)" card.
    get viewer() { return S.info.viewer ?? null; },
    // The sign-in door in front of this Studio (its info carries a Sign out): it serves the sign-in routes, so People invites in place and
    // lists who can open it. Core on its own has none (local only). access: the viewer's role at the door ("owner", "collaborator", ...).
    get behindDoor() { return !!S.info.signOut; },
    // A door of the host's own (info.door: Core configured with a door's server hooks): it decides who is admitted, but serves none of
    // the sign-in door's routes, so People neither lists nor invites through it; it only never says "anyone can open it".
    get ownDoor() { return !!S.info.door; },
    get access() { return typeof S.info.access === "string" ? S.info.access : ""; },
    // The chosen person's id (the You menu; null until one is chosen). Anything kept per person keys on this, never on the owner's name.
    get person() { return S.info.person?.id ?? null; },
    get lead() { return S.info.lead; },
    // The team's saved time zone (studio-ui.json owner.timeZone, else the one a browser recorded): its daily schedule follows it. null when none.
    get teamZone() { return typeof S.info.teamZone === "string" ? S.info.teamZone : null; },
    get workspace() { return workspaceName(); },
    // The workspace as configured (a name or a folder path): the stable key for what this browser keeps per workspace (pins, drafts, open
    // rows). Never shown; the shown name above can change its wording without moving what's kept.
    get workspaceKey() { return String(S.info.workspace || ""); },
    // What this Studio has set up, from the host's info (network): a place skips a read the Studio can't answer, so nothing 404s.
    has: (k) => S.info?.[k] === true,
    store: placeStore(place.id),
    badge: (n) => { if (viewerAt !== at) return; S.badges[place.id] = n; drawStrip(); },   // a view mounted for a previous viewer writes nothing into the next one's strip
    // The shared Needs-you watch: the place rides it instead of its own loop. null-free at call time by construction —
    // it is created at module load, before any place mounts.
    get needsWatch() { return needsW; },
    // openrig.ai's pages for this Studio (frame.mjs siteLinks): Account, Plan & billing, Invite people, a hosted machine; "" when unknown.
    get cloud() { return siteLinks(S.info, deskOf()); },
  };
}
const withPeek = (target) => R.withPeek(target, location.href);

// ---------- chrome: <openrig-shell> (the one Studio shell) ----------
// The shell is built once and kept: each render replaces only what changed in its slots (the tools, the sidebar, the page, the drawer),
// so the header, the chooser and an open menu stay put. The pieces' markup is ./frame.mjs.
// A rail icon: a place's glyph is a name in the UI kit's icon registry (web/kit/icons.mjs), drawn by <or-icon>; never a Unicode glyph.
const icon = (name) => `<span class="g"><or-icon name="${esc(name)}" size="20"></or-icon></span>`;
// A machine page: an added machine's own page, inside its primary Studio. The chooser leads back.
const MACHINE = Object.freeze({ name: machineName, back: "Back to your Studio" });   // a name with the word "machine" in it stays as is
// This machine's name: the setup copy in studio-ui.json.
/** The workspace as a person reads it: a name, never a server path. A workspace configured as a folder ("/home/hosted/work") reads by that
 *  folder's name in words ("Work"). */
const workspaceName = () => { const w = String(S.info.workspace || ""); if (!w.startsWith("/")) return w;
  const last = w.replace(/\/+$/, "").split("/").filter(Boolean).at(-1) ?? ""; const words = last.replace(/[-_]+/g, " ").trim(); return words ? words[0].toUpperCase() + words.slice(1) : ""; };
const hereName = () => (S.info.machinePage?.studio ? MACHINE.name(workspaceName() || "This") : workspaceName() || WORDS.thisMachine);
// No "Ask your lead" in the header: its button and ⌘K are gone; a lead is asked from its own Conversation.
// Your mode: At my desk, the one that's live; Away is coming soon.
// Nothing is stored. Its home is the account menu.
/** Who is reading, as the account menu names them: the verified sign-in's address (the host reads it), else the registered person. */
const viewerEmail = () => S.info.viewer?.email ?? "";
// "Viewing as" names only the person Studio resolved for Needs you (the pick, else this browser's default). With none, it names nobody, so
// it can never disagree with Needs you's "Choose who you're viewing as…".
const viewingName = () => S.info.person?.name ?? "";
/** A sign-in address as a short label: the part before '+' or '@', at most 24 characters. */
export function shortAddress(email) {
  // An address starting with '+' (+tag@x.example) keeps its local part rather than the whole address.
  const s = String(email ?? ""), at = s.split("@")[0], local = at.split("+")[0] || at || s;
  return local.length > 24 ? local.slice(0, 23) + "…" : local;
}
// The people list loads, fails or answers (people.mjs).
let peopleSeq = 0;
function loadPeople() {
  const seq = ++peopleSeq;
  S.peopleState = "loading";
  api("/api/studio/people").then((r) => {
    if (seq !== peopleSeq) return;   // a later open or retry owns the menu now
    const o = peopleOutcome(r); S.people = o.people; S.peopleState = o.state; S.peopleIds = !!o.bound;
    drawYouMenu();
  });
}
// "Viewing as": picks whose Needs you view is shown, a queue perspective. It's not
// authentication and adds no human envelope to terminal messages; no permissions. The host keeps the choice. Its rows are in the account
// menu, only when this machine has more than one person; they load when the menu opens.
const viewingHtml = () => peopleHtml({ people: S.people ?? [], state: S.peopleState ?? "", cur: S.info.person?.id ?? "", source: S.info.person?.source ?? "", ids: !!S.peopleIds });
// The people rows update in place, so the open menu stays open and a place is never remounted.
function drawYouMenu() {
  const box = app.querySelector("[data-viewing-list]"); if (box) box.innerHTML = viewingHtml();
}

// A place can say when it belongs on this Studio (shown(info)); the rest are left out of the strip, the phone bar, badges and routing.
// A machine page shows only this machine's Agents and its Accounts (where its agents are signed in).
// No Settings icon until Settings has a page (no icon leads to an empty page).
const MACHINE_PLACES = ["accounts", "agents"];
const shownPlaces = () => PLACES.filter((p) => (typeof p.shown !== "function" || p.shown(S.info) === true) && (!S.info.machinePage || MACHINE_PLACES.includes(p.id)));
/** Where a place this Studio doesn't show (or '/') opens: Accounts on a machine page, else Home, else (a Studio whose Home isn't shown: no
 *  folder for the Press) the first place it shows. */
const landing = () => (S.info.machinePage ? "/accounts" : shownPlaces().some((p) => p.id === "home") ? "/home" : `/${shownPlaces()[0]?.id ?? "agents"}`);

const store = () => { try { return localStorage; } catch { return null; } };
// A self-hosted Studio's enrollments (the host's info.networks, connected first) and the one this browser last chose (several connected: the chooser names the last chosen here, else the first). A per-browser convenience, so storage may fail.
const CHOICE_KEY = "studio:network-choice";
const deskNetworks = () => (Array.isArray(S.info.networks) ? S.info.networks : null);
const chosenNetwork = () => { try { return store()?.getItem(CHOICE_KEY) ?? ""; } catch { return ""; } };
document.addEventListener("click", (e) => {
  const a = /** @type {Element | null} */ (e.target instanceof Element ? e.target.closest("[data-choose-network]") : null);
  if (!a || !shell().contains(a)) return;
  e.preventDefault();
  try { store()?.setItem(CHOICE_KEY, a.getAttribute("data-choose-network") ?? ""); } catch { /* this browser keeps nothing: the first connected stays */ }
  drawHeader();
});
/** What the chooser says now (frame.mjs chooserOf), from this page's reads. */
/** The host's own network enrollments and binding, as the header reads them: openrig.ai's links fall back to them (frame.mjs siteLinks). */
const deskOf = () => ({ networks: deskNetworks(), chosen: chosenNetwork(), bound: typeof S.info.networkName === "string" ? S.info.networkName : "",
  boundId: typeof S.info.networkBoundId === "string" ? S.info.networkBoundId : "", boundHub: typeof S.info.networkBoundHub === "string" ? S.info.networkBoundHub : "" });
const chooserNow = () => chooserOf({ hasNetwork: S.info.network === true || S.info.networkUnknown === true, read: true,
  networks: deskNetworks(), chosen: chosenNetwork(), stale: S.info.networksStale === true, bound: typeof S.info.networkName === "string" ? S.info.networkName : "",
  boundId: typeof S.info.networkBoundId === "string" ? S.info.networkBoundId : "",
  unreachable: S.info.networkUnreachable === true });
function placesNodes() {
  const back = S.info.machinePage?.studio ? `<a slot="places" href="${esc(S.info.machinePage.studio)}" data-home-studio>${esc(MACHINE.back)}</a>` : "";
  return back + placesHtml({ networksHref: siteLinks(S.info, deskOf()).networks,
    desk: deskNetworks(), chosen: chosenNetwork(), stale: S.info.networksStale === true, asOf: S.info.networksAsOf ?? null });
}
function headerNodes() {
  const links = siteLinks(S.info, deskOf());
  // A machine page (an added machine's own page): no mode and no Account; the chooser leads back.
  const mp = !!S.info.machinePage?.studio;
  const shown = mp ? { ...links, account: "" } : links;
  const talk = talkLabel();
  return placesNodes() + helpHtml(links.help) + talkHtml(talk)
    + accountHtml({ email: viewerEmail(), name: S.info.me?.name ?? "", links: shown,
      choosable: !!S.info.choosable, viewing: viewingHtml(), mode: !mp, talk,
      iconBadge: { supported: title.supported, on: title.isOn(), why: S.iconBadgeWhy },
      needsAlerts: { supported: alerts.supported, on: alerts.isOn(), why: S.needsAlertsWhy } });
}
/** Replace the shell's children that carry one of these slots; the rest (tools, sidebar, page, drawer) are left as they are. */
function setSlots(slots, html) {
  const sh = shell();
  for (const el of [...sh.children]) if (slots.includes(el.getAttribute("slot"))) el.remove();
  sh.insertAdjacentHTML("afterbegin", html);
}
let headerShell = null, headerMarkup = null;
// Talk to an agent from any page (talk.mjs): the top bar's control opens that agent's conversation beside the page, or closes it. On an
// app with no agent yet, it is the app's own Talk to (its pick step gives the app's skill and opens the conversation); elsewhere the agent
// this person last talked to here, else the pick.
// Its words say what it opens: on an app, the app's own agent (or the pick, with none yet); elsewhere the last agent talked to.
const talkLabel = () => {
  if (/^\/apps\/[^/]+/.test(location.pathname)) {
    if (document.querySelector("[data-app-talk-choose]")) return TWORDS.talkAny;
    const own = /** @type {HTMLElement | null} */ (document.querySelector("button[data-app-talk][data-app-talk-name]"));
    if (own?.dataset.appTalkName) return TWORDS.talkTo(own.dataset.appTalkName);
  }
  const a = lastAgent(String(S.info.workspace || "")); return a ? TWORDS.talkTo(a.name) : TWORDS.talkAny;
};
async function openTalk() {
  if (parse().peek?.kind === "app-agent") { go(withPeek(null)); return; }
  const onApp = /^\/apps\/[^/]+/.test(location.pathname);
  const choose = onApp ? /** @type {HTMLElement | null} */ (document.querySelector("[data-app-talk-choose]")) : null;
  if (choose) { choose.click(); return; }
  const own = onApp ? /** @type {HTMLElement | null} */ (document.querySelector("button[data-app-talk]")) : null;
  if (own && own.getAttribute("aria-pressed") !== "true") { own.click(); return; }
  const a = lastAgent(String(S.info.workspace || ""));
  go(withPeek({ kind: "app-agent", ref: a?.id ?? "-" }));
}
document.addEventListener("click", (e) => {
  const t = /** @type {Element | null} */ (e.target instanceof Element ? e.target.closest("[data-talk-agent]") : null);
  if (!t || !shell().contains(t)) return;
  e.preventDefault(); t.closest("details")?.removeAttribute("open");
  void openTalk();
});
globalThis.addEventListener?.("or-talk-agent", () => drawHeader());
function drawHeader() {
  const sh = shell();
  // The chooser: the current network's name, "Not on a network yet" (WORDS.noNetwork, the shell's no-network-label) once it's known this Studio has none, else this Studio's own name.
  const ch = chooserNow();
  sh.toggleAttribute("no-network", ch.none);
  if (ch.name) sh.setAttribute("place-name", ch.name); else sh.removeAttribute("place-name");
  // Which machine this Studio is: "Studio · <machine>" beside the O mark, once its name is known.
  sh.setAttribute("product", productLabel(workspaceName()));
  if (ch.state) sh.setAttribute("place-state", ch.state); else sh.removeAttribute("place-state");
  const html = headerNodes();
  if (headerShell === sh && headerMarkup === html) return;
  // A chooser refresh may answer after a keyboard reader has tabbed into it. Leave identical nodes alone; when its words changed,
  // keep focus on the same destination (or its disclosure if that destination went away), including the phone's fixed sheet.
  const active = document.activeElement;
  const focused = active?.parentNode === sh && active.getAttribute("slot") === "places";
  const href = focused ? active.getAttribute("href") : null;
  setSlots(["places", "help", "header-actions"], html);
  headerShell = sh; headerMarkup = html;
  if (focused) {
    const dest = [...sh.querySelectorAll(':scope > a[slot="places"][href]')].find((a) => a.getAttribute("href") === href);
    (dest ?? sh.shadowRoot?.querySelector('[part="switcher-button"]'))?.focus({ preventScroll: true });
  }
}
/** The account menu's icon switch after a choice: updated in place where it stands - a header redraw rebuilds
 *  header-actions, which would close the very menu the person just used. */
function refreshIconBadgeSwitch() {
  const input = shell()?.querySelector("input[data-icon-badge]");
  if (!input) { drawHeader(); return; }   // no switch drawn (unsupported, or the header has yet to draw): a redraw is safe there
  input.checked = title.isOn();
  const label = input.closest("label");
  const note = label?.parentElement?.querySelector(':scope > .st-mnote[data-icon-badge-note]') ?? null;
  if (S.iconBadgeWhy) {
    const p = note ?? document.createElement("p");
    p.className = "st-mnote"; p.dataset.iconBadgeNote = ""; p.textContent = S.iconBadgeWhy;
    if (!note) label?.after(p);
  } else note?.remove();
}
/** The desktop-alerts switch after a choice: the same in-place rule as the icon switch above. */
function refreshNeedsAlertsSwitch() {
  const input = shell()?.querySelector("input[data-needs-alerts]");
  if (!input) { drawHeader(); return; }   // no switch drawn (unsupported, or the header has yet to draw): a redraw is safe there
  input.checked = alerts.isOn();
  const label = input.closest("label");
  const note = label?.parentElement?.querySelector(':scope > .st-mnote[data-needs-alerts-note]') ?? null;
  if (S.needsAlertsWhy) {
    const p = note ?? document.createElement("p");
    p.className = "st-mnote"; p.dataset.needsAlertsNote = ""; p.textContent = S.needsAlertsWhy;
    if (!note) label?.after(p);
  } else note?.remove();
}
let stripShell = null, stripMarkup = null;
function drawStrip() {
  const cur = parse().place.id, sh = shell();
  const html = toolsHtml(shownPlaces(), cur, S.badges, icon);
  // The same strip isn't drawn again, but the title and the icon still take its value (the page's own title may have changed).
  if (stripShell === sh && stripMarkup === html) { title.apply(S.badges.needs); return; }
  // A count can change while a keyboard reader is on an icon: keep focus on the same place, as drawHeader does.
  const active = document.activeElement;
  const focused = active?.parentNode === sh && active.getAttribute("slot") === "tools" ? active.dataset.place : null;
  for (const el of [...sh.querySelectorAll(':scope > [slot="tools"]')]) el.remove();
  sh.querySelector(":scope > [slot=sidebar]")?.insertAdjacentHTML("beforebegin", html);
  stripShell = sh; stripMarkup = html;
  if (focused) sh.querySelector(`:scope > [slot=tools][data-place="${focused}"]`)?.focus({ preventScroll: true });
  title.apply(S.badges.needs);   // the title and the icon take the same value the strip just drew, whatever wrote it
}
// The title's Needs-you prefix (title.mjs): one more reader of the same badge read the strip uses, woken by the live stream's queue
// events (the place's own floor, so a burst is one fetch) and by the person's return to the tab — a hidden tab still hears the
// stream, so the count moves without a timer. A viewer change empties S.badges and re-renders, which is its reset.
// The one Needs-badge read both readers share: the title's refresh and the 30 s loop await the same in-flight promise
// instead of racing (a cached hit can never supersede the forced-fresh read, and a render's cancellation can never kill
// the loop's read — the flight's signal is its own, a read's lifetime tied to no render). One flight at a time; a caller
// arriving while one is out joins it. The flight still goes through the shared cache as a forced-fresh reader: fresh
// bypasses hits but the answer lands via keep(), so the shell's gated loop reads the same fresh value; this publisher is the revalidator.
let needsFlight = null;
const needsBadge = () => {
  if (needsFlight) return needsFlight;
  const at = viewerAt;   // the flight belongs to the viewer it started under: a change mid-read discards the result
  const p = shownPlaces().find((x) => x.id === "needs");
  if (!p?.badge) return Promise.resolve(null);
  needsFlight = Promise.resolve(p.badge(ctxFor(p, cache.reader({ fresh: true })), new AbortController().signal)).then((n) => {
    if (viewerAt !== at) return undefined;   // a read the previous viewer started commits nothing
    if (n !== S.badges.needs) { S.badges.needs = n; drawStrip(); }   // drawStrip's title.apply keeps the one publisher
    title.markRead();
    return n;
  }).finally(() => { needsFlight = null; });
  return needsFlight;
};
const title = titleSync({ read: needsBadge, live: liveClient(globalThis) });
// The shared Needs-you watch: the items read and its two triggers (the live stream's queue events under the place's
// own floor, and the poll floor — the only way other machines' items appear) lifted out of the place. One read per trigger feeds
// the place when mounted and the alerts when armed, and refreshes the badge through titleSync's own read (through
// needsBadge, so the badge stays one fetch). A live event can reach both this watch and titleSync with its own floor.
// While alerts are off the place's behaviour is exactly today's (the watch pauses
// while hidden); while they are on it reads wherever the person is, hidden included.
const needsRead = () => {
  const p = shownPlaces().find((x) => x.id === "needs");
  if (!p) return Promise.resolve(null);   // not a place this viewer may see (a machine page): no Needs items read
  const c = ctxFor(p, cache.reader());
  return c.api("/api/places/needs/items", { fresh: true });
};
const needsW = needsWatch({
  live: liveClient(globalThis),
  read: needsRead,
  onBadge: () => { void title.refresh(); },
  pollMs: needsPollMs,
});
// The alert delivery: the person's opt-in switch, one Notification per new viewer-owned item, and the seen set that
// makes it one per item across tabs. Quiet exactly while the person is on the Needs place, the tab visible and the window
// focused; a click focuses Studio and opens the card.
const alerts = needsAlerts({
  watch: needsW,
  read: needsRead,
  go: (h) => go(h),
  openHref: (k) => href({ needs: { open: k } }),   // the same href the place's own open-card links take (ctx.href({ needs: { open } }))
  viewer: () => S.info.person?.id ?? null,
  isOnNeeds: () => parse().place?.id === "needs",
  writes: () => cache.gen(),   // the same write generation the shared cache uses: a watch response predating the person's own write is discarded here too
});
// The one drawer: reading is beside the page (the kit's <or-drawer mode="beside">; a full-screen sheet on a phone).
// It reads a file (Files) or any kind a place declares in peekKinds (knowledge, decisions, results). Its head is
// 'KIND · name' ('LEARNED.md · Testing', 'DECIDED', 'result.md'), then Open in Files or Open full, and ✕; Esc closes it.
// A kind's place returns its head from peek() ({ kind, name, filesHref?, fullHref? }).
// A place's link is used only when it's this app's own path (/...) or https: never another scheme.
const safeHref = (u) => (typeof u === "string" && (/^\/(?!\/)/.test(u) || /^https:\/\//.test(u)) ? u : "");
// A place's head may name what the drawer goes back to (back: an app's name): on a phone, where the drawer is a sheet over that page, the way
// back reads "‹ <name>" in place of the small ✕ (the kit's own close, data-drawer-close).
const viewerHead = (h) => (typeof h.back === "string" && h.back ? `<button class="or-drawer-back vback" type="button" data-drawer-close>‹ ${esc(h.back)}</button>` : "")
  + `<b class="vhk" id="viewer-title" style="font-weight:500;font-size:14px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${h.kind ? `<span class="lab" style="margin-right:6px">${esc(h.kind)}</span>` : ""}${esc(h.name ?? "")}</b>`
  + `<span class="row">${safeHref(h.filesHref) ? `<a class="btn ghost sm" href="${esc(safeHref(h.filesHref))}">Open in Files</a>` : safeHref(h.fullHref) ? `<a class="btn ghost sm" href="${esc(safeHref(h.fullHref))}">Open full</a>` : ""}<button class="ic" type="button" id="vx" aria-label="Close the viewer">✕</button></span>`;
/** The reading drawer for this address's peek (or none), drawn on its own: opening or closing a reading changes only the address's peek,
 *  so it never redraws the page or reads the sidebar again (closing the drawer reloaded the sidebar). Its reads have their own
 *  abort, so a page redraw doesn't stop a reading half way. @param {any} sh @param {any} peek */
function drawDrawer(sh, peek) {
  col.fold(sideBySide(peek));   // a side-by-side view (an agent's chat beside an app) has the sidebar's room while it's open
  // The same reading, open or still being read, is left alone: a page redraw (the cache's background refresh comes every few seconds) never
  // stops a slow file's read half way, so it can't stay empty.
  // A side-by-side view belongs to the page beside it too: the same chat beside another app is drawn again, so its return label names
  // the app under it now.
  const besidePage = sideBySide(peek) ? location.pathname : "";
  const k = peekKey(peek), cur = sh.querySelector(":scope > or-drawer");
  if (peek && cur?.isOpen && cur.dataset.peek === k && S.peekKey === k && (cur.dataset.page ?? "") === besidePage) return;
  S.peekKey = k;
  S.peekCtrl?.abort(); S.peekCtrl = new AbortController(); const signal = S.peekCtrl.signal;
  // A reading that fails says so in the drawer, as a page's part does (render's guard).
  const guard = (/** @type {Promise<any>} */ p, /** @type {any} */ where) => p.catch((e) => { if (!signal.aborted) where.innerHTML = `<p class="empty">This couldn't load. ${esc(e?.message ?? "")}</p>`; });
  // The drawer: a fresh body for this peek (or none), opened beside the page; closing it (✕, Esc, Close) leaves the peek's address.
  // The same reading already open stays as it is (a redraw, the cache's background refresh among them, replayed its opening, so
  // it seemed to open twice): it's read again only if its read hadn't finished when this redraw stopped it.
  const key = peekKey(peek), old = sh.querySelector(":scope > or-drawer");
  const same = !!peek && !!old?.isOpen && old.dataset.peek === key && (old.dataset.page ?? "") === besidePage;
  if (!same) {
    if (old?.isOpen && !peek) { S.closingDrawer = true; old.close(); S.closingDrawer = false; }
    old?.remove();
    sh.insertAdjacentHTML("beforeend", drawerHtml(peek));
  }
  if (peek) {
    const dr = sh.querySelector(":scope > or-drawer"), vb = app.querySelector("#viewer-body"), owner = R.peekPlace(peek.file ? "file" : peek.kind);
    dr.dataset.peek = key; dr.dataset.page = besidePage;
    // A kind's place returns its head; the shell draws it (one drawer, one header) once the body knows what it is.
    if (owner && !(same && dr.dataset.loaded === key)) { dr.dataset.loaded = ""; guard(Promise.resolve(owner.peek?.(vb, peek, ctxFor(owner, undefined, { beside: true }), signal)).then((h) => {
      if (signal.aborted) return;
      dr.dataset.loaded = key;
      const vh = app.querySelector(".vh3"); if (!peek.file && h && typeof h === "object" && vh) vh.innerHTML = viewerHead(h);
    }), vb); }
    if (!same) requestAnimationFrame(() => { if (!signal.aborted) dr.open?.(); });
  }
}
/** The page an address shows, without the reading open beside it (its peek). @param {string} href */
const pageOf = (href) => { const u = new URL(href, location.origin); u.searchParams.delete("peek"); u.searchParams.sort(); return u.pathname + u.search; };
/** A side-by-side view: a kind its place lists in sideBySide (an agent's chat beside an app). It sits beside the page, not over it: the
 *  sidebar folds for its room while it's open, and only its ✕ or Esc closes it, never a click on the page. @param {any} peek */
const sideBySide = (peek) => !!peek?.kind && !peek.file && !!R.peekPlace(peek.kind)?.sideBySide?.includes?.(peek.kind);
/** One reading's identity: the same file, or the same kind and ref, is the same reading. @param {any} peek */
const peekKey = (peek) => (!peek ? "" : peek.file ? `file:${peek.file.root}:${peek.file.path}` : `${peek.kind}:${peek.ref ?? ""}`);
function drawerHtml(peek) {
  // A file read beside another place's page says where it opens in full: "Open in Files" (a mission's Notes and Spec); inside
  // Files itself it's "Open full".
  const away = !/^\/files(\/|$)/.test(globalThis.location?.pathname ?? "");
  const head = peek?.file ? { name: peek.file.path.split("/").pop(), [away ? "filesHref" : "fullHref"]: href({ file: peek.file }) } : { name: "" };
  return `<or-drawer slot="drawer" mode="beside" id="viewer"><div class="or-drawer st-viewer" role="complementary" aria-labelledby="viewer-title">`
    + `<div class="or-drawer-head vh3">${peek ? viewerHead(head) : ""}</div><div class="or-drawer-body vb3" id="viewer-body"></div></div></or-drawer>`;
}
/** The waiting mark beside a slot until the slot has anything in it (after 250 ms, so a fast page never flashes it). A page draws into its own
 *  slot as before; the mark sits just before it and leaves on the slot's first content, on leaving the page, or when the page's draw settles.
 *  @param {HTMLElement} slot @param {string} what the main area's words ("Loading Agents…"); a sidebar shows the dots alone
 *  @param {AbortSignal} signal */
function untilDrawn(slot, what, signal) {
  const has = () => slot.childElementCount > 0 || !!slot.textContent?.trim();
  /** @type {HTMLElement | null} */ let mark = null;
  const done = () => { clearTimeout(t); obs?.disconnect(); mark?.remove(); mark = null; };
  const obs = typeof MutationObserver === "function" ? new MutationObserver(() => { if (has()) done(); }) : null;
  obs?.observe(slot, { childList: true, subtree: true, characterData: true });
  const t = setTimeout(() => { if (signal.aborted || has() || !slot.parentElement) return done();
    mark = /** @type {HTMLElement} */ (slot.ownerDocument.createElement("div")); mark.className = what ? "pad shell-wait" : "shell-wait side";
    mark.innerHTML = what ? waiting(what) : waiting("").replace(/<span class="or-wait-what">[\s\S]*?<\/span>/, "");
    slot.before(mark); }, 250);
  signal.addEventListener("abort", done, { once: true });
  return done;
}
/** The shell, built once: its header from the host's info, and the page's regions it keeps. */
function shell() {
  let sh = app.querySelector(":scope > openrig-shell");
  if (sh) return sh;
  app.innerHTML = `<openrig-shell product="${PRODUCT}" home-href="/home" tools-label="${WORDS.sections}" switcher-label="${WORDS.switcher}" places-label="${WORDS.places}" no-network-label="${WORDS.noNetwork}" place-name="${esc(hereName())}">`
    + `<div slot="sidebar" class="vside"></div>${wipBand()}${updateBand()}<div class="vmain" tabindex="-1"></div>${drawerHtml(null)}</openrig-shell>`;
  sh = app.querySelector(":scope > openrig-shell");
  // The icon-only strip's label beside its icon is the kit shell's own (1.33.0).
  drawHeader(); drawExposed();   // an exposure read before the shell existed is drawn now
  return sh;
}

// Shared on the internet through Tailscale Funnel without a sign-in (the host's EXPOSED_WORDS): a band on every page until it's fixed.
const exposedBand = () => (S.info?.exposed?.why ? `<div class="or-notice warn band exb" role="alert" data-exposed><p>${esc(S.info.exposed.why)}</p></div>` : "");
function drawExposed() {
  const sh = app.querySelector(":scope > openrig-shell"); if (!sh) return;
  sh.querySelector(":scope > .exb")?.remove();
  if (S.info?.exposed?.why) sh.querySelector(":scope > .vmain")?.insertAdjacentHTML("beforebegin", exposedBand());
}

// Studio updating under the open page (update.mjs: running boxes update themselves, and the reload must be gentle). The
// same band, in place, never a remount: "isn't answering ... may be updating" while this Studio's server is away, then "has been updated"
// with Reload once it answers with another version. Reload carries what the person typed into the same boxes.
const tabStore = () => { try { return sessionStorage; } catch { return null; } };
// The same periodic info read carries the network's state; when it moved (the hub went away or came
// back), the header redraws and the open page reads its network again ("studio-network"), with no reload and no all-clear.
const onInfo = (/** @type {any} */ next) => {
  // The Funnel exposure band follows every accepted read (Core restarts the same Studio build when its funnels change): added, kept or
  // removed in place, never remounting the page.
  const ex = mergeExposed(S.info, next); if (ex.changed) { S.info = ex.info; drawExposed(); }
  const m = mergeNetworkInfo(S.info, next); if (!m.changed) return;
  S.info = m.info; drawHeader(); document.dispatchEvent(new CustomEvent("studio-network"));
};
const upd = updateWatch({ readInfo: () => api("/api/studio/info"), visible: () => document.visibilityState !== "hidden", onInfo });
onReach((status) => upd.noteAnswer(status));
// A turn-on restarting Studio (Apps' Turn on, or an agent's rig ui enable-app): Core says so on its event stream a moment before Studio
// stops, heard here on the page's one live client, so the band says "Studio is restarting to add <app>" rather than "isn't answering".
// Back, once Apps lists it, the band offers it ("<app> is on." Open), until it's opened or dismissed; a page already on it never shows that.
const turnOn = { turning: /** @type {{ id: string, name: string, at: number } | null} */ (null), added: /** @type {{ id: string, name: string } | null} */ (null),
  expires: /** @type {any} */ (null) };
const onAppPage = (/** @type {string} */ id) => location.pathname === `/apps/${encodeURIComponent(id)}`;
liveClient(window)?.listen((m) => {
  for (const e of m.events ?? []) {
    const t = turningOf(e); if (!t) continue;
    turnOn.turning = { ...t, at: Date.now() }; turnOn.added = null;
    // While Studio stays away the watcher says nothing more, so the band redraws itself when the restart's words go stale (bandOf's
    // TURNING_FRESH_MS), one timer for the turn-on now tracked.
    clearTimeout(turnOn.expires); turnOn.expires = setTimeout(drawUpdate, TURNING_FRESH_MS);
    upd.expectAway(); drawUpdate();
  }
});
// "updated" promises typed words only when the version a Reload goes to says it puts them back (upd.carries); "away" never offers Reload.
const updateBand = () => { const b = bandOf({ state: upd.state, carries: upd.carries, turning: turnOn.turning, added: turnOn.added, now: Date.now() }); return !b ? ""
  : `<div class="or-notice ${b.tone} band upd" role="status"><p>${esc(b.text)}</p>${b.reload ? `<button class="or-btn small" type="button" data-update-reload>${esc(UPDATE_WORDS.reload)}</button>` : ""}${
    b.open ? `<a class="or-btn small" href="/apps/${encodeURIComponent(b.open.id)}" data-turned-open>${esc(TURN_ON_WORDS.open(b.open.name))}</a><button class="or-btn small ghost" type="button" data-turned-dismiss>${esc(TURN_ON_WORDS.dismiss)}</button>` : ""}</div>`; };
function drawUpdate() {
  const sh = app.querySelector(":scope > openrig-shell"); if (!sh) return;
  sh.querySelector(":scope > .upd")?.remove();
  const band = updateBand(); if (band) sh.querySelector(":scope > .vmain")?.insertAdjacentHTML("beforebegin", band);
}
upd.events.addEventListener("change", () => {
  // Back after a turn-on's restart: offered only once Apps lists it (a turn-on that failed offers nothing; the Apps row or the agent says
  // why). Not listed yet, Apps is asked again a few times (watchAdded); still not, the restart's words stay for the next time it's away.
  const t = turnOn.turning;
  if (upd.state === "ok" && t) void watchAdded({ t, current: (x) => turnOn.turning === x && upd.state === "ok", list: () => api("/api/studio/apps"),
    done: (x) => { turnOn.turning = null; turnOn.added = onAppPage(x.id) ? null : { id: x.id, name: x.name }; drawUpdate(); } });
  drawUpdate();
});
installWip();

// The sidebar column (column.mjs): the person's collapse choice (S.col) and the route's own "no sidebar" (S.sideless, ctx.sideless).
const col = column(S, () => ({ sh: app.querySelector(":scope > openrig-shell"), main: app.querySelector(".vmain"), open: app.querySelector('[data-sidebar="show"]') }));
// ---------- render ----------
export async function render({ soft = false } = {}) {
  const { place, route, peek } = parse();
  // A place this Studio doesn't show isn't reachable by its URL either: it opens Home instead.
  if (!shownPlaces().includes(place)) { history.replaceState(null, "", landing()); return render(); }
  S.ctrl?.abort(); S.ctrl = new AbortController(); const signal = S.ctrl.signal;
  // The turn-on band's app opened by any route (Apps opens it itself after its own Turn on): its offer is done.
  if (turnOn.added && onAppPage(turnOn.added.id)) { turnOn.added = null; drawUpdate(); }
  // A turn-on's restart isn't over because a page asked for the app's URL (an answer from before the restart is ok too): it ends only once
  // Apps lists the app (watchAdded's done), which then skips the offer for a page already on it.
  const t0 = performance.now();
  // A redraw keeps where the person was scrolled.
  const scrolls = soft ? [...app.querySelectorAll(".vmain, .vside")].map((el) => el.scrollTop) : null;
  const read = (S.read = cache.reader()); S.touched = false; S.live = false;
  const ctx = ctxFor(place, S.read);
  // A route has a sidebar until its place says otherwise, any time while it's shown (Home once its read finds the Press empty).
  // A soft redraw of the same route (the cache's background refresh) keeps it, so Home's column doesn't flash back.
  const routeKey = location.pathname + location.search;
  ctx.sideless = col.route(signal, { keep: soft && S.routeKey === routeKey }); S.routeKey = routeKey;
  const sh = shell();
  app.className = "dev";
  sh.setAttribute("rail-label", place.label);
  // Phone: no sidebar; Agents drills down in its main area. The other places still keep theirs behind the menu button.
  // Needs you too: its views and filters are in its main area on a phone.
  // Home (the Press) too: on a phone its days are rows in the main area, then the piece.
  const v2side = place.id === "agents" || place.id === "needs" || place.id === "home";
  sh.toggleAttribute("narrow-menu", !v2side);
  drawStrip();
  // The sidebar's head names the place and hides it (« and ⌘B; click the open section again); » brings it back.
  const side = sh.querySelector(":scope > .vside"), main = sh.querySelector(":scope > .vmain");
  // Agents' sidebar starts with its search, no head. It still hides with ⌘B or a click on Agents in the tool
  // strip (the kit shell's toggleSidebar), and » brings it back. The other places keep their head until their v2 page.
  // Needs you's sidebar starts with "Go to a ref", no head either; Work's with its find, its sidebar still behind
  // the menu on a phone (Decisions and the missions are reached there).
  const nohead = v2side || place.id === "work";   // Home's sidebar starts with its days (the search lands there in step 2)
  side.innerHTML = `${nohead ? "" : `<div class="sidehead"><span class="lab">${esc(place.label)}</span><button class="ic" type="button" data-sidebar="hide" title="Hide the sidebar (⌘B)" aria-label="Hide the sidebar">«</button></div>`}<div id="slot-side"></div>`;
  main.className = "vmain";   // its colpad, the » and the column itself: col.apply() below, from S.col and S.sideless
  // A page opened from a Press piece's link: "← Back to <piece> · <day>" above it (web/shell/back.mjs), never on Home itself.
  const back = place.id === "home" ? null : backOf(location.search);
  main.innerHTML = `<button class="ic colopen" type="button" data-sidebar="show" title="Show the sidebar (⌘B)" aria-label="Show the sidebar" hidden>»</button>${back ? `<p class="press-back" id="slot-back"></p>` : ""}<div id="slot-main" style="display:contents"></div>`;
  col.apply();   // the column per the person's choice and the route's own (column.mjs)
  if (back) drawBack(app.querySelector("#slot-back"), back, signal, read);
  // Refresh a place's list without remounting its main view (an app may have an unfinished draft).
  ctx.refreshSidebar = () => {
    if (!signal.aborted) return Promise.resolve(place.sidebar(app.querySelector("#slot-side"), route, ctx, signal));
  };
  const sideEl = app.querySelector("#slot-side"), mainEl = app.querySelector("#slot-main");
  const guard = (p, where) => p.catch((e) => { if (!signal.aborted) where.innerHTML = `<p class="empty">This part of Studio couldn't load. ${esc(e?.message ?? "")}</p>`; });
  let drawn = Promise.resolve();
  // Many pages read from other machines and can take seconds; a page or sidebar that hasn't drawn anything after a
  // moment shows the kit's waiting mark beside it, gone the moment the page draws (a page draws into its own slot; the mark is never in it).
  const stopMain = route.unknown ? () => {} : untilDrawn(mainEl, `Loading ${place.label}…`, signal), stopSide = !route.unknown && sideEl ? untilDrawn(sideEl, "", signal) : () => {};
  if (route.unknown) mainEl.innerHTML = `<p class="empty">There's nothing at this address. <a class="or-link" href="/${place.id}">Go to ${esc(place.label)}</a></p>`;
  else drawn = guard(Promise.resolve(place.main(mainEl, route, ctx, signal)), mainEl);
  drawn.finally(stopMain);
  // The top bar's Talk to names what it opens on this page (an app's own agent, else the one last talked to): drawn again once the page
  // has drawn, never by a route already replaced.
  drawn.then(() => { if (!signal.aborted) drawHeader(); });
  if (scrolls) requestAnimationFrame(() => [...app.querySelectorAll(".vmain, .vside")].forEach((el, i) => { if (scrolls[i] !== undefined) el.scrollTop = scrolls[i]; }));
  const backTop = backRestore.take(location.pathname + location.search, soft);
  if (backTop > 0) {
    const top = backTop;
    drawn.then(() => { if (!signal.aborted) requestAnimationFrame(() => { const m = app.querySelector(".vmain"); if (m) m.scrollTop = top; }); });
  }
  if (!soft) drawn.then(() => { if (signal.aborted) return; navLog.push({ path: location.pathname + location.search, ms: Math.round(performance.now() - t0), cached: read.missed === 0 && read.seen.size > 0 }); if (navLog.length > 50) navLog.shift(); });
  if (sideEl) guard(Promise.resolve(place.sidebar(sideEl, route, ctx, signal)), sideEl).finally(stopSide); else stopSide();
  S.page = pageOf(location.href);
  drawDrawer(sh, peek);
  // Other places' badges: at most every 30 s, never on every tap (each Needs badge is a Core read). Their own reader, so a
  // changed badge never redraws the page.
  if (soft || performance.now() - S.badgesAt < 30_000) return;
  S.badgesAt = performance.now();
  const at = viewerAt;   // the pass belongs to the viewer it ran under: no badge completion may land in the next viewer's strip
  for (const p of shownPlaces()) if (p.badge && p.id !== place.id) {
    if (p.id === "needs") { void needsBadge().catch(() => {}); continue; }   // the shared flight: its own signal, its own viewer guard, its own markRead
    Promise.resolve(p.badge(ctxFor(p, cache.reader()), signal)).then((n) => { if (signal.aborted || viewerAt !== at) return; if (n !== S.badges[p.id]) { S.badges[p.id] = n; drawStrip(); } }).catch(() => {});
  }
}

// ---------- events ----------
function toggleSidebar(trigger) {
  const sh = shell();
  if (sh.hasAttribute("narrow")) { sh.toggleRail(); return; }
  if (!col.toggle()) return;   // a route with no sidebar takes no toggle: the person's own choice stays as it was
  const open = app.querySelector('[data-sidebar="show"]');
  if (trigger?.matches("button")) (S.col ? open : app.querySelector('[data-sidebar="hide"]') ?? app.querySelector("#v2find"))?.focus();
  else if (trigger?.dataset.place) sh.querySelector(`:scope > [slot=tools][data-place="${trigger.dataset.place}"]`)?.focus();
}
// The drawer closed itself (✕, Esc, its Close): the address leaves the peek, as ✕ always did.
// A plain click anywhere outside the reading drawer closes it, as its ✕ and Esc do. A link, a button or a field does its own
// thing (another card opens its own reading in the drawer; a link goes where it goes), so a click on one is left alone. A side-by-side view
// (sideBySide: an agent's chat beside an app) isn't a popover: drawing a mark on the app or clicking its header leaves it open.
export const closesDrawer = (/** @type {any} */ t) => !!t?.closest && !t.closest("or-drawer") && !t.closest('a[href], button, input, select, textarea, summary, label, [role="button"], [contenteditable]');
document.addEventListener("click", (e) => {
  const peek = parse().peek;
  if (!peek || sideBySide(peek) || e.defaultPrevented || e.button !== 0 || !closesDrawer(e.target)) return;
  go(withPeek(null), { replace: true });
});
document.addEventListener("or-drawer-close", (e) => { if (!S.closingDrawer && e.target?.id === "viewer" && parse().peek) go(withPeek(null), { replace: true }); });
// The account menu opened: load the people for Viewing as (only where there's a choice).
// People's "Add me" made this browser's person (the host set the Viewing as pick): read who's viewing again for the header and badges, in
// place, never a remount (People keeps its own line that says so).
document.addEventListener("studio-person-changed", async () => {
  cache.reset(); S.badges = {}; S.badgesAt = -Infinity; viewerAt++; title.reset(); alerts.reset();
  S.info = await api("/api/studio/info").then((x) => (x.ok === false ? S.info : x)); drawYouMenu(); drawHeader(); drawExposed();
});
document.addEventListener("toggle", (e) => { if (e.target?.matches?.("[data-account-menu]") && e.target.open && S.info.choosable) { loadPeople(); drawYouMenu(); } }, true);
// The icon-badge switch: one change, the one moment a permission may be asked (where the platform needs one); refused, it goes
// back off and the menu says why.
document.addEventListener("change", (e) => {
  const t = e.target?.closest?.("[data-icon-badge]"); if (!t || !app.contains(t)) return;
  void title.setIconOn(/** @type {HTMLInputElement} */ (t).checked).then((r) => { S.iconBadgeWhy = r.ok ? "" : (r.why ?? ""); refreshIconBadgeSwitch(); });
});
// The desktop-alerts switch: the same shape — the one permission ask is at turn-on; refused or unsupported, it
// stays off with the why and the menu re-renders the unchecked box.
document.addEventListener("change", (e) => {
  const t = e.target?.closest?.("[data-needs-alerts]"); if (!t || !app.contains(t)) return;
  void alerts.setOn(/** @type {HTMLInputElement} */ (t).checked).then((r) => { if (r.superseded) return; S.needsAlertsWhy = r.ok ? "" : (r.why ?? ""); refreshNeedsAlertsSwitch(); });
});
document.addEventListener("click", (e) => {
  const t = e.target.closest("a,button"); if (!t || !app.contains(t)) return;
  if (t.dataset.updateReload !== undefined) {   // the update band's: carry only into a version that puts the words back
    // Asked afresh first: if the server went away or changed back meanwhile, the band redraws instead of reloading.
    upd.recheck().then(() => {
      if (upd.state !== "updated") return;
      if (upd.carries) reloadKeepingTyped({ root: app, storage: tabStore(), location, now: Date.now() }); else location.reload();
    });
    return;
  }
  // The turn-on band's Open (a link, followed below) and Dismiss: either way it's done.
  if (t.dataset.turnedOpen !== undefined || t.dataset.turnedDismiss !== undefined) { turnOn.added = null; drawUpdate(); if (t.dataset.turnedDismiss !== undefined) return; }
  if (t.dataset.sidebar) { toggleSidebar(t); return; }
  if (t.id === "vx") { go(withPeek(null), { replace: true }); return; }
  if (t.dataset.peopleRetry) { loadPeople(); drawYouMenu(); return; }
  if (t.dataset.person || t.dataset.personDefault) {
    api("/api/studio/person", { method: "POST", body: { person: t.dataset.personDefault ? null : t.dataset.person } }).then(async (r) => {
      if (r.ok === false) { const m = app.querySelector("#peoplemsg"); if (m) m.textContent = r.why; return; }
      cache.reset();   // another person's view: nothing read for the last one is reused
      S.badges = {}; S.badgesAt = -Infinity; title.reset(); viewerAt++; alerts.reset();
      S.info = await api("/api/studio/info").then((x) => (x.ok === false ? S.info : x)); drawYouMenu(); drawHeader(); drawExposed(); render();
    }); return;
  }
  if (t.tagName === "A" && t.dataset.place && t.getAttribute("slot") === "tools" && parse().place.id === t.dataset.place) { e.preventDefault(); toggleSidebar(t); return; }
  // A link whose own handler already took the click (a document card opening its reading in the drawer, peekDoc) isn't followed as well
  // (the card opened the drawer and then the page went to Files, so the drawer came up empty and the sidebar reloaded).
  // A chooser entry that opens another network (data-network-link) is a whole page of its own: the browser goes there, never this page's
  // in-place route, so the host serves that network.
  if (t.tagName === "A" && !e.defaultPrevented && t.dataset.networkLink === undefined) {
    const h = t.getAttribute("href") ?? "";
    if (h.startsWith("/") && !h.startsWith("//") && !h.startsWith("/api/") && !h.startsWith("/.openrig/") && !t.target && !e.metaKey && !e.ctrlKey && !e.shiftKey && e.button === 0) { e.preventDefault(); go(h); }
  }
});
document.addEventListener("keydown", (e) => { if ((e.metaKey || e.ctrlKey) && (e.key || "").toLowerCase() === "b") { e.preventDefault(); toggleSidebar(); } });
// "/" moves to the first drawn search showing the key hint (Agents' and Apps' finds), never while typing or with a modifier: once, for every place.
installSearchKey(document);
for (const ev of ["pointerdown", "keydown"]) document.addEventListener(ev, (e) => { if (e.target?.closest?.(".vmain,.vside")) S.touched = true; }, true);
document.addEventListener("keydown", (e) => {
  // Keys inside an open dialog are the dialog's: Escape closes it (its own cancel), never the viewer behind it.
  if (e.target?.closest?.("dialog[open]")) return;
  // The drawer handles its own Esc from inside it; from the page behind, Esc still closes a peek (as before).
  if (e.key === "Escape" && parse().peek && !e.defaultPrevented && !e.target?.closest?.("or-drawer")) { e.preventDefault(); go(withPeek(null), { replace: true }); }
});
addEventListener("popstate", () => { if (S.page && S.page === pageOf(location.href)) { drawDrawer(shell(), parse().peek); return; } backRestore.arm(); render(); });
addEventListener("pagehide", saveScroll);

// Who and where: the host's own answer (workspace name, the lead, the resolved person). Missing: neutral words, never invented.
S.info = await api("/api/studio/info").then((r) => (r.ok === false ? S.info : r)).catch(() => S.info); drawExposed();
upd.start(S.info);   // the version this page's code came with
// A Studio that knows no owner's zone yet (its config names none) takes this browser's, once: its Press then follows the person's day.
let ownerZoneReady = false;
await reportOwnerZone(S.info, { post: api, onZone: (timeZone) => {
  S.info.teamZone = timeZone; delete S.info.ownerZoneKnown;
  cache.reset();   // no Press answer from before the write stands in for the owner's new day
  if (ownerZoneReady && parse().place.id === "home" && !S.touched && !S.live && !busyTyping(app.querySelector(".vmain"), document.activeElement)) render({ soft: true }).catch(() => {});
} }).catch(() => {});
ownerZoneReady = true;
// Studio opens on Home. /?s=<app> is the SDK project-app server's return from its sign-in round trip: Apps,
// with that app open.
if (location.pathname === "/") {
  const s = new URLSearchParams(location.search).get("s"), ok = !!s && /^[a-z0-9][a-z0-9-]{0,39}$/.test(s);
  if (ok) try { sessionStorage.setItem("studio:apps:return", JSON.stringify(s)); } catch { /* private mode: an id still opens by id */ }
  history.replaceState(null, "", ok && !S.info.machinePage ? `/apps/${s}` : landing());
}
render();
// Back from Reload on an update: the words typed before it go back into their boxes as the page draws them (this tab, once).
resumeCarry({ root: app, storage: tabStore(), path: location.pathname + location.search, now: Date.now(),
  observe: (fn) => { const mo = new MutationObserver(fn); mo.observe(app, { childList: true, subtree: true }); return () => mo.disconnect(); } });
