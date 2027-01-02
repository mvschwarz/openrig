// @ts-check
// OpenRig UI kit: an agent's real state (1.37.0). A seat Core stops when it's idle and wakes for new work is asleep, not offline or broken, and
// a person asking it something sees it asleep, then waking, then the answer. One set of words for the Agents tab, the conversation and Needs you.
// Pure data and words: each Studio reads Core's fields, passes them through seatSleepOf, and renders the result its own way.
//
// Where the state comes from (Core's contract):
//  - asleep: Core's standbyStopped, the idle reaper's stop of the seat's exact latest session, which the next work resumes. Never a guess:
//    not from a failed request, an unknown state, an exit, a person's own stop, or a hub claim (a connector taking an item is delivery, not awake).
//  - waking, waiting_for_capacity, wake_failed: Core's wake beside standbyStopped (wakeState, wakeReason: standby-send.ts SeatWake), with the
//    wake's times; an older Core's lifecycle word (lifecycleState, lifecycleReason) where it has no wake fields.
//  - awake is Core's existing running state: no sleep state at all.
// A whole machine asleep (a Hosted machine) and a person's own Asleep mode are other meanings and never read here.
// FIELDS is the one place Core's fields are read.

/** Core's fields, by meaning. */
export const FIELDS = Object.freeze({ wake: "wakeState", wakeReason: "wakeReason", lifecycle: "lifecycleState", reason: "lifecycleReason", lastWokeAt: "lastWokeAt", wakeStartedAt: "wakeStartedAt" });
/** The sleep states, by meaning. */
export const SEAT_SLEEP_STATES = Object.freeze(["asleep", "waking", "waiting_for_capacity", "wake_failed"]);
const FROM_LIFECYCLE = new Set(["waking", "waiting_for_capacity", "wake_failed"]);
const RUNNING = new Set(["running", "attached"]);

/** The words. */
export const SLEEP_AGENT_WORDS = Object.freeze({
  card: Object.freeze({ asleep: "Asleep · wakes for new work", waking: "Waking…", capacity: "Asleep · waiting for room on this machine", failed: "Didn't wake" }),
  asleep: (/** @type {string} */ name) => `${name} is asleep. Your message wakes it.`,
  waking: (/** @type {string} */ name) => `Waking ${name}…`,
  capacity: (/** @type {string} */ name) => `${name} wakes when there's room on this machine. Your message is kept.`,
  failed: (/** @type {string} */ name) => `${name} didn't wake. Your message is kept.`,
  fresh: (/** @type {string} */ name) => `${name} woke in a new conversation, so it doesn't have this one's earlier messages.`,
  woke: (/** @type {string} */ took) => `Woke in ${took}`,
  freshFold: "new conversation",
  lastWoke: (/** @type {string} */ ago) => `Last woke ${ago}`,
  justNow: "just now",
  // A machine whose OpenRig can't wake an agent from a message yet (only new work from its queue does): the way forward first.
  cantWake: (/** @type {string} */ name) => `${name} is asleep, and a message can't wake it on this machine yet. A queue request does.`,
  // On a machine the person runs (never a Hosted machine: OpenRig updates those).
  updateToWake: (/** @type {string} */ machine) => `Updating OpenRig on ${machine} lets messages wake it too.`,
  toQueue: "Send as a queue request",
  // Its words while the request waits in its queue (the bubble's label), until the agent picks it up.
  queuedLabel: (/** @type {string} */ name) => `In ${name}'s queue`,
  // Its conversation can't be read while it sleeps (its machine's OpenRig reads only a running agent's record yet).
  historyLater: "Its earlier messages show here once it's awake.",
});

/** Core's reason codes for a message it keeps while the seat wakes (its kept-message answer, as the typing guard's): by meaning. This is the one place Core's codes are read. */
export const WAKE_CODES = Object.freeze({ waking: Object.freeze(["seat_waking", "waking"]), waiting_for_capacity: Object.freeze(["seat_waiting_for_capacity", "waiting_for_capacity"]) });
/** A kept message's wake state from Core's code, or null (any other hold keeps its own meaning). @param {unknown} code
 *  @returns {"waking" | "waiting_for_capacity" | null} */
export const wakeHeldState = (code) => (WAKE_CODES.waking.includes(/** @type {any} */ (code)) ? "waking" : WAKE_CODES.waiting_for_capacity.includes(/** @type {any} */ (code)) ? "waiting_for_capacity" : null);

/** A held reply: the agent holds its answer for its owner's approval (never shown only in a terminal). */
export const heldWords = Object.freeze({
  wait: (/** @type {string} */ owner, /** @type {string} */ name) => `Waiting for ${owner} to approve ${name}'s answer`,
  title: (/** @type {string} */ name, /** @type {string} */ person) => `Approve ${name}'s answer to ${person}?`,
});

const isoOf = (/** @type {unknown} */ v) => (typeof v === "string" && v && Number.isFinite(Date.parse(v)) && /^\d{4}-\d\d-\d\dT/.test(v) ? v : null);

/**
 * A seat's sleep state from Core's own fields, or null (awake, or anything that isn't a sleep Core reported).
 * @param {any} entry a node or roster entry as Core (or box-chat, passing Core's fields) gives it
 * @returns {{ state: "asleep" | "waking" | "waiting_for_capacity" | "wake_failed", reason: string | null, lastWokeAt: string | null, wakeStartedAt: string | null } | null}
 */
export function seatSleepOf(entry) {
  if (!entry || typeof entry !== "object") return null;
  const life = entry[FIELDS.lifecycle];
  // Core's wake first (its own field beside standbyStopped); an older Core's lifecycle word where there's none.
  const wake = typeof entry[FIELDS.wake] === "string" && FROM_LIFECYCLE.has(entry[FIELDS.wake]) ? entry[FIELDS.wake] : typeof life === "string" && FROM_LIFECYCLE.has(life) ? life : null;
  const running = RUNNING.has(entry.sessionStatus) || RUNNING.has(entry.state) || life === "running";
  /** @type {any} */
  const state = wake ?? (!running && entry.standbyStopped === true ? "asleep" : null);
  if (!state) return null;
  const said = (/** @type {unknown} */ v) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 300) : null);
  const reason = said(entry[FIELDS.wakeReason]) ?? said(entry[FIELDS.reason]);
  return { state, reason, lastWokeAt: isoOf(entry[FIELDS.lastWokeAt]), wakeStartedAt: isoOf(entry[FIELDS.wakeStartedAt]) };
}

/**
 * The Agents card's state: its own kind and dot, never Offline. A failed wake takes the stuck tone, and only it raises a finding.
 * @param {ReturnType<typeof seatSleepOf>} s
 */
export function sleepCard(s) {
  if (!s) return null;
  const c = SLEEP_AGENT_WORDS.card;
  return s.state === "waking" ? { kind: "asleep", cls: "waking", words: c.waking }
    : s.state === "waiting_for_capacity" ? { kind: "asleep", cls: "asleep", words: c.capacity }
    : s.state === "wake_failed" ? { kind: "wake_failed", cls: "stuck", words: c.failed }
    : { kind: "asleep", cls: "asleep", words: c.asleep };
}

/**
 * The conversation's quiet lines for a message sent to this seat, by its state now: asleep (queued: the same line), then waking once a resume
 * has really started; waiting for room; or didn't wake (its message kept). Once the answer arrives the caller folds them into wokeIn().
 * @param {string} name @param {ReturnType<typeof seatSleepOf>} s
 * @returns {{ key: string, text: string }[]}
 */
export function wakeLines(name, s) {
  const w = SLEEP_AGENT_WORDS;
  if (!s) return [];
  if (s.state === "asleep") return [{ key: "asleep", text: w.asleep(name) }];
  if (s.state === "waking") return [{ key: "asleep", text: w.asleep(name) }, { key: "waking", text: w.waking(name) }];
  if (s.state === "waiting_for_capacity") return [{ key: "capacity", text: w.capacity(name) }];
  return [{ key: "failed", text: w.failed(name) }];
}

/**
 * The fold above the answer: "Woke in 6 s", "Woke in 2 min", with " · new conversation" when the wake couldn't resume the old one. "" when
 * the times aren't both known and in order.
 * @param {number} startMs @param {number} endMs @param {{ fresh?: boolean }} [o]
 */
export function wokeIn(startMs, endMs, { fresh = false } = {}) {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return "";
  const s = Math.max(1, Math.round((endMs - startMs) / 1000));
  const took = s < 60 ? `${s} s` : `${Math.round(s / 60)} min`;
  return SLEEP_AGENT_WORDS.woke(took) + (fresh ? ` · ${SLEEP_AGENT_WORDS.freshFold}` : "");
}

/** "Last woke 2 h ago" for the agent's own page (About, or the state's tooltip), never the card. "" when unknown. @param {string | null | undefined} iso @param {number} [now] */
export function lastWoke(iso, now = Date.now()) {
  const t = Date.parse(isoOf(iso) ?? "");
  if (!Number.isFinite(t) || t > now + 60_000) return "";
  const m = Math.floor((now - t) / 60000);
  const ago = m < 1 ? SLEEP_AGENT_WORDS.justNow : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
  return SLEEP_AGENT_WORDS.lastWoke(ago);
}
