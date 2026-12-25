// @ts-check
// A header's state, as the approved boards draw it: the kit's mono chip ("IDLE SINCE 20:29", "WAITING AT A PROMPT · 12 MIN"), its tone
// from the state (chipTone), with the state's dot. Every Studio header that says an agent's state draws it here: the
// agent page, a paired machine's seat and a network agent (the boards are the reference; the earlier dot-and-words
// look for headers is withdrawn). Tables, cards and About keep the dot and words (the kit's .or-status).
import { html, nothing, trusted } from "../../shell/tpl.mjs";
import { icon } from "../../kit/icons.mjs";

/** The kit's chip tone for a state (the shared shape for kit 1.23.0): working or active is ok (green), waiting at a prompt or needs you is
 *  warn (amber), stuck or offline is bad, and a seat that stopped unexpectedly is warn; stopped on purpose, idle, connected and unknown are the plain muted chip.
 *  @param {{ kind?: string, cls: string, line?: string }} s */
export const chipTone = (s) => (s.kind === "stopped" ? "" : s.line === "stuck" || s.cls === "offline" ? "bad" : s.cls === "working" ? "ok" : s.cls === "waiting" || s.line === "waiting" ? "warn" : "");

/** The mark beside a state's words: its dot, or the icon of a seat that stopped unexpectedly. title: where its words aren't beside it.
 *  hidden: words for a screen reader, inside the dot so they go when it does (the icon's label is its title).
 *  @param {{ kind?: string, cls: string }} s @param {string} [title] @param {string} [hidden] */
export const stateMark = (s, title = "", hidden = "") => (s.kind === "lost" ? html`<span class="v2-lost" role=${title ? "img" : nothing} aria-label=${title || nothing} title=${title || nothing} aria-hidden=${title ? nothing : "true"}>${trusted(icon("failed", { size: 12 }))}</span>`
  : html`<span class=${`or-dot ${s.cls}`} title=${title || nothing} aria-hidden=${title ? nothing : "true"}>${hidden ? html`<span class="vh">${hidden}</span>` : nothing}</span>`);
/** The muted line under a state that has one ("Status unknown": why Studio can't say). @param {{ note?: string }} s */
export const stateNote = (s) => (s.note ? html`<span class="v2-statenote" data-state-note>${s.note}</span>` : nothing);
/** An About card's state: the mark, the words in their colour, and the muted line. @param {{ kind?: string, cls: string, line?: string, words: string, detail?: string, note?: string }} s */
export const aboutState = (s) => html`<span class=${`or-status v2-state ${s.line || s.cls}`}>${stateMark(s)}${s.detail || s.words}</span>${stateNote(s)}`;

/** One header's state chip. @param {{ kind: string, cls: string, words: string, detail?: string, line?: string }} s
 *  @param {{ net?: boolean }} [o] net: a network agent's (its state's attribute is data-net-state) */
export const stateChipTpl = (s, { net = false } = {}) => {
  // The kit's .or-chip.mono and its tone, with .or-agent-chip for the boards' sizes.
  const cls = `or-chip mono or-agent-chip v2a-chip ${chipTone(s)}`.trim();
  const dot = stateMark(s);
  return net ? html`<span class=${cls} data-net-state=${s.kind}>${dot}${s.detail || s.words}</span>`
    : html`<span class=${cls} data-true-state=${s.kind}>${dot}${s.detail || s.words}</span>`;
};
