// @ts-check
// Team recovery: ONE reason an agent can't make progress, so Agents, its page, Work and Needs you say the
// same thing and offer the same next action. Only facts Studio already reads (Core's sign-in requirement, its session state, its activity,
// an open ask to the person); anything else is no reason, never a guess. No browser or Node imports: the host's Needs you conditions and the
// page both load it.

const OFFLINE = new Set(["exited", "stopped", "detached"]);
export const PROVIDER = Object.freeze({ claude: "Claude", codex: "Codex" });
/** An agent that started without its setup notes (Core held its startup at a sign-in and never delivered it after): one line, one action
 * . The host's "notes" action runs Core's continue, which delivers the held startup to the same conversation. */
export const NOTES_WORDS = Object.freeze({
  line: (/** @type {string} */ name) => `${name} started without its setup notes, so it may not know this team's work yet.`,
  give: "Give it its notes",
  done: (/** @type {string} */ name) => `Done. ${name} has its setup notes now.`,
  failed: "That didn't go through. Try again in a minute.",
});

/** Only account existence accompanies current status; account identifiers and credentials never enter the roster. @param {any} signin */
export function signinEvidence(signin) {
  const current = signin?.current;
  if (!current || typeof current !== "object") return null;
  return Object.fromEntries(Object.entries(current).map(([p, v]) => [p,
    Array.isArray(signin.accounts?.[p]) && signin.accounts[p].length ? { ...v, hasAccount: true } : v]));
}
/** Core's sign-in requirement plus evidence of an earlier login. The page supplies its own read; the shared host may have no evidence.
 *  A sign-in made after Core's error (current.since later than signinErrorAt) is the one that answers it, never one that stopped working:
 *  Core keeps the error until the agent's next turn. Either time unknown: as before.
 * @param {any} a @param {any} current */
export function signinLostWithAccount(a, current) {
  const p = a?.signinNeeded ?? a?.about?.signinNeeded;
  if (p !== "claude" && p !== "codex") return false;
  // A sign-in the host is still checking (it acted on this agent after Core's error) never reads as one that stopped working.
  if ((a.signinChecking ?? a.about?.signinChecking) === true) return false;
  if ((a.signinLost ?? a.about?.signinLost) === true) return true;
  const c = current && current !== "failed" ? current[p] : null;
  if (!c || !(c.signedIn === true || c.via === "token" || c.hasAccount === true)) return false;
  const since = Date.parse(String(c.since ?? "")), err = Date.parse(String(a.signinErrorAt ?? a.about?.signinErrorAt ?? ""));
  return !(Number.isFinite(since) && Number.isFinite(err) && since > err);
}

/**
 * Why this agent can't work now, in this order: its sign-in first (a stopped agent that's also signed out can't be helped by Restart
 * alone), then stopped, then waiting at a prompt, then waiting on the person. null when nothing holds it (working, idle, or not known).
 * @param {any} a a roster agent (home: a.about.*; another machine's: a.*)
 * @param {{ asked?: boolean }} [o] asked: an open ask from it to this person
 * @returns {null | { reason: "signin" | "stopped" | "prompt" | "asked", provider: "claude" | "codex" | null, lost: boolean, checking?: true }}
 */
export function recoveryOf(a, { asked = false } = {}) {
  if (!a || typeof a !== "object") return null;
  const signin = a.signinNeeded ?? a.about?.signinNeeded ?? null;
  // checking: a sign-in was just made and the host is checking it: say so ("Checking Claude's sign-in on <machine>…"), never "stopped
  // working" and no Sign in again.
  if (signin === "claude" || signin === "codex") {
    const checking = (a.signinChecking ?? a.about?.signinChecking) === true;
    return { reason: "signin", provider: signin, lost: !checking && (a.signinLost ?? a.about?.signinLost) === true, ...(checking ? { checking: true } : {}) };
  }
  if (OFFLINE.has(a.state)) return { reason: "stopped", provider: null, lost: false };
  if ((a.about?.activity ?? a.activity) === "needs-input") return { reason: "prompt", provider: null, lost: false };
  return asked ? { reason: "asked", provider: null, lost: false } : null;
}

/** The words for a sign-in an agent needs (the agent page's line and Locations rows): "stopped working" for one it had, "isn't signed in" for
 *  one it never had. @param {"claude" | "codex"} p @param {boolean} lost */
export const signinLine = (p, lost) => (lost ? `This agent's ${PROVIDER[p]} sign-in stopped working.` : `This agent isn't signed in to ${PROVIDER[p]}.`);
/** While the host checks a sign-in it just acted on (recoveryOf's checking), every place that would say "stopped working" or "isn't
 *  signed in" says this instead, with no Sign in button. @param {"claude" | "codex"} p @param {string} [machine] */
export const checkingLine = (p, machine = "") => `Checking ${PROVIDER[p]}'s sign-in${machine ? ` on ${machine}` : ""}…`;
