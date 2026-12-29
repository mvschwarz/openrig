// @ts-check
// Studio updating under an open page (running boxes take Studio and Apps updates by themselves; an open-Studio reload is fine as long as
// it's gentle: the page says what's happening and keeps what the person typed).
// The box's updater restarts only the UI's server; the page in the browser stays as it is, with its own code (the places are imported
// statically, so nothing new is loaded under it). So:
//  - while this Studio's server isn't answering (a fetch that never reached it: api.mjs's status 0), a band says so and that what's typed
//    stays; it checks again by itself and goes away when the server answers;
//  - when it answers with another version (/api/studio/info's uiVersion and uiCommit, read once at start), the band says Studio was
//    updated, with Reload. Nothing reloads by itself;
//  - Reload carries every box the person typed in across the reload (this tab only, once), and puts the words back into the same boxes.
//    Boxes that already keep their own drafts (Talk, Needs you's answer) are filled by those first; a box that isn't empty is never
//    overwritten. Secrets are never carried (passwords, one-time codes, data-no-keep, Sign-ins' token boxes).

/** The words. */
export const UPDATE_WORDS = Object.freeze({
  away: "This Studio isn't answering just now. It may be updating. Anything you've typed stays on this page, and it checks again by itself.",
  // "on this page": what's typed in a box on the page is carried; a Needs you note left behind on another card (kept in
  // page memory only) is not, so the line never promises it.
  updated: "Studio has been updated. Reload to use the new version. What you've typed on this page comes with you.",
  // The version it would reload into can't put typed words back (it doesn't say carry: a rollback to an older Studio
  // lost an Ask note that way), so the band never promises it.
  updatedNoCarry: "Studio has changed version. Reload to use it. Copy anything you're typing first: this version can't bring it back.",
  reload: "Reload",
});

/** A turn-on restarts Studio for a few seconds (Core's rig ui enable-app, Apps' Turn on). Core says so on its event stream a moment before
 *  Studio stops (studio.app_turning_on), so every open page says what it is, and once it's back, offers the app. */
export const TURN_ON_WORDS = Object.freeze({
  restarting: (/** @type {string} */ name) => `Studio is restarting to add ${name}. It's back in a few seconds.`,
  added: (/** @type {string} */ name) => `${name} is on.`,
  open: (/** @type {string} */ name) => `Open ${name}`,
  dismiss: "Dismiss",
});
/** How long after Core's word an unreached Studio still reads as that restart; after it, the page says only what it knows. */
export const TURNING_FRESH_MS = 60_000;
/** Back after a turn-on's restart, Apps may not list the app on its first answer (its studio.json read can fall back): it's asked again,
 *  ADDED_TRIES times at most, ADDED_RETRY_MS apart, while current(t) says that turn-on is still the one tracked and Studio answers. A read
 *  that fails counts as not listed. done(t) once Apps lists it.
 *  @param {{ t: { id: string }, current: (t: any) => boolean, list: () => any, done: (t: any) => void, wait?: (f: () => void, ms: number) => unknown }} o */
export const ADDED_TRIES = 5, ADDED_RETRY_MS = 2_000;
export function watchAdded(o, tries = ADDED_TRIES) {
  const { t, current, list, done, wait = (f, ms) => setTimeout(f, ms) } = o;
  return Promise.resolve().then(list).catch(() => null).then((/** @type {any} */ r) => {
    if (!current(t)) return;
    if (Array.isArray(r?.apps) && r.apps.some((/** @type {any} */ a) => a?.id === t.id)) { done(t); return; }
    if (tries > 1) wait(() => { void watchAdded(o, tries - 1); }, ADDED_RETRY_MS);
  });
}
/** Core's word that a turn-on is about to restart Studio: { id, name }, or null for anything else. @param {any} e */
export function turningOf(e) {
  if (!e || typeof e !== "object" || e.type !== "studio.app_turning_on") return null;
  const id = typeof e.id === "string" ? e.id : "", name = typeof e.name === "string" ? e.name.trim() : "";
  return /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(id) && name && name.length <= 80 ? { id, name } : null;
}
/**
 * The one band's words: null (none), or { tone, text, reload?, open? }. A new version's Reload comes first; while unreached, the restart's
 * own words if a turn-on said so moments ago, else the plain away words; back, "<app> is on." with Open, until opened or dismissed.
 * @param {{ state: string, carries?: boolean, turning?: { id: string, name: string, at: number } | null, added?: { id: string, name: string } | null, now: number }} o
 */
export function bandOf({ state, carries = false, turning = null, added = null, now }) {
  if (state === "updated") return { tone: "accent", text: carries ? UPDATE_WORDS.updated : UPDATE_WORDS.updatedNoCarry, reload: true };
  if (state === "away") return { tone: "warn", text: turning && now - turning.at < TURNING_FRESH_MS ? TURN_ON_WORDS.restarting(turning.name) : UPDATE_WORDS.away };
  return added ? { tone: "accent", text: TURN_ON_WORDS.added(added.name), open: added } : null;
}

/** api.mjs reports every answer's status here (0: the request never reached this Studio's server); the shell's watcher listens. */
let reachHook = /** @type {((status: number) => void) | null} */ (null);
export const noteReach = (/** @type {number} */ status) => { try { reachHook?.(status); } catch { /* a watcher's fault never breaks a request */ } };
export const onReach = (/** @type {((status: number) => void) | null} */ fn) => { reachHook = fn; };

/** The check while away, and the quiet check while the page is open (a restart the page never hit still shows as an update). */
export const AWAY_CHECK_MS = 3_000;
export const QUIET_CHECK_MS = 60_000;

/** Whether that Studio puts carried words back after a reload (its /api/studio/info says carry: 1). An older one doesn't say. */
export const carriesTyped = (info) => !!info && typeof info === "object" && info.ok !== false && Number(info.carry) >= 1;

/** A version as the host reports it; null when it doesn't say (a plain checkout's "unknown" commit counts as not saying). uiBuild, the
 *  content of the page's code, tells two builds apart when the commit is unknown and the package version is the same (a checkout). */
export function versionOf(info) {
  if (!info || typeof info !== "object" || info.ok === false) return null;
  const known = (/** @type {unknown} */ x) => (typeof x === "string" && x !== "unknown" ? x : "");
  const v = typeof info.uiVersion === "string" ? info.uiVersion : "", c = known(info.uiCommit), b = known(info.uiBuild);
  return v || c || b ? `${v}@${c}${b ? `#${b}` : ""}` : null;
}

/**
 * The watcher. state: "ok" | "away" | "updated". noteAnswer(status) is fed by api.mjs for every answer; start(info) takes the first info.
 * It keeps watching after "updated" (a bad update then a rollback reached a page already saying "updated", and a Reload
 * then would have landed on the gateway's error page): an unreached answer shows "away", with no Reload, until the server answers; then
 * the version is compared afresh. Back on this page's own version is "ok" (nothing to reload); another version is "updated" again, with
 * that version's own carry answer (`carries`).
 * onInfo: each good info answer is handed on, so an open tab follows the
 * network going away and coming back without a reload (no new read). A failed read hands nothing on: the shell keeps what it had (a
 * single missed read never flips an open tab to "Not connected").
 * @param {{ readInfo: () => Promise<any>, setTimer?: (fn: () => void, ms: number) => any, clearTimer?: (t: any) => void, visible?: () => boolean, onInfo?: ((info: any) => void) | null }} deps
 */
export function updateWatch({ readInfo, setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (t) => clearTimeout(t), visible = () => true, onInfo = null }) {
  const events = new EventTarget();
  let state = "ok", base = /** @type {string|null} */ (null), timer = /** @type {any} */ (null), checking = false, carry = false;
  const set = (s, c = carry) => { if (s === state && c === carry) return; state = s; carry = c; events.dispatchEvent(new Event("change")); };
  const schedule = () => {
    if (timer) clearTimer(timer);
    timer = setTimer(check, state === "away" ? AWAY_CHECK_MS : QUIET_CHECK_MS);
  };
  async function check() {
    timer = null;
    if (checking) return;
    if (state !== "away" && !visible()) { schedule(); return; }
    checking = true;
    let info = null;
    try { info = await readInfo(); } catch { info = null; }
    checking = false;
    const v = versionOf(info);
    if (info && typeof info === "object" && info.ok !== false) { try { onInfo?.(info); } catch { /* the shell's fault never stops the watch */ } }
    // Never reached it: away. Any answer at all (a sign-in refusal included) means the server is there again.
    if (!info || (info.ok === false && (info.status === 0 || info.unreached === true))) set("away");   // unreached: a gateway answered for it
    else if (v && base && v !== base) set("updated", carriesTyped(info));
    // An answer with no version (a sign-in refusal, a door's 403) says the server is there but not which build: 'updated' stays as it
    // was; from 'away' it's 'ok' (the sign-in band says the rest).
    else if (!v && state === "updated") { /* unchanged */ }
    else { if (!base && v) base = v; set("ok", false); }
    schedule();
  }
  return {
    events,
    get state() { return state; },
    /** With "updated": whether the version a Reload goes to puts typed words back. */
    get carries() { return carry; },
    /** The page's first info: the version this page's code came with. */
    start(info) { base = versionOf(info); schedule(); },
    /** Every answer api() gets: status 0 means the request never reached this Studio's server. */
    noteAnswer(status) {
      if (status === 0 && state !== "away") { set("away"); schedule(); }
      else if (status !== 0 && state === "away") check();
    },
    check,
    /** Core said this Studio is about to restart (a turn-on): away now, checking again soon, as for an unreached request. */
    expectAway() { set("away"); schedule(); },
    /** A check now, replacing the scheduled one: Reload asks first, so its carry answer is the current version's, not up to a minute
     *  old (a rollback right after a forward). */
    recheck() { if (timer) clearTimer(timer); timer = null; return check(); },
    stop() { if (timer) clearTimer(timer); timer = null; },
  };
}

// ---------- carrying typed words across the reload ----------

export const CARRY_KEY = "studio:update-carry";
const CARRY_MAX_AGE_MS = 5 * 60_000;
const CARRY_MAX_CHARS = 200_000;

/** A box worth carrying: free text the person typed, never a secret. @param {any} el */
export function carries(el) {
  if (!el || typeof el.value !== "string" || !el.value.trim()) return false;
  if (el.closest?.("[data-no-keep]")) return false;
  const tag = String(el.tagName ?? "").toLowerCase(), type = String(el.getAttribute?.("type") ?? "text").toLowerCase();
  if (tag === "textarea") return true;
  if (tag !== "input") return false;
  if (!["text", "search", "url", "email", ""].includes(type)) return false;
  if (String(el.getAttribute?.("autocomplete") ?? "").toLowerCase() === "one-time-code") return false;
  return true;
}

/** A box's name on this page: its label words, then its place among boxes with the same name. @param {any} el */
const labelOf = (el) => String(el.getAttribute?.("aria-label") || el.getAttribute?.("name") || el.getAttribute?.("placeholder") || el.id || "").slice(0, 200);

/** The thing a box belongs to, when the page names it (a Needs you card's data-id, a machine seat's work row): so two cards' same-named
 *  boxes keep their own words even if the cards draw in another order. @param {any} el */
const scopeOf = (el) => {
  // data-keep on the box itself names its card where no card element wraps it (Needs you's open card: its Ask, answer, reply and decline
  // boxes; without it two cards' same-named boxes were told apart only by their order on the page).
  const s = el.closest?.("[data-keep],[data-id],[data-key],[data-work-detail]");
  return s ? String(s.getAttribute("data-keep") ?? s.getAttribute("data-id") ?? s.getAttribute("data-key") ?? s.getAttribute("data-work-detail") ?? "").slice(0, 200) : "";
};

/** Every carried box on the page, keyed by what it belongs to, its label and its order among the same. @param {any} root */
export function typedBoxes(root) {
  const seen = new Map(), out = [];
  for (const el of root.querySelectorAll("textarea, input")) {
    const base = `${scopeOf(el)}|${labelOf(el)}`, n = seen.get(base) ?? 0; seen.set(base, n + 1);
    out.push({ el, key: `${base}#${n}` });
  }
  return out;
}

/** What to carry: this page's address and its typed boxes. @param {any} root @param {string} path @param {number} now */
export function snapshotTyped(root, path, now) {
  const items = [];
  let size = 0;
  for (const { el, key } of typedBoxes(root)) {
    if (!carries(el)) continue;
    size += el.value.length;
    if (size > CARRY_MAX_CHARS) break;
    items.push({ key, value: el.value });
  }
  return { path, at: now, items };
}

/** Put carried words back into empty boxes with the same key; returns what's still waiting for its box. @param {any} root @param {{key: string, value: string}[]} items */
export function restoreTyped(root, items) {
  const boxes = new Map(typedBoxes(root).map((b) => [b.key, b.el]));
  const left = [];
  for (const it of items) {
    const el = boxes.get(it.key);
    if (!el) { left.push(it); continue; }
    if (el.value) continue;   // its own draft (or the person) got there first: never overwritten
    el.value = it.value;
    el.dispatchEvent?.(new Event("input", { bubbles: true }));   // a box that keeps its own draft saves it now
  }
  return left;
}

/** Reload, carrying what's typed (this tab only). @param {{ root: any, storage: Storage|null, location: { pathname: string, search: string, reload(): void }, now: number }} o */
export function reloadKeepingTyped({ root, storage, location, now }) {
  try { storage?.setItem(CARRY_KEY, JSON.stringify(snapshotTyped(root, location.pathname + location.search, now))); } catch { /* full or private: reload anyway */ }
  location.reload();
}

/**
 * After a load: take the carry once (it's removed at once), and keep putting words back as the page draws its boxes, while the carry is
 * fresh (or for `forMs`).
 * @param {{ root: any, storage: Storage|null, path: string, now: number, observe?: (fn: () => void) => () => void, forMs?: number, setTimer?: (fn: () => void, ms: number) => any }} o
 */
export function resumeCarry({ root, storage, path, now, observe, forMs, setTimer = (fn, ms) => setTimeout(fn, ms) }) {
  let carry = null;
  let raw = null;
  try { raw = storage?.getItem(CARRY_KEY) ?? null; storage?.removeItem(CARRY_KEY); } catch { raw = null; }   // taken once, whatever it holds
  try { carry = JSON.parse(raw ?? "null"); } catch { carry = null; }
  if (!carry || carry.path !== path || !Array.isArray(carry.items) || !(now - Number(carry.at) < CARRY_MAX_AGE_MS)) return [];
  let left = restoreTyped(root, carry.items.filter((x) => x && typeof x.key === "string" && typeof x.value === "string"));
  if (!left.length || !observe) return left;
  const stop = observe(() => { left = restoreTyped(root, left); if (!left.length) stop(); });
  // A box the person opens later (Needs you's Ask, a Decline reason) still gets its words, for as long as the carry is fresh (a 20 s wait
  // lost the Ask note, which draws only when Ask is pressed). Its card scope keeps the words in their own card.
  setTimer(() => stop(), forMs ?? Math.max(0, CARRY_MAX_AGE_MS - (now - Number(carry.at))));
  return left;
}
