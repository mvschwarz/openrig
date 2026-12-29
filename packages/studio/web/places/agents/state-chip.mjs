// @ts-check
// A header's state, as the approved boards draw it: the kit's mono chip ("IDLE SINCE 20:29", "WAITING AT A PROMPT · 12 MIN"), its tone
// from the state (chipTone), with the state's dot. Every Studio header that says an agent's state draws it here: the
// agent page, a paired machine's seat and a network agent (the boards are the reference; the earlier dot-and-words
// look for headers is withdrawn). Tables, cards and About keep the dot and words (the kit's .or-status).
import { html } from "../../shell/tpl.mjs";

/** The kit's chip tone for a state (the shared shape for kit 1.23.0): working or active is ok (green), waiting at a prompt or needs you is
 *  warn (amber), stuck or offline is bad; idle, connected and unknown are the plain muted chip. @param {{ cls: string, line?: string }} s */
export const chipTone = (s) => (s.line === "stuck" || s.cls === "offline" ? "bad" : s.cls === "working" ? "ok" : s.cls === "waiting" ? "warn" : "");

/** One header's state chip. @param {{ kind: string, cls: string, words: string, detail?: string, line?: string }} s
 *  @param {{ net?: boolean }} [o] net: a network agent's (its state's attribute is data-net-state) */
export const stateChipTpl = (s, { net = false } = {}) => {
  // The kit's .or-chip.mono and its tone, with .or-agent-chip for the boards' sizes.
  const cls = `or-chip mono or-agent-chip v2a-chip ${chipTone(s)}`.trim();
  const dot = html`<span class=${`or-dot ${s.cls}`} aria-hidden="true"></span>`;
  return net ? html`<span class=${cls} data-net-state=${s.kind}>${dot}${s.detail || s.words}</span>`
    : html`<span class=${cls} data-true-state=${s.kind}>${dot}${s.detail || s.words}</span>`;
};
