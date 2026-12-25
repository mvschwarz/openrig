// The You menu's people list: what an answer from /api/studio/people means for the menu. The menu said
// "Core lists nobody to choose from yet." while it loaded and when the read failed, so a person read a team of three as empty.
export const PEOPLE_WORDS = Object.freeze({
  loading: "Finding the people on this machine…",
  failed: "Couldn't load the people on this machine.",
  retry: "Try again",
  empty: "No one is set up on this machine yet.",
});

// Failed: an error answer, an answer with no list (a page instead of data comes back from api() as {ok:true}), or the host saying
// Core's list couldn't be read (200 with no people and a why). Otherwise the list, which may be truly empty.
export function peopleOutcome(r) {
  const failed = !r || r.ok === false || !Array.isArray(r.people) || (r.people.length === 0 && typeof r.why === "string" && r.why !== "");
  const bound = Array.isArray(r?.boundEmails) ? r.boundEmails.filter((/** @type {unknown} */ e) => typeof e === "string").map((/** @type {string} */ e) => e.toLowerCase()) : null;
  // A desk Studio with no one set up offers "Add me" on People (the host's addSelf), with the computer user's name when it read one.
  const addSelf = !failed && r.addSelf && typeof r.addSelf === "object" ? { suggest: typeof r.addSelf.suggest === "string" ? r.addSelf.suggest.slice(0, 60) : "" } : null;
  return failed ? { state: "failed", people: [] } : { state: "ok", people: r.people, ...(bound ? { bound } : {}), ...(addSelf ? { addSelf } : {}) };
}

/** What reads a person apart from the others, under their name: their email where the host sends it (the owner and collaborators), else,
 *  when someone else on the list has the same name, their id here ("dee", "dee2"); otherwise nothing. The account menu's Viewing as
 *  and the People page both use it, so two people called Dee are never two identical rows. The id only for a viewer the host tells
 *  who's bound (peopleOutcome's `bound`, sent exactly when it sends emails): a colleague's id carries their email's local part, and a
 *  reviewer is sent no emails on purpose.
 *  @param {{ id?: unknown, name?: unknown, email?: unknown }} p @param {Array<{ name?: unknown }>} people
 *  @param {{ ids?: boolean }} [o] @returns {string} */
export function personSub(p, people, { ids = false } = {}) {
  if (typeof p?.email === "string" && p.email) return p.email;
  if (!ids) return "";
  const key = (/** @type {unknown} */ n) => String(n ?? "").trim().toLowerCase();
  const same = people.filter((o) => key(o?.name) === key(p?.name)).length;
  return same > 1 && typeof p?.id === "string" ? p.id : "";
}
