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

/** An agent its provider stopped for usage (recoveryOf's "limit"): why it stopped, and when it resumes, in the viewer's own time. Every word
 *  of it is here, so it changes in one place. */
export const LIMIT_WORDS = Object.freeze({
  line: (/** @type {string} */ name, /** @type {string} */ when) => `${name} ran out of usage on its plan. It resumes ${when}.`,
  // The reset Core stated has passed, while Core still reports the limit (its next turn clears it).
  reset: (/** @type {string} */ name) => `${name}'s usage has reset; it can work again.`,
  // The reset, in the viewer's local time: today, tomorrow, or a later day.
  at: (/** @type {string} */ time) => `at ${time}`,
  tomorrow: (/** @type {string} */ time) => `tomorrow at ${time}`,
  on: (/** @type {string} */ day, /** @type {string} */ time) => `on ${day} at ${time}`,
  // Core didn't say when it resets.
  unknown: "when the plan's usage resets",
  // Its state while it's out of usage (its card, its page's chip, its terminal's strip and footer), in the waiting colour.
  state: (/** @type {string} */ when) => `Out of usage · resumes ${when}`,
  stateUnknown: "Out of usage",
});
/** When a usage limit resets, as LIMIT_WORDS says it in this viewer's time zone and language: "at 3:40 PM", "tomorrow at 9:00 AM",
 *  "on Mon, Dec 22 at 9:00 AM"; LIMIT_WORDS.unknown for no time, or one already past. @param {unknown} resetsAt @param {number} [now] */
export function limitWhen(resetsAt, now = Date.now()) {
  const t = Date.parse(String(resetsAt ?? ""));
  if (!Number.isFinite(t) || t <= now) return LIMIT_WORDS.unknown;
  const d = new Date(t), time = d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const day = (/** @type {Date} */ x) => x.toDateString(), tomorrow = new Date(now); tomorrow.setDate(tomorrow.getDate() + 1);
  if (day(d) === day(new Date(now))) return LIMIT_WORDS.at(time);
  if (day(d) === day(tomorrow)) return LIMIT_WORDS.tomorrow(time);
  return LIMIT_WORDS.on(d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" }), time);
}
/** The agent's state while it's out of usage on its plan (Core's usageLimit, with no sign-in, stop or prompt that says more), the same words on
 *  its card, its page's chip and its terminal strip: "Out of usage · resumes at 3:40 PM". null once the reset Core stated has passed (its
 *  next turn clears the limit), or with no limit. @param {any} a a roster agent @param {number} [now]
 *  @returns {{ kind: "limit", cls: "waiting", line: string, words: string, detail?: string } | null} */
export function limitState(a, now = Date.now()) {
  // In recoveryOf's order: a sign-in, a stop or a prompt waiting says more (a prompt keeps its Needs you card), so only its "limit" is this.
  const r = recoveryOf(a), limit = usageLimitOf(a);
  if (r?.reason !== "limit" || !limit) return null;
  const t = Date.parse(String(limit.resetsAt ?? ""));
  if (Number.isFinite(t) && t <= now) return null;
  // A clock time in the person's zone, as every scheduled moment is said: "3:40 PM", "tomorrow 9:00 AM", "Mon, Dec 22 9:00 AM".
  const when = limitWhen(limit.resetsAt, now).replace(/^at /, "").replace(/ at /, " ");
  return { kind: "limit", cls: "waiting", line: "", words: Number.isFinite(t) ? LIMIT_WORDS.state(when) : LIMIT_WORDS.stateUnknown };
}
/** The agent's line for a usage limit, or "" when it has none, or a sign-in or a stop says more. Also said beside a prompt waiting in
 *  its terminal (recoveryOf's "prompt", which keeps its Needs you card). Once the reset Core stated has passed: that it has reset.
 *  @param {any} a a roster agent @param {number} [now] */
export function limitLine(a, now = Date.now()) {
  const r = recoveryOf(a), limit = usageLimitOf(a);
  if (!limit || r?.reason === "signin" || r?.reason === "stopped") return "";
  const name = String(a.name ?? a.seat ?? a.id ?? ""), t = Date.parse(String(limit.resetsAt ?? ""));
  return Number.isFinite(t) && t <= now ? LIMIT_WORDS.reset(name) : LIMIT_WORDS.line(name, limitWhen(limit.resetsAt, now));
}
/** The usage-limit note on an open page, kept current: paint(limitLine(a)) now, again when the reset Core stated passes (so "It resumes at
 *  3:40 PM" becomes "has reset" with the page open; one timer, none when no reset was stated), and whenever the returned redraw is called
 *  after `a` changed (a limit reached, or over). Ended by the page's signal.
 *  @param {any} a a roster agent @param {(line: string) => void} paint @param {AbortSignal} signal @returns {() => void} */
export function followLimit(a, paint, signal) {
  let timer = /** @type {any} */ (null);
  const draw = () => {
    clearTimeout(timer); timer = null;
    if (signal.aborted) return;
    const now = Date.now(), line = limitLine(a, now);
    paint(line);
    const left = Date.parse(String(usageLimitOf(a)?.resetsAt ?? "")) - now;
    if (line && left > 0) { timer = setTimeout(draw, Math.min(left, 2 ** 31 - 1)); timer?.unref?.(); }
  };
  signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  draw();
  return draw;
}
/** Core's usage limit on a roster agent (home: a.about.usageLimit; another machine's: a.usageLimit): { resetsAt }, or null. @param {any} a */
const usageLimitOf = (a) => {
  const limit = a?.usageLimit ?? a?.about?.usageLimit;
  return limit && typeof limit === "object" ? { resetsAt: typeof limit.resetsAt === "string" ? limit.resetsAt : null } : null;
};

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
 * alone), then stopped, then waiting at a prompt (it keeps its Needs you card; limitLine still says a usage limit beside it), then out
 * of usage on its plan until its reset (Core's typed usage limit: resetsAt, or null when Core stated none), then waiting on the person.
 * null when nothing holds it (working, idle, or not known).
 * @param {any} a a roster agent (home: a.about.*; another machine's: a.*)
 * @param {{ asked?: boolean }} [o] asked: an open ask from it to this person
 * @returns {null | { reason: "signin" | "stopped" | "limit" | "prompt" | "asked", provider: "claude" | "codex" | null, lost: boolean, checking?: true, resetsAt?: string | null }}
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
  const limit = usageLimitOf(a);
  if (limit) return { reason: "limit", provider: null, lost: false, resetsAt: limit.resetsAt };
  return asked ? { reason: "asked", provider: null, lost: false } : null;
}

/** The words for a sign-in an agent needs (the agent page's line and Locations rows): "stopped working" for one it had, "isn't signed in" for
 *  one it never had. @param {"claude" | "codex"} p @param {boolean} lost */
export const signinLine = (p, lost) => (lost ? `This agent's ${PROVIDER[p]} sign-in stopped working.` : `This agent isn't signed in to ${PROVIDER[p]}.`);
/** While the host checks a sign-in it just acted on (recoveryOf's checking), every place that would say "stopped working" or "isn't
 *  signed in" says this instead, with no Sign in button. @param {"claude" | "codex"} p @param {string} [machine] */
export const checkingLine = (p, machine = "") => `Checking ${PROVIDER[p]}'s sign-in${machine ? ` on ${machine}` : ""}…`;
