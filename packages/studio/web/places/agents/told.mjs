// @ts-check
// "What it was told": what reached this agent when it last started, in the order it reached it, and where each piece came from: its
// instructions file (the runtime's own files above its folder, then its own, split into what OpenRig wrote and what a person wrote), its
// skills, the first message it was typed, and what that text tells it to go and read. Core's read (GET /api/context/seat), the same
// answer as `rig context seat`; the host adds a Files link to each piece a Studio root holds.
// "Check it" runs Core's check of this agent (`rig context check`): a reference that leads nowhere is a gap; one that only looks
// wrong from here (another machine's path) is a note. A gap with one clear fix offers it, and "Put it in Needs you" files it there
// for the person viewing; their Accept applies it in Core, which checks again. Nothing here changes a file.
import { html, render, nothing, mount, trusted } from "../../shell/tpl.mjs";
import { waiting } from "../../kit/waiting.mjs";
import { markdown } from "../../shell/markdown.mjs";
import { esc } from "../../shell/html.mjs";
import { dayMonth } from "./locations.mjs";

export const TWORDS = Object.freeze({
  label: "What it was told",
  lede: (/** @type {string} */ name, /** @type {string} */ when) => `What reached ${name}${when ? ` when it started ${when}` : ""}, in that order, and where each piece came from.`,
  channels: Object.freeze({ guidance: "Instructions", skills: "Skills", resources: "Resources", "first-input": "First message", pulled: "Told to read" }),
  reading: (/** @type {string} */ name) => `Reading what ${name} was told…`,
  unreadable: "What this agent was told isn't available right now.",
  // No launch record here says only that: not why (it may have started elsewhere, or before records were kept).
  nothing: (/** @type {string} */ name) => `OpenRig has no record on this computer of what ${name} was told.`,
  openInFiles: "Open in Files", back: "Back to the list", lines: (/** @type {number} */ a, /** @type {number} */ b) => (a === b ? `line ${a}` : `lines ${a}–${b}`),
  readByName: "The agent reads this by name, when it needs it; its text isn't shown here.",
  pointer: (/** @type {string} */ cmd) => `It's told to run ${cmd}.`,
  toldBy: (/** @type {number[]} */ n) => `Told by ${n.map((x) => `#${x}`).join(", ")}`,
  truncated: "Shortened here; the agent gets it whole.",
  /** What Check it is for, beside the button until it has run. */
  checkWhy: (/** @type {string} */ name) => `Finds anything ${name} is told to read or use that isn't there.`,
  /** The check's answer in a sentence, from its gaps: what isn't there, a reference that names more than one pack (it needs
   *  qualifying, nothing is missing), and the routing checks that fail (a sample task that wouldn't reach its skill, though the
   *  skill is there), each said as what it is. */
  found: (/** @type {string} */ name, /** @type {Array<{ kind?: string, ambiguous?: boolean }>} */ gaps) => {
    const routing = gaps.filter((g) => g.kind === "routing").length, ambiguous = gaps.filter((g) => g.kind !== "routing" && g.ambiguous).length;
    const missing = gaps.length - routing - ambiguous;
    const parts = [
      missing ? (missing === 1 ? `1 thing ${name} is told to read isn't there` : `${missing} things ${name} is told to read aren't there`) : "",
      ambiguous ? (ambiguous === 1 ? `1 thing ${name} is told to read names more than one pack` : `${ambiguous} things ${name} is told to read each name more than one pack`) : "",
      routing ? (routing === 1 ? "1 routing check fails" : `${routing} routing checks fail`) : "",
    ].filter(Boolean);
    if (parts.length === 1 && routing) return `${parts[0]} for ${name}`;
    return parts.length <= 1 ? parts.join("") : `${parts.slice(0, -1).join(", ")}, and ${parts.at(-1)}`;
  },
  fixable: (/** @type {number} */ n) => (n === 1 ? "1 has a one-line fix" : `${n} have a one-line fix`),
  readNotes: (/** @type {number} */ n) => (n === 1 ? "1 thing to know about this list" : `${n} things to know about this list`),
  check: "Check it", checking: "Checking…", recheck: "Check again",
  clean: (/** @type {string} */ name) => `Everything ${name} is told to read is there.`,
  notes: (/** @type {number} */ n) => (n === 1 ? "1 note" : `${n} notes`),
  showNotes: (/** @type {number} */ n) => (n === 1 ? "Show the note" : `Show ${n} notes`), hideNotes: "Hide notes",
  notesWhy: "Notes look wrong from this machine but may be right where they're meant (another machine's path).",
  fix: "The fix", propose: "Put it in Needs you", proposing: "Putting it in Needs you…",
  waiting: "Waiting for you in Needs you →", waitingAlready: "Already waiting for you in Needs you →",
  // The open card asks someone else (Core says whom): never "for you".
  waitingFor: (/** @type {string} */ name) => `Already waiting for ${name} in Needs you →`,
  // The agent's own instructions file is read by its runtime directly; a block's source reaches it only when a launch or restore rewrites the block, not an in-place restart.
  takesEffect: (/** @type {string} */ name, /** @type {boolean} */ ownFile = false) => (ownFile
    ? `Accepting it changes the file. ${name} reads it for certain at its next start; until then its running session may still have the old line.`
    : `Accepting it changes the file. ${name} keeps what it started with until its rig is brought back up (rig up --existing), which writes the change in; an in-place restart keeps the old text.`),
  decide: "What to decide", candidates: "Files with that name here",
  seePiece: (/** @type {number} */ n) => `See #${n}`,
  checkFailed: "The check couldn't run just now.",
});

const CHANNELS = /** @type {const} */ (["guidance", "skills", "resources", "first-input", "pulled"]);

/** @typedef {{ order: number, channel: string, kind: string, title: string, source: { layer: string, path: string | null, describe: string },
 *  file: string | null, lines?: { start: number, end: number }, text: string | null, truncated?: boolean, bytes: number, notes: string[],
 *  pointer?: { command: string, ref: string | null, toldBy: number[] }, filesRef?: { root: string, path: string } | null }} Piece */

/** The pieces by how they reached the agent, in Core's order, each group only where it has something. @param {any} r */
export function toldGroups(r) {
  const pieces = /** @type {Piece[]} */ (Array.isArray(r?.pieces) ? r.pieces : []);
  return CHANNELS.map((key) => ({ key, items: pieces.filter((p) => p.channel === key) })).filter((g) => g.items.length);
}

/** A check's gaps and notes for this one agent, gaps first. @param {any} chk */
export function findingsOf(chk) {
  const seat = Array.isArray(chk?.seats) ? chk.seats[0] : null;
  const all = Array.isArray(seat?.findings) ? seat.findings : [];
  // A gap with a fix ready comes first: it's the one the person can settle now.
  const gaps = all.filter((/** @type {any} */ f) => f.severity === "gap");
  return { gaps: [...gaps.filter((/** @type {any} */ f) => f.repair), ...gaps.filter((/** @type {any} */ f) => !f.repair)], notes: all.filter((/** @type {any} */ f) => f.severity === "note") };
}

/** A one-line fix as the line now and the line after, without the patch's own header. @param {string} diff */
export const diffLines = (diff) => diff.trimEnd().split("\n").filter((l) => !/^(--- |\+\+\+ |@@ )/.test(l));

const whenOf = (/** @type {string | null | undefined} */ iso) => {
  const t = Date.parse(iso ?? ""); if (!Number.isFinite(t)) return "";
  const d = new Date(t); return `${dayMonth(d)}, ${d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}`;
};

/** The tab. @param {HTMLElement} el @param {any} a @param {any} ctx @param {AbortSignal} signal */
/** @param {{ check?: boolean }} [opts] check: run the check as the tab opens (a repair receipt's link). */
export async function toldView(el, a, ctx, signal, opts = {}) {
  const root = mount(el);
  render(html`<div class="v2a-pane">${trusted(waiting(TWORDS.reading(a.name)))}</div>`, root);
  const base = `/api/studio/agents/${encodeURIComponent(a.id)}`;
  let r = await Promise.resolve(ctx.api(`${base}/told`, { signal })).catch(() => null);
  if (signal.aborted) return;
  if (r?.ok !== true) { render(html`<div class="v2a-pane"><p class="v2a-muted">${r?.why ?? TWORDS.unreadable}</p></div>`, root); return; }
  let groups = toldGroups(r);
  /** @type {{ tab: string, sel: Record<string, number>, open: boolean, chk: any, checking: boolean, chkWhy: string, showNotes: boolean,
   *  proposed: Record<string, { busy?: boolean, qitemId?: string, existing?: boolean, waitingFor?: string, why?: string }> }} */
  const st = { tab: groups[0]?.key ?? "guidance", sel: {}, open: false, chk: null, checking: false, chkWhy: "", showNotes: false, proposed: {} };
  const textHtml = new Map();   // order -> rendered text
  let textGen = 0;   // bumped when a re-read replaces the text: a render begun before it never writes its old text back
  const filesHref = (/** @type {any} */ ref) => (ref?.root ? ctx.href({ file: { root: ref.root, path: ref.path ?? "" } }) : "");
  const pieceAt = (/** @type {number} */ order) => (/** @type {Piece[]} */ (r.pieces ?? [])).find((p) => p.order === order);
  const show = (/** @type {number} */ order) => { const p = pieceAt(order); if (!p) return; st.tab = p.channel; st.sel[p.channel] = order; st.open = true; draw(); renderText(p); };

  /** A piece's text as Markdown, rendered when it opens. @param {Piece | undefined} p */
  async function renderText(p) {
    if (!p || p.text === null || textHtml.has(p.order)) return;
    const gen = textGen;
    const out = await markdown(p.text, { ctx, signal, quiet: true,
      // Relative links resolve beside the piece's own file; a piece with no file in Studio's roots leaves them as its words, while its
      // absolute links still open through Files.
      ...(p.filesRef?.root ? { file: { root: p.filesRef.root, path: p.filesRef.path ?? "" } } : { relativeLinks: false }) }).catch(() => `<pre>${esc(p.text ?? "")}</pre>`);
    if (gen !== textGen) return;
    textHtml.set(p.order, out);
    if (!signal.aborted) draw();
  }
  async function runCheck() {
    st.checking = true; st.chkWhy = ""; draw();
    const c = await Promise.resolve(ctx.api(`${base}/check`, { method: "POST", body: {}, signal })).catch(() => null);
    if (signal.aborted) return;
    // What the agent is told is read again too: after a fix, the check's list and the text under it agree without a
    // reload. A read that fails keeps the text as it was.
    const again = c?.ok === true ? await Promise.resolve(ctx.api(`${base}/told`, { signal })).catch(() => null) : null;
    if (signal.aborted) return;
    st.checking = false;
    if (c?.ok === true) st.chk = c; else st.chkWhy = c?.why ?? TWORDS.checkFailed;
    if (again?.ok === true) {
      r = again; groups = toldGroups(r); textHtml.clear(); textGen++;
      if (!groups.some((x) => x.key === st.tab)) st.tab = groups[0]?.key ?? "guidance";
    }
    draw();
    // The piece the view shows (draw's choice: the selected one, else its group's first) gets its text again.
    if (again?.ok === true) { const g = groups.find((x) => x.key === st.tab) ?? groups[0]; const cur = g?.items.find((p) => p.order === st.sel[g.key]) ?? g?.items[0]; if (cur) renderText(cur); }
  }
  async function propose(/** @type {string} */ repair) {
    st.proposed[repair] = { busy: true }; draw();
    const p = await Promise.resolve(ctx.api(`${base}/propose`, { method: "POST", body: { repair }, signal })).catch(() => null);
    if (signal.aborted) return;
    st.proposed[repair] = p?.ok === true ? { qitemId: p.qitemId, existing: p.existing === true, ...(typeof p.waitingFor === "string" && p.waitingFor ? { waitingFor: p.waitingFor } : {}) } : { why: p?.why ?? TWORDS.checkFailed };
    draw();
  }

  const findingTpl = (/** @type {any} */ f) => {
    const rep = f.repair, done = rep ? st.proposed[rep.id] : null, href = filesHref(f.filesRef);
    return html`<article class="v2a-tfind" data-finding=${f.id} data-severity=${f.severity}>
      <p class="v2a-tmsg">${f.message}</p>
      <p class="v2a-hint">${f.piece ? html`<button type="button" class="or-link" data-see-piece=${f.piece.order} @click=${() => show(f.piece.order)}>${TWORDS.seePiece(f.piece.order)}</button> · ${f.piece.title}` : nothing}${
        f.at ? html`${f.piece ? " · " : ""}${href ? html`<a class="v2a-go" href=${href}>${f.at.file.split("/").at(-1)}</a>` : f.at.file.split("/").at(-1)}, ${TWORDS.lines(f.at.line, f.at.line)}` : nothing}</p>
      ${rep ? html`<div class="v2a-trepair"><p class="v2a-kicker">${TWORDS.fix}</p><p>${rep.summary}</p><pre class="v2a-tdiff" data-diff>${diffLines(rep.diff).map((line) => html`<span class=${line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : ""}>${line}\n</span>`)}</pre>
        <p class="v2a-hint">${TWORDS.takesEffect(a.name, rep.effectAt ? rep.effectAt === "next-start" : rep.file === r.guidanceFile)}</p>
        ${done?.qitemId ? html`<a class="v2a-go" data-in-needs href=${ctx.href({ needs: { open: done.qitemId } })}>${done.waitingFor ? TWORDS.waitingFor(done.waitingFor) : done.existing ? TWORDS.waitingAlready : TWORDS.waiting}</a>`
          : html`<button type="button" class="or-btn primary" data-propose=${rep.id} ?disabled=${!!done?.busy} @click=${() => propose(rep.id)}>${done?.busy ? TWORDS.proposing : TWORDS.propose}</button>${done?.why ? html` <span class="v2a-muted" role="status">${done.why}</span>` : nothing}`}</div>`
        : f.decide ? html`<p><span class="v2a-kicker">${TWORDS.decide}</span> ${f.decide}</p>` : nothing}
      ${!rep && Array.isArray(f.candidates) && f.candidates.length ? html`<p class="v2a-hint">${TWORDS.candidates}: ${f.candidates.slice(0, 5).join(", ")}</p>` : nothing}
    </article>`;
  };
  const checkTpl = () => {
    const button = html`<button type="button" class=${st.chk ? "or-btn" : "or-btn primary"} data-check ?disabled=${st.checking} @click=${runCheck}>${st.checking ? TWORDS.checking : st.chk ? TWORDS.recheck : TWORDS.check}</button>`;
    if (!st.chk) return html`<section class="v2a-tcheck v2a-tstart">${button}<span class="v2a-muted" role="status">${st.chkWhy || TWORDS.checkWhy(a.name)}</span></section>`;
    const { gaps, notes } = findingsOf(st.chk);
    const fixes = gaps.filter((/** @type {any} */ f) => f.repair).length;
    return html`<section class="v2a-tcheck" data-check-result aria-live="polite"><div class="v2a-khead"><h3 class="v2a-tfound">${gaps.length ? TWORDS.found(a.name, gaps) : TWORDS.clean(a.name)}</h3>${
      fixes ? html`<span class="v2a-muted">${TWORDS.fixable(fixes)}</span>` : nothing}${notes.length ? html`<span class="v2a-muted"> · ${TWORDS.notes(notes.length)}</span>` : nothing}${button}</div>
      ${gaps.map(findingTpl)}
      ${notes.length ? html`<button type="button" class="or-link" data-show-notes @click=${() => { st.showNotes = !st.showNotes; draw(); }}>${st.showNotes ? TWORDS.hideNotes : TWORDS.showNotes(notes.length)}</button>${
        st.showNotes ? html`<p class="v2a-hint">${TWORDS.notesWhy}</p>${notes.map(findingTpl)}` : nothing}` : nothing}
      ${st.chkWhy ? html`<p class="v2a-muted" role="status">${st.chkWhy}</p>` : nothing}</section>`;
  };
  const detail = (/** @type {Piece | undefined} */ p) => {
    if (!p) return html`<article class="or-split-detail"></article>`;
    const href = filesHref(p.filesRef);
    const where = p.file ? html`<p class="v2a-hint" data-piece-file>${p.file}${p.lines ? `, ${TWORDS.lines(p.lines.start, p.lines.end)}` : ""}</p>` : nothing;
    const body = p.pointer ? html`<p>${TWORDS.pointer(p.pointer.command)}</p>${p.pointer.toldBy.length ? html`<p class="v2a-hint">${TWORDS.toldBy(p.pointer.toldBy)}</p>` : nothing}`
      : p.text === null ? html`<p class="v2a-muted">${TWORDS.readByName}</p>`
      : textHtml.has(p.order) ? html`<div class="md v2a-kdoc">${trusted(textHtml.get(p.order))}</div>${p.truncated ? html`<p class="v2a-hint">${TWORDS.truncated}</p>` : nothing}` : html`<p class="v2a-muted">Reading…</p>`;
    return html`<article class="or-split-detail" data-told-detail=${p.order}><button class="or-link v2-phone-only v2a-back" type="button" @click=${() => { st.open = false; draw(); }}>‹ ${TWORDS.back}</button>
      <div class="v2a-khead"><span class="v2a-kicker">#${p.order} · ${TWORDS.channels[/** @type {keyof typeof TWORDS.channels} */ (p.channel)] ?? p.channel}</span>${href ? html`<a class="v2a-go" data-open-file href=${href}>${TWORDS.openInFiles}</a>` : nothing}</div>
      <h3 class="v2a-ktitle">${p.title}</h3><p class="v2a-tsource" data-source>${p.source.describe}</p>${where}
      ${p.notes.map((n) => html`<p class="v2a-tnote" role="note">${n}</p>`)}${body}</article>`;
  };
  const draw = () => {
    if (signal.aborted) return;
    const when = whenOf(r.launchedAt);
    const notes = Array.isArray(r.notes) ? r.notes : [];
    if (!groups.length) {
      render(html`<div class="v2a-pane v2a-told"><p class="v2a-muted">${notes[0] ?? TWORDS.nothing(a.name)}</p></div>`, root); return;
    }
    const g = groups.find((x) => x.key === st.tab) ?? groups[0];
    const cur = g.items.find((p) => p.order === st.sel[g.key]) ?? g.items[0];
    if (cur && st.sel[g.key] === undefined) { st.sel[g.key] = cur.order; queueMicrotask(() => renderText(cur)); }
    const seg = html`<div class="or-tabs segmented" role="group" aria-label=${TWORDS.label}>${groups.map((x) => html`<button type="button" data-ttab=${x.key} aria-pressed=${String(x.key === g.key)} @click=${() => { st.tab = x.key; st.open = false; draw(); const p = x.items.find((i) => i.order === st.sel[x.key]) ?? x.items[0]; renderText(p); }}>${TWORDS.channels[x.key]} <span class="or-chip-count">${x.items.length}</span></button>`)}</div>`;
    const list = html`<nav class="or-split-list" aria-label=${TWORDS.channels[g.key]}>${g.items.map((p) => html`<button type="button" data-piece=${p.order} aria-current=${cur?.order === p.order ? "true" : nothing} @click=${() => show(p.order)}><span class="or-split-title">#${p.order} ${p.title}</span><span class="or-split-meta">${p.source.describe}${p.notes.length ? " · ⚑" : ""}</span></button>`)}</nav>`;
    render(html`<div class="v2a-pane v2a-told"><p class="v2a-lede">${TWORDS.lede(a.name, when)}</p>
      ${checkTpl()}${notes.length ? html`<details class="v2a-tread"><summary>${TWORDS.readNotes(notes.length)}</summary>${notes.map((n) => html`<p class="v2a-tnote" role="note">${n}</p>`)}</details>` : nothing}<div class="v2a-kbar">${seg}</div><div class="or-split v2a-ksplit" ?data-open=${st.open}>${list}${detail(cur)}</div></div>`, root);
  };
  draw();
  if (opts.check && !st.chk && !st.checking) void runCheck();
}
