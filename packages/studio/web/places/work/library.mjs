// @ts-check
// Work, for a person's library: the missions their Operator files from their Claude sessions and chats (server/places/work.mjs marks a
// project whose SOURCES.md has a Status as a library). Each thread's Done / Open / Next lines are drawn in Work's own page frame, each as
// one row: its label, its words, where it came from, and "Not right?". A chat source is its own link (↗); a Code session source opens the
// cited exchange in the shell's one drawer beside the page ("See the session"). While the Operator's first pass reads, one line at the top
// says how far it is; before any project exists, that line and one plain sentence.
// Words on these pages are the person's: mission, slice (each taught once), Operator.
import { html, nothing, render } from "../../shell/tpl.mjs";
import { table, styles } from "./view.mjs";
import { teachMissions, TEACH_LIBRARY } from "./teaching.mjs";
import { installCopy } from "../../kit/copy.mjs";

export const LWORDS = Object.freeze({
  reading: (/** @type {number} */ read, /** @type {number} */ total) => `Your Operator is reading your sessions: ${read} of ${total} so far. New items appear here as it goes.`,
  starting: "Your Operator is starting. Your first missions appear here in a minute.",
  // While the Operator's newest start failed or ended needing attention (server/places/work.mjs withOperatorDown): the reason as recorded.
  down: (/** @type {string | null | undefined} */ why) => `Your Operator is down: ${(why || "the reason wasn't recorded").replace(/\.+$/, "")}. New items won't appear here until it's running again.`,
  // When Studio couldn't read whether the Operator is running: neither down nor reading.
  unchecked: "Studio couldn't check your Operator just now.",
  soon: "Your first missions appear here in a minute.",
  // Once the first pass has read everything: what it read from this computer. A zero part is left out.
  fromComputer: (/** @type {number} */ claude, /** @type {number} */ codex) => {
    const part = (/** @type {number} */ n, /** @type {string} */ app) => (n > 0 ? `${n} ${app}` : "");
    const parts = [part(claude, "Claude Code"), part(codex, "Codex")].filter(Boolean);
    return parts.length ? `From this computer: ${parts.join(" and ")} session${claude + codex === 1 ? "" : "s"}` : "";
  },
  // The network's chats that joined and filed a report; one that joined and hasn't gets the words to ask it (copied, never sent).
  chatsReporting: (/** @type {number} */ n) => `${n} chat${n === 1 ? "" : "s"} joined and reporting`,
  // The network keeps a report's tag for 30 days after it closes (open ones always), so an absence says only that much.
  notReported: (/** @type {string} */ name) => `No report from ${name} in the last 30 days.`,
  askReport: "Ask it to report", reportWords: "Report what you've been working on.", openChat: "Open the chat ↗",
  copied: "Copied. Paste it into that chat.",
  none: "No missions yet. New ones appear here as your Operator files them.",
  empty: "Nothing filed here yet.",
  work: "The work",
  // The title over an empty library (no project filed yet), and the kicker over one of its projects: the one place to change each.
  home: "Missions",
  project: "Mission",
  // Offered once the library has a project, while this machine has no network connection (the server's offerChats).
  chats: "Add your Claude chats too: in any chat, ask \u201cWho\u2019s on my OpenRig network?\u201d",
  label: { done: "Done", open: "Open", next: "Next" },
  from: "From",
  seeSession: "See the session",
  notRight: "Not right?",
  choices: { done: "Already done", notMine: "Not mine", wrongProject: "Wrong project", edit: "Edit" },
  pick: "Which project is it in?",
  noOther: "There's no other project yet.",
  back: "Back",
  editLabel: "Your words for this line",
  save: "Save",
  cancel: "Cancel",
  // Said only once the host answers that the Operator's queue took the correction (outcome "sent", with its row); while it's held for
  // Undo or on its way, the toast says that, never success.
  gotIt: "Got it. Your Operator will file it this way from now on.",
  held: "Sending this to your Operator in a moment.",
  // No answer that says whether it was taken (no reply, a gateway error, or the host's own "unknown"): never Try again, which could send
  // it twice. The thread's work shows whether it landed.
  unknown: "Studio couldn't confirm the correction was sent. Check the thread's work before sending it again.",
  noOperator: "Studio can't find your Operator on this machine, so the correction wasn't sent.",
  refused: "Your Operator didn't take the correction. Try again.",
  notSent: "Studio didn't send the correction.",
  undo: "Undo",
  undone: "Undone. Nothing was sent.",
  again: "Try again",
  sending: "Sending…",
  session: { kind: "Code session", more: "Show more", copy: "Copy the session's path", copied: "Copied", notCopied: "Couldn't copy", you: "You", claude: "Claude", codex: "Codex", cited: "The cited part",
    unread: "This session can't be read right now.", none: "Nothing in this part of the session is shown here: no messages from you or Claude.",
    noneCodex: "Nothing in this part of the session is shown here: no messages from you or Codex." },
});
export const SECTIONS = /** @type {const} */ (["done", "open", "next"]);
/** A mission's or thread's title as the person reads it: the scaffold's "Mission — " or "Slice 01 — " prefix isn't theirs. */
export const plainTitle = (/** @type {unknown} */ t) => (typeof t === "string" ? t.replace(/^(?:Mission|Slice|Project|Thread)(?:\s+\d+)?\s*[—–:-]\s*/i, "") || t : "");
const day = (/** @type {unknown} */ iso) => { const t = Date.parse(String(iso ?? "")); return Number.isFinite(t) ? new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : ""; };

// ---- The progress line, and the first look ----
/** The first-pass line while reading is still going, or nothing. "Your Operator is starting" only on the empty first look (firstLook): next
 *  to projects already filed it isn't true of what the person sees. An Operator that's down says so, and one Studio couldn't check says
 *  that, never that it's reading or starting.
 *  @param {any} status SOURCES.md's (server sourcesStatus), with `down` when the Operator is down and `operatorUnread` when Studio
 *  couldn't check it @param {{ firstLook?: boolean }} [o] */
export function progressWords(status, { firstLook = true } = {}) {
  if (status?.down) return LWORDS.down(status.down.why);
  if (status?.operatorUnread) return LWORDS.unchecked;
  if (status?.notStarted) return firstLook ? LWORDS.starting : "";
  if (status?.reading && Number.isFinite(status.read) && Number.isFinite(status.total)) return LWORDS.reading(status.read, status.total);
  return "";
}
/** After the first pass (nothing left to read): what it read from this computer, from SOURCES.md's per-app line, or "".
 *  @param {any} status SOURCES.md's (server sourcesStatus) */
export function fromWords(status) {
  if (!status || status.notStarted || status.reading !== false || !status.apps) return "";
  return LWORDS.fromComputer(Number(status.apps.claude) || 0, Number(status.apps.codex) || 0);
}
/** The library home's line once the first pass is done: what it read from this computer, then the network's chats that joined and
 *  reported (Core's chats read; nothing said of chats when it couldn't be read). Each chat with no report in the last 30 days, with
 *  Ask it to report (the words, copied to paste in that chat) and its chat link when the network keeps one.
 *  @param {any} status @param {any[] | null} [chats] */
export function fromTpl(status, chats = null) {
  if (!status || status.notStarted || status.reading !== false) return nothing;
  const list = Array.isArray(chats) ? chats : [], n = list.filter((c) => c?.reported === true).length;
  const w = [fromWords(status), n ? LWORDS.chatsReporting(n) : ""].filter(Boolean).join(" · ");
  const quiet = list.filter((c) => c?.reported === false);
  return html`${w ? html`<p class="lib-progress lib-from" data-first-pass>${w}</p>` : nothing}${quiet.length ? html`<ul class="lib-quiet" data-chats-quiet>${quiet.map((c) => html`<li data-chat=${c.address}>${
    LWORDS.notReported(c.name || c.label || String(c.address).split("@")[0])} <button class="or-btn small" type="button" data-copy=${LWORDS.reportWords} data-ask-report>${LWORDS.askReport}</button>${
    typeof c.chatUrl === "string" && /^(?:https:|claude:)\/\//i.test(c.chatUrl) ? html` <a class="or-link" href=${c.chatUrl} target="_blank" rel="noopener noreferrer">${LWORDS.openChat}</a>` : nothing}</li>`)}</ul>` : nothing}`;
}
/** The offer to add Claude chats, quietly, under the progress line (or where it would be): only with a project, and only while the
 *  server says this machine has no network connection. @param {any} lib the page's library @param {boolean} hasProject */
export const chatsTpl = (lib, hasProject) => (hasProject && lib?.offerChats === true ? html`<p class="lib-offer" data-chats-offer>${LWORDS.chats}</p>` : nothing);
/** The progress line over filed projects, or over the empty first look (firstLook). @param {any} status @param {{ firstLook?: boolean }} [o] */
export const progressTpl = (/** @type {any} */ status, { firstLook = false } = {}) => { const w = progressWords(status, { firstLook });
  return w ? html`<p class="lib-progress" role="status"><span class="or-dot ${status?.down ? "bad" : status?.operatorUnread ? "unknown" : "waiting"}" aria-hidden="true"></span><span>${w}</span></p>` : nothing; };
/** Before any project exists: the progress line and one plain sentence, never an empty page. @param {any} status */
export function firstLookTpl(status) {
  // Its own words already say the projects are coming, or, while the Operator is down or unchecked, say only that.
  if (status?.notStarted || status?.down || status?.operatorUnread) return progressTpl(status, { firstLook: true });
  return html`${progressTpl(status, { firstLook: true })}<p class="v2-none lib-first">${status?.reading ? LWORDS.soon : LWORDS.none}</p>`;
}
/** "3 open · 1 next · 2 done" over a project's threads (the project list's counts), or "". @param {any[]} slices */
export function countsWords(slices) {
  const n = { open: 0, next: 0, done: 0 };
  for (const s of slices ?? []) for (const k of SECTIONS) n[k] += Number(s?.cited?.[k]?.length ?? s?.cited?.[k] ?? 0) || 0;
  return [n.open && `${n.open} open`, n.next && `${n.next} next`, n.done && `${n.done} done`].filter(Boolean).join(" · ");
}

// ---- One line's source ----
const sessionRef = (/** @type {any} */ s) => `${s.file}#${s.offset}`;
/** @param {any} s a source (server citedSources) @param {any} ctx @param {any} r the page's route, kept under the drawer */
export function sourceTpl(s, ctx, r) {
  if (s.kind === "chat") return html`<a class="or-link" href=${s.url} target="_blank" rel="noopener noreferrer">${[LWORDS.from, [s.label, s.via, s.date].filter(Boolean).join(" · ")].join(" ")} ↗</a>`;
  if (s.kind === "session") return html`<span>${LWORDS.from} a ${[s.label, s.date].filter(Boolean).join(" · ")} · <a class="or-link" data-session-link href=${ctx.href({ work: r, peek: { kind: "session", ref: sessionRef(s) } })}>${LWORDS.seeSession}</a></span>`;
  return html`<span>${[s.label, s.date].filter(Boolean).join(" · ")}</span>`;
}

// ---- "Not right?" ----
/** The POST body of one correction: the line exactly as filed, and the choice. @returns {any} */
export function correctionBody({ project, mission, slice, line, choice, text = null, to = null }) {
  return { project, mission, slice, line: line.raw, choice, ...(choice === "edit" ? { text } : {}), ...(choice === "wrongProject" ? { to } : {}) };
}

/** What the host's answer to a correction means: "accepted" (the Operator's queue took it: outcome "sent"), "noOperator", "refused" (it
 *  wasn't taken by Core, so trying again is safe), "notSent" (Studio refused it before sending: not signed in, a line that changed), else
 *  "unknown" (no answer, or one that doesn't say). Accepted needs the Operator's new row id too. @param {any} r */
export const outcomeOf = (r) => (r?.ok === true && r.outcome === "sent" && typeof r.id === "string" && r.id ? "accepted"
  : r?.outcome === "noOperator" || r?.outcome === "refused" || r?.outcome === "notSent" ? r.outcome : "unknown");
/** Try again only where Core refused the correction (nothing was created): never after no Operator, a refusal before sending (it
 *  would only be refused again), nor an answer that doesn't say. */
export const canRetry = (/** @type {string} */ outcome) => outcome === "refused";
/** A send held so Undo is real: each correction waits holdMs, then sends; undo() before then cancels it and nothing is sent; flush() sends
 *  everything held at once (the page is closing). Timers are the caller's, so a test can move time.
 *  @param {{ send: (c: any, o?: { keepalive?: boolean }) => Promise<any>, holdMs?: number, setTimer?: (f: () => void, ms: number) => any,
 *    clearTimer?: (t: any) => void, onChange?: (e: { id: number, state: string, c: any, result?: any }) => void }} o */
export function holdQueue({ send, holdMs = 5000, setTimer = (f, ms) => setTimeout(f, ms), clearTimer = (t) => clearTimeout(t), onChange = () => {} }) {
  /** @type {Map<number, { id: number, c: any, timer: any }>} */ const held = new Map(); let n = 0;
  const fire = (/** @type {number} */ id, keepalive = false) => {
    const h = held.get(id); if (!h) return null;
    held.delete(id); clearTimer(h.timer); onChange({ id, state: "sending", c: h.c });
    return Promise.resolve(send(h.c, keepalive ? { keepalive: true } : {})).then((result) => { onChange({ id, state: outcomeOf(result) === "accepted" ? "sent" : "failed", c: h.c, result }); return result; },
      () => { const result = { ok: false, outcome: "unknown" }; onChange({ id, state: "failed", c: h.c, result }); return result; });
  };
  return {
    hold(/** @type {any} */ c) { const id = ++n; held.set(id, { id, c, timer: setTimer(() => { fire(id); }, holdMs) }); onChange({ id, state: "held", c }); return id; },
    undo(/** @type {number} */ id) { const h = held.get(id); if (!h) return false; clearTimer(h.timer); held.delete(id); onChange({ id, state: "undone", c: h.c }); return true; },
    flush() { return Promise.all([...held.keys()].map((id) => fire(id, true))); },
    get size() { return held.size; },
  };
}

// The one queue for every library page: it outlives the page, so a correction is still sent when the person moves on during its Undo,
// and pagehide sends what's held at once (a kept-alive request) when the tab closes or reloads.
const toast = { id: 0, state: "", why: "", outcome: "", retry: /** @type {any} */ (null) };
let toastTimer = /** @type {any} */ (null);
const held = holdQueue({ send: (c, o) => c.send(o), onChange: (e) => {
  if (e.id !== toast.id && e.state !== "held" && e.state !== "failed") return;   // an older one's quiet end; a failure is always said
  // Try again only where the host said it wasn't taken (refused); never after no Operator or an answer that doesn't say.
  const outcome = e.state === "failed" ? outcomeOf(e.result) : "";
  toast.id = e.id; toast.state = e.state; toast.outcome = outcome; toast.why = e.result?.why ?? ""; toast.retry = canRetry(outcome) ? e.c : null; drawToast();
} });
if (typeof globalThis.addEventListener === "function") globalThis.addEventListener("pagehide", () => { held.flush(); });
/** The toast's words for a correction's state: held (Undo shows), sending, sent (only on accepted), undone, or failed by its outcome.
 *  @param {{ state: string, outcome?: string, why?: string }} t */
export function toastWords({ state, outcome = "", why = "" }) {
  return state === "held" ? LWORDS.held : state === "sending" ? LWORDS.sending : state === "sent" ? LWORDS.gotIt : state === "undone" ? LWORDS.undone
    : outcome === "noOperator" ? why || LWORDS.noOperator : outcome === "refused" ? why || LWORDS.refused : outcome === "notSent" ? why || LWORDS.notSent
    : LWORDS.unknown;
}
function toastTpl() {
  const s = toast.state;
  if (!s || s === "sent-hidden") return nothing;
  const undo = () => { held.undo(toast.id); };
  const retry = () => { const c = toast.retry; if (c) { toast.retry = null; held.hold(c); } };
  const words = toastWords(toast);
  return html`<div class=${`or-notice lib-toast ${s === "failed" ? "warn" : ""}`} role="status"><p>${words}${
    s === "held" ? html` <button class="or-link" type="button" data-undo @click=${undo}>${LWORDS.undo}</button>` : nothing}${
    s === "failed" && toast.retry ? html` <button class="or-link" type="button" @click=${retry}>${LWORDS.again}</button>` : nothing}</p></div>`;
}
/** The toast sits at the main area's foot (the last child of .vmain, sticky to its bottom), drawn again on every change. */
function drawToast() {
  const doc = globalThis.document; if (!doc?.querySelector) return;
  const main = doc.querySelector(".vmain"); if (!main) return;
  let host = main.querySelector(":scope > .lib-toast-host");
  if (!host) { host = doc.createElement("div"); host.className = "lib-toast-host"; main.append(host); }
  render(toastTpl(), host);
  clearTimeout(toastTimer);
  if (toast.state === "sent" || toast.state === "undone") toastTimer = setTimeout(() => { toast.state = ""; drawToast(); }, 4000);
}

/** One line's row: its label, its words, its sources, and "Not right?" with its four choices. A line the Operator inferred isn't marked:
 *  "Not right?" is how a wrong guess is put right.
 *  @param {any} line @param {string} section @param {any} p the page's parts: { ctx, r, ui, act, key, projects, mission } */
function rowTpl(line, section, p) {
  const open = p.ui.open === p.key, pid = `lib-nr-${p.n}`;
  const others = (p.projects ?? []).filter((x) => x.id !== p.mission);
  const choose = (/** @type {string} */ choice, /** @type {any} */ extra = {}) => p.act.choose(line, choice, extra);
  const panel = !open ? nothing : p.ui.mode === "pick"
    ? html`<p class="lib-menuhead">${LWORDS.pick}</p>${others.length ? others.map((x) => html`<button type="button" role="menuitem" @click=${() => choose("wrongProject", { to: x.id })}>${plainTitle(x.title) || x.id}</button>`)
      : html`<p class="lib-menuhead">${LWORDS.noOther}</p>`}<button type="button" class="lib-back" @click=${() => p.act.mode(null)}>${LWORDS.back}</button>`
    : p.ui.mode === "edit"
    ? html`<label class="lib-editl"><span class="or-sr">${LWORDS.editLabel}</span><input class="lib-edit" type="text" maxlength="1000" .value=${p.ui.text}
        @input=${(/** @type {any} */ e) => { p.ui.text = e.target.value; }} @keydown=${(/** @type {any} */ e) => { if (e.key === "Enter") { e.preventDefault(); p.act.save(line); } }}></label>
      <span class="lib-editacts"><button class="or-btn small" type="button" @click=${() => p.act.save(line)}>${LWORDS.save}</button><button class="or-act" type="button" @click=${() => p.act.mode(null)}>${LWORDS.cancel}</button></span>`
    : html`${["done", "notMine"].map((c) => html`<button type="button" role="menuitem" @click=${() => choose(c)}>${LWORDS.choices[c]}</button>`)}<button type="button" role="menuitem" @click=${() => p.act.mode("pick")}>${LWORDS.choices.wrongProject}</button><button type="button" role="menuitem" @click=${() => p.act.mode("edit", line.text)}>${LWORDS.choices.edit}</button>`;
  const src = (line.sources ?? []).map((s) => sourceTpl(s, p.ctx, p.r));
  return html`<li class="lib-row" data-section=${section}><span class=${`or-chip mono lib-lab ${section}`}>${LWORDS.label[section]}</span><div class="lib-body"><span class="lib-text">${line.text}</span>${
    src.length ? html`<span class="lib-meta">${src.map((s, i) => html`${i ? " · " : ""}${s}`)}</span>` : nothing}</div>${
    html`<div class="lib-fix" @keydown=${(/** @type {any} */ e) => p.act.key(e, p.key)}><button class="or-act lib-nr" type="button" data-nr=${p.key} aria-expanded=${open ? "true" : "false"} aria-controls=${pid} @click=${() => p.act.toggle(p.key)}>${LWORDS.notRight}</button>${
      open ? html`<div class=${`lib-menu ${p.ui.mode === "edit" ? "editing" : ""}`} id=${pid} role=${p.ui.mode === "edit" ? "group" : "menu"} aria-label=${LWORDS.notRight}>${panel}</div>` : nothing}</div>`}</li>`;
}
/** A thread's rows, Done then Open then Next, as filed. @param {any} cited @param {any} base the page's parts, less the line's own */
export function rowsTpl(cited, base, slice) {
  const rows = SECTIONS.flatMap((k) => (cited?.[k] ?? []).map((line, i) => ({ line, k, i })));
  if (!rows.length) return html`<p class="v2-none">${LWORDS.empty}</p>`;
  return html`<ul class="lib-rows">${rows.map(({ line, k, i }) => { const key = `${slice}/${k}/${i}`; base.keys.push(key); return rowTpl(line, k, { ...base, key, n: base.keys.length, slice }); })}</ul>`;
}

/** The page state "Not right?" needs and its actions; `paint` draws the page again. */
function menuState(el, paint, { project, mission, ctx }) {
  const ui = { open: /** @type {string | null} */ (null), mode: /** @type {string | null} */ (null), text: "", line: null, slice: "" };
  const focusIn = (/** @type {string} */ sel) => globalThis.requestAnimationFrame?.(() => el.querySelector?.(sel)?.focus?.());
  const close = (/** @type {string | null} */ key) => { ui.open = null; ui.mode = null; ui.text = ""; paint(); if (key) focusIn(`[data-nr="${CSS.escape(key)}"]`); };
  const act = {
    toggle(/** @type {string} */ key) { if (ui.open === key) return close(key); ui.open = key; ui.mode = null; paint(); focusIn(`[data-nr="${CSS.escape(key)}"] + .lib-menu button`); },
    mode(/** @type {string | null} */ m, text = "") { ui.mode = m; if (m === "edit") ui.text = text; paint(); focusIn(m === "edit" ? ".lib-menu .lib-edit" : ".lib-menu button"); },
    key(/** @type {any} */ e, /** @type {string} */ key) { if (e.key === "Escape" && ui.open === key) { e.preventDefault(); e.stopPropagation(); close(key); } },
    save(/** @type {any} */ line) { const t = ui.text.trim(); if (!t || t === line.text) return; act.choose(line, "edit", { text: t }); },
    choose(/** @type {any} */ line, /** @type {string} */ choice, /** @type {any} */ extra = {}) {
      const slice = String(ui.open ?? "").split("/")[0];
      const body = correctionBody({ project, mission, slice, line, choice, ...extra });
      const c = { body, send: (/** @type {any} */ o = {}) => ctx.api("/api/places/library/correction", { method: "POST", body, ...(o.keepalive ? { keepalive: true } : {}) }) };
      held.hold(c);
      close(null);
    },
  };
  return { ui, act };
}

// ---- The pages ----
const crumbsTpl = (/** @type {any[]} */ parts) => html`<nav class="or-crumbs" aria-label="Breadcrumb"><ol>${parts.map((x) => html`<li>${x}</li>`)}</ol></nav>`;
const workTpl = (/** @type {any[]} */ items, /** @type {any} */ ctx) => (items?.length ? html`<h2 class="lib-h2">${LWORDS.work}</h2>${table(items, ctx, { empty: "" })}` : nothing);
const homeHref = (/** @type {any} */ ctx, /** @type {string} */ project) => ctx.href({ work: { project } });

/** Keep the library's existing read current through the shell's cache and redraw guard. Only changed answers notify the shell;
 * a correction's hold never reads an older line back under its toast. Hidden tabs and pages left behind do no work.
 * @param {string} url @param {any} plan @param {any} ctx @param {AbortSignal} signal
 * @param {{ win?: any, busy?: () => boolean }} [options] */
export function followLibrary(url, plan, ctx, signal, { win = globalThis, busy = () => held.size > 0 || toast.state === "sending" } = {}) {
  if (signal?.aborted || !signal?.addEventListener) return;
  const doc = win.document;
  let timer = /** @type {any} */ (null), reading = false;
  const delay = () => { const s = (plan?.library ?? plan?.mission?.library)?.status; return s?.reading || s?.notStarted || s?.down || s?.operatorUnread ? 15_000 : 120_000; };
  const schedule = (ms = delay()) => {
    win.clearTimeout(timer); timer = null;
    if (!signal.aborted && doc?.visibilityState !== "hidden") { timer = win.setTimeout(tick, ms); timer?.unref?.(); }
  };
  const tick = async () => {
    timer = null;
    if (signal.aborted || doc?.visibilityState === "hidden") return;
    if (!reading && !busy()) {
      reading = true;
      const next = await ctx.api(url, { signal, fresh: true, notify: true }).catch(() => null);
      reading = false;
      if (next?.ok) plan = next;
    }
    schedule();
  };
  const visible = () => schedule(0);
  doc?.addEventListener?.("visibilitychange", visible);
  signal.addEventListener("abort", () => { win.clearTimeout(timer); doc?.removeEventListener?.("visibilitychange", visible); }, { once: true });
  schedule();
}

/** The network's chats per library (project id): the last good read and when, or a read in flight. A good read is shown for a minute, so
 *  a chat that reports later shows on the next visit. Past that, or after a failed read, nothing is said of chats (unknown, never an old
 *  answer as current) until a fresh read lands and redraws the line. */
const CHATS = new Map(), CHATS_TTL = 60_000;
/** The chats to show for a library, or null: only a good read under a minute old. @param {any} h @param {number} [now] */
export const freshChats = (h, now = Date.now()) => (Array.isArray(h?.chats) && h.at > 0 && now - h.at < CHATS_TTL ? h.chats : null);
/** The library itself (Work's project page for it): the progress line, then each project with its counts; before any, the first look.
 *  The chats line's read comes after the page is drawn (the hub's answer never holds Work up), and redraws it only while this view is
 *  still the one shown (its signal), never over a page the person opened since.
 *  @param {any} el @param {any} r @param {any} d the project's items @param {any} plan its missions read (with .library) @param {any} ctx @param {(el: any, t: any) => void} draw
 *  @param {AbortSignal | null} [signal] this view's: aborted once the person opens another */
export function libraryHome(el, r, d, plan, ctx, draw, signal = null) {
  styles("/places/work/library.css");
  const status = plan.library?.status, ms = (plan.missions ?? []).filter((m) => m.ok !== false && !m.ended && m.workshape !== "service");
  const card = (/** @type {any} */ m) => html`<a class="rel" href=${ctx.href({ work: { mission: m.id, project: r.project } })}><b>${plainTitle(m.title) || m.id}</b>${
    m.intent ? html`<span class="sub">${m.intent}</span>` : nothing}<span class="sub">${countsWords(m.slices) || LWORDS.empty}</span></a>`;
  const key = String(r?.project ?? ""), held = CHATS.get(key);
  if (status?.reading === false && typeof ctx?.api === "function" && !freshChats(held)) {
    let entry = held?.pending ? held : null;
    if (!entry) {
      // fresh: past the shell's shared cache, which hands a render's first read the last good answer and never lets a failure replace it,
      // so a failed refresh read the old chats back as a new good read.
      const pending = Promise.resolve(ctx.api("/api/places/work/chats", { fresh: true })).catch(() => null).then((c) => {
        const ok = !!c?.ok && Array.isArray(c.chats);
        CHATS.set(key, ok ? { at: Date.now(), chats: c.chats } : { at: 0, chats: null });
        return ok;
      });
      entry = { at: 0, chats: null, pending, views: new WeakSet() };
      CHATS.set(key, entry);
    }
    // One read per library: each view still shown when it lands redraws (once each), and a view the person left never does.
    const view = signal ?? el;
    if (view && typeof view === "object" && !entry.views.has(view)) {
      entry.views.add(view);
      entry.pending.then((/** @type {boolean} */ ok) => { if (ok && !signal?.aborted) libraryHome(el, r, d, plan, ctx, draw, signal); });
    }
  }
  if (signal && typeof el?.addEventListener === "function" && !el._libCopyFor?.has?.(signal)) {
    const off = installCopy(el, { copied: () => LWORDS.copied });
    el._libCopyFor = new WeakSet([signal]); signal.addEventListener("abort", off, { once: true });
  }
  // The library's own page carries no kind label, only its name; before any project exists its title is "Missions".
  draw(el, html`<div class="v2-page wk-page lib-page"><div class="v2-headtext"><h1 class="v2-title">${ms.length ? plan.title || r.project : LWORDS.home}</h1></div>${teachMissions(TEACH_LIBRARY)}${
    ms.length ? html`${progressTpl(status)}${fromTpl(status, freshChats(CHATS.get(key)))}${chatsTpl(plan.library, true)}<div class="relcards">${ms.map(card)}</div>`
    // No mission open (none yet, or every one ended): the empty state's own line, and still what the first pass read.
    : html`${firstLookTpl(status)}${fromTpl(status, freshChats(CHATS.get(key)))}`}${workTpl(d?.items, ctx)}</div>`);
}

/** A project (a library mission): its threads, each with its rows. @param {any} el @param {any} r @param {any} d @param {any} plan @param {any} ctx @param {(el: any, t: any) => void} draw */
export function libraryMission(el, r, d, plan, ctx, draw) {
  styles("/places/work/library.css");
  const m = plan.mission, lib = m.library, project = m.project, mission = m.folderKey ?? m.id;
  const threads = (plan.slices ?? []).filter((s) => !s.proposed);
  const paint = () => {
    const base = { ctx, r, ui: st.ui, act: st.act, projects: lib.projects, mission, keys: /** @type {string[]} */ ([]) };
    draw(el, html`<div class="v2-page wk-page lib-page">${crumbsTpl([html`<a href=${homeHref(ctx, project)}>${lib.name || project}</a>`])}${
      progressTpl(lib.status)}${chatsTpl(lib, true)}<div class="v2-headtext"><p class="v2-kicker">${LWORDS.project}</p><h1 class="v2-title">${plainTitle(m.title) || m.id}</h1>${m.intent ? html`<p class="wk-iline">${m.intent}</p>` : nothing}</div>${
      threads.length ? threads.map((s) => html`<section class="lib-thread"><h2 class="lib-h2"><a href=${ctx.href({ work: { slice: s.key, mission: m.id, ...(project ? { project } : {}), folder: true } })}>${plainTitle(s.title) || s.key}</a></h2>${rowsTpl(s.cited, base, s.key)}</section>`)
        : html`<p class="v2-none">${LWORDS.empty}</p>`}${workTpl(plan.items ?? d?.items, ctx)}</div>`);
  };
  const st = menuState(el, paint, { project, mission, ctx });
  paint();
}

/** A thread: its rows. @param {any} el @param {any} r @param {any} d @param {any} plan @param {any} ctx @param {(el: any, t: any) => void} draw */
export function libraryThread(el, r, d, plan, ctx, draw) {
  styles("/places/work/library.css");
  const m = plan.mission, s = plan.slice, lib = m.library, project = m.project, mission = m.folderKey ?? m.id;
  const paint = () => {
    const base = { ctx, r, ui: st.ui, act: st.act, projects: lib.projects, mission, keys: /** @type {string[]} */ ([]) };
    draw(el, html`<div class="v2-page wk-page lib-page">${crumbsTpl([html`<a href=${homeHref(ctx, project)}>${lib.name || project}</a>`,
      html`<a href=${ctx.href({ work: { mission: m.id, ...(project ? { project } : {}) } })}>${plainTitle(m.title) || m.id}</a>`])}${progressTpl(lib.status)}<div class="v2-headtext"><h1 class="v2-title">${plainTitle(s.title) || s.key}</h1></div>${
      rowsTpl(s.cited, base, s.key)}${workTpl(s.items, ctx)}</div>`);
  };
  const st = menuState(el, paint, { project, mission, ctx });
  paint();
}

// ---- The session, in the drawer ----
/** The drawer's model of a session read (server library.mjs readExchange): its title, each message as the person reads it, Show more, and
 *  the path to copy. @param {any} a */
export function sessionModel(a) {
  if (!a || a.ok === false) return { ok: false, why: a?.why ?? LWORDS.session.unread, title: "" };
  const title = [a.folder, day(a.at)].filter(Boolean).join(" · ");
  const codex = a.runtime === "codex", agent = codex ? LWORDS.session.codex : LWORDS.session.claude;
  return { ok: true, title, path: typeof a.path === "string" ? a.path : "", more: a.more === true, none: codex ? LWORDS.session.noneCodex : LWORDS.session.none,
    messages: (Array.isArray(a.messages) ? a.messages : []).map((x) => ({ who: x.who === "you" ? LWORDS.session.you : agent, mine: x.who === "you", text: String(x.text ?? ""), cited: x.cited === true, when: day(x.at) })) };
}
/** The drawer: the messages; "Show more" under the last one whenever the read was cut; then "Copy the session's path", a button that reads
 *  "Copied" for a moment after a click. @param {any} v sessionModel's @param {() => void} more @param {{ busy?: boolean, copy?: () => void, copied?: string }} [o] */
export const sessionTpl = (v, more, { busy = false, copy = () => {}, copied = "" } = {}) => !v.ok ? html`<div class="lib-sess"><p class="muted">${v.why}</p></div>`
  : html`<div class="lib-sess">${v.messages.length ? html`<ol class="lib-msgs">${v.messages.map((x) => html`<li class=${`lib-msg ${x.mine ? "you" : "claude"}${x.cited ? " cited" : ""}`} ?data-cited=${x.cited}><span class="lib-who">${x.who}${
      x.cited ? html`<span class="or-sr"> · ${LWORDS.session.cited}</span>` : nothing}</span><div class="lib-say">${x.text}</div></li>`)}</ol>` : html`<p class="muted">${v.none ?? LWORDS.session.none}</p>`}${
    v.more ? html`<p class="lib-sessline"><button class="or-link lib-linkbtn" type="button" data-more ?disabled=${busy} @click=${more}>${LWORDS.session.more}</button></p>` : nothing}${
    v.path ? html`<p class="lib-sessline"><button class="or-link lib-linkbtn" type="button" data-copy-path aria-live="polite" @click=${copy}>${copied || LWORDS.session.copy}</button></p>` : nothing}</div>`;
/** "Copied" (or "Couldn't copy") stays this long on the button, then its words come back. */
export const COPIED_MS = 2000;
/** The cited message brought into view inside the drawer's own scroll only. scrollIntoView would also scroll every scrollable ancestor
 *  (the page and the main area under the drawer). @param {any} el the drawer's body */
export function showCited(el) {
  const cited = el?.querySelector?.(".lib-msg.cited");
  if (!cited || typeof el.getBoundingClientRect !== "function") return;
  const box = el.getBoundingClientRect(), at = cited.getBoundingClientRect();
  if (at.top >= box.top && at.bottom <= box.bottom) return;   // already in view
  el.scrollTop += at.top - box.top - Math.max(0, (el.clientHeight - at.height) / 3);
}
/** Work's peek for a cited Code session: the exchange around the cited place, beside the page. @param {any} el @param {any} target @param {any} ctx @param {AbortSignal} signal */
export async function sessionPeek(el, target, ctx, signal) {
  styles("/places/work/library.css");
  const ref = String(target?.ref ?? "");
  let more = 0, v = /** @type {any} */ (null), busy = false, copied = "", timer = /** @type {any} */ (null);
  const read = async () => sessionModel(await ctx.api(`/api/places/library/session?${new URLSearchParams({ ref, more: String(more) })}`, { fresh: true }).catch(() => null));
  const copy = async () => {
    try { await globalThis.navigator.clipboard.writeText(v.path); copied = LWORDS.session.copied; } catch { copied = LWORDS.session.notCopied; }
    if (signal.aborted) return;
    paint(); clearTimeout(timer); timer = setTimeout(() => { copied = ""; if (!signal.aborted) paint(); }, COPIED_MS);
  };
  const paint = () => render(sessionTpl(v, async () => { busy = true; paint(); more++; v = await read(); busy = false; if (!signal.aborted) paint(); }, { busy, copy, copied }), el);
  signal.addEventListener?.("abort", () => clearTimeout(timer), { once: true });
  v = await read(); if (signal.aborted) return null;
  paint();
  globalThis.requestAnimationFrame?.(() => showCited(el));
  return { kind: LWORDS.session.kind, name: v.ok ? v.title : "" };
}
