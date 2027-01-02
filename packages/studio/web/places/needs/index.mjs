// @ts-check
// Needs you: what is waiting on the person, workstream first, blocking first.
// Core decides what waits and records every answer; Studio keeps only Later / Withdrawn. Every action
// shows what was observed: "Decided" only when Core recorded it.
// Drawn with lit-html (shell/tpl.mjs): every ${value} escapes. The cards are keyed by id, so a newer read
// updates the cards in place and a reply draft, an option chosen or the focus stays put. trusted() takes only HTML we made and already
// escaped: markdown()'s output, and the shared string helpers from work/view.mjs and shell/window.mjs (tagline, textHtml,
// recordedAnswerHtml, tourChip, windowLine) until those have template versions.
import { liveClient } from "../../live.mjs";
import { DRAFT_CODES } from "../agents/machine-seat.mjs";   // the input-busy and input-changed held reasons
import { kernelRole } from "../agents/names.mjs";
import { kernelNameOf } from "../agents/kernel-team.mjs";   // the kernel's members by their names (the one mapping)
import { qs } from "../../shell/html.mjs";
import { oneLine, subjectOf, decisionText, savedTitle } from "./decision-title.mjs";
import { splitCard } from "./card-parts.mjs";   // a card's text in its parts: read open, each answer's result, background folded
import { html, render, nothing, repeat, live, trusted, mount } from "../../shell/tpl.mjs";
import { waiting } from "../../kit/waiting.mjs";   // one way to say a view is waiting on a read
import { markdown, withPaths } from "../../shell/markdown.mjs";
import { age, when, whoWords, tagline, textHtml, opId, styles, recordedAnswerHtml, recordedAnswerAttribution, tourChip, netFromWords, partyAddress, namesFor, partiesOf } from "../work/view.mjs";
import { windowLine } from "../../shell/window.mjs";
import { personSub } from "../../shell/people.mjs";
import { dayWords, sinceClock } from "../../shell/times.mjs";
import { installCopy } from "../../kit/copy.mjs";
import { addressAfter } from "../agents/address-view.mjs";   // the asker's network address, muted, after its name
import { icon } from "../../kit/icons.mjs";
import { pairedMachines, hasPaired } from "../../shell/paired.mjs";
import { seatWorkHref } from "../work/fleet.mjs";
import { SIGNED_OUT, isSignedOut, session, signIn } from "../../shell/session.mjs";
import { capFirst, NWORDS, KINDS, kindOf, kindKey, isNew, passes, facets, sortItems, activeFilters, fewToFilter, findRef, searchHit, anyPriority, liveChips, rowWorthShowing, choseWords, sourceOf, doneAt, unseen, agentName, conversationAnsweredLine, needsPollMs, NEEDS_POLL_MS, NEEDS_IDLE_MS, NEEDS_IDLE_POLL_MS } from "./filters.mjs";
export { kindOf };

// How often an open Needs you reads again (filters.mjs, shared with an agent's page, whose asks follow the same clock).
export { NEEDS_POLL_MS, NEEDS_IDLE_MS, NEEDS_IDLE_POLL_MS, needsPollMs };
/** The shortest time between two reads a queue event brings forward (the poll is the floor; events only bring a read sooner). */
export const NEEDS_EVENT_MIN_MS = 5_000;
/** A person's address as Core reads one (session-name.ts isHumanSeatSessionRef: human or human-<name> at kernel or host, or <name>@external),
 *  or a network person (person:<id>). */
const PERSON_ADDRESS = /^person:|^[A-Za-z0-9._:-]+@external$|^human(?:-[A-Za-z0-9._-]+)?@(?:kernel|host)$/;
/** Whether a stream event can change Needs you: an ask made of, claimed by or handed to a person, or a person's answer
 *  recorded. Other queue traffic (agents' work, notes, tag-adds) waits for the poll. @param {any} e */
export const movesNeeds = (e) => typeof e?.type === "string" && (e.type === "queue.answer_recorded"
  || (["queue.created", "queue.claimed", "queue.unclaimed", "queue.handed_off"].includes(e.type) && [e.destinationSession, e.toSession].some((a) => PERSON_ADDRESS.test(String(a ?? "")))));
/** The header's "N agents working" re-reads the roster at most this often (on entry and on return to the tab it reads at once). */
export const WORKING_MS = 30_000;
const LAYERS = ["current", "fyi", "later", "withdrawn", "decided", "replies"];
// A count that may be short ("n+", or "?" when nothing else is known): a failed refresh, or a partial read (a machine down). The heading, the Current tile and
// the badge all use this one test, so they never disagree ("3+ waiting" beside a badge and tile of "3").
export const incompleteOf = (d) => d?.refresh === "failed" || !!d?.partial;
// Needs you served from its last good read says when that read was made, and whether the newest one failed.
// The reader's own clock (a UTC time asked the reader to convert, and stale could not be told from current).
const hhmm = (iso) => new Date(iso).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
// An answer's write gives up after writeMs (the tunnel would cut it near 100 s with no word on the page), and an unconfirmed one is
// checked once, recheckMs later.
export const answerTiming = { writeMs: 30_000, recheckMs: 10_000, undoMs: 5_000 };   // tests shorten these
// An open card's A holds its answer undoMs, saying "Answering in 5 s · Undo", before it sends: Core can't reopen an answered ask. The holds
// live here, by item key, not in main(): moving within Studio (another card, the list, a chip, Later, another place) aborts main()'s signal
// but never cancels a hold, so triage (A, then the next card) keeps it; only Undo cancels. Reloading or closing the page drops it with the
// page's timers, and nothing is sent.
/** @type {Map<string, { until: number, timer: any, tick: any }>} */
const holds = new Map();
/** A question held by the agent's typing guard, by Core's reason (agents/index.mjs HELD_WORDS, for a question): a half-typed message only when
 *  Core says so. @param {string | undefined} code @param {string} name */
const heldQuestion = (code, name) => (code === "draft_input_busy"
  ? `${name}'s terminal input is busy, so your question is waiting. It goes once the input is clear and activity settles.`
  : DRAFT_CODES.has(String(code))
  ? `${name} has a half-typed message in its terminal, so your question is waiting. It goes once that's sent or cleared.`
  : code === "draft_held_behind_earlier" ? `An earlier message to ${name} is still waiting, so your question waits too. It goes after that one.`
  : `OpenRig couldn't confirm ${name}'s input is free, so your question is waiting. It goes once it is.`);
/** The mounted Needs you page's redraw (the newest main()), for a held answer that lands after a navigation. */
let liveDraw = /** @type {null | (() => void)} */ (null);
/** Cancel a held answer; true when there was one. @param {string} k */
const unhold = (k) => { const h = holds.get(k); if (!h) return false; clearTimeout(h.timer); clearInterval(h.tick); holds.delete(k); return true; };
/** Hold one answer: send() runs undoMs later unless Undo (unhold) comes first. false when that card already holds one.
 *  @param {string} k @param {() => unknown} send */
function holdAnswer(k, send, words = ANSWER_WORDS.answering) {
  if (holds.has(k)) return false;
  const h = { until: Date.now() + answerTiming.undoMs, words, timer: /** @type {any} */ (null), tick: /** @type {any} */ (null) };
  h.timer = setTimeout(() => { if (holds.get(k) !== h) return; unhold(k); void Promise.resolve(send()).finally(() => liveDraw?.()); }, answerTiming.undoMs);
  // The countdown, in place on whichever page draws the card (a redraw draws it from the hold).
  h.tick = setInterval(() => { for (const at of globalThis.document?.querySelectorAll?.(`[data-answering="${globalThis.CSS?.escape ? CSS.escape(k) : k}"]`) ?? []) at.textContent = h.words(secondsLeft(h)); }, 1000);
  h.tick?.unref?.();
  holds.set(k, h);
  return true;
}
/** Whole seconds left on a held answer, at least 1. @param {{ until: number }} h */
const secondsLeft = (h) => Math.max(1, Math.ceil((h.until - Date.now()) / 1000));
/** Tests: drop every held answer. */
export const _dropHolds = () => { for (const k of [...holds.keys()]) unhold(k); };
/** Questions a partial answer from this page answered, before the next read shows them: "<card key>\n<question id>". */
const answeredHere = new Set();
/** A card's questions still open: no answer in the read, and none sent from here since. @param {any} i */
const openQuestions = (i) => (i?.ask?.questions ?? []).filter((/** @type {any} */ q) => i.ask?.answers?.[q.id] == null && !answeredHere.has(`${keyOf(i)}\n${q.id}`));
const CHECKING = "Not confirmed yet. Checking whether your answer was saved…";
// "Not saved" may not be true.
const NOT_SAVED = "Not confirmed: OpenRig isn't answering right now. Your choice is kept here. Press Decide to try again; it won't be saved twice.";
// The same, where the card has left the waiting list (its machine unread, or the ask closed): only Check is there, and Check sends it again.
const NOT_SAVED_GONE = "Not confirmed: OpenRig isn't answering right now. Your choice is kept here. Press Check to try again; it won't be saved twice.";
/** Whether a closed item records this very answer: each chosen option in Core's answers (ask.answers, question id -> option id), or
 *  these typed words as its recorded text (ask.recorded.text, from the row's last answer; server/places/lib/items.mjs). */
/** A link that opens this card for whoever gets it: the card itself (its key, in this view; a bare id is found in every view, as a
 *  message's link is), never its code alone, which two cards can share. The address this Studio is at, else the path alone.
 *  @param {any} ctx @param {any} i @param {string} layer */
const cardLink = (ctx, i, layer) => { const p = ctx.href({ needs: { layer, open: keyOf(i) } }); try { return globalThis.location?.href ? new URL(p, globalThis.location.href).href : p; } catch { return p; } };
export function holdsAnswer(item, body) {
  const wf = typeof body?.textFor === "string" ? body.textFor : null;
  const ch = body?.choices && typeof body.choices === "object" ? Object.entries(body.choices).filter(([q]) => q !== wf) : [];
  // Picks with words: each other pick as chosen, and the words' question answered (Core keeps typed words, not an option id, there).
  if (wf) {
    // The words as the server records them: after the pick's label on their question, when it has one.
    const label = item?.ask?.questions?.find((q) => q.id === wf)?.options?.find((o) => o.id === body.choices?.[wf])?.label;
    const t = String(body.text ?? "").trim(), want = label ? `${label}: ${t}` : t, got = item?.ask?.answers?.[wf];
    return ch.every(([q, o]) => item?.ask?.answers?.[q] === o) && typeof got?.text === "string" && got.text.trim() === want;
  }
  if (ch.length) return ch.every(([q, o]) => item?.ask?.answers?.[q] === o);
  const t = typeof body?.text === "string" ? body.text.trim() : "";
  return !!t && typeof item?.ask?.recorded?.text === "string" && item.ask.recorded.text.trim() === t;
}
/** "just now", "4 min ago", "3 h ago", "on Nov 9": an age() in a sentence. */
const ago = (iso) => { const a = age(iso); return !a ? "" : a === "just now" ? a : /\d (min|h|d)$/.test(a) ? `${a} ago` : `on ${a}`; };
// The time says enough; no "checking for anything newer".
const needsServedLine = (d) => (d?.servedFrom ? (d.refresh === "failed" ? `Last checked at ${hhmm(d.servedFrom)} (${ago(d.servedFrom)}). The latest check failed, so this may be out of date.` : `Checked at ${hhmm(d.servedFrom)} (${ago(d.servedFrom)}).`) : "");
// A failed check and a part that couldn't be read were two paragraphs above the cards. Now one quiet line says some of it
// may be out of date, with Check again; the details are one click away.
const statusHurt = (d) => !!d?.partial || (d?.refresh === "failed" && !!d?.servedFrom);
function statusTpl(d, layer) {
  if (!statusHurt(d)) return nothing;
  const why = [d.servedFrom && !["decided", "withdrawn"].includes(layer) ? needsServedLine(d) : "", d.partial ? `Needs you may be incomplete: ${d.partial}` : ""].filter(Boolean);
  if (!why.length) return nothing;
  return html`<div class="nd-status" role="note" data-needs-status><span class="nd-statusw">${NWORDS.mayBeOld}</span><button class="or-act" type="button" data-retry-read>Check again</button><details class="nd-statusd"><summary>${NWORDS.why}</summary>${why.map((t) => html`<p>${t}</p>`)}</details></div>`;
}
const atLeast = (n, unread) => (unread ? (n > 0 ? `${n}+` : "?") : n);
/** When a read that isn't finished is read again (ms after it): the page's rereads, and the badge's. Past the last, every 15 s more while it's
 *  still unfinished, up to BADGE_REREADS_MAX (a read that never finishes still stops). */
export const REREAD_MS = [4000, 9000, 15000];
const BADGE_REREADS_MAX = 40;
/** The badge's answer as the nav shows it: "?" unread or a failed read, "n+" partial, a sure count, or none. @param {any} d */
const badgeOf = (d) => (d?.ok === false || d?.unread === true ? "?" : typeof d?.count !== "number" ? null : d.partial ? atLeast(d.count, true) : d.count > 0 ? d.count : null);
/** A badge answer the nav can show: a count, or unread. A failed read (ctx.api's { ok: false, status } for an HTTP or network error) or one with
 *  no usable count isn't one: it never clears an uncertain badge. @param {any} d */
const usableBadge = (d) => !!d && typeof d === "object" && d.ok !== false && (typeof d.count === "number" || d.unread === true);
/** The badge's rereads now: one loop per viewer (who), so a viewer's reads never stand in for another's. */
let badgeLoop = /** @type {{ who: any, done: Promise<void> } | null} */ (null);
/** A badge read answered while the team's conditions were still being read (refreshing: a cold first read, or the kernel still starting):
 *  read it again on the page's schedule until it isn't, and set the nav's badge each time, so an idle page converges with no navigation.
 *  One loop per viewer: the same viewer's second call joins it; a new viewer (the person picker switched) gets its own, and the earlier one
 *  stops without writing. A read that fails or can't be used leaves the badge as it was (still uncertain) and is read again, within the
 *  same bound. A finished read that's still partial (genuinely unread) isn't refreshing and stays n+.
 *  @param {any} ctx @param {number[]} [at] */
export function settleBadge(ctx, at = REREAD_MS) {
  const who = ctx.person;
  if (badgeLoop && badgeLoop.who === who) return badgeLoop.done;
  const mine = { who, done: Promise.resolve() };
  const current = () => badgeLoop === mine && ctx.person === who;
  badgeLoop = mine;
  mine.done = (async () => {
    let prev = 0;
    for (let i = 0; i < BADGE_REREADS_MAX; i++) {
      const next = at[i] ?? at[at.length - 1] + 15_000 * (i - at.length + 1);
      await new Promise((r) => setTimeout(r, next - prev)); prev = next;
      if (!current()) return;
      const d = await Promise.resolve(ctx.api("/api/places/needs/badge", { fresh: true })).catch(() => null);
      if (!current()) return;
      if (!usableBadge(d)) continue;
      ctx.badge(badgeOf(d));
      if (d.refreshing !== true) return;
    }
  })().finally(() => { if (badgeLoop === mine) badgeLoop = null; });
  return mine.done;
}
// An opened item's body, read open; only a very long one is clipped (about ten lines), and a click anywhere in it opens the rest (the
// person shouldn't have to hit a small "Show all"). Its background is folded apart (card-parts.mjs), so the read stays short.
const showAll = new Set();
const isLong = (s) => s.split("\n").length > 16 || s.length > 1400;
// The open folds of background, by card (kept across the view's draws).
const bgOpen = new Set();
// "More ways to answer", by card (kept across the view's draws): open or shut as the person last left it; until they touch it, open only when
// the card has words of theirs (a draft back after a reload is never hidden). A press keeps what the fold holds (the person's words, the
// switch once they've turned it on) and the card says so, by the row while the fold is shut and on the hold line; an asker's proposal of a
// standing decision the person never saw goes one-time.
const moreOpen = new Map();
/** Whether a card's fold shows. @param {string} k @param {unknown} words */
const foldShown = (k, words) => (moreOpen.has(k) ? moreOpen.get(k) === true : !!String(words ?? "").trim());
// The option a press is holding, by card: drawn pressed while its answer is held, let go on Undo. Never the card's chosen options.
const pressing = new Map();
// What a held press carries besides its option, by card, for the hold line: { words, standing }.
const pressWith = new Map();
/** Cards whose pressed answer is on its way (its hold ended, the reply not back yet): Sending…, no Undo, the answers locked. @type {Set<string>} */
const sendingNow = new Set();
/** What a one-press card's fold would send with a press. A shut fold sends no standing decision the person hasn't turned on themselves,
 *  and a Standing answer is said only when it will be saved Standing: with a reach to send (reachOf), as Decide saves it (recordFromAnswer).
 *  @param {any} i @param {Map<string, unknown>} notes @param {boolean} shown */
const foldCarries = (i, notes, shown) => { const k = keyOf(i);
  return { words: !!String(notes.get(`own:${k}`) ?? "").trim(),
    standing: (shown ? decisionOf(i, notes, {})?.kind : notes.get(`dkind:${k}`)) === "standing" && !!reachOf(i, notes) }; };
// Its body as safe Markdown (the shared renderer: no raw HTML, links checked); plain text if the renderer can't run.
// markdown()'s escape-first HTML (a string, the one trusted part), or, if it fails, the plain text as a template.
// A path that names no file here is left as it is written, never followed by "(not available)" (quiet).
async function bodyHtml(text, ctx, signal) { try { return await markdown(withPaths(text), { ctx, signal, studioFallback: true, quiet: true }); } catch { return textHtml(text); } }
// Another machine's card names files on THAT machine, which home's Files would resolve to a home file of the same path. So its
// body and evidence resolve no local file (they read 'not available'), bare paths aren't turned into links, and outside links still open.
const elsewhere = (ctx) => ({ ...ctx, api: async () => ({ ok: false }) });
// Another machine's card body: a path it names (a link, or a bare absolute path) is looked up in the folders THAT machine shares (onMachine,
// below), never home's, so it opens that machine's file; without the machine known, nothing resolves (elsewhere).
export const remoteBodyHtml = async (text, ctx, signal, machine = "", seen = { asked: 0, sure: 0 }) => { try { return await markdown(machine ? withPaths(String(text ?? "")) : String(text ?? ""), { ctx: machine ? onMachine(ctx, machine, seen) : elsewhere(ctx), signal, appLinks: false, quiet: true }); } catch { return textHtml(text); } };
// The owner's answer on another machine's card: a path it names on THAT machine (a link, or a bare absolute path) is looked up in the
// folders that machine shares (machinefiles resolve), never home's, and opens in the drawer beside the card. A relative name stays as words
// (that agent's working folder isn't known here).
// `seen` counts the lookups and the ones that got a real yes or no (the route's own answer); a machine that couldn't be reached, or a
// lookup still out when the answer was drawn, isn't a no, so that body isn't kept and the card's next drawing looks again.
const onMachine = (/** @type {any} */ ctx, /** @type {string} */ machine, /** @type {{ asked: number, sure: number }} */ seen) => ({ ...ctx, api: async (/** @type {string} */ u, /** @type {any} */ o) => {
  if (!String(u).startsWith("/api/studio/files/resolve")) return { ok: false };
  // entry: markdown asks for a folder only where its words name one (a trailing slash, a bare path with no extension); passed on, so that
  // machine answers a folder only then, as home's Files does.
  const qs = new URL(String(u), "http://x").searchParams, target = qs.get("target") ?? "";
  if (!target.startsWith("/")) return { ok: false };
  seen.asked += 1;
  const res = await ctx.api(`/api/places/machinefiles/${encodeURIComponent(machine)}/resolve?target=${encodeURIComponent(target)}${qs.get("entry") === "1" ? "&entry=1" : ""}`, o);
  if (res?.ok === true || (res?.ok === false && res.status === undefined && !res.why)) seen.sure += 1;
  return res;
} });
// The collapsed card's one line is plain text: Markdown's marks are dropped, never shown raw.
export const plainPreview = (line) => String(line ?? "")
  .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
  .replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/, "")
  .replace(/(^|[\s(])(\*\*|__)(\S(?:.*?\S)?)\2(?=$|[\s).,;:!?])/g, "$1$3").replace(/(^|[\s(])(\*|_)(\S(?:.*?\S)?)\2(?=$|[\s).,;:!?])/g, "$1$3").replace(/`([^`]+)`/g, "$1").replace(/\s+/g, " ").trim();
// A bare absolute path in the body (e.g. /home/acme/media/page-2.png) becomes a Files link: the shell's withPaths (markdown.mjs), shared with
// the Conversation.
export { withPaths };
// Keyboard triage keeps your place in the pile: after L or A the next card is focused, even when
// the decision re-enters the view. viewKey -> the index of the card header to focus on the next draw.
const triageFocus = new Map();
/** The Laters that came from L, kept with that Later until it settles: a draw in between (a read, a callback) takes triageFocus, which
 *  only says where focus goes next, so the key-or-click rule can't read it. Each mark names that card's Later, never the card, so a click
 *  on the same card while L's Later is pending stays a click. (A's answer carries its origin itself: answer()'s `fromKey`.) */
const byKey = new Set();
const laterMark = (/** @type {string} */ id) => `later:${id}`;
// The newest answer sent for each card (key -> its own token): an older answer's key origin (an A whose check is still in flight) never
// opens the next card once a newer one (a Decide click) has been sent for that card.
const latestAnswer = new Map();
// Quick counts cover closed local items or mirrored local decision cards; only an opened History read counts all its cards.
// Keep the scope beside the number so a partial local count is never labelled as the assembled History count.
const historyCount = { n: /** @type {number | null} */ (null), bounded: false, since: 0, scope: "history", key: "" };
const historyKey = (viewKey, days = 14) => `${viewKey ?? ""}\n${days}`;
export const formatHistoryCount = (n, bounded, scope) => (n === null ? null : `${n}${bounded ? "+" : ""}${scope === "closed-items" ? " closed items" : scope === "local-cards" ? " local cards" : ""}`);
const historyCountWords = () => formatHistoryCount(historyCount.n === null ? null : historyCount.n + historyCount.since, historyCount.bounded, historyCount.scope);
/** Takes History's count from a read of that view; a late quick read cannot replace a full read. @param {any} x @param {string | null} [quickKey] */
const noteHistory = (x, quickKey = null) => {
  if (!x?.known) return false;
  const key = x.viewKey == null ? historyCount.key : historyKey(x.viewKey, x.window?.days ?? 14);
  if (quickKey !== null && (historyCount.key !== quickKey || key !== quickKey || (historyCount.scope === "history" && historyCount.n !== null))) return false;
  const n = typeof x.count === "number" ? x.count : Array.isArray(x.items) ? x.items.length : null;
  if (n === null) return false;
  const was = historyCountWords();
  historyCount.n = n; historyCount.bounded = x.bounded === true; historyCount.since = 0;
  historyCount.scope = x.countScope === "closed-items" || x.countScope === "local-cards" ? x.countScope : "history";
  historyCount.key = key;
  if (quickKey === null && Array.isArray(x.items)) historyRead = x;   // a quick count never replaces the full list, even when that list is empty
  return historyCountWords() !== was;
};
let primingHistory = /** @type {Promise<boolean> | null} */ (null);
// History's last read, kept for search: a search with nothing here looks there without reading it again (each keystroke
// read every view again, 18.9 s by link and 57.6 s typed).
let historyRead = /** @type {any} */ (null);
// Your replies' count: its own read, once per page load (the sidebar asks when it has none).
let repliesCount = /** @type {number | null} */ (null), primingReplies = /** @type {Promise<boolean> | null} */ (null);
/** @param {any} ctx */
const primeReplies = (ctx) => (primingReplies ??= Promise.resolve(ctx.api("/api/places/needs/sent")).catch(() => null).then((x) => {
  if (!x?.known || !Array.isArray(x.items)) return false;
  const was = repliesCount; repliesCount = x.items.length; return was !== repliesCount;
}));
// After an answer, Later or Decline on the open card, the next card opens and its first choice takes focus, never
// the page: the key of that card until its choice is drawn.
let focusChoiceFor = "";
/** Closed local items without opening History: one read per page load (the sidebar asks when it has none yet). @param {any} ctx */
const primeHistory = (ctx) => {
  const key = historyCount.key;
  return primingHistory ??= Promise.resolve(ctx.api(`/api/places/needs/items${qs({ layer: "decided", count: "1" })}`)).catch(() => null).then((x) => noteHistory(x, key));
};
const views = new Map();     // Transient selections/outcomes belong to one queue perspective, including in-flight callbacks.
/** The mounted page's redraw for each perspective: a press answered after its page was left (and the page entered again) draws the page
 *  that's open now, never the one that was left. */
const liveDraws = new Map();
const viewState = (key) => {
  key = typeof key === "string" ? key : "";
  if (!views.has(key)) views.set(key, { chosen: new Map(), notes: new Map(), restored: new Set() });
  return views.get(key);
};
// The shell shares one ctx between sidebar/main, and makes a new one for every render (including a perspective change).
let memo = new WeakMap();
// The page's one line (answered, saved, declined, acknowledged, hidden) when the page enters itself again after a card moved (the next
// card opens, or the list is read again): drawn above the waiting mark while that read runs, so the line never blanks between the click
// and the newly read page. Taken by the next entry, for its own view only.
let carried = /** @type {{ layer: string, line: any } | null} */ (null);
// Needs you stays still: what the person is looking at keeps its place on the screen through every draw the page makes on its own (a
// read that lands, a card that leaves, a line that comes or goes). stillAt is what a self re-entry carries over; openSeen is the card
// each view last brought into view, so only a newly opened card scrolls.
let stillAt = /** @type {any} */ (null);
const openSeen = new Map();
// Room kept below each view's list for the rest of the visit (viewKey -> px): as cards leave near the list's end, the page would get too
// short to keep the person's place (a browser can't scroll past a page's end), and everything would slide down. Dropped when they leave.
const roomBelow = new Map();
/** Leaving Needs you (from any of its views, Your replies included) ends the visit: what each view last scrolled to, and the room kept
 *  below its list, are forgotten. The shell has the new address before the page ends; moving within Needs you keeps the path. */
const leftNeedsYou = (/** @type {any} */ ctx) => {
  let p = ""; try { p = new URL(ctx.href({ needs: {} }), globalThis.location.href).pathname; } catch {}
  return !!p && globalThis.location?.pathname !== p;
};
const endVisitIfLeft = (/** @type {any} */ ctx) => { if (leftNeedsYou(ctx)) { openSeen.clear(); roomBelow.clear(); stillAt = null; } };
/** A card the person set aside on this visit (away: key -> { at, gone }) stays out of Current only while the reads still show it as it was
 *  then (a team view, where Later is personal, or a read served from before). Once a complete read leaves it out (Studio has its Later),
 *  its coming back means something new: brought back elsewhere, or changed in Core after it was set aside (a fresh look, as Studio's own
 *  Later rule has it). Then it's in Current again. Only reads that land here settle it, never the page's own edits to its list.
 *  @param {any} x a Current read */
const settleAway = (/** @type {any} */ x) => {
  const away = x?.known ? viewState(x.viewKey).away : null; if (!away?.size) return;
  const listed = new Map((x.items ?? []).map((/** @type {any} */ i) => [keyOf(i), i]));
  for (const [k, a] of [...away]) {
    const i = listed.get(k);
    if (i) { if (a.gone || Date.parse(i.updatedAt ?? "") > Date.parse(a.at ?? "")) away.delete(k); }
    else if (!incompleteRead(x)) a.gone = true;
  }
};
// The views whose team check a read has finished (viewKey -> when): after that, the server's own checks again in the background don't
// bring "Still checking…" back on each read (it came and went every 20-odd seconds on a busy team).
const teamChecked = new Map();
const checkedReads = new WeakSet();   // the reads already stamped there
// The card header a person just opened or closed, so a redraw gives it focus back (Enter on a dimmed card left focus
// on the page body at ~0.5 s, and the next Tab started again from the top).
let refocus = /** @type {string | null} */ (null);
// Back restores where the page was scrolled: each address's scroll when it was left, given back only on Back or Forward.
const scrolledAt = new Map();
let cameBack = false;
globalThis.addEventListener?.("popstate", () => { cameBack = true; });

// The shell's shared cache (web/shell/cache.mjs) keeps the last answer and refreshes behind, so a card open/close or a
// filter redraw is instant; Needs you no longer keeps its own copy (one cache). memo only shares one read between sidebar and main.
function load(ctx, layer, window = "") {
  const key = `${layer}|${window}`, hit = memo.get(ctx);
  if (hit && hit.key === key) return hit.p;   // never hit?.key: an undefined key would match a missing entry
  const p = ctx.api(`/api/places/needs/items${qs({ layer: layer === "current" ? "" : layer, window })}`);
  memo.set(ctx, { key, p });
  return p;
}
const fresh = () => { memo = new WeakMap(); };
/** How long a search waits after the last keystroke before it looks in the other views. */
export const SEARCH_PAUSE_MS = 350;

// A choice question (Core's humanQuestions with options) is a decision even when Core's intent field is
// empty ("Studio test: shared click" read "TO DO"). An item with no questions and no intent stays "To do". (kindOf lives in filters.mjs.)

/** When a waiting card was asked, and when it last changed if that's later ("10h, 6d, 5d…" didn't say which). */
function cardTimes(i) {
  const asked = i.createdAt ? ago(i.createdAt) : "", changed = Date.parse(i.updatedAt ?? "") - Date.parse(i.createdAt ?? "") > 60_000 ? ago(i.updatedAt) : "";
  return `${asked ? ` · ${asked}` : !changed && i.updatedAt ? ` · ${ago(i.updatedAt)}` : ""}${changed ? ` · updated ${changed}` : ""}`;   // "9 h ago": when it was asked goes without saying (one line)
}
/** Waiting cards in the order the person chose (Newest first by default). What holds up other work is said on the card ("Holds up 2
 *  items") and in the summary line, never a group of its own. With no workstream chosen and the cards spanning more than one, they're
 *  grouped under each workstream's name, in the sidebar's order (registered workstreams, then unregistered ones as they first appear, then
 *  Not linked last), each group in the chosen order. One workstream, or one chosen: one list, no heading.
 *  @param {any[]} shown @param {{ streams?: { id: string, name?: string }[], chosen?: string }} [o] @returns {[string | null, any[]][]} */
export function waitingGroups(shown, { streams = [], chosen = "all" } = {}) {
  if (chosen !== "all") return [[null, shown]];
  const idOf = (/** @type {any} */ i) => (typeof i?.workstream === "string" ? i.workstream : "");
  const ids = [...new Set(shown.map(idOf))];
  if (ids.length < 2) return [[null, shown]];
  const rank = (/** @type {string} */ id) => { if (!id) return Infinity; const k = streams.findIndex((s) => s.id === id); return k >= 0 ? k : streams.length + ids.indexOf(id); };
  const nameOf = (/** @type {string} */ id) => (!id ? NWORDS.notLinked : streams.find((s) => s.id === id)?.name
    || shown.find((i) => idOf(i) === id && typeof i.stream?.name === "string" && i.stream.name)?.stream.name || id);
  return ids.sort((a, b) => rank(a) - rank(b)).map((id) => [nameOf(id), shown.filter((i) => idOf(i) === id)]);
}
/** A Needs you address (the page's own links: views, History, a workstream); "" where a host's ctx can't make one. */
const needsHref = (/** @type {any} */ ctx, /** @type {any} */ target) => { try { return ctx?.href?.({ needs: target }) ?? ""; } catch { return ""; } };
/** Stable keys for a keyed list: the id, made unique where two rows share one. */
const keysOf = (list, idOf) => { const seen = new Map(); return list.map((x) => { const b = String(idOf(x) ?? ""), n = seen.get(b) ?? 0; seen.set(b, n + 1); return n ? `${b}#${n}` : b; }); };
const keyed = (list, idOf, row) => { const keys = keysOf(list, idOf); return repeat(list, (x, k) => keys[k], row); };
/** A human update in FYI (closed in Core when its Slack notice posted) stays until Acknowledge or Hide, both
 *  recorded on this Studio only. */
// An item's key on this page: its qitem id at home, '<machine>/<id>' for another machine's. Two machines can hold the same
// qitem id, and a qitem id may contain ':' but never '/', so no remote key equals a home id. Cards, drafts, notes and actions key on this,
// never on the id alone. Writes still send the real id with its machine beside it.
/** Whether Needs you says its paired machines' questions don't reach it (NWORDS.teamsElsewhere): only with other machines paired
 *  (pairedMachines' list). The server says which machines Core's cross-machine read asked (machinesCovered): the line shows when some paired
 *  machine wasn't asked. null means that read failed, and its own "couldn't be checked" line already says questions may be missing, so this
 *  one isn't added. A host that doesn't send it at all (an older one) can't tell coverage: the line shows when no question (a card that
 *  isn't an agent's permission prompt) came from any other machine, since a covered machine with questions would have sent one.
 *  @param {any} d the items answer @param {{ id: string }[] | null} paired */
export function teamsElsewhere(d, paired) {
  if (!Array.isArray(paired) || !paired.length || !d?.known) return false;
  if (d.machinesCovered === null) return false;
  if (Array.isArray(d.machinesCovered)) return paired.some((m) => !d.machinesCovered.includes(m.id));
  return !(d.items ?? []).some((/** @type {any} */ i) => i?.machine && !i.permission);
}
/** The paired machines Core's cross-machine read didn't ask, by name (unnamed ones counted), when the server said which it asked; [] when
 *  it couldn't say (the general line stands then). @param {any} d @param {{ id: string, name?: string, unnamed?: boolean }[] | null} paired */
export function machinesMissed(d, paired) {
  if (!Array.isArray(paired) || !Array.isArray(d?.machinesCovered)) return [];
  return paired.filter((m) => !d.machinesCovered.includes(m.id)).map((m) => (!m.unnamed && typeof m.name === "string" && m.name ? m.name : null));
}
/** The ids of the paired machines Core's cross-machine read didn't ask (machinesMissed's, by id): what "Show their questions here" turns on.
 *  @param {any} d @param {{ id: string }[] | null} paired */
export function missedIds(d, paired) {
  if (!Array.isArray(paired) || !Array.isArray(d?.machinesCovered)) return [];
  return paired.filter((m) => !d.machinesCovered.includes(m.id)).map((m) => m.id);
}
export const keyOf = (i) => (i?.machine ? `${i.machine}/${i.id}` : i?.id);   // the server's itemKey rule: '/' is in neither id's alphabet
/** A read that may be missing a card (another machine unread, a partial or bounded list, items that couldn't be read, or a stale list whose
 *  refresh failed): never "not waiting" on such a read. @param {any} x */
export const incompleteRead = (x) => (x?.machinesDown?.length ?? 0) > 0 || !!x?.partial || (x?.unreadable ?? 0) > 0 || !!x?.listBounded || !!(x?.servedFrom && x?.refresh === "failed");
/** The views a card can be found in, in the order a search tries them after the one on screen. */
const SEARCH_ORDER = ["current", "later", "withdrawn", "fyi", "decided"];
/** One search across Needs you's views, this one first (Go to a ref, a ?ref= link and a bare-id link; three copies had
 *  drifted). Answers { layer, item } for the first hit; else { failed }, true when some view couldn't be read or was read only in part
 *  (incompleteRead), so a miss isn't "not waiting";
 *  null when the page moved on meanwhile. @param {any} ctx @param {any} r @param {any} d the view on screen, already read
 *  @param {(items: any[]) => any} match @param {AbortSignal} signal */
/** A machine that isn't connected wasn't read, so a card that may be there isn't missing: one whose key names that machine, or a
 *  bare id or reference (any machine's) while any machine is off. @param {any} x a view as read @param {string | null | undefined} open */
export const offMayHold = (x, open) => {
  const off = Array.isArray(x?.machinesOff) ? x.machinesOff : [];
  if (!off.length) return false;
  const at = typeof open === "string" && open.includes("/") ? open.slice(0, open.indexOf("/")) : null;
  return at === null || off.some((/** @type {any} */ m) => m?.id === at);
};
export async function searchViews(ctx, r, d, match, signal, loose = null) {
  let failed = false, near = /** @type {{ layer: string, item: any } | null} */ (null);
  for (const layer of [r.layer, ...SEARCH_ORDER.filter((l) => l !== r.layer)]) {
    const x = layer === r.layer ? d : await Promise.resolve(ctx.api(`/api/places/needs/items${qs({ layer: layer === "current" ? "" : layer })}`)).catch(() => null);
    if (signal.aborted) return null;
    if (!x?.known) { failed = true; continue; }
    const item = match(x.items ?? []);
    if (item) return { layer, item };
    // loose: a match only when no view holds the exact one (every view is read for it first), and never on a read that may miss it.
    if (loose && !near) { const l = loose(x.items ?? []); if (l) near = { layer, item: l }; }
    if (incompleteRead(x) || offMayHold(x, r.open)) failed = true;   // read, but it may be missing the card
  }
  return near && !failed ? near : { failed };
}
/** A link's own card: the card whose key is exactly the link's (a home card's key is its bare id). Searched in every view before byOpenId's
 *  looser match, so a home card's link never opens another machine's card with the same id. @param {string} open */
export const byOpenKey = (open) => (/** @type {any[]} */ items) => items.find((i) => keyOf(i) === open) ?? null;
/** A bare id's card (?open=qitem-…, as a message or the Press names it): its own key, else the one card with that id on another machine
 *  (two machines with the same id: neither; the link can't say which). As searchViews' loose match, only when no view holds the exact key.
 *  @param {string} open */
export const byOpenId = (open) => (/** @type {any[]} */ items) => items.find((i) => keyOf(i) === open)
  ?? ((m) => (m.length === 1 ? m[0] : null))(items.filter((i) => i.id === open && i.machine));
/** The agent that sent a card when it's on this machine, so its terminal opens here: the asker, else the sender. A person, a
 *  conversation address or another machine's agent is null. The open card's link and the Answered receipt's both read it. */
// An agent that has left (senderGone) is no one to reach: its terminal link shows neither on the card nor on the answer's receipt.
export const localAgentSender = (/** @type {any} */ i) => { const f = i?.asker ?? i?.from; return !i?.machine && !i?.senderGone && f?.kind === "agent" && typeof f.address === "string" && f.address ? f : null; };
// Never lose the words: an answer being written
// (the own-words text and the options chosen) is kept in this browser as it's written, so a reload, a sign-in round trip or a refused send
// gives it back. One localStorage entry per card, keyed by this Studio's origin and the card's key on this page (keyOf: another machine's
// card carries its machine). It goes only when Core confirms it has the answer (the card turns Decided); a refused, failed or unconfirmed
// send keeps it. Drafts older than DRAFT_DAYS are dropped when Needs you loads. Every storage touch is guarded: without storage the page
// works as before, with the draft kept for this page's life only (notes and chosen).
export const DRAFT_PREFIX = "openrig.needs.draft:", DRAFT_DAYS = 7;
const draftStorage = () => { try { return globalThis.localStorage ?? null; } catch { return null; } };
/** The storage key for a card's draft. @param {any} i @param {{ origin?: string }} [loc] */
export const draftKey = (i, loc = globalThis.location) => `${DRAFT_PREFIX}${loc?.origin ?? ""}|${keyOf(i)}`;
/** A card's kept draft, or null. @returns {{ text: string, choices: Record<string, string>, at: number } | null} */
export function readDraft(i) {
  try {
    const raw = draftStorage()?.getItem(draftKey(i)); if (!raw) return null;
    const v = JSON.parse(raw);
    if (!v || typeof v !== "object" || typeof v.at !== "number") return null;
    const choices = v.choices && typeof v.choices === "object" ? Object.fromEntries(Object.entries(v.choices).filter(([q, o]) => typeof q === "string" && typeof o === "string")) : {};
    return { text: typeof v.text === "string" ? v.text : "", choices, at: v.at };
  } catch { return null; }
}
/** Keep a card's draft as it stands (an empty one is removed: nothing to keep). @param {any} i @param {string} text @param {Record<string, string>} [choices] */
export function writeDraft(i, text, choices = {}, now = Date.now()) {
  try {
    const st = draftStorage(); if (!st) return;
    if (!String(text ?? "").trim() && !Object.keys(choices ?? {}).length) { st.removeItem(draftKey(i)); return; }
    st.setItem(draftKey(i), JSON.stringify({ text: String(text ?? ""), choices: choices ?? {}, at: now }));
  } catch { /* storage full or refused: the page still holds it */ }
}
/** Words kept apart from a card's answer box (an answer went without them, or they were changed while it was on its way and their
 *  question is answered now): beside its draft, so a reload keeps them, until the person dismisses them or DRAFT_DAYS pass.
 *  @returns {Array<{ text: string, sure: boolean, edited?: boolean }>} */
export function readKept(i) {
  try {
    const v = JSON.parse(draftStorage()?.getItem(`${draftKey(i)}|kept`) ?? "null");
    return Array.isArray(v?.kept) ? v.kept.filter((/** @type {any} */ w) => w && typeof w.text === "string" && w.text.trim()) : [];
  } catch { return []; }
}
/** @param {any} i @param {Array<{ text: string, sure: boolean, edited?: boolean }>} kept */
export function writeKept(i, kept, now = Date.now()) {
  try {
    const st = draftStorage(); if (!st) return;
    if (!kept.length) st.removeItem(`${draftKey(i)}|kept`); else st.setItem(`${draftKey(i)}|kept`, JSON.stringify({ kept, at: now }));
  } catch { /* storage full or refused: the page still holds them */ }
}
/** A card's reply being written, and its question to the agent that owns it (their own boxes, beside the answer's): kept the same way,
 *  so a sign-in round trip or a renew's reload gives them back too. @param {any} i @param {"reply" | "question" | "decline"} kind */
export function readWords(i, kind) {
  try { const v = JSON.parse(draftStorage()?.getItem(`${draftKey(i)}|${kind}`) ?? "null"); return typeof v?.text === "string" ? v.text : ""; } catch { return ""; }
}
/** Keep them as they stand (emptied: removed). @param {any} i @param {"reply" | "question" | "decline"} kind @param {string} text */
export function writeWords(i, kind, text, now = Date.now()) {
  try {
    const st = draftStorage(); if (!st || !i) return;
    if (!String(text ?? "").trim()) st.removeItem(`${draftKey(i)}|${kind}`); else st.setItem(`${draftKey(i)}|${kind}`, JSON.stringify({ text: String(text), at: now }));
  } catch { /* storage full or refused: the page still holds them */ }
}
/** The answer was confirmed received: its draft goes, and the card's reply and question with it. */
export function clearDraft(i) { try { const st = draftStorage(); st?.removeItem(draftKey(i)); st?.removeItem(`${draftKey(i)}|reply`); st?.removeItem(`${draftKey(i)}|question`); st?.removeItem(`${draftKey(i)}|decline`); } catch { /* nothing kept */ } }
/** Drop drafts older than DRAFT_DAYS (and any that can't be read). */
export function pruneDrafts(now = Date.now()) {
  try {
    const st = draftStorage(); if (!st) return;
    const old = [];
    for (let n = 0; n < st.length; n++) {
      const k = st.key(n); if (!k?.startsWith(DRAFT_PREFIX)) continue;
      let at = NaN; try { at = JSON.parse(st.getItem(k) ?? "null")?.at; } catch { /* unreadable: dropped */ }
      if (typeof at !== "number" || !(now - at < DRAFT_DAYS * 86_400_000)) old.push(k);
    }
    for (const k of old) st.removeItem(k);
  } catch { /* no storage */ }
}
// Decline: Core's 'answer' with 'Declined by <person>:
// <reason>' tells whoever asked, on any machine (Core sends it one reply row), and closes the ask, so the button says what it does. The
// confirm line is inline; there's no Undo (Core can't reopen an answered ask). Save for later stays view-only.
export const WITHDRAW = { tell: (/** @type {string} */ asker) => `Decline it. Say why; we'll tell ${asker}.`,
  done: (/** @type {string} */ asker) => `Declined. ${capFirst(asker)} is told you won't answer this.`,
  told: (/** @type {string} */ asker) => `${capFirst(asker)} is told you won't answer it.`,
  // Whoever asked has left (Item.senderGone): a Decline closes it and tells nobody, so the reason is the person's own note.
  gone: (/** @type {string} */ asker) => `Decline it. ${capFirst(asker)} isn't here now, so it won't be told.`, note: "A note for yourself",
  // After that Decline, at once and once it's recorded: nobody is being told.
  goneTold: (/** @type {string} */ asker) => `${capFirst(asker)} isn't here now, so it wasn't told.` };
/** Whoever asked, in Decline's words: on another machine's card a kernel agent's address is two-part there (pod-seat@kernel), so it reads
 *  "<Name> · <machine>" (kernelRole would say "your"); otherwise as the card names it. The asker is the card's own (asker, else from);
 *  the address stays the routing. @param {any} i */
const askerWords = (i, /** @type {any} */ named = pageNamed) => onCardWords(i, i?.asker ?? i?.from, named);
/** Someone on this card, named for it: another machine's kernel agent (its two-part address there) with that machine, else as the card
 *  names it. Decline and the reply box say it alike (CodeRabbit on #5331: "Reply to your Operator…" beside "Operator · Laptop").
 *  @param {any} i @param {any} f @param {any} named */
const onCardWords = (i, f, named = pageNamed) => { const a = typeof f?.address === "string" ? f.address : "", m = i?.machine ? String(i.machineName ?? i.machine) : "";
  if (m && /^[^\s@]+@[^\s@]+$/.test(a) && kernelNameOf(a)) return `${kernelNameOf(a)} · ${m}`;
  return nameIn(f, named, f?.kind === "agent" ? agentName(f) : whoWords(f)); };
/** An answer's receipt on an ask whose asker has left (senderGone): nobody was told, whatever the server's delivery says, so never "has been
 *  told" or "Sent to" them. Already done and a closing step tick say it as Decline does (#5706). Null on any other card. @param {any} i */
function goneToldOf(i) {
  return i?.senderGone ? WITHDRAW.goneTold(askerWords(i)) : null;
}
/** The page's names (Live's one rule), kept by the last render for what's drawn outside its card loop (a decided card's note, a decline's
 *  note). @type {((a: string) => string) | null} */
let pageNamed = null;
/** The Needs-you page's one set of names (Live's rule) over everything its cards name: each card's parties, the path it came up through,
 *  who answered it in a conversation or decided for the person, who resumed it, who withdrew it, another machine's asker. @param {any[]} page */
export const needsNames = (page) => namesFor(page.flatMap((/** @type {any} */ i) => [...partiesOf(i), ...(Array.isArray(i?.path?.through) ? i.path.through : []),
  i?.answeredIn?.by, i?.answeredIn?.decider, i?.resumed?.agent, i?.withdrawnBy, typeof i?.next?.asker === "string" ? i.next.asker : null]));
/** A party's words on this page: its own plain words, or read apart from a namesake on the page. @param {any} w @param {any} named @param {string} plain */
const nameIn = (w, named, plain) => { const a = partyAddress(w), n = a && named ? named(a) : ""; return n.includes(" · ") ? n : plain; };
const withdrawWords = (/** @type {any} */ i, /** @type {any} */ named = pageNamed, gone = false) => {
  const who = askerWords(i, named);
  return gone ? html`${WITHDRAW.gone(who)} <span data-wd-gone>${WITHDRAW.note}</span>` : WITHDRAW.tell(who);
};
/** Under a card of the person's own: "Fewer like this · More like this", which teaches their notes (what agents bring them; People › What I
 *  bring you). */
export const TEACH_WORDS = {
  fewer: "Fewer like this", more: "More like this",
  noted: (/** @type {string} */ signal) => signal === "more" ? "Noted. OpenRig will bring you more like this." : "Noted. OpenRig will bring you fewer like this.",
  title: "Teaches what OpenRig brings you (see What I bring you)",
};
/** On an update saying an agent changed the person's notes: Undo it, and where to see them. */
export const NOTES_CHANGE_WORDS = { undo: "Undo it", see: "See what I bring you", undone: "Undone. Your notes are back as they were." };
/** The update's Undo and its link, or what came of the Undo: done, or why not, with Undo still there to try again.
 *  @param {any} i @param {Map<string, any>} notes @param {any} ctx */
export const notesChangeRow = (i, notes, ctx) => {
  const k = keyOf(i), said = notes.get(`notes-undo:${k}`), href = ctx?.href ? ctx.href({ people: { who: "you", notes: true } }) : "/people/you/notes";
  return html`<p class="muted nd-notes-change" data-notes-change=${k}>${said?.ok ? html`${NOTES_CHANGE_WORDS.undone} ` : html`${said?.why ? html`${said.why} ` : nothing}<button class="btn ghost sm" type="button" data-notes-undo=${k} data-person=${i.notesChange.person} data-of=${i.notesChange.revision} ?disabled=${!!said?.busy}>${NOTES_CHANGE_WORDS.undo}</button> `}<a class="or-link" href=${href}>${NOTES_CHANGE_WORDS.see}</a></p>`;
};
/** The pair shows on a card addressed to the person themselves, on this machine, where they can act; never on a link request, never on
 *  a context repair OpenRig's context check asks about (its asks don't come from the notes, so "fewer like this" would change nothing),
 *  and never on a card asked in a conversation (its row is the conversation's, not the person's, so the feedback route refuses it). */
export const canTeach = (/** @type {any} */ i, /** @type {any} */ data, /** @type {boolean} */ canAct) =>
  !!canAct && data?.canWrite !== false && !linkRequestOf(i) && !i?.machine && i?.assignee?.kind === "you" && !i?.notesChange && !i?.contextRepair
  && i?.askedIn !== "conversation";
/** The pair, or what came of a press: the noted line (a press that went through stays: it can't be taken back here), or why it wasn't
 *  recorded, with the pair still there to try again. @param {any} i @param {Map<string, any>} notes */
export const teachRow = (i, notes) => {
  const k = keyOf(i), said = notes.get(`teach:${k}`);
  return html`<p class="muted nd-teach" data-teach=${k} title=${TEACH_WORDS.title}>${said?.ok ? TEACH_WORDS.noted(said.signal)
    : html`${said?.why ? html`${said.why} ` : nothing}<button class="or-link" type="button" data-signal="fewer" data-id=${k} ?disabled=${!!said?.busy}>${TEACH_WORDS.fewer}</button> · <button class="or-link" type="button" data-signal="more" data-id=${k} ?disabled=${!!said?.busy}>${TEACH_WORDS.more}</button>`}</p>`;
};
const updateButtons = (i, size) => html`<button class="btn ghost ${size}" type="button" data-layer="later" data-id=${keyOf(i)}>Acknowledge</button><button class="btn ghost ${size}" type="button" data-layer="withdrawn" data-id=${keyOf(i)}>Hide</button>`;

// Every queue card takes a reply, and the person sees whether it landed.
/** After the answer: what the agent did with it (a mailed question's link opened later; the server's `resumed`), and the way to its
 *  conversation. The agent's own result is its words, said as its. */
export const RESUMED_WORDS = {
  working: (/** @type {string} */ agent) => `${capFirst(agent)} picked the work back up.`,
  done: (/** @type {string} */ agent) => `${capFirst(agent)} finished it.`,
  result: (/** @type {string} */ agent) => `${capFirst(agent)}'s result`,
  open: (/** @type {string} */ agent) => `Open ${agent}'s conversation →`,
};
export function resumedHtml(/** @type {any} */ i, /** @type {any} */ ctx, /** @type {any} */ named = pageNamed) {
  const x = i?.resumed; if (!x || typeof x !== "object") return nothing;
  const agent = x.agent ? nameIn(x.agent, named, x.agent.kind === "agent" ? agentName(x.agent) : whoWords(x.agent)) : "The agent";
  const href = x.agent?.address && typeof ctx?.href === "function" ? ctx.href({ agent: x.agent.address }) : "";
  return html`<section aria-label="What happened next" data-resumed><p class="sub">${x.done ? RESUMED_WORDS.done(agent) : RESUMED_WORDS.working(agent)}${x.at ? ` · ${when(x.at)}` : ""}</p>${
    x.result ? html`<span class="lab">${RESUMED_WORDS.result(agent)}</span><div style="white-space:pre-wrap">${x.result}</div>` : nothing}${
    href ? html`<p><a class="lnk" href=${href}>${RESUMED_WORDS.open(agent)}</a></p>` : nothing}</section>`;
}
/** An agent's own work parked on the person (blocked on them): the reply here is what it's waiting for, and Core's resolve un-parks it. */
export const PARK_WORDS = {
  line: (/** @type {string} */ agent) => `Waiting on you. Your reply goes to ${agent}, and it picks the work back up.`,
  talk: (/** @type {string} */ agent) => `Or talk it over in ${agent}'s conversation →`,
  resumed: (/** @type {string} */ agent) => `Sent to ${agent}, who picks the work back up`,
};
const replyState = (n, /** @type {string} */ agent = "") => !n ? nothing : n.outcome === "sending" ? html`<p class="muted" role="status">Sending…</p>`
  : n.outcome === "sent" ? html`<p class="muted" role="status">${n.kind === "resumed" ? PARK_WORDS.resumed(agent || "the agent") : "Sent"} · ${when(n.at)}</p>`
  : n.outcome === "uncertain" ? html`<p class="warn" role="status">Not confirmed. Check this card before sending again.</p>`
  : n.outcome === "changed" ? html`<p class="warn" role="status">${n.why ?? "This changed since you opened it, so your reply wasn't sent."}</p>`
  : n.outcome === "signedout" ? html`<p class="warn" role="status" data-signed-out-note><b>${SIGNED_OUT.leadReply}</b> ${SIGNED_OUT.rest("Send")} <button class="btn sec sm" type="button" data-signin>${SIGNED_OUT.signIn}</button></p>`
  : n.outcome === "failed" ? html`<p class="warn" role="status">Didn't send: ${String(n.why ?? "it wasn't taken").replace(/[.\s]+$/, "")}. <button class="or-link" type="button" data-resend=${n.id}>Retry</button></p>` : nothing;
// Ask the owner inside the card: the owner is the agent holding the item (as "Ask … about this" always chose: the parked row's agent,
// else the asker). Our question goes through the agent's own conversation with the item's reference line (the host's send route), and the
// thread shows our questions about THIS item and the agent's messages after the first of them: Core has no correlated reply, so it's the
// agent's conversation from that point, never a guessed answer. Read again every few seconds while the card is open, for a bounded time.
const THREAD_POLL_MS = 4000, THREAD_FOR_MS = 600_000, THREAD_SHOW = 8;
// Keep Studio light on the daemon (measured: each conversation read costs the daemon ~2.5 roster reads and two session
// records, ~400 ms). A thread reads every 4 s for its first minute, then every 10 s, then every 20 s, and stops
// once the agent has replied ("Check again" looks for more). Nothing a person sees changes; the 10-minute bound stays.
export const threadDelay = (th, now = Date.now()) => { const age = now - (th?.since ?? now); return age < 60_000 ? THREAD_POLL_MS : age < 180_000 ? 10_000 : 20_000; };
// Only home's own agents are asked in the card; another machine's agent isn't reachable through home's conversations (its
// Ask goes through the lead).
export const ownerOf = (i) => { if (i?.machine) return null; const from = i?.asker ?? i?.from; return i?.assignee?.kind === "agent" ? i.assignee : from?.kind === "agent" ? from : null; };
// Who Ask talks to in the card: home's owning agent, else this Studio's lead, who can answer
// or pull in whoever knows. Another machine's card keeps the route (through the lead's conversation), so it gets no in-card thread.
export const askeeOf = (i, lead) => i?.machine ? null : ownerOf(i) ?? (typeof lead === "string" && /^[^\s@]{1,120}@[^\s@]{1,120}$/.test(lead) ? { kind: "agent", name: lead.split("@")[0], address: lead } : null);
export function threadOf(messages, item) {
  const list = Array.isArray(messages) ? messages : [];
  // There's no correlated reply, so an agent's message belongs to the question just before it: once we ask the same agent about another
  // item (or write to it from its own page), what it says next is that thread's, not this one's (one card used to show another card's agent's answer).
  const out = []; let mine = false;
  for (const m of list) {
    if (m?.from === "me") { mine = m.about?.item === item; if (mine) out.push(m); }
    else if (m?.from === "agent" && mine) out.push(m);
  }
  return out.slice(-THREAD_SHOW);
}
// Chat lines, not boxes (yours right on a quiet fill, the owner's plain with the name in bold, a
// small time); one text box at a time: the ask box shows after Ask, and once the owner answers it folds to "Ask a follow-up".
const clock = (at) => { const d = new Date(at); return Number.isFinite(d.getTime()) ? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : ""; };
function threadHtml(i, th, o, ctx, draft, activity = null) {
  const nm = agentName(o);   // the agent as people know it ("your Advisor"), never its address
  const row = (m) => (m.from === "me"
    ? html`<div class="tmsg me"><span class="tl">You${m.at ? ` · ${clock(m.at)}` : ""}</span><div class="tx">${m.text}</div></div>`
    : html`<div class="tmsg"><span class="tl"><b>${capFirst(nm)}</b>${m.at ? ` · ${clock(m.at)}` : ""}</span><div class="tx">${m.html ? (typeof m.html === "string" ? trusted(m.html) : m.html) : m.text}</div></div>`);
  const msgs = th.msgs ?? null, last = msgs?.at(-1), waitingOn = last?.from === "me", answered = last?.from === "agent";
  const box = th.canSend !== false && (!answered || th.follow === true);
  return html`<div class="thread" role="group" aria-label=${`Your questions for ${nm} about this`}>${
    th.why ? html`<p class="muted">${th.why}</p>` : msgs === null ? trusted(waiting(`Loading your conversation with ${nm}…`)) : msgs.map(row)}${
    // The question was delivered, then the agent stopped at a permission prompt,
    // before answering or after an interim line ("The files are under seats/ai-helper…"); the thread said "Waiting…" for ten minutes, or
    // showed the interim line as the answer. The roster Needs you already reads each poll says so (activity needs-input / working).
    !th.status && (waitingOn || answered) && activity === "needs-input" ? html`<p class="warn" role="status">${capFirst(nm)} is waiting on a choice in its terminal and can't carry on until you answer it there. Your question is still with it. <a class="lnk" href=${ctx.href({ agent: o.address, tab: "term" })}>Open its terminal →</a></p>`
    : !th.status && answered && activity === "working" ? html`<p class="muted" role="status">${capFirst(nm)} is still working on it…</p>`
    : waitingOn && !th.status ? (th.idle ? html`<p class="muted" role="status">Still waiting. <button class="or-link" type="button" data-tcheck=${keyOf(i)}>Check again</button></p>`
      : html`<p class="muted" role="status">Waiting for ${nm} to answer…</p>`) : nothing}${
    box ? html`<label class="own"><span class="vh">Your question for ${nm}</span><textarea rows="2" data-keep=${keyOf(i)} data-tq=${keyOf(i)} maxlength="3800" placeholder=${`Ask ${nm}…`} .value=${live(draft)}></textarea></label>` : nothing}<div class="row">${
    box ? (isSignedOut() ? html`<button class="btn sec sm" type="button" data-signin>${SIGNED_OUT.send}</button>` : html`<button class="btn sec sm" type="button" data-tsend=${keyOf(i)} ?disabled=${th.pending === true}>${th.pending ? "Sending…" : "Ask"}</button>`)
      : th.canSend !== false && answered ? html`<button class="or-link" type="button" data-tfollow=${keyOf(i)}>Ask a follow-up</button>` : nothing}${
      // Not while the agent is still working or at a terminal choice: the line above says so, and the thread keeps reading.
      answered && !box && !["working", "needs-input"].includes(activity ?? "") ? html`<button class="or-link" type="button" data-tcheck=${keyOf(i)}>Check again</button>` : nothing}<a class="lnk" href=${ctx.href({ agent: o.address, tab: "conv" })}>Open the conversation →</a></div>${
    th.status ? html`<p class=${th.warn ? "warn" : "muted"} role="status">${th.status}${th.term ? html` <a class="lnk" href=${ctx.href({ agent: o.address, tab: "term" })}>Open its terminal →</a>` : nothing}</p>` : nothing}</div>`;
}
// The path on the card (the server's walk of the queue's own record; no line when it isn't known).
const pathName = (w, named = pageNamed) => nameIn(w, named, w?.kind === "unknown" && w.address ? w.address.split("@")[0] : whoWords(w));
// The opened card has the count; the closed card says the path alone, in the same quiet style.
export const pathLine = (p, count = true, named = pageNamed) => (!p?.through?.length ? nothing
  : html`<span class="sub path">Came up through ${p.bounded ? "… → " : ""}${p.through.map((/** @type {any} */ w) => pathName(w, named)).join(" → ")}${count && p.settled ? ` · ${p.settled} already settled below you` : ""}</span>`);
// The session summary: counted from the first view of Needs you in this tab (sessionStorage), the decisions made here, and the minutes
// from that first view to the last decision. Shown when nothing is waiting; the daily record lives on Home.
const SESSION = "session", SESSION_MAX = 500;
const sessionOf = (ctx) => { const s = typeof ctx.store?.get === "function" ? ctx.store.get(SESSION, null) : null; return s && typeof s.start === "number" && Array.isArray(s.decided) ? s : null; };
const canKeep = (ctx) => typeof ctx.store?.get === "function" && typeof ctx.store?.set === "function";
const sessionStart = (ctx) => { if (canKeep(ctx) && !sessionOf(ctx)) ctx.store.set(SESSION, { start: Date.now(), decided: [], last: null }); };
const sessionDecided = (ctx, id) => {
  if (!canKeep(ctx)) return;
  const s = sessionOf(ctx) ?? { start: Date.now(), decided: [], last: null };
  if (!s.decided.includes(id)) s.decided = [...s.decided, id].slice(-SESSION_MAX);
  ctx.store.set(SESSION, { ...s, last: Date.now() });
};
export const sessionWords = (s) => {
  if (!s?.decided?.length) return null;
  const n = s.decided.length, m = Math.max(1, Math.round(((s.last ?? s.start) - s.start) / 60_000));
  return `${n} decision${n === 1 ? "" : "s"} · ${m} minute${m === 1 ? "" : "s"} · 0 waiting on you`;
};
function replyBox(i, from, answered, draft = "", asking = false, named = pageNamed) {
  const agent = onCardWords(i, from, named);
  // A refused or unconfirmed send keeps the words in the editor. live(): a newer read never overwrites what
  // the person is typing (the input listener keeps the draft, so it matches the box).
  // Where Ask can't open a thread, the card's note is never called Ask: "Add a note to this request" / "Add note".
  return html`<label class="own"><span class=${asking ? "sub" : "vh"}>${asking ? "Add a note to this request" : "Your reply"}</span><textarea rows="2" data-keep=${keyOf(i)} data-reply=${keyOf(i)} maxlength="4000" placeholder=${asking ? "" : answered ? `Add a note for ${agent}…` : `Reply to ${agent}…`} .value=${live(draft)}></textarea></label><div class="row">${isSignedOut() ? html`<button class="btn sec sm" type="button" data-signin>${SIGNED_OUT.send}</button>` : html`<button class="btn sec sm" type="button" data-send=${keyOf(i)}>${asking ? "Add note" : "Send"}</button>`}</div>`;
}
// The attribution stands as its own sentence after the answer ("Green."), so it reads "Answered as
// you." / "Answered by you, in Slack." / "For Sam · answered as you." / "Answered on the network by Sam.", never a lowercase fragment ("Green. as you." / "Green. you.").
const answeredSentence = (a) => !a ? "" : /^For /.test(a) ? ` ${a}.` : a.startsWith("as ") || a.startsWith("on the network") ? ` Answered ${a}.` : ` Answered by ${a}.`;
/** A card Core just recorded as decided (it stays at the top of this view for the session). */
// A decision that was saved links to it, quietly: "Saved to Decisions →"; one that
// wasn't says the server's reason instead. The answer stands either way.
const savedLine = (n, ctx) => (n.decision?.id && ctx?.href ? html`<a class="lnk" href=${ctx.href({ work: { decision: n.decision.id } })}>Saved to Decisions →</a>`
  : n.decisionWhy ? html`<span class="sub">${n.decisionWhy}</span>` : nothing);
// Where the answer went: a person's own conversation by the card's words ("your conversation with Claude Code"), never its issued id.
const sentToWords = (n, named = pageNamed) => (n.sentWho?.kind === "conversation" && n.sentWho.address === n.sentTo ? whoWords(n.sentWho)
  : nameIn({ kind: "unknown", address: n.sentTo }, named, seatWords(n.sentTo)));
/** The decided card's " Sent to …." line: where the answer went; the person's own words Core sent on to judge went to the agent they were
 *  talking to (toConversation). @param {any} n */
export const sentToLine = (n) => (n.sentTo && n.passedOn ? ` ${DECIDED_WORDS.passedOn(sentToWords(n), !!n.judge)}` : n.sentTo ? ` Sent to ${sentToWords(n)}.` : n.toConversation ? ` ${n.notNotified ? DECIDED_WORDS.toConversationNotNotified : DECIDED_WORDS.toConversation}` : "");
/** The decided card's first words for an answer: the option picked, or the person's own words (a permission prompt's own-words answer
 *  keeps its own line, its card's path). @param {any} i @param {any} body @param {boolean} [done] */
/** The labels of an answer's picks, each looked up in its own question (option ids repeat across questions: yes, no). @param {any} i @param {any} body */
const pickLabels = (i, body) => Object.entries(body?.choices ?? {})
  .map(([q, o]) => (i?.ask?.questions ?? []).find((x) => x.id === q)?.options?.find((/** @type {any} */ x) => x.id === o)?.label).filter(Boolean);
export const answerWords = (i, body, done = false) => done ? NWORDS.doneWords
  : typeof body?.textFor === "string" && typeof body?.text === "string" && body.text.trim() ? `${pickLabels(i, body).join(", ")}. ${DECIDED_WORDS.yourAnswer(body.text.trim())}`
  : typeof body?.text === "string" && body.text.trim() ? (i?.permission ? "Answered in your words." : DECIDED_WORDS.yourAnswer(body.text.trim()))
  : pickLabels(i, body).join(", ") + ".";
/** Words a person's earlier answer took without (an older server, or it can't tell): said, kept to copy, on the open card and its receipt.
 *  @param {Array<{ text: string, sure: boolean, edited?: boolean }> | undefined} off @param {string} [k] */
const wordsOffHtml = (off, k = "") => (off ?? []).map((w) => html`<p class="warn" role="status" data-words-dropped>${w.edited ? ANSWER_WORDS.wordsEdited : w.sure ? ANSWER_WORDS.wordsDropped : ANSWER_WORDS.wordsUnknown}</p><blockquote class="nd-unsent">${w.text}</blockquote><button class="or-link" type="button" data-copy=${w.text}>${NWORDS.copyAnswer}</button>${
  k ? html` <button class="or-link" type="button" data-kept-dismiss=${k} data-kept-text=${w.text}>${ANSWER_WORDS.keptDismiss}</button>` : nothing}`);
// "Answered · just now" (the card turns in place the moment the answer is in).
const decidedCard = (n, title, ctx = null) => n.repair ? repairCard(n.repair, ctx) : html`<article class="ask-card"><div class="hd"><div><div class="meta"><span class="chip ok">${n.done ? NWORDS.done : "Answered"}</span><span class="sub" style="display:inline">${n.outcome === "already" ? "Already answered" : "just now"}</span></div><b>${title ?? "(no summary)"}</b><span class="sub">${n.alreadyDone ? NWORDS.alreadyMarked : n.words ?? ""}${answeredSentence(n.attribution)}${n.kept ? ` ${NWORDS.keptOnAsk(n.sentTo ? sentToWords(n) : NWORDS.theAsker)}` : n.goneTold ? ` ${n.goneTold}` : n.alreadyDone ? (n.delivered && n.sentTo ? ` ${NWORDS.alreadyTold(sentToWords(n))}` : "") : sentToLine(n)}</span>${savedLine(n, ctx)}${
  n.wordsDropped ? html`<p class="warn" role="status" data-words-dropped>${ANSWER_WORDS.wordsDropped}</p><blockquote class="nd-unsent">${n.wordsDropped}</blockquote><button class="or-link" type="button" data-copy=${n.wordsDropped}>${NWORDS.copyAnswer}</button>` : nothing}${wordsOffHtml(n.wordsOff)}${
  // Team recovery: the work this answer was holding up, one click away (its item in Work, where its progress and result show).
  n.unblocks && ctx?.href ? html`<a class="lnk" data-unblocked href=${ctx.href({ item: n.unblocks })}>${DECIDED_WORDS.unblocked}</a>` : nothing}${
  n.sender?.address && ctx?.href ? html`<p class="muted" data-sender-terminal><a class="lnk" href=${ctx.href({ agent: n.sender.address, tab: "term" })}>${NWORDS.senderTerminal(agentName(n.sender, pageNamed))}</a></p>` : nothing}${nextLines(n.next)}</div></div></article>`;
// After an answer the card leaves the list at once, so this one line says what was decided and who it went to, with the way to
// History, where the answered card is in full.
const answeredLine = (n, ctx) => html`<div class="nd-done" role="status" data-answered-line>${decidedCard(n, n.title, ctx)}${
  ctx?.href ? html`<a class="lnk nd-inhistory" href=${needsHref(ctx, { layer: "decided" })}>${NWORDS.inHistory} ›</a>` : nothing}</div>`;
/** After Accept on a context repair: what Core did is the card's headline (a chip, then the outcome in a sentence), with the way to what
 *  the agent is told now. The question and "Accept and apply it. Answered as you." are history by then, so they aren't repeated. */
export const REPAIR_WORDS = Object.freeze({
  chip: Object.freeze({ fixed: "Fixed", changed: "Not fixed yet", refused: "Not applied" }),
  // A quoted line that ends its own sentence takes no second full stop after the quote.
  fixed: (/** @type {any} */ r) => `${r.file ?? "The file"}${r.line ? ` line ${r.line}` : ""} now reads “${r.after ?? ""}”${/[.!?]$/.test(String(r.after ?? "").trim()) ? "" : "."} Checked again: that gap is gone.`,
  changed: "The line was changed, but the check still finds the gap.",
  /** Core's reason, by its code where there are plainer words for it; the file by its name only. */
  refused: (/** @type {any} */ r) => r.code === "changed" || r.code === "line_moved"
    ? `${r.file ?? "The file"} was edited after the check, so it was left alone. Check again.`
    // A record that couldn't be kept: Core's own words say whether the file changed, so nothing is added to them.
    : r.code === "not_recorded" ? String(r.why ?? "").replace(/(?:\/[^\s/]+)+\/([^\s/]+)/g, "$1")
    : `${String(r.why ?? "").replace(/,? so this repair wasn't applied/, "").replace(/(?:\/[^\s/]+)+\/([^\s/]+)/g, "$1").replace(/\.$/, "")}. Nothing changed.`,
  see: (/** @type {string} */ name) => `See what ${name} is told →` });
/** @param {any} r @param {any} ctx */
const repairCard = (r, ctx) => html`<article class="ask-card" data-repair-outcome=${r.outcome}><div class="hd"><div><div class="meta"><span class=${r.outcome === "fixed" ? "chip ok" : "chip wait"}>${REPAIR_WORDS.chip[r.outcome] ?? r.outcome}</span></div><p class="nd-outcome">${
  r.outcome === "fixed" ? REPAIR_WORDS.fixed(r) : r.outcome === "changed" ? REPAIR_WORDS.changed : REPAIR_WORDS.refused(r)}</p>${
  r.seat && ctx?.href ? html`<a class="lnk" data-repair-told href=${ctx.href({ agent: r.seat, tab: "told", check: "1" })}>${REPAIR_WORDS.see(nameIn({ kind: "agent", address: r.seat }, pageNamed, r.seat.split("@")[0]))}</a>` : nothing}</div></div></article>`;
/** An answer's own states on the card: pressed, and refused with no reason of the server's. */
export const ANSWER_WORDS = Object.freeze({ sending: "Sending…",
  // A page loaded before this Studio was changed back to one that can't send words with a pick: nothing goes, and the words stay.
  reloadForWords: "Your words can't go with a choice from this page any more. Reload the page, then answer again; your words are kept.",
  wordsDropped: "Your choice was recorded, but your words didn't go with it. Copy them and send them as a reply.",
  wordsUnknown: "Your choice was recorded. Studio can't tell yet whether your words went with it, so they're here to copy.", notSent: "Not sent. Try again.",
  // Words changed while their answer was on its way: that question is answered now, so they're never sent as another one's answer.
  wordsEdited: "You changed these words while your answer was on its way. Their question is answered now, so they weren't sent. Copy them to send them as a reply.",
  keptDismiss: "Dismiss",
  // An open card's A, while it holds: "Answering in 5 s · Undo" (Undo is the button after it).
  answering: (/** @type {number} */ s) => `Answering in ${s} s ·`, undo: "Undo",
  // Picks and the person's own words, on a card with several questions: the words answer one of them (Core holds a pick or words per
  // question), so the card asks which before anything is sent.
  wordsFor: "Which question are your words for? They go as its answer, after anything you picked for it.",
  // Picks and words, but every question has its answer: the words have nowhere to go, so nothing is sent.
  noneOpen: "Every question here has its answer already, so nothing was sent. Your words are still in the box.",
  // A step's tick: nothing is answered from the person's side, so it says what's marked.
  marking: (/** @type {number} */ s) => `Marking done in ${s} s ·` });
export const DECIDED_WORDS = Object.freeze({ unblocked: "See the work it was holding up →",
  /** The person's own words on a seat's prompt, which went to the agent they were talking to, to judge. */
  toConversation: "Sent to the agent you were talking to.",
  /** The same, when that agent wasn't notified (too many messages already wait for it): the words are queued, and nothing was allowed. */
  toConversationNotNotified: "Queued for the agent you were talking to, but it wasn't notified: too many messages are already waiting for it.",
  /** A runner's permission request Core handed to its receiving agent: the person's words to judge, or their pick to decide on. */
  passedOn: (/** @type {string} */ who, /** @type {boolean} */ words) => (words ? `Sent to ${who} to judge.` : `Sent to ${who} to decide.`),
  /** A team's question answered in the person's own words. */
  yourAnswer: (/** @type {string} */ words) => `Your answer: “${words}”.` });
/** After an answer on another machine: where the agent stands with it there, and the work it was holding up, as that machine has them. */
export const NEXT_WORDS = Object.freeze({
  /** The row that took the answer to the agent, by its state there. */
  reply: (/** @type {string} */ agent, /** @type {string} */ state) => state === "in-progress" ? `${agent} has your answer and is working on it.`
    : state === "done" ? `${agent} has your answer and has finished with it.`
    : state === "pending" ? `${agent} has your answer. It hasn't picked it up yet.` : `${agent} has your answer.`,
  /** A row the question was holding up, by its state there now. */
  held: (/** @type {string} */ title, /** @type {string} */ state) => `${title}: ${state === "in-progress" ? "being worked on" : state === "done" ? "done"
    : state === "pending" ? "back in the queue" : state === "blocked" ? "still waiting" : "moved on"}.`,
  open: "Open the work →",
  openUnread: "This item couldn't be read just now: part of your list couldn't be checked. Check again in a moment.",
  /** An agent's row on another machine waiting on the person: answered where it is, on that seat's Work. */
  parkedThere: (/** @type {string} */ agent, /** @type {string} */ m) => `Waiting on you. ${agent} on ${m} can't go on until you answer it there.`,
  parkedOpen: "Answer it in its work →",
  /** Decided, from Studio's note because that machine can't be read now. */
  decidedUnread: (/** @type {string} */ m) => `${m} couldn't be read just now. This is what you answered there.`,
  older: (/** @type {string} */ m) => `What happens next on ${m} shows here once this Studio's OpenRig is updated.`,
  unreadable: (/** @type {string} */ m) => `${m} couldn't be read just now, so what happened next isn't shown yet.`,
});
/** An answer on another machine, in Decided: Open the work, where it went on that machine (the row it held up, else the seat's Work). */
export const workAtLink = (/** @type {any} */ i) => html`${i?.machine && i.unreadNow ? html`<span class="sub" data-unread-now>${NEXT_WORDS.decidedUnread(i.machineName ?? i.machine)}</span>` : nothing}${
  i?.machine && i.workAt && typeof i.workAt.machine === "string" && typeof i.workAt.seat === "string"
    ? html`<a class="lnk" data-work-at href=${seatWorkHref(i.workAt.machine, i.workAt.seat, typeof i.workAt.item === "string" ? i.workAt.item : "")}>${NEXT_WORDS.open}</a>` : nothing}`;
/** The answered card's next lines for another machine's ask (the server's `next`), with one link to the work on that machine. */
export function nextLines(/** @type {any} */ x) {
  if (!x || typeof x !== "object" || typeof x.machine !== "string" || typeof x.asker !== "string") return nothing;
  const m = typeof x.machineName === "string" && x.machineName ? x.machineName : x.machine, agent = nameIn({ kind: "unknown", address: x.asker }, pageNamed, x.asker.split("@")[0]);   // apart from a namesake on the page
  if (x.older) return html`<span class="sub" data-next>${NEXT_WORDS.older(m)}</span>`;
  if (x.unreadable) return html`<span class="sub" data-next>${NEXT_WORDS.unreadable(m)}</span>`;
  const held = Array.isArray(x.held) ? x.held.filter((h) => h && typeof h.id === "string") : [];
  const target = held[0]?.id ?? (typeof x.reply?.id === "string" ? x.reply.id : "");
  return html`<span class="sub" data-next>${x.reply ? NEXT_WORDS.reply(agent, String(x.reply.state)) : ""}${held.map((h) => ` ${NEXT_WORDS.held(h.title ?? "Its work", String(h.state))}`)}</span>${
    target ? html`<a class="lnk" data-next-open href=${seatWorkHref(x.machine, x.asker, target)}>${NEXT_WORDS.open}</a>` : nothing}`;
}

/** What the decision saves as, from the asker's proposal, the person's answer and edits (notes dtitle:/dkind:/dreach:/own:), by the
 *  server's own rule (decision-title.mjs). null for a non-decision.
 *  title: what the card sends (an edit, else the proposal's title, which the server completes when it's only a topic); shown: the line. */
export function decisionOf(i, notes, ch = {}) {
  // A held reply's approval is the send itself, never a Decision (the server records none): no Decision controls and none sent (CodeRabbit on #5747).
  if (kindOf(i) !== "Decide" || i?.heldReply) return null;
  const p = i.ask?.proposal ?? {}, k = keyOf(i);
  const edited = notes?.get?.(`dtitle:${k}`);
  const own = notes?.get?.(`own:${k}`);
  // Words with picks answer the one open question (the server saves them there as "<label>: <words>", as Core holds them); with more
  // open, the card asks which at Decide, so the line shows the picks until then.
  const open = openQuestions(i), wf = typeof own === "string" && own.trim() && open.length === 1 ? open[0].id : null;
  const labels = (i.ask?.questions ?? []).flatMap((q) => (q.options ?? []).filter((o) => ch[q.id] === o.id)
    .map((o) => (q.id === wf ? `${o.label}: ${oneLine(/** @type {string} */ (own))}` : o.label)));
  // What Decide sends: the picked options when there are any, else the typed words (the server records what was sent).
  const decision = labels.length ? decisionText(labels) : typeof own === "string" && own.trim() ? oneLine(own) : decisionText(labels);
  const title = typeof edited === "string" && edited.trim() ? edited.trim() : typeof p.title === "string" && p.title.trim() ? p.title.trim() : null;
  const kind = notes?.has?.(`dkind:${k}`) ? notes.get(`dkind:${k}`) : p.kind === "standing" ? "standing" : "one-time";
  const subject = subjectOf(i.title, i.ask?.questions?.[0]?.question);
  // Before any answer there's nothing to complete: the title alone (or the subject), never "<topic>: ".
  const shown = decision ? savedTitle({ proposal: p, sent: title, decision, subject }) : title ?? subject;
  return { title, kind, shown, reach: reachOf(i, notes), decision };
}
/** How far a Standing decision applies. The names are read on demand, only when an open card
 *  is Standing (GET /api/places/decisions/names?project=&mission=&slice=, from the records' files, kept a minute; never on the
 *  Needs items, which poll), and kept in notes as dnames:<key> = { names, reaches (narrowest first), reach (the default) }. Only the
 *  levels in reaches with a name are offered; the default is the server's, else the mission, else the widest. null until read, or when
 *  nothing can be named (no area and no asker: no line). */
export function reachOf(i, notes) {
  const got = notes?.get?.(`dnames:${keyOf(i)}`);
  if (!got || typeof got !== "object") return null;
  const n = got.names ?? {}, levels = (Array.isArray(got.reaches) ? got.reaches : []).filter((l) => ["slice", "mission", "project"].includes(l) && typeof n[l] === "string" && n[l].trim());
  // An untagged ask whose asker has no tagged open work reaches its rig, and nothing else can be
  // chosen; the names answer says so with reach "rig". The card then shows it and sends it, so a Standing answer is never saved one-time
  // against what the person ticked, nor with a reach they weren't shown.
  if (!levels.length) return got.reach === "rig" && typeof n.rig === "string" && n.rig.trim() ? { level: "rig", levels: ["rig"], names: n } : null;
  const picked = notes?.get?.(`dreach:${keyOf(i)}`);
  // The default is the server's (askReach, the function the Decide saves with): the mission, else the project.
  const level = levels.includes(picked) ? picked : levels.includes(got.reach) ? got.reach : levels.includes("mission") ? "mission" : levels[levels.length - 1];
  return { level, levels, names: n };
}
/** Read the names for a Standing card once; a failed read, or an ask with no project and no asker's area, shows no line. @returns {Promise<boolean>} drawn-worthy */
// The read is kept in the view's notes, which outlive one entry of the view, so it isn't tied to the
// entry that started it. An entry made while it's out waits for it and draws when it lands (it used to see "pending" and wait for nothing,
// while the first entry's aborted read dropped the note undrawn: no line, and a Decide then sent Standing with no reach).
async function reachNames(i, notes, ctx) {
  const k = `dnames:${keyOf(i)}`;
  const was = notes.get(k);
  if (was && typeof was.then === "function") { await was; return true; }
  if (notes.has(k)) return false;
  // An ask with no work tags of its own is named by its asker's open work, the area its Decide records (decision-area.mjs on the server).
  const from = typeof i.from?.address === "string" ? i.from.address : "";
  const asker = /^[A-Za-z0-9][\w.-]*@[A-Za-z0-9][\w.-]*$/.test(from) && !from.endsWith("@external") ? from : "";
  // A mission with no project (a kernel's asks) is an area too; the server picks the area the same way the Decide does (askReach).
  if (!i.project && !i.mission && !asker) { notes.set(k, "noarea"); return true; }
  const q = new URLSearchParams({ ...(i.project ? { project: i.project } : {}), ...(i.mission ? { mission: i.mission } : {}), ...(i.mission && i.slice ? { slice: i.slice } : {}), ...(asker ? { asker } : {}) });
  const read = Promise.resolve(ctx.api(`/api/places/decisions/names?${q}`)).catch(() => null).then((r) => { notes.set(k, namesNote(r)); });
  notes.set(k, read);
  await read;
  return true;
}
/** The names answer as the card keeps it (dnames:<key>): its names and reaches, and reach "rig" when it says so (an untagged ask whose
 *  asker has no tagged work). The note used to keep only names and reaches, so reachOf never saw reach "rig" and the line never
 *  showed. @returns {{ names: Record<string, string>, reaches: string[], reach?: string, unread?: true } | "none"} */
export const namesNote = (r) => (r?.ok === true && r.names && Array.isArray(r.reaches)
  ? { names: r.names, reaches: r.reaches, ...(["rig", "slice", "mission", "project"].includes(r.reach) ? { reach: r.reach } : {}), ...(r.unread === true ? { unread: true } : {}) } : "none");
/** Why this card's answer can only be saved for this question, once its names are read and name no reach: Decide then saves it one-time
 *  (recordFromAnswer), so the card says so rather than "Agents follow this from now on". null while the read is out, or when a reach is
 *  shown. */
export function onceWhy(i, notes) {
  const got = notes?.get?.(`dnames:${keyOf(i)}`);
  if (got === undefined || (got && typeof got.then === "function") || reachOf(i, notes)) return null;
  if (got === "noarea") return ONCE_WORDS.noArea;
  return got === "none" || got?.unread ? ONCE_WORDS.unread : ONCE_WORDS.unnamed;
}
export const ONCE_WORDS = Object.freeze({
  saved: "Saved for this answer only",
  noArea: "this question isn't tied to a project or mission, so there's nowhere for agents to follow it",
  unread: "where it would apply couldn't be read just now",
  unnamed: "Studio can't name where it would apply",
});
const REACH_WORDS = { slice: (/** @type {string} */ x) => `Only ${x}`, mission: (/** @type {string} */ x) => `All of ${x}`, project: (/** @type {string} */ x) => `All of ${x}`,
  rig: (/** @type {string} */ x) => `all of the ${x} rig's work` };
/** What Decide will save, above it: a switch, "Agents follow this from now on" (with "Applies to: <name> · Change" when on, whose Change
 *  opens the levels in place, then Done), and the line it saves under, "Saves to Decisions as “<title>” · Rename". Rename edits it in place
 *  with Save and Cancel (Enter saves, Esc cancels and puts the title back). The three loose lines under the buttons read weak,
 *  and an Edit had no way out. */
export const DSAVE_WORDS = Object.freeze({ follow: "Agents follow this from now on", savesAs: "Saves to Decisions as", rename: "Rename",
  title: "Decision title", save: "Save", cancel: "Cancel" });
function decisionBits(i, notes, ch) {
  const d = i.contextRepair ? null : decisionOf(i, notes, ch); if (!d) return nothing;
  const k = keyOf(i), editing = notes.get(`dedit:${k}`) === true, once = onceWhy(i, notes), standing = d.kind === "standing" && !once, r = standing ? d.reach : null;
  const reachOpen = r && notes.get(`dreachopen:${k}`) === true;
  const reach = !r ? nothing : reachOpen
    ? html`<fieldset class="dreach"><legend class="sub">Applies to</legend>${r.levels.map((l) => html`<label class="dkind"><input type="radio" name=${`dreach-${k}`} data-dreach=${k} value=${l} .checked=${live(r.level === l)}><span>${REACH_WORDS[l](r.names[l])}</span></label>`)}
        <button class="or-link" type="button" data-dreachdone=${k}>Done</button></fieldset>`
    : r.level === "rig" ? html`<p class="sub" data-dapplies=${k}>Applies to: ${REACH_WORDS.rig(r.names.rig)}</p>`   // nothing to choose: no Change
    : html`<p class="sub" data-dapplies=${k}>Applies to: ${r.names[r.level]} · <button class="or-link" type="button" data-dreachopen=${k}>Change</button></p>`;
  // With no reach to save under, the switch is off and can't be turned on, and the line under it says why: Decide saves this answer only.
  return html`<div class="dsave"><label class="dkind dswitch"><input type="checkbox" role="switch" data-dkind=${k} .checked=${live(standing)} ?disabled=${!!once}><span>${DSAVE_WORDS.follow}</span></label>${
    once ? html`<p class="sub" data-donce=${k}>${ONCE_WORDS.saved}: ${once}.</p>` : standing ? reach : nothing}${editing
    ? html`<div class="dedit"><label class="own"><span class="sub">${DSAVE_WORDS.title}</span><input type="text" data-keep=${k} data-dtitle=${k} maxlength="120" .value=${live(String(notes.get(`dtitle:${k}`) ?? d.title ?? d.shown ?? ""))}></label><button class="btn sec sm" type="button" data-dsave=${k}>${DSAVE_WORDS.save}</button><button class="btn ghost sm" type="button" data-dcancel=${k}>${DSAVE_WORDS.cancel}</button></div>`
    : html`<p class="sub dname"><span>${DSAVE_WORDS.savesAs}</span><span class="dq">“<span data-dshown=${k} .textContent=${d.shown}></span>”</span><span aria-hidden="true">·</span><button class="or-link" type="button" data-dedit=${k}>${DSAVE_WORDS.rename}</button></p>`}</div>`;
}

/** The one-tap recommended answer: a single question with a recommended option, answerable here, not parked. null otherwise. */
// Core puts a request to link this machine into another Studio here as a human gate (evidenceRef
// 'pair-request:<id>'). An answer here either approves the link without the confirm (an operator agent reads it and runs 'rig host
// approve') or, with no agent reading answers, grants nothing. Neither is right, so the card has no answer of its own: one
// action, the link request page (/agents/add-machine), where the confirm says what the other Studio could do. Don't add an answer back.
export const linkRequestOf = (i) => typeof i?.evidence === "string" && i.evidence.startsWith("pair-request:");
// The lead names a finished request in its ask by its whole id ("Request: qitem-…"), the link between the two. A
// card never shows that id raw: it shows the request's TITLE, linked to it in Work; "a request" while the title can't be read.
export const REQUEST_ID = /qitem-[A-Za-z0-9][\w-]{6,160}/g;
/** The request ids an ask's text names, at most 5, in order. @param {string} text */
export const requestIdsIn = (text) => [...new Set(String(text ?? "").match(REQUEST_ID) ?? [])].slice(0, 5);
/** The text with each named request as a Markdown link: its title (brackets escaped) or "a request". A remote machine's item has no page
 *  here (Work is home's), so there it reads only "a request". @param {string} text @param {Map<string, string>} titles
 *  @param {(id: string) => string} hrefOf @param {boolean} [here] */
export function withRequestLinks(text, titles, hrefOf, here = true) {
  return String(text ?? "").replace(REQUEST_ID, (id) => {
    const t = String(titles.get(id) ?? "").replace(/[\\[\]]/g, "\\$&").trim() || "a request";
    return here ? `[${t}](${hrefOf(id)})` : t;
  });
}
/** One line of plain preview without raw request ids. @param {string} line */
export const previewWithoutIds = (line) => String(line ?? "").replace(REQUEST_ID, "a request");
/** The closed card's one line: the item's text, plain and without raw ids, skipping a start that only repeats the card's title (and the
 *  separator after it). Nothing left: no line at all. @param {string} text @param {string | null | undefined} title */
export function cardPreview(text, title) {
  const lines = String(text ?? "").split("\n").map((l) => plainPreview(previewWithoutIds(l))).filter(Boolean);
  const t = plainPreview(title ?? "").toLowerCase();
  if (t && lines.length) {
    const first = lines[0];
    if (first.toLowerCase().startsWith(t) && !/^[\p{L}\p{N}]/u.test(first.slice(t.length))) {
      const rest = first.slice(t.length).replace(/^[\s:.,;!?\u2013\u2014-]+/, "");
      if (rest) lines[0] = rest; else lines.shift();
    }
  }
  return lines[0] ?? "";
}
/** A closed card's options: EVERY option of its one
 *  question, recommended first. Pressing one opens the card with it chosen, so the whole text is in front of the person before Decide;
 *  nothing is answered from a closed card (a closed card's one-tap recommendation answered unread, and an option without a recommendation
 *  didn't show at all). [] when the card can't be answered here (recOf's rules). */
export function pickOptionsOf(i, data, layer = "") {
  const qs = i?.ask?.questions, one = Array.isArray(qs) && qs.length === 1 ? qs[0] : null;
  if (!one || !Array.isArray(one.options) || !one.options.length || !answerableHere(i, data, layer)) return [];
  return [...one.options.filter((o) => o.recommended), ...one.options.filter((o) => !o.recommended)].map((o) => ({ q: one.id, o: o.id, label: o.label, recommended: !!o.recommended }));
}
/** One rule for "this card can be answered here", used by the closed card's options, the open card and A (
 *  they had drifted, so an open card already recorded still offered options and A sent the recommendation): not a link request, the viewer
 *  can answer, not read-only, not decided (the History layer, or closed with an answer), not answered (recorded, or every question has an
 *  answer), not parked on an agent, not at a terminal prompt, a current revision, and not an update. */
/** Who asked, as the card says it: an agent by its name, never its address (not "from dev-build@starter"). A kernel
 *  seat by its KERNEL-WORDS name ("your Operator", "your Advisor"); any other agent by its seat's short name (dev-build); a person or
 *  anything else in Studio's usual words. @param {any} from */
// OpenRig's own asks (a context repair) come from its own sender address: the card says "from OpenRig", never "from daemon".
// machine: the card's own "· on <machine>": a two-part sender there is that machine's own agent, never "your", by its bare kernel name.
/** OpenRig's own sender address (Core's OPENRIG_SENDER; the server's items.mjs names it too). */
const OPENRIG_SENDER = "daemon@kernel";
export const fromWords = (from, named = null, machine = "") => from?.address === OPENRIG_SENDER ? "OpenRig" : fromWordsOf(from, named, machine);
const fromWordsOf = (from, named = null, machine = "") => { const a = (from?.kind === "agent" || from?.kind === "unknown") && typeof from.address === "string" ? from.address : "";
  // Two askers on the page with one short name read apart, as Live names them: a live seat ("agent") or, as Core sends
  // another machine's sender, "unknown" with an address; a two- or three-part address alike.
  const apart = named && partyAddress(from) ? named(partyAddress(from)) : "";
  if (apart && apart.includes(" · ")) return apart;
  if (machine && a && /^[^\s@]+@[^\s@]+$/.test(a) && kernelNameOf(a)) return /** @type {string} */ (kernelNameOf(a));
  return a && /^[^\s@]+@[^\s@]+(@[^\s@]+)?$/.test(a) ? seatWords(a) : whoWords(from); };
/** An agent's seat in the person's words: a kernel member as people know it (names.mjs kernelRole: "your Operator" for this computer's
 *  own, "Operator · <its location>" for another computer's, never "your"), else its short name. @param {string} address */
export const seatWords = (address) => kernelRole(address) ?? String(address).split("@")[0];
/** A To-do (no questions, not an update) that can be answered here gets a one-click Done. @param {any} i @param {any} data */
const todoDone = (i, data, layer = "") => !i?.update && kindKey(i) === "todo" && answerableHere(i, data, layer);
/** "Already done": any other card that can be answered here, its work done another way. One press beside Later, held with Undo, then the
 *  words "Already done." go to the asker as the answer. Not a To-do (its Done means it), nor a permission prompt (it takes a pick) or a
 *  link request. @param {any} i @param {any} data */
const alreadyDoneHere = (i, data, layer = "") => !i?.update && !todoDone(i, data, layer) && !i?.permission && !linkRequestOf(i) && answerableHere(i, data, layer);
/** A step: a question its asker filed with an option of id "done". Each is one line on the card, ticked Done on its own; the card stays,
 *  partly done, until every step is (or Already done settles the rest). @param {any} q */
export const isStep = (q) => Array.isArray(q?.options) && q.options.some((/** @type {any} */ o) => o?.id === "done");
const stepsOf = (/** @type {any} */ i) => (i?.ask?.questions ?? []).filter(isStep);
/** Every question a step: no Decide and no words box, each step answers itself. @param {any} i */
const stepsOnly = (i) => { const qs = i?.ask?.questions ?? []; return qs.length > 0 && qs.every(isStep); };
/** Steps this page ticked since the last read: "<card key>\n<question id>". */
const ticked = new Set();
/** A step's other option (Not yet) Core confirmed, by "<item key>\n<question>": shown at once, before the next read carries it. */
const stepAnswered = new Map();
/** A step ticked: Core holds its "done", or, while Core holds no answer for it (a read without answers), this page sent it since the read.
 *  An answer Core holds wins over the page's own mark (CodeRabbit on #5538). @param {any} i @param {string} q */
const stepDone = (i, q) => { const a = i?.ask?.answers?.[q]; return a != null ? a === "done" : ticked.has(`${keyOf(i)}\n${q}`); };
/** One card's step sends, one after another: two held steps can come due together, and their answers must land and be read in order
 *  (an older partial answer never replaces the closed receipt of a newer one; CodeRabbit on #5538). @type {Map<string, Promise<unknown>>} */
const turns = new Map();
/** Runs send() after the card's earlier step sends have settled. @param {string} k @param {() => unknown} send */
const inTurn = (k, send) => { const next = (turns.get(k) ?? Promise.resolve()).then(() => send(), () => send()); turns.set(k, next); return next; };
/** A held step's key: one hold per step, so two steps can be held at once. */
const stepHold = (/** @type {string} */ k, /** @type {string} */ q) => `${k}\nstep:${q}`;
/** One step's line: Done once ticked (or the answer Core holds for it), "Marking done in 5 s · Undo" while held, else its Done button.
 *  @param {any} i @param {any} q */
function stepLine(i, q) {
  return html`<div class="nd-step row" data-step-line=${q.id}>${stepMark(i, q)}<span class="nd-step-q">${q.question}</span></div>`;
}
/** A step's mark or controls, on its line and as a closed card's quick row when the card is that one step: there its Done is the step's
 *  own, held with Undo, never a pick sent at once (CodeRabbit on #5538). @param {any} i @param {any} q */
function stepMark(i, q) {
  const k = keyOf(i), hk = stepHold(k, q.id), held = holds.get(hk), got = i.ask?.answers?.[q.id] ?? stepAnswered.get(`${k}\n${q.id}`);
  return stepDone(i, q.id) ? html`<span class="chip ok">${NWORDS.done}</span>`
    : got != null ? html`<span class="chip">${q.options.find((/** @type {any} */ o) => o.id === got)?.label ?? NWORDS.answered}</span>`
    : held ? html`<span role="status" data-step-held=${q.id} data-answering=${hk} .textContent=${ANSWER_WORDS.marking(secondsLeft(held))}></span> <button class="or-link" type="button" data-undo=${hk}>${ANSWER_WORDS.undo}</button>`
    : html`<button class="btn sec sm" type="button" data-step=${k} data-q=${q.id}>${NWORDS.done}</button>${
      // The step's other options (its asker's Not yet), each sent as this step's answer at once (CodeRabbit on #5538).
      q.options.filter((/** @type {any} */ o) => o.id !== "done").map((/** @type {any} */ o) => html` <button class="or-link" type="button" data-step-opt=${k} data-q=${q.id} data-o=${o.id}>${o.label}</button>`)}`;
}
export const answerableHere = (i, data, layer = "") => {
  const qs = i?.ask?.questions;
  const decided = layer === "decided" || i?.open === false && !!(i.ask?.recorded || i.ask?.answers);
  const answered = !!i?.ask?.recorded || Array.isArray(qs) && !!qs.length && qs.every((q) => !!i.ask?.answers?.[q.id]);
  return !linkRequestOf(i) && data?.canAnswer === true && !i?.readOnly && !decided && !answered
    && !i?.parked && !i?.inTerminal && !!i?.revision && i?.ask?.intent !== "update";
};
/** An open card answers in one press when it can be answered here, asks one question with options,
 *  and isn't a seat's permission prompt (that one already answers on a press): its options press to answer, recommended first, each held with
 *  Undo as the A key's is; its own words, the standing switch, Decide and Decline fold under "More ways to answer". Several
 *  questions, words only, updates and the rest keep the whole form. @param {any} i @param {any} data */
export const onePressOf = (i, data, layer = "") => { const qs = i?.ask?.questions;
  return answerableHere(i, data, layer) && !isPromptPick(i) && !i?.contextRepair && !stepsOnly(i) && Array.isArray(qs) && qs.length === 1 && Array.isArray(qs[0]?.options) && qs[0].options.length > 0; };
/** A permission prompt answers on its pick and can't carry words beside it. */
export const PICK_WORDS = Object.freeze({ prompt: "Your words can't go with this choice. Press Decide to send them on their own, or clear them to choose.",
  done: "Your words can't go with Done. Press Decide to send them, or clear them first." });
export const MORE_WORDS = Object.freeze({ fold: "More ways to answer", words: "Goes with your words", standing: "Agents follow this from now on" });
/** The line for what a press carries, or "". @param {{ words: boolean, standing: boolean } | undefined} w */
const carriesLine = (w) => [w?.words ? MORE_WORDS.words : "", w?.standing ? MORE_WORDS.standing : ""].filter(Boolean).join(" · ");
export function recOf(i, data, layer = "") {
  const qs = i?.ask?.questions, one = Array.isArray(qs) && qs.length === 1 ? qs[0] : null, rec = one ? one.options?.find((o) => o.recommended) : null;
  return rec && answerableHere(i, data, layer) ? { q: one.id, o: rec.id, label: rec.label } : null;
}
/** Team recovery: a condition, not an ask (a sign-in, a stopped agent with work open, or an agent waiting at a
 *  prompt in its terminal: Answer in its terminal). It names who can't work and why, with the one action; it has no
 *  Answer, Later or Hide, because it clears itself when the cause clears and then reads "Cleared · <when>" in History.
 *  @param {any} i */
function recoveryCard(i) {
  const a = i.action && typeof i.action.href === "string" ? i.action : null, ext = a?.external === true;
  // Every card's action is the kit's small button (the main one orange), never bare bold text beside a framed Later.
  const go = a ? html`<a class="or-btn small primary" data-recovery-go href=${a.href} target=${ext ? "_blank" : nothing} rel=${ext ? "noopener" : nothing}>${a.label}${ext ? " ↗" : ""}</a>` : nothing;
  const cleared = i.layer === "decided" && i.clearedAt;
  return html`<article class="ask-card" data-recovery=${i.kind} data-still=${`recovery:${i.id}`}><div class="hd"><div style="min-width:0"><div class="meta"><span class="chip ${cleared ? "" : "hot"}">${
    cleared ? `${i.dismissed ? RECOVERY_WORDS.dismissed : RECOVERY_WORDS.cleared} · ${sinceClock(i.clearedAt)}` : RECOVERY_WORDS[i.kind === "signin" || i.kind === "prompt" ? i.kind : "stopped"]}</span>${
    i.where ? html`<span class="sub" style="display:inline">${i.where}</span>` : nothing}</div><b class="ttl"><span>${i.title ?? ""}${typeof i.command === "string" && i.command ? html` <code>${i.command}</code>` : typeof i.program === "string" && i.program ? html` <code>${i.program}</code> command` : nothing}</span></b>${
    !cleared && i.note ? html`<span class="sub">${i.note}</span>` : nothing}${
    !cleared && i.at ? html`<span class="sub">${RECOVERY_WORDS.since(sinceClock(i.at))}</span>` : nothing}</div><span class="qa">${cleared ? nothing : html`${go}<button class="or-btn small" type="button" data-dismiss-recovery=${i.id}>${RECOVERY_WORDS.dismiss}</button>`}</span></div></article>`;
}
/** A seat's own permission prompt asked in the person's conversation (Core's answer route on the card): its options answer it directly. @param {any} i */
export const isPromptPick = (i) => !!i?.permission && i.askedIn === "conversation";
/** A team's question in the person's own conversation. Its Terminal tab, for one with no answer here (a seat's permission
 *  prompt sent there: answered in the conversation or at the prompt), or null. @param {any} i @param {any} ctx */
const terminalHref = (i, ctx) => (i?.inTerminal && !i.machine && typeof (i.asker ?? i.from)?.address === "string" && (i.asker ?? i.from).address ? ctx.href({ agent: (i.asker ?? i.from).address, tab: "term" }) : "");
/** Such a prompt's question and options as words (no form: it isn't answered here), then Answer in its terminal →. A permission prompt's
 *  title already asks it ("<agent> asks to run: <command>"), so only its options follow. */
// A permission prompt Studio can't answer shows no option text: "Allow once · Deny" as words read like buttons that aren't there; its terminal has them.
const inTerminalHtml = (i, ctx) => html`${i.permission ? nothing : (i.ask?.questions ?? []).map((q) => html`<span class="lab">${q.question}</span><p class="sub">${q.options.map((o) => o.label).join(" · ")}</p>`)}${
  terminalHref(i, ctx) ? html`<p><a class="lnk" data-answer-there href=${terminalHref(i, ctx)}>${NWORDS.answerThere}</a></p>` : nothing}`;
/** Where and when it was answered, once it's history: "You answered in your conversation with <asker> · <when>" with the words, or "You
 *  answered: <words> · <when>". */
const conversationAnswerHtml = (i, named = pageNamed) => { const a = i.answeredIn;
  return html`<section aria-label="Recorded answer"><span class="lab">Answered</span><p class="sub" data-answered-in>${conversationAnsweredLine(i, a.at ? ago(a.at) : "", named)}</p>${
    a.place !== "studio" && a.answeredAs !== "relayed" && a.answeredAs !== "agent" && a.words ? html`<div class="nd-words">${a.words}</div>` : nothing}</section>`; };
/** A second answer to a question already answered in the other place (Core's 409): said, with the words given there; never a failure. What
 *  the person wrote here, when it differs, stays readable with Copy (it wasn't sent). */
const elsewhereCard = (n) => html`<article class="ask-card" data-answered-elsewhere><div class="hd"><div><div class="meta"><span class="chip ok">Answered</span></div><b>${n.title ?? "(no summary)"}</b><p class="sub" role="status">${
  NWORDS.already(NWORDS.place(n.place, n.asker), n.at ? ago(n.at) : "")}</p>${n.words ? html`<div class="nd-words">${n.words}</div>` : nothing}${
  n.typed && n.typed !== n.words ? html`<blockquote class="nd-unsent">${n.typed}</blockquote><button class="or-link" type="button" data-copy=${n.typed}>${NWORDS.copyAnswer}</button>` : nothing}${wordsOffHtml(n.wordsOff)}</div></div></article>`;
export const RECOVERY_WORDS = Object.freeze({ signin: "Sign-in", stopped: "Stopped", prompt: "At a prompt", cleared: "Cleared", since: (/** @type {string} */ t) => `Since ${t}`,
  // A card nobody can act on (an agent idle at its normal prompt, still reported as waiting) is dismissed, for everyone, until
  // its cause changes.
  dismiss: "Dismiss", dismissed: "Dismissed" });
/** A pick that reached a seat's permission prompt after it ended: said, with its terminal as the way that may still work. @param {any} n @param {any} ctx */
const endedLine = (n, ctx) => html`<p class="warn" role="status" data-prompt-ended>${NWORDS.ended(n.agent ?? "the agent")} ${n.terminalOf
  ? html`<a class="lnk" href=${ctx.href({ agent: n.terminalOf, tab: "term" })} data-answer-there>${NWORDS.endedLink}</a>` : NWORDS.endedLink.replace(/ →$/, ".")}</p>`;
/** Nobody chosen: the team's list, with the people to pick from to put one person's own first (the shell's own [data-person] choice, as
 *  the account menu's Viewing as). @param {any} d */
export const everyoneTpl = (d) => (!d?.everyone ? nothing : html`<div class="nd-everyone" data-needs-everyone><span>${NWORDS.everyoneLine}</span>
  <details class="or-menu nd-pick"><summary class="or-btn small">${NWORDS.pickName} ▾</summary><div class="or-menu-panel" role="menu">${
    (Array.isArray(d.people) ? d.people : []).map((/** @type {any} */ p, /** @type {number} */ _n, /** @type {any[]} */ all) => html`<button role="menuitem" type="button" data-person=${p.id}>${p.name}${
      // Two people of one name read apart, as in the account menu (personSub: their id where names collide).
      personSub(p, all, { ids: true }) ? html` <span class="muted">· ${personSub(p, all, { ids: true })}</span>` : nothing}</button>`)}</div></details></div>`);
/** Whether the person was emailed about this card (the network mailed its owner; needs-notify.mjs). Nothing while it's being sent. */
export const mailLine = (/** @type {any} */ i) => i?.mail?.state === "emailed" ? html`<p class="muted" data-mailed>${NWORDS.mailed(hhmm(i.mail.at))}</p>`
  : i?.mail?.state === "couldnt" ? html`<p class="warn" role="status" data-mail-failed>${NWORDS.mailFailed}</p>` : nothing;
/** A card with ONE action of its own (i.action { label, href, external?, page? }, as a network's own card says it: "Connect a chat"): from whoever it speaks for,
 *  its words, its action and Later; no answer box, Done, Ask or Decline, since there's nothing to answer or refuse. Once closed (History),
 *  its closing words (i.closedLine), never "an answer was recorded". @param {any} i @param {any} r @param {any} data @param {any} named */
function actionCard(i, r, data, named = null, n = null) {
  // external: another site, in a new tab. page: a page of this site outside Studio (the network's own pages), loaded whole: the shell routes
  // a plain same-site link inside Studio, where that page isn't a place.
  const a = typeof i.action?.href === "string" && typeof i.action?.label === "string" ? i.action : null, ext = a?.external === true, page = !ext && a?.page === true;
  const closed = r.layer === "decided" || i.open === false;
  const canAct = data.canWrite !== false && !i.readOnly && !closed;
  const from = i.asker ?? i.from, w = fromWords(from, named);
  const go = a && !closed ? html`<a class="or-btn small primary" data-card-action href=${a.href} target=${ext ? "_blank" : page ? "_self" : nothing} rel=${ext ? "noopener" : nothing}>${a.label}${ext ? " ↗" : ""}</a>` : nothing;
  const later = !canAct ? nothing : r.layer === "later" ? html`<button class="or-btn small" type="button" data-layer="current" data-id=${keyOf(i)}>Bring back</button>`
    : r.layer === "current" ? html`<button class="or-btn small" type="button" data-layer="later" data-id=${keyOf(i)}>Later</button>` : nothing;
  const text = i.ask?.detail || i.body || "";
  // The same triage target as every card (arrow keys, L for Later, the selected card undimmed); it opens no answer controls.
  const open = r.open === keyOf(i);
  // A refused Later or Bring back (the layer write's { ok: false, why }) is said on the card, as on any card.
  const refused = n?.outcome === "refused" && typeof n.why === "string" && n.why ? html`<p class="warn" role="status" data-refused>${n.why}</p>` : nothing;
  return html`<article class="ask-card${open ? " open" : ""}" data-action-card=${keyOf(i)}><div class="hd" data-open=${keyOf(i)} role="button" tabindex="0" aria-expanded=${String(open)} aria-label="${open ? "Hide" : "Show"} the details of ${i.title ?? "this item"}"><div style="min-width:0"><div class="meta"><span class="chip ${closed ? "ok" : ""}">${closed ? NWORDS.done : kindOf(i)}</span><span class="sub" style="display:inline">from ${
    w.includes(" · ") ? html`<span title=${partyAddress(from)}>${w}</span>` : w}${!closed && isNew(i) ? html` <span class="nd-new">${NWORDS.newWord}</span>` : nothing}</span></div><b class="ttl"><span>${i.title ?? ""}</span></b>${
    closed ? (typeof i.closedLine === "string" && i.closedLine ? html`<p class="sub" data-closed-line>${i.closedLine}</p>` : nothing) : text ? html`<p class="sub" data-action-text>${text}</p>` : nothing}${refused}</div><span class="qa">${go}${later}</span></div></article>`;
}
/** Whether an item is drawn by the action card: a usable action (a non-empty href and label) on an item with nothing to answer, by what the
 *  item is (no questions, no decision, no decision revision), never by whether it can still be answered, so a closed question keeps its
 *  recorded answer. Anything else, a malformed action included, is drawn as on any card. @param {any} i */
export const isActionCard = (i) => typeof i?.action?.href === "string" && i.action.href.trim() !== "" && typeof i.action.label === "string" && i.action.label.trim() !== ""
  && !(i.ask?.questions?.length) && i.ask?.intent !== "decision" && !i.revision;
function itemCard(i, r, ctx, data, { chosen, notes, named = null }, rendered = null, evidenceHtml = "") {
  if (i.recovery) return recoveryCard(i);
  if (isActionCard(i)) return actionCard(i, r, data, named, notes.get(keyOf(i)) ?? null);
  const open = r.open === keyOf(i);
  const n = notes.get(keyOf(i));
  const qsList = i.ask?.questions ?? null;
  const ch = chosen.get(keyOf(i)) ?? {};
  const decided = r.layer === "decided" || i.open === false && !!(i.ask?.recorded || i.ask?.answers);
  const canAct = data.canWrite !== false && !i.readOnly && !decided;
  const canAnswer = data.canAnswer === true && !i.readOnly && !decided;
  if (n?.outcome === "recorded" || n?.outcome === "already") return decidedCard(n, i.title, ctx);
  if (n?.outcome === "elsewhere" && !decided) return elsewhereCard(n);   // in History, its card says how it was answered
  const picks = pickOptionsOf(i, data, r.layer);
  const oneStep = picks.length && isStep(i.ask.questions[0]) ? i.ask.questions[0] : null;
  const there = !decided ? terminalHref(i, ctx) : "";
  const link = linkRequestOf(i) && !decided;
  const linkHref = link && !i.machine ? ctx.href({ agent: "add-machine" }) : "";
  const quick = open || (!canAct && !canAnswer && !linkHref && !there) ? nothing : html`<span class="qa">${linkHref ? html`<a class="btn sec sm" href=${linkHref} data-link-request>Open the link request</a>` : nothing}${
    there ? html`<a class="btn sec sm" href=${there} data-answer-there>${NWORDS.answerThere}</a>` : nothing}${oneStep ? stepMark(i, oneStep) : picks.map((p) => html`<button class="btn sec sm" type="button" data-pick=${keyOf(i)} data-q=${p.q} data-o=${p.o} >${p.label}${p.recommended ? html` <span class="rec">Recommended</span>` : nothing}</button>`)}${
    todoDone(i, data, r.layer) ? html`<button class="btn sec sm" type="button" data-done=${keyOf(i)}>${NWORDS.done}</button>` : nothing}${
    !picks.length && canAnswer && i.ask && !i.update && !i.permission && !there && !linkHref && !todoDone(i, data, r.layer) ? html`<button class="btn sec sm" type="button" data-answer-open=${keyOf(i)}>${NWORDS.answerOpen}</button>` : nothing}${
    canAct && alreadyDoneHere(i, data, r.layer) && !holds.has(keyOf(i)) ? html`<button class="or-btn small" type="button" data-already=${keyOf(i)}>${NWORDS.alreadyDone}</button>` : nothing}${
    !canAct ? nothing : i.update ? updateButtons(i, "sm") : r.layer === "later" || r.layer === "withdrawn" ? html`<button class="or-btn small" type="button" data-layer="current" data-id=${keyOf(i)}>Bring back</button>` : html`<button class="or-btn small" type="button" data-layer="later" data-id=${keyOf(i)}>Later</button>`}</span>`;
  const from = i.asker ?? i.from;
  // A network item's card says where the ask came from ("from <agent> via the network", else "from the network"), in
  // place of the connector's own seat.
  // A decision made for someone else says whose it was on the card itself, not only once
  // opened ("Nov 20 · from Host operators · for Ada"); the opened card keeps "For Ada · answered by you (in Slack)".
  // The kind, the ref chip with one-click copy (the kit's .or-ref and copy.mjs), who asked, the workstream
  // (a link that opens Needs you filtered to it), when, "new" within a day, and the priority the asker set when it isn't routine.
  const ref = i.reference?.ref;
  const wsHref = i.stream && r.stream !== i.workstream ? needsHref(ctx, { stream: i.workstream, layer: r.layer }) : "";
  const streamLink = wsHref ? html` · <a class="nd-stream" href=${wsHref}>${i.stream.name}</a>` : i.stream && r.stream !== i.workstream ? ` · ${i.stream.name}` : nothing;
  const urgent = NWORDS.urgent[/** @type {"urgent"|"critical"} */ (i.urgency)];
  const meta = html`<div class="meta"><span class="chip ${i.declined ? "" : decided ? "ok" : kindOf(i) === "Decide" ? "hot" : ""}">${i.declined ? NWORDS.declined : decided ? NWORDS.answered : kindOf(i)}</span>${
    !decided && stepsOf(i).length ? html`<span class="sub nd-steps" style="display:inline" data-steps-done>${NWORDS.stepsDone(stepsOf(i).filter((/** @type {any} */ q) => stepDone(i, q.id)).length, stepsOf(i).length)}</span>` : nothing}${i.for ? html`<span class="chip nd-for" data-for=${i.for.id}>${NWORDS.forName(i.for.name)}</span>` : nothing}${
    ref ? html`<button class="or-ref" type="button" data-copy=${cardLink(ctx, i, r.layer)} data-copy-said=${NWORDS.copied} title=${NWORDS.copy} aria-label=${NWORDS.copy}>${ref} ${trusted(icon("copy", { size: 11 }))}</button>` : nothing}<span class="sub" style="display:inline">${decided && (i.answeredIn?.at ?? i.ask?.recorded?.at) ? `${when(i.answeredIn?.at ?? i.ask.recorded.at)} · ` : ""}${i.network ? html`${netFromWords(i.network).replace(/^From /, "from ")}${addressAfter("to" in i.network ? i.network.toAddress : i.network.fromAddress)}` : html`from ${((w) => (w.includes(" · ") ? html`<span title=${partyAddress(from)}>${w}</span>` : w))(fromWords(from, named, i.machine ? String(i.machine) : ""))}`}${i.askedIn === "conversation" && !i.for ? ` · ${NWORDS.forYou}` : ""}${i.machine ? ` · on ${i.machineName ?? i.machine}${i.asOf && Number.isFinite(Date.parse(i.asOf)) ? ` · as of ${hhmm(i.asOf)}` : ""}` : ""}${streamLink}${decided && i.answeredFor ? ` · ${recordedAnswerAttribution(i, named)}` : ""}${!decided ? cardTimes(i) : ""}${
    !decided && isNew(i) ? html` <span class="nd-new">${NWORDS.newWord}</span>` : nothing}${!decided && urgent ? html` <span class="nd-urgent">· ${urgent}</span>` : nothing}</span>${i.withdrawnBy ? html`<span class="chip">Withdrawn by ${nameIn(i.withdrawnBy, named, whoWords(i.withdrawnBy))}</span>` : nothing}${tourChip(i)}${
    i.declined?.reason ? html`<span class="sub nd-why" data-declined-why>${NWORDS.declinedWhy(i.declined.reason)}</span>` : nothing}</div>`;
  // A permission prompt's text is Core's brief to the agent relaying it ("Ask your person … rig seat decide-permission …"): the person sees
  // only "<agent> asks to run: <command>", what it holds up, and the actions.
  const personText = i.permission ? "" : i.ask?.detail || i.body || "";
  const preview = cardPreview(personText, i.title);
  const head = html`<div class="hd" data-open=${keyOf(i)} role="button" tabindex="0" aria-expanded=${String(open)} aria-label="${open ? "Hide" : "Show"} the details of ${i.reference?.ref ?? i.title ?? "this item"}"><div style="min-width:0">${meta}<b class="ttl"><span class="chev" aria-hidden="true"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M6 3.5 10.5 8 6 12.5"/></svg></span><span>${i.permission ? html`${i.permission.lead} <code>${i.permission.command}</code>` : i.title ?? "(no summary)"}</span></b>${
    i.askedIn === "conversation" ? html`<span class="sub" data-asked-in>${NWORDS.askedIn(agentName(from, named))}</span>` : nothing}${
    open || !preview ? nothing : html`<span class="prevw">${preview}</span>`}${open ? nothing : pathLine(i.path, false, named)}${tagline(i, ctx, { hideStream: true, hideRef: true })}${
    !open && n?.outcome === "refused" && n.why ? html`<p class="warn" role="status" data-refused>${n.why}</p>` : nothing}</div>${quick}</div>`;
  // A held answer (an open card's A) says so on any draw of its card, open or closed, with Undo, until it sends.
  const held = holds.get(keyOf(i)), sending = !held && sendingNow.has(keyOf(i)), locked = !!held || sending;
  const heldRow = held ? html`<div class="nd-quick" data-held=${keyOf(i)}><span role="status" data-answering=${keyOf(i)} .textContent=${ANSWER_WORDS.answering(secondsLeft(held))}></span> <button class="or-link" type="button" data-undo=${keyOf(i)}>${ANSWER_WORDS.undo}</button>${carriesLine(pressWith.get(keyOf(i))) ? html` <span class="nd-with" data-held-with>· ${carriesLine(pressWith.get(keyOf(i)))}.</span>` : nothing}</div>`
    : sending ? html`<div class="nd-quick" data-sending=${keyOf(i)}><span role="status">${ANSWER_WORDS.sending}</span></div>` : nothing;
  if (!open) return html`<article class="ask-card">${head}${heldRow}</article>`;
  const why = personText;
  // The text as card-parts.mjs splits it: read open (main), background folded, each option's result; else the whole text as one.
  const sp = rendered && typeof rendered === "object" && "mainText" in rendered ? /** @type {any} */ (rendered) : null;
  const mainHtml = sp ? sp.main : rendered, results = sp?.results && qsList?.length === 1 ? sp.results : null;
  const opts = qsList === null ? html`<p class="muted">This item's options can't be read. You can still answer in your own words.</p>`
    : qsList.map((q) => isStep(q) && (qsList.length > 1 || stepsOnly(i)) ? stepLine(i, q) : html`${qsList.length > 1 ? html`<span class="lab">${q.question}</span>` : nothing}<div class="opts" role="group" aria-label=${q.question ?? ""}>${q.options.map((o) => html`<button class="opt" type="button" data-opt=${keyOf(i)} data-q=${q.id} data-o=${o.id} aria-pressed=${String(ch[q.id] === o.id)}><span class="radio"></span><span><b>${o.label}</b>${o.recommended ? html`<span class="rec">Recommended</span>` : nothing}${
      results?.get(o.id) ? html`<span class="opt-res" data-opt-result>${results.get(o.id)}</span>` : nothing}</span></button>`)}</div>`);
  // One press (onePressOf): the options answer, recommended first; a press is held undoMs with Undo (the A key's hold). As one row under the
  // reading and the chat, the recommended one filled; options that carry a line on what each leads to keep
  // their full rows, since the line needs the room.
  const onePress = onePressOf(i, data, r.layer);
  const pressOrder = onePress ? [...qsList[0].options.filter((o) => o.recommended), ...qsList[0].options.filter((o) => !o.recommended)] : [];
  const rowMode = onePress && !pressOrder.some((o) => results?.get(o.id));
  const isPressed = (o) => String(!!held && pressing.get(keyOf(i)) === o.id);
  const pressBtns = rowMode ? pressOrder.map((o) => html`<button class="btn ${o.recommended ? "pri" : "sec"} nd-pressb" type="button" data-press=${keyOf(i)} data-q=${qsList[0].id} data-o=${o.id} aria-pressed=${isPressed(o)} ?disabled=${locked}>${o.label}${o.recommended ? html` <span class="rec">Recommended</span>` : nothing}</button>`) : nothing;
  const pressOpts = onePress && !rowMode ? html`<div class="opts nd-press" role="group" aria-label=${qsList[0].question ?? ""}>${pressOrder.map((o) => html`<button class="opt press" type="button" data-press=${keyOf(i)} data-q=${qsList[0].id} data-o=${o.id} aria-pressed=${isPressed(o)} ?disabled=${locked}><span><b>${o.label}</b>${o.recommended ? html`<span class="rec">Recommended</span>` : nothing}${
      results?.get(o.id) ? html`<span class="opt-res" data-opt-result>${results.get(o.id)}</span>` : nothing}</span></button>`)}</div>` : nothing;
  const ownBox = stepsOnly(i) || i.contextRepair ? nothing : html`<label class="own"><span class="sub">Or answer in your own words</span><textarea rows="1" data-keep=${keyOf(i)} data-own=${keyOf(i)} maxlength="4000" .value=${live(String(notes.get(`own:${keyOf(i)}`) ?? ""))}></textarea></label>`;
  // A parked item is an agent's row waiting on the person: it has no answer of its own here; the person replies in that agent's
  // conversation.
  const answered = !!i.ask?.recorded || !!qsList?.length && qsList.every((q) => !!i.ask?.answers?.[q.id]);
  const answerable = answerableHere(i, data, r.layer);   // the one rule, as the closed card's options and A use it
  // A seat's permission prompt answered from this card (Core takes a pick of its options, or a plain yes or no, as the person's own answer):
  // its terminal stays the other way to answer; a note reaches nobody, Decline isn't a prompt's answer (its Deny is), and a pick is this
  // action once, never a decision agents keep following.
  const promptPick = answerable && isPromptPick(i);
  // The agent that sent the card, on this machine: its terminal, one step down from the card (open or answered).
  const sender = localAgentSender(i), senderHref = sender ? ctx.href({ agent: sender.address, tab: "term" }) : "";
  const promptTerminal = promptPick && !i.machine && typeof (i.asker ?? i.from)?.address === "string" && (i.asker ?? i.from).address
    ? ctx.href({ agent: (i.asker ?? i.from).address, tab: "term" }) : "";
  const verb = kindOf(i) === "Decide" ? "Decide" : "Send";
  // A send the door refused (signed out) says so above the buttons, with Sign in; the words stay in the box.
  const note = n?.outcome === "signedout" ? html`<p class="warn" role="status" data-signed-out-note><b>${SIGNED_OUT.lead}</b> ${SIGNED_OUT.rest(verb)} <button class="btn sec sm" type="button" data-signin>${SIGNED_OUT.signIn}</button></p>`
    // A pick that reached the prompt after it ended: said, with its terminal as the way that may still work (never a silent no-op).
    : n?.outcome === "ended" ? endedLine(n, ctx)
    : n && n.outcome !== "recorded" ? html`<p class=${n.outcome === "unknown" || n.outcome === "refused" || n.outcome === "unread" ? "warn" : "muted"} role="status">${n.why ?? ""}${n.outcome === "unknown" ? html` <button class="or-link" type="button" data-check=${keyOf(i)}>Check</button>` : nothing}</p>` : nothing;
  // Words an earlier part's answer went without: kept apart from the status, which the next answer replaces, until the card closes.
  const offNote = wordsOffHtml(notes.get(`off:${keyOf(i)}`), keyOf(i));
  const long = why && isLong(sp ? sp.mainText : why), full = showAll.has(keyOf(i));
  const noNetwork = !!ctx.has && !ctx.has("network");
  // A Studio-in-Core has no `network` module, yet Core serves its agents' conversations, so
  // the thread is offered there too (the owner, else the lead); Ask checks the conversation on click and, where it can't be read, opens the
  // card's note instead, and the card stops calling it Ask. A closed card there keeps no Ask, as before.
  const askee = askeeOf(i, ctx.lead);
  // A gone asker (senderGone) has no one to ask: no thread, no Ask box, even one that was open before they left.
  const owner = i.senderGone || (noNetwork && (decided || i.open === false || (askee && notes.get(`noconv:${askee.address}`)))) ? null : askee, th = owner ? notes.get(`thread:${keyOf(i)}`) : null;
  const clipped = long && !full;
  // A context repair card answers Accept or Not now only: no Decline.
  const declineBtn = !link && canAct && canAnswer && r.layer === "current" && !i.inTerminal && !promptPick && !i.contextRepair ? html`<button class="or-act nd-withdraw" type="button" data-more=${keyOf(i)} aria-expanded="false">Decline</button>` : nothing;
  const withdrawBox = !link && canAct && canAnswer && !i.inTerminal && !promptPick && !i.contextRepair ? html`<div class="withdraw" data-wd=${keyOf(i)} ?hidden=${!notes.get(`wreason:${keyOf(i)}`)}><label><span class="sub">${withdrawWords(i, named, !!i.senderGone)}</span><input type="text" maxlength="300" data-keep=${keyOf(i)} data-reason=${keyOf(i)} value=${notes.get(`wreason:${keyOf(i)}`) ?? ""}></label><div class="row"><button class="btn sec sm" type="button" data-withdraw=${keyOf(i)}>Decline</button></div></div>` : nothing;
  const termLink = senderHref && !i.senderGone && !i.inTerminal && !promptTerminal ? html`<p class="muted nd-term" data-sender-terminal><a class="lnk" href=${senderHref}>${NWORDS.senderTerminal(agentName(from, named))}</a></p>` : nothing;
  const shownFold = foldShown(keyOf(i), notes.get(`own:${keyOf(i)}`));
  const body = html`<div class="bd">${why ? html`<div class="why${clipped ? " clip" : ""}" data-clip=${clipped ? keyOf(i) : nothing}>${typeof mainHtml === "string" ? trusted(mainHtml) : mainHtml ?? textHtml(sp ? sp.mainText : why)}</div>${
      long ? html`<button class="lnk" type="button" data-full=${keyOf(i)} aria-expanded=${String(full)} style="align-self:flex-start">${full ? "Show less" : "Show all"}</button>` : nothing}${
      sp?.background ? html`<details class="nd-bg" .open=${bgOpen.has(keyOf(i))}><summary data-bg=${keyOf(i)}><span class="bgchev" aria-hidden="true"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M6 3.5 10.5 8 6 12.5"/></svg></span>Background <span class="sub" style="display:inline">· ${sp.folded.join(", ")}</span></summary><div class="why">${typeof sp.background === "string" ? trusted(sp.background) : sp.background}</div></details>` : nothing}` : nothing}${
    evidenceHtml ? html`<div class="why evidence">${typeof evidenceHtml === "string" ? trusted(evidenceHtml) : evidenceHtml}</div>` : nothing}${
    i.senderGone?.note && !decided && i.open !== false ? html`<p class="muted" data-sender-gone>${i.senderGone.note}</p>` : nothing}${
    // A held reply whose asker couldn't be read: its words and actions stay, and the card says it couldn't check (review on #5747).
    i.heldAskerUnknown && !decided && i.open !== false ? html`<p class="muted" data-held-asker-unknown>${NWORDS.heldAskerUnknown}</p>` : nothing}${
    pathLine(i.path, true, named)}${mailLine(i)}${th?.open ? threadHtml(i, th, owner, ctx, String(notes.get(`tdraft:${keyOf(i)}`) ?? ""), notes.get("activity")?.get?.(owner.address) ?? null) : nothing}${
    decided ? html`${i.answeredIn ? conversationAnswerHtml(i, named) : recordedAnswerHtml(i, named)}${resumedHtml(i, ctx, named)}${workAtLink(i)}` : i.inTerminal ? inTerminalHtml(i, ctx) : link ? html`<p class="muted" data-link-request-note>${linkHref ? html`Accept or refuse this link on its own page, which says what the other Studio could then do on this machine. <a class="lnk" href=${linkHref} data-link-request>Open the link request →</a>`
      : `This link request is for ${i.machineName ?? i.machine}. Open ${i.machineName ?? i.machine}'s own Studio to accept or refuse it.`}</p>` : answerable ? html`${onePress ? pressOpts : html`${opts}${ownBox}`}${
      promptTerminal ? html`<p><a class="lnk" data-answer-there href=${promptTerminal}>${NWORDS.answerThere}</a></p>` : nothing}` : !canAnswer ? html`<p class="muted">${data.answerWhy ?? data.readOnlyWhy ?? "This can't be answered from here right now."}</p>` : i.parked && i.machine ? html`<p class="muted" data-parked-there>${NEXT_WORDS.parkedThere(nameIn(i.assignee, named, whoWords(i.assignee)), i.machineName ?? i.machine)} <a class="lnk" href=${seatWorkHref(i.machine, i.assignee.address, i.id)}>${NEXT_WORDS.parkedOpen}</a></p>`
      : i.parked ? html`<p class="muted" data-park-line>${PARK_WORDS.line(nameIn(i.assignee, named, whoWords(i.assignee)))} <a class="lnk" href=${ctx.href({ agent: i.assignee.address })}>${PARK_WORDS.talk(nameIn(i.assignee, named, whoWords(i.assignee)))}</a></p>` : i.ask?.intent === "update" ? html`<p class="muted">This is an update; it doesn't need an answer.</p>` : html`<p class="muted">This item can't be answered here. Ask ${nameIn(from, named, whoWords(from))} about it instead.</p>`}${
    note}${offNote}${
    // Picks and words on a card with several questions: which question the words answer. A press sends.
    answerable && notes.get(`askFor:${keyOf(i)}`) && !held ? html`<div class="row nd-wordsfor" role="group" data-words-for=${keyOf(i)}><p class="sub">${ANSWER_WORDS.wordsFor}</p>${
      openQuestions(i).map((q) => html`<button class="btn sec sm" type="button" data-decide=${keyOf(i)} data-wq=${q.id}>${q.question}</button>`)}</div>` : nothing}${
    // UX10:17: a decision's answer and question are separate. Ask reveals its note editor; a kept draft stays visible after kind changes.
    // Core takes notes only on OPEN rows; closed cards have neither the editor nor a no-network Ask button.
    !link && !decided && i.open !== false && !i.inTerminal && !promptPick && !i.readOnly && data.canAnswer === true && data.canWrite !== false
      ? html`<div data-note-box=${keyOf(i)} ?hidden=${answerable && !notes.get(`ask-open:${keyOf(i)}`) && !String(notes.get(`draft:${keyOf(i)}`) ?? "").trim()}>${
        replyBox(i, from, answered, notes.has(`draft:${keyOf(i)}`) ? notes.get(`draft:${keyOf(i)}`) : (["failed", "uncertain", "changed", "signedout"].includes(notes.get(`reply:${keyOf(i)}`)?.outcome) ? notes.get(`reply:${keyOf(i)}`).text ?? "" : ""), !!answerable, named)}</div>` : nothing}<div data-reply-status=${keyOf(i)} style="display:contents">${replyState(notes.get(`reply:${keyOf(i)}`), i.parked ? nameIn(i.assignee, named, whoWords(i.assignee)) : "")}</div>${
    // What Decide will save sits above it: it changes what Decide does, so it's read before the press, not after.
    answerable && !promptPick && !onePress && !stepsOnly(i) ? decisionBits(i, notes, ch) : nothing}<div class="row">${pressBtns}${
    // Signed out (session.mjs): the box still takes words (kept as a draft), and the button signs in instead of sending.
    answerable && !onePress && !stepsOnly(i) ? (isSignedOut() ? html`<button class="btn pri" type="button" data-signin>${SIGNED_OUT.send}</button>` : html`<button class="btn pri" type="button" data-decide=${keyOf(i)}>${verb}</button>`) : nothing}${
    todoDone(i, data, r.layer) ? html`<button class="btn sec" type="button" data-done=${keyOf(i)}>${NWORDS.done}</button>` : nothing}${
    canAct && alreadyDoneHere(i, data, r.layer) && !holds.has(keyOf(i)) ? html`<button class="btn ghost" type="button" data-already=${keyOf(i)}>${NWORDS.alreadyDone}</button>` : nothing}${
    canAct && i.update ? updateButtons(i, "") : canAct && r.layer === "current" ? html`<button class="btn ghost" type="button" data-layer="later" data-id=${keyOf(i)}>Later</button>` : nothing}${
    // Where conversations aren't set up, 'Ask … about this' opens the card's reply box, not a dead conversation.
    // Without conversations, Ask opens this card's note box (the note lands on the asking agent's row, on its
    // machine too). With conversations, another machine's agent is asked through the lead; only home's own agents are asked in the card.
    // With an owning agent, Ask opens the thread inside this card; without one it leaves for the lead's conversation, as before.
    // A context repair card: OpenRig asked it, so Ask would go to the lead, not the agent the repair is about.
    // Whoever asked has left: there's no one to ask.
    // A read-only card (a held reply's asker, who sees only the wait: CodeRabbit on #5747) has nothing to ask about.
    link || i.contextRepair || i.senderGone || i.readOnly ? nothing : owner ? (th?.open ? nothing : html`<button class="btn ghost" type="button" data-tstart=${keyOf(i)}>Ask ${agentName(owner)}</button>`)
    : (noNetwork && (decided || i.open === false)) ? nothing : html`<button class="btn ghost" type="button" data-focusreply=${noNetwork ? keyOf(i) : nothing} data-ask=${noNetwork ? nothing : keyOf(i)}>${noNetwork ? "Add a note" : `Ask ${from?.kind === "agent" && !i.machine ? agentName(from, named) : ctx.lead ? seatWords(ctx.lead) : "your lead"} about this`}</button>`}${
    // The board: Decline sits apart at the row's end, in words; it opens the reason box (a Decline tells whoever asked).
    !onePress ? declineBtn : html`<button class="or-link nd-ownwords" type="button" data-more-fold=${keyOf(i)} aria-expanded=${String(shownFold)}>${MORE_WORDS.fold}</button>`}</div>${
    onePress && !shownFold && !held && carriesLine(foldCarries(i, notes, false)) ? html`<p class="sub nd-holds" data-fold-holds=${keyOf(i)}>${carriesLine(foldCarries(i, notes, false))}</p>` : nothing}${
    !onePress ? withdrawBox : nothing}${
    canTeach(i, data, data.canWrite !== false) ? teachRow(i, notes) : nothing}${
    i.notesChange && i.assignee?.kind === "you" && data.canWrite !== false ? notesChangeRow(i, notes, ctx) : nothing}${
    // The sender's terminal: another way to answer, below the card's own (it used to sit between the reading and the answers).
    !onePress ? termLink : nothing}${
    // One press: everything else, under the row, behind "More ways to answer".
    onePress ? html`<div class="nd-more-in" data-more-in=${keyOf(i)} ?hidden=${!shownFold} ?inert=${locked}>${ownBox}${decisionBits(i, notes, locked && pressing.has(keyOf(i)) ? { [qsList[0].id]: pressing.get(keyOf(i)) } : ch)}<div class="row"><button class="btn sec" type="button" data-decide=${keyOf(i)}>${verb}</button>${declineBtn}</div>${withdrawBox}${termLink}</div>` : nothing}</div>`;
  return html`<article class=${`ask-card open${th?.open ? " nd-chatting" : ""}`}>${head}${heldRow}${body}</article>`;
}

/** Signed in again (session.mjs): an answer's or reply's "You've been signed out" note goes, and so does a question's signed-out line
 *  (its thread keeps its messages and words). Every other line stays. @param {Map<string, any>} notes */
export function signedBackIn(notes) {
  for (const [k, n] of [...notes]) {
    if (n?.outcome === "signedout") notes.delete(k);
    else if (k.startsWith("thread:") && n?.signedOut === true) notes.set(k, { ...n, status: null, warn: false, signedOut: false });
  }
}
/** A card's kept draft comes back the first time this page draws it (after a reload or a sign-in): its words into the own-words box and its
 *  options chosen. Nothing is sent. Once per card per page: after that the page's own state is the draft. */
/** keepPicks: whether a card's form shows picks (a one-press card's doesn't, so a draft's picks would go unseen with its words). */
function restoreDrafts({ notes, chosen, restored }, items, keepPicks = (/** @type {any} */ _i) => true) {
  for (const i of items ?? []) {
    const k = keyOf(i);
    if (restored.has(k)) continue;
    restored.add(k);
    if (!notes.has(`off:${k}`)) { const kept = readKept(i); if (kept.length) notes.set(`off:${k}`, kept); }
    if (!notes.has(`draft:${k}`)) { const w = readWords(i, "reply"); if (w) { notes.set(`draft:${k}`, w); notes.set(`ask-open:${k}`, true); } }
    if (!notes.has(`tdraft:${k}`)) { const w = readWords(i, "question"); if (w) notes.set(`tdraft:${k}`, w); }
    if (!notes.has(`wreason:${k}`)) { const w = readWords(i, "decline"); if (w) notes.set(`wreason:${k}`, w); }   // its box open again, as left
    if (notes.has(`own:${k}`) || chosen.has(k)) continue;
    const dr = readDraft(i); if (!dr) continue;
    if (dr.text) notes.set(`own:${k}`, dr.text);
    if (Object.keys(dr.choices).length && keepPicks(i)) chosen.set(k, dr.choices);
  }
}
let pruned = false;
/** A failed read's words: the read's own why, as the server words it. */
const whyOf = (d) => (d?.signedOut === true ? SIGNED_OUT.read : d?.why);

// The sidebar is drawn again in place when the view asks (ctx.refreshSidebar), so it keeps one render root per slot.
const roots = new WeakMap();
const rootIn = (el) => { const was = roots.get(el); if (was && was.parentNode === el) return was; const root = mount(el); roots.set(el, root); return root; };
// Later is "Saved for later" (the same layer), and Decided is History (answered cards; the last day's also show under
// Answered on Current).
const TITLES = { current: "Needs you", fyi: "FYI", later: NWORDS.later, withdrawn: NWORDS.withdrawn, decided: NWORDS.historyView };
// The filters live in the address (Back restores them, and a workstream link opens Needs you already filtered):
// kind=decide|todo|fyi, from=rig:<rig>|loc:<machine>|net, q=<words>, sort=important (Newest first is the default), new=1 (asked in 24 h).
const FILTER_KEYS = ["kind", "from", "q", "sort", "new"];
const filterOf = (/** @type {Record<string, string>} */ p) => ({ ...(KINDS.some(([k]) => k === p.kind) ? { kind: p.kind } : {}),
  ...(typeof p.from === "string" && /^(rig:|loc:)[^\s]{1,120}$|^net$/.test(p.from) ? { from: p.from } : {}), ...(typeof p.q === "string" && p.q.trim() ? { q: p.q.slice(0, 200) } : {}),
  ...(p.sort === "important" ? { sort: "important" } : {}), ...(p.new === "1" ? { new: "1" } : {}) });

export default /** @satisfies {import("../../types").Place} */ ({
  id: "needs", label: "Needs you", glyph: "needs-you", order: 20, sideButton: "Workstreams",
  parse(segments, params) {
    // /needs/GEN-0003 or /needs/qitem-…: the same as ?ref= (a Needs you item is /needs/<ref>). Nothing else nests here.
    const one = segments.length === 1 && /^(?:#?[A-Za-z]{2,4}-?\d{1,6}|qitem-[\w-]{6,160})$/.test(segments[0]) ? segments[0] : null;
    if (segments.length && !one) return null;
    if (one) params = { ...params, ref: one };
    // ?ref=REF-0001: the Press's link to one card (server/places/lib/press.mjs), found as "Go to a ref" finds it (main() below).
    return { stream: params.stream ?? "all", layer: LAYERS.includes(params.layer) ? params.layer : "current", open: params.open ?? "",
      ...(typeof params.ref === "string" && params.ref.trim() && params.ref.length <= 40 ? { ref: params.ref.trim() } : {}),
      ...(["90", "all"].includes(params.window) ? { window: params.window } : {}), ...filterOf(params) };   // Decided / Withdrawn, wider on demand
  },
  href(r = {}) { return qs({ stream: r.stream && r.stream !== "all" ? r.stream : "", layer: r.layer && r.layer !== "current" ? r.layer : "", ...filterOf(r), open: r.open, window: ["90", "all"].includes(r.window) ? r.window : "", ref: r.open ? "" : r.ref ?? "" }); },

  // "Go to a ref", the views, then the workstreams with what waits in each. The kit's tree rows.
  async sidebar(el, r, ctx, signal) {
    styles("/places/home/home.css"); styles("/places/needs/needs.css");
    const d = await load(ctx, r.layer, r.window ?? ""); if (signal.aborted) return;
    if (d?.known && !d.everyone) {
      const key = historyKey(d.viewKey ?? historyCount.key.split("\n")[0], r.layer === "decided" ? r.window ?? 14 : 14);
      if (historyCount.key !== key) {
        historyCount.n = null; historyCount.bounded = false; historyCount.since = 0;
        historyCount.scope = "history"; historyCount.key = key;
        primingHistory = null; historyRead = null;
      }
    }
    const root = rootIn(el);
    const filters = filterOf(/** @type {any} */ (r));
    const row = (/** @type {string} */ key, /** @type {unknown} */ label, /** @type {unknown} */ count, /** @type {boolean} */ cur, /** @type {any} */ target, sub = "") =>
      html`<div class="or-tree-row" data-level="0" data-key=${key}><a class="or-tree-item" href=${ctx.href({ needs: target })} aria-current=${cur ? "page" : nothing}><span class="or-tree-label">${label}${
        sub ? html` <span class="or-tree-sub">${sub}</span>` : nothing}</span>${count === "?" ? html`<span class="or-tree-count" title=${NWORDS.countUnknownWhy}><span aria-hidden="true">–</span><span class="vh">${NWORDS.countUnknownWhy}</span></span>`
          : count !== null && count !== undefined && count !== "" ? html`<span class="or-tree-count">${count}</span>` : nothing}</a></div>`;
    // Before History opens, the one quick read labels its closed-local-item count; the opened list replaces it.
    if (r.layer === "decided") noteHistory(d);
    else if (historyCount.n === null && !d.everyone && d.known) primeHistory(ctx).then((changed) => { if (changed && !signal.aborted) draw(); });
    if (repliesCount === null && !d.everyone && d.known) primeReplies(ctx).then((changed) => { if (changed && !signal.aborted) draw(); });
    const draw = () => {
      if (signal.aborted) return;
      if (d.ok === false || !d.known) { render(html`<div class="v2-side nd-side"><p class="v2-none">${whyOf(d) ?? "Not available."}</p></div>`, root); return; }
      // A view is its own list: changing view keeps the workstream (the sidebar's own choice) and clears the chips and search.
      const view = (/** @type {string} */ layer) => ({ stream: r.stream, layer });
      // Too little to filter: Current and History only, no workstreams. The everyone view has Current alone: Later, Declined and History are
      // one person's own (pick your name for them).
      if (d.everyone || fewToFilter(d, r, { ...filters, stream: r.stream })) {
        render(html`<div class="v2-side nd-side"><nav class="or-tree nd-tree" aria-label="Needs you">${
          row("current", NWORDS.current, atLeast(d.counts?.current ?? 0, incompleteOf(d)), true, view("current"))}${
          d.everyone ? nothing : row("decided", NWORDS.historyView, historyCountWords(), false, view("decided"))}</nav></div>`, root);
        return;
      }
      const streams = [...(d.workstreams ?? []).map((s) => ({ id: s.id, name: s.name, count: s.count })), ...(d.unregistered ?? []).map((s) => ({ id: s.id, name: s.id, count: s.count }))];
      const busy = streams.filter((s) => s.count > 0), quiet = streams.length - busy.length;
      // A workstream's row opens Needs you filtered to it; the chosen one's row clears it.
      const ws = (/** @type {string} */ id, /** @type {string} */ name, /** @type {unknown} */ count) => row(`ws:${id}`, name, count, r.stream === id, { layer: r.layer, stream: r.stream === id ? "all" : id });
      render(html`<div class="v2-side nd-side"><nav class="or-tree nd-tree" aria-label="Needs you"><h3 class="or-tree-head">${NWORDS.views}</h3>${
        row("current", NWORDS.current, atLeast(d.counts?.current ?? 0, incompleteOf(d)), r.layer === "current", view("current"))}${
        d.layersKnown ? html`${row("later", NWORDS.later, d.counts?.later ?? 0, r.layer === "later", view("later"))}${row("withdrawn", NWORDS.withdrawn, d.counts?.withdrawn ?? 0, r.layer === "withdrawn", view("withdrawn"))}`
          : html`<p class="v2-none">Saved for later and Declined aren't available right now.</p>`}${
        // FYI is on every Studio (a person's recent updates belong everywhere).
        row("fyi", NWORDS.fyi, d.counts?.fyi === undefined ? null : d.counts.fyi === null ? "?" : d.counts.fyi, r.layer === "fyi", view("fyi"))}${
        row("decided", NWORDS.historyView, historyCountWords(), r.layer === "decided", view("decided"))}${row("replies", NWORDS.replies, repliesCount, r.layer === "replies", view("replies"))}${
        // The heading only over something (an empty WORKSTREAMS read as broken).
        busy.length || (d.none && (busy.length || r.stream === "none")) || quiet || ctx.lead ? html`<h3 class="or-tree-head">${NWORDS.streams}</h3>` : nothing}${
        repeat(busy, (s) => s.id, (s) => ws(s.id, s.name, s.count))}${
        // "Not linked" only beside a named workstream (or while chosen): alone, on a fresh team, it groups nothing.
        d.none && (busy.length || r.stream === "none") ? ws("none", NWORDS.notLinked, d.none) : nothing}${
        quiet ? html`<p class="v2-none nd-quiet">${NWORDS.quiet(quiet)}</p>` : nothing}${
        ctx.lead ? html`<a class="nd-newws" href=${ctx.href({ agent: ctx.lead })}>+ New workstream: ask ${seatWords(ctx.lead)}…</a>` : nothing}</nav></div>`, root);
    };
    draw();
  },

  async main(el, r, ctx, signal) {
    styles("/places/home/home.css"); styles("/places/needs/needs.css");
    if (r.layer === "replies") return repliesMain(el, ctx, signal);
    let root = mount(el);
    const keptLine = carried?.layer === r.layer ? carried.line : nothing; carried = null;
    // The body stayed empty for the whole read. Say it's reading (under the line a move here carried over).
    render(html`<div class="pad"><h2 class="t">${TITLES[r.layer] ?? "Needs you"}</h2>${keptLine}${trusted(waiting("Reading what's waiting on you…"))}</div>`, root);
    // This Studio's other machines (Current only), for the line that says their teams' questions don't reach it (teamsElsewhere). Read
    // once the list is drawn, never holding it up; the page draws again when it says some are paired.
    let paired = /** @type {{ id: string }[] | null} */ (null);
    let feedWhy = "";   // "Show their questions here" didn't turn on: said under the button until the next read
    // Leaving Needs you ends the visit (the shell has the new address before this page ends): a card opened on a later visit scrolls into
    // view again, as the shell starts that visit at the top. Its own re-entries (a filter, the next card) keep the address's path. Set before
    // the first read, so leaving while it runs ends the visit too.
    signal.addEventListener("abort", () => endVisitIfLeft(ctx), { once: true });
    let d = await load(ctx, r.layer, r.window ?? ""); if (signal.aborted) return;
    if (r.layer === "current") settleAway(d);
    // The Press's link (?ref=ND-0141): the card with that ref, in this view first, then the others (Answered included, so an old page's ask
    // opens as answered), the way "Go to a ref" finds it; the address becomes that card's own. No card: the view says so.
    // A link with a bare id (?open=qitem-…, as a message or the Press names it) opens that card on whichever machine it's on
    // (cards can live on another machine of home's, keyed <machine>/<id>, so the bare id said "isn't waiting on you any more").
    // Not in this view: every view (searchViews), for any key (a copied link names another machine's card as <machine>/<id>), and for a bare
    // id in none of them, find's fallback as a ref's link has (older than History holds). Filters
    // are cleared, as a ref's link does. A view that couldn't be read says so, never "isn't waiting".
    let viewsUnread = false, bareRef = "", bareViewsFailed = false;
    // A card set aside on this visit (away) may still be in the team's read; it's not in this view, so it's looked for like any other.
    const awayNow = r.layer === "current" ? viewState(d?.viewKey).away : null;
    if (r.open && d?.known && !(d.items ?? []).some((i) => keyOf(i) === r.open && !awayNow?.has(keyOf(i)))) {
      const s = await searchViews(ctx, r, awayNow?.size ? { ...d, items: d.items.filter((i) => !awayNow.has(keyOf(i))) } : d, byOpenKey(r.open), signal, byOpenId(r.open)); if (!s) return;
      if (s.item) { ctx.go(ctx.href({ needs: { layer: s.layer, open: keyOf(s.item) } }), { replace: true }); return; }
      // Not in a view: this machine's own lookup (find) still runs for a bare id, even when a view couldn't be read or a machine that isn't
      // connected may hold it; with views not read whole, only find's card or its closed or ambiguous answer is definite, never its "not here".
      // A machine's key is searched, never found: find knows home's rows only.
      if (!String(r.open).includes("/")) { bareRef = r.open; bareViewsFailed = s.failed; } else if (s.failed) viewsUnread = true;
    }
    // pinned: a card find supplied, kept through every reread while it's open. refUnknown: a ref's lookup ended unknown ("couldn't be looked up").
    let refMiss = "", pinned = /** @type {any} */ (null), refUnread = false, refUnknown = false;
    if ((r.ref && !r.open) || bareRef) {
      const want = bareRef || r.ref;
      if (!bareRef) {   // a bare id has searched the views already
        const s = await searchViews(ctx, r, d, (items) => findRef(items, want), signal); if (!s) return;
        if (s.item) { ctx.go(ctx.href({ needs: { layer: s.layer, open: keyOf(s.item) } }), { replace: true }); return; }
        refUnread = s.failed;   // a view couldn't be read, or a machine that isn't connected may hold it: not "No card has the ref"
      }
      // Not in any view (Decided holds the newest 50 of 14 days): ask for that one item, at any age. Answered,
      // it opens alone as Decided shows it; closed without an answer, the view says when; nothing by that name, the view says so.
      const f = await Promise.resolve(ctx.api(`/api/places/needs/find${qs({ ref: want })}`)).catch(() => null);
      if (signal.aborted) return;
      const shown = /^qitem-/.test(want) ? want : want.toUpperCase();
      if (f?.found && f.item) {
        const dd = r.layer === "decided" ? d : await load(ctx, "decided", ""); if (signal.aborted) return;
        pinned = f.item;
        d = { ...dd, known: true, items: [f.item, ...(dd.items ?? []).filter((i) => keyOf(i) !== keyOf(f.item))] };
        r = { ...r, layer: "decided", open: keyOf(f.item), stream: "all" };
      } else if (f?.found && f.open && typeof f.id === "string") {
        // Still waiting, but the cached Current list doesn't hold it yet (a fresh Press page's ask): read Current again, then open it there.
        const cur = await Promise.resolve(ctx.api("/api/places/needs/items", { fresh: true })).catch(() => null); if (signal.aborted) return;
        if (cur?.known) settleAway(cur);
        // A card set aside on this visit and now open again (Core's find says so, and this fresh read lists it): in a person's own view
        // it was brought back elsewhere, so the set-aside mark goes and the link opens it. On the team view the read lists a card set aside
        // anyway, so there the mark stays and the link says it isn't there yet, rather than going to the same address again and again.
        const awayCur = cur?.known ? viewState(cur.viewKey).away : null;
        const listed = cur?.known ? (cur.items ?? []).find((i) => i.id === f.id && !i.machine) : null;
        if (listed && awayCur?.has(keyOf(listed)) && !cur.everyone) awayCur.delete(keyOf(listed));
        const hit = listed && !awayCur?.has(keyOf(listed)) ? listed : null;
        if (hit) { memo.set(ctx, { key: "current|", p: Promise.resolve(cur) }); ctx.go(ctx.href({ needs: { layer: "current", open: keyOf(hit) } }), { replace: true }); return; }
        refMiss = NWORDS.refNotYet(shown);   // r.open stays: a later reread that brings the card in still opens it
      } else {
        // find's definite answers: closed, ambiguous, or a not-found that says why. A bare id without one keeps the page's own line ("isn't
        // waiting on you any more · See it in Work", or the unread note), never a dead-end "No card" (find only knows this person's rows on home).
        const definite = f?.found && f.closed ? NWORDS.closedOn(dayWords(f.closed.at)) : f?.ambiguous ? NWORDS.refAmbiguous(shown)
          : f && f.found === false && typeof f.why === "string" && f.why ? f.why : "";
        const sure = definite && !(bareViewsFailed && f?.found === false);
        if (bareRef) { if (sure) { refMiss = definite; r = { ...r, open: "" }; } else if (!f || f.ok === false || bareViewsFailed) viewsUnread = true; }
        else { refUnknown = !definite && (!f || f.ok === false || refUnread); refMiss = definite || (refUnknown ? NWORDS.refUnread(shown) : NWORDS.noRef(shown)); }
      }
    }
    // A lookup that couldn't be told while this view wasn't read whole (a machine off or down, part of the list unread) is asked again once
    // a read of it is (reread): the page enters itself again, so a card found then opens in its view, and one still unknown stays said.
    let recheck = (viewsUnread || refUnknown) && (incompleteRead(d) || offMayHold(d, r.open));
    const url =`/api/places/needs/items${qs({ layer: r.layer === "current" ? "" : r.layer, window: r.window ?? "" })}`;
    // A list served from an earlier read asks again a few times while Core's read runs behind it. Each newer answer
    // is drawn in place (keyed cards), so it lands even while the person is typing, and their draft, choice and focus stay.
    // Also after a failed refresh while a new read is running behind it (refreshing), so a recovery shows here.
    const timers = [];
    signal.addEventListener("abort", () => timers.forEach(clearTimeout), { once: true });
    if (unfinished(d)) for (const ms of REREAD_MS) timers.push(setTimeout(() => { if (!signal.aborted) reread(); }, ms));
    const inStream = (i) => r.stream === "all" || (r.stream === "none" ? !i.workstream : i.workstream === r.stream || (Array.isArray(i.alsoIn) && i.alsoIn.includes(r.stream)));
    const sname = () => r.stream === "all" ? "All workstreams" : r.stream === "none" ? NWORDS.notLinked : (d.workstreams ?? []).find((s) => s.id === r.stream)?.name ?? r.stream;
    const title = TITLES[r.layer];
    // The filters live in the address (r), and change in place (filterTo below).
    const F = () => ({ kind: r.kind, stream: r.stream, from: r.from, q: r.q, sort: r.sort, fresh: r.new === "1" });
    // New items never move the page: a newer read's new cards wait behind "3 new · Show" until the person asks for them.
    // seen: the cards this entry of the page has shown; held: newer ones not shown yet. A fresh entry shows everything.
    const seen = new Set(), held = new Set();
    // settling: the first read said it was still reading this team's conditions (conditionsRefreshing, a slow recovery read),
    // so the cards that read brings on the page's rereads are part of the first read, not "new": shown, counted the same in the heading, the
    // tiles and the badge (otherwise the heading could read "22 waiting" over tiles of 17 and "5 new · Show"). Over once a read finishes them.
    let settling = false;
    // One test for "this read isn't finished" (its own refresh, or the team's conditions, still running): what schedules the rereads, and
    // what makes their cards part of the first read (refresh "running" brought the 5, not recovery).
    function unfinished(/** @type {any} */ x) { return x?.refresh === "running" || x?.refreshing === true || x?.conditionsRefreshing === true; }
    // What this read lists: every card but the held ones (base, which the tiles and chips count), and those that pass the filters, in the
    // chosen order (shown).
    const lists = () => {
      const done = viewState(d.viewKey).notes;
      const answeredHere = (/** @type {any} */ i) => { const n = done.get(keyOf(i)); return r.layer !== "decided" && n?.layer === r.layer && (n.outcome === "recorded" || n.outcome === "already"); };
      // A card the person sent away from this view (Later, Decline) stays away for the visit even when a read still lists it (the team's
      // view, where Later is the person's own): its line, with Undo, is in its place, and a card coming back into view would move the rest.
      const away = /** @type {Map<string, any>} */ (viewState(d.viewKey).away ?? new Map());
      const base = d.items.filter((i) => !held.has(keyOf(i)) && !answeredHere(i) && !(r.layer === "current" && away.has(keyOf(i))));
      const items = base.filter(inStream);
      // History: newest ANSWERED first (your last answer on top), unless Most important first is chosen.
      // History and Declined: newest done first (your last answer, or decline, on top), unless Most important first is chosen.
      const doneWhen = (/** @type {any} */ i) => (r.layer === "withdrawn" ? Date.parse(i.declined?.at ?? i.updatedAt ?? "") : doneAt(i)) || 0;
      const shown = (r.layer === "decided" || r.layer === "withdrawn") && (r.sort ?? "newest") === "newest" ? base.filter((i) => passes(i, F())).sort((a, b) => doneWhen(b) - doneWhen(a))
        : sortItems(base.filter((i) => passes(i, F())), r.sort);
      return { base, items, shown };
    };
    // Only the opened item shows its body, so only it is rendered (one renderer pass per body; kept for the view's later draws).
    const md = new Map();
    let opened = null, rendered = null, evidenceHtml = "";
    const bases = new Map();   // project id + path -> Promise<{root, path} | null>: the project's base when that path is in its folder
    const projectBase = (project, rel) => {
      const k = `${project}\n${rel}`;
      if (!bases.has(k)) bases.set(k, Promise.resolve(ctx.api(`/api/places/needs/project-base?project=${encodeURIComponent(project)}&path=${encodeURIComponent(rel)}`, { signal }))
        .then((r) => (r?.ok && r.file && typeof r.file.root === "string" && typeof r.file.path === "string" ? r.file : null)).catch(() => null));
      return bases.get(k);
    };
    const prepare = async () => {
      opened = r.open ? lists().shown.find((i) => keyOf(i) === r.open) : null;
      const there = opened?.machine ?? "", render1 = there ? (/** @type {any} */ t, /** @type {any} */ c, /** @type {any} */ s, /** @type {any} */ seen) => remoteBodyHtml(t, c, s, there, seen) : bodyHtml;
      let openWhy = opened ? (opened.ask?.detail || opened.body || "") : "";
      // Named requests read as their titles, linked to Work (never the raw id): each title read once, in parallel, from Work's item page.
      const ids = requestIdsIn(openWhy);
      if (ids.length) {
        const titles = new Map();
        await Promise.all(ids.map(async (id) => {
          const k = `request-title|${id}`;
          if (!md.has(k) && !there) md.set(k, await Promise.resolve(ctx.api(`/api/places/work/item/${encodeURIComponent(id)}`)).then((x) => String(x?.item?.title ?? ""), () => ""));
          titles.set(id, md.get(k) ?? "");
        }));
        openWhy = withRequestLinks(openWhy, titles, (id) => ctx.href({ work: { item: id } }), !there);
      }
      // The text in its parts (card-parts.mjs): what's read open, the folded background, and each option's result (one question only).
      const qs1 = opened?.ask?.questions?.length === 1 ? (opened.ask.questions[0].options ?? []) : [];
      const sp = openWhy && !opened?.permission ? splitCard(openWhy, qs1) : null;
      // A body is kept only when every lookup in it was answered: one drawn while that machine couldn't be reached is looked up again next time.
      const r1 = async (/** @type {string} */ t) => { if (!t) return null; const k = `body|${there}|${t}`; if (md.has(k)) return md.get(k); const seen = { asked: 0, sure: 0 }, out = await render1(t, ctx, signal, seen); if (seen.sure === seen.asked) md.set(k, out); return out; };
      rendered = sp ? { main: await r1(sp.main), mainText: sp.main, background: sp.background ? await r1(sp.background) : null, folded: sp.folded, results: sp.results } : openWhy ? await r1(openWhy) : null;
      // Evidence stays outside the clipped explanation, so the picture remains visible beside the decision.
      evidenceHtml = "";
      if (opened?.evidence && !linkRequestOf(opened)) {   // a link request's pair-request:<id> is no file or page
        // The project is in the key, so two items in different projects with the same relative path never share one link.
        const evKey = `evidence|${there}|${opened.project ?? ""}|${opened.evidence}`;
        if (!md.has(evKey)) {
          const target = opened.evidence.replace(/[<>\s]/g, (c) => encodeURIComponent(c));
          const label = (opened.evidence.split("/").filter(Boolean).at(-1) || "Evidence").replace(/[\\[\]]/g, "\\$&");
          const image = !there && /\.(?:png|jpe?g|gif|webp|avif)(?:[?#].*)?$/i.test(opened.evidence);
          const src = `Evidence${there ? ` on ${there}` : ""}: [${label}](<${target}>)${image ? `\n\n![${label}](<${target}>)` : ""}`;
          // A project-relative path (no scheme, not absolute) on an item with a project resolves inside that project's folder.
          // The server names the folder only when a card like this opens.
          const relative = !/^[a-z][a-z0-9+.-]*:/i.test(opened.evidence) && !opened.evidence.startsWith("/");
          const base = !there && relative && opened.project ? await projectBase(opened.project, opened.evidence) : null;
          // Kept only when every lookup was answered, as the body is: evidence drawn while that machine couldn't be reached is looked up again.
          const seen = { asked: 0, sure: 0 };
          const out = base ? await markdown(src, { ctx, signal, file: base, quiet: true }).catch(() => null) ?? await render1(src, ctx, signal, seen) : await render1(src, ctx, signal, seen);
          if (seen.sure === seen.asked) md.set(evKey, out);
          evidenceHtml = out;
        } else evidenceHtml = md.get(evKey);
      }
    };
    const summaryFor = (data) => {
      if (!data.known) return `${data.everyone ? "Your team" : sname()} · ${NWORDS.countUnknown}`;
      const listed = data.items.filter(inStream);
      const queueIncomplete = data.refresh === "failed" && r.layer === "current";
      // OpenRig showed only part of the list: what's listed counts, but never as a complete total ("0 waiting" read
      // as nothing waiting under "Needs you may be incomplete"). The badge already said n+.
      const partial = !!data.partial && r.layer === "current";
      // Dated evidence and quiet updates never establish a current minimum.
      const counted = listed.filter((i) => !i.update && !queueIncomplete).length;
      const blocked = listed.filter((i) => i.holdsUp > 0).length;
      const showCount = r.layer !== "fyi";
      // The team's list with someone chosen: how many of those waiting are theirs, when some are someone else's.
      const forOthers = data.everyone || r.layer !== "current" ? 0 : listed.filter((i) => i.for && !i.recovery).length;
      const yours = listed.filter((i) => !i.for && !i.update && !i.recovery).length;
      const c = showCount ? atLeast(counted, queueIncomplete || partial) : "";
      // A count that couldn't be read says so in words, never a bare "?"; "4+" stays: it's a true minimum.
      return `${data.everyone ? "Your team" : sname()}${c === "?" ? ` · ${NWORDS.countUnknown}` : `${showCount ? ` · ${c}` : ""} ${r.layer === "later" ? "set aside" : r.layer === "current" ? "waiting" : ""}`}${forOthers ? ` · ${NWORDS.yours(yours)}` : ""}${r.layer === "current" && blocked ? ` · ${blocked} holding up other work` : ""}${
        r.layer === "current" && working ? ` · ${working} agent${working === 1 ? "" : "s"} working` : ""}`;
    };
    let summary = null;   // a newer read's summary line, after a card moved (until the next whole read)
    // No Work strip on Needs you; the header says work keeps moving ("· 6 agents working"), from the roster the Agents place
    // reads (the shell's shared cache). Said only from a whole roster, and only when some are working.
    let working = 0;
    // The host's roster is fresh for 5 s, so a read on every Needs poll (10 s) started a roster refresh (every rig's
    // nodes and bindings) almost every time. The header's count needn't be that fresh: on entry and on return to the tab, then at most
    // every 30 s.
    let workingAt = 0;
    const readWorking = async (force = false) => {
      if (r.layer !== "current") return;
      if (!force && Date.now() - workingAt < WORKING_MS) return;
      workingAt = Date.now();
      const a = await Promise.resolve(ctx.api("/api/studio/agents")).catch(() => null);
      if (signal.aborted) return;
      // The host says a partial roster as unreadRigs (unread was never sent), so a partial roster read "N agents working".
      const list = Array.isArray(a?.agents) && !a.why && !a.unreadRigs?.length && !a.unread?.length ? a.agents : null;
      const n = list ? list.filter((x) => (x?.about?.activity ?? x?.state) === "working").length : 0;
      // Each agent's activity (an open thread says when its agent is at a choice in its terminal or still working; same read, no extra
      // daemon cost).
      const acts = new Map((list ?? []).filter((x) => typeof x?.id === "string").map((x) => [x.id, x?.about?.activity ?? x?.state ?? null]));
      const was = notes.get("activity"), changed = !was || was.size !== acts.size || [...acts].some(([k, v]) => was.get(k) !== v);
      if (list) notes.set("activity", acts);
      if (n !== working || (list && changed)) { working = n; summary = null; draw(); }
    };
    // When nothing is waiting, today's session in one line, with the way to the daily record on Home. Only on a whole, current
    // read of every workstream: "0 waiting on you" is never said over a failed or partial read.
    const sessionDone = (items) => {
      const words = !d.everyone && r.layer === "current" && r.stream === "all" && !items.length && d.refresh !== "failed" && !d.partial ? sessionWords(sessionOf(ctx)) : null;
      return words ? html`<div class="session" role="status"><b><span class="sess-ck" aria-hidden="true"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 8.5l3 3 6-7"/></svg></span>${words}</b><a class="lnk" href=${ctx.href({ home: {} })}>See past days on Home →</a></div>` : null;
    };
    let toldLine = "";   // after a Withdraw, who wasn't told (never claim we told an agent when we didn't)
    // ---- The page's parts (the kit's .or-tiles, .or-chip-rows, .or-search, .or-tabs.segmented, .or-ref)
    // A count that couldn't be read whole is "n+" (or "?" when it's 0), never a sure number (the rule the sidebar and badge already follow).
    const incomplete = () => incompleteOf(d);
    const cnt = (/** @type {number} */ n) => atLeast(n, incomplete());
    // The chip rows with live counts, above the list and never folded away on a computer (on a phone, behind Filters): Kind, Workstream,
    // From. Each defaults to All; a row shows when it has a choice to make, or one is chosen.
    let filtersOpen = false;
    const rowsTpl = (/** @type {any[]} */ base) => {
      const f = F(), fc = facets(base, f, { streams: d.workstreams ?? [] });
      const chip = (/** @type {string} */ field, /** @type {string} */ v, /** @type {string} */ label, /** @type {number | string} */ n, /** @type {boolean} */ on) =>
        html`<button class="or-chip" type="button" data-f=${field} data-v=${v} aria-pressed=${String(on)} ?data-zero=${n === 0}>${label} <span class="or-chip-count">${n}</span></button>`;
      const row = (/** @type {string} */ field, /** @type {string} */ label, /** @type {{ key: string, label: string, count: number }[]} */ xs, /** @type {number} */ all, /** @type {string} */ cur) =>
        html`<div class="or-chip-row" role="group" aria-label=${label}><span class="or-chip-row-label">${label}</span>${chip(field, "", NWORDS.all, cnt(all), !cur)}${
          liveChips(xs, cur).map((x) => chip(field, x.key, x.label, cnt(x.count), cur === x.key))}</div>`;
      const stream = r.stream && r.stream !== "all" ? r.stream : "";
      // A row shows only when it would change the list (two or more values with cards, or one chosen), so no chip is a dead control.
      const rows = [base.length && rowWorthShowing(fc.kind, r.kind ?? "") ? row("kind", NWORDS.rows.kind, fc.kind, fc.all.kind, r.kind ?? "") : nothing,
        rowWorthShowing(fc.stream, stream) ? row("stream", NWORDS.rows.stream, fc.stream, fc.all.stream, stream) : nothing,
        rowWorthShowing(fc.from, r.from ?? "") ? row("from", NWORDS.rows.from, fc.from, fc.all.from, r.from ?? "") : nothing].filter((x) => x !== nothing);
      return rows.length ? html`<div class="or-chip-rows nd-rows${filtersOpen ? " open" : ""}" id="nd-rows">${rows}</div>` : nothing;
    };
    const labelOf = (/** @type {string} */ k) => k === "kind" ? KINDS.find(([x]) => x === r.kind)?.[1] ?? "" : k === "stream" ? sname() : k === "from" ? (d.items.map(sourceOf).find((s) => s?.key === r.from)?.label ?? String(r.from ?? "").replace(/^(rig|loc):/, ""))
      : `“${String(r.q ?? "").trim()}”`;
    // Search and the two orders; on a phone, Filters (with how many are set) opens the chip rows.
    const narrow = () => !!el.closest?.("openrig-shell")?.hasAttribute?.("narrow");
    const searchTpl = (/** @type {any[]} */ base) => html`<div class="or-searchbar nd-searchbar"><label class="or-search">${trusted(icon("search", { size: 14 }))}<input type="search" data-q placeholder=${narrow() ? NWORDS.searchShort : NWORDS.search} aria-label=${NWORDS.search} autocomplete="off" .value=${live(r.q ?? "")}></label>${anyPriority(base) || r.sort === "important" ? html`<div class="or-tabs segmented nd-sort" role="group" aria-label="Order">${
      [["newest", NWORDS.sort.newest], ["important", NWORDS.sort.important]].map(([k, w]) => html`<button type="button" data-sort=${k} aria-pressed=${String((r.sort ?? "newest") === k)} title=${k === "important" ? NWORDS.sortWhy : nothing}>${w}</button>`)}</div>` : nothing}<button class="or-btn nd-filterbtn v2-phone-only" type="button" data-filters aria-controls="nd-rows" aria-expanded=${String(filtersOpen)}>${trusted(icon("filter", { size: 14 }))}${NWORDS.filters(activeFilters(F()).filter((x) => x !== "q").length)}</button></div>`;
    // On a phone, what's chosen shows as chips you can clear, with "3 of 14 · Newest first".
    const activeTpl = (/** @type {number} */ n, /** @type {number} */ of) => {
      const on = activeFilters(F()).filter((x) => x !== "q");
      return html`<div class="nd-active v2-phone-only">${on.map((k) => html`<button class="or-chip" type="button" aria-pressed="true" data-f=${k} data-v="">${labelOf(k)} <span aria-hidden="true">×</span><span class="vh"> (clear)</span></button>`)}<span class="nd-of">${NWORDS.of(n, cnt(of))} · ${r.sort === "important" ? NWORDS.sort.important : NWORDS.sort.newest}</span></div>`;
    };
    // A search with nothing in this view: the first other view with matching cards, said in one line with the way there.
    const VIEW_NAMES = { current: NWORDS.current, later: NWORDS.later, withdrawn: NWORDS.withdrawn, fyi: NWORDS.fyi, decided: NWORDS.historyView };
    let otherView = { q: "", layer: "", n: 0 };
    // Each other view is read once per entry of the page and shared by every search (History from its kept read); a search runs once the
    // person stops typing for a moment, never per keystroke.
    const viewReads = new Map();
    const readView = (/** @type {string} */ l) => {
      if (l === "decided" && historyRead) return Promise.resolve(historyRead);
      if (!viewReads.has(l)) viewReads.set(l, Promise.resolve(ctx.api(`/api/places/needs/items${qs({ layer: l === "current" ? "" : l })}`, { signal })).catch(() => null));
      return viewReads.get(l);
    };
    let lookTimer = /** @type {any} */ (null);
    signal.addEventListener("abort", () => clearTimeout(lookTimer), { once: true });
    const lookElsewhere = (/** @type {string} */ q) => {
      otherView = { q, layer: "", n: 0 };
      clearTimeout(lookTimer);
      lookTimer = setTimeout(async () => {
        const order = ["decided", ...SEARCH_ORDER.filter((x) => x !== "decided")].filter((x) => x !== r.layer);
        const reads = await Promise.all(order.map(readView));
        if (signal.aborted || String(r.q ?? "").trim() !== q) return;
        for (let k = 0; k < order.length; k++) {
          const n = (reads[k]?.items ?? []).filter((/** @type {any} */ i) => searchHit(i, q)).length;
          if (n) { otherView = { q, layer: order[k], n }; draw(); return; }
        }
      }, SEARCH_PAUSE_MS);
    };
    // The one line after a card leaves the list: the newest of an answer, a Later, a Decline, an update's Acknowledge or Hide, on this
    // view (the cards themselves are in History, Saved for later or Declined). items: the list as drawn, which an answered card has left.
    const lineOf = (/** @type {any[]} */ items) => {
      const { notes } = viewState(d.viewKey);
      const justDecided = [...notes.entries()].filter(([id, n]) => (n.outcome === "recorded" || n.outcome === "already") && n.layer === r.layer && !items.some((i) => keyOf(i) === id));
      const lastDoneAt = justDecided.filter(([, n]) => typeof n.at === "number").sort((a, b) => b[1].at - a[1].at)[0] ?? null;
      const lastDone = lastDoneAt?.[1] ?? null;
      const mine = (/** @type {string} */ k) => (notes.get(k)?.layer === r.layer ? notes.get(k) : null);
      const lastSaved = mine("saved:last"), lastDeclined = mine("declined:last"), lastUpdate = mine("update:last");
      const newest = [lastDone ? ["done", lastDone.at] : null, lastSaved ? ["saved", lastSaved.at] : null, lastDeclined ? ["declined", lastDeclined.at] : null, lastUpdate ? ["update", lastUpdate.at] : null]
        .filter((x) => !!x).sort((a, b) => Number(b?.[1] ?? 0) - Number(a?.[1] ?? 0))[0]?.[0] ?? "";
      const line = newest === "saved" && lastSaved
        ? html`<p class="nd-done" role="status" data-saved-line>${NWORDS.saved(lastSaved.title || "(no summary)")} ${lastSaved.ended ? nothing : html`<button class="or-link" type="button" data-unlater=${lastSaved.key}>${NWORDS.undo}</button>`}${lastSaved.refused ? html` <span class="warn">${lastSaved.refused}</span>` : nothing}</p>`
        : newest === "declined" && lastDeclined ? html`<p class="nd-done" role="status" data-declined-line><span class="chip">${NWORDS.declined}</span> <b>${lastDeclined.title || "(no summary)"}</b>. ${lastDeclined.words}</p>`
        : newest === "update" && lastUpdate ? html`<p class="nd-done" role="status" data-update-line>${(lastUpdate.hidden ? NWORDS.hidden : NWORDS.acknowledged)(lastUpdate.title || "(no summary)")}</p>`
        : newest === "done" && lastDone ? answeredLine(lastDone, ctx) : nothing;
      // The card the line is for: it takes that card's place in the list (paint).
      const key = newest === "done" ? lastDoneAt?.[0] ?? null : /** @type {any} */ ({ saved: lastSaved, declined: lastDeclined, update: lastUpdate })[newest]?.key ?? null;
      return { justDecided, line, key, doneId: newest === "done" && lastDoneAt ? lastDoneAt[0] : null };
    };
    // This page enters itself again (the next card opens, or the list is read again after a move): the line goes with it (carried).
    const reenter = (/** @type {string} */ url) => { carried = { layer: r.layer, line: lineOf(lists().items).line }; stillAt = { was: placeOf(), at: Date.now() }; ctx.go(url, { replace: true }); };
    const PAGE = 10;   // the first cards; "Show N more waiting" shows the rest
    // What the person is looking at: the card (or the line in a card's place) that has focus, when it's on screen, else the first one at
    // the top of the view, with the ones after it in case it leaves. Whole cards, not their heads: reading partway down a tall open card
    // (its head above the view), it's that card, so what grows below its top moves nothing. After the draw, the view scrolls by however far it moved. Browsers
    // that anchor scrolling themselves (not Safari on an iPhone) then have nothing left to do.
    const STILL = ".ask-card";
    // A recovery card has no head to open: its own key (data-still) keeps its place.
    const stillKey = (/** @type {any} */ n) => n?.dataset?.still ?? n?.dataset?.lineFor ?? n?.querySelector?.(".hd[data-open]")?.dataset?.open ?? null;
    const stillNode = (/** @type {string} */ k) => el.querySelector?.(`[data-still="${CSS.escape(k)}"]`) ?? el.querySelector?.(`[data-line-for="${CSS.escape(k)}"]`)
      ?? el.querySelector?.(`.ask-card .hd[data-open="${CSS.escape(k)}"]`)?.closest?.(".ask-card") ?? null;
    const placeOf = () => {
      const s = /** @type {HTMLElement | null} */ (el.closest?.(".vmain") ?? null);
      if (!s?.getBoundingClientRect || !globalThis.CSS?.escape) return null;
      const box = s.getBoundingClientRect(), all = [...el.querySelectorAll(STILL)];
      const seen = (/** @type {Element} */ n) => { const b = n.getBoundingClientRect(); return b.bottom > box.top && b.top < box.bottom; };
      const card = (/** @type {any} */ n) => n?.closest?.(".ask-card");
      const f = globalThis.document?.activeElement, fc = f && el.contains(f) ? card(f) : null;
      const mine = fc ? all.find((n) => n === fc) : null;
      const at = mine && seen(mine) ? all.indexOf(mine) : all.findIndex((n) => n.getBoundingClientRect().bottom > box.top);
      if (at < 0) return null;
      return all.slice(at, at + 4).map((n) => ({ k: stillKey(n), top: n.getBoundingClientRect().top - box.top })).filter((x) => x.k);
    };
    const holdPlace = (/** @type {any} */ was) => {
      const s = /** @type {HTMLElement | null} */ (el.closest?.(".vmain") ?? null);
      if (!was?.length || !s) return;
      for (const w of was) {
        const n = stillNode(w.k); if (!n) continue;
        const moved = n.getBoundingClientRect().top - s.getBoundingClientRect().top - w.top;
        if (Math.abs(moved) < 1) return;
        const want = s.scrollTop + moved;
        s.scrollTop = want;
        const short = Math.round(want - s.scrollTop);
        if (short >= 1) { roomBelow.set(d.viewKey, (roomBelow.get(d.viewKey) ?? 0) + short); keepRoom(); s.scrollTop = want; }
        return;
      }
    };
    // Carried from the page this one replaced (a card opened, a move read again) for a moment; until the list itself is drawn, it waits.
    // On the page's own box: the shell's slot and the page's root are display:contents, and padding there makes no room.
    // Added to the box's own bottom padding (an inline value would replace it).
    const keepRoom = () => {
      const px = roomBelow.get(d.viewKey) ?? 0, box = /** @type {HTMLElement | null} */ (el.querySelector?.(".nd-page") ?? null);
      if (!box) return;
      box.style.paddingBottom = "";
      if (px) box.style.paddingBottom = `${(parseFloat(globalThis.getComputedStyle?.(box).paddingBottom ?? "0") || 0) + px}px`;
    };
    const draw = () => { keepRoom(); const was = stillAt && Date.now() - stillAt.at < 3000 ? stillAt.was : placeOf(); stillAt = d.known ? null : was ? { was, at: Date.now() } : null;
      paint(); keepRoom(); holdPlace(was); };
    const paint = () => {
      if (d.ok === false || !d.known) { render(html`<div class="pad"><h2 class="t">Needs you</h2><p class="muted">${whyOf(d)}</p></div>`, root); return; }
      const { notes } = viewState(d.viewKey), state = viewState(d.viewKey);
      restoreDrafts(state, d.items, (/** @type {any} */ i) => !onePressOf(i, d, r.layer));
      const { base, items, shown } = lists();
      // Too little to filter: the cards alone (fewToFilter).
      const few = fewToFilter(d, r, F());
      // Stamped once per read that lands finished: a draw with no new read (a choice picked, the page entering itself again with its cached
      // read) never moves when the check finished.
      if (d.conditionsRefreshing !== true && !checkedReads.has(d)) { teamChecked.set(d.viewKey, Date.now()); checkedReads.add(d); }
      const checking = d.conditionsRefreshing === true && !(Date.now() - (teamChecked.get(d.viewKey) ?? -Infinity) < 30 * 60_000);
      const notices = [refMiss, r.layer === "current" && checking && NWORDS.checkingTeam, d.canAnswer === false && d.answerWhy && items.length && ["current", "later"].includes(r.layer) && d.answerWhy, !["decided", "withdrawn"].includes(r.layer) && !statusHurt(d) && needsServedLine(d), d.unreadable && `${d.unreadable} waiting item${d.unreadable === 1 ? "" : "s"} couldn't be read.`, d.listBounded && "Showing the newest 1,000.", d.bounded && !d.window && "Showing your most recent answers.",
        r.layer === "fyi" && d.updatesWhy, r.layer === "fyi" && d.updatesPoolBounded && "Some older updates from this week may not be shown.", r.layer === "fyi" && d.updatesBounded && "Showing your newest 50 updates.", d.recordedUnread && `${d.recordedUnread} recorded answer${d.recordedUnread === 1 ? "" : "s"} couldn’t be read.`,
        // Decided's asks you answered for someone else: a failed or cut-short read is said, never silent.
        r.layer === "decided" && d.answeredForUnread && "Answers you gave for others couldn’t be read just now, so some may be missing.",
        r.layer === "decided" && d.answeredForBounded && "Some older answers you gave for others aren’t shown here.",
        r.layer === "decided" && d.conversationUnread && NWORDS.conversationUnread, r.layer === "current" && teamsElsewhere(d, paired) && (machinesMissed(d, paired).length ? NWORDS.teamsOn(machinesMissed(d, paired)) : NWORDS.teamsElsewhere), r.layer === "current" && Array.isArray(d.machinesOff) && d.machinesOff.length > 0 && NWORDS.notConnected(d.machinesOff), r.layer === "decided" && d.conversationBounded && NWORDS.conversationBounded, d.referencesKnown === false && "Some references aren't available right now.", ...(d.notices ?? [])].filter(Boolean);
      // An item just answered here has left the list (lists()); the newest one's line is drawn above it.
      const { justDecided, line: doneLine, key: lineKey, doneId } = lineOf(items);
      const q = String(r.q ?? "").trim();
      if (q && !lists().shown.length && otherView.q !== q) void lookElsewhere(q);
      // Its card has left the list, so only Check is there: its line says to press Check (NOT_SAVED_GONE), not Decide.
      const unconfirmed = [...notes.entries()].filter(([id, n]) => n.answerUnconfirmed === true && n.layer === r.layer && inStream(n) && !items.some((i) => keyOf(i) === id))
        .map(([id, n]) => /** @type {[string, any]} */ ([id, n.why === NOT_SAVED ? { ...n, why: NOT_SAVED_GONE } : n]));
      const notSent = [...notes.entries()].filter(([id, n]) => n.answerNotSent === true && n.layer === r.layer && inStream(n) && !items.some((i) => keyOf(i) === id));
      const elsewhere = [...notes.entries()].filter(([id, n]) => n.outcome === "elsewhere" && n.layer === r.layer && inStream(n) && !items.some((i) => keyOf(i) === id));
      // Words kept apart for a card that has left the list on a read (answered or closed in another session) and that no receipt here draws:
      // still shown under its title, with Copy and Dismiss, until dismissed or sent again and landed.
      const receiptIds = new Set([...notSent, ...elsewhere].map(([id]) => id).concat(doneId ? [doneId] : []));
      const keptGone = [...notes.entries()].filter(([id, v]) => id.startsWith("off:") && Array.isArray(v) && v.length)
        .map(([id, v]) => /** @type {[string, any[], any]} */ ([id.slice(4), v, notes.get(`offOf:${id.slice(4)}`)]))
        .filter(([k, , m]) => m && m.layer === r.layer && inStream(m) && !items.some((i) => keyOf(i) === k) && !receiptIds.has(k));
      // Never under a find notice (refMiss, e.g. a Press link's card not in the list yet): one line says where it stands.
      const lost = r.open && !refMiss && !justDecided.length && notes.get("saved:last")?.key !== r.open && notes.get("declined:last")?.key !== r.open && notes.get("update:last")?.key !== r.open && !unconfirmed.some(([id]) => id === r.open) && !notSent.some(([id]) => id === r.open) && !elsewhere.some(([id]) => id === r.open) && !d.items.some((i) => keyOf(i) === r.open) ? (viewsUnread || incompleteRead(d) || offMayHold(d, r.open)
        // Any read that may be missing it (another machine unread, a partial or bounded list, items that couldn't be read, or a stale list
        // whose refresh failed), or a machine link (lab/qitem-…) to a machine that isn't connected (offMayHold): the card may be there;
        // never "not waiting" on a read that didn't reach it.
        ? html`<p class="sub" role="note" data-open-unread>${NEXT_WORDS.openUnread}</p>`
        : html`<p class="sub" role="note">That item isn't waiting on you any more.${String(r.open).includes("/") ? nothing : html` <a class="lnk" href=${ctx.href({ work: { item: r.open } })}>See it in Work →</a>`}</p>`) : nothing;   // Work is home's: another machine's item has no page there
      const empty = d.everyone ? (d.partial ? "Nothing is waiting in the part of the list that could be read." : NWORDS.everyoneNone) : r.layer === "decided" && d.recordedUnread ? "What you decided couldn’t be read." : { fyi: "Nothing for your information.", current: d.partial ? "Nothing is waiting in the part of the list that could be read." : d.conditionsRefreshing === true ? NWORDS.nothingSoFar : d.servedFrom ? `Nothing waiting on you, as of ${hhmm(d.servedFrom)}.${d.refresh === "failed" ? " The latest check failed, so there may be more now." : ""}` : r.stream === "all" ? "Nothing is waiting on you." : "Nothing waiting on you in this workstream.", later: "Nothing set aside here.", withdrawn: "Nothing withdrawn.", decided: "Nothing decided yet." }[r.layer];
      // With filters set, the line says what they are and how many of how many, with Clear filters.
      const on = activeFilters(F());
      // A workstream alone keeps the summary line, which already starts with its name ("Payments · 4 waiting"), and its rules for a count
      // that couldn't be read whole.
      const clear = html` · <button class="or-act main" type="button" data-clear>${NWORDS.clear}</button>`;
      const sub = on.some((k) => k !== "stream") ? html`${on.map(labelOf).join(" · ")} · ${NWORDS.of(cnt(shown.length), cnt(base.length))}${clear}`
        : html`${summary ?? summaryFor(d)}${on.length ? clear : nothing}`;
      // The first PAGE cards, then "Show N more waiting, oldest last" (a card opened by its address is always shown).
      const openAt = r.open ? shown.findIndex((i) => keyOf(i) === r.open) : -1;
      // A card opened past the first cards (by its link) shows the whole list, and the list stays that long when it closes.
      if (openAt >= PAGE) state.expanded = true;
      const all = state.expanded === true || shown.length <= PAGE + 2 || openAt >= PAGE;
      const page = all ? shown : shown.slice(0, PAGE);
      // A card that leaves by the person's own step (an answer, Later, Decline, Acknowledge) leaves its line where it was, not above the
      // list, so nothing under the person's eyes moves. Where it was is read from the last draw that had it; the card after it holds the
      // place (or the end of the list). Away from the list (another view's step, a fresh visit) the line is above the list, as before.
      // The cards as they're drawn (Current groups them by workstream), so a line's place is where its card was on the screen.
      const groups = r.layer === "current" ? waitingGroups(page, { streams: [...(d.workstreams ?? []), ...(d.unregistered ?? []).map((/** @type {any} */ u) => ({ id: u.id, name: u.id }))], chosen: r.stream }) : [[null, page]];
      const keysNow = groups.flatMap(([, xs]) => xs).map((i) => keyOf(i));
      // Each view keeps its own: looking at Saved for later (where the saved card is listed) never moves Current's line.
      const placed = ((state.placed ??= {})[r.layer] ??= { slots: new Map(), order: /** @type {string[] | null} */ (null), heads: new Map() });
      // Each card's workstream id as drawn ("" none), so a line stays with the group its card was in. Groups are contiguous, by id.
      const headsNow = new Map(page.map((i) => [keyOf(i), typeof i?.workstream === "string" ? i.workstream : ""]));
      for (const k of [...placed.slots.keys()]) if (keysNow.includes(k)) placed.slots.delete(k);   // back in the list (Undo, Bring back): its old place is gone
      if (lineKey && !keysNow.includes(lineKey) && !placed.slots.has(lineKey) && Array.isArray(placed.order) && placed.order.includes(lineKey))
        placed.slots.set(lineKey, { after: placed.order.slice(placed.order.indexOf(lineKey) + 1), ws: placed.heads?.get(lineKey) ?? "" });
      const slot = lineKey && !keysNow.includes(lineKey) ? placed.slots.get(lineKey) : undefined;
      const next = slot ? slot.after.find((k) => keysNow.includes(k)) ?? null : undefined;
      // The next card still listed is another workstream's (the last card of its group answered, or its group emptied by the answer): the
      // line goes before that card's group heading, never under it (Alpha [A1], Beta [B1], Gamma [G1]; A1's line stays above "Beta").
      // While the card's own group is still drawn, that is the end of its group. beforeGroup: that next card, first of its group.
      const beforeGroup = typeof next === "string" && headsNow.get(next) !== slot.ws && groups.some(([, xs]) => xs.length && keyOf(xs[0]) === next) ? next : undefined;
      // slotAt: undefined, no line in the list; a card's key, the line before it; null, after every card; false, before beforeGroup's group.
      const slotAt = beforeGroup !== undefined ? false : next;
      placed.order = keysNow; placed.heads = headsNow;
      const inPlace = slotAt === undefined ? nothing : html`<article class="ask-card nd-doneat" data-line-for=${lineKey}>${doneLine}</article>`;
      // The page's parties (each card's asker, assignee, answerer and closer), named by Live's one rule: two with one short name read apart.
      const named = needsNames(page); pageNamed = named;
      const phoneViews = html`<div class="or-tabs segmented nd-views v2-phone-only" role="group" aria-label=${NWORDS.views}>${
        [["current", NWORDS.current], ["later", NWORDS.laterShort], ["withdrawn", NWORDS.withdrawn]].map(([l, w]) => html`<a href=${needsHref(ctx, { layer: l })} aria-current=${r.layer === l ? "page" : nothing}>${w}</a>`)}</div>`;
      render(html`<div class="v2-page nd-page"><header class="v2-head nd-head"><div class="v2-headtext"><h1 class="v2-title">${title}</h1><span class="v2-sub nd-sub" data-needs-summary tabindex="-1">${sub}</span>${toldLine ? html`<p class="v2-sub" role="status" data-not-told>${toldLine}</p>` : nothing}</div>${
          few || d.everyone ? nothing : phoneViews}${base.length && !few ? html`<p class="nd-keys">${NWORDS.keys}</p>` : nothing}</header>${everyoneTpl(d)}${
        few ? nothing : html`<div class="nd-tools">${rowsTpl(base)}${base.length || on.length ? searchTpl(base) : nothing}</div>${base.length || on.length ? activeTpl(shown.length, base.length) : nothing}`}${slotAt === undefined ? doneLine : nothing}${
        statusTpl(d, r.layer)}${notices.map((t) => html`<p class="v2-sub nd-note" role="note">${t}</p>`)}${r.layer === "current" && teamsElsewhere(d, paired) && missedIds(d, paired).length
          ? html`<button class="btn ghost sm" type="button" data-feed-on>${NWORDS.feedOn}</button>${feedWhy ? html`<p class="warn" role="status">${feedWhy}</p>` : nothing}` : nothing}${d.recordedUnread ? html`<button class="btn ghost sm" type="button" data-retry-read>Check again</button>` : nothing}${lost}${
        held.size ? html`<div class="nd-heldbar"><button class="nd-held" type="button" data-showheld>${trusted(icon("move-up", { size: 13 }))}${NWORDS.held(held.size)}</button></div>` : nothing}<div class="feed">${
        keyed(unconfirmed, ([id]) => id, ([id, n]) => html`<article class="ask-card"><div class="hd"><div><b>${n.title ?? "(no summary)"}</b><p class="warn" role="status">${n.why} <button class="or-link" type="button" data-check=${id}>Check</button></p></div></div></article>`)}${
        keyed(elsewhere, ([id]) => id, ([, n]) => elsewhereCard(n))}${
        keyed(keptGone, ([k]) => `kept:${k}`, ([k, off, m]) => html`<article class="ask-card" data-kept-gone=${k}><div class="hd"><div><b>${m.title ?? "(no summary)"}</b>${wordsOffHtml(off, k)}</div></div></article>`)}${
        keyed(notSent, ([id]) => id, ([, n]) => html`<article class="ask-card" data-not-sent><div class="hd"><div><b>${n.title ?? "(no summary)"}</b>${n.outcome === "ended" ? endedLine(n, ctx) : html`<p class="warn" role="status">${n.why}</p>`}${n.typed ? html`<blockquote class="nd-unsent">${n.typed}</blockquote><button class="or-link" type="button" data-copy=${n.typed}>${NWORDS.copyAnswer}</button>` : nothing}${wordsOffHtml(n.wordsOff)}</div></div></article>`)}${
        trusted(windowLine(d.window))}${   // the shared words; a [data-window] click keeps the window in the URL
        page.length ? groups.map(([head, xs]) => html`${beforeGroup !== undefined && xs.length && keyOf(xs[0]) === beforeGroup ? inPlace : nothing}${head ? html`<h3 class="nd-grouph" data-needs-group>${head} · ${xs.length}</h3>` : nothing}${
          keyed(xs, (i) => keyOf(i), (i) => html`${slotAt === keyOf(i) ? inPlace : nothing}${itemCard(i, r, ctx, d, { ...state, named }, i === opened ? rendered : null, i === opened ? evidenceHtml : "")}`)}`)
          : on.length && base.length ? html`<p class="muted">${NWORDS.noMatch}${otherView.q === q && otherView.n ? html` <a class="lnk" data-elsewhere href=${needsHref(ctx, { layer: otherView.layer, q })}>${NWORDS.elsewhere(otherView.n, VIEW_NAMES[/** @type {keyof typeof VIEW_NAMES} */ (otherView.layer)])}</a>` : nothing} <button class="or-act main" type="button" data-clear>${NWORDS.clear}</button></p>` : sessionDone(items) ?? html`<p class="muted">${empty}</p>`}${
        slotAt === null ? inPlace : nothing}${
        page.length < shown.length ? html`<button class="nd-more" type="button" data-more-cards>${NWORDS.more(shown.length - page.length, (r.sort ?? "newest") === "newest")}</button>` : nothing}</div>${
        r.layer !== "current" ? nothing : html`<p class="nd-phonemore v2-phone-only"><a href=${needsHref(ctx, { layer: "fyi" })}>${NWORDS.fyi}</a> · <a href=${needsHref(ctx, { layer: "replies" })}>${NWORDS.replies}</a></p>`}</div>`, root);
      // Keyboard triage: the card after the one just set aside or answered takes focus (or the last, or the summary when none are left).
      if (triageFocus.has(d.viewKey)) {
        const at = triageFocus.get(d.viewKey); triageFocus.delete(d.viewKey);
        const heads = [...(el.querySelectorAll?.(".ask-card .hd[data-open]") ?? [])];
        (heads[Math.min(at, heads.length - 1)] ?? el.querySelector?.("[data-needs-summary]"))?.focus?.({ preventScroll: true });
      }
      keepFocus();
      // After an answer, Later or Decline on the open card: the next card's first choice takes focus, never the page. A one-press card's is
      // its recommended press: its words box comes first in the page but sits in the closed "More ways to answer", where it can't take focus.
      if (focusChoiceFor && r.open === focusChoiceFor) {
        const head = el.querySelector?.(`.hd[data-open="${globalThis.CSS?.escape ? CSS.escape(focusChoiceFor) : focusChoiceFor}"]`);
        const card = head?.closest?.(".ask-card");
        const first = /** @type {HTMLElement | null} */ (card?.querySelector?.("[data-press]:not([disabled])") ?? card?.querySelector?.(".opts button:not([disabled]), [data-done], textarea") ?? null);
        if (first) { focusChoiceFor = ""; first.focus?.({ preventScroll: true }); }
      }
      // An open Standing Decide card reads its names once, then draws its 'Applies to' line.
      const oi = r.open ? d.items.find((x) => keyOf(x) === r.open) : null;
      if (oi && decisionOf(oi, notes, viewState(d.viewKey).chosen.get(keyOf(oi)) ?? {})?.kind === "standing") reachNames(oi, notes, ctx).then((again) => { if (again && !signal.aborted) draw(); });
    };
    // The badge is what waits on the viewed person (the list below is the team's): the read's own count of theirs, else the layer count.
    // A failed read is the unread "?": a null here would read as a confirmed nothing in the title and the icon.
    const badge = (data) => ctx.badge(data.ok === false || data.failed === true ? "?" : data.counts ? (atLeast(typeof data.yours === "number" ? data.yours : data.counts.current ?? 0, incompleteOf(data)) || null) : null);
    /** Draw again in place, from the current read and view state. */
    const redraw = async () => { await prepare(); if (!signal.aborted) draw(); };
    // New items never move the page: on Current, a newer read's cards this entry hasn't shown wait behind "N new · Show".
    const holdNew = () => {
      if (r.layer !== "current" || !d?.known) return;
      if (settling) { for (const i of d.items ?? []) seen.add(keyOf(i)); settling = unfinished(d); return; }
      for (const k of unseen(d.items ?? [], seen, keyOf, r.open)) held.add(k);
      for (const k of [...held]) if (!d.items.some((i) => keyOf(i) === k)) held.delete(k);
    };
    const showHeld = () => { for (const k of held) seen.add(k); held.clear(); };
    // The filters change in place: the address follows (replaced, so Back leaves the page with them and comes back to them), the list and
    // counts redraw, and the search box keeps its caret. The route object the sidebar was drawn with follows too (its workstream rows).
    const route0 = r;
    const filterTo = (/** @type {Record<string, string | undefined>} */ patch) => {
      for (const [k, v] of Object.entries(patch)) for (const o of new Set([r, route0])) { if (v === undefined || v === "") delete o[k]; else o[k] = v; }
      if (!r.stream) { r.stream = "all"; route0.stream = "all"; }
      // A new filter starts from the first cards again; closing a card (open: "") leaves the list as long as it was, so the cards below
      // the one closed don't go behind "Show more".
      if (Object.keys(patch).some((k) => k !== "open")) viewState(d.viewKey).expanded = false;
      here = needsHref(ctx, r);
      try { globalThis.history?.replaceState?.(globalThis.history.state, "", here); } catch { /* no history (tests) */ }
      summary = null;
      redraw();
      if ("stream" in patch) ctx.refreshSidebar?.()?.catch?.(() => {});
    };
    // Back restores the scroll too (the filters, search and open card are in the address): where this page was scrolled is kept when it's
    // left, and given back when Back or Forward returns to that address.
    let here = needsHref(ctx, r);
    const scroller = () => /** @type {HTMLElement | null} */ (el.closest?.(".vmain") ?? null);
    // Carried only into this page entering itself again (a filter, the next card): a new visit starts at the top, as the shell starts it.
    signal.addEventListener("abort", () => { if (!stillAt && !leftNeedsYou(ctx)) { const was = placeOf(); if (was) stillAt = { was, at: Date.now() }; } }, { once: true });
    signal.addEventListener("abort", () => { const s = scroller(); if (s && here) { scrolledAt.set(here, s.scrollTop); if (scrolledAt.size > 50) scrolledAt.delete(scrolledAt.keys().next().value); } }, { once: true });
    // Give the card header a person just opened or closed its focus back, whenever a draw left focus on nothing here.
    function keepFocus() {
      if (!refocus || signal.aborted) return;
      const a = document.activeElement;
      if (a && a !== document.body && el.contains(a) && !a.matches?.("[data-needs-summary]")) return;
      /** @type {HTMLElement | null} */ (el.querySelector(`[data-open="${CSS.escape(refocus)}"]`))?.focus({ preventScroll: true });
    }
    // A newer read while the list was served from an earlier one: drawn in place, with the sidebar's counts and the badge.
    // Reads land in order, and never over the person's own change. Each read takes a sequence number and the write mark
    // at its start; it's dropped if a newer read began since, or if a write (an answer, a reply, a move) began or ended since, so a poll read
    // in flight across a Later click can't bring the moved card back. (The conversation's drawId, plus a write mark.)
    let readSeq = 0, writeMark = 0;
    const writeApi = async (path, init) => { writeMark++; try { return await ctx.api(path, init); } finally { writeMark++; } };
    // Every write names the view it was drawn for (null with nobody chosen); the card's own row is what it acts on, whoever it's for.
    const viewOf = (/** @type {any} */ _i) => d.viewKey ?? null;
    // applyRead is the read's landing: everything after the fetch. reread adds the place's own fetch; the shared watch's
    // read feeds applyRead directly when this view's url is the watch's own — so the place never reads in parallel
    // with the watch, one fetch per trigger.
    const applyRead = async (newer, seq = ++readSeq, mark = writeMark) => {
      if (signal.aborted || seq !== readSeq || mark !== writeMark) return;   // overtaken by a newer read, or by the person's own write
      if (!newer || newer.ok === false || JSON.stringify(newer) === JSON.stringify(d)) return;
      // A card find supplied stays while it's the open one: Decided's list (newest 50 of 14 days) doesn't hold it.
      if (r.layer === "current") settleAway(newer);
      d = pinned && r.open === keyOf(pinned) && newer.known && !(newer.items ?? []).some((i) => keyOf(i) === keyOf(pinned)) ? { ...newer, items: [pinned, ...(newer.items ?? [])] } : newer; summary = null;
      holdNew();
      memo.set(ctx, { key: `${r.layer}|${r.window ?? ""}`, p: Promise.resolve(newer) });
      if (recheck && newer.known && !incompleteRead(d) && !offMayHold(d, r.open)) { recheck = false; ctx.go(location.pathname + location.search, { replace: true }); return; }
      await redraw(); if (signal.aborted) return;
      if (d.ok !== false && d.known) badge(d);
      ctx.refreshSidebar?.()?.catch?.(() => {});
    };
    const reread = async () => { const seq = ++readSeq, mark = writeMark; await applyRead(await Promise.resolve(ctx.api(url, { fresh: true })).catch(() => null), seq, mark); };
    if (d.ok === false || !d.known) {
      draw();
      if (d.ok === false || d.failed === true) badge(d);   // only a failed read: a plain unknown (an older host) writes nothing, leaving the last badge as it was
      // A first read that failed (the host dropped as the page opened) used to leave the error up for good: the
      // poll below starts only after a good read. Keep asking at the poll's pace while the page is visible; once a read answers, the route is
      // entered again through the router and draws (no reload, no leaving and coming back).
      const retry = () => { const t = /** @type {any} */ (setTimeout(async () => {
        if (signal.aborted) return;
        if (globalThis.document?.visibilityState !== "hidden") {
          const n = await Promise.resolve(ctx.api(url, { fresh: true })).catch(() => null);
          if (signal.aborted) return;
          if (n && n.ok !== false && n.known) { memo.set(ctx, { key: `${r.layer}|${r.window ?? ""}`, p: Promise.resolve(n) }); ctx.go(location.pathname + location.search, { replace: true }); return; }   // the good read replaces the failed one in the shared read, so re-entry draws it even where the ctx is reused
        }
        retry();
      }, NEEDS_POLL_MS)); t?.unref?.(); timers.push(t); };
      retry();
      return;
    }
    const { chosen, notes } = viewState(d.viewKey);
    const view = typeof d.viewKey === "string" ? d.viewKey : "";
    liveDraws.set(view, draw); signal.addEventListener("abort", () => { if (liveDraws.get(view) === draw) liveDraws.delete(view); }, { once: true });
    /** After a press is answered: this page, or, if it was left, the same perspective's page open now (none: nothing to draw). */
    const drawLive = () => { if (!signal.aborted) draw(); else liveDraws.get(view)?.(); };
    if (!pruned) { pruned = true; pruneDrafts(); }
    if (r.layer === "current") sessionStart(ctx);
    for (const i of d.items) seen.add(keyOf(i));   // this entry shows what it first read; newer cards wait behind "N new · Show"
    settling = unfinished(d);
    const back = cameBack; cameBack = false;
    await prepare();
    if (signal.aborted) return;
    draw();
    // This page draws a held answer's landing (holdAnswer), until the next page takes over.
    const drawHere = () => { if (!signal.aborted) draw(); };
    liveDraw = drawHere; signal.addEventListener("abort", () => { if (liveDraw === drawHere) liveDraw = null; }, { once: true });
    badge(d);
    readWorking(true);
    if (r.layer === "current") pairedMachines(ctx).then((x) => { if (signal.aborted || !hasPaired(x)) return; paired = x; draw(); });
    // The refs' one-click copy (the kit's copy.mjs: it marks the chip and says "Copied <ref>").
    if (globalThis.document?.createElement && typeof el.addEventListener === "function") { const off = installCopy(el); signal.addEventListener("abort", off, { once: true }); }
    // History's count follows its own read (the sidebar shows it).
    if (r.layer === "decided" && noteHistory(d)) ctx.refreshSidebar?.()?.catch?.(() => {});
    if (back && scrolledAt.has(here)) { const y = scrolledAt.get(here); globalThis.requestAnimationFrame?.(() => { const s = scroller(); if (s && !signal.aborted) s.scrollTop = y; }); }
    // Needs you keeps itself current while
    // it's open (an ask filed from the CLI used to show only on reload). A bounded poll, one read every NEEDS_POLL_MS while the page is visible, stopped by the route's signal. A newer read lands
    // in place (keyed cards), so an open card, a draft, a choice and focus all stay; an unchanged read draws nothing.
    // The loop above was lifted into the shared shell-level watch when the shell passes one (ctx.needsWatch): the same two
    // triggers and floors, one items read per trigger feeding the place, the alerts and the badge. While alerts are off the
    // watch's behaviour is this loop's own (it pauses while hidden, reads on return); while they are on it runs wherever the
    // person is, hidden included, and this place stays current through it. Without a watch (this module's own tests), the
    // loop below runs exactly as it always did.
    const shared = ctx.needsWatch ?? null;
    if (shared) {
      // This view's default url is exactly the watch's read: the shared read is applied straight, never fetched in parallel.
      // A layered or widened view keeps its own read, on the watch's trigger — never its own timer.
      const sameRead = url === "/api/places/needs/items";
      let start;   // the guards the shared read began under: a write during the fetch is one the response must not land over
      const offStart = shared.onStart?.(() => { start = { seq: ++readSeq, mark: writeMark }; });
      const offSub = shared.add((d) => { if (signal.aborted) return; if (sameRead) { void applyRead(d, start?.seq, start?.mark).then(() => readWorking()); } else { void reread(); void readWorking(); } });
      const offMount = shared.mount();
      signal.addEventListener("abort", () => { offSub(); offMount(); offStart?.(); }, { once: true });
    } else {
    let pollTimer = /** @type {any} */ (null);
    // No reads (each refresh costs every other machine 220-250 ms) while the tab is hidden, one read when it
    // comes back, and every NEEDS_IDLE_POLL_MS once nobody has touched the page for NEEDS_IDLE_MS. Nothing a person sees changes.
    let lastActive = Date.now();
    for (const ev of ["pointerdown", "keydown", "wheel"]) el.addEventListener(ev, () => { lastActive = Date.now(); }, { passive: true, signal });
    const onShow = async () => { if (globalThis.document?.visibilityState === "visible" && !signal.aborted) { lastActive = Date.now(); await reread(); await readWorking(true); } };
    globalThis.document?.addEventListener?.("visibilitychange", onShow, { signal });
    // Live (web/live.mjs): the poll above keeps running as the floor, stream or no stream: Needs you's read also holds the asks on the person's
    // other machines and the working count, which this machine's stream never carries. A queue event (or a gap) only brings the next read
    // sooner, at most once every NEEDS_EVENT_MIN_MS, so a busy fleet never reads more often than that.
    let eventTimer = /** @type {any} */ (null), lastRead = 0;
    const readAll = async () => { lastRead = Date.now(); await reread(); await readWorking(); };
    const poll = () => { pollTimer = setTimeout(async () => { if (signal.aborted) return; if (globalThis.document?.visibilityState !== "hidden") await readAll(); if (!signal.aborted) poll(); }, needsPollMs(Date.now() - lastActive)); pollTimer?.unref?.(); };   // unref: in Node (tests) a pending poll never holds the process open
    const soon = (ms) => { if (eventTimer || signal.aborted) return; eventTimer = setTimeout(async () => { eventTimer = null; if (signal.aborted) return; if (globalThis.document?.visibilityState !== "hidden") await readAll(); }, Math.max(ms, NEEDS_EVENT_MIN_MS - (Date.now() - lastRead))); eventTimer?.unref?.(); };
    const liveFeed = liveClient(globalThis);
    const offLive = liveFeed ? liveFeed.listen((msg) => {
      if (msg.status === "gap") { soon(0); return; }
      if (msg.events?.some(movesNeeds)) soon(1000);
    }) : null;
    signal.addEventListener("abort", () => { clearTimeout(pollTimer); clearTimeout(eventTimer); offLive?.(); }, { once: true });
    poll();
    }

    // The open card's thread with its owner. A read draws only when the thread changed; reads stop THREAD_FOR_MS after the last
    // open or question (then "Check for an answer" asks again), when the card closes, or when the person leaves the page.
    const tmd = new Map();
    const threadRead = async (id) => {
      const i = find(id), o = askeeOf(i, ctx.lead), k = `thread:${id}`;
      if (!o || !notes.get(k)?.open) return false;
      const res = await Promise.resolve(ctx.api(`/api/studio/agents/${encodeURIComponent(o.address)}/conversation`, { fresh: true, signal })).catch(() => null);
      const cur = notes.get(k);
      if (signal.aborted || !cur?.open) return false;
      if (!res || res.ok === false) {
        const why = res?.why ? `The conversation couldn't be read: ${String(res.why).replace(/[.\s]+$/, "")}.` : "The conversation couldn't be read just now.";
        if (cur.why === why) return false;
        notes.set(k, { ...cur, why }); return true;
      }
      const msgs = threadOf(res.messages, i.id), canSend = res.canSend === true, key = JSON.stringify(msgs);
      const question = cur.heldQuestion;
      const arrived = question && msgs.filter(m => ["me", "user"].includes(m.from) && m.text?.trim() === question.text).length > question.before;
      if (key === cur.key && !cur.why && cur.canSend === canSend && !arrived) return false;
      for (const m of msgs) {
        if (m.from !== "agent" || tmd.has(m.text)) continue;
        tmd.set(m.text, await bodyHtml(m.text, ctx, signal)); if (signal.aborted) return false;
      }
      notes.set(k, { ...notes.get(k), msgs: msgs.map((m) => (m.from === "agent" ? { ...m, html: tmd.get(m.text) } : m)), key, why: null, canSend,
        ...(arrived && notes.get(k)?.heldQuestion === question ? { heldQuestion: null, ...(notes.get(k)?.status === question.status ? { status: null, warn: false } : {}) } : {}),
        ...(canSend ? {} : { status: res.why ?? "Sending to agents isn't turned on for this machine.", warn: false }) });
      return true;
    };
    let threadTimer = /** @type {any} */ (null);
    /** The thread's agent is still working, or at a choice in its terminal (the roster's last read; unknown counts as not busy). */
    const ownerBusy = (id) => { const i = d?.items?.find((x) => keyOf(x) === id), o = i ? askeeOf(i, ctx.lead) : null;
      return ["working", "needs-input"].includes(o ? notes.get("activity")?.get?.(o.address) : null); };
    const threadPoll = () => {
      clearTimeout(threadTimer);
      threadTimer = setTimeout(async () => {
        const k = `thread:${r.open}`, th = r.open ? notes.get(k) : null;
        if (signal.aborted || !th?.open) return;
        // Its asker has left (a read since showed senderGone): nobody is there to answer, so a thread already being read stops now.
        if (d?.items?.find((x) => keyOf(x) === r.open)?.senderGone) return;
        if (Date.now() > (th.until ?? 0)) { notes.set(k, { ...th, idle: true }); draw(); return; }
        if (globalThis.document?.visibilityState !== "hidden" && await threadRead(r.open) && !signal.aborted) draw();
        // The agent has replied and isn't still working or at a choice in its terminal: stop. A new question (or Check again) starts the
        // reads again. An interim line ("The files are under…") between tool calls isn't the end of the answer.
        if (notes.get(k)?.msgs?.at(-1)?.from === "agent" && !notes.get(k)?.heldQuestion && !ownerBusy(r.open)) return;
        if (!signal.aborted) threadPoll();
      }, threadDelay(r.open ? notes.get(`thread:${r.open}`) : null));
      threadTimer?.unref?.();
    };
    signal.addEventListener("abort", () => clearTimeout(threadTimer), { once: true });
    // A re-entry (a decision elsewhere, a list read) resumes the thread's clock, so the back-off and the 10-minute bound don't
    // restart on every full redraw; a question or Check again starts them afresh.
    const threadGo = async (id, { resume = false } = {}) => {
      const th = notes.get(`thread:${id}`), keep = resume && th?.since && th?.until && !th.idle;
      if (resume && th?.idle) return;
      notes.set(`thread:${id}`, { ...(th ?? { msgs: null }), open: true, until: keep ? th.until : Date.now() + THREAD_FOR_MS, since: keep ? th.since : Date.now(), idle: false });
      draw();
      if (await threadRead(id) && !signal.aborted) draw();
      if (!signal.aborted && (notes.get(`thread:${id}`)?.heldQuestion || notes.get(`thread:${id}`)?.msgs?.at(-1)?.from !== "agent" || ownerBusy(id))) threadPoll();   // answered and done: nothing to wait for
    };
    // A refused send is drawn again here, from this page's read, never by entering the view again: a fresh read could be refused
    // too (the write emptied the shared cache), and the card and its words would go with it.
    // A fresh root, so a button the click changed ("Sending…", disabled) comes back as drawn.
    // What the person is looking at is read before the fresh root empties the list (the view would scroll to the top), so the draw holds it.
    // The fresh root would drop keyboard focus, so it goes back to the same control: the pressed choice, or whatever in this list the
    // person moved on to while the answer was being sent (with their caret). A draw that focused the next card keeps that.
    let clicked = /** @type {any} */ (null);
    const keepHere = (/** @type {any} */ button) => { if (signal.aborted) return;
      const doc = globalThis.document, now = /** @type {any} */ (doc?.activeElement), at = now && now !== doc.body ? (el.contains(now) ? now : null) : button;
      const keyed = (/** @type {any} */ x) => JSON.stringify({ ...x?.dataset, ...(x?.type === "radio" ? { value: x.value } : {}) });   // a group's radios share their data
      const key = keyed(at);
      const was = placeOf(); if (was) stillAt = { was, at: Date.now() };
      root = mount(el); draw();
      if (key === "{}" || doc?.activeElement !== doc?.body) return;
      const same = /** @type {any} */ ([...(el.querySelectorAll?.(at.localName) ?? [])].find((x) => keyed(x) === key));
      same?.focus({ preventScroll: true });
      if (typeof at.selectionStart === "number") same?.setSelectionRange(at.selectionStart, at.selectionEnd);
    };
    // Signed in or out (session.mjs): Decide and Send follow it in place, and a draft being written stays. Signed in again (another tab,
    // say): a card's "You've been signed out" line goes, its words stay, and Decide is back.
    session.addEventListener("change", () => {
      if (signal.aborted) return;
      if (!isSignedOut()) signedBackIn(notes);
      draw();
    }, { signal });
    // After an answer, the card changes in place (no blank list and no wait on a fresh read from Core before it shows): a fresh
    // root, so the pressed button comes back as drawn, the card drawn from what the answer recorded, then a quiet re-read behind it (reread
    // draws in place and never over a newer write).
    let nextOpen = /** @type {string | null} */ (null);
    const act = async (fn) => { const button = clicked; const res = await fn(); if (res === "signedout") { keepHere(button); return res; } fresh(); keepHere(button);
      // The next card opens (its body is read on entry); with none left, the answered one just closes, in place.
      if (nextOpen !== null && !signal.aborted) { const k = nextOpen; nextOpen = null; if (k) { reenter(ctx.href({ needs: { ...r, open: k } })); return res; } filterTo({ open: "" }); }
      void reread(); return res; };
    // A pressed answer says so at once: "Sending…", busy, and no second press.
    const pressed = (t) => { t.disabled = true; t.setAttribute?.("aria-busy", "true"); t.textContent = ANSWER_WORDS.sending; };
    const find = (id) => d.items.find((x) => keyOf(x) === id);
    // A card's place and the one after it as the person sees them: the last draw's order (Current groups by workstream), else the list's.
    // A long list draws only its first cards, so the cards not drawn yet come after the drawn ones, in the list's order: the next card after
    // the last drawn one is the first undrawn, never the one before it.
    const placeIn = (/** @type {string} */ id) => {
      const sh = lists().shown, drawn = viewState(d.viewKey).placed?.[r.layer]?.order;
      const order = Array.isArray(drawn) && drawn.includes(id)
        ? [...drawn.map((k) => sh.find((x) => keyOf(x) === k)).filter(Boolean), ...sh.filter((x) => !drawn.includes(keyOf(x)))] : sh;
      const at = order.findIndex((x) => keyOf(x) === id);
      return { at0: sh.findIndex((x) => keyOf(x) === id), after0: at < 0 ? null : order[at + 1] ?? order[at - 1] ?? null };
    };
    // A question asked from a card vanished after a reload, because the thread lived only in this
    // page's memory. The thread is the owner's own conversation (threadOf), so an opened card with no thread state reads it once: if it holds
    // this item's thread, the card shows it again (and keeps reading while it waits on the agent); if not, the card is as it was. Once per
    // card per page.
    const peeked = new Set();
    const threadPeek = async (id) => {
      if (peeked.has(id)) return; peeked.add(id);
      const i = find(id), o = i && !i.senderGone ? askeeOf(i, ctx.lead) : null;
      if (!o || notes.get(`noconv:${o.address}`)) return;
      const res = await Promise.resolve(ctx.api(`/api/studio/agents/${encodeURIComponent(o.address)}/conversation`, { signal })).catch(() => null);
      if (signal.aborted || !res || res.ok === false || notes.get(`thread:${id}`)) return;
      if (!threadOf(res.messages, i.id).length) return;   // never asked about here: nothing to show, and no box is opened
      // Its asker may have left while the conversation was read (a newer read marks the card): no thread to restore then.
      if (!find(id) || find(id).senderGone) return;
      threadGo(id);
    };
    if (r.open && notes.get(`thread:${r.open}`)?.open && !find(r.open)?.senderGone) threadGo(r.open, { resume: true });   // the card's thread stays open across a re-entry (a decision, a read)
    else if (r.open && !notes.get(`thread:${r.open}`)) threadPeek(r.open);
    // A confirmed move changes one card. Keep its siblings (and their drafts) mounted while the sidebar/counts refresh.
    // keyed: this request came from L, read when its click started (each request its own), so a click that confirms first never takes it.
    const moved = async (button, id, res, keyed = false) => {
      if (res?.signedOut === true) { keepHere(button); return; }   // nothing moved; the band says Sign in
      fresh();
      if (signal.aborted) return;
      const card = button.closest(".ask-card");
      const { at0, after0 } = placeIn(id), it0 = find(id);
      if (res.ok === true && ["later", "withdrawn"].includes(res.record?.layer) && r.layer === "current")
        (viewState(d.viewKey).away ??= new Map()).set(id, { at: typeof res.record?.at === "string" ? res.record.at : new Date().toISOString(), gone: false });
      // Back in Current (Bring back): it's shown there again, this visit too.
      if (res.ok === true && res.record?.layer === "current") viewState(d.viewKey).away?.delete(id);
      if (res.ok === true && res.record?.layer === "later" && r.layer !== "later" && it0)
        notes.set("saved:last", { key: id, id: it0.id, machine: it0.machine ?? null, title: it0.title ?? "", layer: r.layer, at: Date.now(), savedAt: typeof res.record?.at === "string" ? res.record.at : null });
      // An update's Acknowledge or Hide (this Studio's own record of it): its own plain line.
      if (res.ok === true && ["acknowledged", "hidden"].includes(res.record?.layer) && it0)
        notes.set("update:last", { key: id, title: it0.title ?? "", hidden: res.record.layer === "hidden", layer: r.layer, at: Date.now() });
      if (res.ok === true && res.id === (find(id)?.id ?? id) && ["current", "later", "withdrawn", "acknowledged", "hidden"].includes(res.record?.layer)
        && card && d.items.filter(inStream).some((i) => keyOf(i) !== id && lists().shown.some((x) => keyOf(x) === keyOf(i)))) {
        d.items = d.items.filter((i) => keyOf(i) !== id); summary = null;
        const byKeys = keyed;
        if (r.open !== id && !triageFocus.has(d.viewKey)) triageFocus.set(d.viewKey, Math.max(0, at0));   // the next card takes its place; a triage key keeps its own
        // The list without it first; then, when it was the open card, the next one opens (or, with none left, it just closes).
        const wasOpen = r.open === id;
        // Triage keys open the next card; a click closes this one and opens nothing (the page stays still).
        if (wasOpen && (!after0 || !byKeys)) filterTo({ open: "" }); else draw();
        if (wasOpen && after0 && byKeys) { focusChoiceFor = keyOf(after0); ctx.refreshSidebar?.()?.catch?.(() => {}); reenter(ctx.href({ needs: { ...r, open: keyOf(after0) } })); return; }
        try {
          await ctx.refreshSidebar?.();
          const newer = await load(ctx, r.layer, r.window ?? ""); if (signal.aborted) return;
          summary = summaryFor(newer); draw();
          if (newer.ok !== false && newer.known) badge(newer);   // a failed re-read keeps the last badge - the title's own reader may have just written its "?"
        } catch { /* The confirmed card stays moved; the next ordinary read can retry the sidebar. */ }
        return;
      }
      // Refused (a 409, say): the card stays, with the server's words on it (FYI's Later failed silently).
      if (res?.ok === false) { draw(); return; }
      reenter(location.pathname + location.search);
    };
    // A quick answer (a permission prompt's pick; a closed card never answers) never saves a Standing decision the person
    // didn't see: the Saves-as and "Agents keep following this" controls are only on the open card. So a quick path sends one-time, unless
    // the person set the kind themselves on that card (a dkind note).
    // With the daemon overloaded, a Decide waited with no word on the page (the
    // proxy can cut a long request, and its error read as 'refused'). Now a write gives up after answerTiming.writeMs and says it isn't confirmed;
    // the page then checks once on its own (recheckMs later) by sending the same answer again (same operation id and revision: Core takes it at most once,
    // and an answer that already landed comes back closed), and says plainly whether it was saved. The choice is kept throughout.
    // fromKey: this answer came from A (a triage key), carried by that call and by its own automatic check, never by any other call (a click
    // on Decide with the same choice included), so only A's answer opens the next card.
    const answer = async (i, body, { quick = false, again = false, done = false, already = false, step = false, decided = undefined, fromKey = false } = {}) => {
      // The card's newest answer; a step's tick answers one question under its own turn, so it never stands down A or Already done.
      const turn = {}; if (!step) latestAnswer.set(keyOf(i), turn);
      // An answer sent another way (Decide) replaces a held one; the hold's own send has already let go. A step's tick never does: it answers
      // one question under its own hold, so Already done held on the same card still goes (0.8.8: a step's send dropped it, unsaid).
      if (!step) unhold(keyOf(i));
      // One operation id per intended answer at this revision: re-opening a changed item makes a new one.
      const key = `op:${keyOf(i)}:${i.revision}:${JSON.stringify(body)}`;
      const op = ctx.store.get(key) ?? opId(); ctx.store.set(key, op);
      // Already done and a step's tick aren't decisions: they carry none (the server writes no record for them either).
      // A held press sends what its hold line said at the press (decided), never what a read that landed during the hold would make it.
      const dec0 = already || step || stepsOnly(i) ? null : decided !== undefined ? decided : decisionOf(i, notes, body.choices ?? {});
      const dec = dec0 && quick && !notes.has(`dkind:${keyOf(i)}`) ? { ...dec0, kind: "one-time" } : dec0;
      const sent = await writeApi("/api/places/needs/answer", { method: "POST", signal: AbortSignal.timeout(answerTiming.writeMs), body: { id: i.id, revision: i.revision, operationId: op, viewKey: viewOf(i), ...body,
        // A step's tick carries the shape and the answers the page drew: the server takes it at Core's current revision only while nothing but
        // other steps' done changed since (CodeRabbit on #5538).
        ...(step && typeof i.shape === "string" ? { shape: i.shape, seen: i.ask?.answers ?? {} } : {}),
        ...(dec ? { decision: { ...(dec.title ? { title: dec.title } : {}), kind: dec.kind, ...(dec.kind === "standing" && dec.reach ? { reach: dec.reach.level } : {}) } } : {}), ...(i.machine ? { machine: i.machine } : {}) } });
      // "unread" (the item couldn't be read first, so THIS send went nowhere) is a definite no only for a first answer. After an unconfirmed
      // one (the automatic check, or the card still holding its receipt) an earlier send may have landed, so it stays unconfirmed.
      const recheck = again || notes.get(keyOf(i))?.answerUnconfirmed === true;
      const res = recheck && sent?.outcome === "unread" ? { ...sent, outcome: "unknown" } : sent;
      // The steps' receipt reads Core's answers as it returns them: "All N done" only when every step is, else how many were (an earlier
      // Not yet from another surface stays one; CodeRabbit on #5538).
      const stepAnswers = { ...(res?.item?.ask?.answers ?? {}), ...(body.choices ?? {}) }, stepsN = stepsOf(i).length;
      const doneN = stepsOf(i).filter((q) => stepAnswers[q.id] === "done").length;
      const allSteps = step && stepsOnly(i) ? (doneN === stepsN ? `${NWORDS.stepsAll(stepsN)}.` : `${NWORDS.stepsDone(doneN, stepsN)}.`) : null;
      const allDone = !!allSteps && doneN === stepsN;
      // Decided only when the item Core returns after the answer is closed (the server's own cache rule).
      // An item still open keeps its remaining questions usable; a sent answer whose item couldn't be read afterwards is unconfirmed.
      // The check after an unconfirmed answer: the first one landed only when Core's closed item holds THIS answer. The server answers every closed item 'changed', whoever closed it (Slack, another person, the agent, a withdraw).
      // A closed item holding THIS answer is this answer landing, on the automatic check or on any send (a second tab, a re-send).
      // An earlier answer to this card that's still unconfirmed (A whose check a newer Decide stood down) is accounted for here too: a closed
      // item holding it is that answer landing, said with its own words, and an unconfirmed result keeps it for Check.
      const prior = notes.get(keyOf(i)), earlier = prior?.answerUnconfirmed === true ? [prior.replay?.body, ...(prior.earlier ?? [])].filter((b) => b && JSON.stringify(b) !== JSON.stringify(body)) : [];
      const heldBody = !res.ok && res.outcome === "changed" && res.item?.open === false ? (holdsAnswer(res.item, body) ? body : earlier.find((b) => holdsAnswer(res.item, b)) ?? null) : null;
      const landed = !!heldBody;
      const words = already ? NWORDS.alreadyWords : allSteps ?? answerWords(i, heldBody ?? body, done);
      const closed = landed || (res.ok && (res.outcome === "recorded" || res.outcome === "already") && res.item?.open === false);
      // A newer answer to this card went out while this one was on its way: its reply (or this one's own check) says what happened. This one
      // decides nothing then, unless Core's closed item holds it (it landed first): the newer one's receipt, or its check, stays.
      if (!step && latestAnswer.get(keyOf(i)) !== turn && !closed) return notes.get(keyOf(i))?.outcome;
      // Closed WITHOUT this answer (canceled, or someone else's answer): nothing was sent, and the item leaves the list, so the card would
      // go with the person's words. Its receipt stays in this view, with the words they can copy; an old item is never answered.
      // Answered already in the other place (the person's conversation, Studio, or elsewhere): said where and when, with the words
      // given there, never as a failure; nothing was sent.
      const was = !landed && !res.ok && res.outcome === "changed" && res.already && typeof res.already.place === "string" ? res.already : null;
      const { at0, after0 } = placeIn(keyOf(i));
      // A refusal after part of the answer went (another tab answered the rest in between) that left the ask closed is kept the same way:
      // the card leaves the list, so its unsent words stay here, with Copy.
      // Picks with words that a server without words-with-picks took (a rollback after this page read the list): Core holds the bare
      // option for the words' question, so the words went nowhere. The answer stands; the words stay on its receipt, with Copy.
      // What Core holds for the words' question says whether they went: a current server keeps "<label>: <words>" as a typed reply; the
      // bare option means they went nowhere; nothing there (an item read before the write, as another machine's snapshot can be) can't tell.
      const sentWithPick = typeof body.textFor === "string" && typeof body.text === "string" && body.text.trim() ? body.text.trim() : "";
      const heldFor = sentWithPick ? res.item?.ask?.answers?.[/** @type {string} */ (body.textFor)] : undefined;
      const wordsLanded = !!sentWithPick && typeof heldFor?.text === "string";
      const dropped = res.ok && sentWithPick && typeof heldFor === "string" ? sentWithPick : "";
      const notSent = !landed && !was && !res.ok && (res.outcome === "changed" || res.partlySent === true) && res.item?.open === false;
      // An answer in the person's own words may be one of Your replies now, confirmed on its first send or found landed on a retry: its
      // count is read again on the next sidebar draw (the sidebar reads it only while it has none).
      if (closed && typeof body.text === "string" && body.text.trim()) { primingReplies = null; repliesCount = null; }
      // A step ticked (a partial answer): it reads Done at once, before the next read carries Core's answer.
      // Only a Done ticks a step; its Not yet is that step's answer, shown as such.
      // Any other option Core confirmed (its returned item holds it) shows as that answer at once too (CodeRabbit on #5538).
      if (!closed && step && res.ok) for (const [q, o] of Object.entries(body.choices ?? {})) {
        if (o === "done") ticked.add(`${keyOf(i)}\n${q}`);
        else if (res.item?.ask?.answers?.[q] === o) stepAnswered.set(`${keyOf(i)}\n${q}`, o);
      }
      // The card as Core holds it after a step's tick (its revision and answers): the server took the tick only while nothing but steps
      // changed, so an answer held on the card meanwhile (Already done) goes at that revision, never refused as changed (0.8.8).
      if (!closed && step && res.ok && res.item && typeof res.item.revision === "string") {
        const cur = d.items.find((x) => keyOf(x) === keyOf(i));
        if (cur) { cur.revision = res.item.revision; if (res.item.ask?.answers && cur.ask) cur.ask = { ...cur.ask, answers: { ...res.item.ask.answers } }; }
      }
      notes.set(keyOf(i), was ? { outcome: "elsewhere", title: i.title, layer: r.layer, workstream: i.workstream, words: typeof was.words === "string" ? was.words : "",
          place: was.place, at: typeof was.at === "string" ? was.at : null, asker: agentName(i.asker ?? i.from, pageNamed),
          typed: typeof body.text === "string" && body.text.trim() ? body.text.trim() : (Object.keys(body.choices ?? {}).length ? words.replace(/\.$/, "") : "") }
        : closed ? { outcome: landed ? "already" : res.outcome, at: Date.now(), words, ...(dropped ? { wordsDropped: dropped } : {}), ...(goneToldOf(i) ? { goneTold: goneToldOf(i) } : {}), ...(done || already || allDone ? { done: true } : {}), ...(already ? { alreadyDone: true } : {}), attribution: recordedAnswerAttribution(res.item), sentTo: res.sentTo,
          ...(res.kept === true ? { kept: true } : res.delivered === true ? { delivered: true } : {}), ...(res.toConversation === true ? { toConversation: true, ...(res.notNotified === true ? { notNotified: true } : {}) } : {}), ...(res.passedOn === true ? { passedOn: true, judge: !!body.text } : {}), sentWho: res.item?.from ?? i.from, title: i.title, layer: r.layer,
          ...(res.repair && typeof res.repair === "object" ? { repair: res.repair } : {}),
          ...(localAgentSender(i) ? { sender: localAgentSender(i) } : {}),
          ...(Array.isArray(i.holdsUpIds) && typeof i.holdsUpIds[0] === "string" ? { unblocks: i.holdsUpIds[0] } : {}),
          ...(res.next && typeof res.next === "object" ? { next: res.next } : {}),
          ...(res.decision?.id ? { decision: { id: res.decision.id, title: res.decision.title ?? null } } : {}), ...(typeof res.decisionWhy === "string" ? { decisionWhy: res.decisionWhy } : {}) }
        : notSent ? { outcome: "notsent", answerNotSent: true, title: i.title, layer: r.layer, workstream: i.workstream, why: res.why ?? "This is closed now, so your answer wasn't sent.",
            typed: typeof body.text === "string" && body.text.trim() ? body.text.trim() : (Object.keys(body.choices ?? {}).length ? words : "") }
        : res.ok && !res.item ? { outcome: "unknown", answerUnconfirmed: true, title: i.title, layer: r.layer, workstream: i.workstream, why: again ? NOT_SAVED : CHECKING }
        : res.ok ? { outcome: "partial", why: res.outcome === "already" ? "That was already answered. The rest still waits on you."
          : res.decision?.title ? NWORDS.partialSaved(res.decision.title)
          : typeof res.decisionWhy === "string" && res.decisionWhy ? `Recorded. The rest still waits on you. ${res.decisionWhy}` : "Recorded. The rest still waits on you." }
        // The door refused it (signed out). It never ran; the words and choice stay, and the card says so.
        : res.signedOut === true ? { outcome: "signedout" }
        : (() => { const outcome = res.outcome ?? (res.status === 0 || res.status >= 500 ? "unknown" : res.status === 409 ? "changed" : res.status === 404 ? "gone" : "refused");
          // An unconfirmed answer (unknown, or a timeout) keeps its receipt too, so if Core closed the item, the warning
          // and Check stay after the next list read drops it.
          return { outcome, why: outcome === "unknown" ? (again ? NOT_SAVED : CHECKING) : outcome === "unread" ? ANSWER_WORDS.notSent : res.why || ANSWER_WORDS.notSent,
            // A late pick: kept as a receipt (as a not-sent answer is), so the line stays when the prompt's card leaves the list.
            ...(outcome === "ended" ? { answerNotSent: true, title: i.title, layer: r.layer, workstream: i.workstream, agent: agentName(i.asker ?? i.from, pageNamed),
              ...(typeof res.terminalOf === "string" && res.terminalOf && !i.machine ? { terminalOf: res.terminalOf } : {}) } : {}),
            ...(outcome === "unknown" ? { answerUnconfirmed: true, title: i.title, layer: r.layer, workstream: i.workstream } : {}) }; })());
      // An unconfirmed answer keeps what it sent (same item revision and body, so the same operation id, and the decision it sent), for Check to send it again.
      { const n = notes.get(keyOf(i)); if (n?.answerUnconfirmed === true) notes.set(keyOf(i), { ...n, replay: { i, body, quick, done, already, step, decided: dec0 }, ...(earlier.length ? { earlier } : {}) }); }
      // Words a part's answer went without stay apart from its status (the next answer replaces that), until the card closes; then
      // they go on its receipt. Words that land later (sent again) leave the list.
      // They're kept in this browser too (writeKept), so a reload keeps them, until the person dismisses them.
      const keepOff = (/** @type {Array<{ text: string, sure: boolean, edited?: boolean }>} */ off) => {
        if (off.length) notes.set(`off:${keyOf(i)}`, off); else notes.delete(`off:${keyOf(i)}`);
        // Whose they are: if the card leaves the list on a later read (answered in another session, say), they're still drawn, as a receipt.
        if (off.length) notes.set(`offOf:${keyOf(i)}`, { id: i.id, machine: i.machine, title: i.title, layer: r.layer, workstream: i.workstream, alsoIn: i.alsoIn }); else notes.delete(`offOf:${keyOf(i)}`);
        writeKept(i, off); };
      { const k = keyOf(i), n = notes.get(k);
        const off = [...(notes.get(`off:${k}`) ?? [])].filter((w) => !(wordsLanded && w.text === sentWithPick));
        if (n?.outcome === "partial" && sentWithPick && !wordsLanded && !off.some((w) => w.text === sentWithPick)) off.push({ text: sentWithPick, sure: !!dropped });
        // Words typed while an answer that closed the card was on its way weren't sent: the draft goes below, so they go on the receipt, with Copy.
        const late = closed ? String(notes.get(`own:${k}`) ?? "").trim() : "";
        if (late && late !== String(body.text ?? "").trim() && !off.some((w) => w.text === late)) off.push({ text: late, sure: true, edited: true });
        const receipt = closed || n?.answerNotSent === true || n?.outcome === "elsewhere";
        if (receipt && off.length && n) notes.set(k, { ...n, wordsOff: off });
        keepOff(off); }
      if (closed) { chosen.delete(keyOf(i)); notes.delete(`own:${keyOf(i)}`); clearDraft(i); sessionDecided(ctx, keyOf(i)); }
      // A partial answer that carried the person's words leaves the box, so they're never sent again as another question's answer: gone
      // with the answer when Core holds them, else to the card's note with Copy (didn't go, or can't tell). The picks that went leave too,
      // and their questions are answered. Words or picks the person changed while it was on its way are theirs and stay.
      if (!closed && notes.get(keyOf(i))?.outcome === "partial" && typeof body.text === "string" && body.text.trim()) {
        const k = keyOf(i), now = String(notes.get(`own:${k}`) ?? ""), left = { ...(chosen.get(k) ?? {}) };
        const went = [...Object.keys(body.choices ?? {}), ...(wordsLanded && body.textFor ? [body.textFor] : [])];
        for (const q of went) { if (left[q] === body.choices?.[q]) delete left[q]; answeredHere.add(`${k}\n${q}`); }
        const changed = now.trim() === body.text.trim() ? "" : now;
        // Words changed on their way were for the answer's own question (textFor). Answered now (its pick landed), they're kept apart,
        // with Copy: left in the box, the next Decide would send them as the remaining question's answer. Its question still open, they stay.
        const theirs = typeof body.textFor === "string" && (Object.hasOwn(body.choices ?? {}, body.textFor) || wordsLanded);
        if (changed.trim() && theirs) keepOff([...(notes.get(`off:${k}`) ?? []), { text: changed.trim(), sure: true, edited: true }]);
        const kept = theirs ? "" : changed;
        chosen.set(k, left);
        if (kept) notes.set(`own:${k}`, kept); else notes.delete(`own:${k}`);
        writeDraft(i, kept, left);
      }
      // It's in History now: the count goes up at once, and the next card takes its place (opened, when this one was).
      if (closed && r.layer !== "decided") {
        // Both quick scopes count local cards for the viewed person, not every card this team view can answer.
        const person = d.viewAddress ?? `${d.viewKey}@external`;
        const countedHere = !i.machine && i.assignee?.address === person && (!i.for || i.for.address === person);
        const alreadyInHistory = historyCount.scope === "history" && historyRead?.viewKey === d.viewKey
          && historyKey(historyRead.viewKey, historyRead.window?.days ?? 14) === historyCount.key
          && historyRead.items?.some((card) => keyOf(card) === keyOf(i));
        if (historyCount.key === historyKey(d.viewKey, 14) && !alreadyInHistory && (historyCount.scope === "history" || countedHere)) historyCount.since++;
        ctx.refreshSidebar?.()?.catch?.(() => {});
        // Triage keys move on to the next card; a click closes this one where it is and opens nothing (the page stays still).
        if (r.open === keyOf(i)) { nextOpen = after0 && fromKey && latestAnswer.get(keyOf(i)) === turn ? keyOf(after0) : ""; focusChoiceFor = nextOpen; }
        else if (at0 >= 0 && !triageFocus.has(d.viewKey)) triageFocus.set(d.viewKey, at0);
      }   // only a confirmed answer retires the draft
      // A closed item can't take this draft any more: its words move to the receipt above (shown, with Copy), not a hidden store.
      else if (notSent || was) { chosen.delete(keyOf(i)); notes.delete(`own:${keyOf(i)}`); clearDraft(i); }
      // Unconfirmed: check once, on its own, while this answer is still the card's latest word; then redraw whichever view is showing.
      if (!again && notes.get(keyOf(i))?.outcome === "unknown") {
        const mine = notes.get(keyOf(i)), here = location.href;
        // The same operation's last step: A's origin (fromKey) carries to here, so once this confirms it, the next card opens as on a first
        // send. A newer word on the card (Decide, Check), noted or still being sent (a newer turn), supersedes it, and the check doesn't run.
        const tm = /** @type {number | { unref?: () => void }} */ (setTimeout(async () => { const check = async () => { if (notes.get(keyOf(i)) !== mine || (!step && latestAnswer.get(keyOf(i)) !== turn)) return false; await answer(i, body, { quick, done, already, step, again: true, decided: dec0, fromKey }); return true; };
          // A step's check waits its card's turn, as every step send does, and looks again in that turn (CodeRabbit on #5538).
          if (!(await (step ? inTurn(keyOf(i), check) : check()))) return; fresh();
          const k = nextOpen; nextOpen = null;
          if (!signal.aborted) { if (k) reenter(ctx.href({ needs: { ...r, open: k } })); else draw(); }
          else if (location.href === here) ctx.go(location.pathname + location.search, { replace: true }); }, answerTiming.recheckMs));
        if (typeof tm === "object") tm.unref?.();   // in Node (the tests), a pending check never holds the process open
      }
      return notes.get(keyOf(i))?.outcome;
    };
    el.addEventListener("input", (e) => {
      // Search: every word must match, across the ref, title, who asked and the text. In place, as the person types.
      const qBox = /** @type {HTMLInputElement | null} */ (/** @type {Element} */ (e.target).closest?.("input[data-q]"));
      if (qBox && el.contains(qBox)) { filterTo({ q: qBox.value }); return; }
      // An answer in your own words is kept like a reply draft, so leaving Needs you and coming back doesn't lose it.
      const ownBox = /** @type {HTMLTextAreaElement | null} */ (/** @type {Element} */ (e.target).closest?.("textarea[data-own]"));
      if (ownBox && el.contains(ownBox)) {
        notes.set(`own:${ownBox.dataset.own}`, ownBox.value);
        if (ownBox.style) { ownBox.style.height = "auto"; ownBox.style.height = `${ownBox.scrollHeight + 2}px`; }   // one line that grows as it's written
        // A typed answer is what saves: the line follows it in place, without a redraw that would take the caret away. The span's text
        // is a property binding (no lit markers inside), so writing it here can't break the next render.
        const it = find(ownBox.dataset.own ?? ""), line = it && el.querySelector(`[data-dshown="${CSS.escape(ownBox.dataset.own ?? "")}"]`);
        if (it) writeDraft(it, ownBox.value, chosen.get(keyOf(it)) ?? {});   // kept in this browser as it's written
        if (line) line.textContent = decisionOf(it, notes, chosen.get(keyOf(it)) ?? {})?.shown ?? "";
        return;
      }
      const dt = /** @type {HTMLInputElement | null} */ (/** @type {Element} */ (e.target).closest?.("input[data-dtitle]"));
      if (dt && el.contains(dt)) { notes.set(`dtitle:${dt.dataset.dtitle}`, dt.value); return; }
      const dk = /** @type {HTMLInputElement | null} */ (/** @type {Element} */ (e.target).closest?.("input[data-dkind]"));
      if (dk && el.contains(dk)) { notes.set(`dkind:${dk.dataset.dkind}`, dk.checked ? "standing" : "one-time"); draw(); return; }   // its hint or Applies to follows
      const dr = /** @type {HTMLInputElement | null} */ (/** @type {Element} */ (e.target).closest?.("input[data-dreach]"));
      if (dr && el.contains(dr)) { notes.set(`dreach:${dr.dataset.dreach}`, dr.value); return; }
      const tq = /** @type {HTMLTextAreaElement | null} */ (/** @type {Element} */ (e.target).closest?.("textarea[data-tq]"));
      if (tq && el.contains(tq)) { notes.set(`tdraft:${tq.dataset.tq}`, tq.value); writeWords(find(tq.dataset.tq ?? ""), "question", tq.value); return; }
      const box = /** @type {HTMLTextAreaElement | null} */ (/** @type {Element} */ (e.target).closest?.("textarea[data-reply]")); if (!box || !el.contains(box)) return;
      // An emptied draft is kept as '' (not deleted), so an old failed text never comes back as a fallback.
      notes.set(`draft:${box.dataset.reply}`, box.value); writeWords(find(box.dataset.reply ?? ""), "reply", box.value);
      notes.set(`ask-open:${box.dataset.reply}`, true);   // a box being written in stays open through an in-place draw, even emptied
    });
    // Rename's end: Save keeps the typed title (an emptied one goes back to the proposal's), Cancel puts back the one before; focus returns
    // to Rename.
    const titleDone = (/** @type {string} */ k, /** @type {boolean} */ keep) => {
      const was = notes.get(`dtitle-was:${k}`);
      if (!keep) { if (was?.had) notes.set(`dtitle:${k}`, was.title); else notes.delete(`dtitle:${k}`); }
      else if (!String(notes.get(`dtitle:${k}`) ?? "").trim()) notes.delete(`dtitle:${k}`);
      notes.delete(`dedit:${k}`); notes.delete(`dtitle-was:${k}`); draw();
      /** @type {HTMLElement | null} */ (el.querySelector(`[data-dedit="${CSS.escape(k)}"]`))?.focus();
    };
    // Cards whose answer is in flight on this page: a second press sends nothing until it's done.
    const deciding = new Set();
    // Whether the person has words on this card (in its box, or kept from before): a pick that can't carry them doesn't go.
    const wordsOn = (/** @type {any} */ it) => { const k = keyOf(it), typed = /** @type {HTMLTextAreaElement | null} */ (el.querySelector(`textarea[data-own="${CSS.escape(k)}"]`))?.value;
      if (typeof typed === "string") notes.set(`own:${k}`, typed);
      return !!String(notes.get(`own:${k}`) ?? "").trim(); };
    // One press on an open card (onePressOf), and A there: the answer is held undoMs with Undo, then sent. What the fold holds goes with it:
    // the person's words (never dropped), for the card's one question, and the switch once they've turned it on; the row and the hold
    // line say so. The fold is locked while the answer is held (inert), so what goes is what the line said. before() runs as it sends
    // (A's move to the next card).
    const pressAnswer = (/** @type {any} */ it, /** @type {string} */ q, /** @type {string} */ o, /** @type {() => (boolean | void)} */ before = () => {}) => {
      const k = keyOf(it), typed = /** @type {HTMLTextAreaElement | null} */ (el.querySelector(`textarea[data-own="${CSS.escape(k)}"]`))?.value;
      if (typeof typed === "string") notes.set(`own:${k}`, typed);
      // sendingNow outlives the page (deciding doesn't): an answer still on its way from before a navigation refuses a second one.
      if (deciding.has(k) || holds.has(k) || sendingNow.has(k)) return;
      // Signed out (session.mjs): a press would send, so it signs in instead, as Decide's "Sign in to send" does; the words stay kept.
      if (isSignedOut()) { signIn(); return; }
      const own = String(notes.get(`own:${k}`) ?? "").trim(), shown = foldShown(k, own);
      // A server that doesn't say it sends words with a pick (an older one, after a rollback) would send the pick alone: nothing goes.
      if (own && d?.wordsWithPicks !== true) { notes.set(k, { outcome: "refused", why: ANSWER_WORDS.reloadForWords }); draw(); return; }
      const body = own ? { choices: { [q]: o }, text: own, textFor: q } : { choices: { [q]: o } };
      // The hold has ended: Sending… in its place (no Undo), the answers locked, until the reply settles.
      // What it saves as, fixed at the press, as the hold line says it: Standing only with the reach shown then.
      const carries = foldCarries(it, notes, shown), at = decisionOf(it, notes, body.choices);
      const decided = at && at.kind === "standing" && !carries.standing ? { ...at, kind: "one-time", reach: null } : at;
      // As the hold ends its Undo is drawn away: focus on it moves to the card's own head first (no scroll), so it never falls to the page and
      // the card the person is reading keeps its place as the answer goes (placeOf follows the focused card, as it does after Decide).
      const send = async () => { const fromKey = before() === true;
        const undo = globalThis.document?.activeElement;
        if (undo?.matches?.(`[data-undo="${CSS.escape(k)}"]`)) /** @type {HTMLElement | null | undefined} */ (el.querySelector?.(`.hd[data-open="${CSS.escape(k)}"]`))?.focus?.({ preventScroll: true });
        pressWith.delete(k); deciding.add(k); sendingNow.add(k); liveDraw?.();
        try { await act(() => answer(it, body, { quick: !shown, decided, fromKey })); } finally { deciding.delete(k); sendingNow.delete(k); pressing.delete(k); } };
      pressing.set(k, o); pressWith.set(k, carries);
      if (holdAnswer(k, send)) { draw(); /** @type {HTMLElement | null | undefined} */ (el.querySelector?.(`[data-undo="${CSS.escape(k)}"]`))?.focus?.(); }
    };
    el.addEventListener("click", async (e) => {
      const at = /** @type {Element} */ (e.target);
      // A click anywhere in a clipped reading opens the rest (a link in it still goes where it says; selecting text doesn't open it).
      const clip = /** @type {HTMLElement | null} */ (at.closest?.("[data-clip]") ?? null);
      if (clip?.dataset?.clip && el.contains(clip) && !at.closest?.("a,button") && !String(globalThis.getSelection?.() ?? "")) { showAll.add(clip.dataset.clip ?? ""); draw(); return; }
      // The background fold keeps its state across draws (the details element toggles itself).
      const sum = /** @type {HTMLElement | null} */ (at.closest?.("summary[data-bg]") ?? null);
      if (sum?.dataset?.bg !== undefined && sum.parentElement && el.contains(sum)) { const k = sum.dataset.bg ?? "", wasOpen = /** @type {HTMLDetailsElement} */ (sum.parentElement).open; wasOpen ? bgOpen.delete(k) : bgOpen.add(k); return; }
      const t = /** @type {HTMLButtonElement} */ (/** @type {Element} */ (e.target).closest("button,[data-open]")); if (!t || !el.contains(t)) return;
      clicked = t;
      // A link in a card's head (its workstream, a mission) goes where it says; it doesn't also open the card.
      if (t.dataset.open !== undefined && /** @type {Element} */ (e.target).closest?.("a")) return;
      const ds = t.dataset;
      // The filters, in place (filterTo): a chip, the order, Clear filters; and the page's own Show buttons.
      if (ds.f !== undefined) { filterTo(ds.f === "fresh" ? { new: ds.v ? "1" : "" } : { [ds.f]: ds.v || (ds.f === "stream" ? "all" : "") }); return; }
      if (ds.unlater) {
        const sv = notes.get("saved:last"); if (!sv || sv.key !== ds.unlater) return;
        t.disabled = true;
        const res = await writeApi("/api/places/needs/layer", { method: "POST", body: { id: sv.id, layer: "current", viewKey: viewOf(null), ...(sv.machine ? { machine: sv.machine } : {}), ...(sv.savedAt ? { ifSavedAt: sv.savedAt } : {}) } });
        // Refused: the card stays in Saved for later, so its line stays, saying why. Undo is there to try again only while the save it
        // describes is still the record: it names that save (ifSavedAt), so when it's gone or changed (brought back, saved again or declined,
        // elsewhere), Studio refuses it as changed (409) and this Undo ends; a retry after a passing failure never undoes a newer save.
        // A newer save while this Undo was out has its own line now: this answer never replaces or clears it (an older 503 over a newer
        // save's line, CodeRabbit on #5662). The card this Undo brought back still comes back.
        // The same save, not the same object: a refusal keeps a copy of it (with why), and a second Undo on it may be out too.
        const cur = notes.get("saved:last"), still = !!cur && cur.key === sv.key && cur.at === sv.at;
        if (res?.ok === false) { const ended = res.status === 404 || res.status === 409; if (still) { notes.set("saved:last", { ...sv, refused: res.why || NWORDS.undoRefused, ended }); t.disabled = ended; draw(); } return; }
        if (still) notes.delete("saved:last");
        viewState(d.viewKey).away?.delete(sv.key); fresh(); ctx.refreshSidebar?.()?.catch?.(() => {});
        ctx.go(location.pathname + location.search, { replace: true }); return;
      }
      if (ds.sort) { filterTo({ sort: ds.sort === "important" ? "important" : "" }); return; }
      if (ds.clear !== undefined) { filterTo({ kind: "", new: "", from: "", q: "", stream: "all" }); return; }
      if (ds.filters !== undefined) { filtersOpen = !filtersOpen; draw(); return; }
      if (ds.showheld !== undefined) { showHeld(); await redraw(); return; }
      if (ds.moreCards !== undefined) { viewState(d.viewKey).expanded = true; draw(); return; }
      if (ds.window) { ctx.go(ctx.href({ needs: { ...r, open: "", window: ds.window } })); return; }
      if (ds.focusreply) {
        // Ask is a note, never the own-words answer submitted through Decide.
        notes.set(`ask-open:${ds.focusreply}`, true); draw();
        const box = el.querySelector(`textarea[data-reply="${CSS.escape(ds.focusreply)}"]`);
        if (box) box.focus(); else ctx.go(ctx.href({ needs: { ...r, open: ds.focusreply } }), { replace: true });
        return;
      }
      if (ds.send || ds.resend) {
        const id = ds.send || ds.resend, prev = notes.get(`reply:${id}`);
        const text = ds.send ? /** @type {HTMLTextAreaElement | null} */ (el.querySelector(`textarea[data-reply="${CSS.escape(id)}"]`))?.value.trim() : prev?.text;
        if (!text) { notes.set(`reply:${id}`, { id, outcome: "failed", why: "Write your reply first" }); draw(); return; }
        // One operation id per card and text: a Retry or a lost answer is answered from Core's record, never sent twice.
        // An operation id is reused only to retry an UNCONFIRMED send of the same words; once a send is confirmed or
        // definitely refused, the next Send of those words is a new note with a new id.
        const k = `reply-op:${id}:${text}`, reusedOp = ctx.store.get(k) != null, op = ctx.store.get(k) ?? opId(); ctx.store.set(k, op);
        notes.set(`draft:${id}`, text);
        const sentFrom = find(id);   // the card as it was sent: it can leave the list (Later, another tab) before the answer comes
        const attempt = opId();   // each send is its own attempt, even when it reuses an unconfirmed operation id
        notes.set(`reply:${id}`, { id, op, attempt, outcome: "sending", text });
        draw();   // the card's status says Sending…
        const box = /** @type {HTMLTextAreaElement | null} */ (el.querySelector(`textarea[data-reply="${CSS.escape(id)}"]`)); if (box) box.disabled = true; t.disabled = true; t.textContent = "Sending…";
        // Bound to the revision this card showed.
        const res = await writeApi("/api/places/needs/reply", { method: "POST", body: { id: find(id)?.id ?? id, text, operationId: op, viewKey: viewOf(find(id)), revision: find(id)?.revision ?? null, ...(find(id)?.machine ? { machine: find(id).machine } : {}) } });
        const confirmed = res.ok === true && res.outcome === "sent" && typeof res.at === "string" && Number.isFinite(Date.parse(res.at));
        // "unread": the server couldn't read the item first, so nothing was sent (a definite no, whatever its status).
        // A retry of an unconfirmed send (its operation id reused) may have landed before: "unread" stays uncertain then.
        const uncertain = (res.outcome !== "unread" || reusedOp) && (res.status === 0 || res.status >= 500 || res.outcome === "unknown" || (res.ok !== false && !confirmed));
        // A late answer touches only what is still ITS OWN. A newer send of the same words may have taken this card's
        // status, draft and operation slot since; its retry protection and draft must survive an older callback's confirmation.
        // 'own' is the ATTEMPT, not the operation id. The latest attempt sets the status; an older attempt of the
        // SAME operation may only confirm it (the note was sent), and a confirmed operation never goes back to unconfirmed or failed.
        const cur = notes.get(`reply:${id}`);
        const own = cur?.attempt === attempt || (confirmed && cur?.op === op);
        const keepSent = cur?.op === op && cur.outcome === "sent" && !confirmed;
        if (own && !keepSent) notes.set(`reply:${id}`, { id, op, attempt: cur?.attempt ?? attempt, text, ...(confirmed ? { outcome: "sent", at: res.at, kind: res.kind } : res.signedOut === true ? { outcome: "signedout" } : uncertain ? { outcome: "uncertain" }
          : res.outcome === "changed" ? { outcome: "changed", why: res.why } : { outcome: "failed", why: res.why }) });
        if (own && confirmed && notes.get(`draft:${id}`) === text) { notes.delete(`draft:${id}`); const card = find(id) ?? sentFrom; if (readWords(card, "reply").trim() === text) writeWords(card, "reply", ""); }   // as sent: trimmed
        if (!uncertain && ctx.store.get(k) === op && (confirmed || cur?.attempt === attempt)) ctx.store.set(k, null);   // only an unconfirmed send keeps its id for a retry; never retire another's
        // If the person has left this view, don't redraw (or remount) the page they're on now.
        if (signal.aborted) { fresh(); return; }
        if (res.signedOut === true) { keepHere(t); return; }   // the reply stays in its box, with Sign in
        fresh(); ctx.go(location.pathname + location.search, { replace: true }); return;
      }
      if (ds.retryRead !== undefined) { fresh(); ctx.go(location.pathname + location.search, { replace: true }); return; }
      // Turn on the missed machines' questions (Core's feed subscription, places/link.mjs feed), then read again: their cards show.
      if (ds.feedOn !== undefined) {
        const ids = missedIds(d, paired); feedWhy = "";
        const rs = await Promise.all(ids.map((machine) => ctx.api("/api/places/link/feed", { method: "POST", body: { machine } }).catch(() => null)));
        if (signal.aborted) return;
        if (rs.some((x) => !x || x.ok !== true)) { feedWhy = NWORDS.feedFailed; draw(); return; }
        fresh(); ctx.go(location.pathname + location.search, { replace: true }); return;
      }
      if (ds.full) { showAll.has(ds.full) ? showAll.delete(ds.full) : showAll.add(ds.full); draw(); return; }
      if (ds.opt) {
        const it = find(ds.opt);
        // A seat's permission prompt in the person's conversation (one question: Allow once / Deny) answers when an option is pressed, like
        // the recommendation's quick button; there's nothing else to set, and Decide sat apart (a person pressed Allow once three times
        // over 80 s and nothing was sent). Typed words still go with Decide.
        if (it && isPromptPick(it) && (it.ask?.questions?.length ?? 0) === 1) {
          // Words in its box can't go with a pick: said, and nothing sent (they stay, for Decide).
          if (wordsOn(it)) { notes.set(keyOf(it), { outcome: "refused", why: PICK_WORDS.prompt }); draw(); return; }
          pressed(t); await act(() => answer(it, { choices: { [ds.q]: ds.o } }, { quick: true })); return; }
        // Pressing the picked option again clears it; with no pick left, there's nothing to ask which question the words are for.
        const m = { ...(chosen.get(ds.opt) ?? {}) }; if (m[ds.q] === ds.o) delete m[ds.q]; else m[ds.q] = ds.o;
        if (!Object.keys(m).length) notes.delete(`askFor:${ds.opt}`);
        chosen.set(ds.opt, m); if (it) writeDraft(it, String(notes.get(`own:${ds.opt}`) ?? ""), m); draw(); return;
      }
      // One press on an open card (onePressOf), or A there: pressAnswer.
      if (ds.press) { const it = find(ds.press); if (it) pressAnswer(it, ds.q ?? "", ds.o ?? ""); return; }
      // "More ways to answer": opens or shuts the own words, the switch, Decide and Decline under the row; opened, the words box takes focus.
      if (ds.moreFold !== undefined) {
        const k = ds.moreFold, typed = /** @type {HTMLTextAreaElement | null} */ (el.querySelector(`textarea[data-own="${CSS.escape(k)}"]`))?.value;
        if (typeof typed === "string") notes.set(`own:${k}`, typed);
        const open = !foldShown(k, notes.get(`own:${k}`)); moreOpen.set(k, open); draw();
        if (open) /** @type {HTMLElement | null} */ (el.querySelector(`textarea[data-own="${CSS.escape(k)}"]`))?.focus?.();
        return;
      }
      // Undo on a held answer (an open card's A): nothing is sent, and the card is as it was, its head focused.
      // Kept words the person is done with: they go from the card and this browser.
      if (ds.keptDismiss) { const it = find(ds.keptDismiss) ?? notes.get(`offOf:${ds.keptDismiss}`), off = (/** @type {any[]} */ (notes.get(`off:${ds.keptDismiss}`) ?? [])).filter((w) => w.text !== ds.keptText);
        if (off.length) notes.set(`off:${ds.keptDismiss}`, off); else { notes.delete(`off:${ds.keptDismiss}`); notes.delete(`offOf:${ds.keptDismiss}`); } if (it) writeKept(it, off); draw(); return; }
      if (ds.undo) { if (unhold(ds.undo)) { pressing.delete(ds.undo); pressWith.delete(ds.undo); draw();
        // Back on its head without scrolling: the head is the whole closed card, taller than a phone's screen, and a plain focus scrolled it
        // all into view (the card jumped up on Undo).
        /** @type {HTMLElement | null | undefined} */ (el.querySelector?.(`[data-open="${CSS.escape(ds.undo)}"]`))?.focus?.({ preventScroll: true }); } return; }
      // A closed card's option: one click answers, as a one-time answer. When the card holds the person's words, the option opens the
      // card instead (the words show, and go with a press there): never an answer that leaves them behind.
      if (ds.pick) {
        const it = find(ds.pick); if (!it) return;
        if (wordsOn(it)) { refocus = keyOf(it); ctx.go(ctx.href({ needs: { ...r, open: keyOf(it) } }), { replace: true }); return; }
        pressed(t); await act(() => answer(it, { choices: { [ds.q]: ds.o } }, { quick: true })); return;
      }
      // Already done: held with Undo as A is, then the words "Already done." as the answer. A step's Done: its own hold (two steps can be
      // held at once), then that one question's "done" and nothing else; once sent it's done.
      if (ds.already) {
        const it = find(ds.already); if (!it) return;
        const k = keyOf(it);
        // Sent at the card as it is then: a step ticked meanwhile moved its revision, and Already done answers the card that's there.
        if (holdAnswer(k, () => act(() => answer(find(ds.already) ?? it, { already: true, text: NWORDS.alreadyWords }, { quick: true, already: true })))) { draw(); /** @type {HTMLElement | null | undefined} */ (el.querySelector?.(`[data-undo="${CSS.escape(k)}"]`))?.focus?.(); }
        return;
      }
      if (ds.step && ds.q) {
        const it = find(ds.step); if (!it || stepDone(it, ds.q)) return;
        if (holdAnswer(stepHold(keyOf(it), ds.q), () => inTurn(keyOf(it), () => act(async () => { const res = await answer(it, { choices: { [ds.q]: "done" } }, { quick: true, step: true }); return res; })), ANSWER_WORDS.marking)) draw();
        return;
      }
      if (ds.stepOpt && ds.q && ds.o) {
        const it = find(ds.stepOpt); if (!it || stepDone(it, ds.q)) return;
        pressed(t); await inTurn(keyOf(it), () => act(() => answer(it, { choices: { [ds.q]: ds.o } }, { quick: true, step: true }))); return;
      }
      if (ds.done) {
        const it = find(ds.done); if (!it) return;
        // Done never leaves the person's words behind: a card that isn't open opens (the words show, and Decide sends them); on the
        // open card, Done with words in the box says so and sends nothing.
        if (wordsOn(it)) {
          if (r.open === keyOf(it)) { notes.set(keyOf(it), { outcome: "refused", why: PICK_WORDS.done }); draw(); return; }
          refocus = keyOf(it); ctx.go(ctx.href({ needs: { ...r, open: keyOf(it) } }), { replace: true }); return;
        }
        pressed(t); await act(() => answer(it, { text: NWORDS.doneWords }, { quick: true, done: true })); return;
      }
      if (ds.decide) {
        const i = find(ds.decide), typed = /** @type {HTMLTextAreaElement | null} */ (el.querySelector(`textarea[data-own="${CSS.escape(keyOf(i))}"]`))?.value;
        const own = typed?.trim(), ch = chosen.get(keyOf(i)) ?? {};
        // The words as they are in the box are the draft, before anything is sent (they come back if the send is refused or the page reloads).
        if (typeof typed === "string") { notes.set(`own:${keyOf(i)}`, typed); writeDraft(i, typed, ch); }
        if (!own && !Object.keys(ch).length) { notes.set(keyOf(i), { outcome: "refused", why: "Choose an option or write an answer." }); draw(); return; }
        // The picks and the person's own words both go, always: typed words are never dropped from an answer. Core holds a pick or words
        // per question, so the words answer one question, after its pick: a one-question card's own, else the one the person names first
        // (the card asks; nothing goes until they say). Only questions still open take the words.
        const picked = Object.keys(ch).length > 0, qs = openQuestions(i);
        const wf = picked && own ? (qs.length === 1 ? qs[0].id : ds.wq) : null;
        if (picked && own && !qs.length) { notes.set(keyOf(i), { outcome: "refused", why: ANSWER_WORDS.noneOpen }); draw(); return; }
        if (picked && own && !qs.some((q) => q.id === wf)) { notes.set(`askFor:${keyOf(i)}`, true); draw(); return; }
        if (picked && own && d?.wordsWithPicks !== true) { notes.set(keyOf(i), { outcome: "refused", why: ANSWER_WORDS.reloadForWords }); draw(); return; }
        // One send per card at a time: a second press (another question's button) while one is in flight sends nothing.
        if (deciding.has(keyOf(i))) return;
        notes.delete(`askFor:${keyOf(i)}`);
        const body = picked && own ? { choices: ch, text: own, textFor: /** @type {string} */ (wf) } : picked ? { choices: ch } : { text: own };
        deciding.add(keyOf(i));
        try { pressed(t); await act(() => answer(i, body)); } finally { deciding.delete(keyOf(i)); }
        return;
      }
      // A recovery card's Dismiss: for everyone, until its cause changes. A refusal means the card has gone already; the read shows it.
      if (ds.dismissRecovery) { t.disabled = true; await writeApi("/api/places/needs/recovery-dismiss", { method: "POST", body: { id: ds.dismissRecovery } }); fresh(); ctx.refreshSidebar?.()?.catch?.(() => {}); ctx.go(location.pathname + location.search, { replace: true }); return; }
      // Undo an agent's change to the person's notes, from its update: What I bring you's own undo, by the revision the update names.
      // One Undo at a time, kept in the view's state (as the Fewer/More pair is), not on the button: a page entered again while it's out
      // draws it waiting, and a second press waits for the first.
      if (ds.notesUndo) { if (notes.get(`notes-undo:${ds.notesUndo}`)?.busy) return; notes.set(`notes-undo:${ds.notesUndo}`, { busy: true }); drawLive(); const res = await writeApi("/api/places/people/notes/undo", { method: "POST", body: { person: ds.person, of: ds.of } }); notes.set(`notes-undo:${ds.notesUndo}`, res.ok === false ? { ok: false, why: res.why ?? "That wasn't undone." } : { ok: true }); drawLive(); return; }
      // Fewer or More like this: one signal for the person's notes. The card stays as it is; the pair becomes the line saying it was noted.
      // One press at a time for the pair: both wait (busy) until it's answered, then the row says what came of it, or offers both again.
      // Answered after the person left the page, it's kept and drawn only on Needs you's page open now for the same view (drawLive): the
      // page that was left is never drawn (its sidebar dimming would land on the next page).
      if (ds.signal) { if (notes.get(`teach:${ds.id}`)?.busy) return; const it = find(ds.id); notes.set(`teach:${ds.id}`, { busy: true }); draw(); const res = await writeApi("/api/places/needs/feedback", { method: "POST", body: { id: it?.id ?? ds.id, signal: ds.signal, viewKey: viewOf(it) } }); notes.set(`teach:${ds.id}`, res.ok === false ? { ok: false, why: res.why ?? "That wasn't recorded." } : { ok: true, signal: ds.signal }); drawLive(); return; }
      if (ds.layer) { const keyed = byKey.delete(laterMark(ds.id)); t.disabled = true; const res = await writeApi("/api/places/needs/layer", { method: "POST", body: { id: find(ds.id)?.id ?? ds.id, layer: ds.layer, viewKey: viewOf(find(ds.id)), ...(find(ds.id)?.machine ? { machine: find(ds.id).machine } : {}) } }); if (res.ok === false && !res.signedOut) notes.set(ds.id, { outcome: "refused", why: res.why }); await moved(t, ds.id, res, keyed); return; }
      if (ds.more) { const w = el.querySelector(`[data-wd="${CSS.escape(ds.more)}"]`); w.hidden = !w.hidden; t.setAttribute("aria-expanded", String(!w.hidden)); if (!w.hidden) w.querySelector("input")?.focus(); return; }
      if (ds.withdraw) { const reason = /** @type {HTMLInputElement | null} */ (el.querySelector(`input[data-reason="${CSS.escape(ds.withdraw)}"]`))?.value.trim(); t.disabled = true;
        // The line shows at once while the asker is told (no line for 2.5 s), then says what happened.
        const goneOf = goneToldOf;
        notes.set("declined:last", { key: ds.withdraw, title: find(ds.withdraw)?.title ?? "", layer: r.layer, at: Date.now(), words: goneOf(find(ds.withdraw)) ?? NWORDS.declining }); draw();
        const res = await writeApi("/api/places/needs/layer", { method: "POST", body: { id: find(ds.withdraw)?.id ?? ds.withdraw, layer: "withdrawn", reason, viewKey: viewOf(find(ds.withdraw)), ...(find(ds.withdraw)?.machine ? { machine: find(ds.withdraw).machine } : {}) } }); if (res.ok === false) { notes.delete("declined:last"); if (!res.signedOut) notes.set(ds.withdraw, { outcome: "refused", why: res.why });
          // Signed out: the page is drawn again (keepHere), and the reason only lived in its box. It's kept, with its box open, for the
          // Decline after signing in.
          // In this browser too: Sign in leaves the page (location.assign), and the person's words come back with the card.
          else if (reason) { notes.set(`wreason:${ds.withdraw}`, reason); writeWords(find(ds.withdraw), "decline", reason); } } else { notes.delete(`wreason:${ds.withdraw}`); writeWords(find(ds.withdraw), "decline", ""); const it = find(ds.withdraw), f = it?.from;
        notes.set("declined:last", { key: ds.withdraw, title: it?.title ?? "", layer: r.layer, at: Date.now(),
          words: goneOf(it) ?? (res.tell?.told === false ? String(res.tell.why ?? "") : WITHDRAW.told(askerWords(it))) }); } await moved(t, ds.withdraw, res); return; }
      if (ds.tstart) {
        const id = ds.tstart;
        if (ctx.has && !ctx.has("network")) {   // no network module: only where the conversation can actually be read
          const o = askeeOf(find(id), ctx.lead);
          const probe = o ? await Promise.resolve(ctx.api(`/api/studio/agents/${encodeURIComponent(o.address)}/conversation`, { fresh: true, signal })).catch(() => null) : null;
          if (signal.aborted) return;
          if (!probe || probe.ok === false || !Array.isArray(probe.messages)) {
            if (o) notes.set(`noconv:${o.address}`, true);
            notes.set(`ask-open:${id}`, true); draw();
            const box = el.querySelector(`textarea[data-reply="${CSS.escape(id)}"]`);
            if (box) box.focus(); else ctx.go(ctx.href({ needs: { ...r, open: id } }), { replace: true });
            return;
          }
        }
        await threadGo(id); el.querySelector(`textarea[data-tq="${CSS.escape(id)}"]`)?.focus(); return;
      }
      if (ds.tcheck) { await threadGo(ds.tcheck); return; }
      if (ds.dedit) { notes.set(`dedit:${ds.dedit}`, true); notes.set(`dtitle-was:${ds.dedit}`, { had: notes.has(`dtitle:${ds.dedit}`), title: notes.get(`dtitle:${ds.dedit}`) }); draw(); const f = /** @type {HTMLInputElement | null} */ (el.querySelector(`input[data-dtitle="${CSS.escape(ds.dedit)}"]`)); f?.focus(); f?.select?.(); return; }
      if (ds.dsave) { titleDone(ds.dsave, true); return; }
      if (ds.dcancel) { titleDone(ds.dcancel, false); return; }
      if (ds.dreachopen) { notes.set(`dreachopen:${ds.dreachopen}`, true); draw(); el.querySelector(`input[data-dreach="${CSS.escape(ds.dreachopen)}"]:checked`)?.focus(); return; }
      if (ds.dreachdone) { notes.delete(`dreachopen:${ds.dreachdone}`); draw(); el.querySelector(`[data-dreachopen="${CSS.escape(ds.dreachdone)}"]`)?.focus(); return; }
      if (ds.tfollow) { const id = ds.tfollow; notes.set(`thread:${id}`, { ...notes.get(`thread:${id}`), follow: true, status: null }); draw(); el.querySelector(`textarea[data-tq="${CSS.escape(id)}"]`)?.focus(); return; }
      if (ds.tsend) {
        const id = ds.tsend, i = find(id), o = askeeOf(i, ctx.lead), k = `thread:${id}`; if (!o) return;
        const text = /** @type {HTMLTextAreaElement | null} */ (el.querySelector(`textarea[data-tq="${CSS.escape(id)}"]`))?.value.trim() ?? "";
        if (!text) { notes.set(k, { ...notes.get(k), status: "Write your question first.", warn: true }); draw(); return; }
        const before = (notes.get(k)?.msgs ?? []).filter(m => ["me", "user"].includes(m.from) && m.text?.trim() === text).length;
        notes.set(k, { ...notes.get(k), pending: true, status: null }); draw();
        const s = await Promise.resolve(ctx.api(`/api/studio/agents/${encodeURIComponent(o.address)}/send`,
          { method: "POST", body: { text, about: { item: i.id, ref: i.reference?.ref ?? null, title: i.title ?? "" } } })).catch(() => ({ unknown: true }));
        // The agent page's outcomes (agents/index.mjs): unconfirmed, waiting on a choice in its terminal, refused, or sent.
        const out = s.unknown || (s.ok === false && (s.status === 0 || s.status >= 500)) || (s.ok !== false && typeof s.delivered !== "boolean")
          ? { status: `Sent. ${capFirst(agentName(o))} hasn't confirmed it got your question yet.`, warn: false }
          : s.ok === false && s.signedOut === true ? { status: `${SIGNED_OUT.leadQuestion} ${SIGNED_OUT.rest("Ask")}`, warn: true, signedOut: true }   // the band says Sign in
          : s.ok === false && s.waiting ? { status: `Not sent. ${capFirst(agentName(o))} is waiting on a choice in its terminal. Answer it there, then ask again.`, warn: true, term: true }
          // A replayed held question is already waiting there; asking again would type a duplicate.
          : s.ok === false && s.held && s.waits ? { status: heldQuestion(s.code, capFirst(agentName(o))), warn: false, sent: true }
          : s.ok === false ? { status: `${capFirst(agentName(o))} couldn't take your question. ${s.why ? String(s.why).replace(/[.\s]+$/, "") + ". " : ""}Try again, or open the conversation.`, warn: true }
          : { status: null, warn: false, sent: true };
        if (out.sent && String(notes.get(`tdraft:${id}`) ?? "").trim() === text) { notes.set(`tdraft:${id}`, ""); if (readWords(i, "question").trim() === text) writeWords(i, "question", ""); }   // another tab's newer words stay
        notes.set(k, { ...notes.get(k), pending: false, status: out.status, warn: out.warn, term: out.term === true, signedOut: out.signedOut === true, ...(out.sent ? { follow: false } : {}),
          heldQuestion: s.ok === false && s.held && s.waits ? { text, status: out.status, before } : null });
        if (signal.aborted) return;
        await threadGo(id); return;
      }
      if (ds.ask) { const i = find(ds.ask); const from = i.asker ?? i.from; ctx.askAbout({ item: i.id, agent: i.machine ? null : i.assignee?.kind === "agent" ? i.assignee.address : from?.kind === "agent" ? from.address : null, ref: i.reference?.ref ?? null, title: i.title ?? "" }); return; }
      if (ds.check) {
        // An unconfirmed answer: send the same answer again, as the automatic check does (same operation id and revision, so Core takes it at
        // most once). If the automatic check couldn't read its machine, this is the only way an answer that landed unheard is found closed
        // with this answer, shown Decided and kept in Decided; a plain re-read only sees the card gone.
        const n = notes.get(ds.check);
        if (n?.answerUnconfirmed === true && n.replay) {
          const here = location.href; await answer(n.replay.i, n.replay.body, { quick: n.replay.quick, done: n.replay.done === true, already: n.replay.already === true, step: n.replay.step === true, again: true, decided: n.replay.decided }); fresh();
          // As the automatic check does: a list read that redrew the view meanwhile has replaced this draw, so go to it again.
          if (!signal.aborted) draw(); else if (location.href === here) ctx.go(location.pathname + location.search, { replace: true });
          return;
        }
        notes.delete(ds.check); fresh(); ctx.go(location.pathname + location.search, { replace: true }); return;
      }
      // A closed question's Answer (no option buttons): opens its card, never closes it (data-open stays the card head's alone).
      if (ds.answerOpen) { refocus = ds.answerOpen; ctx.go(ctx.href({ needs: { ...r, open: ds.answerOpen } }), { replace: true }); return; }
      if (ds.open !== undefined && t.matches("[data-open]")) { refocus = ds.open; ctx.go(ctx.href({ needs: { ...r, open: r.open === ds.open ? "" : ds.open } }), { replace: true }); }
    });
    // From a fresh page (nothing focused yet), ↓ goes to the first card, then Enter opens it.
    const fromPage = (/** @type {KeyboardEvent} */ e) => {
      if (e.key !== "ArrowDown" || e.altKey || e.ctrlKey || e.metaKey) return;
      const doc = globalThis.document, at = doc?.activeElement;
      if (at && at !== doc.body) return;
      const h = /** @type {HTMLElement | null} */ (el.querySelector?.(".ask-card .hd[data-open]") ?? null);
      if (h) { e.preventDefault(); h.focus(); }
    };
    globalThis.document?.addEventListener?.("keydown", fromPage);
    signal.addEventListener("abort", () => globalThis.document?.removeEventListener?.("keydown", fromPage), { once: true });
    el.addEventListener("keydown", (/** @type {KeyboardEvent} */ e) => {
      const tgt = /** @type {Element} */ (e.target), t = tgt.closest?.(".hd[data-open]");
      // In the decision's title: Enter saves it, Esc puts the old one back.
      const dt = /** @type {HTMLInputElement | null} */ (tgt.closest?.("input[data-dtitle]") ?? null);
      if (dt && (e.key === "Enter" || e.key === "Escape")) { e.preventDefault(); e.stopPropagation(); titleDone(dt.dataset.dtitle ?? "", e.key === "Enter"); return; }
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      const heads = () => /** @type {HTMLElement[]} */ ([...el.querySelectorAll(".ask-card .hd[data-open]")]);
      // From the list's summary line, down goes to the first card.
      if (!t && e.key === "ArrowDown" && tgt.closest?.("[data-needs-summary]")) { e.preventDefault(); heads()[0]?.focus(); return; }
      if (!t) return;
      // A control inside the head (the ref chip, a link) answers its own Enter; only the head itself opens the card.
      if (tgt !== t && tgt.closest?.("button,a,input,textarea")) return;
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); /** @type {HTMLElement} */ (t).click(); return; }
      // C copies a link to the focused card, through the same chip a click uses.
      if (e.key === "c" || e.key === "C") { const chip = /** @type {HTMLElement | null} */ (t.querySelector(".or-ref")); if (chip) { e.preventDefault(); chip.click(); } return; }
      const list = heads(), at = list.indexOf(/** @type {HTMLElement} */ (t));
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const next = list[at + (e.key === "ArrowDown" ? 1 : -1)];
        if (next) { next.focus(); next.scrollIntoView?.({ block: "nearest" }); } else if (e.key === "ArrowUp") el.querySelector("[data-needs-summary]")?.focus();
        return;
      }
      const id = t.getAttribute("data-open"), i = id ? find(id) : null;
      if (!i) return;
      if (e.key === "l" || e.key === "L") {
        // The card's own Later (closed or open): the same write the button makes.
        const later = /** @type {HTMLButtonElement | null} */ (t.closest(".ask-card")?.querySelector('[data-layer="later"]'));
        if (later && !later.disabled) { e.preventDefault(); triageFocus.set(d.viewKey, at); byKey.add(laterMark(id)); later.click(); }
        return;
      }
      if (e.key === "a" || e.key === "A") {
        const rec = recOf(i, d, r.layer);
        // Only on an open card, whose whole text is on screen (read before answering). A closed card's A opens it.
        // The option the person chose wins ("Retire" picked on the closed card, then A, must never send the recommended
        // "Pursue"; Core can't reopen it).
        const o = (chosen.get(keyOf(i)) ?? {})[rec?.q ?? ""] ?? rec?.o;
        // Held undoMs with Undo before it sends (holdAnswer), the same answer; a navigation in the meantime doesn't drop it.
        // Triage moves on to the next card when it sends, if the person is still on its Undo (not when they've moved elsewhere meanwhile).
        // A one-press card's A is its recommended option's press: the same answer, with what the fold holds. Never a pick the card doesn't
        // show (a draft's restored choice from the full form): the recommended option, as A says.
        if (rec && r.open === keyOf(i) && onePressOf(i, d, r.layer)) { e.preventDefault(); const k = keyOf(i);
          pressAnswer(i, rec.q, rec.o, () => { const fromKey = !!globalThis.document?.activeElement?.matches?.(`[data-undo="${CSS.escape(k)}"]`); if (fromKey) triageFocus.set(d.viewKey, at); return fromKey; }); }
        else if (rec && r.open === keyOf(i)) { e.preventDefault(); const k = keyOf(i), body = { choices: { [rec.q]: o } };
          const send = () => { const fromKey = !!globalThis.document?.activeElement?.matches?.(`[data-undo="${CSS.escape(k)}"]`); if (fromKey) triageFocus.set(d.viewKey, at);
            return act(() => answer(find(k) ?? i, body, { quick: false, fromKey })); };   // the card as it is then (a step ticked meanwhile moved its revision)
          if (holdAnswer(k, send)) { draw(); /** @type {HTMLElement | null | undefined} */ (el.querySelector?.(`[data-undo="${CSS.escape(k)}"]`))?.focus?.(); } }
        else if (rec) { e.preventDefault(); refocus = keyOf(i); ctx.go(ctx.href({ needs: { ...r, open: keyOf(i) } }), { replace: true }); }
      }
    });
    // The whole opened card, not just its head: opened by a link, an option or A near the bottom, its text and Decide were below the fold
    // (only the title showed). "nearest" shows all of a card that fits, and its top when it's taller than the screen.
    // Only a card newly opened (a link, a triage key, a click on its head): this page entering itself again with the same card never scrolls.
    if (r.open && openSeen.get(d.viewKey) !== r.open) el.querySelector(`[data-open="${CSS.escape(r.open)}"]`)?.closest(".ask-card")?.scrollIntoView({ block: "nearest" });
    openSeen.set(d.viewKey, r.open ?? "");
    keepFocus();
    // The header keeps its focus across later draws (a read that lands after opening replaced it at ~0.5 s) until the person moves on.
    el.addEventListener("focusin", (e) => { if (refocus && !(/** @type {Element} */ (e.target)).matches?.(`[data-open="${CSS.escape(refocus)}"]`)) refocus = null; });
  },

  // A failed read is "?" (the unread unknown), never no badge: no badge means nothing is waiting.
  async badge(ctx) { const d = await ctx.api("/api/places/needs/badge"); if (d?.refreshing === true) void settleBadge(ctx); return badgeOf(d); },
});

/** 'Your replies': what you sent from here, with what happened next as Core records it. */
async function repliesMain(el, ctx, signal) {
  const root = mount(el);
  signal.addEventListener("abort", () => endVisitIfLeft(ctx), { once: true });
  render(html`<div class="pad"><h2 class="t">Your replies</h2>${trusted(waiting("Reading your replies…"))}</div>`, root);
  const d = await ctx.api("/api/places/needs/sent"); if (signal.aborted) return;
  if (d?.ok === false || !d?.known) { render(html`<div class="pad"><h2 class="t">Your replies</h2><p class="muted">${d?.why ?? "Your replies couldn't be read right now."}</p></div>`, root); return; }
  const repliesNamed = namesFor((d.items ?? []).map((/** @type {any} */ x) => x?.by?.who));
  const who = (b) => nameIn(b?.who, repliesNamed, b?.who?.kind === "agent" ? agentName(b.who) : whoWords(b?.who));
  const state = (x) => x.status === "answered" ? html`<span class="sub">${`${capFirst(who(x.by))} answered · ${when(x.by.at)}`}</span><span class="sub">${x.answer ?? ""}</span>`
    : x.status === "picked-up" ? html`<span class="sub">${`Picked up by ${who(x.by)} · ${when(x.by.at)}`}</span>` : html`<span class="sub">${`Sent · ${when(x.at)}`}</span>`;
  render(html`<div class="pad"><h2 class="t">Your replies</h2>${d.items.length ? html`<div class="feed">${keyed(d.items, (x) => x.id, (x) => html`<article class="ask-card"><div class="hd"><div style="min-width:0"><b class="ttl">${x.machine ? html`${x.title ?? "(no summary)"} <span class="sub" style="display:inline">· on ${x.machineName ?? x.machine}</span>` : html`<a class="lnk" href=${ctx.href({ work: { item: x.id } })}>${x.title ?? "(no summary)"}</a>`}</b><span class="prevw">${x.preview ?? ""}</span>${state(x)}</div></div></article>`)}</div>`
    : html`<p class="muted">Nothing sent from here in the last 14 days.</p>`}</div>`, root);
}
