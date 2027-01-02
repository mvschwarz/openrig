// @ts-check
// Talk to an agent from any page (the agent sidebar): the top bar's control opens an agent's conversation beside whatever page is open (the
// drawer's app-agent kind, the same Conversation as the agent's own page), with a Conversation / Terminal toggle, and the agent is told
// which page the person had open with each message.

export const TWORDS = Object.freeze({
  talkTo: (/** @type {string} */ name) => `Talk to ${name}`,
  talkAny: "Talk to an agent",
  pickTitle: "Which agent do you want to talk to?",
  change: "Change agent",
  conversation: "Conversation", terminal: "Terminal",
  // The drawer's quiet line: what the agent is told the person is on with each message, most specific first.
  on: (/** @type {string} */ what) => `Each message tells it you're on ${what}.`,
  // When a message is too long for the page line too, the message goes whole and the line is left out: said, once, under it.
  leftOut: "That message was too long to add which page you're on, so it went without it.",
  // A page whose address can't be sent (longer than an agent is sent, or not a plain address here): the message goes without the page
  // line, and says so.
  noAddress: "This page's address can't be sent, so the message went without which page you're on.",
});
/** The longest page address an agent is sent (the host's bound too): a longer one is left out, never cut into a different address. */
export const PAGE_PATH_MAX = 2000;

const LAST = "openrig.talkAgent";
/** The agent this person last talked to from the sidebar, kept in this browser per workspace: { id, name } or null. */
export function lastAgent(/** @type {string} */ workspace = "") {
  try {
    const v = JSON.parse(globalThis.localStorage?.getItem(`${LAST}:${workspace}`) ?? "null");
    return v && typeof v.id === "string" && /^[^\s@]{1,120}@[^\s@]{1,120}$/.test(v.id) ? { id: v.id, name: typeof v.name === "string" && v.name ? v.name : v.id.split("@")[0] } : null;
  } catch { return null; }
}
/** The first n UTF-16 units of s, one fewer when the cut would split a surrogate pair (never half a character). */
export const cutUnits = (/** @type {string} */ s, /** @type {number} */ n) =>
  n > 0 && n < s.length && /[\uD800-\uDBFF]/.test(s[n - 1]) && /[\uDC00-\uDFFF]/.test(s[n]) ? s.slice(0, n - 1) : s.slice(0, n);

/** The drawer's note under a send (the host's agent send answer): said only for a send that went, verified or handed to the terminal; a
 *  refused or unconfirmed send has the conversation's own words. @param {any} r @param {boolean} hasPath the page's address was sent */
export const sendNote = (r, hasPath) => {
  const went = !!r && r.ok !== false && r.unknown !== true && typeof r.delivered === "boolean";
  if (!went) return "";
  return r.page === "left out" ? (r.pageWhy === "address" ? TWORDS.noAddress : TWORDS.leftOut) : !hasPath ? TWORDS.noAddress : "";
};

export function rememberAgent(/** @type {string} */ workspace, /** @type {{ id: string, name?: string }} */ a) {
  try { globalThis.localStorage?.setItem(`${LAST}:${workspace}`, JSON.stringify({ id: a.id, name: a.name ?? "" })); } catch { /* this browser keeps nothing */ }
  globalThis.dispatchEvent?.(new CustomEvent("or-talk-agent"));
}

/** The page this person has open, as the agent is told it: its name (the place, then the page's own heading when it has one) and its
 *  address on this Studio (no drawer in it). @param {Document} doc @param {Location | URL} loc */
export function pageNow(doc, loc) {
  const clean = (/** @type {unknown} */ t) => cutUnits(String(t ?? "").replace(/\s+/g, " ").trim(), 80);
  const place = clean(doc.querySelector('openrig-shell > [slot=tools][aria-current="page"] .t')?.textContent);
  const head = clean(doc.querySelector("#apptitle, .vmain h1, main h1")?.textContent);
  // An open app's own line about what's in front of the person (the contract's header crumb), only once the app set one: until then
  // the header shows the app's description there, which says nothing about this page.
  const crumb = clean(doc.querySelector("#apptitle") ? doc.querySelector("#appcrumb[data-app-said]")?.textContent : "");
  const name = [place, head, crumb].filter((x, i, all) => x && all.indexOf(x) === i).join(" › ");
  const u = new URL(loc.href); u.searchParams.delete("peek");
  const path = u.pathname + u.search;
  return { name, path: path.length <= PAGE_PATH_MAX ? path : null, seeing: crumb || head || place };
}
