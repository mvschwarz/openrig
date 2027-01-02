// @ts-check
// Needs you's filters.
// Pure: what a card's kind, workstream and source are, which cards a set of filters keeps, the live counts beside each chip, search, the two
// orders, refs, and the Answered group. Only signals Studio has: Core's intent and questions (Decide, To do, FYI), the workstream tag, who
// asked (a rig on this machine, another location, or a chat app on the network), the asker's priority (routine, urgent, critical), and when
// it was asked. Core has no "approve" or "review" kind, no deadline and no rank (rig queue create), so there's no Approve or Review
// chip, no To approve or Overdue tile, and Most important first orders by the asker's priority alone, then newest. Never a score made up here.
import { kernelRole } from "../agents/names.mjs";

/** The words. */
/** A name that starts a sentence ("your Operator decided" -> "Your Operator decided"); a name of its own is left as it is. @param {string} w */
export const capFirst = (w) => (typeof w === "string" && /^your /.test(w) ? `Y${w.slice(1)}` : w);
export const NWORDS = {
  // A held reply whose asker couldn't be read: delivered, and said (review on #5747).
  heldAskerUnknown: "Couldn't check who asked this.",
  // Nobody chosen: everything that needs anyone on the team, each card for its person; picking a name puts theirs first.
  everyoneLine: "These need someone on your team. To see yours first, pick your name:",
  everyoneNone: "Nothing needs anyone right now.",
  // The team's list with someone chosen, when some cards are someone else's: how many are the chosen person's own.
  yours: (/** @type {number} */ n) => `${n} for you`,
  // The mail to the network's owner about a card (needs-notify.mjs).
  mailed: (/** @type {string} */ time) => `Emailed the owner about this at ${time}.`,
  mailFailed: "Couldn't email the owner about this yet. It's still waiting here.",
  pickName: "Pick your name",
  forName: (/** @type {string} */ name) => `For ${name}`,
  rows: { kind: "Kind", stream: "Workstream", from: "From" },
  all: "All", notLinked: "Not linked", chatApps: "Chat apps",
  search: "Search words, a ref, or who asked", searchShort: "Search words, a ref…",
  sort: { newest: "Newest first", important: "Most important first" },
  countUnknown: "count not known yet", countUnknownWhy: "Not every machine could be read, so this count isn't known yet.",
  mayBeOld: "Some of this may be out of date.", why: "Why",
  sortWhy: "By the priority the asker set (critical, then urgent), then newest.",
  filters: (/** @type {number} */ n) => (n ? `Filters · ${n}` : "Filters"),
  clear: "Clear filters", of: (/** @type {string | number} */ a, /** @type {string | number} */ b) => `${a} of ${b}`,
  newWord: "new",
  held: (/** @type {number} */ n) => `${n} new · Show`,
  more: (/** @type {number} */ n, /** @type {boolean} */ newest) => `Show ${n} more waiting${newest ? ", oldest last" : ""}`,
  // The one line after a card leaves the list (answered goes to History at once, and the next card comes up). It names what was
  // decided and who it went to, so nobody wonders whether it sent; Later can be undone, an answer can't (it has already gone to the agent).
  answered: "Answered", inHistory: "In History",
  saved: (/** @type {string} */ title) => `Saved for later: ${title}.`, undo: "Undo",
  // Declined: the card's own label in the Declined view, the person's reason under it, and the one line after a Decline.
  declined: "Declined", declinedWhy: (/** @type {string} */ reason) => `Your reason: ${reason}`, declining: "Telling the asker…",
  // An update's Acknowledge and Hide: one plain line each, as Later has (no Undo: it's only this Studio's own record of having seen it).
  acknowledged: (/** @type {string} */ title) => `Acknowledged: ${title}.`, hidden: (/** @type {string} */ title) => `Hidden: ${title}.`,
  // A To-do's one click: it's done (sent to the asker as the answer "Done.").
  done: "Done", doneWords: "Done.",
  // "Already done", beside Later on any card that can be answered here: its work got done another way. Core records the words as the
  // answer and sends them to the asker, which checks (the server's ALREADY_DONE_WORDS).
  alreadyDone: "Already done", alreadyWords: "Already done.", alreadyMarked: "Marked already done.", alreadyTold: (/** @type {string} */ asker) => `${asker} has been told.`,
  // A card of steps (each question offers "done"): how far it is, and once every step is ticked.
  stepsDone: (/** @type {number} */ done, /** @type {number} */ of) => `${done} of ${of} done`, stepsAll: (/** @type {number} */ of) => `All ${of} done`,
  // Core kept the answer on the ask (this OpenRig doesn't know the asker's team), so nothing was passed on: never "told" (CodeRabbit A2 on #5538).
  keptOnAsk: (/** @type {string} */ asker) => `It's kept on the ask: this OpenRig doesn't know ${asker}'s team, so it wasn't passed on.`, theAsker: "the asker",
  // A mixed card's Decide saved its Decision while steps are still open.
  partialSaved: (/** @type {string} */ title) => `Recorded and saved to Decisions as "${title}". The steps still wait on you.`,
  // A search with nothing in this view, when another view has matching cards: where they are, one click away.
  elsewhere: (/** @type {number} */ n, /** @type {string} */ view) => `${n === 1 ? "1 card matches" : `${n} cards match`} in ${view}.`,
  chose: (/** @type {string} */ who, /** @type {string} */ what) => `${capFirst(who)} chose: ${what}`,
  answeredBy: (/** @type {string} */ who) => `${capFirst(who)} answered`,
  noRef: (/** @type {string} */ r) => `No card has the ref ${r}.`,
  // An old page's ask that was closed without an answer: said where the link lands, never a dead page.
  // What find answered, said honestly: several items, a read that failed, or a still-open item not in the list yet.
  refAmbiguous: (/** @type {string} */ r) => `More than one item has the ref ${r}. Search for it to choose.`,
  refUnread: (/** @type {string} */ r) => `${r} couldn't be looked up right now. Try again in a moment.`,
  refNotYet: (/** @type {string} */ r) => `${r} is still waiting on you, but this list hasn't caught up yet. Try again in a moment.`,
  closedOn: (/** @type {string} */ day) => (!day ? "This item was closed." : /^(Today|Yesterday)$/.test(day) ? `This item was closed ${day.toLowerCase()}.` : `This item was closed on ${day}.`),
  views: "Views", streams: "Workstreams",
  current: "Current", later: "Saved for later", laterShort: "Saved", withdrawn: "Declined", fyi: "FYI", historyView: "History", replies: "Your replies",
  quiet: (/** @type {number} */ n) => `${n} more workstream${n === 1 ? "" : "s"}, nothing waiting`,
  keys: "↑↓ move · Enter open · A answer as recommended · L later · C copy link",
  undoRefused: "Couldn't bring it back just now.",
  copy: "Copy a link to this card",
  copied: "Link copied.",
  copyAnswer: "Copy your answer",
  noMatch: "Nothing here matches these filters.",
  urgent: { urgent: "Urgent", critical: "Critical" },
  // A team's question in the person's own conversation, word for word where given.
  askedIn: (/** @type {string} */ asker) => `Asked in your conversation with ${asker}`,
  // Altitude: "drop down to the agent that sent it… already back at work". On an open card, a plain way to the sender's terminal.
  senderTerminal: (/** @type {string} */ name) => `Open ${name}'s terminal →`,
  forYou: "for you",
  answerThere: "Answer in its terminal →",
  // A closed question with no choice buttons (its choices came as text, or it asks for the person's own words): one button that opens it,
  // so the closed card never offers only Later.
  answerOpen: "Answer",
  // A pick that reached a seat's permission prompt after it ended (answered in its terminal, past its window, a restart): the way that may
  // still work follows as a link to that terminal.
  ended: (/** @type {string} */ agent) => `Couldn't answer from here: ${agent}'s prompt moved on. If it's still waiting,`,
  endedLink: "answer in its terminal →",
  // An unknown place ("elsewhere": a queue ask, which Core doesn't say where it was answered) names none: "Already answered · 3 min ago".
  place: (/** @type {string} */ place, /** @type {string} */ asker) => (place === "conversation" ? `your conversation with ${asker}` : place === "studio" ? "Studio" : ""),
  already: (/** @type {string} */ where, /** @type {string} */ at) => `Already answered${where ? ` in ${where}` : ""}${at ? ` · ${at}` : ""}`,
  answeredIn: (/** @type {string} */ asker, /** @type {string} */ at) => `You answered in your conversation with ${asker}${at ? ` · ${at}` : ""}`,
  // A seat's permission prompt answered by an agent (Core's answeredAs): passed on as the person's answer, or decided on the person's words.
  yourAgent: "The agent you were talking to",
  passedOn: (/** @type {string} */ who, /** @type {string} */ words, /** @type {string} */ at) => `${capFirst(who)} passed on your answer${words ? `: “${words}”` : ""}${at ? ` · ${at}` : ""}`,
  // Core records the person's words as the agent reported them (reported); its reason is only in its own prose, so the line names the words.
  decidedFor: (/** @type {string} */ who, /** @type {string} */ option, /** @type {string} */ words, /** @type {string} */ at) =>
    `${capFirst(who)} decided for you${option ? `: ${option}` : ""}${words ? `, from your words “${words}”` : ""}${at ? ` · ${at}` : ""}`,
  // The conversation that answered isn't necessarily the viewer's.
  answeredInThe: (/** @type {string} */ asker, /** @type {string} */ at) => `Answered in the conversation with ${asker}${at ? ` · ${at}` : ""}`,
  answeredWith: (/** @type {string} */ who, /** @type {string} */ words, /** @type {string} */ at) => `${capFirst(who)} answered: ${words}${at ? ` · ${at}` : ""}`,
  // A seat's permission prompt answered in the person's own words (Core's answeredAs "words"): their words as sent, never a yes, and who
  // decides on them now. Nothing was allowed or denied by the words themselves. That agent is the person's conversation's, whose address
  // never reaches the page, so it's named by its role, not the asker's name (the asker isn't who gets the words).
  wordsSent: (/** @type {string} */ who, /** @type {string} */ words, /** @type {string} */ at) =>
    `${capFirst(who)} answered: “${words}”${at ? ` · ${at}` : ""}. The agent you were talking to has your words. It acts on them, or asks you if it isn't sure.`,
  // The same words, whose prompt then ended before any agent acted on them (Core's ended): answered in its terminal, or ended another way.
  wordsEnded: (/** @type {string} */ who, /** @type {string} */ words, /** @type {string} */ at, /** @type {boolean} */ inTerminal) =>
    `${capFirst(who)} answered: “${words}”${at ? ` · ${at}` : ""}. ${inTerminal ? "The prompt was then answered in its terminal, before anyone acted on your words." : "The prompt ended before anyone acted on your words."}`,
  answeredAtTerminal: (/** @type {string} */ words, /** @type {string} */ at) => `Answered at the terminal: ${words}${at ? ` · ${at}` : ""}`,
  answeredElsewhere: (/** @type {string} */ at) => `Answered elsewhere${at ? ` · ${at}` : ""}`,
  conversationUnread: "Questions from your conversations couldn't all be read just now, so some may be missing.",
  conversationBounded: "Some older questions from your conversations aren't shown here.",
  // Paired machines whose teams' questions don't reach this Studio (Core's cross-machine read doesn't ask them): their agents' prompts
  // still show here, their questions don't.
  // A first read that didn't wait for team recovery (conditionsRefreshing): said, so an empty list isn't read as final.
  checkingTeam: "Still checking whether any of your agents is stuck. Anything that needs you will show here in a moment.",
  nothingSoFar: "Nothing is waiting on you so far.",
  teamsElsewhere: "Prompts from your agents show here. Questions your teams ask you don't reach this Studio yet.",
  /** Paired machines that aren't connected (never yet, or not for a day), each said once: nothing from them is missing that we know of, so
   *  the count stands without them. @param {{ name: string | null, since: string | null }[]} off */
  notConnected: (off, now = Date.now()) => {
    // One sentence: machines in the same state share a clause (never connected yet; not since the same day), the
    // clauses joined, and one ending for all. Past three machines, two names and how many more. The day never breaks across a line.
    // A day is grouped by its whole local date, year included (27 Dec last year isn't 27 Dec this year), and says its year when
    // it isn't this one.
    const keyOf = (/** @type {string} */ t) => { const d = new Date(t); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; };
    const day = (/** @type {string} */ t) => new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "short", ...(new Date(t).getFullYear() !== new Date(now).getFullYear() ? { year: "numeric" } : {}) }).replace(/ /g, "\u00a0");
    const who = (/** @type {(string | null)[]} */ names) => {
      const named = names.filter(Boolean), rest = names.length - named.length;
      const list = [...named, ...(rest ? [`${rest} ${named.length ? "other " : ""}${rest === 1 ? "machine" : "machines"}`] : [])];
      return list.length <= 1 ? String(list[0]) : `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`;
    };
    const never = off.filter((m) => !m.since), days = new Map();
    for (const m of off) if (m.since) { const k = keyOf(m.since), had = days.get(k); days.set(k, { said: had?.said ?? day(m.since), ms: [...(had?.ms ?? []), m] }); }
    const one = off.length === 1, back = !never.length;
    const end = `so questions from ${one ? "its" : "their"} teams show here once ${back ? (one ? "it's back" : "they're back") : one ? "it is" : "they are"}.`;
    if (off.length > 3) {
      const named = off.map((m) => m.name).filter(Boolean).slice(0, 2), more = off.length - named.length;
      const lead = named.length ? `${named.join(", ")} and ${more} more` : `${more} of your machines`;
      const state = !days.size ? "aren't connected yet" : !never.length && days.size === 1 ? `haven't been connected since ${[...days.values()][0].said}` : "aren't connected now";
      return `${lead} ${state}, ${end}`;
    }
    const clauses = [];
    if (never.length) clauses.push(`${who(never.map((m) => m.name))} ${never.length === 1 ? "isn't" : "aren't"} connected yet`);
    for (const { said, ms } of days.values()) clauses.push(`${who(ms.map((m) => m.name))} ${ms.length === 1 ? "hasn't" : "haven't"} been connected since ${said}`);
    const said = clauses.length <= 1 ? clauses[0] : `${clauses.slice(0, -1).join(", ")}, and ${clauses[clauses.length - 1]}`;
    return `${said}, ${end}`;
  },
  /** The machines Core's cross-machine read didn't ask, named (an unnamed one is counted): their teams' questions don't show here yet. */
  teamsOn: (/** @type {(string | null)[]} */ names) => {
    const named = names.filter(Boolean), rest = names.length - named.length;
    const list = [...named, ...(rest ? [rest === 1 ? "one other machine" : `${rest} other machines`] : [])];
    const said = list.length <= 1 ? list[0] ?? "your other machines" : `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`;
    return `Questions your teams on ${said} ask you don't show here yet: this Studio isn't reading them from there.`;
  },
  // Anyone admitted turns them on, here (Core's feed subscription for each of those machines).
  feedOn: "Show their questions here",
  feedFailed: "That didn't turn on just now. Try again in a moment.",
};
/** An agent as people know it: read apart from a namesake on the page first (named: Live's one rule over the page's parties); then its
 *  listed name, unless that's only its seat (advisor-lead), when a kernel seat is "your Advisor"; else its address's short form.
 *  @param {any} w @param {any} [named] */
export const agentName = (w, named = null) => { const a = typeof w?.address === "string" ? w.address : "", short = a.split("@")[0], n = a && typeof named === "function" ? named(a) : "";
  if (n.includes(" · ")) return n;
  if (w?.name && w.name !== short) return w.name;
  return (a && kernelRole(a)) || w?.name || short || "an agent"; };
/** The option chosen on an ask, by its label ("Allow once"), from Core's answers; "" when none can be named. @param {any} i */
const chosenLabel = (i) => { for (const [q, o] of Object.entries(i?.ask?.answers ?? {})) { const l = (i.ask?.questions ?? []).find((x) => x.id === q)?.options?.find((x) => x.id === o)?.label; if (l) return l; } return ""; };
/** Who answered a conversation question in Studio, as the line's subject: "You", a person's name, else "Someone". @param {any} by */
const answererOf = (by, named = null) => (!by || by.kind === "you" ? "You" : by.kind === "person" ? by.name || "Someone" : agentName(by, named));
/** A question from the person's conversation, answered: "You answered in your conversation with <asker>" when it was answered there
 *  ("Answered in the conversation with <asker>" behind a sign-in door), "You answered: <words>" in Studio, with " · <when>" when given. @param {any} i @param {string} [at] */
export function conversationAnsweredLine(i, at = "", named = null) {
  const a = i?.answeredIn; if (!a) return "";
  // Their words whole: Core's words (its untruncated record of the same words); the trimmed said only where Core gave no words.
  const own = String(a.words ?? a.said ?? "").trim();
  if (a.answeredAs === "words" && a.ended) return NWORDS.wordsEnded(a.by?.kind === "terminal" ? "Someone" : answererOf(a.by, named), own, at, a.ended === "answered_in_terminal");
  if (a.answeredAs === "words") return NWORDS.wordsSent(a.by?.kind === "terminal" ? "Someone" : answererOf(a.by, named), own, at);
  if (a.answeredAs === "relayed" || a.answeredAs === "agent") {
    const who = a.decider ? agentName(a.decider, named) : NWORDS.yourAgent;
    return a.answeredAs === "relayed" ? NWORDS.passedOn(who, a.reported ?? a.said ?? "", at) : NWORDS.decidedFor(who, chosenLabel(i), a.reported ?? a.said ?? "", at);
  }
  // A pick on a seat's permission prompt reads as its option ("Allow once"); Core's words for it repeat the prompt with the seat's address.
  if (a.place === "studio" && i.permission && chosenLabel(i)) return a.by?.kind === "terminal" ? NWORDS.answeredAtTerminal(chosenLabel(i), at) : NWORDS.answeredWith(answererOf(a.by, named), chosenLabel(i), at);
  if (a.place === "conversation") return (a.door ? NWORDS.answeredInThe : NWORDS.answeredIn)(agentName(i.asker ?? i.from, named), at);
  if (a.place === "studio") return a.by?.kind === "terminal" ? NWORDS.answeredAtTerminal(a.words ?? "", at) : NWORDS.answeredWith(answererOf(a.by, named), a.words ?? "", at);
  return NWORDS.answeredElsewhere(at);
}

/** The kinds Studio can tell apart, in the board's order, with the address word for each. */
export const KINDS = /** @type {const} */ ([["decide", "Decide"], ["todo", "To do"], ["fyi", "FYI"]]);
/** The server's words for a machine with no name (server/places/machines.mjs UNNAMED_MACHINE). */
const UNNAMED = "Unnamed machine";
/** A card's kind (Core's intent and questions). The page's chip words. @param {any} i */
export const kindOf = (i) => (i.ask?.intent === "update" ? "FYI" : i.ask?.intent === "decision" || i.ask?.questions?.length ? "Decide" : "To do");
/** @param {any} i @returns {"decide" | "todo" | "fyi"} */
export const kindKey = (i) => (i.ask?.intent === "update" ? "fyi" : i.ask?.intent === "decision" || i.ask?.questions?.length ? "decide" : "todo");

/** Where a card came from, as a From chip: a rig on this machine (its asker's rig), another location (its machine), or a chat app on the
 *  network. null when Studio can't place it (a person, or an address it doesn't know): such a card shows under All only.
 *  @param {any} i @returns {{ key: string, label: string } | null} */
export function sourceOf(i) {
  if (i.network) return { key: "net", label: NWORDS.chatApps };
  // A machine without a name reads "Unnamed machine" (never its id), so the unnamed ones share one chip rather than
  // showing two chips with the same words.
  if (i.machine) return !i.machineName || i.machineName === UNNAMED ? { key: "loc:unnamed", label: UNNAMED } : { key: `loc:${i.machine}`, label: String(i.machineName) };
  const who = i.asker ?? i.from;
  const rig = who?.kind === "agent" ? who.rig || String(who.address ?? "").split("@")[1] || "" : "";
  return rig ? { key: `rig:${rig}`, label: rig } : null;
}
/** A card's workstream key for the filter: its id, or "none" (Not linked). @param {any} i */
export const streamKey = (i) => i.workstream || "none";
/** Is a card in this workstream (its own, or one it's also in, by the one rule: lib/workstreams.mjs)? @param {any} i @param {string} key */
export const inStreamKey = (i, key) => streamKey(i) === key || (Array.isArray(i.alsoIn) && i.alsoIn.includes(key));

export const DAY_MS = 86_400_000;
/** Asked in the last 24 hours (the New tile and the card's "new"). @param {any} i */
export const isNew = (i, now = Date.now()) => { const t = Date.parse(i.createdAt ?? ""); return Number.isFinite(t) && now - t < DAY_MS && now - t >= -60_000; };

/** @param {string | undefined} q */
const searchWords = (q) => String(q ?? "").toLowerCase().split(/\s+/).filter(Boolean);

/** Match pre-tokenized lowercase search words against a card's searchable fields without allocating a joined haystack.
 *  @param {any} i @param {string[]} words */
function searchHitWords(i, words) {
  if (!words.length) return true;
  let remaining = words;
  /** @param {unknown} v */
  const check = words.length === 1
    ? (v) => typeof v === "string" && v.toLowerCase().includes(words[0])
    : (v) => {
      if (typeof v !== "string") return false;
      const s = v.toLowerCase();
      /** @type {string[] | null} */
      let next = null;
      for (let k = 0; k < remaining.length; k++) {
        if (s.includes(remaining[k])) {
          if (next === null) next = remaining.slice(0, k);
        } else if (next !== null) {
          next.push(remaining[k]);
        }
      }
      if (next === null) return false;
      remaining = next;
      return remaining.length === 0;
    };
  if (check(i.reference?.ref) || check(i.title)) return true;
  if (i.asker && (check(i.asker.name) || check(i.asker.address))) return true;
  if (i.from && (check(i.from.name) || check(i.from.address))) return true;
  if (i.assignee && (check(i.assignee.name) || check(i.assignee.address))) return true;
  if (check(i.network?.from) || check(i.network?.fromAddress)) return true;
  if (check(i.machineName) || check(i.ask?.detail) || check(i.body)) return true;
  const qs = i.ask?.questions;
  if (qs) {
    for (const x of qs) {
      if (check(x.question)) return true;
      if (x.options) {
        for (const o of x.options) if (check(o.label)) return true;
      }
    }
  }
  return false;
}

/** Every word must match, across the ref, the title, who asked and the text. @param {any} i @param {string} q */
export function searchHit(i, q) {
  return searchHitWords(i, searchWords(q));
}

/** The filters in an address (all optional; empty is All). @typedef {{ kind?: string, stream?: string, from?: string, q?: string, sort?: string, fresh?: boolean }} Filters */
/** Which filters are set (the stream's "all" is none). @param {Filters} f */
export const activeFilters = (f) => [f.stream && f.stream !== "all" ? "stream" : "", f.kind ? "kind" : "", f.from ? "from" : "", f.fresh ? "fresh" : "", f.q?.trim() ? "q" : ""].filter(Boolean);

/** Fewer than this many waiting is too little to filter. */
export const FEW_CARDS = 5;
/** Too little to filter: Current, nothing chosen, fewer than FEW_CARDS waiting, nothing saved for later or declined, and
 *  a complete read (a partial one saw only some of what waits, so "fewer than five" isn't known: its filters stay, with counts
 *  as lower bounds). Then Needs you shows the cards alone: no views or workstreams, count tiles, kind chips, search and sort, or keys hint. They
 *  come back once there's enough, or as soon as something is chosen (a link with a filter keeps its way to clear it).
 *  @param {any} d the items answer @param {{ layer?: string }} r the route @param {Filters} f */
export const fewToFilter = (d, r, f) => r?.layer === "current" && !activeFilters(f).length && !d?.partial
  && Number(d?.counts?.current ?? 0) < FEW_CARDS && !d?.counts?.later && !d?.counts?.withdrawn;

/** Whether a card passes every filter but `skip` (a row's own filter, for its live counts). @param {any} i @param {Filters} f @param {string} [skip] */
export function passes(i, f, skip = "", now = Date.now()) {
  if (skip !== "kind" && f.kind && kindKey(i) !== f.kind) return false;
  if (skip !== "stream" && f.stream && f.stream !== "all" && !inStreamKey(i, f.stream)) return false;
  if (skip !== "from" && f.from && sourceOf(i)?.key !== f.from) return false;
  if (skip !== "fresh" && f.fresh && !isNew(i, now)) return false;
  if (skip !== "q" && f.q && !searchHit(i, f.q)) return false;
  return true;
}

/** The chip rows with live counts: each chip counts the cards that pass every OTHER row's filter and have that value (so all rows match).
 *  Kind lists every kind Studio can tell; Workstream and From list the values present in the whole list (a chosen one always stays).
 *  @param {any[]} items @param {Filters} f @param {{ streams?: { id: string, name: string }[] }} [o] */
export function facets(items, f, { streams = [] } = {}, now = Date.now()) {
  const wantKind = f.kind || "";
  const wantStream = f.stream && f.stream !== "all" ? f.stream : "";
  const wantFrom = f.from || "";
  const wantFresh = Boolean(f.fresh);
  const words = f.q ? searchWords(f.q) : [];

  const kindCounts = { decide: 0, todo: 0, fyi: 0 };
  /** @type {Map<string, number>} */
  const streamCounts = new Map();
  /** @type {Map<string, string>} */
  const srcs = new Map();
  /** @type {Map<string, number>} */
  const fromCounts = new Map();
  let allKind = 0, allStream = 0, allFrom = 0;

  for (const i of items) {
    const primary = streamKey(i);
    if (!streamCounts.has(primary)) streamCounts.set(primary, 0);
    const also = Array.isArray(i.alsoIn) && i.alsoIn.length ? i.alsoIn : null;
    if (also) {
      for (const s of also) if (!streamCounts.has(s)) streamCounts.set(s, 0);
    }
    const src = sourceOf(i);
    if (src && !srcs.has(src.key)) srcs.set(src.key, src.label);

    if (wantFresh && !isNew(i, now)) continue;
    if (words.length && !searchHitWords(i, words)) continue;

    const k = kindKey(i);
    const okKind = !wantKind || k === wantKind;
    const okStream = !wantStream || primary === wantStream || (also !== null && also.includes(wantStream));
    const okFrom = !wantFrom || src?.key === wantFrom;

    if (okStream && okFrom) {
      allKind++;
      kindCounts[k]++;
    }
    if (okKind && okFrom) {
      allStream++;
      streamCounts.set(primary, (streamCounts.get(primary) ?? 0) + 1);
      if (also) {
        if (also.length === 1) {
          const s = also[0];
          if (s !== primary) streamCounts.set(s, (streamCounts.get(s) ?? 0) + 1);
        } else {
          const seen = new Set([primary]);
          for (const s of also) {
            if (!seen.has(s)) {
              seen.add(s);
              streamCounts.set(s, (streamCounts.get(s) ?? 0) + 1);
            }
          }
        }
      }
    }
    if (okKind && okStream) {
      allFrom++;
      if (src) fromCounts.set(src.key, (fromCounts.get(src.key) ?? 0) + 1);
    }
  }

  const kind = KINDS.map(([k, w]) => ({ key: k, label: w, count: kindCounts[k] }));
  if (wantStream && !streamCounts.has(wantStream)) streamCounts.set(wantStream, 0);
  /** @type {Map<string, { order: number, name: string }>} */
  const streamMeta = new Map();
  for (let idx = 0; idx < streams.length; idx++) {
    const x = streams[idx];
    if (!streamMeta.has(x.id)) streamMeta.set(x.id, { order: idx, name: x.name });
  }
  const order = (/** @type {string} */ s) => (s === "none" ? 1e6 : streamMeta.get(s)?.order ?? 1e5);
  const streamAll = [...streamCounts.keys()]
    .sort((a, b) => order(a) - order(b) || a.localeCompare(b))
    .map((s) => ({ key: s, label: s === "none" ? NWORDS.notLinked : streamMeta.get(s)?.name ?? s, count: streamCounts.get(s) ?? 0 }));
  // A team with no workstreams yet (a fresh install): "Not linked" groups nothing, so it has no chip; it comes back with the first
  // named workstream, or while it's the chosen filter.
  const named = streamAll.some((s) => s.key !== "none");
  const stream = streamAll.filter((s) => s.key !== "none" || named || f.stream === "none");

  if (wantFrom && !srcs.has(wantFrom)) srcs.set(wantFrom, wantFrom.replace(/^(rig|loc):/, ""));
  // Rigs first (this machine), then other locations, then the network's chat apps: the board's order.
  const rank = (/** @type {string} */ k) => (k.startsWith("rig:") ? 0 : k.startsWith("loc:") ? 1 : 2);
  const from = [...srcs]
    .sort(([a, x], [b, y]) => rank(a) - rank(b) || x.localeCompare(y))
    .map(([key, label]) => ({ key, label, count: fromCounts.get(key) ?? 0 }));

  return { kind, stream, from, all: { kind: allKind, stream: allStream, from: allFrom } };
}

const PRIORITY = { critical: 2, urgent: 1 };
/** When it was asked (else last changed), for Newest first. @param {any} i */
const askedAt = (i) => { const t = Date.parse(i.createdAt ?? i.updatedAt ?? ""); return Number.isFinite(t) ? t : 0; };
/** Newest first (when asked), or Most important first: the asker's priority, then newest.
 *  @param {any[]} items @param {string} [sort] */
export function sortItems(items, sort = "newest") {
  if (items.length <= 1) return [...items];
  const byPriority = sort === "important";
  return items
    .map((item) => ({
      item,
      pr: byPriority ? PRIORITY[/** @type {"critical"|"urgent"} */ (item.urgency)] ?? 0 : 0,
      at: askedAt(item),
    }))
    .sort((a, b) => b.pr - a.pr || b.at - a.at)
    .map((entry) => entry.item);
}

/** A ref as a person types it: "pay-146", "PAY-0146", "#PAY-0146" or "0146" find PAY-0146. @param {any[]} items @param {string} text */
export function findRef(items, text) {
  const raw = String(text ?? "").trim().replace(/^#/, "");
  // A qitem id (a Press link's or a pasted one) is the card's own id.
  if (/^qitem-/.test(raw)) return items.find((i) => i.id === raw) ?? null;
  const t = raw.toUpperCase();
  if (!t) return null;
  const m = /^(?:([A-Z]{2,4})-?)?0*(\d+)$/.exec(t);
  return items.find((i) => {
    const r = String(i.reference?.ref ?? "").toUpperCase(); if (!r) return false;
    if (r === t) return true;
    const p = /^([A-Z]{2,4})-0*(\d+)$/.exec(r);
    return !!(m && p && (!m[1] || m[1] === p[1]) && Number(m[2]) === Number(p[2]));
  }) ?? null;
}

/** New items never move the page: the cards in a newer read that this entry of the page hasn't shown (never the open one), to hold behind
 *  "N new · Show". @param {any[]} items @param {Set<string>} seen @param {(i: any) => string} key @param {string} [open] */
export const unseen = (items, seen, key, open = "") => items.map(key).filter((k) => !seen.has(k) && k !== open);

/** When an answered card was done (its recorded answer, else the delegated decision, else its last change). @param {any} i */
export const doneAt = (i) => { const t = Date.parse(i.answeredIn?.at ?? i.ask?.recorded?.at ?? i.delegatedDecision?.at ?? i.updatedAt ?? ""); return Number.isFinite(t) ? t : NaN; };
/** Whether any card has a priority the asker set (critical or urgent): only then does "Most important first" change the order. @param {any[]} items */
export const anyPriority = (items) => items.some((i) => !!PRIORITY[/** @type {"critical"|"urgent"} */ (i?.urgency)]);
/** The chips worth showing in a row: those with cards, and the chosen one (so it can be cleared). A chip with no cards isn't shown.
 *  @template {{ key: string, count: number }} T @param {T[]} xs @param {string} cur @returns {T[]} */
export const liveChips = (xs, cur) => xs.filter((x) => x.count > 0 || x.key === cur);
export const rowWorthShowing = (/** @type {{ key: string, count: number }[]} */ xs, /** @type {string} */ cur) => !!cur || xs.filter((x) => x.count > 0).length > 1;
/** "You chose: Ship Thursday" / "Kai chose: yes": who answered and with what, from Core's record. "" when it isn't recorded.
 *  @param {any} i */
export function choseWords(i, named = null) {
  if (i.answeredIn) { const line = conversationAnsweredLine(i, "", named); return line.length > 80 ? `${line.slice(0, 79)}…` : line; }
  const r = i.ask?.recorded, by = r?.by ?? i.delegatedDecision?.by ?? null;
  // Answered in the network's Needs you: the person Core credited, else whom the network named (networkName), never the seat Core recorded
  // it as (work/view.mjs networkAnswerer says the same).
  const net = r?.via !== "network" ? null : by?.kind === "you" ? "You" : by?.kind === "person" && by.name ? by.name : r.networkName || "Someone on the network";
  const who = net ?? (!by ? "" : by.kind === "you" ? "You" : by.kind === "agent" ? agentName(by, named) : by.name || "Someone");
  const labels = Object.entries(i.ask?.answers ?? {}).map(([q, o]) => (i.ask?.questions ?? []).find((x) => x.id === q)?.options.find((x) => x.id === o)?.label).filter(Boolean);
  const what = labels.length ? labels.join(", ") : typeof r?.text === "string" ? r.text.trim().split("\n")[0] : "";
  if (!who) return "";
  const short = what.length > 48 ? `${what.slice(0, 47)}…` : what;
  return short ? NWORDS.chose(who, short) : NWORDS.answeredBy(who);
}

/** How often an open Needs you reads again: bounded, and only while the page is visible. An agent's page re-reads its asks on the same clock. */
export const NEEDS_POLL_MS = 10000, NEEDS_IDLE_MS = 180_000, NEEDS_IDLE_POLL_MS = 30_000;
/** The refresh interval: NEEDS_POLL_MS while someone is using the page, NEEDS_IDLE_POLL_MS after NEEDS_IDLE_MS without input. @param {number} idleMs */
export const needsPollMs = (idleMs) => (idleMs >= NEEDS_IDLE_MS ? NEEDS_IDLE_POLL_MS : NEEDS_POLL_MS);
