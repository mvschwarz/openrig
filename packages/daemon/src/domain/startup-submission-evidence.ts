import {
  composerPromptClassForRuntime,
  composerPromptIsAmbiguous,
  composerSelectionPrefixPattern,
  findComposerInputLineIndex,
} from "./composer-prompts.js";

const normalize = (text: string): string => text.replace(/\s+/g, "");
// Claude 2.1.289 briefly replaces its mode bar after a bracketed paste.
// The hint is the bare line or carries an effort suffix, which depends on the seat's effort setting.
// Vim mode puts `-- INSERT --` ahead of either footer, and a narrow pane truncates the mode bar's hint,
// so a mode-bar line is also known by its leading marker.
const VIM_MODE_PREFIX = /^-- INSERT --\s*/;
const MODE_BAR_START = /^(?:⏵⏵|⏸)(?:\s|$)/;
// Claude Code 2.1.326's context warning, which a long-lived seat shows at the footer's right (#2429): with auto-compact
// on, `N% until auto-compact`, `auto-compact is next` or `N% context used`; without it, `Context low (N% remaining)`,
// alone or with `· /compact to free up space`; either may end in `· /model <alias>` instead.
const PERCENT = String.raw`(?:100|[1-9]?\d)%`;
const CONTEXT_NOTICE = String.raw`(?:(?:${PERCENT} until auto-compact|auto-compact is next|${PERCENT} context used)`
  + String.raw`(?: · \/model [A-Za-z0-9._\[\]-]+)?`
  + String.raw`|Context low \(${PERCENT} remaining\)(?: · (?:\/compact to free up space|\/model [A-Za-z0-9._\[\]-]+))?)`;
export const CLAUDE_CLEAR_HINT = /^new task\? \/clear to save \d+(?:\.\d+)?k tokens$/;
// Claude can leave these noninteractive warnings BELOW the input box and mode bar.
// Recognize the complete input block, never a warning or historical prompt alone.
export const CLAUDE_STATUS_WARNINGS = [
  /^✘ Auto-update failed(?:: [^·\r\n]+)? · Run claude doctor$/,
  /^✘ Auto-update failed · Try claude doctor or (?:npm i -g @anthropic-ai\/claude-code|cd ~\/\.claude\/local && npm update @anthropic-ai\/claude-code)$/,
  /^✘ Auto-update failed · Try claude doctor or npm i -g @anthropic-ai\/claude-c…$/,
  /^tmux focus-events off · add 'set -g focus-events on' to ~\/\.tmux\.conf and re…$/,
  /^You've used (?:\d|[1-9]\d)% of your weekly limit · resets \d{1,2}(?::\d{2})?(?:am|pm) \(UTC\)$/,
  // #1641: Claude's update banner, whatever installer it names: Claude 2.1.293's wording, and the wording that replaced
  // it in Claude Code 2.1.326 (reported on 2.1.345): `Update available · run <command>`, then ` (auto-update failed)`
  // when that failed.
  /^Update available! Run: \S.*$/,
  /^Update available · run \S.*$/,
  // The context hint, as Claude prints it; reported as the last line below the mode bar on one seat.
  CLAUDE_CLEAR_HINT,
  /^~\d+(?:\.\d+)?k uncached · \/clear to start fresh$/,
  // After Claude installs an update: "/restart to apply" (a Claude seat, 2026-10-30), "Restart to apply", or
  // "Restart to update" on its own row (Claude 2.1.319, #2605).
  /^✔ Update installed · (?:\/restart to apply|Restart to (?:apply|update))$/,
  // Claude 2.1.322 and 2.1.323, at the paste hint's right after a pasted prompt is submitted (OBS1 A/B frames, 11-28):
  // the input box above is empty, and without this the draft-aware guard read it as unknown and held the next send.
  /^Removed \d+ invisible characters? from your prompt$/,
];
// Claude can draw noninteractive UI rows after its mode footer. They do not
// replace the composer and should only be skipped when they match a known row.
export const CLAUDE_STATUS_DECORATIONS = [
  /^\d[\d,]* tokens$/,
  /^current: \d+(?:\.\d+){2} · latest: \d+(?:\.\d+){2} ✔ Update installed · Restart to update$/,
  /^\/rc$/,
];
// Claude's Remote Control indicator, on its own row under the mode footer, in its other unselected labels (Claude Code
// 2.1.316 to 2.1.332): connecting, active ("/rc" above once it has been seen a few times), reconnecting and failed. Also
// its off-state hint, right-aligned on that row on a fresh session of an account that can use Remote Control (Claude
// Code 2.1.314, a claude.ai sign-in): "control this session from your phone · /remote-control". The footer search skips
// these exact rows only: a hint clipped on a narrow pane (Claude ends a clipped footer hint in "…") stays unrecognized.
// A selected indicator (↓) is drawn inverse with its "· <key> view" hint, and Enter opens its panel, so it is never one
// of them. Not in STATUS_NOTICE: no frame shows one on the paste hint's row.
export const CLAUDE_REMOTE_CONTROL_ROWS = [
  /^\/rc (?:connecting…|active|reconnecting|failed)$/,
  /^control this session from your phone · \/remote-control$/,
];
// Only a known effort hint, context warning, or a notice the reader knows on its own row (the lists above, each
// `^…$`) may share the paste-hint row. A wide pane draws a notice there in full; a narrow one gives it its own row,
// skipped as a status row, so a row clipped to that width (ending in `…`) never shares the hint's (#3231). Any other
// right side, such as a draft's text, is not the hint (#2429).
const STATUS_NOTICE = [...CLAUDE_STATUS_WARNINGS, ...CLAUDE_STATUS_DECORATIONS].filter(row => !row.source.endsWith("…$"))
  .map(row => `(?:${row.source.slice(1, -1)})`).join("|");
const PASTE_HINT = new RegExp(String.raw`^paste again to expand(?:\s{2,}(?:[◐●○◑◒◓] (?:low|medium|high|xhigh|max) · \/effort|${STATUS_NOTICE}|${CONTEXT_NOTICE}))?$`);
export const isClaudePasteHint = (line: string): boolean => PASTE_HINT.test(line.replace(VIM_MODE_PREFIX, ""));
export const isComposerFooter = (line: string): boolean => {
  const bar = line.replace(VIM_MODE_PREFIX, "");
  return (bar === "" && line !== "") || /(?:shift\+tab to cycle|\? for shortcuts)/i.test(bar) || MODE_BAR_START.test(bar)
    || PASTE_HINT.test(bar);
};
// A row between Claude's closing rule and its footer that a person's statusLine does not print, or that a menu, picker
// or dialog could be drawing (#2798): a blank row (a fullscreen renderer reserves one for a statusLine that prints
// nothing), `❯`, `›` or `»` anywhere in the row (so a statusLine that uses one as a separator reads as not one), a row
// that starts with a numbered choice (`1. `, `2) `) with or without a border or gutter before it, a box corner, or a row
// framed by side borders. Anything else there is read by position as a statusLine row, including the indicator Claude
// draws at the right of the first one (`● high · /effort`, which sits on the footer row when no statusLine prints).
export const CLAUDE_NOT_STATUS_LINE_ROW = /^\s*$|[❯›»╭╮╰╯┌┐└┘]|^[\s│┃⎿]*\d+[.)]\s|^\s*[│┃].*[│┃]\s*$/;
// This placeholder occupies an empty composer while submitted text is queued.
export const QUEUED_PLACEHOLDER = normalize("Press up to edit queued messages");
// Claude's faint `Try "…"` suggestion in an empty box. The capture is unstyled, so it is read as other text and
// never as the sent text, even when the text is the suggestion itself. Matched on the normalized body.
export const CLAUDE_TRY_SUGGESTION = /^Try"[^"]*"$/;

/** The same composer region used by the startup Enter guard. No transcript fallback. */
export function composerRegion(pane: string | null, runtime: string | null = null) {
  const promptClass = composerPromptClassForRuntime(runtime);
  const lines = (pane ?? "").split("\n");
  const inputAt = findComposerInputLineIndex(lines, promptClass);
  let end = -1;
  if (inputAt >= 0) {
    // Prompt text can itself contain rules (the startup challenge does), and a rule in the prompt can be followed by a
    // line that looks like a mode bar. The composer's closing rule is the last rule on the screen: only the footer
    // lines come after it. An unrecognized footer under it leaves the region unverified rather than falling back to
    // a rule inside the prompt. On Claude, a person's statusLine draws its rows between that rule and the footer; they
    // are read by position, as claudeSeatIdle reads them, and none may be a row a statusLine does not print (#2798).
    for (let i = lines.length - 1; i > inputAt; i--) {
      if (!/^[─═-]{10,}$/.test(lines[i]!.trim())) continue;
      const below = lines.slice(i + 1);
      const footer = below.findIndex((row) => row.trim() !== "" && isComposerFooter(row.trim()));
      const gap = footer < 0 ? [] : below.slice(0, footer);
      // Only blank rows above the footer: as before. With statusLine rows there, every row of the gap, blank ones too,
      // must pass the rule (a blank row between them is what a fullscreen renderer or a menu could leave).
      if (footer >= 0 && (gap.every((row) => !row.trim())
        || (runtime === "claude-code" && !gap.some((row) => CLAUDE_NOT_STATUS_LINE_ROW.test(row))))) end = i;
      break;
    }
  }
  const body = inputAt < 0 || end < 0 || composerPromptIsAmbiguous(lines, inputAt, promptClass)
    || composerSelectionPrefixPattern(promptClass).test(lines[inputAt]!.trimStart())
    ? null : normalize(lines.slice(inputAt, end).join("\n").trimStart().slice(1));
  return { body, markerLine: inputAt < 0 ? null : inputAt + 1,
    closingRuleLine: end < 0 ? null : end + 1, capturedLines: pane === null ? 0 : lines.length };
}

/** Whether Claude's input box is drawn: its input line, then a closing rule with the composer footer under it. */
export function claudeInputBoxDrawn(pane: string | null): boolean {
  const { markerLine, closingRuleLine } = composerRegion(pane, "claude-code");
  return markerLine !== null && closingRuleLine !== null;
}

/** Whether a screen has no input line at all, as while Claude is still drawing it: not a draft and not a dialog. */
export function startupNoInputLine(pane: string | null, runtime: string | null = null): boolean {
  return Boolean(pane?.trim()) && composerRegion(pane, runtime).markerLine === null;
}

/** An echoed turn or a partial/opaque composer stays unverified. */
export function inspectStartupStagedText(pane: string | null, expected: string, runtime: string | null = null): "staged" | "clear" | "unverified" {
  const { body } = composerRegion(pane, runtime);
  if (body === null) return "unverified";
  if (!body) return "clear";
  if (body === normalize(expected)) return "staged";
  return body === QUEUED_PLACEHOLDER ? "clear" : "unverified";
}

// Claude 2.1.289 shows a long bracketed paste as this label until it is submitted; +M is the number of
// newlines in the pasted text (8 of 8 pastes in retained native runs). Matched on the normalized body. A paste with no
// newline (a single line over 800 characters in 2.1.326) shows no count: `[Pasted text #N]`; one newline shows `+1 line`, singular (#2429).
export const COLLAPSED_PASTE = /^\[Pastedtext#\d+(?:\+(\d+)lines?)?\]$/;

export const STARTUP_UNCONFIRMED_REASON = {
  staged: "the prompt still looked staged in the input box",
  unobservable: "the input box could not be observed",
  unclear: "the input box did not clearly show the prompt as submitted",
  retryRefused: "the guarded Enter retry did not go through",
  notReported: "Claude did not report taking the prompt, though its input box read empty",
} as const;

/** Whether the composer holds only Claude's collapsed label for a paste with the expected text's newline count. */
export function startupOwnCollapsedPaste(pane: string | null, expected: string, runtime: string | null = null): boolean {
  const { body } = composerRegion(pane, runtime);
  const label = body === null ? null : COLLAPSED_PASTE.exec(body);
  return label !== null && Number(label[1] ?? 0) === expected.split("\n").length - 1;
}

/** Whether the composer holds nothing but Claude's collapsed label for a paste, whatever count the label shows. Claude Code
 *  2.1.330 kept a fresh seat's first startup paste as "[Pasted text #1 +163 lines]" with a count that didn't match the
 *  newlines OpenRig sent, its Enter lost, so the exact-count check above didn't own it and nothing pressed Enter again.
 *  Startup owns such a label only right after its own paste, with nothing typed since. */
export function startupLonePasteLabel(pane: string | null, runtime: string | null = null): boolean {
  const { body } = composerRegion(pane, runtime);
  return body !== null && COLLAPSED_PASTE.test(body);
}

// A fresh Claude's first input, as startup sends it; a runtime switch's handover to a Claude successor uses the same rules.
// Expanded startup text can put the current input marker above 50 scrollback lines.
export const STARTUP_SUBMIT_CAPTURE_LINES = 200;
// Claude Code 2.1.289 has taken Enter on a large startup paste after the first look, while the composer
// still showed that paste collapsed. Only that transient is looked at again, 200 ms apart, up to this many
// times: about 5 s of waiting per send, plus capture time. Nothing is typed meanwhile.
export const STARTUP_SUBMIT_SETTLE_LOOKS = 25;
// A prompt still staged after a guarded retry is retried again, up to this many retries in all, each after
// the 200 ms look. Every retry is guarded: Enter goes in only while the composer holds exactly the text we typed.
export const STARTUP_SUBMIT_RETRIES = 2;
// A fresh Claude can lose its first startup Enter while it is still starting: the first look then finds the input box
// empty because our paste hasn't drawn yet, and that reads as submitted (OBS1, 11-28: 3 of 40 0.7.25 starts read clear
// there with the prompt left staged, and none of them reported a UserPromptSubmit hook; all 75 starts that did submit
// reported one, a median of about 1.2 s after the identity prompt's Enter). So a fresh start's first send waits, at most this long, for this session's
// own UserPromptSubmit hook before an empty input box counts as submitted, then looks again.
export const STARTUP_SUBMIT_EVIDENCE_WAIT_MS = 8000;

type ReadPane = () => Promise<string | null>;
type Sleep = (ms: number) => Promise<void>;

/**
 * A fresh launch can read ready before Claude has drawn its input box: on Linux the pane names `claude` the moment
 * Claude starts, and startup text pasted then sat unsent. Before a fresh start's first send, look at the visible
 * screen until the input box the startup check reads is drawn, at most STARTUP_SUBMIT_SETTLE_LOOKS looks 200 ms
 * apart. A screen that never shows one within that, or can't be read, is sent to as before. Observation only.
 */
export async function waitForClaudeInputBox(readScreen: ReadPane, sleep: Sleep): Promise<void> {
  for (let look = 0; look < STARTUP_SUBMIT_SETTLE_LOOKS; look++) {
    let screen: string | null;
    try { screen = await readScreen(); } catch { return; }
    if (screen === null || claudeInputBoxDrawn(screen)) return;
    await sleep(200);
  }
}

/** Whether Claude's input box holds only its own `Try "…"` suggestion: drawn, with nothing typed or pasted into it yet. */
function claudeSuggestionOnly(pane: string, runtime: string | null): boolean {
  const { body } = composerRegion(pane, runtime);
  return runtime === "claude-code" && body !== null && CLAUDE_TRY_SUGGESTION.test(body);
}

/**
 * Claude can take the startup Enter after the first look while the composer still shows our paste collapsed, and a
 * fresh Claude can still be drawing its screen, with no input line at all, or show its input box with only its
 * `Try "…"` suggestion, our paste not drawn yet, when the first look comes. Only those three transients are looked at
 * again, until the composer reads clear or staged, shows anything else, or the looks run out. A draft, ghost text
 * after our text, a dialog or any other mismatch keeps its verdict. Observation only: a suggestion that stays is still
 * unverified and gets no Enter.
 * Remaining ambiguity: a person who clears a collapsed paste with the same line count inside the window reads
 * as submitted.
 */
export async function settleOwnStartupPaste(read: ReadPane, pane: string, text: string, runtime: string | null, sleep: Sleep,
  ownsLoneLabel = false): Promise<{
  pane: string; state: ReturnType<typeof inspectStartupStagedText>; looks: number;
}> {
  let state = inspectStartupStagedText(pane, text, runtime);
  let looks = 0;
  const ownLabel = (p: string) => startupOwnCollapsedPaste(p, text, runtime) || (ownsLoneLabel && startupLonePasteLabel(p, runtime));
  while (state === "unverified" && looks < STARTUP_SUBMIT_SETTLE_LOOKS
    && (ownLabel(pane) || startupNoInputLine(pane, runtime) || claudeSuggestionOnly(pane, runtime))) {
    await sleep(200);
    // A failed re-look adds nothing; the last usable observation stands.
    const next = await read().catch(() => null);
    if (!next?.trim()) break;
    pane = next;
    state = inspectStartupStagedText(pane, text, runtime);
    looks++;
  }
  return { pane, state, looks };
}

export interface StartupSubmissionEvidence {
  /** One-based positions in this capture, not absolute terminal rows. */
  markerLine: number | null;
  closingRuleLine: number | null;
  capturedLines: number;
  captureScrollbackLines: number;
  /** Diagnostic only; absent for unavailable captures or an excluded selector. */
  reason?: "unrecognized_composer_boundary" | "extracted_text_mismatch";
  windowsOmitted: "unclassified-startup-text";
}

export interface StartupSubmissionDiagnostic {
  startupAttemptId: string;
  /** One-based order among this orchestrator's interactive sends. */
  sendOrder: number;
  source: "initial_identity" | "restore_preload" | "post_launch_file" | "challenge" | "startup_proof_instruction" | "after_files" | "after_ready" | "predecessor_recap";
  /** Zero-based index in the authored action list, when applicable. */
  actionIndex?: number;
  /** `look` is set only when our collapsed paste was looked at again: 0 for the first look, n for the last. */
  observations: Array<StartupSubmissionEvidence & { phase: "initial" | "guarded_retry" | "after_retry" | "after_submit_wait"; look?: number }>;
  /** Transport result only; ok does not assert model consumption. */
  retry: "not_run" | "ok" | "refused_or_failed" | "threw";
}

/** No excerpts: every startup source accepts arbitrary, potentially credential-bearing text.
 * Fixed-size metadata per capture (at most three per send), never a pane/prompt dump.
 * Diagnostics must not turn a delivery decision into a failure. */
export function startupSubmissionEvidence(pane: string | null, expected: string, captureScrollbackLines: number, runtime: string | null = null): StartupSubmissionEvidence | undefined {
  try {
    const { body, ...positions } = composerRegion(pane, runtime);
    const reason = !pane?.trim() ? undefined
      : positions.markerLine === null || positions.closingRuleLine === null ? "unrecognized_composer_boundary"
      : body !== null && body !== normalize(expected) ? "extracted_text_mismatch" : undefined;
    return { ...positions, ...(reason ? { reason } : {}), captureScrollbackLines, windowsOmitted: "unclassified-startup-text" };
  } catch {
    return undefined;
  }
}
