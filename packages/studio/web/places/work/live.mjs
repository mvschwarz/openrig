// @ts-check
// Live (Work › Live): the work in motion, one level below Work's calm top. It opens on the Feed for now; the board (Work's structure:
// missions with slices by step, services, the unfiled pile) follows once its shape is settled (live-structure.mjs, live-board.mjs, not
// wired yet), then the map and the night's replay.
// - Everything here is ONE log applied up to a moment (web/live-log.mjs): the requests open now (/api/live/open), the last hours'
//   events (/api/live/page), then the host's one stream (web/live.mjs). Pause holds what arrives and counts it, and plays it in after.
// - Stuck is Core's judgement, Work's own rule (/api/live/stuck). "Usual" is each agent's own last 7 days (/api/live/usual): it only
//   adds "usually N min", and a team's steps by hour say when the team is quieter than usual. Back and forth is counted.
//   Waiting on you comes first in Worth a look.
// - Live opens where you left it (/api/live/seen): the feed says "Since you last looked".
import { html, render, nothing, mount } from "../../shell/tpl.mjs";
import { liveClient } from "../../live.mjs";
import { stepOf, applyLog, mergeSteps, addressParts, teamWords, namesOf } from "../../live-log.mjs";
import { styles } from "./view.mjs";
import { followStuck, stuckNowOf } from "./live-stuck.mjs";
import { coverage } from "./live-cover.mjs";

export const WINDOW_MS = 12 * 3_600_000, HOUR_MS = 3_600_000, FOLD_MS = 4_000, TICK_MS = 15_000, PAGE_LIMIT = 500, PAGES_MAX = 10;
const isPerson = (a) => typeof a === "string" && a.endsWith("@external");
const isTerminal = (/** @type {unknown} */ a) => typeof a === "string" && /^human(?:-[A-Za-z0-9._-]+)?@(kernel|host)$/.test(a);
/** A request to a person, as Live draws it (a "need"): a registered person's, or the terminal's person (human@host, where this machine's
 *  operator's requests go when no one is registered), as Work's Live levels count it. */
const toPerson = (/** @type {unknown} */ a) => isPerson(a) || isTerminal(a);
/** An agent as a person reads it: the part of its address before the first "@"; a person is "you". */
export const nameOf = (a) => (isPerson(a) ? "you" : String(a ?? "").split("@")[0] || "someone");
/**
 * Who is looking "waiting on you" is the viewer's own person only. viewer: the host's
 * { known, address?, everyone? } (/api/live/open); people: each person's name by address. Another person reads by name ("Maya"); with
 * no viewer known, nobody is "you" and an unnamed person is "a person". everyone: a machine with no one registered, whose one person is
 * every person request's (Core's unattributed view). -> { you(a), person(a), known }
 * @param {any} viewer @param {Record<string, string> | null} [people]
 */
export function liveWho(viewer, people = null) {
  const known = !!viewer?.known, me = typeof viewer?.address === "string" ? viewer.address : null;
  // The terminal's person is "you" only where no one is registered (Core's unattributed view); a registered person is "you" only as the viewer.
  const you = (/** @type {unknown} */ a) => known && (isPerson(a) ? viewer.everyone === true || a === me : isTerminal(a) && viewer.everyone === true);
  // Core's unattributed person at the terminal (human@host, human-<x>@kernel|host; a TUI answer is recorded so): "you" only where this
  // machine has no one registered; otherwise nobody can say who it was.
  const person = (/** @type {unknown} */ a) => (isTerminal(a) ? (known && viewer.everyone === true ? "you" : "someone at the terminal")
    : you(a) ? "you" : String(people?.[String(a)] ?? "").trim() || (known ? String(a).split("@")[0] : "a person"));
  return { you, person, known };
}
/** The names for one feed's lines: a person is "you" (only the viewer, given who), another by name; two agents who share a short name read
 *  apart by their team (namesOf, the drawer's rule). @param {any[]} lines [step, request] pairs @param {any} [who] liveWho's
 *  @returns {(a: unknown) => string} */
export function feedNames(lines, who = null) {
  const names = namesOf(lines.flatMap(([s, r]) => [s?.from, s?.to, s?.by, r?.from, r?.to]).filter((a) => a && !isPerson(a) && !isTerminal(a)));
  return (a) => (isPerson(a) || isTerminal(a) ? (who ? who.person(a) : "you") : names(a));
}
export const dur = (ms) => { const m = Math.max(0, Math.round(ms / 60_000)); return m < 1 ? "just now" : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ""}`; };
const clock = (t) => new Date(t).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false });

/** What's usual for this request now: the agent's median pickup while it waits, its median finish while claimed; null without history. */
export function usualOf(r, usual) {
  const a = usual?.agents?.find?.((x) => x.agent === r.to);
  const ms = r.st === "wait" ? a?.pickupMs : r.st === "claim" ? a?.finishMs : null;
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}
/** Worth a look: three lines at most, each from something counted or judged, never guessed. Waiting on you first; then what Core judges
 *  stuck (stuck: readStuck's map, Work's own rule over Core's pickup: a claim gone quiet, a request nobody has picked up past its
 *  backstop), the medians adding only "usually N min"; back and forth; and a team quieter than usual at this time of day. Whether an
 *  agent is quiet is Core's judgement (a stalled claim; parked work is rightly quiet), so there's no line of Live's own for it.
 *  live: the stream is up and the page isn't paused; whole: the recent history was read whole (no failed or capped page, no catch-up
 *  under way). Otherwise the last hour isn't known, so nothing is called quiet.
 *  @param {any} state @param {number} now @param {any} usual @param {any[]} recent @param {{ live?: boolean, whole?: boolean, stuck?: Map<string, any> | null, who?: any }} [o] */
export function worthALook(state, now, usual, recent, { live = true, whole = true, stuck = null, who = null } = {}) {
  const out = [], open = [...state.requests.values()].filter((r) => r.st !== "done");
  const nm = feedNames(open.map((r) => [null, r]), who);   // two agents with one short name read apart, as the feed and the drawer name them
  // Only the viewer's own get the "waiting on you" boost; another person's stays team work, named, ranked below what's stuck, and still
  // answerable by anyone here (Answer, as network Live offers it).
  const mine = (r) => (who ? who.you(r.to) : true);
  const usually = (r, words) => { const u = usual?.truncated ? null : usualOf(r, usual); return u ? `, usually ${words} ${dur(u)}` : ""; };
  for (const r of open) {
    const t = titled(r), st = stuckNowOf(stuck, r), at = Date.parse(String(st?.since ?? "")), since = Number.isFinite(at) ? at : r.since;
    if (r.need && mine(r)) out.push({ id: r.id, you: true, w: 9, text: html`<b>${nm(r.from)} needs you</b>: ${t} · ${dur(now - r.since)}` });
    else if (r.need) out.push({ id: r.id, answer: true, w: 4, text: html`${nm(r.from)} needs ${nm(r.to)}: ${t} · ${dur(now - r.since)}` });
    else if (st?.kind === "stalled") out.push({ id: r.id, w: 7, text: html`${nm(r.to)} has gone quiet on ${t}: claimed ${dur(now - since)} ago, no sign of work since${usually(r, "done in")}.` });
    else if (st?.kind === "unclaimed") out.push({ id: r.id, w: 6, text: html`${t} has waited ${dur(now - since)} for ${nm(r.to)}; nobody has picked it up${usually(r, "picked up in")}.` });
    else if (r.backs > 2) out.push({ id: r.id, w: 5, text: html`${t} has gone back and forth ${r.backs} times with ${nm(r.to)}.` });
  }
  // Quieter than usual only from a whole usual (not one cut short at its cap), a live, unpaused page and a last hour that was read whole.
  if (!live || !whole || usual?.truncated) return out.sort((a, b) => b.w - a.w).slice(0, 3);
  const hour = new Date(now).getUTCHours(), lastHour = recent.filter((s) => s.id && s.t > now - HOUR_MS && STATE_STEPS.has(s.k));
  for (const team of usual?.teams ?? []) {
    const usualNow = team.perHour?.[hour] ?? 0;
    if (usualNow < 4) continue;   // too little history at this hour to call it quiet
    // The same team the usual counts (Core's reading of an address: the rig, with its location on another machine).
    const steps = lastHour.filter((s) => [s.from, s.to, s.by].some((a) => typeof a === "string" && addressParts(a).team === team.team)).length;
    if (steps < usualNow * 0.55) out.push({ team: team.team, w: 2, text: html`${capital(teamWords(team.team))} is quieter than usual: ${steps} steps in the last hour, usually ${Math.round(usualNow)} at this time.` });
  }
  return out.sort((a, b) => b.w - a.w).slice(0, 3);
}
const capital = (/** @type {string} */ t) => t.charAt(0).toUpperCase() + t.slice(1);
/** The status line's count: the viewer's own open requests, "waiting on you"; with no viewer known, every one to a
 *  person, "waiting on a person". Others' stay in "open". @param {Map<string, any>} reqs @param {any} who liveWho's */
export function waitingCount(reqs, who) {
  const open = [...reqs.values()].filter((r) => r.st !== "done"), needs = open.filter((r) => r.need);
  return who?.known ? { open: open.length, n: needs.filter((r) => who.you(r.to)).length, words: "waiting on you" }
    : { open: open.length, n: needs.length, words: "waiting on a person" };
}
/** The steps that change a request's state, the ones the usual counts (live-usual.ts): not a filing, a gate, a message or activity. */
const STATE_STEPS = new Set(["ask", "need", "claim", "back", "pass", "done", "answer", "hold", "unhold", "reopen"]);

/** One step as a feed sentence. */
/** A request's title in quotes, or "an untitled request" (the readings in the drawer say "Untitled request"). @param {any} r */
const titled = (r) => (String(r?.title ?? "").trim() ? `“${String(r.title).trim()}”` : "an untitled request");
/** The step kinds sentence() draws a line for; the others (activity, hold, unhold, gate, route, reopen, title) draw nothing. */
export const DRAWN = new Set(["ask", "need", "claim", "back", "pass", "answer", "file", "done", "message"]);
/** @param {any} s @param {any} r @param {boolean} [named] the request's title is already written beside it: say "it" */
export function sentence(s, r, named = false, nm = nameOf) {
  const t = named ? "it" : titled(r), A = (a) => html`<b>${nm(a)}</b>`;
  // The name that opens a sentence: a person's words ("you", "someone at the terminal") start with a capital; an agent keeps its own case.
  const F = (a) => html`<b>${isPerson(a) || isTerminal(a) ? capital(nm(a)) : nm(a)}</b>`;
  switch (s.k) {
    case "ask": return { cls: "r lv-ask", text: named ? html`${F(s.from)} asked ${A(s.to)}.` : html`${F(s.from)} asked ${A(s.to)}: ${t}.` };
    case "need": return { cls: "need", text: named ? html`${F(s.from)} <b class="t">needs ${nm(s.to ?? r?.to)}</b>.` : html`${F(s.from)} <b class="t">needs ${nm(s.to ?? r?.to)}</b>: ${t}.` };
    case "claim": return { cls: "r claim", text: html`${F(s.to ?? r?.to)} claimed ${t}.` };
    case "back": return { cls: "back", text: html`${named ? "It" : t} <b class="t">went back</b> to waiting${r?.to ? html` for ${A(r.to)}` : nothing}.` };
    case "pass": return { cls: "back", text: html`${F(s.from)} handed ${t} on to ${A(s.to)}.` };
    // Whoever answered is named (answer attribution stays with them); "You" only for the viewer. A step that doesn't say who answered (an
    // older log) credits nobody: "Answered".
    case "answer": return { cls: "answer", text: s.by ? html`<b class="t">${capital(nm(s.by))} answered</b> ${t}.` : html`<b class="t">Answered</b> ${t}.` };
    case "file": return { cls: "done", text: html`${named ? "It" : t} <b class="t">was filed</b> in ${s.mission ?? r?.mission ?? "its mission"}${s.slice ? html` › ${s.slice}` : nothing}.` };
    case "done": return { cls: "done", text: html`${F(s.by ?? r?.to)} <b class="t">${s.how === "done" ? "finished" : s.how}</b> ${t}.` };
    case "message": return { cls: "r message", text: html`${F(s.from)} shared a message with the team.` };
    default: return null;
  }
}

export async function liveMain(el, ctx, signal, { win = globalThis, now = () => Date.now() } = {}) {
  styles("/places/work/live.css");
  /** @type {any[]} */ let steps = [], held = []; let usual = null, seenSeq = 0, lastSeq = 0, paused = false, status = "reading", cut = null;
  /** @type {Map<string, any> | null} */ let stuck = null;
  let who = liveWho(null);   // who is looking: the open read's viewer (unknown until it's read)   // Core's stuck judgement, read now and every STUCK_MS (null: not known)
  const changed = new Set();
  let opened = false;   // the opening read is done: later pages go through add(), which holds them while paused
  let root = null;
  // What arrived while paused, as news: a title step that renames nothing (quiet) is kept for the order, never counted.
  const heldN = () => held.filter((s) => !(s.k === "title" && s.quiet)).length;
  const draw = () => { if (signal.aborted) return; if (!root || root.parentNode !== el) root = mount(el); render(page(), root); };
  const add = (events, { live = false } = {}) => {
    const fresh = events.map((e) => { if (Number(e.seq) > lastSeq) lastSeq = Number(e.seq); return stepOf(e, { isPerson: toPerson }); }).filter(Boolean);
    if (!fresh.length) return;
    // Merged with what's shown, so a rename is judged against the title the request has (mergeSteps); a note's same title is quiet, no news.
    if (live && paused) { const had = new Set(steps), seqs = new Set(steps.map((p) => p.seq).filter((q) => q > 0)); held = mergeSteps(steps, held, fresh).filter((s) => !had.has(s) && !seqs.has(s.seq)); draw(); return; }
    steps = mergeSteps(steps, fresh);
    const news = fresh.filter((s) => s.k !== "title" || !s.quiet);
    if (!news.length) return;
    for (const s of news) if (s.id) changed.add(s.id);
    draw();
  };

  // The opening log: the open requests (however old), then the window's events, a bounded number of pages.
  const [open, seen, u] = await Promise.all([ctx.api("/api/live/open", { fresh: true }).catch(() => null), ctx.api("/api/live/seen").catch(() => null), ctx.api("/api/live/usual").catch(() => null)]);
  if (signal.aborted) return;
  // The open snapshot, read fresh (never the page cache's last answer): failed (no answer, a rejected read, Core's ok:false) or cut short
  // (more) is kept apart from the connection and from the history read after it, so neither a reconnect nor a whole history makes the
  // count of open requests exact again.
  const openFailed = !open || open.ok === false || !Array.isArray(open.events), openMore = !openFailed && !!open.more;
  usual = u?.agents ? u : null; seenSeq = Number(seen?.seq) || 0;
  who = liveWho(open?.viewer, open?.people);
  followStuck(ctx, signal, (m) => { stuck = m; draw(); }, { win });
  steps = (open?.events ?? []).map((e) => stepOf(e, { isPerson: toPerson })).filter(Boolean);
  // Whether the page shows the whole log up to now (live-cover.mjs): the opening history, then any catch-up after a gap, each read to its
  // end from the pages' own cursor; Behind live until then, and for good if the snapshot was cut short or events were pruned.
  const opening = (/** @type {any[]} */ evs) => { for (const e of evs) { if (Number(e.seq) > lastSeq) lastSeq = Number(e.seq); const s = stepOf(e, { isPerson: toPerson }); if (s) steps.push(s); } };
  const cover = coverage(ctx, signal, { limit: PAGE_LIMIT, pagesMax: PAGES_MAX, add: (evs) => (opened ? add(evs, { live: true }) : opening(evs)), changed: () => { if (opened) draw(); } });
  await cover.start(`since=${encodeURIComponent(new Date(now() - WINDOW_MS).toISOString())}&limit=${PAGE_LIMIT}`, !openFailed && !openMore);
  if (signal.aborted) return;
  steps = mergeSteps(steps);
  // Nothing could be read at all (no snapshot and no history): this computer's OpenRig can't show its work. Otherwise it's up, behind or not.
  if (openFailed && cover.state().cursor === null) status = "unreadable";
  // Where you left off: what changed after it is marked, and the feed says so once.
  if (seenSeq > 0) { const first = steps.find((s) => s.seq > seenSeq); if (first) { cut = first.t; for (const s of steps) if (s.seq > seenSeq) changed.add(s.id); } }
  opened = true;

  // The stream's own state, apart from whether the log was read whole: the shared client's state when this page attaches (it replays only
  // up), connecting until the stream says up. A gap makes the log owed and never says the stream is up.
  const live = liveClient(win);
  if (status !== "unreadable") status = live?.status?.() === "down" ? "down" : "connecting";
  const off = live?.listen((m) => {
    if (m.events) { cover.streamed(m.events); add(m.events, { live: true }); }
    // A gap: the log is owed, and the stream's state is the shared client's now (connecting after the page came back and reopened its wire).
    else if (m.status === "gap") { const now = live?.status?.(); if (status !== "unreadable") status = now === "up" ? "up" : now === "down" ? "down" : "connecting"; void cover.gap(); draw(); }
    else if (m.status) { status = m.status; if (m.status === "up") void cover.gap(); draw(); }
  });
  const keepSeen = () => { const shown = steps.reduce((n, s) => Math.max(n, s.seq), 0); if (shown > seenSeq) { seenSeq = shown; void Promise.resolve(ctx.api?.("/api/live/seen", { method: "PUT", body: { seq: shown } })).catch(() => {}); } };
  const onHide = () => { if (win.document?.visibilityState === "hidden") keepSeen(); };
  win.document?.addEventListener?.("visibilitychange", onHide);
  const tick = setInterval(draw, 1_000);
  signal.addEventListener("abort", () => { off?.(); clearInterval(tick); win.document?.removeEventListener?.("visibilitychange", onHide); keepSeen(); }, { once: true });

  function page() {
    const t = now(), state = applyLog(steps, t, { doneHoldMs: FOLD_MS }), reqs = state.requests;
    const look = worthALook(state, t, usual, steps, { live: status === "up" && !paused, whole: cover.whole(), stuck, who });
    const { open: openN, n: needN, words: needWords } = waitingCount(reqs, who);
    const statusWords = status === "down" ? "Not live right now: showing what was read last. It catches up when it reconnects." : status === "unreadable" ? "This computer's OpenRig can't show its work live yet."
      // Read failed: no count. Cut short: "at least" only while the log since then was read through, so every request it counts has its
      // whole story there (one asked in the log whose close is on a page not yet read would otherwise count as open); else no count yet.
      : `${status === "up" && cover.whole() ? "" : "Behind live. "}${openFailed ? "Studio couldn't read the open requests just now, so it can't say how many are open."
        : openMore && !cover.historyWhole() ? "Studio hasn't read all the open requests yet, so it can't say how many are open."
        : `${openMore ? "At least " : ""}${openN} open${needN ? ` · ${openMore ? "at least " : ""}${needN} ${needWords}` : ""}`}`;   // history it couldn't read whole: behind, said
    return html`<div class="lv">
      <p class="q"><a class="lnk" href="${ctx.href({ work: { view: "in-flight" } })}">Work</a> › Live</p>
      <div class="lv-top"><div><h1>Live</h1><p class="q">${statusWords}</p></div>
        <button class="lv-btn" aria-pressed=${paused ? "true" : "false"} @click=${() => { paused = !paused; if (!paused && held.length) { const h = held; held = []; steps = mergeSteps(steps, h); for (const s of h) if (s.id) changed.add(s.id); } draw(); }}>${paused ? (heldN() ? `Play ${heldN()} new` : "Play") : "Pause"}</button></div>
      ${cover.incomplete() ? html`<p class="q" role="status">Some history could not be shown. The view may be incomplete.</p>` : nothing}
      ${look.length ? html`<ul class="lv-look" aria-live="polite" aria-label="Worth a look">${look.map((l) => html`<li class=${l.you ? "you" : ""}><p>${l.text}</p>${l.id ? html`<a class="lv-btn" href="${ctx.href({ item: l.id })}">${l.you || l.answer ? "Answer" : "Follow it"}</a>` : nothing}</li>`)}</ul>` : nothing}
      ${feedTpl(t, reqs)}
    </div>`;
  }

  function feedTpl(t, reqs) {
    // The window is the last 200 lines a person can read: only the kinds sentence() draws (DRAWN). Activity, hold, gate, route, reopen and
    // title steps draw nothing (a note's quiet title step is kept in the log for the order), so they never take a line's place.
    const recent = steps.filter((s) => DRAWN.has(s.k)).slice(-200), nm = feedNames(recent.map((s) => [s, reqs.get(s.id)]), who);
    let prev = recent[0]?.t ?? t, saidCut = false;
    return html`<div class="lv-feed" tabindex="0" aria-label="Feed">${recent.map((s) => {
      const line = sentence(s, reqs.get(s.id), false, nm); if (!line) return nothing;
      const gap = Math.round(Math.min(30, Math.max(0, (s.t - prev) / 60_000 - 0.4) * 4)); prev = s.t;
      const mark = cut && !saidCut && s.t >= cut ? (saidCut = true) : false;
      return html`${mark ? html`<hr><p class="q">Since you last looked, ${clock(cut)}</p>` : nothing}<a class=${line.cls} href=${s.id ? ctx.href({ item: s.id }) : nothing} style="margin-top:${gap}px"><time>${clock(s.t)}</time><span>${line.text}</span></a>`;
    })}${heldN() ? html`<p class="q">${heldN()} new while paused.</p>` : nothing}</div>`;
  }

  draw();
}
