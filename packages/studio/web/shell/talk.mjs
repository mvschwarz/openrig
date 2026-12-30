// @ts-check
// Talk to an agent from any page (the agent sidebar): the top bar's control opens an agent's conversation beside whatever page is open (the
// drawer's app-agent kind, the same Conversation as the agent's own page), with a Conversation / Terminal toggle, and the agent is told
// which page the person had open with each message.

export const TWORDS = Object.freeze({
  talkTo: (/** @type {string} */ name) => `Talk to ${name}`,
  talkAny: "Talk to an agent",
  pickTitle: "Which agent do you want to talk to?",
  change: "Change",
  conversation: "Conversation", terminal: "Terminal",
  sees: (/** @type {string} */ name) => `${name} sees which page you're on.`,
});

const LAST = "openrig.talkAgent";
/** The agent this person last talked to from the sidebar, kept in this browser per workspace: { id, name } or null. */
export function lastAgent(/** @type {string} */ workspace = "") {
  try {
    const v = JSON.parse(globalThis.localStorage?.getItem(`${LAST}:${workspace}`) ?? "null");
    return v && typeof v.id === "string" && /^[^\s@]{1,120}@[^\s@]{1,120}$/.test(v.id) ? { id: v.id, name: typeof v.name === "string" && v.name ? v.name : v.id.split("@")[0] } : null;
  } catch { return null; }
}
export function rememberAgent(/** @type {string} */ workspace, /** @type {{ id: string, name?: string }} */ a) {
  try { globalThis.localStorage?.setItem(`${LAST}:${workspace}`, JSON.stringify({ id: a.id, name: a.name ?? "" })); } catch { /* this browser keeps nothing */ }
  globalThis.dispatchEvent?.(new CustomEvent("or-talk-agent"));
}

/** The page this person has open, as the agent is told it: its name (the place, then the page's own heading when it has one) and its
 *  address on this Studio (no drawer in it). @param {Document} doc @param {Location | URL} loc */
export function pageNow(doc, loc) {
  const clean = (/** @type {unknown} */ t) => String(t ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
  const place = clean(doc.querySelector('openrig-shell > [slot=tools][aria-current="page"] .t')?.textContent);
  const head = clean(doc.querySelector("#apptitle, .vmain h1, main h1")?.textContent);
  const name = place && head && head !== place ? `${place} › ${head}` : place || head;
  const u = new URL(loc.href); u.searchParams.delete("peek");
  return { name, path: (u.pathname + u.search).slice(0, 300) };
}
