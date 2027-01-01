import { isIssuedConversationAddress } from "./return-route.js";
import { inputReadDiagnostic, type InputReadDiagnostic } from "./input-read-diagnostic.js";
import { RunnerChannel, RunnerChannelError } from "./runner-channel.js";
import { readNamedSessionPid, captureNamedSessionContent, captureNamedSessionScreen } from "../adapters/session-pane-lookup.js";
import { listNamedSessionPanes } from "../adapters/session-pane-lookup.js";
import { expectedActivity, expectedConversation, sameConversation, sameExpectedActivity, resolveExpectedConversation,
  EXPECTED_ACTIVITY_SUPERSEDED, type ActivityCondition, type ExpectedActivity, type ExpectedConversation } from "./expected-conversation.js";
import { restoreSessionUserHome } from "./managed-restore-read-access.js";
import type { ContextUsageStore } from "./context-usage-store.js";
import { physicalSessionName } from "./session-registry.js";
import { currentClaudeMcpMenu } from "./claude-mcp-menu.js";
import { currentClaudeThemeMenu } from "./claude-theme-menu.js";
import { currentClaudeModelMenu, currentCodexModelPicker, isModelPickerHeader } from "./native-model-picker.js";
import { currentCodexCommandApproval, isCodexCommandApprovalEvidence } from "./codex-command-approval.js";
import { currentClaudeResumePicker, looksLikeCodexHookReviewPrompt } from "./native-resume-probe.js";
import stringWidth from "string-width";
import { CODEX_LIVE_WORKING_FRAME_PATTERN, CODEX_TURN_STATUS_PATTERN } from "./codex-pane-patterns.js";
import { createHash, randomUUID } from "node:crypto";
import { CLAUDE_CLEAR_HINT, CLAUDE_NOT_STATUS_LINE_ROW, CLAUDE_REMOTE_CONTROL_ROWS, CLAUDE_STATUS_DECORATIONS, CLAUDE_STATUS_WARNINGS, COLLAPSED_PASTE, composerRegion, isComposerFooter, isClaudePasteHint, inspectStartupStagedText, QUEUED_PLACEHOLDER, startupLonePasteLabel, startupNoInputLine, startupOwnCollapsedPaste, startupSubmissionEvidence, STARTUP_SUBMIT_CAPTURE_LINES, STARTUP_SUBMIT_EVIDENCE_WAIT_MS, STARTUP_SUBMIT_RETRIES, type StartupSubmissionEvidence } from "./startup-submission-evidence.js";
import { watchPromptSubmit, type PromptSubmitWatch } from "./prompt-submit-watch.js";
import {
  composerContainsOwnedText,
  composerNumberedChoicePattern,
  composerPromptClassForRuntime,
  composerPromptIsAmbiguous,
  composerSelectionPrefixPattern,
  COMPOSER_DRAFT_PATTERN,
  COMPOSER_EMPTY_CODEX_PLACEHOLDER_PATTERN as CODEX_EMPTY_COMPOSER_PATTERN,
  COMPOSER_EMPTY_PATTERN,
  COMPOSER_PROMPT_CLASS,
  COMPOSER_SELECTION_PATTERN,
  COMPOSER_SELECTION_SCAN_PATTERN,
  findComposerInputLineIndex,
  stripComposerPromptGlyph,
  readComposerPromptLine,
  COMPOSER_COLLAPSED_PASTE_PATTERN,
  type ComposerInput,
  type ComposerSnapshot,
} from "./composer-prompts.js";
export { inspectStartupStagedText } from "./startup-submission-evidence.js";
import { HELD_RETRY_NOT_ADMITTED, OutboxHandler, OutboxHandlerError, PERSON_DRAFT_HELD_TAG, WATCHDOG_OCCURRENCE_PREFIX } from "./outbox-handler.js";
import { declaredCapabilities, readSendOutcome, type WrittenFact } from "./connection-contract.js";
import { confirmedUnwrittenRetry, DraftAwareDelivery, type GuardedDeliverySummary, type QueueWakeFacts } from "./draft-aware-delivery.js";
import type Database from "better-sqlite3";
import { reusedStatement } from "../db/reused-statement.js";
import type { RigRepository } from "./rig-repository.js";
import { communityHarnessOf, isCommunityHarnessRuntime } from "./built-in-runtimes.js";
import { claudeResumeRotation, codexResumeRotation, sessionCommunityHarnessSelect, type SessionRegistry } from "./session-registry.js";
import type { TmuxAdapter, TmuxResult } from "../adapters/tmux.js";
import { tmuxNotAnswering } from "../adapters/tmux-diagnostics.js";
import { tmuxUnsetWindowSizeCommand } from "../adapters/tmux-server.js";
import { newPinHolder, readPinSizing, recordPin, releasePin, WINDOW_SIZE_PRIOR_OPTION, withWindowPin, type PinRelease } from "../terminal/window-pin.js";
import { latestHookPermissionPending, latestHookWaitsOnPerson, type AgentActivityStore } from "./agent-activity-store.js";
import type { EventBus } from "./event-bus.js";
import type { AgentActivity } from "./types.js";
import { DeliveryGuardError, type AdmissionInput, type GuardTarget, type SeatDeliveryGuard } from "./seat-delivery-guard.js";
import { withUrgentLine } from "./urgent-line.js";
import { wrapPaneEnvelope, appendDeliveredSegment, type EnvelopeScope } from "../lib/pane-envelope.js";
import { isBoundTerminalSeat } from "./terminal-seat.js";
import { getSelfHostId } from "./hosts/fanout-contract.js";
import { SeatIdentityStore } from "./seat-identity-store.js";
import { isShellForeground, isWindowsShellHost } from "./shell-classifier.js";
import { verifyWindowsPaneReceiver } from "./windows-pane-receiver.js";
import { explainNativeRejection, listNativeProcesses, observeClaudeDelivery, verifyCodexPaneProcess, type ClaudeDeliveryObservation, type ClaudeResumeRotation, type NativeProcessLister } from "./native-process-lineage.js";
import type { SlowOperationInstrumentation } from "./slow-op-recorder.js";
import { hashSentText, type CaptureObserverSink, type CaptureSlot, type ObservationInput, type ObservedBinding } from "./capture-observer.js";
import { isAttentionRequiredReadinessCode, type NodeBinding, type ReadinessOptions, type ReadinessResult, type PreparedInput } from "./runtime-adapter.js";
import { getLatestStartupFailedEvent, hasClaudeResumeIdentityWork, isRecoverableStartupFailure } from "./startup-orchestrator.js";
import { resolveSeatKind, seatInboundTransport } from "./seat-kinds.js";
import type { HookBridge } from "./hook-bridge.js";
import type { WatchdogUsageLimitState } from "./watchdog-usage-limit.js";

// OPR.0.4.1.10 — send-readiness freshness. The runtime-hook store keeps a 5min freshness for activity
// DISPLAY, but "safe to send NOW" needs a tight window: a stale "idle" read must not authorize a send
// into what may since have become a prompt. Beyond this window the hook is ignored for send-readiness
// and we fall through to the real-time capture-pane probe. Founder-tunable later.
// Value (15s) is research-shaped, not a prior: terminal-state currency in comparable agent tooling is
// SECONDS-scale — agtx caches pane status with a ~2s TTL, and the SWE-agent/OpenDevin-derived heuristics
// (daintree #3938) cite Claude 1-3s / Codex 3-5s inter-tool-call gaps with a 6s idle debounce. A 15s
// window comfortably spans one inter-tool gap (so a mid-turn reading stays trusted) while refusing to
// authorize a send from a reading tens of seconds old. (EXA: agtx#14, daintree#3938.)
export const SEND_READINESS_FRESHNESS_MS = 15_000;

// transport.verify_input_box: each extra input-box read gives up after this long and reads `unavailable`. A deadline
// budget, not a guarantee: the pre-Enter read comes after the existing 200 ms wait and can add about this much before
// Enter, and the post-Enter process read about this much before the reply. A read that misses it leaves the send
// unconfirmed, and Enter is still sent once.
const INPUT_BOX_READ_DEADLINE_MS = 500;

// #14: a typed message to a Claude seat counts as taken on Claude's own UserPromptSubmit report, as a fresh seat's
// startup prompt does (#4096). On Claude Code 2.1.330 the report came about 0.15 s after the send, both for an idle seat
// and for a message queued behind a long foreground tool call (lane run, 11-28). With no report this long after an
// Enter, the input box is looked at: OpenRig's own message still there means the Enter never reached Claude.
const SUBMIT_REPORT_FIRST_LOOK_MS = 1000;

/** Where a typed message to a Claude or Codex seat stands after its Enter (#14). `reported`: the seat reported taking a
 *  prompt. `clear`: OpenRig's own text is no longer in its input box, and it's a Codex seat or one whose hooks aren't known
 *  to report; `empty` says the box actually read empty (on a seat whose hooks don't report, a box that couldn't be read or
 *  showed something else also ends the send's look as `clear`, without it). `unconfirmed`: neither, and
 *  `staged` says OpenRig's own text is still in the box, and `label` that it showed only as a collapsed paste label, which
 *  a later send never takes for OpenRig's. `retries`: how many more Enters went onto that text. */
type TypedSubmission = ({ state: "reported"; retries: number } | { state: "clear"; retries: number; empty?: true }
  | { state: "unconfirmed"; retries: number; staged: boolean; reason: string; label?: true })
  & { harness?: "Claude" | "Codex" };
// What a look at the box says about OpenRig's own staged text: still there, replaced or cleared, or no reading at all.
type Ownership = "own" | "changed" | "unreadable";
const ownershipOf = (seen: "full" | "collapsed" | "label" | "clear" | "other" | "unreadable"): Ownership =>
  seen === "full" || seen === "collapsed" ? "own" : seen === "unreadable" ? "unreadable" : "changed";
type GuardedEnter = (staged: string, stillOwn: () => Promise<Ownership>, cancelled?: () => boolean) =>
  Promise<{ ok: true } | { ok: false; changed?: true; unreadable?: true; detail: string }>;

/** One try of the bounded follow-up for a paste the draft-aware guard left unsubmitted (submitWithheldPaste). `submitted`:
 *  OpenRig's Enter went in and the seat took it (its report, or its box then read empty). `pressed`: the Enter went in
 *  and the seat wasn't seen to take it (the paste still showed, or the box then read as something else or couldn't be
 *  read). Without an Enter: the box read empty (`clear`), showed the paste with other input (`mixed`) or input OpenRig
 *  can't show is its paste alone (`other`), couldn't be read, or a dialog was open (`needs_input`); the try was held by
 *  the seat's level (`held`), paused by a drain or an owed restore that began while it waited (`paused`), or refused at
 *  the input (`refused`); or there was nothing to try (`none`, `not_admitted` for a paste no admitted delivery made,
 *  `unsupported` for another runtime). */
export interface WithheldPasteTry {
  outcome: "submitted" | "pressed" | "clear" | "mixed" | "other" | "unreadable" | "not_pressed" | "needs_input" | "held" | "paused" | "refused" | "none" | "not_admitted" | "unsupported";
  /** The deliveries the paste belonged to. */
  outboxIds?: string[];
  reported?: true;
  /** A queue wake whose row had moved on (closed, claimed or handed on) while its paste sat in the input. */
  superseded?: true;
  reason?: string;
}

/** What a typed message's confirmation adds to its result's warning (#14): nothing when Claude took it at once. */
function typedSubmissionNote(sessionName: string, submission: TypedSubmission, resubmit = true): string | undefined {
  if (submission.state === "unconfirmed") {
    return `OpenRig couldn't confirm '${sessionName}' took this message: ${submission.reason}.${submission.staged
      ? !resubmit ? " The paste was left for inspection."
        : submission.label ? " It shows only as a collapsed paste label, which a later send can't tell from a person's own paste, so OpenRig won't submit it by itself: press Enter in that pane."
        : " The next message OpenRig types to this seat submits it first; or press Enter in that pane." : ""} See it with: rig capture ${sessionName}.`;
  }
  if (submission.retries === 0) return undefined;
  return submission.state === "reported"
    ? `The first Enter didn't reach '${sessionName}'; OpenRig pressed Enter again on its own message, and ${submission.harness ?? "Claude"} reported taking it.`
    : `The first Enter didn't reach '${sessionName}'; OpenRig pressed Enter again on its own message, and its input box now reads empty.`;
}

/** The way past a refused draft: it may be OpenRig's own earlier message, which OpenRig can't always recognize (#14). */
function draftRefusalHint(sessionName: string): string {
  return ` If it's OpenRig's own earlier message (a lost Enter can leave one as a lone [Pasted text …] label, which OpenRig can't`
    + ` tell from a person's own paste), press Enter in that pane to submit it, or clear it; see it with: rig capture ${sessionName}.`;
}

/** #14, a later send: the input box shows only a collapsed paste label the size of OpenRig's own earlier message, left
 *  unsubmitted there since `since`. A label is never Enter authority on a later send, as for the draft-aware guard (#1871):
 *  it could be a person's own paste of the same size, and tmux lists only the terminal clients attached now, so someone who
 *  pasted and then detached leaves no sign. What this send's result says about it: held with no Enter, or joined. */
function unprovenLeftoverNote(sessionName: string, since: number, joined: boolean): string {
  const seen = `The input box shows only a collapsed paste label the size of OpenRig's own earlier message, unsubmitted there since ${new Date(since).toISOString()}.`
    + " OpenRig can't show the label is that message and not a person's own paste: tmux lists only the terminal clients attached now, so someone who pasted and then detached leaves no sign.";
  return joined ? `${seen} So OpenRig didn't submit it by itself first; this message joined it.`
    : ` ${seen} So OpenRig pressed no Enter on it. See it with: rig capture ${sessionName}. If the paste is OpenRig's message, press Enter in that pane to submit it; otherwise leave it.`;
}

// A Claude seat whose recorded pane is no longer in its tmux session. The usual cause is a seat resumed by hand in its
// session (after a reboot, say), and `rig reconcile-session` binds the live pane, so the refusal names it.
const STALE_BOUND_PANE = "The session does not have the expected bound pane";

// Mid-work detection patterns (cheap heuristics)
const WORKING_WORD_PATTERN = /Working/;
const MID_WORK_PATTERNS = [
  /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/, // spinner chars
  WORKING_WORD_PATTERN,
  /^[✶✢✳✻✽·]\s+\S.*(?:…|\.{3})\s+\([^)]*\bthinking\)$/m,
  /esc to interrupt/,
  COMPOSER_SELECTION_SCAN_PATTERN,   // trust/consent prompt choices (e.g. '› 1. Yes, continue')
];

// Under an empty prompt, the word alone is a finished turn's prose ("Working tree is clean; ready for an
// assignment.", #3544). There only a status-shaped row counts: "Working" after an optional marker, then a
// timer paren, an ellipsis that ends the line or opens the timer, or the end of the line
// ("• Working (3s • esc to interrupt)", "✻ Working…", "⠋ Working"), or a digit timer paren later on the row,
// as in a reasoning header clipped before "esc to interrupt" ("• Working on the test fixtures (6m 12s").
// Prose such as "Working (as requested), …" or "Working... then I committed it." has no timer. The timer paren holds
// only timer parts, then closes the row, opens the "• esc to interrupt" tail or is clipped: prose such as
// "Working on the tests (2s per test), I found it." has more words in the paren. A paren clipped right after
// its first timer digit ("• Working on the test fixtures (6") still reads live.
const LIVE_TIMER_PAREN = String.raw`\(\s*\d+(?:[hms](?:\s+\d+[hms]?)*\s*(?:\)\s*$|[•·]|$)|\s*$)`;
const LIVE_WORKING_ROW_PATTERN = new RegExp(String.raw`^(?:\S\s+)?Working(?:\s*${LIVE_TIMER_PAREN}` +
  String.raw`|\s*(?:…|\.{3})\s*(?:${LIVE_TIMER_PAREN}|$)|\s*$|\b.*${LIVE_TIMER_PAREN})`);
const MID_WORK_PATTERNS_UNDER_IDLE_PROMPT = MID_WORK_PATTERNS.map(pattern =>
  pattern === WORKING_WORD_PATTERN ? LIVE_WORKING_ROW_PATTERN : pattern);
// A flush-left row that could be Codex's running status: cut to fit ("Exploring (…", "• Exploring (6m 1"), or holding a
// timer ("• Exploring (6m 12s)"). Not proof of work, but it keeps a box found above the last three rows from reading idle.
// A row starting with the prompt glyph is a submitted message, which Codex also cuts to one row.
const CODEX_POSSIBLE_STATUS_ROW = /^[^\s›»].*(?:…|\((?:\d+[hms]?(?:\s+\d+[hms]?)*)?(?:\s*•.*)?|\(\d+[hms](?:\s+\d+[hms])*\)(?:\s+·.*)?)$/;

// Idle-prompt patterns: empty prompt line (no typed text after the char).
// Lines like '❯ Working on a task.' have text after the prompt char and
// are NOT idle — the prompt is active with input that may look mid-work.
// Codex 0.157 renders a fixed placeholder in the empty composer (codex-rs/tui/src/chatwidget.rs
// `PLACEHOLDER`) and its footer no longer carries the `· Context [` status bar. The placeholder
// is visible both idle and mid-turn; mid-turn the status row (`Working … esc to interrupt`)
// normally sits above it, but Codex hides that row while it streams assistant output. So the
// placeholder counts as idle only through MID_WORK_PATTERNS here, and classifySendReadiness
// never lets a placeholder-only verdict override a display-fresh running/needs_input hook.

const IDLE_PROMPT_PATTERNS = [
  COMPOSER_EMPTY_PATTERN,  // prompt char + optional whitespace + end-of-line only
  CODEX_EMPTY_COMPOSER_PATTERN,
];

const PROMPT_DRAFT_PATTERNS = [
  COMPOSER_DRAFT_PATTERN,
];

// Claude's permission-mode footers: default, accept edits, bypass, auto and plan, optionally after a
// vim-mode marker such as "-- INSERT --" (#808). A suffix such as "· 1 shell" can follow the mode.
const CLAUDE_MODE_FOOTER = /^(?:-- [A-Z]+ -- )?(?:⏵⏵ (?:accept edits|bypass permissions|auto mode) on\b|⏸ plan mode on\b|\? for shortcuts\b)/;
// Claude Code wraps its input short of the box (#2429). In its native 2.1.296 wrapped frame (test fixtures/input-box) a
// 118-column box wraps a 112-column row before a word that would still fit, so its text width there is 112 to 117.
const CLAUDE_WRAP_SLACK = 6;

// Sibling pattern identical to CLAUDE_MODE_FOOTER except that it ends in \? for shortcuts$,
// keeping unframed-composer and selectionLines checks anchored on the default footer (#808).
const CLAUDE_ANCHORED_MODE_FOOTER = /^(?:-- [A-Z]+ -- )?(?:⏵⏵ (?:accept edits|bypass permissions|auto mode) on\b|⏸ plan mode on\b|\? for shortcuts$)/;

// Permission mode status footers specifically (excluding shortcuts hint that appears in Codex footers).
const CLAUDE_PERMISSION_MODE_FOOTER = /(?:-- [A-Z]+ -- )?(?:⏵⏵ (?:accept edits|bypass permissions|auto mode) on\b|⏸ plan mode on\b)/;

// Footer hints, not proof of inactivity: Claude also renders its mode bar
// during a turn. Current live-status evidence must take precedence below.
const IDLE_STATUS_BAR_PATTERNS = [
  /gpt-\d[\d.]* .+ · Context \[/,  // Codex model/context footer
  CLAUDE_PERMISSION_MODE_FOOTER,   // Claude Code mode footers (#808)
];

const IDLE_TERMINAL_COMMANDS = new Set(["zsh", "bash", "sh", "fish", "nu", "tmux"]);

// OPR.0.4.1.10 — permission / confirmation question signatures. The numbered-selector pattern
// (`❯/› N.`) already catches the highlighted AskUserQuestion / trust-prompt choice; these catch the
// permission QUESTION line itself so a permission block whose selector has scrolled above an idle-
// looking footer is still classified as needing input (not idle). Specific phrasings keep the
// false-positive rate near zero (an agent rarely prints "Do you want to proceed?" as plain output).
const PERMISSION_PROMPT_PATTERNS = [
  /\bDo you want to (?:proceed|continue|trust|allow|make|apply|create|run|delete|overwrite|edit)\b/i,
  /\bDo you trust the\b/i,
  // Codex v0.139.0 command-approval render (qa-codex-approval-render-research-20260627): the selector
  // (`› N.`) is already caught above; these question lines make the fallback robust if it scrolls out.
  /\bWould you like to run the following command\b/i,
  /\bAllow Codex to run\b/i,
];

// Claude Code's tool permission dialog (Bash, Write, Edit, Read) ends with this footer row whatever its question ("Do you want to
// proceed?", "Allow this read outside the working directories?"): "Esc to cancel · Tab to amend" on 2.1.300 and 2.1.330,
// "Tab to amend · ctrl+x r to report unwanted prompt · Esc to cancel" on 2.1.339. AskUserQuestion, the plan approval and the
// program's own menus don't offer to amend. The whole row, not text that mentions it.
const CLAUDE_PERMISSION_FOOTER = /^(?:Esc to cancel · Tab to amend|Tab to amend · (?:[^·]+ · )*Esc to cancel)$/;
// The divider OpenRig draws under a seat's pane, with the seat's name.
const NAMED_SEAT_DIVIDER = /^─{3,} \S+ ─$/;
/** Claude Code 2.1.358's key-hint row under its held-message choices ("ctrl+x a to always deliver › · esc to cancel"): a row
 *  whose last item is exactly "esc to cancel". */
const CLAUDE_HELD_MESSAGE_HINT = /^(?:\S.* · )?esc to cancel$/;

// OPR.0.4.1.10 — how many trailing non-blank lines to scan for an interactive-prompt SIGNATURE (the
// numbered selector / permission question). Wider than the generic activity window (8) because a real
// prompt's selector can be pushed UP past the bottom few lines by a tall persistent footer — Claude
// Code renders status bar + permission-mode hint + separator + input-box border + thinking-budget BELOW
// the actual "❯ " prompt, and in a narrow tiled pane that footer pushes the prompt out of an 8-line
// window, causing a false-idle read (the exact footgun). 12 mirrors the window the ntm project adopted
// after hitting this. Erring toward "prompt detected" is the SAFE direction for this guard: a false
// refusal is overridable; a false-idle lets a message land on a prompt. (EXA: ntm e28763e; AgentDeck.)
const PROMPT_SCAN_LINES = 12;
// AskUserQuestion's footer. One question draws "Enter to select · ↑/↓ to navigate · Esc to cancel"; Claude Code 2.1.282's
// bundle also draws "Tab/Arrow keys to navigate" for several questions and adds chords such as "ctrl+g to edit in <editor>",
// always from "Enter to select" to "Esc to cancel".
const CLAUDE_QUESTION_FOOTER = /^Enter to select · .+ · Esc to cancel$/;
// Claude Code 2.1.339 leads the same footer with its navigation hint ("↑/↓ to navigate · Enter to select · Esc to cancel")
// and draws the whole question two columns in.
const CLAUDE_QUESTION_FOOTER_NAVIGATION_FIRST = /^↑\/↓ to navigate · Enter to select · (?:.+ · )?Esc to cancel$/;
// The plan approval (ExitPlanMode) draws its numbered choices as a question does, above "ctrl+g to edit in <editor> · <plan
// file>": one column in on Claude Code 2.1.330, three on 2.1.339, which clips the file name and ends "· Esc to cancel".
const CLAUDE_PLAN_APPROVAL_FOOTER = /^ctrl\+g to edit in \S[^·]* · \S/;

export interface PaneActivityClassification {
  state: "agent_active" | "agent_idle" | "attention" | "unknown";
  reason: string;
  evidence: string | null;
}

/** Refusal codes from the checks that run before Enter reaches the adapter (the seat's input guard, the expected
 *  conversation and managed compaction): a written send that stopped with one left its text without Enter. */
/** The written text's fingerprint, byte length and paste time, to match a harness's own prompt hook against; nulls when
 *  nothing was pasted. The text itself is never recorded. */
function wireFingerprint(wire: { text: string; at: string } | null): { wireSha256: string | null; wireBytes: number | null; writtenAt: string | null } {
  if (wire === null) return { wireSha256: null, wireBytes: null, writtenAt: null };
  const bytes = Buffer.from(wire.text, "utf8");
  return { wireSha256: createHash("sha256").update(bytes).digest("hex"), wireBytes: bytes.length, writtenAt: wire.at };
}

/** Whether a numbered row read as a choice is this send's own first line, as the input box shows it after the prompt mark:
 *  the whole line, or its start where the row is visibly cut ("…", or "..." where the evidence was shortened) or where the line
 *  wraps on to the next row of the screen. A row that is only the start of the line ("❯ 1. Yes" for "1. Yesterday…") is a choice. */
function isOwnFirstLine(evidence: string | null | undefined, text: string, screen: string): boolean {
  const squash = (s: string) => s.replace(/\s+/g, " ").trim();
  const bare = (s: string) => squash(s.replace(/^[\s│]*[❯›»]?/, "").replace(/[\s│]*$/, ""));
  const row = bare(evidence ?? "");
  const first = squash(text.split(/\r?\n/).find((line) => line.trim()) ?? "");
  if (!row || !first) return false;
  if (row === first) return true;
  const cut = row.endsWith("…") ? row.slice(0, -1) : evidence?.length === EVIDENCE_MAX && row.endsWith("...") ? row.slice(0, -3) : null;
  if (cut !== null) return cut.trim().length > 0 && first.startsWith(cut.trimEnd());
  if (!first.startsWith(row)) return false;
  const lines = screen.split(/\r?\n/);
  for (let i = lines.length - 2; i >= 0; i--) {
    if (bare(lines[i]!) !== row) continue;
    const next = bare(lines[i + 1]!);
    return next.length > 0 && squash(first.slice(row.length)).startsWith(next);
  }
  return false;
}

/** Whether an Enter pressed now goes into Claude's own input box with this send's text in it. The box is the one Claude draws
 *  at the bottom of its screen: a top rule, the prompt row, the closing rule, then the composer footer. It holds this text,
 *  or Claude's collapsed label for a paste of its line count. Claude Code 2.1.316 draws a permission prompt or a picker in
 *  place of that box, and an Enter there answers it. 2.1.356 keeps the box, with the typed text, under a prompt, and queues
 *  what is sent. The box is read from its own top rule down, so the text's own lines (a quoted prompt or choice) and
 *  prompt-like rows above the box are neither a dialog nor the start of the box. */
function enterGoesToOwnClaudeBox(screen: string, text: string): boolean {
  const close = (composerRegion(screen, "claude-code").closingRuleLine ?? 0) - 1;
  if (close < 0) return false;
  const lines = screen.split("\n").map((line) => line.trimEnd());
  let top = close - 1;
  while (top >= 0 && !/^[ \t]*─{3,}(?: .+ ─+)?$/.test(lines[top]!)) top--;
  if (top < 0 || top + 1 >= close || !isFramedClaudePrompt(lines[top]!, lines[top + 1]!, /^[ \t]*/.exec(lines[top]!)![0])) return false;
  return startupOwnCollapsedPaste(screen, text, "claude-code") || boxHoldsText(stripBoxGlyph(lines.slice(top + 1, close)), text) !== "other";
}

function enterWithheld(reason: string | undefined): boolean {
  return typeof reason === "string" && (reason.startsWith("expected_identity_") || reason === EXPECTED_ACTIVITY_SUPERSEDED
    || reason.startsWith("draft_") || reason === "managed_compaction_pending" || reason === "target_needs_input");
}

/** What a send's own result shows reached the seat's input. A send that succeeded without being retained issued the text
 *  and Enter, whether or not it checked the screen, except a bare Enter and a prompt answer typed without Enter. A
 *  write that may have landed is uncertain. Text that was written reads text only when a pre-Enter check refused the
 *  Enter, and otherwise text with the submission unknown, since Enter may have been attempted. A send that wrote
 *  nothing says so. Anything else the result doesn't establish is unknown, never a guess. */
export function writtenFact(result: SendResult): WrittenFact {
  const native = result.runnerReceipt;
  if (native) {
    if (native.erasedAt) return "unknown";
    if (native.reconciliation || native.result?.submissionUnknown) return "uncertain";
    if (native.stage === "submitted" || native.stage === "completed") return "submitted";
    if (native.stage === "pending" || native.stage === "rejected") return "none";
    return "unknown"; // An offer or custody ACK establishes no native submission.
  }
  // Queued for the seat's hook bridge: nothing was typed; the result's outcome says it was deposited for the hook.
  if (result.outcome === "bridged") return "none";
  if (result.ok && result.outcome !== "retained") {
    if (result.submitOnly) return "submit_only";
    return result.promptInteraction === "unverified" ? "text_only" : "submitted";
  }
  if (result.inputPhase === "attempted") return "uncertain";
  if (result.inputPhase === "written") return enterWithheld(result.reason) ? "text_only" : "text_submit_unknown";
  if (result.inputPhase === "not_reached" || result.sent === false) return "none";
  return "unknown";
}

/** A wake attempt's receipt from a transport send. Deposited for the seat's hook bridge is `queued-not-started` on the
 *  bridge's route: nothing was typed, and the bridge hands it over at the seat's next stop. Everything else reads as the
 *  send's own outcome (readSendOutcome) on the terminal route. */
export function sendReceipt(result: SendResult): import("./wake-records.js").WakeReceipt {
  if (result.outcome === "bridged" || result.reason === "hook_bridge_claimed") {
    return { fact: "queued-not-started", reporter: "openrig-observed", route: "hook-bridge" };
  }
  const read = readSendOutcome(result, writtenFact(result));
  return { fact: read.fact, reporter: read.reporter, route: "terminal", ...(read.renderVerified ? { renderVerified: true } : {}) };
}

/** The text reached the seat's input, or may have: the sends a usage-limit record describes. */
function reachedInput(result: SendResult): boolean {
  const fact = writtenFact(result);
  return fact === "submitted" || fact === "text_only" || fact === "text_submit_unknown" || fact === "uncertain";
}

function trimPaneLines(paneContent: string): string[] {
  return paneContent
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/** Where a line-mode community harness is asking now. It prints a numbered dialog, the answer and more output into its
 *  scrollback, then its next empty prompt below them, so, as #2520 reads Claude's empty input box, a later empty prompt
 *  line makes everything above it history. Only an empty one: a prompt glyph with text after it can be a selection list's
 *  own highlighted row (`❯ Yes` under its question), and a draft can't be told from one. With no later empty prompt in
 *  view the whole window counts, as before. Claude and Codex keep their own current-dialog readers: a live Codex choice
 *  can sit above its composer. */
function currentPromptRegion(lines: string[], runtime: string | null | undefined): string[] {
  if (!isCommunityHarnessRuntime(runtime)) return lines;
  const prompt = lines.map(line => COMPOSER_EMPTY_PATTERN.test(line)).lastIndexOf(true);
  return prompt < 0 ? lines : lines.slice(prompt + 1);
}

const EVIDENCE_MAX = 240;

function truncateEvidence(text: string): string {
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.length > EVIDENCE_MAX ? `${compact.slice(0, EVIDENCE_MAX - 3)}...` : compact;
}

function findPatternEvidence(lines: string[], patterns: RegExp[]): string | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (patterns.some((pattern) => pattern.test(line))) return truncateEvidence(line);
  }
  return null;
}

const PI_DIALOG_HINTS = [
  /^↑↓ navigate\s+\S.* select\s+\S.* cancel$/,
  /^\S+ submit\s+\S+ cancel$/,
  /^\S+ submit\s+\S+ newline\s+\S+ cancel\s+\S+ external editor$/,
] as const;

/** Adopted Pi TUIs have no runner hooks. Anchor on the selector/input/editor chrome:
 * footer metadata is optional, and an extension can add rows below the dialog. */
function findCurrentPiDialog(paneContent: string): string | null {
  const lines = paneContent.split("\n").map(line => line.trimEnd());
  const visible = lines.flatMap((line, at) => line.trim() ? [{ text: line.trim(), at }] : []);
  const border = (text: string) => /^─{3,}$/.test(text);
  // At most six nonblank footer/widget rows may follow the selector's border.
  for (let help = visible.length - 2; help >= Math.max(1, visible.length - 8); help--) {
    // Text word-wraps the hints. Join at most three adjacent physical rows, not separated prose.
    const rows = (n: number) => visible.slice(help - n + 1, help + 1).map(row => row.text).join(" ");
    const span = [1, 2, 3].find(n => help - n >= 0
      && visible[help]!.at - visible[help - n + 1]!.at === n - 1
      && PI_DIALOG_HINTS.some(pattern => pattern.test(rows(n)))) ?? 1;
    const hint = rows(span);
    const selector = PI_DIALOG_HINTS[0].test(hint);
    const input = PI_DIALOG_HINTS[1].test(hint);
    const editor = PI_DIALOG_HINTS[2].test(hint);
    if (!(selector || input || editor) || !border(visible[help + 1]!.text)) continue;
    // A later editor or closing Markdown fence makes the selector historical/quoted.
    if (visible.slice(help + 2).some(row => border(row.text) || /^(?:`{3,}|~{3,})/.test(row.text))) continue;
    const end = visible[help - span]!.at;
    // Input needs its field and nearby opening rule. Editor's bottom rule and spaced four-action
    // hint remain visible even when its tall body/top rule is outside the 20-line capture.
    if (input && /^>(?:\s|$)/.test(lines[end]!.trim()) && !lines[end - 1]?.trim()
      && lines.slice(Math.max(0, end - PROMPT_SCAN_LINES), end).some(line => border(line.trim()))) return truncateEvidence(hint);
    // ExtensionEditor puts one spacer on either side of the hint; a main-editor draft doesn't.
    if (editor && /^(?:─{3,}|─+ [↑↓] \d+ more ─*)$/.test(lines[end]!.trim())
      && visible[help - span + 1]!.at === end + 2
      && visible[help + 1]!.at === visible[help]!.at + 2) return truncateEvidence(hint);
    if (!selector) continue;
    let start = end;
    // The native spacer before the options separates arbitrary title/description text.
    while (start > Math.max(0, end - PROMPT_SCAN_LINES) && lines[start - 1]!.trim() && !border(lines[start - 1]!.trim())) start--;
    const selected = lines.slice(start, end + 1).map(line => line.trim()).filter(line => /^→ \S/.test(line));
    if (selected.length === 1) return truncateEvidence(selected[0]!);
  }
  return null;
}

// Claude's held message question has unnumbered answers and can keep its idle-looking mode bar (#5071).
// Only the two final choices with one pointer count. A later input box makes a quoted menu history.
function currentClaudeHeldMessage(lines: string[]): boolean {
  let end = lines.length - 1;
  if (NAMED_SEAT_DIVIDER.test(lines[end] ?? "")) end--;
  // Below the choices: the mode bar, or (on 2.1.358, where the question replaces the input area) its key-hint row.
  if (CLAUDE_MODE_FOOTER.test(lines[end] ?? "") || CLAUDE_HELD_MESSAGE_HINT.test(lines[end] ?? "")) end--;
  const deny = lines[end - 1] ?? "";
  const deliver = lines[end] ?? "";
  return /^(?:❯ )?Deny(?: — drop it and tell the sender it was declined)?$/.test(deny)
    && /^(?:❯ )?Deliver this message to Claude$/.test(deliver)
    && deny.startsWith("❯") !== deliver.startsWith("❯")
    && lines.includes("Held message from another session");
}

/** A current Claude permission dialog, as Claude Code 2.1.300, 2.1.330 and 2.1.339 draw it: its footer is the pane's last row
 *  (or the row above the named-seat divider), whole, at column 1, and its numbered answers adjoin it at that margin up to the
 *  pointer row. Text that mentions the footer (a reply, a quote, a draft in the input box) isn't one: it's elsewhere, at
 *  another column, or not the whole row, and the reading falls to the other readers, as before. */
function currentClaudePermissionDialog(paneContent: string): string | null {
  const lines = paneContent.split("\n").map(line => line.trimEnd()).filter(line => line.length > 0);
  const end = NAMED_SEAT_DIVIDER.test(lines.at(-1) ?? "") ? lines.length - 2 : lines.length - 1;
  const footer = lines[end] ?? "";
  if (!footer.startsWith(" ") || footer.startsWith("  ") || !CLAUDE_PERMISSION_FOOTER.test(footer.slice(1))) return null;
  for (let i = end - 1; i >= 0; i--) {
    const row = lines[i]!;
    if (!row.startsWith(" ")) return null;
    if (/^ [❯>] \d+\.\s+\S/.test(row)) return truncateEvidence(footer);
    // The other answers, and the continuation rows of a wrapped one.
    if (!/^ {3}\d+\.\s+\S/.test(row) && !/^ {4,}\S/.test(row)) return null;
  }
  return null;
}

function findCurrentClaudeQuestion(paneContent: string): string | null {
  // Claude 2.1.289 can wrap a current choice beyond the general prompt window.
  // Anchor at its terminal footer, then follow only the adjoining choice block. AskUserQuestion and the plan approval
  // draw the same block, so both are read here.
  // Preserve columns so indented draft/quoted text does not gain new authority: each footer counts only at the column
  // Claude draws it at, and the choice block above it is read from that same column.
  const lines = paneContent.split("\n").map(line => line.trimEnd()).filter(line => line.length > 0);
  const footer = lines.at(-1) ?? "";
  const indent = footer.length - footer.trimStart().length;
  const footerText = footer.slice(indent);
  if (!((indent === 0 && CLAUDE_QUESTION_FOOTER.test(footerText))
    || (indent <= 2 && CLAUDE_QUESTION_FOOTER_NAVIGATION_FIRST.test(footerText))
    || (indent <= 3 && CLAUDE_PLAN_APPROVAL_FOOTER.test(footerText)))) return null;
  const margin = " ".repeat(indent);
  // The preview layout (Claude Code 2.1.282's bundle) adds an unnumbered "Chat about this" row before the footer, which
  // can hold the pointer itself, and rows under the options that carry only the preview column: options are 30 wide,
  // then a 4-column gap. A pointer on that row still needs the numbered choices adjoining it.
  let chat: string | null = null;
  for (let i = lines.length - 2; i >= 0; i--) {
    if (!lines[i]!.startsWith(margin)) break;
    const line = lines[i]!.slice(indent);
    if (/^❯ \d+\.\s+\S/.test(line)) return truncateEvidence(line);
    if (/^(?:❯ | {2})Chat about this$/.test(line)) {
      if (line.startsWith("❯")) chat = line;
      continue;
    }
    if (chat && /^ {2}\d+\.\s+\S/.test(line)) return truncateEvidence(chat);
    if (!/^(?: {2}\d+\.\s+\S| {5}\S| {34,}\S|─{3,}$)/.test(line)) break;
  }
  return null;
}

// Current Claude status rows need not end in "thinking)" or show "esc to interrupt".
// Completed summaries such as "✻ Crunched for 2s" lack the live ellipsis/timer shape.
// While a hook runs, the timer follows its label: "(running PostToolUse hook · 3m 12s · …)".
const CLAUDE_LIVE_STATUS_PATTERN = /^[✶✢✳✻✽·*]\s+\S[^(]*(?:…|\.{3})\s+\((?:running [^()·]+ hook · )?(?:\d+h\s+)?(?:\d+m\s+)?\d+s\b/;
// The same live row before Claude shows its timer: glyph, text, a trailing ellipsis and nothing
// after it, as in "✻ Compacting conversation…" during a compaction's first seconds. Completed rows
// ("✻ Crunched for 2s") have no trailing ellipsis. Only callers that must not send into a busy
// pane opt in (ClassifyPaneOptions.timerlessStatusIsLive); ordinary send readiness is unchanged.
const CLAUDE_TIMERLESS_STATUS_PATTERN = /^[✶✢✳✻✽·*]\s+\S.*(?:…|\.{3})$/;

export interface ClassifyPaneOptions {
  /** Treat a timer-less live status row above the composer as work in progress. */
  timerlessStatusIsLive?: boolean;
  /** On a fresh Claude running hook, ignore numbered choices from pane history. */
  currentClaudeDialogueOnly?: boolean;
  /** Opted-in typing guards retain styling and cursor evidence for this read. */
  composerSnapshot?: ComposerSnapshot;
  /** A styled probe can distinguish Codex's placeholder from the same words typed by hand. */
  codexPlaceholderFaint?: boolean;
  runtime?: string | null;
  /** The seat's runtime when the caller knows it but classifies without one (structural polling reads most screens as an
   *  unknown runtime's). Only Claude-only readings consult it, so a Codex, Pi or OMP seat never reads Claude's own held
   *  message question; every other reading is as before. */
  seatRuntime?: string | null;
  /** Only the managed compaction's post-compaction turn boundary: see SendOptions.postCompactTurnBoundary. */
  postCompactTurnBoundary?: boolean;
}

// Claude's background task panel, drawn below its mode footer while workflows or agents run (#2700): one or more
// "◯" task rows at column 2, optionally under one "●" title row (drawn "⏺" by Claude builds and terminals that use that
// record glyph, as its replies are). Matched on the row as drawn, not trimmed, so the indent is part of the shape.
const CLAUDE_TASK_PANEL_ROW = /^ {2}◯ \S/;
const CLAUDE_TASK_PANEL_TITLE = /^ {2}[●⏺] \S/;

/** The index above `from` once blank rows and known noninteractive rows are skipped. */
function skipClaudeStatusRows(lines: string[], from: number): number {
  let bar = from;
  while (bar >= 0) {
    const row = lines[bar]!.trim();
    const previous = lines[bar - 1]?.trim();
    // #1641: a narrow pane can split the /clear hint at a word or within one.
    if (row && previous && (CLAUDE_CLEAR_HINT.test(`${previous} ${row}`) || CLAUDE_CLEAR_HINT.test(`${previous}${row}`))) {
      bar -= 2;
      continue;
    }
    if (row && !CLAUDE_STATUS_WARNINGS.some(pattern => pattern.test(row)) &&
        !CLAUDE_STATUS_DECORATIONS.some(pattern => pattern.test(row)) &&
        !CLAUDE_REMOTE_CONTROL_ROWS.some(pattern => pattern.test(row))) break;
    bar--;
  }
  return bar;
}

/** Claude's Remote Control indicator row, in any label the footer search skips. */
const isRemoteControlRow = (row: string): boolean => row === "/rc" || CLAUDE_REMOTE_CONTROL_ROWS.some(pattern => pattern.test(row));

/** The first row of Claude's task panel when it sits right under a recognized footer (#2700), or -1. The panel is
 * recognized in its own shape only, past blank and known status rows (#2605's banner can sit between them). */
function claudeTaskPanelTop(lines: string[]): number {
  const last = skipClaudeStatusRows(lines, lines.length - 1);
  if (!CLAUDE_TASK_PANEL_ROW.test(lines[last] ?? "")) return -1;
  let top = last;
  while (top > 0 && CLAUDE_TASK_PANEL_ROW.test(lines[top - 1]!)) top--;
  if (top > 0 && CLAUDE_TASK_PANEL_TITLE.test(lines[top - 1]!)) top--;
  const row = lines[skipClaudeStatusRows(lines, top - 1)]?.trim() ?? "";
  return CLAUDE_MODE_FOOTER.test(row) || isComposerFooter(row) ? top : -1;
}

/** The current Claude footer follows the input frame; earlier examples are history or draft text. */
function findClaudeFooterIndex(lines: string[]): number {
  // The task panel is skipped as described above; anything else stops the search here, as before.
  const panel = claudeTaskPanelTop(lines);
  return skipClaudeStatusRows(lines, (panel < 0 ? lines.length : panel) - 1);
}

// Claude's task-list rows, the only rows it draws between a live status row and the input box. Its renderer marks pending,
// in-progress and completed tasks with figures' small squares and tick (◻ ◼ ✔, or □ ■ √ where the terminal lacks them);
// an older checkbox list used ☐ ☒.
const CLAUDE_TASK_ROW = /^\s*(?:⎿\s+)?[◻◼✔□■√☐☒]\s/;
// Claude's tool and hook output: a "⎿" row, or its continuation indented past that gutter. A reply's own text continues
// two columns in, under its "●".
const CLAUDE_OUTPUT_ROW = /^(?: {2}⎿ | {5,}\S)/;

/** A Claude prompt row under its top rule (optionally labelled), both at `indent`. */
function isFramedClaudePrompt(upper: string, prompt: string, indent: string): boolean {
  return upper.startsWith(indent) && /^─{3,}(?: .+ ─+)?$/.test(upper.slice(indent.length)) &&
    prompt.startsWith(`${indent}❯`) && !!readComposerPromptLine(prompt, composerPromptClassForRuntime("claude-code"));
}

/** The closing rule of a framed Claude prompt above a user statusLine drawn between it and the recognized footer at
 * `bar` (#2700), or -1 (no such statusLine, or not a frame). The climb starts only from a recognized footer, and the
 * gap rows are trusted only by position: the frame above them must check out, and none may be a rule or
 * prompt-shaped. */
function claudeCloseAboveStatusLine(lines: string[], bar: number): number {
  const footer = lines[bar]?.trim() ?? "";
  if (bar < 1 || (!CLAUDE_MODE_FOOTER.test(footer) && !isComposerFooter(footer)) || /^[ \t]*─{3,}$/.test(lines[bar - 1]!)) return -1;
  let close = bar - 1;
  while (close >= 0 && !rule(lines[close]!)) close--;
  const indent = /^([ \t]*)─{3,}$/.exec(lines[close] ?? "")?.[1];
  const gap = lines.slice(close + 1, bar).map(line => line.trimStart());
  if (close < 2 || indent === undefined || gap.some(line => /^[❯›»]/.test(line) || COMPOSER_SELECTION_SCAN_PATTERN.test(line)) ||
      !isFramedClaudePrompt(lines[close - 2]!, lines[close - 1]!, indent)) return -1;
  return close;
}

function findClaudeComposer(paneContent: string, options: ClassifyPaneOptions = {}) {
  // Preserve columns: a multiline draft may contain indented border/prompt text.
  // This classifier scans at most 20 physical lines, not counting a user statusLine below the box; captures can be
  // taller. Exhausting the scan without reaching the status head is unknown, not idle.
  // The 20 end at the last drawn row (above the task panel): Claude draws inline, so a short screen in a tall pane
  // leaves its input box above blank rows that the capture keeps.
  const physical = paneContent.split("\n");
  let end = physical.length;
  while (end > 0 && physical[end - 1]!.trim().length === 0) end--;
  // Rows Claude draws outside its box (#2700) must not spend the window that reaches the status head: the task panel
  // below the footer (the 20 end above it), and a statusLine between the closing rule and the footer (not counted).
  const drawn = physical.slice(0, end).map((line) => line.trimEnd());
  const panel = claudeTaskPanelTop(drawn);
  if (panel >= 0) {
    end = panel;
    while (end > 0 && physical[end - 1]!.trim().length === 0) end--;
  }
  const footerAt = findClaudeFooterIndex(drawn.slice(0, end));
  const statusLineClose = claudeCloseAboveStatusLine(drawn, footerAt);
  const statusLineRows = statusLineClose < 0 ? 0 : footerAt - statusLineClose - 1;
  const start = Math.max(0, end - 20 - statusLineRows);
  if (footerAt < start) return null;
  const nonblank = (line: string) => line.trim().length > 0;
  // Find the footer on physical rows so a blank cannot join two fragments of a hint.
  const bar = drawn.slice(start, footerAt + 1).filter(nonblank).length - 1;
  const lines = drawn.slice(start, end).filter(nonblank);
  const supportedWarningFooter = lines[bar]?.trim() === "⏵⏵ accept edits on (shift+tab to cycle) · ← for agents";
  const modeFooter = CLAUDE_MODE_FOOTER.test(lines[bar]?.trim() ?? "");
  // The closing rule is right above the footer, or above a user statusLine drawn between them (#2700).
  const aboveStatusLine = claudeCloseAboveStatusLine(lines, bar);
  const close = aboveStatusLine < 0 ? bar - 1 : aboveStatusLine;
  let indent = /^([ \t]*)─{3,}$/.exec(lines[close] ?? "")?.[1];
  const framed = indent !== undefined;
  let prompt = lines[close - 1] ?? "";
  let statusStart = close - 3;
  if (indent === undefined) {
    // The unframed Claude prompt has the same current status/task block.
    // Keep Codex footers and a bare prompt with no visible block on their old path.
    if (bar < 2 || !CLAUDE_ANCHORED_MODE_FOOTER.test(lines[bar]!.trim())) return null;
    prompt = lines[bar - 1] ?? "";
    const input = readComposerPromptLine(prompt, composerPromptClassForRuntime("claude-code"));
    indent = input && !input.text.trim() ? input.indent : undefined;
    if (indent === undefined) return null;
    statusStart = bar - 2;
  } else {
    if (!isFramedClaudePrompt(lines[close - 2] ?? "", prompt, indent)) return null;
  }

  let liveStatus: string | null = null;
  let headSeen = false;
  let outputOnly = true;
  for (let i = statusStart; i >= 0; i--) {
    if (!lines[i]!.startsWith(indent)) break;
    const line = lines[i]!.slice(indent.length);
    const livePatterns = options.timerlessStatusIsLive
      ? [CLAUDE_LIVE_STATUS_PATTERN, CLAUDE_TIMERLESS_STATUS_PATTERN, ...MID_WORK_PATTERNS]
      : [CLAUDE_LIVE_STATUS_PATTERN, ...MID_WORK_PATTERNS];
    if (livePatterns.some((pattern) => pattern.test(line))) {
      liveStatus = truncateEvidence(line);
      headSeen = true;
      break;
    }
    // Indented task rows can follow the live status. A newer unindented output
    // or completed status ends this block; do not revive an older work row.
    if (!/^\s/.test(line)) { headSeen = true; break; }
    if (CLAUDE_TASK_ROW.test(line) || !CLAUDE_OUTPUT_ROW.test(line)) outputOnly = false;
  }
  return { text: prompt.slice(indent.length), bar: lines[bar]!.trim(), framed, hasTrailingRows: bar < lines.length - 1, supportedWarningFooter, modeFooter, headSeen, liveStatus, outputOnly };
}

const unknown = (unknownReason: string, cursor?: ComposerSnapshot["cursor"]): ComposerInput => ({ state: "unknown", rows: [], columns: 0, cursorAtEnd: false, collapsedPaste: null, unknownReason, ...(cursor ? { cursor } : {}) });
const rule = (line: string): boolean => /^[─━═-]{6,}(?: .+ [─━═-]+)?$/.test(line.trim());
const alignedRuleAt = (line: string, indent: number): boolean => rule(line) && line.length - line.trimStart().length === indent;

/** The first rule aligned with a Claude prompt below its row and above `limit`, or -1: the box's closing rule. */
function claudeFrameClose(lines: string[], start: number, indent: number, limit: number): number {
  for (let i = start + 1; i < limit; i++) if (alignedRuleAt(lines[i]!, indent)) return i;
  return -1;
}

/** Whether the rule at `open` closes a framed prompt above it: the same glyph and indent under its own
 * aligned top rule, with only blank or continuation rows between it and `open`. Defaults to Claude's "❯". */
function closesFramedPromptAbove(lines: string[], open: number, indent: number, promptClass: string, glyph = "❯"): boolean {
  for (let q = open - 1; q > 0; q--) {
    const line = lines[q]!;
    if (alignedRuleAt(line, indent)) return false;
    const prompt = readComposerPromptLine(line, promptClass);
    if (prompt?.glyph !== glyph || prompt.indent.length !== indent || !alignedRuleAt(lines[q - 1]!, indent)) continue;
    return lines.slice(q + 1, open).every(row => !row.trim() || row.startsWith(" ".repeat(prompt.prefix)));
  }
  return false;
}
const codexFooter = (line: string): boolean => isComposerFooter(line)
  || /(?:\b\d+% context left\b|\bContext \[)/.test(line);

/** Preserve the styling used for autocomplete ghosts and the drawn cursor.
 * Color channel values must never be interpreted as style codes. */
function styledTextLines(screen: string) {
  let faint = false, inverse = false;
  return screen.replace(/\r\n/g, "\n").split("\n").map(raw => {
    let text = "", offset = 0;
    const faintCells: boolean[] = [], inverseCells: boolean[] = [];
    const append = (value: string) => {
      text += value;
      faintCells.push(...Array<boolean>(value.length).fill(faint));
      inverseCells.push(...Array<boolean>(value.length).fill(inverse));
    };
    for (const match of raw.matchAll(/\x1b\[([0-9;:]*)m/g)) {
      append(raw.slice(offset, match.index));
      const codes = match[1]!.split(";");
      for (let i = 0; i < codes.length; i++) {
        const code = codes[i]!;
        if (/^(?:38|48|58):/.test(code)) continue; // Colon-form color is one parameter.
        if (code === "38" || code === "48" || code === "58") {
          const skip = codes[i + 1] === "5" ? 2 : codes[i + 1] === "2" ? (codes[i + 2] === "" ? 5 : 4) : 0;
          // Color channels are not style codes. Ambiguous compound sequences
          // provide no faint-style proof, rather than interpreting an RGB 2 as dim.
          if (!skip || i + skip !== codes.length - 1) { faint = inverse = false; break; }
          i += skip;
        } else if (code === "" || code === "0") faint = inverse = false;
        else if (code === "22") faint = false;
        else if (code === "2") faint = true;
        else if (code === "7") inverse = true;
        else if (code === "27") inverse = false;
      }
      offset = match.index! + match[0].length;
    }
    append(raw.slice(offset));
    return { text, faintCells, inverseCells };
  });
}

/** Inspect only the visible input containing the current cursor. Activity, hook
 * freshness and text elsewhere in the pane are not evidence that input is empty.
 */
export function inspectComposerInput(snapshot: ComposerSnapshot | null, runtime: string | null = null, owned?: import("./composer-prompts.js").ComposerOwnership): ComposerInput {
  const promptClass = composerPromptClassForRuntime(runtime);
  if (!snapshot) return unknown("capture_unavailable");
  if (snapshot.inMode) return unknown("pane_in_mode", snapshot.cursor);
  const { x, y, width, height } = snapshot.cursor;
  if (![x, y, width, height].every(Number.isInteger) || x < 0 || y < 0 || x >= width || y >= height || width < 3 || height < 1) return unknown("invalid_cursor", snapshot.cursor);
  const styled = styledTextLines(snapshot.screen);
  const lines = styled.map(line => line.text);
  if (lines.at(-1) === "") lines.pop();
  if (lines.length > height || !lines[y]) return unknown("incomplete_frame", snapshot.cursor);
  const footerAt = findClaudeFooterIndex(lines);
  const footer = lines[footerAt]?.trim() ?? "";
  // Claude draws its Remote Control indicator inverse while it is selected (↓), when Enter opens its panel.
  if (lines.slice(footerAt + 1).some((line, i) => isRemoteControlRow(line.trim()) && styled[footerAt + 1 + i]!.inverseCells.some(Boolean))) {
    return unknown("unrecognized_composer", snapshot.cursor);
  }
  const candidates: ComposerInput[] = [];
  for (let start = 0; start <= y; start++) {
    const prompt = readComposerPromptLine(lines[start] ?? "", promptClass);
    if (!prompt || !/^ *$/.test(prompt.indent)) continue;
    const numbered = composerSelectionPrefixPattern(promptClass).test(lines[start]!.trimStart()) || /^\d+[.)]\s/.test(prompt.text);
    const prefix = prompt.prefix;
    let end = -1;
    if (prompt.glyph === "❯") {
      // Share the main reader's terminal footer anchor. A quoted frame within a
      // multiline draft cannot supply either the closing rule or its indentation.
      if ((!isComposerFooter(footer) && !CLAUDE_MODE_FOOTER.test(footer)) || !alignedRuleAt(lines[start - 1] ?? "", prompt.indent.length)) continue;
      // The box closes on its first aligned rule, as the capture reader does. A user statusLine can sit between that
      // rule and the footer (#2700): rows there are outside the box, and only their position is trusted, so none of
      // them may be a rule or prompt-shaped. Without such rows this is the closing rule right above the footer.
      const close = claudeFrameClose(lines, start, prompt.indent.length, footerAt);
      if (close < 0) continue;
      const gap = lines.slice(close + 1, footerAt).map(line => line.trimStart());
      if (gap.some(line => rule(line) || /^[❯›»]/.test(line) || COMPOSER_SELECTION_SCAN_PATTERN.test(line))) continue;
      // A "❯" row whose top rule is the closing rule of the box above it is not a composer of its own.
      if (closesFramedPromptAbove(lines, start - 1, prompt.indent.length, promptClass)) continue;
      end = close;
    } else {
      end = codexFooterSeparator(lines);
      if (end < 0) {
        // Keep the older one-row status/context footer shapes.
        for (let i = start + 1; i < lines.length; i++) {
          if (lines[i]!.trim()) continue;
          const tail = lines.slice(i + 1).filter(line => line.trim());
          if (lines[i + 1]?.trim() && tail.length === 1 && codexFooter(tail[0]!.trim())) { end = i; break; }
        }
      }
    }
    if (end <= y || x < prefix) continue;
    const rows = [prompt.text];
    let valid = true;
    for (let i = start + 1; i < end; i++) {
      const line = lines[i]!;
      if (line.trim() && !line.startsWith(" ".repeat(prefix))) { valid = false; break; }
      rows.push(line.slice(prefix));
    }
    if (!valid) continue;
    // A suggestion is a dim suffix beginning at the current cursor: every character drawn is dim, while the spaces
    // between its words may not be, as capture's classifier reads it (#2428).
    // A literal placeholder or text before a moved cursor remains authored input.
    const cursorRow = y - start;
    let ghost: ComposerInput["ghost"];
    let suggestionRows: string[] = [];
    const currentRow = rows[cursorRow]!;
    let cursorOffset = x === prefix ? 0 : -1;
    let offset = 0;
    for (const character of currentRow) {
      offset += character.length;
      if (stringWidth(currentRow.slice(0, offset)) === x - prefix) cursorOffset = offset;
    }
    if (cursorOffset >= 0) {
      const suffix = rows.slice(cursorRow).map((row, i) => ({
        text: row.slice(i === 0 ? cursorOffset : 0),
        faint: styled[y + i]!.faintCells.slice(prefix + (i === 0 ? cursorOffset : 0), prefix + row.length),
      }));
      const drawn = (row: (typeof suffix)[number], dim: boolean) => row.faint.some((faint, i) => faint === dim && /\S/.test(row.text[i]!));
      if (suffix.some(row => drawn(row, true)) && !suffix.some(row => drawn(row, false))) {
        suggestionRows = suffix.map(row => row.text);
        ghost = { line: y, offset: prefix + cursorOffset, continuationRows: rows.length - cursorRow - 1 };
        rows.splice(cursorRow + 1);
        rows[cursorRow] = currentRow.slice(0, cursorOffset);
      }
    }
    const visible = rows.map(line => line.trimEnd());
    // The cursor bounds authored whitespace on the last input row. Captures may
    // omit trailing blank cells or include screen padding; neither changes the bytes to submit.
    if (cursorRow === rows.length - 1) {
      const cellWidth = stringWidth(rows[cursorRow]!);
      if (x - prefix >= cellWidth) visible[cursorRow] = rows[cursorRow]! + " ".repeat(x - prefix - cellWidth);
      else if (cursorOffset >= 0 && !rows[cursorRow]!.slice(cursorOffset).trim()) visible[cursorRow] = rows[cursorRow]!.slice(0, cursorOffset);
    }
    const atStart = y === start && x === prefix;
    // Claude can draw an inverse-video blank in the cursor cell (#2925). Only
    // that single cell at the start is padding; ordinary/preceding spaces stay input.
    const inverseCells = styled[start]!.inverseCells;
    const cursorBlank = prompt.glyph === "❯" && rows[0] === " " && inverseCells[prefix] && !inverseCells[prefix - 1];
    const empty = atStart && rows.length === 1 && (rows[0] === "" || cursorBlank);
    const last = visible.length - 1;
    const cursorAtEnd = y === start + last && x === prefix + stringWidth(visible[last] ?? "");
    // The cursor as an index into the text (Talk places what a frame types there): the rows before its row, then its offset in that row.
    const before = visible.slice(0, cursorRow).reduce((n, row) => n + row.length + 1, 0);
    const cursorIndex = cursorAtEnd ? visible.join("\n").length : cursorOffset >= 0 ? before + Math.min(cursorOffset, visible[cursorRow]!.length) : undefined;
    const label = visible.length === 1 && COMPOSER_COLLAPSED_PASTE_PATTERN.test(visible[0]!) ? visible[0]! : null;
    // Claude replaces its mode hint after our paste; that noninteractive hint is not a new composer.
    const stableFooter = prompt.glyph === "❯" && (CLAUDE_MODE_FOOTER.test(footer) || isClaudePasteHint(footer)) ? "claude-composer" : footer;
    const frame = JSON.stringify([prompt.glyph, prefix, width, stableFooter]);
    const nativeCodex = prompt.glyph !== "❯" && codexFooterSeparator(lines) === end;
    const input: ComposerInput = { state: empty ? "empty" : "text", cursor: { ...snapshot.cursor }, suggestionRows, rows: visible, columns: width - prefix - (nativeCodex ? 1 : 0), ...(prompt.glyph === "❯" ? { wrapSlack: CLAUDE_WRAP_SLACK } : {}), cursorAtEnd, collapsedPaste: label, frame,
      ...(cursorIndex !== undefined ? { cursorIndex } : {}), ...(ghost ? { ghost } : {}) };
    // A numbered body is allowed only as this operation's exact text in its
    // previously empty composer. A newly observed menu gains no such authority.
    if (numbered && !(owned?.frame === frame && composerContainsOwnedText(input, owned.text))) continue;
    if (owned?.frame === frame && cursorAtEnd && visible.join("\n").includes("[Pasted text #")
      && hasExpectedStagedText(`${prompt.glyph} ${visible.join("\n")}`, owned.text, runtime)) {
      input.collapsedPaste = visible.join("\n");
      input.pasteMatchesExpected = true;
    }
    if (nativeCodex) {
      // Codex 0.164 fullscreen: composer <= 2/3 of the pane (at least eight
      // rows, capped by the pane), less padding/status/hint rows. Leave the
      // one-column right inset out of the native printable width.
      input.pasteViewport = { columns: input.columns,
        rows: Math.min(height, Math.max(8, Math.floor(height * 2 / 3))) - 4 };
    }
    candidates.push(input);
  }
  return candidates.length === 1 ? candidates[0]! : unknown(candidates.length ? "ambiguous_composer" : "unrecognized_composer", snapshot.cursor);
}


function findPromptDraftBeforeFooter(paneContent: string): string | null {
  const rawLines = paneContent.split("\n").map((line) => line.trimEnd());
  let lastLineIndex = rawLines.length - 1;
  while (lastLineIndex >= 0 && rawLines[lastLineIndex]!.trim().length === 0) {
    lastLineIndex--;
  }
  if (lastLineIndex <= 0) return null;

  const footerLine = rawLines[lastLineIndex]!.trim();
  const footerIsIdle = IDLE_STATUS_BAR_PATTERNS.some((pattern) => pattern.test(footerLine));
  if (!footerIsIdle) return null;

  const priorLine = rawLines[lastLineIndex - 1]!;
  if (priorLine.trim().length === 0) return null;

  const priorTrimmed = priorLine.trim();
  const prompt = readComposerPromptLine(priorLine);
  const looksLikeDraft = prompt !== null && prompt.text.trim().length > 0;
  const looksLikeSelection = COMPOSER_SELECTION_PATTERN.test(priorTrimmed);
  if (!looksLikeDraft || looksLikeSelection) return null;

  return truncateEvidence(priorTrimmed);
}

type StyledCell = { ch: string; faint: boolean };

/** A capture taken with escape sequences, as lines of cells that know whether they're faint (SGR 2).
 *  Color parameters (38/48/58 with 5;n or 2;r;g;b) are skipped, so a color value of 2 isn't faint.
 *  Other escape sequences carry no text. */
function styledLines(styledPane: string): StyledCell[][] {
  let faint = false;
  return styledPane.replace(/\r\n/g, "\n").split("\n").map((raw) => {
    const cells: StyledCell[] = [];
    let offset = 0;
    for (const match of raw.matchAll(/\x1b\[([0-9;:?]*)[ -\/]*([@-~])|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b./g)) {
      for (const ch of raw.slice(offset, match.index)) cells.push({ ch, faint });
      offset = match.index! + match[0].length;
      if (match[2] !== "m") continue;
      const codes = match[1]!.split(";");
      for (let i = 0; i < codes.length; i++) {
        const code = codes[i]!;
        if (code === "38" || code === "48" || code === "58") { i += codes[i + 1] === "5" ? 2 : codes[i + 1] === "2" ? 4 : 0; continue; }
        if (code === "2") faint = true;
        else if (code === "" || code === "0" || code === "22") faint = false;
      }
    }
    for (const ch of raw.slice(offset)) cells.push({ ch, faint });
    return cells;
  });
}

/** The last line that starts with a prompt glyph (`❯` or `›`), or -1. */
function lastPromptLine(lines: string[]): number {
  for (let i = lines.length - 1; i >= 0; i--) if (/^\s*[❯›]/.test(lines[i]!)) return i;
  return -1;
}

/** True only when the last prompt line has text and all of it is faint, as Claude renders its
 *  suggestion. An empty last prompt, or a capture without escape sequences, never proves faint. */
export function promptTextIsFaint(styledPane: string): boolean {
  const lines = styledLines(styledPane);
  const last = lastPromptLine(lines.map((cells) => cells.map((cell) => cell.ch).join("")));
  if (last < 0) return false;
  const glyph = lines[last]!.findIndex((cell) => cell.ch === "❯" || cell.ch === "›");
  const text = lines[last]!.slice(glyph + 1).filter((cell) => !/\s/.test(cell.ch));
  return text.length > 0 && text.every((cell) => cell.faint);
}

/** A captured screen without Claude's faint prompt suggestion, which nobody typed: when a styled capture of the same
 *  screen shows the last prompt line's text all faint, that line keeps only its prompt glyph. Otherwise the plain capture,
 *  unchanged. For a screen an agent reads as what the person left, such as a handover's captured context. */
export function screenWithoutPromptSuggestion(plain: string, styled: string | null): string {
  if (!styled || !promptTextIsFaint(styled)) return plain;
  const lines = styledLines(styled).map((cells) => cells.map((cell) => cell.ch).join(""));
  const last = lastPromptLine(lines);
  lines[last] = /^\s*[❯›]/.exec(lines[last]!)![0];
  return lines.join("\n");
}

/** Classifies one Claude capture taken with escape sequences, as a single frame. `suggestion` is set
 *  only when that frame's own draft is its last prompt line and all of that text is faint: it's then
 *  the frame classified as an empty composer. */
export function classifyStyledFrame(styledPane: string, options: ClassifyPaneOptions = {}): { frame: string; asIs: PaneActivityClassification; composer: string | null; suggestion: PaneActivityClassification | null } {
  const lines = styledLines(styledPane).map((cells) => cells.map((cell) => cell.ch).join(""));
  const frame = lines.join("\n");
  const asIs = classifyPaneActivity(frame, options);
  const composer = draftComposerLine(lines, asIs);
  if (composer === null || !promptTextIsFaint(styledPane)) return { frame, asIs, composer, suggestion: null };
  const last = lastPromptLine(lines);
  lines[last] = /^\s*[❯›]/.exec(lines[last]!)![0];
  return { frame, asIs, composer, suggestion: classifyPaneActivity(lines.join("\n"), options) };
}

/** The full text of the line a `prompt_draft` verdict read as the draft, when that's the last prompt
 *  line; otherwise null. Evidence is compacted and truncated, so callers compare this instead. */
function draftComposerLine(lines: string[], verdict: PaneActivityClassification): string | null {
  const last = lastPromptLine(lines);
  if (verdict.reason !== "prompt_draft" || last < 0 || verdict.evidence !== truncateEvidence(lines[last]!)) return null;
  return lines[last]!.trim();
}

const OPENCLAW_TURN_NOT_RECOVERED = "OpenClaw turn not recovered; inspect the pane before retrying";

/** The pinned OpenClaw local error frame, not a quoted error in history or a recovery-state diagnosis.
 * Multiple native branches emit the same refusal; observe it without touching native session state. */
function currentOpenClawTurnRefusal(paneContent: string): string | null {
  const lines = trimPaneLines(styledTextLines(paneContent).map(line => line.text).join("\n"));
  const editorRules = lines.flatMap((line, at) => /^─{3,}$/.test(line) ? [at] : []);
  // The pinned TUI puts its status/footer above the editor. Extra rules make that boundary ambiguous;
  // leave those layouts unclassified rather than selecting a quoted frame inside the composer.
  if (editorRules.length !== 2 || editorRules[1] !== lines.length - 1) return null;
  for (let at = editorRules[0]! - 1; at >= 0; at--) {
    if (!/^(?:local|gateway)\s+.*\|/.test(lines[at]!)) continue;
    if (lines[at]!.replace(/\s+/g, " ") !== "local ready | error"
      || !lines[at + 1]?.startsWith("agent main | session ")) return null;
    const error = lines.slice(Math.max(0, at - 12), at).join(" ");
    const match = /(?:^| )run error:\s*Session\s+"[^"]+"\s+changed while\s+starting work\.\s+Retry\.$/.exec(error);
    return match ? truncateEvidence(match[0]) : null;
  }
  return null;
}

/** A community harness's screen never proves it's idle: a quiet prompt can be an approval or a pause, so its idle
 *  reading becomes unknown. Positive work and attention are kept. `communityHarness` is the seat's recorded selection
 *  (`communityHarnessOf`); without it the classification is returned as it is. */
export function communityHarnessPaneActivity(classification: PaneActivityClassification, communityHarness: string | null | undefined, paneContent = ""): PaneActivityClassification {
  const refused = communityHarness === "openclaw" ? currentOpenClawTurnRefusal(paneContent) : null;
  if (refused) return { state: "attention", reason: OPENCLAW_TURN_NOT_RECOVERED, evidence: refused };
  return communityHarness && classification.state === "agent_idle"
    ? { state: "unknown", reason: "community_harness_no_idle_signal", evidence: classification.evidence }
    : classification;
}

/** Read OMP's bottom-anchored model picker. A copy of the menu above new output or a composer is history. */
function currentOmpModelPicker(lines: string[]): boolean {
  if (!/^[╰└]─+[╯┘]$/u.test(lines.at(-1) ?? "")) return false;
  let header = lines.length - 2;
  while (header >= 0 && /^[│├]/u.test(lines[header]!)) header--;
  if (!/^[╭┌]─+\s*Switch (?:Task )?Model\s*─*[╮┐]$/iu.test(lines[header] ?? "")) return false;
  // OMP clips the hints on narrow panes. Its mode-specific status still identifies the picker there.
  return /^│\s*(?:Session-only switch|Task subagent switch|Quick role switch)\b/i.test(lines[header + 1] ?? "")
    || /\bmodels\s*·[^·│]*use for (?:this session|Task subagents)\b|\broles\s*·[^·│]*apply role model\b/i.test(lines.at(-2) ?? "");
}

function endsAtOmpApproval(linesBelowHints: string[]): boolean {
  const frameBottom = /^╰─+╯$/u;
  if (linesBelowHints.every(line => frameBottom.test(line))) return true;
  // Stock OMP can keep its running timer and empty composer gutter below the modal.
  // Require the complete layout so menu text quoted above later output cannot trigger this fallback.
  const [border = "", status = "", gutter] = linesBelowHints;
  return linesBelowHints.length === 3 && frameBottom.test(border) && gutter === "╰─"
    && /^\p{Script=Braille}(?:-\S+)?\s+\d+[smh](?:\s|$)/u.test(status);
}

export function classifyPaneActivity(paneContent: string, options: ClassifyPaneOptions = {}): PaneActivityClassification {
  let drawnInputRow: { line: number; text: string } | null = null;
  let boxHoldsInput = false;
  if (options.composerSnapshot) {
    const snapshot = options.composerSnapshot;
    const { ghost, state } = inspectComposerInput(snapshot, options.runtime);
    boxHoldsInput = state !== "empty";
    const lines = styledTextLines(snapshot.screen).map(line => line.text);
    if (ghost) {
      drawnInputRow = { line: ghost.line, text: lines[ghost.line]! };
      lines[ghost.line] = lines[ghost.line]!.slice(0, ghost.offset);
      lines.splice(ghost.line + 1, ghost.continuationRows);
    }
    paneContent = lines.join("\n");
  }
  const lastNonBlank = trimPaneLines(paneContent);
  if (lastNonBlank.length === 0) {
    return { state: "unknown", reason: "empty_capture", evidence: null };
  }

  if (options.runtime === "omp-tui") {
    if (currentOmpModelPicker(lastNonBlank)) {
      return { state: "attention", reason: "selection_prompt", evidence: "OMP model picker" };
    }
    // A permission can outlast the hook freshness window. Stock OMP can draw a panel divider
    // between Deny and the navigation footer. The draft/steering footer has different keys.
    const rows = lastNonBlank.slice(-20);
    const footer = rows.map(row => /\bchoose · [^·]+ select · [^·]+ approve · [^·]+ deny\b/u.test(row)).lastIndexOf(true);
    const choiceLabel = (row: string) => row.replace(/^[^\p{L}\p{N}]+|[\s│┃║]+$/gu, "");
    let lastChoice = footer - 1;
    if (/^├─+┤$/u.test(rows[lastChoice] ?? "")) lastChoice--;
    if (footer >= 0 && endsAtOmpApproval(rows.slice(footer + 1)) && lastChoice >= 1 && choiceLabel(rows[lastChoice]!) === "Deny" &&
        rows.slice(Math.max(0, lastChoice - 11), lastChoice).some(row => /^Approve(?: Once)?$/.test(choiceLabel(row)))) {
      return { state: "attention", reason: "permission_prompt", evidence: "OMP approval menu" };
    }
  }

  const piConfirmation = findCurrentPiDialog(paneContent);
  if (piConfirmation) return { state: "attention", reason: "selection_prompt", evidence: piConfirmation };

  if (options.runtime === "codex" && looksLikeCodexHookReviewPrompt(paneContent)) {
    return { state: "attention", reason: "hook_trust_gate", evidence: "Codex is waiting for a hook-review decision" };
  }
  // Codex asking to run a command outside its sandbox is a permission question, not a choice such as its usage-limit
  // menu: its question sits above the prompt scan, so the generic selector below would read it as one.
  const codexApproval = options.runtime === "codex" ? currentCodexCommandApproval(paneContent) : null;
  if (codexApproval) return { state: "attention", reason: "permission_prompt", evidence: codexApproval };

  const recentLines = lastNonBlank.slice(-8);
  const claudeComposer = findClaudeComposer(paneContent, options);
  // Claude draws a dialogue in place of its input box, so for a Claude read, prompt-looking text above a complete, empty,
  // framed input box with its mode bar is history: a reply quoting a prompt, or a dialogue already answered, whether the
  // turn is running or finished (#4648; #1955 first applied this only beside a running timer row). Native checks: on Claude
  // Code 2.1.309 the MCP menu, a Read permission and AskUserQuestion, including two Reads issued in parallel; on 2.1.330
  // and 2.1.339 the Bash, Write and Edit permissions, AskUserQuestion and the plan approval. Each replaced the input box.
  // That covers the layouts exercised, not every Claude version. The current-dialogue readers below still read the
  // whole pane, and without this box (a draft, an unrecognized mode bar) the scan reads as before.
  const historyAboveInput = options.runtime === "claude-code" && claudeComposer?.framed === true &&
    CLAUDE_ANCHORED_MODE_FOOTER.test(claudeComposer.bar) && IDLE_PROMPT_PATTERNS.some(pattern => pattern.test(claudeComposer.text));
  // Wider window for prompt SIGNATURES so a tall footer can't push a real prompt out of view (see
  // PROMPT_SCAN_LINES). The generic activity checks below keep the tighter 8-line window.
  const promptScanLines = historyAboveInput ? [] : currentPromptRegion(lastNonBlank.slice(-PROMPT_SCAN_LINES), options.runtime);
  const trailingNonBlank = lastNonBlank.slice(-3);
  const lastLine = lastNonBlank.at(-1) ?? "";
  const idlePromptLine = trailingNonBlank.find((line) =>
    IDLE_PROMPT_PATTERNS.some((pattern) => pattern.test(line))
  );
  // A wrapped status line or a closing rule can put Codex's prompt above the last three rows.
  const boxPrompt = options.runtime === "codex" && !boxHoldsInput
    ? codexEmptyBoxPromptRow(paneContent, drawnInputRow) : undefined;
  const idleStatusBarLine = IDLE_STATUS_BAR_PATTERNS.some((pattern) => pattern.test(lastLine))
    ? lastLine
    : null;
  const oldQuestionEnd = promptScanLines.map(line => CLAUDE_QUESTION_FOOTER.test(line)).lastIndexOf(true);
  // Above Claude's complete, empty input box the scan is empty (historyAboveInput), so a question a finished reply quotes
  // there no longer counts (#2520 first did this for a question with no numbered choices after it).
  const permissionPromptEvidence = findPatternEvidence(promptScanLines, PERMISSION_PROMPT_PATTERNS);
  // A complete later empty composer with a recognized Claude bar makes the preceding question history.
  // Keep draft handling and selectors without this dialog boundary unchanged.
  const claudeHistoryQuestion = claudeComposer?.framed &&
      CLAUDE_ANCHORED_MODE_FOOTER.test(claudeComposer.bar) &&
      IDLE_PROMPT_PATTERNS.some(pattern => pattern.test(claudeComposer.text)) &&
      oldQuestionEnd >= 0 && oldQuestionEnd < promptScanLines.length - 1;
  const codexSelectionLines = !claudeHistoryQuestion && options.runtime === "codex" && !permissionPromptEvidence
    ? codexCurrentSelectionLines(paneContent) : null;
  // #5088: an empty Codex box with no turn-status line has nothing current, so a numbered choice in history is
  // neither a live selection nor mid-work evidence below.
  const codexNoCurrentChoice = codexSelectionLines !== null && codexSelectionLines.length === 0;
  const selectionLines = claudeHistoryQuestion
    ? promptScanLines.slice(oldQuestionEnd + 1)
    : codexSelectionLines ?? promptScanLines;
  const currentComposer = options.currentClaudeDialogueOnly && options.runtime === "claude-code"
    ? composerRegion(paneContent, "claude-code")
    : null;
  const currentComposerText = currentComposer?.body ?? (currentComposer?.markerLine !== null && currentComposer?.markerLine !== undefined
    && currentComposer.closingRuleLine !== null && currentComposer.closingRuleLine !== undefined
    ? paneContent.split(/\r?\n/).slice(currentComposer.markerLine - 1, currentComposer.closingRuleLine - 1).join("\n")
    : null);
  const currentComposerSelection = currentComposerText
    ? findPatternEvidence(currentComposerText.split("\n").map(line => line.trimStart()), [COMPOSER_SELECTION_SCAN_PATTERN])
    : null;
  // Claude's resume picker types a paste into its search and resumes a card on Enter. A Codex or Pi pane printing one is output.
  const claudePicker = options.runtime === "codex" || options.runtime === "pi" ? null : currentClaudeResumePicker(paneContent);
  const themeMenu = options.runtime === undefined || options.runtime === "claude-code"
    ? currentClaudeThemeMenu(paneContent) : null;
  // The program's own /model picker: its highlighted row can sit above the scan window, and Enter there confirms it.
  const modelPicker = options.runtime === "codex" ? currentCodexModelPicker(paneContent)
    : options.runtime === undefined || options.runtime === "claude-code" ? currentClaudeModelMenu(paneContent) : null;
  // Claude's MCP approval prompts, likewise: read on a Claude seat, one read without its runtime, or a plain terminal (where a
  // person may run Claude); on an agent of another kind (Codex, Pi, OMP, a community harness) one on the screen is its output.
  const mcpMenu = options.runtime == null || options.runtime === "claude-code" || options.runtime === "terminal"
    ? currentClaudeMcpMenu(paneContent) : null;
  const programSelection = modelPicker ?? themeMenu ?? claudePicker ?? mcpMenu ?? findCurrentClaudeQuestion(paneContent);
  const heldRuntime = options.runtime ?? options.seatRuntime;
  if (!programSelection && (heldRuntime == null || heldRuntime === "claude-code") && currentClaudeHeldMessage(lastNonBlank)) {
    return { state: "attention", reason: "permission_prompt", evidence: "Held message from another session" };
  }
  // A Claude permission dialog draws its answers as numbered rows (`❯ 1. Yes`), which the generic selector below reads as a
  // choice, and the wake ladder then routes as one. Its footer names it, so it's read as the permission prompt it is. The
  // program's own menus and AskUserQuestion above stay choices; either way nothing is typed into it. Only the current
  // dialog's own footer row counts (currentClaudePermissionDialog), not text that mentions it.
  const claudePermissionDialog = options.runtime === undefined || options.runtime === "claude-code"
    ? currentClaudePermissionDialog(paneContent) : null;
  if (!programSelection && claudePermissionDialog) {
    return { state: "attention", reason: "permission_prompt", evidence: permissionPromptEvidence ?? claudePermissionDialog };
  }
  const selectionPromptEvidence = programSelection ??
    currentComposerSelection ?? (options.currentClaudeDialogueOnly ? null
      : findPatternEvidence(selectionLines, [COMPOSER_SELECTION_SCAN_PATTERN]));
  if (selectionPromptEvidence) {
    return {
      state: "attention",
      reason: "selection_prompt",
      evidence: selectionPromptEvidence,
    };
  }

  // OPR.0.4.1.10 (FR-1c): a permission/confirmation question is attention even when its selector is
  // not in view — checked before the idle short-circuits so a permission block above an idle-looking
  // footer never reads as idle (which would let a default send land on it).
  if (permissionPromptEvidence) {
    return {
      state: "attention",
      reason: "permission_prompt",
      evidence: permissionPromptEvidence,
    };
  }

  if (claudeComposer?.hasTrailingRows && claudeComposer.supportedWarningFooter && PROMPT_DRAFT_PATTERNS.some((pattern) => pattern.test(claudeComposer.text))) {
    return { state: "attention", reason: "prompt_draft", evidence: truncateEvidence(claudeComposer.text) };
  }
  if (claudeComposer?.liveStatus) {
    return { state: "agent_active", reason: "mid_work_pattern", evidence: claudeComposer.liveStatus };
  }
  // Right after a managed compaction the rows above the input box are indented compaction and hook output, so the status
  // head is out of this window and the read stays unknown until the screen changes. For that one send, a complete framed
  // empty box with its mode footer, and no live status in view, is idle, but only while every row above it is that output.
  // A tall task list can push a live status out of the window, and Claude hides its status while it streams a reply, so
  // task rows or reply text in view may be a seat that is working.
  const postCompactEmptyBox = options.postCompactTurnBoundary === true && claudeComposer?.framed === true &&
    claudeComposer.modeFooter && claudeComposer.outputOnly && IDLE_PROMPT_PATTERNS.some((pattern) => pattern.test(claudeComposer.text));
  // Unframed status evidence can veto idle, but warnings require a complete input frame to prove it.
  if (claudeComposer && !postCompactEmptyBox && (!claudeComposer.headSeen || (claudeComposer.hasTrailingRows && !claudeComposer.framed))) {
    return { state: "unknown", reason: "no_activity_signal", evidence: truncateEvidence(lastLine) };
  }
  // An empty prompt row is not an empty box: authored text can start on a continuation row.
  // Read the same bounded composer region as the input check before a mode footer can imply idle.
  const inputBox = options.runtime !== "codex" ? composerRegion(paneContent, "claude-code") : null;
  if (inputBox?.body && inputBox.markerLine !== null &&
      /^\s*❯\s*$/.test(paneContent.split("\n")[inputBox.markerLine - 1]!)) {
    return { state: "unknown", reason: "no_activity_signal", evidence: truncateEvidence(lastLine) };
  }
  // Below recognized status rows, any Claude mode footer completes the frame for an EMPTY composer (#808).
  // Drafts keep the narrower check above: attention is needs_input, a send refusal for other modes.
  if (claudeComposer && (!claudeComposer.hasTrailingRows || claudeComposer.modeFooter) &&
      IDLE_PROMPT_PATTERNS.some((pattern) => pattern.test(claudeComposer.text))) {
    return { state: "agent_idle", reason: idleStatusBarLine ? "idle_status_bar" : "idle_prompt",
      evidence: truncateEvidence(idleStatusBarLine ?? claudeComposer.text) };
  }

  const promptDraftEvidence = findPromptDraftBeforeFooter(paneContent);
  if (promptDraftEvidence) {
    return {
      state: "attention",
      reason: "prompt_draft",
      evidence: promptDraftEvidence,
    };
  }

  const midWorkEvidence = findPatternEvidence(recentLines, [
    ...((idlePromptLine ?? boxPrompt) ? MID_WORK_PATTERNS_UNDER_IDLE_PROMPT : MID_WORK_PATTERNS)
      .filter(pattern => !(codexNoCurrentChoice && pattern === COMPOSER_SELECTION_SCAN_PATTERN)),
    CLAUDE_LIVE_STATUS_PATTERN,
    ...(options.timerlessStatusIsLive ? [CLAUDE_TIMERLESS_STATUS_PATTERN] : []),
  ]);
  const isClaudeStatusBar = CLAUDE_PERMISSION_MODE_FOOTER.test(idleStatusBarLine ?? "");
  if (idleStatusBarLine && (!isClaudeStatusBar || !midWorkEvidence)) {
    return {
      state: "agent_idle",
      reason: "idle_status_bar",
      evidence: truncateEvidence(idleStatusBarLine),
    };
  }
  // Codex keeps its empty-composer placeholder on screen during a turn, and its turn-status row
  // (`• Working (… esc to interrupt)`) can sit well above the composer when queued or incoming
  // message blocks come in between. So under the placeholder, that row anywhere in the capture is
  // the turn still running. Only the status-row signature counts at that range: completed prose
  // ("Working tree is clean.") further up is history, and the 8-line generic check below still applies.
  // Over a box found above the last three rows or read with the cursor, a live working row or queued input anywhere
  // also counts.
  const placeholderMidWork = idlePromptLine && CODEX_EMPTY_COMPOSER_PATTERN.test(idlePromptLine)
    ? findPatternEvidence(lastNonBlank, [CODEX_TURN_STATUS_PATTERN])
    : boxPrompt ? findPatternEvidence(lastNonBlank, [CODEX_LIVE_WORKING_FRAME_PATTERN, CODEX_PENDING_INPUT_ROW]) : null;
  if (placeholderMidWork) {
    return {
      state: "agent_active",
      reason: "mid_work_pattern",
      evidence: placeholderMidWork,
    };
  }
  if (idlePromptLine && !midWorkEvidence) {
    return {
      state: "agent_idle",
      reason: "idle_prompt",
      evidence: truncateEvidence(idlePromptLine),
    };
  }

  if (midWorkEvidence) {
    return {
      state: "agent_active",
      reason: "mid_work_pattern",
      evidence: midWorkEvidence,
    };
  }

  // Codex shows "<key> to interrupt" under the box for as long as it works, whatever key is bound.
  if (boxPrompt && options.codexPlaceholderFaint !== false
    && !paneContent.split("\n").some(line => CODEX_POSSIBLE_STATUS_ROW.test(line.trimEnd()) || /\bto interrupt\b/.test(line))) {
    return {
      state: "agent_idle",
      reason: "idle_prompt",
      evidence: truncateEvidence(boxPrompt),
    };
  }

  return {
    state: "unknown",
    reason: "no_activity_signal",
    evidence: truncateEvidence(lastLine),
  };
}

export async function probeSessionActivity(input: {
  sessionName: string | null;
  runtime: string | null;
  attachmentType: "tmux" | "external_cli" | null | undefined;
  tmuxAdapter: TmuxAdapter;
  now?: Date;
  /** S01/S02 P2: optional read-only observer of the capture this probe already takes. */
  captureObserver?: CaptureObserverSink;
  binding?: Omit<ObservedBinding, "sessionName">;
  /** See ClassifyPaneOptions.timerlessStatusIsLive. */
  timerlessStatusIsLive?: boolean;
  visibleScreenOnly?: boolean;
  /** Limit numbered-choice detection to current Claude dialogue and composer evidence. */
  currentClaudeDialogueOnly?: boolean;
  /** Supplied only by an active draft-aware send; ordinary observations stay unchanged. */
  composerSnapshot?: () => Promise<ComposerSnapshot | null>;
  /** Require a faint Codex placeholder before a tall footer can unlock an idle wait. */
  verifyCodexPlaceholder?: boolean;
  /** The seat's community harness (`communityHarnessOf`): its idle-looking screen reads unknown. */
  communityHarness?: string | null;
  /** Ordinary sends keep existing community idle readings; an OpenClaw turn error is advisory, not a picker. */
  communityHarnessSendProbe?: boolean;
  /** See ClassifyPaneOptions.postCompactTurnBoundary. */
  postCompactTurnBoundary?: boolean;
}): Promise<AgentActivity> {
  // Capture routing and observation labels must share the entry context. The
  // caller may reuse/mutate its input while hasSession is pending.
  const { sessionName, runtime, attachmentType, tmuxAdapter, now, captureObserver, binding, visibleScreenOnly } = input;
  const sampledAt = (now ?? new Date()).toISOString();
  // P2: attempt identity frozen at entry, before any await. Early returns below
  // take no capture and are not observed.
  const observed = captureObserver ? {
    attemptId: randomUUID(),
    binding: Object.freeze({
      sessionName: sessionName ?? "",
      nodeId: binding?.nodeId ?? null,
      occupant: binding?.occupant ?? null,
      pane: binding?.pane ?? null,
    }),
    runtime,
    sink: captureObserver,
  } : undefined;

  if (!sessionName) {
    return {
      state: "unknown",
      reason: "no_session",
      evidenceSource: "session_registry",
      sampledAt,
      evidence: null,
    };
  }
  const readTarget = binding?.pane ?? sessionName;
  if (seatInboundTransport(resolveSeatKind(attachmentType)) === "none") {
    return {
      state: "unknown",
      reason: "unsupported_attachment",
      evidenceSource: "external_cli",
      sampledAt,
      evidence: sessionName,
    };
  }
  if (runtime === "terminal") {
    try {
      const paneCommand = await tmuxAdapter.getPaneCommand(readTarget);
      // A native pane reports its hosting shell even when no command is
      // running. Its name alone proves neither an active receiver nor idle.
      const nativeShell = tmuxAdapter.isNativeWindows && isWindowsShellHost(paneCommand ?? "");
      const active = nativeShell ? await verifyWindowsPaneReceiver({ target: readTarget, getPanePid: target => tmuxAdapter.getPanePid(target) })
        : paneCommand && !IDLE_TERMINAL_COMMANDS.has(paneCommand);
      if (active) {
        return {
          state: "running",
          reason: "foreground_command",
          evidenceSource: "pane_heuristic",
          sampledAt,
          evidence: paneCommand,
          fallback: true,
        };
      }
    } catch {
      return {
        state: "unknown",
        reason: "capture_failed",
        evidenceSource: "pane_heuristic",
        sampledAt,
        evidence: null,
        fallback: true,
      };
    }

    return {
      state: "unknown",
      reason: "unsupported_runtime",
      evidenceSource: "pane_heuristic",
      sampledAt,
      evidence: null,
      fallback: true,
    };
  }

  try {
    const exists = await tmuxAdapter.hasSession(sessionName);
    if (!exists) {
      return {
        state: "unknown",
        reason: "session_missing",
        evidenceSource: "tmux_session",
        sampledAt,
        evidence: sessionName,
      };
    }
  } catch {
    return {
      state: "unknown",
      reason: "tmux_unavailable",
      evidenceSource: "tmux_session",
      sampledAt,
      evidence: null,
    };
  }

  const observeProbe = (slot: CaptureSlot, activity: AgentActivity): AgentActivity => {
    if (observed) {
      safeRecord(observed.sink, {
        seam: "probe_activity",
        attemptId: observed.attemptId,
        binding: observed.binding,
        runtime: observed.runtime,
        sentHash: null,
        pre: slot,
        post: { state: "not_requested" },
        regexResult: { state: activity.state, reason: activity.reason },
        completedAt: new Date().toISOString(),
      });
    }
    return activity;
  };
  const captureSeq = observed ? nextCaptureSeq++ : 0;
  try {
    const capture = (opts?: { escapeSequences?: boolean }) => visibleScreenOnly
      ? opts ? tmuxAdapter.capturePaneScreen(readTarget, opts) : tmuxAdapter.capturePaneScreen(readTarget)
      : opts ? tmuxAdapter.capturePaneContent(readTarget, 20, opts) : tmuxAdapter.capturePaneContent(readTarget, 20);
    const snapshot = input.composerSnapshot ? await input.composerSnapshot().catch(() => null) : null;
    const styledCodex = input.verifyCodexPlaceholder && !snapshot;
    const captured = snapshot?.screen ?? await capture(styledCodex ? { escapeSequences: true } : undefined);
    const paneContent = styledCodex && captured ? styledTextLines(captured).map(line => line.text).join("\n") : captured;
    const capturedAt = new Date().toISOString();
    const classifyOptions = {
      timerlessStatusIsLive: input.timerlessStatusIsLive === true,
      currentClaudeDialogueOnly: input.currentClaudeDialogueOnly === true,
      postCompactTurnBoundary: input.postCompactTurnBoundary === true,
    };
    const paneClassification = classifyPaneActivity(paneContent ?? "", { ...classifyOptions,
      codexPlaceholderFaint: styledCodex ? promptTextIsFaint(captured ?? "") : undefined,
      composerSnapshot: snapshot ?? undefined, runtime });
    let classification = communityHarnessPaneActivity(paneClassification, input.communityHarness, paneContent ?? "");
    if (input.communityHarnessSendProbe) {
      if (classification.reason === "community_harness_no_idle_signal") classification = paneClassification;
      else if (classification.reason === OPENCLAW_TURN_NOT_RECOVERED) classification = { ...classification, state: "unknown" };
    }
    // Claude renders its prompt suggestion faint, which the plain capture loses. When a Claude pane reads
    // as a draft, one capture with styling is classified on its own. Newer attention or work there is
    // kept. A faint suggestion counts only when it's the same composer text this capture read as a draft;
    // the verdict is then the styled frame's, as an empty composer. Anything else leaves the draft standing.
    let slot = captureSlot(paneContent, capturedAt, captureSeq);
    if (classification.reason === "prompt_draft" && runtime === "claude-code" && paneContent) {
      const styled = await capture({ escapeSequences: true }).catch(() => null);
      const later = styled ? classifyStyledFrame(styled, classifyOptions) : null;
      const newer = !later ? null
        : later.asIs.state === "agent_active" || (later.asIs.state === "attention" && later.asIs.reason !== "prompt_draft") ? later.asIs
        : later.suggestion && later.composer === draftComposerLine(paneContent.split("\n"), classification) ? later.suggestion
        : null;
      if (later && newer) {
        classification = newer;
        slot = captureSlot(later.frame, new Date().toISOString(), captureSeq);
      }
    }
    return observeProbe(slot, {
      state: mapPaneState(classification.state),
      reason: classification.reason,
      evidence: classification.evidence,
      evidenceSource: "pane_heuristic",
      sampledAt,
      fallback: true,
    });
  } catch {
    return observeProbe({ state: "unavailable", cause: "capture_error", capturedAt: new Date().toISOString(), captureSeq }, {
      state: "unknown",
      reason: "capture_failed",
      evidenceSource: "pane_heuristic",
      sampledAt,
      evidence: null,
      fallback: true,
    });
  }
}

// Process-local invocation order of observed capture attempts, NOT completion
// order or a durable/global sequence. attemptId remains the cross-process join.
let nextCaptureSeq = 1;

/** capturedAt is when the capture returned/threw, not the enclosing send's completion. */
function captureSlot(content: string | null | undefined, capturedAt: string, captureSeq: number): CaptureSlot {
  return typeof content === "string"
    ? { state: "captured", content, capturedAt, captureSeq }
    : { state: "unavailable", cause: "empty_or_failed", capturedAt, captureSeq };
}

/** Copy only the verdict fields the caller actually produced; absent stays absent. */
function pickDefined(result: object, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const value = (result as Record<string, unknown>)[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** Observation must never alter a transport result: any sink failure is swallowed here. */
function safeRecord(sink: CaptureObserverSink, input: ObservationInput): void {
  try { sink.record(input); } catch { /* observer failure never reaches the caller */ }
}

/** What a send under transport.draft_delivery = deliver says when it meets a person's draft. It's added before the
 *  combined input is submitted, so it calls only the joining normal and leaves whether it went in to the delivery result. */
function draftJoinedAdvisory(sessionName: string): string {
  return `'${sessionName}' had a draft at its prompt, so this message was added to the draft at the cursor (normally its end), to be submitted with it. Joining a draft is normal: transport.draft_delivery is deliver, and the joining needs no fixing or follow-up. A person who'd rather agents didn't add to their drafts can run rig config set transport.draft_delivery refuse. Check the delivery result for whether the combined input was submitted: if it reports a failure or an unconfirmed submission, follow what it says.`;
}

/** A draft OpenRig identified as a person's at a seat: text in its input box, with a person's input observed at the seat
 *  (keys at a writable terminal attached to it, or through OpenRig's own terminal) after OpenRig last typed into that
 *  occupant's input or last read it clear, and no record of OpenRig's own text possibly there. What the box shows alone
 *  never identifies one. `inputAt`: the person's input as observed (tmux reports whole seconds); `since`: OpenRig's
 *  last touch it came after. */
export interface PersonDraft { via: "terminal_client" | "openrig_terminal"; inputAt: string; since: string }

/** A retry of a message or queue wake held for a person's draft (PERSON_DRAFT_HELD_TAG): the draft it was held for was
 *  identified when it was held, at `since`. Until the seat's input box reads empty, that hold stands, whatever can be
 *  observed of the person now (their terminal may have detached, or the daemon restarted and lost its marks). */
export interface PersonDraftHold { since: string }

/** Who wrote the text a send found in a seat's input box, as far as OpenRig can establish (SessionTransport.draftAuthor). */
type DraftAuthor = { author: "person"; draft: PersonDraft } | { author: "unknown"; why: string };

/** What a retry of a person-draft hold says when the seat's input box still doesn't read empty. */
function personDraftStillThereNotice(sessionName: string, hold: PersonDraftHold): string {
  return `The input box of '${sessionName}' hasn't read empty since a person's draft there held this message (${hold.since}). It's typed only once the box reads empty, so nothing was typed into it.`;
}

/** What a send kept out of a person's draft says. */
function personDraftNotice(sessionName: string, draft: PersonDraft): string {
  const how = draft.via === "openrig_terminal" ? "someone typed into it through OpenRig's terminal" : "someone typed at a terminal attached to it";
  return `'${sessionName}' has a draft a person is writing in its input box: ${how} (${draft.inputAt}) after OpenRig last typed into that input or read it clear (${draft.since}). Nothing was typed into it, so the draft and its cursor are as they were.`;
}

/** What a send that joined a draft says when OpenRig couldn't tell it was a person's. */
function unknownAuthorNote(why: string): string {
  return `OpenRig couldn't tell whether a person wrote that draft (${why}), so this message was added to it as before; a draft OpenRig can tell is a person's keeps incoming messages out.`;
}

/** transport.draft_delivery as the daemon reads it. deliver is the product default, so only a readable `refuse` opts out:
 *  an unset, unreadable or invalid value follows the default, as other settings fall back to theirs. */
export function draftDeliveryAllows(read: () => unknown): boolean {
  try { return read() !== "refuse"; } catch { return true; }
}

/** The setting's value, taking a valid OPENRIG_TRANSPORT_DRAFT_DELIVERY first: the environment outranks the file, and the
 *  settings store reads the file before its environment override, so an unreadable config.json would otherwise turn an
 *  explicit environment refuse into the default. Valid means exactly what the store accepts (no trimming); anything else
 *  comes from the store, which drops an invalid environment value for the file's. */
export function readDraftDeliverySetting(resolve: () => unknown, env: NodeJS.ProcessEnv = process.env): unknown {
  const fromEnv = env.OPENRIG_TRANSPORT_DRAFT_DELIVERY;
  return fromEnv === "refuse" || fromEnv === "deliver" ? fromEnv : resolve();
}

export function mapPaneState(state: PaneActivityClassification["state"]): AgentActivity["state"] {
  if (state === "agent_active") return "running";
  if (state === "attention") return "needs_input";
  if (state === "agent_idle") return "idle";
  return "unknown";
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let start = 0;
  while (true) {
    const index = haystack.indexOf(needle, start);
    if (index === -1) break;
    count++;
    start = index + needle.length;
  }
  return count;
}

/**
 * Claude indents continuation lines in submitted prompts. Compare the same
 * line content in the sent text and both captures, retaining line breaks and
 * within-line spacing rather than allowing unrelated words to match.
 */
function normalizeVerificationText(text: string): string {
  return text.replace(/\r?\n[ \t]*/g, "\n");
}

/** Match the full envelope with whitespace collapsed, including body and recipient.
 * Raw sends retain their normalized 40-character prefix and spacing. */
function verificationSnippet(text: string): { snippet: string; envelope: boolean } {
  const normalized = normalizeVerificationText(text);
  const header = /^From: [^\n]+\nTo: [^\n]+\n(?:Sent: [^\n]+\n)?---\n/.exec(normalized);
  return { snippet: header ? normalized.replace(/\s+/g, " ").trim() : normalized.slice(0, 40), envelope: !!header };
}

/** Count whole visible envelope blocks, not prefixes of longer messages.
 * A new envelope, prompt or same-column output ends an indented user block.
 * Whitespace is compared only after retaining boundaries and quote indentation. */
function countEnvelopeOccurrences(transcript: string, expected: string, promptClass: string): number {
  const promptPrefix = new RegExp(`^[${promptClass}]\\s+`);
  const promptBoundary = new RegExp(`^[${promptClass}](?:\\s|$)`);
  const lines = transcript.split("\n");
  let count = 0;
  let block: string[] | null = null;
  let blockIndent = 0;
  let blockPrompted = false;
  let inAgentOutput = false;
  const finish = () => {
    if (block?.join("\n").replace(/\s+/g, " ").trim() === expected) count++;
    block = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const indent = /^[ \t]*/.exec(line)![0].length;
    const prompted = promptPrefix.test(line.slice(indent));
    const header = line.slice(indent).replace(promptPrefix, "");
    const atBoundary = (!block && !inAgentOutput) || indent <= blockIndent;
    const candidate = normalizeVerificationText([header, ...lines.slice(i + 1, i + 5)].join("\n"));
    const envelopeHeader = /^From: [^\n]+\nTo: [^\n]+\n(?:Sent: [^\n]+\n)?---\n/.test(candidate);
    if (atBoundary && envelopeHeader && (!inAgentOutput || prompted)) {
      finish();
      block = [header];
      blockIndent = indent;
      // Flat historical captures have no role columns; retain whole-block
      // equality there instead of treating their own header/body as output.
      blockPrompted = prompted && /^[ \t]*/.exec(lines[i + 1] ?? "")![0].length > indent;
      inAgentOutput = false;
    } else if (atBoundary && blockPrompted && line.trim().length > 0) {
      // Any nonblank boundary line is outside an indented user block. Deeper
      // quotes stay in the body, and blank separators do not change its text.
      finish();
      inAgentOutput = true;
    } else if (atBoundary && promptBoundary.test(line.slice(indent))) {
      finish();
    } else if (block) {
      block.push(line);
    }
  }
  finish();
  return count;
}

// Codex draws a submitted envelope flush left, with indented continuation rows.
const CODEX_DRAWN_HEADER = new RegExp(String.raw`^[${composerPromptClassForRuntime("codex")}] (## From: .+)$`);

function drawnEnvelopeText(text: string, source: boolean): string {
  const row = (line: string) => line.trim().replace(/^(?:## |> |———$)/, "");
  let fence = "";
  return text.split(/\r?\n/).map(line => {
    // Only the sent Markdown has outer fences. A shorter fence inside one is literal text.
    if (source) {
      const marker = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/.exec(line)?.[1];
      if (fence && (!marker?.startsWith(fence) || line.trim() !== marker)) return row(line);
      if (marker) {
        fence = fence ? "" : marker;
        return "";
      }
      // Code is drawn as written: set it aside while the markers around it are removed.
      const code: string[] = [];
      line = line.replace(/^---$/, "").replace(/^[-*+] /, "• ")
        .replace(/(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)/g, (_span, _ticks, body: string) => `\0${code.push(body) - 1}\0`)
        .replace(/\[([^\]]+)\]\(/g, "$1 (")
        .replace(/(?<!\S)(\*\*?)(\S(?:.*?\S)?)\1/g, "$2")
        .replace(/\0(\d+)\0/g, (_mark, at) => code[Number(at)]!);
    }
    return row(line);
  }).join(" ").replace(/\s+/g, " ").trim();
}

/** Count each drawn header once when its rows, from the header to some row boundary, read as the expected text,
 *  whatever is drawn below it. */
function countDrawnEnvelopes(pane: string, expected: string): number {
  const lines = pane.split(/\r?\n/);
  let count = 0;
  lines.forEach((line, at) => {
    const header = CODEX_DRAWN_HEADER.exec(line)?.[1];
    if (header === undefined) return;
    for (let end = at + 1; end <= lines.length; end++) {
      if (drawnEnvelopeText([header, ...lines.slice(at + 1, end)].join("\n"), false) === expected) { count++; return; }
    }
  });
  return count;
}

/** The last prompt marker owns the current input region. Never count it or its
 * continuation lines as submitted transcript, in either capture. If a capture
 * ends at a historical prompt with no later input marker, leave it unconfirmed. */
function verificationTranscript(content: string | null, promptClass: string): string {
  const indentedPrompt = new RegExp(`^([ \\t]*)[${promptClass}]`);
  const lines = (content ?? "").replace(/\r\n/g, "\n").split("\n");
  let inputAt = findComposerInputLineIndex(lines, promptClass);
  if (inputAt >= 0) {
    let indent = /^[ \t]*/.exec(lines[inputAt]!)![0].length;
    // Claude indents draft continuation lines. A quoted prompt on one of them
    // belongs to the enclosing input, not a new transcript/composer boundary.
    for (let i = inputAt - 1; i >= 0; i--) {
      const prompt = indentedPrompt.exec(lines[i]!);
      if (prompt && prompt[1]!.length < indent) {
        inputAt = i;
        indent = prompt[1]!.length;
      }
    }
  }
  // A visible framed composer starts at its upper rule, not its prompt.
  // Keep quoted/indented rules in the message; require a matching lower frame.
  if (inputAt > 0) {
    const indent = /^[ \t]*/.exec(lines[inputAt]!)![0];
    const frame = (line: string) => line.startsWith(indent) &&
      /^─{3,}(?: .+ ─+)?$/.test(line.slice(indent.length).trimEnd());
    if (frame(lines[inputAt - 1]!) && lines.slice(inputAt + 1).some(frame)) inputAt--;
  }
  return (inputAt < 0 ? lines : lines.slice(0, inputAt)).join("\n");
}

/** Map a resolved fan-out target + its recipient list → the EnvelopeScope (ruling 03c35295). The
 *  transport knows the target shape + resolved seats, so it builds the honest scale daemon-side:
 *  DM / multi (full list) / rig- or pod-scoped broadcast (with seat count) / topology. */
export function scopeForTarget(target: TargetSpec, recipients: string[]): EnvelopeScope {
  if ("session" in target) return { kind: "dm" };
  if ("sessions" in target) return { kind: "multi", recipients };
  if ("rig" in target && !("pod" in target)) return { kind: "rig-broadcast", rig: target.rig, seats: recipients.length };
  if ("pod" in target) return { kind: "rig-broadcast", rig: target.rig ? `${target.rig}/${target.pod}` : target.pod, seats: recipients.length };
  return { kind: "topology" }; // { global: true }
}

export type TargetSpec =
  | { session: string }
  // OPR.0.4.3.30 — explicit multi-recipient list (`rig send --to a,b`). Resolved via
  // resolveByList (each name through the single-name resolver, so ambiguity/not-found are
  // reported honestly against the exact seat).
  | { sessions: string[] }
  | { rig: string }
  | { pod: string; rig?: string }
  | { global: true };

export type ResolveResult =
  | { ok: true; sessions: Array<{ sessionName: string; rigName: string; nodeLogicalId: string }> }
  | { ok: false; code: "not_found" | "ambiguous"; error: string };

/** The existing submit-only identity check, also used to inspect startup's own paste.
 * A false result is no matching staged evidence, not proof of model consumption. */
export function hasExpectedStagedText(pane: string | null, expected: string, runtime: string | null = null): boolean {
  const norm = (s: string) => s.replace(/\s+/g, "");
  // The composer glyph set is scoped to the runtime when known: a Claude draft's
  // continuation line can start with a Codex glyph, and taking that line as the
  // input marker would misread the staged text. Unknown runtimes keep the union.
  const promptClass = composerPromptClassForRuntime(runtime);
  // Round-2 (r2 HIGH-1): the evidence must be the CURRENT ACTIVE INPUT and must identify
  // THIS piece — stale scrollback can carry an old placeholder while a LATER interactive
  // prompt owns the input, and an Enter there approves the prompt. So:
  //   1. Only the pane's LAST input-marker line counts (the current input; everything above
  //      is history).
  //   2. A numbered-option line (`❯ 1. …`, `› 1.Yes`) is a PROMPT SELECTION, never staged
  //      input: refuse.
  //   3. A pasted-text placeholder is identity-qualified: "[Pasted text #N +X lines]" counts
  //      only when X matches the expected piece's own line count (±1 for a trailing newline).
  //      More than one placeholder is COALESCED staging (several pieces, one Enter): refuse.
  //   4. Otherwise the line must carry the content's own head (24 normalized chars — a short
  //      paste renders inline, possibly truncated).
  const paneLines = (pane ?? "").split("\n");
  const currentInputAt = findComposerInputLineIndex(paneLines, promptClass);
  let stagedEvidence = false;
  if (currentInputAt >= 0) {
    // Unknown runtime: a composer block that mixes glyph kinds has no runtime to
    // say which line is live, so fail closed exactly as the pre-union check did.
    if (composerPromptIsAmbiguous(paneLines, currentInputAt, promptClass)) return false;
    const inputLine = paneLines[currentInputAt]!.trimStart();
    // The region is the last composer-marker line through the input box's closing separator
    // (a box-drawing line) or pane end — wrapped input continues below the marker; everything
    // ABOVE the marker is history and everything below the separator is hint-bar chrome.
    let regionEnd = paneLines.length;
    for (let i = currentInputAt + 1; i < paneLines.length; i++) {
      const t = paneLines[i]!.trim();
      if (t.length >= 10 && /^[─═-]+$/.test(t)) { regionEnd = i; break; }
    }
    const region = paneLines.slice(currentInputAt, regionEnd).join("\n");
    if (!composerSelectionPrefixPattern(promptClass).test(inputLine)) {
      // Round-3 (r2 R2 HIGH-1, specimen-pinned): Claude renders ONE staged piece as MANY
      // placeholders whose displayed counts are SEGMENT sizes (sum ≤ source lines), followed
      // by the piece's own literal tail wrapped across pane lines — and the placeholder
      // tokens themselves wrap. So: collapse wrapping, then
      //   IDENTITY  — the literal residual (region minus tokens minus hint chrome) must be a
      //               CONTIGUOUS substring of the piece: the visible words are the piece's
      //               words. Foreign residual (another piece, stale content) refuses.
      //   SANITY    — the segment-count sum must not exceed the piece's own line count
      //               (small slack), and with NO residual anchor must reach at least 60% of
      //               it — a bare unrelated placeholder cannot masquerade as this piece.
      const placeholderRe = /\[Pasted text #\d+ \+(\d+) lines\]/g;
      const regionFlat = region.replace(/\s+/g, " ");
      const counts = [...regionFlat.matchAll(placeholderRe)].map((m) => Number(m[1]));
      if (counts.length === 0) {
        const head = norm(expected).slice(0, 24);
        stagedEvidence = head.length > 0 && norm(region).includes(head);
      } else {
        // Round-4 (r2 R3 HIGH-1): identity is the rendering's own structure, specimen-proven —
        // the placeholders are the piece's HEAD chunks and the literal residual is the piece's
        // normalized SUFFIX (524 chars in the preserved capture). Size similarity and short
        // shared phrases are NOT identity: with no residual, or one under 48 normalized chars,
        // or one that is not the piece's own suffix, FAIL CLOSED — the TUI did not expose
        // enough content to identify the staged state, and a bare Enter is never guessed.
        const chrome = /paste again to expand|ctrl\+g to edit( in Vim)?/gi;
        const residual = stripComposerPromptGlyph(norm(regionFlat.replace(placeholderRe, "").replace(chrome, "")), promptClass);
        const pieceNorm = norm(expected);
        const sum = counts.reduce((a, b) => a + b, 0);
        // Round-5 (r2 R4 HIGH-1): the suffix anchor is JOINED to the opaque prefix. The
        // placeholder sum identifies the hidden SOURCE BOUNDARY immediately before the
        // visible suffix (specimen: sum 130 = the residual begins after exactly 130 of the
        // piece's 142 source newlines). Compute the boundary from the piece bytes — the
        // number of leading source lines whose normalized text the residual does NOT cover —
        // and require the sum to EQUAL it exactly (round-6, r2 R5: both separately staged
        // preserved pieces are exact — 130=130 and 82=82; a tolerance was unsupported by the
        // renderer evidence). A matched suffix with a non-matching sum is a truncated or
        // wrong prefix: refuse.
        let boundary = -1;
        if (residual.length >= 48 && pieceNorm.endsWith(residual)) {
          const srcLines = expected.split("\n");
          let acc = 0;
          boundary = 0;
          for (let i = srcLines.length - 1; i >= 0; i--) {
            acc += norm(srcLines[i]!).length;
            if (acc >= residual.length) { boundary = i; break; }
          }
        }
        stagedEvidence = boundary >= 0 && sum === boundary;
      }
    }
  }
  return stagedEvidence;
}

/** An interaction may consume its answer immediately, so Enter is added for the complete answer still visible in a
 *  bounded current text input (`staged`), never a numbered choice or a partial prefix. `not_staged` is positive
 *  evidence against it: a recognized box holding something else, a numbered choice, a menu whose key-hint row ends
 *  the current screen, or no Enter by contract. A screen that couldn't be read (`unreadable`), or one with no input box
 *  the parser recognizes (`unrecognized`), is unknown, not evidence: unknown rendering is not consumption. */
function promptAnswerStaged(pane: string | null, answer: string, runtime: string | null): "staged" | "not_staged" | "unreadable" | "unrecognized" {
  // The caller's own keys (CR, LF, Esc) or an empty answer never get an added Enter.
  if (!answer.trim() || /[\r\n\x1b]/.test(answer)) return "not_staged";
  // A runtime with no scoped glyph set has no known input line; there the caller puts CR in the payload.
  if (runtime !== "codex" && runtime !== "claude-code") return "not_staged";
  if (!pane) return "unreadable";
  const promptClass = composerPromptClassForRuntime(runtime);
  const lines = pane.split("\n");
  // Only the LAST prompt line of this runtime's glyph set can be the current input;
  // everything above it is transcript history, and another harness's glyph is not ours.
  const inputIndex = findComposerInputLineIndex(lines, promptClass);
  // A numbered choice (`.` or `)`), e.g. `» 1)` or `❯ 1.`, is a menu selection, never the answer.
  if (inputIndex >= 0 && composerNumberedChoicePattern(promptClass).test(lines[inputIndex]!.trimStart())) return "not_staged";
  // Where the input ends: Codex closes the composer on a blank line, Claude Code on a rule line.
  const end = inputIndex < 0 ? -1 : lines.findIndex((line, index) => index > inputIndex && (runtime === "codex"
    ? line.trim() === "" : /^[─═-]{10,}$/.test(line.trim())));
  if (end <= inputIndex) return currentMenuKeyHint(lines) ? "not_staged" : "unrecognized";
  return lines.slice(inputIndex, end).join("\n").trimStart().slice(1).trim() === answer.trim() ? "staged" : "not_staged";
}

/** Whether the current screen ends in a list or menu's key-hint row, where Enter acts on the focused item and Esc
 *  dismisses it: `Enter to select · Esc to cancel`, `Space to select · Enter to confirm · Esc to reject all`, or
 *  `t trust all · enter review · esc close`. Like the native menu recognizers, it reads only the last row (below
 *  OpenRig's seat rule, if drawn), so an old hint in the transcript holds nothing. A send or newline hint, or Esc to
 *  interrupt work, is a composer's or a busy seat's, not a menu's. */
function currentMenuKeyHint(lines: string[]): boolean {
  const rows = lines.map((line) => line.trim()).filter(Boolean);
  if (/^─{3,} [\w.-]+@[\w.-]+ ─+$/.test(rows.at(-1) ?? "")) rows.pop();
  const segments = (rows.at(-1) ?? "").split(/\s+·\s+/);
  return segments.length > 1
    && segments.some((segment) => /^(?:enter\b|⏎|↵)\s*(?:to\s+)?(?:select|confirm|choose|review|open|accept)\b/i.test(segment))
    && segments.some((segment) => /^esc\b\s*(?:to\s+)?(?:cancel|close|reject|dismiss|exit)\b/i.test(segment));
}

// Codex 0.160 input box: the last prompt line plus indented continuation rows, one blank row, then a footer
// of at most two rows: the `<model> · <~ or /path>` status line, optionally followed by one known hint row.
function hasTuiPathPrefix(value: string): boolean {
  return /^[~/]/.test(value) || /^[A-Za-z]:[\\/]/.test(value)
    || /^\\\\[^\\\s]+\\[^\\\r\n]+(?:\\|$)/.test(value);
}
function codexStatusLine(line: string, allowNativePath = true): boolean {
  const location = /^ {2}[^\s·][^·]* · (.+)/.exec(line)?.[1];
  return location !== undefined && (/^[~/]/.test(location) || (allowNativePath && hasTuiPathPrefix(location)));
}
const CODEX_HINT_ROW = /(?:^|\s)\? for shortcuts(?:\s|$)|⚠ \d+ warnings? · f2 to view\s*$|^\s*tab to queue(?: message)?(?:\s*$|\s{2,}| · )/;
// A person can choose the status line's items with Codex's `/statusline` (0.170.0: model, approval mode, context,
// limits, version and more; its default is model, current dir and thread name, which CODEX_STATUS_LINE matches), so a
// chosen row needn't carry a path: a reporter's 0.170.0 seat drew `GPT-6.2-Sol xhigh · Approve for me · Context 72% used
// · weekly 31% left · 0.170.0`. Such a row counts only with at least two items (Codex joins them with ` · `) and a known
// hint row under it. A one-item row, or one with no hint row, still needs the path shape above.
const CODEX_CHOSEN_STATUS_LINE = /^ {2}[^\s·›»❯>][^·]* · \S/;
// Codex shows a long paste as this label until it is submitted. Matched on the normalized body.
const CODEX_COLLAPSED_PASTE = /^\[PastedContent(\d+)chars\]$/;
// A status line's wrapped rows under its first (#14): Codex 0.171 indents each by the footer's two columns, and none is
// empty or a prompt. At most this many: a wrap past them, or a chosen status line that wraps, stays unrecognized.
const CODEX_STATUS_CONTINUATION_ROW = /^ {2}[^\s›»❯>]/;
const CODEX_STATUS_LINE_WRAPPED_ROWS = 2;

/** The supported status/path + optional hint footer ends at the visible bottom.
 * Share only its boundary: capture's placeholder heuristic is not close authority. */
function codexFooterSeparator(lines: string[], allowNativePath = true): number {
  let last = lines.length - 1;
  while (last >= 0 && !lines[last]!.trim()) last--;
  let footerStart = last;
  // #5213: Codex 0.179 puts a closing rule directly above this same footer. Only a column-zero rule can
  // bound that shape; indented rules can be draft text or a status line's wrapped rows.
  while (footerStart > 0 && lines[footerStart - 1]!.trim() && !alignedRuleAt(lines[footerStart - 1]!, 0)) footerStart--;
  const footer = lines.slice(footerStart, last + 1);
  // The hint row is the footer's last; rows between it and the status line's first are that line's own wrapped rows
  // (#14): Codex 0.171 wraps a status line wider than the pane over the rows its area allows, so an unattached seat's
  // 80-column pane draws the default model, folder and thread name (OpenRig's first input) on two rows.
  let hints = 0;
  while (hints < footer.length - 1 && CODEX_HINT_ROW.test(footer[footer.length - 1 - hints]!)) hints++;
  const numbered = composerNumberedChoicePattern(composerPromptClassForRuntime("codex"));
  const wrapped = footer.slice(1, footer.length - hints);
  const chosenStatusLine = hints === 1 && wrapped.length === 0 && CODEX_CHOSEN_STATUS_LINE.test(footer[0]!)
    && !CODEX_HINT_ROW.test(footer[0]!) && !numbered.test(footer[0]!.trimStart());
  if (last < 0 || hints > 1 || wrapped.length > CODEX_STATUS_LINE_WRAPPED_ROWS || (wrapped.length > 0 && hints !== 1)
    || !wrapped.every((row) => CODEX_STATUS_CONTINUATION_ROW.test(row) && !numbered.test(row.trimStart()))
    || !(codexStatusLine(footer[0]!, allowNativePath) || chosenStatusLine)) return -1;
  const separator = footerStart - 1;
  if (separator < 1) return -1;
  if (!lines[separator]!.trim()) return separator;
  // The rule is close authority only for a complete native frame (#5213): an opening rule directly above
  // the prompt, then only indented continuations through this closing rule. Do not truncate a longer draft
  // at a typed rule, or borrow an indented quoted frame or numbered selector from the transcript.
  const promptClass = composerPromptClassForRuntime("codex");
  const inputAt = findComposerInputLineIndex(lines.slice(0, separator), promptClass);
  const prompt = readComposerPromptLine(lines[inputAt] ?? "", promptClass);
  if (!prompt || prompt.indent || numbered.test(lines[inputAt]!) || !alignedRuleAt(lines[inputAt - 1] ?? "", 0)
    || closesFramedPromptAbove(lines, inputAt - 1, 0, promptClass, prompt.glyph)
    || lines.slice(inputAt + 1, separator).some((row) => rule(row) || (row.trim() && !row.startsWith(" ".repeat(prompt.prefix))))) return -1;
  return separator;
}

/** The current Codex input box: its normalized text ("" when empty), its rows as drawn (the prompt glyph removed)
 *  and where its prompt row is, or null when the layout is not the recognized one (another footer, a selector, no
 *  blank separator or complete frame, an older TUI). */
function codexInputBox(pane: string, allowNativePath = true): { text: string; rows: string[]; lines: string[]; inputAt: number; frameAt: number } | null {
  const lines = pane.split("\n");
  const separator = codexFooterSeparator(lines, allowNativePath);
  if (separator < 0) return null;
  const promptClass = composerPromptClassForRuntime("codex");
  const inputAt = findComposerInputLineIndex(lines.slice(0, separator), promptClass);
  if (inputAt < 0 || composerNumberedChoicePattern(promptClass).test(lines[inputAt]!.trimStart())) return null;
  const rows = lines.slice(inputAt, separator);
  // Only indented continuation rows belong to the input; anything else is not an input box.
  if (rows.slice(1).some((row) => row.trim() && !/^\s/.test(row))) return null;
  // Status/queue readers look above the whole box: #5213's opening rule is decoration, not pending input.
  const frameAt = lines[separator]!.trim() ? inputAt - 1 : inputAt;
  if (CODEX_EMPTY_COMPOSER_PATTERN.test(rows[0]!.trimStart()) && rows.slice(1).every((row) => !row.trim())) {
    return { text: "", rows: [], lines, inputAt, frameAt };
  }
  return { text: rows.join("\n").trimStart().slice(1).replace(/\s+/g, ""), rows: stripBoxGlyph(rows), lines, inputAt, frameAt };
}

/** A bare glyph can be a draft of spaces. Keep the placeholder as evidence even when a cursor read stripped it. */
export function codexEmptyBoxPromptRow(pane: string, drawn: { line: number; text: string } | null = null): string | undefined {
  const box = codexInputBox(pane);
  if (box?.text !== "") return undefined;
  const row = drawn?.line === box.inputAt ? drawn.text : box.lines[box.inputAt]!;
  return CODEX_EMPTY_COMPOSER_PATTERN.test(row) ? row.trim() : undefined;
}

/** A box's rows with the prompt glyph taken off the first row (`❯`, `›`), as composerRegion does for its body. */
function stripBoxGlyph(rows: string[]): string[] {
  return rows.map((row, i) => (i === 0 ? row.trimStart().slice(1) : row));
}

// Bounds of a string's terminal width. Upper: a non-ASCII character may take two cells. Lower: a printable ASCII
// character takes exactly one cell, and any other character is counted as none (a combining mark, a variation
// selector or a joiner takes none, and an emoji sequence of several code points takes two cells in all).
const widthAtMost = (text: string) => [...text].reduce((cells, ch) => cells + (ch.charCodeAt(0) < 0x80 ? 1 : 2), 0);
const widthAtLeast = (text: string) => [...text].filter((ch) => ch >= " " && ch <= "~").length;

// Pairs of characters that no wrapper separates across rows inside a word that fits in a row, under the conditions
// rowBreakIsSpace adds. Claude Code 2.1.296 wraps its input with wrap-ansi, which breaks only at spaces. Codex 0.160.0
// wraps it with textwrap's FirstFit, its UAX #14 word separator and its hyphen splitter, then re-passes the rows
// (tui/src/bottom_pane/textarea/wrapping.rs at rust-v0.160.0), which also break with no space drawn after a hyphen
// or a slash, between ideographs and at other UAX #14 break opportunities. UAX #14 has none between two ASCII
// letters or digits (LB23, LB25, LB28), nor between a printable ASCII character and a following hyphen, slash,
// closing bracket or `.,:;!?` (LB13, LB15d, LB21).
const ASCII_LETTER_OR_DIGIT = /^[A-Za-z0-9]$/;
const ASCII_VISIBLE = /^[!-~]$/;
const ASCII_NO_BREAK_BEFORE = /^[-/.,:;!?)\]}]$/;
// A word of ASCII letters, digits, `'` and `.,:;`, which has no UAX #14 break opportunity inside it (LB13, LB19, LB23,
// LB25, LB28, LB29): Codex's re-pass keeps such a word whole when it starts on a row that already holds text.
const ASCII_UNBROKEN_WORD = /^[A-Za-z0-9'.,:;]+$/;

/** Whether the break between two drawn rows of a box must be whitespace of the box's text, given a lower bound of
 *  the box's width. Rows are measured as drawn, the box's own indentation included (an upper bound of their width);
 *  words are split at ASCII spaces only, which neither TUI breaks inside a word. `ownIndent` is how many cells of
 *  `row` the box draws itself (1 after the prompt glyph, 2 on a continuation row). Either:
 *  - the next row's first word would have fit on this row after a space: both wrappers fill a row first
 *    (wrap-ansi and FirstFit are greedy), so where the rows follow the wrapper's own lines the box breaks its rows
 *    there only at a line break of its text. Residual (review-safety-3 F1, from a model of the rust-v0.160.0 source,
 *    not a live capture): on Codex, once a row holding only indentation has absorbed and split a word (below), the
 *    re-pass can push a later row early at a hyphen, since its keep-whole check measures a hyphenated compound as one
 *    word, so a short row can be followed by a fragment that would have fit with no whitespace between them, and this
 *    rule counts that break as a space. Every such box in that model also holds the earlier absorbed split, which
 *    only this rule reads and which it rejects (the row is full), so the box reads `ambiguous`, never `exact`. That
 *    relies on the row-start check below, which the tests pin; or
 *  - no wrapper breaks between the two characters (ASCII_NO_BREAK_BEFORE above), the two words they end and begin,
 *    joined, fit in a row, the row's last word has no break opportunity inside it (ASCII_UNBROKEN_WORD), and the
 *    row's text starts at its first cell with a printable ASCII character. Codex 0.160.0 keeps a word that fits in a
 *    row whole only where the word starts on a row that already holds text, after whitespace or at one of textwrap's
 *    breaks: a row holding only indentation absorbs the next word and splits it where the row fills ("Partial
 *    whitespace rows absorb the next word"), and a word after a hyphen or a slash in a row that took the next
 *    textwrap line is split the same way. So on Codex a split between two letters is no space at all on a row that
 *    starts with indentation, or after a break opportunity inside the row's last word; only the first rule above
 *    reads such a break. */
function rowBreakIsSpace(row: string, next: string, width: number, ownIndent: number): boolean {
  const firstWord = next.trim().split(" ")[0]!;
  if (widthAtMost(row.trimEnd()) + 1 + widthAtMost(firstWord) <= width) return true;
  if (row.slice(0, ownIndent).trim() || !ASCII_VISIBLE.test(row.slice(ownIndent, ownIndent + 1))) return false;
  const lastWord = row.trim().split(" ").at(-1)!;
  if (!ASCII_UNBROKEN_WORD.test(lastWord)) return false;
  const before = lastWord.at(-1)!;
  const after = next.trimStart()[0] ?? "";
  const noBreak = (ASCII_LETTER_OR_DIGIT.test(before) && ASCII_LETTER_OR_DIGIT.test(after))
    || (ASCII_VISIBLE.test(before) && ASCII_NO_BREAK_BEFORE.test(after));
  return noBreak && widthAtMost(lastWord + firstWord) <= width;
}

/** Whether a Claude Code or Codex box, given as its rows, holds exactly `text` with its word boundaries kept.
 *  Whitespace inside a row is compared as one space (runs and Unicode spaces count the same, so `now here` is not
 *  `nowhere`), and letters are compared as they are (case included). A row break counts as the text's space only
 *  where it must be whitespace of the box's text (rowBreakIsSpace), measured against the box's widest row in
 *  printable ASCII cells (widthAtLeast), a lower bound of the box's width whatever else the rows hold. Any other
 *  break may fall inside a word of the box's text, or be how the box draws different spacing, so the reading is
 *  `ambiguous`, never `exact`, and so is a break that falls inside a word of the sent text. */
function boxHoldsText(rows: string[], text: string): "exact" | "ambiguous" | "other" {
  // The box draws its first row one cell after the prompt glyph, and its continuation rows two cells in.
  const drawn = rows.flatMap((row, index) => (row.trim() ? [{ row, ownIndent: index === 0 ? 1 : 2 }] : []));
  const shown = drawn.map(({ row }) => row.trim().replace(/\s+/g, " "));
  const sent = text.trim().replace(/\s+/g, " ");
  // Measured on the rows as drawn: whitespace compares as a space, but U+FEFF, which `\s` matches, takes no cell.
  const width = Math.max(0, ...drawn.map(({ row }) => widthAtLeast(row.trim())));
  let at = 0;
  let ambiguous = false;
  for (let i = 0; i < shown.length; i++) {
    const row = shown[i]!;
    if (!sent.startsWith(row, at)) return "other";
    at += row.length;
    if (i === shown.length - 1) break;
    if (sent[at] === " ") {
      at += 1;
      if (!rowBreakIsSpace(drawn[i]!.row, drawn[i + 1]!.row, width, drawn[i]!.ownIndent)) ambiguous = true;
    } else {
      ambiguous = true;
    }
  }
  if (at !== sent.length) return "other";
  return ambiguous ? "ambiguous" : "exact";
}

/** The row of Codex's running-turn status (`• Working (… esc to interrupt)`) above its input box, or -1. */
function codexTurnStatusAt(box: { lines: string[]; inputAt: number }): number {
  for (let i = box.inputAt - 1; i >= 0; i--) if (CODEX_TURN_STATUS_PATTERN.test(box.lines[i]!)) return i;
  return -1;
}

/** Codex 0.160.0's parent bottom-pane renderer replaces the normal composer for a modal; inline choices and
 *  previews follow the running status. Only scope generic selector history at this adjacent normal-frame slot.
 *  Above an empty normal composer with no turn-status line anywhere above it, nothing is current, so the generic
 *  selector scans nothing (#5088: a numbered choice quoted in an earlier reply read as a live selection_prompt).
 *  A status line above the box that isn't adjacent to it (an inline choice or other content between them) keeps the
 *  full scan, as do a draft, queued input, different visible version and missing footer.
 *  Source: openai/codex a956835d, tui/src/bottom_pane/mod.rs:2164-2310. Permission detectors keep their own scan. */
function codexCurrentSelectionLines(pane: string): string[] | null {
  if (readInputBox(pane, "codex", "") !== "empty") return null;
  const box = codexInputBox(pane)!;
  let status = box.frameAt - 1;
  while (status >= 0 && !box.lines[status]!.trim()) status--;
  if (status < 0 || !CODEX_TURN_STATUS_PATTERN.test(box.lines[status]!)) {
    const statusAbove = box.lines.slice(0, box.frameAt).some(line => CODEX_TURN_STATUS_PATTERN.test(line));
    return statusAbove ? null : [];
  }
  return trimPaneLines(box.lines.slice(status).join("\n"));
}

/** A working status in the adjacent normal-composer slot, rather than arbitrary pane history. */
export function isCodexLiveWorkingFrame(pane: string): boolean {
  if (namesAnotherClientVersion(pane, "codex")) return false;
  const box = codexInputBox(pane, true);
  if (!box || box.text) return false;
  let status = box.frameAt - 1;
  while (status >= 0 && !box.lines[status]!.trim()) status--;
  return status >= 0 && CODEX_LIVE_WORKING_FRAME_PATTERN.test(box.lines[status]!);
}

/** Read the elapsed counter from a working-looking line above a recognized empty Codex composer.
 * A single reading may be history; only a later advancing reading is positive activity evidence. */
export function codexWorkingElapsed(pane: string): number | null {
  if (namesAnotherClientVersion(pane, "codex")) return null;
  const box = codexInputBox(pane, true);
  if (!box || box.text) return null;
  for (let i = box.inputAt - 1; i >= 0; i--) {
    const line = box.lines[i]!;
    if (!CODEX_LIVE_WORKING_FRAME_PATTERN.test(line)) continue;
    const match = line.match(/\(((?:\d+[hms]\s*)+)•\s*esc to interrupt/);
    if (!match) return null;
    let seconds = 0;
    for (const part of match[1]!.matchAll(/(\d+)([hms])/g)) {
      seconds += Number(part[1]) * (part[2] === "h" ? 3600 : part[2] === "m" ? 60 : 1);
    }
    return seconds;
  }
  return null;
}

/** Whether a Claude Code frame shows a running turn: `esc to interrupt` in the footer under its input box, or a
 *  live status row above the box (timer-less rows included): in the two rows above the box's opening rule, where
 *  Claude Code 2.1.296 draws its status row over a one-row margin whatever the box's height, or as
 *  `findClaudeComposer` reads it above a one-row box. Claude Code queues a message submitted during a turn, and it
 *  labels the queue only while a per-user hint counter is low, so an unlabelled queued message leaves the same
 *  empty box as a submit. With a statusLine configured (OpenRig installs one on every seat) and while the box holds
 *  text, the footer never draws `esc to interrupt`, so the status row is the running signal, but only while it is
 *  drawn: Claude Code hides it while streamed text is shown (SEAT_IDLE_SHAPES.claude.statusSlot). So this reading
 *  can only say a turn ran; a turn it misses is ruled out, if at all, by the seat reading before the paste. */
function claudeTurnRunning(pane: string): boolean {
  const { markerLine, closingRuleLine } = composerRegion(pane, "claude-code");
  if (closingRuleLine === null || markerLine === null) return false;
  const lines = pane.split("\n");
  if (lines.slice(closingRuleLine).some((row) => /esc to interrupt/.test(row))) return true;
  // markerLine is 1-based: the box's first row is lines[markerLine - 1] and its opening rule the row above it.
  const statusSlot = lines.slice(Math.max(0, markerLine - 4), Math.max(0, markerLine - 2)).map((row) => row.trim());
  if (statusSlot.some((row) => CLAUDE_LIVE_STATUS_PATTERN.test(row) || CLAUDE_TIMERLESS_STATUS_PATTERN.test(row))) return true;
  return findClaudeComposer(pane, { timerlessStatusIsLive: true })?.liveStatus != null;
}

// Claude's faint `Try "…"` suggestion in an empty box. The capture is unstyled, so it is read as other text and
// never as the sent text, even when the text is the suggestion itself.
const CLAUDE_TRY_SUGGESTION = /^Try"[^"]*"$/;

// Codex 0.160 lists messages waiting for a running turn above its input box under one of these headers, with
// `↳ <text>` rows (tui/src/bottom_pane/pending_input_preview.rs). Like Claude's queued label, such a row is generic:
// it says a message waits, not which one.
const CODEX_PENDING_INPUT_HEADER = /^• (?:Messages to be submitted (?:after next tool call|at end of turn)|Queued follow-up inputs)\b/;
const CODEX_PENDING_INPUT_ROW = new RegExp(`${CODEX_PENDING_INPUT_HEADER.source}|^↳ `);
const BRAILLE_SPINNER = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/;

/** What the seat showed in the capture taken before the paste, with transport.verify_input_box on: `idle` only
 *  when the frame has one of the idle shapes below; `not-idle` when any row of it is a running, streaming,
 *  queued, pending-input or paste-hint row; `unknown` for anything else, including no capture and a frame that
 *  names another client version. Only `idle` lets a send read verified, so a seat whose running turn hides its
 *  signals reads unconfirmed. */
export type SeatReading = "idle" | "not-idle" | "unknown";

// Rows that rule out an idle seat wherever they are in the capture (compared trimmed). A transcript row that
// happens to match also reads not-idle, which only leaves the send unconfirmed.
const SEAT_NOT_IDLE_ROWS: Record<"claude-code" | "codex", RegExp[]> = {
  "claude-code": [CLAUDE_LIVE_STATUS_PATTERN, CLAUDE_TIMERLESS_STATUS_PATTERN, /esc to interrupt/, /paste again to expand/,
    /Press up to edit queued messages/, BRAILLE_SPINNER],
  codex: [CODEX_TURN_STATUS_PATTERN, /esc to interrupt/, CODEX_PENDING_INPUT_ROW, BRAILLE_SPINNER],
};

type RowShape = (lines: string[], at: number) => boolean;

// Codex 0.160's completion row (tui/src/history_cell/separators.rs, FinalMessageSeparator::label at rust-v0.160.0):
// `Worked for <elapsed>`, then ` • ` and the completion time (an optional date for another day, then the host's
// 12- or 24-hour clock, tui/src/clock_format.rs), then optional runtime metrics, each after ` • `, in source order.
// A live completion always has both the elapsed time and the time (chatwidget/completion.rs), so both are required.
// `<1s`, `{s}s`, `{m}m {s}s` or `{h}h {m}m {s}s`, with minutes and seconds below 60 and no leading zeros.
const CODEX_SIXTY = "(?:[0-9]|[1-5][0-9])";
const CODEX_NONZERO_SIXTY = "(?:[1-9]|[1-5][0-9])";
const CODEX_ELAPSED = `(?:<1s|${CODEX_NONZERO_SIXTY}s|${CODEX_NONZERO_SIXTY}m ${CODEX_SIXTY}s|[1-9][0-9]*h ${CODEX_SIXTY}m ${CODEX_SIXTY}s)`;
// `%b %-d at ` (this year) or `%b %-d, %Y at ` (another year); nothing for today.
const CODEX_DATE = "(?:(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (?:[1-9]|[12][0-9]|3[01])(?:, [0-9]{4})? at )?";
// `%-I:%M %p` (TwelveHour) or `%H:%M` (TwentyFourHour).
const CODEX_CLOCK = "(?:(?:[1-9]|1[0-2]):[0-5][0-9] [AP]M|(?:[01][0-9]|2[0-3]):[0-5][0-9])";
// runtime_metrics_label: format_duration_ms gives `<n>.<d>s` from one second, `<n>ms` below it.
const CODEX_MS = "(?:[0-9]+\\.[0-9]s|[0-9]+ms)";
const CODEX_TTFT_TBT = `(?:${CODEX_MS} \\(iapi\\)(?: ${CODEX_MS} \\(service\\))?|${CODEX_MS} \\(service\\))`;
// A metric is shown only for a count above zero; pluralize() gives the singular for exactly one.
const CODEX_MANY = "(?:[2-9]|[1-9][0-9]+)";
const CODEX_COUNT = "[1-9][0-9]*";
const CODEX_METRICS = [
  `Local tools: (?:1 call|${CODEX_MANY} calls) \\(${CODEX_MS}\\)`,
  `Inference: (?:1 call|${CODEX_MANY} calls) \\(${CODEX_MS}\\)`,
  `WebSocket: ${CODEX_COUNT} events send \\(${CODEX_MS}\\)`,
  `(?:Stream: 1 event|Streams: ${CODEX_MANY} events) \\(${CODEX_MS}\\)`,
  `${CODEX_COUNT} events received \\(${CODEX_MS}\\)`,
  `Responses API overhead: ${CODEX_MS}`,
  `Responses API inference: ${CODEX_MS}`,
  `TTFT: ${CODEX_TTFT_TBT}`,
  `TBT: ${CODEX_TTFT_TBT}`,
].map((metric) => `(?: • ${metric})?`).join("");
const CODEX_COMPLETION_ROW = new RegExp(`^ {2}Worked for ${CODEX_ELAPSED} • ${CODEX_DATE}${CODEX_CLOCK}${CODEX_METRICS}$`);

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Claude Code 2.1.296's completion row, which ends a finished turn in the transcript (the bundle's turn-duration
// row): the `✻` glyph in a two-cell column at column 0, then `<verb> for <duration> · done <time>`. The verb is one
// of the bundle's past-tense list, picked from the turn's id. The duration is the bundle's duration format:
// `<s>s` below a minute (`0.0s` below 1 ms), `<m>m <s>s`, `<h>h <m>m <s>s`, `<d>d <h>h <m>m`, without leading
// zeros. The time is the clock of a turn that finished today in the en-US forms of the bundle's time-format
// presets: `auto` (en-US) and `12-hour` (`5:24 PM`), `24-hour` (`17:24`, `09:05`), `24-hour-utc` (`17:24Z`); real
// frames of OpenRig-launched seats show the 12-hour form. Anything after the time
// (a still-running note, hidden-message or budget notes), a row without `· done`, another locale, a custom
// pattern or the weekday and date of an earlier day is not on this list.
const CLAUDE_COMPLETION_VERBS = ["Baked", "Brewed", "Churned", "Cogitated", "Cooked", "Crunched", "Saut\u00e9ed", "Worked"];
const CLAUDE_SIXTY = "(?:[0-9]|[1-5][0-9])";
const CLAUDE_NONZERO_SIXTY = "(?:[1-9]|[1-5][0-9])";
const CLAUDE_HOURS = "(?:[0-9]|1[0-9]|2[0-3])";
const CLAUDE_NONZERO_HOURS = "(?:[1-9]|1[0-9]|2[0-3])";
const CLAUDE_DURATION = `(?:0\\.0s|${CLAUDE_SIXTY}s|${CLAUDE_NONZERO_SIXTY}m ${CLAUDE_SIXTY}s`
  + `|${CLAUDE_NONZERO_HOURS}h ${CLAUDE_SIXTY}m ${CLAUDE_SIXTY}s|[1-9][0-9]*d ${CLAUDE_HOURS}h ${CLAUDE_SIXTY}m)`;
const CLAUDE_CLOCK = "(?:(?:[1-9]|1[0-2]):[0-5][0-9] [AP]M|(?:[01][0-9]|2[0-3]):[0-5][0-9]Z?)";
const CLAUDE_COMPLETION_ROW = new RegExp(`^✻ (?:${CLAUDE_COMPLETION_VERBS.join("|")}) for ${CLAUDE_DURATION} · done ${CLAUDE_CLOCK}$`);

/** The idle allow-list. Each entry comes from real Claude Code 2.1.296 and Codex 0.160.0 frames
 *  (test/fixtures/input-box, including idle seats OpenRig launched: openrig-seat-*), or, where no frame was captured,
 *  from the Claude Code 2.1.296 bundle, the Codex 0.160.0 source or OpenRig's own launch code, as each entry says; a
 *  frame that matches none of them is not proven idle. */
const SEAT_IDLE_SHAPES: {
  claude: {
    openingRules: { plain: RegExp; named: (sessionName: string) => RegExp };
    footers: Record<"bypassPermissions" | "acceptEdits" | "auto" | "dontAsk" | "plan" | "default", string>;
    boxes: RegExp[];
    notices: string[];
    statusSlot: Record<"finishedTurn" | "freshSession", RowShape>;
  };
  codex: { hints: RegExp[]; above: Record<"finishedTurn" | "freshSession", RowShape> };
} = {
  claude: {
    // The box's opening rule. Plain (the captured frames: a seat started without a name), or carrying this seat's
    // own session name: OpenRig launches every Claude seat with `--name <session>` (claude-code-adapter.ts), which
    // Claude Code draws on the box's top border as `─…─ <name> ─`, as wide as the closing rule (2.1.296 bundle:
    // the prompt-border banner draws the rule, the name padded by one space each side, then one `─`). Real frames
    // of OpenRig seats from earlier Claude Code versions end it with `──` (session-transport.test.ts,
    // fixtures/walk-staged-specimen), so one or two are accepted; real 2.1.296 OpenRig seats (openrig-seat-*) draw
    // one. Any other name, or a truncated one, is unknown.
    openingRules: {
      plain: /^─{10,}$/,
      named: (sessionName: string) => new RegExp(`^─+ ${escapeRegExp(sessionName)} ─{1,2}$`),
    },
    // The footer under an empty box when no turn runs, one per permission posture claudePostureFlag can launch
    // (yolo-mode.ts: --dangerously-skip-permissions, or --permission-mode with any mode Claude Code 2.1.296 offers).
    // Bypass and accept edits are real (openrig-seat-*; bypass also after-enter-15s.J, idle-fresh-suggestion). The
    // others are drawn by the 2.1.296 bundle's footer (the mode's symbol and indicator plus ` on`,
    // ` (shift+tab to cycle)` for every mode but default, then ` · ← for agents` while the box is empty); accept edits
    // also matches a real 2.1.220 capture (claude-warning-footer-readiness.test.ts). OpenRig's statusLine makes the footer drop its hints
    // (`? for shortcuts`, `esc to interrupt`), so these rows are the same whether or not a turn runs: the status
    // slot above the box (`statusSlot` below) is what tells a running turn apart.
    footers: {
      bypassPermissions: "⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents",
      acceptEdits: "⏵⏵ accept edits on (shift+tab to cycle) · ← for agents",
      auto: "⏵⏵ auto mode on (shift+tab to cycle) · ← for agents",
      dontAsk: "⏵⏵ don't ask on (shift+tab to cycle) · ← for agents",
      plan: "⏸ plan mode on (shift+tab to cycle) · ← for agents",
      default: "⏸ manual mode on · ← for agents",
    },
    // No rows list the statusLine between the closing rule and the footer. OpenRig's collector
    // (provisionContextCollector, assets/claude-statusline-context.cjs) prints nothing to stdout, and Claude Code
    // 2.1.296 draws no row for an empty statusLine in the classic renderer OpenRig launches with
    // (CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1), so the footer sits right under the closing rule. A person's own
    // statusLine command (kept by provisionContextCollector) prints rows there that no list can name, so
    // claudeSeatIdle trusts them by position, as findClaudeComposer does since #2703 and composerRegion (the send's box
    // reader) does too, except the rows CLAUDE_NOT_STATUS_LINE_ROW rules out: blank, prompt-, menu- or dialog-shaped
    // rows (#2798). That includes the indicator Claude draws at the right of the first statusLine row.
    // The one row between the box's two rules: empty (after-enter-15s.J), or the Try suggestion (idle-fresh-suggestion).
    boxes: [/^❯$/, /^❯\s+Try "[^"]*"$/],
    // The row just above the opening rule: blank (after-enter-15s.J), the effort row (idle-fresh-suggestion), or a
    // tmux notice (cleared-without-enter.J, staged-short).
    notices: ["", "◐ medium · /effort",
      "tmux detected · scroll with PgUp/PgDn · or add 'set -g mouse on' to ~/.tmux.conf for wheel scroll",
      "tmux focus-events off · add 'set -g focus-events on' to ~/.tmux.conf and reattach for focus tracking"],
    // The status slot, the row above that, read together with the rows above it when it is blank: the first
    // non-blank row at or above the slot must be one of these. With OpenRig's statusLine the footer shows no running
    // signal, so this slot is what tells a running turn apart, and the 2.1.296 bundle says what a running turn leaves
    // there. Its REPL draws the live status row (the spinner) only while
    // `isLoading && (!hasDisplayedStreamingText || tailBlank || …)`: once streamed text with a complete line is on
    // screen it hides the spinner, and draws nothing in its place (the slot component renders only a retry banner,
    // or null), so the last streamed row moves down into the slot. That row is never the completion row: Claude Code
    // draws a message behind a two-cell `●` column (continuation rows two spaces in), the user's echo after `❯ `,
    // tool output indented. But the bundle does not show that the last streamed row is never blank (the streamed
    // markdown is laid out in a column with a one-row gap, and its unfinished last line is hidden), so a blank slot
    // under transcript text is not proof of an idle seat and reads unknown. A blank slot counts only where nothing
    // of a newer turn can be under the row it sits below:
    // - finishedTurn: the completion row at column 0 (CLAUDE_COMPLETION_ROW). In the classic renderer OpenRig
    //   launches Claude with, the box follows the transcript, so an idle seat that has finished a turn shows that
    //   turn's completion row in the slot itself (openrig-seat-*: real OpenRig-launched seats); in the fullscreen
    //   renderer the box is pinned to the bottom and blank rows sit between them (after-enter-15s.J). A newer turn
    //   draws its echo, its status row or its `●` rows under the completion row.
    // - freshSession: the last row of the welcome banner of Claude Code v2.1.296, before any turn (idle-fresh-
    //   suggestion, cleared-without-enter.J).
    // Any other row reads unknown.
    statusSlot: {
      finishedTurn: (lines: string[], at: number) => CLAUDE_COMPLETION_ROW.test(lines[at] ?? ""),
      freshSession: (lines: string[], at: number) => at >= 2 && hasTuiPathPrefix(/^ ▝▝ {3}▝▝ {3}(.*)$/.exec(lines[at]!)?.[1] ?? "")
        && /^▝▜██████▀ {2}\S/.test(lines[at - 1]!) && /^ ▐▛███▛█ {3}Claude Code v2\.1\.296$/.test(lines[at - 2]!),
    },
  },
  codex: {
    // Empty-box hints: 0.160 product-path-idle.J/idle, and the captured 0.167+ completed frames (with or without warnings).
    hints: [/^\? for shortcuts$/, /^\? for shortcuts\s+⚠ \d+ warnings? · f2 to view$/,
      /^← for agents · \? for shortcuts(?:\s+⚠ \d+ warnings? · f2 to view)?$/],
    // The last non-blank row above the empty box: the completion row Codex adds when a turn completes
    // (after-enter-15s.J; its grammar is CODEX_COMPLETION_ROW above), or the greeting under the session header
    // before any turn (idle, product-path-idle.J, cleared-without-enter.J). A running or streaming turn draws rows
    // below either.
    above: {
      finishedTurn: (lines: string[], at: number) => CODEX_COMPLETION_ROW.test(lines[at] ?? ""),
      freshSession: (lines: string[], at: number) => {
        if (!/^ {2}\S/.test(lines[at] ?? "")) return false;
        let i = at - 1;
        while (i >= 0 && !lines[i]!.trim()) i--;
        return i >= 2 && i < at - 1 && /^ {2}permissions: \S/.test(lines[i]!) && hasTuiPathPrefix(/^ {5}(.*)$/.exec(lines[i - 1]!)?.[1] ?? "")
          && /^ {2}>_ OpenAI Codex \(v0\.160\.0\)$/.test(lines[i - 2]!);
      },
    },
  },
};

function claudeSeatIdle(lines: string[], sessionName?: string): boolean {
  const idle = SEAT_IDLE_SHAPES.claude;
  let footer = lines.length - 1;
  while (footer >= 0 && !lines[footer]!.trim()) footer--;
  if (footer < 0 || !Object.values(idle.footers).includes(lines[footer]!.trim())) return false;
  // The closing rule is the first rule above the footer. The rows between them are a statusLine's (#2798), trusted
  // by position, as findClaudeComposer trusts them (#2703): the frame above must check out below, and none of them
  // may be a row a statusLine does not print or a menu could draw (CLAUDE_NOT_STATUS_LINE_ROW, which composerRegion
  // shares). A rule drawn below the box (a second box opened under it, or a statusLine that prints one) is taken as the
  // closing rule, so the frame check fails there and the seat reads unknown.
  let closing = footer - 1;
  while (closing >= 0 && !rule(lines[closing]!)) closing--;
  if (closing < 4 || lines.slice(closing + 1, footer).some((row) => CLAUDE_NOT_STATUS_LINE_ROW.test(row))) return false;
  const width = (row: string) => [...row].length;
  const plainRule = (row: string) => idle.openingRules.plain.test(row);
  const openingRule = (row: string) => plainRule(row)
    || (!!sessionName && idle.openingRules.named(sessionName).test(row) && width(row) === width(lines[closing]!));
  return plainRule(lines[closing]!)
    && idle.boxes.some((box) => box.test(lines[closing - 1]!)) && openingRule(lines[closing - 2]!)
    && idle.notices.includes(lines[closing - 3]!.trim()) && claudeStatusSlotIdle(lines, closing - 4);
}

/** The status slot (see SEAT_IDLE_SHAPES.claude.statusSlot): its own row, or, when it is blank, the first non-blank
 *  row above it. */
function claudeStatusSlotIdle(lines: string[], slot: number): boolean {
  let at = slot;
  while (at >= 0 && !lines[at]!.trim()) at--;
  return at >= 0 && Object.values(SEAT_IDLE_SHAPES.claude.statusSlot).some((shape) => shape(lines, at));
}

function codexSeatIdle(pane: string): boolean {
  const box = codexInputBox(pane);
  if (box === null || box.text) return false;
  const lines = box.lines.map((row) => row.trimEnd());
  let hint = lines.length - 1;
  while (hint >= 0 && !lines[hint]!.trim()) hint--;
  if (!SEAT_IDLE_SHAPES.codex.hints.some((row) => row.test(lines[hint]!.trim()))) return false;
  let above = box.frameAt - 1;
  while (above >= 0 && !lines[above]!.trim()) above--;
  return Object.values(SEAT_IDLE_SHAPES.codex.above).some((shape) => shape(lines, above));
}

// The client versions the idle layouts and box readers were recorded from, and the rows in which each client names
// the version it runs: Claude Code's welcome banner (`Claude Code v2.1.296`), Codex's session header
// (`>_ OpenAI Codex (v0.160.0)`) and its update notice, whose first version is the running one
// (`Update available! 0.160.0 -> 0.162.1`). These are only what the frames show; nothing here discovers a version. A frame where one of them names another version is not read as these
// layouts. Most frames name no version (the banner and header scroll away), and then a matching layout is evidence
// about the layout only, not proof of the client version: another version that draws the same rows reads the same.
// Codex 0.167.1 and 0.167.2 count as 0.167.0: they changed no TUI code from it (openai/codex
// rust-v0.167.0...rust-v0.167.2). A later patch, a prerelease or a later minor is another version until it's checked.
// Codex 0.177.3 is checked by real Windows frames of its ruled box (test/fixtures/input-box/codex-0.177.3).
const RECORDED_CLIENT_VERSIONS: Record<"claude-code" | "codex", RegExp> = {
  "claude-code": /^2\.1\.296$/,
  codex: /^(?:0\.160\.0|0\.167\.[0-2]|0\.177\.3)$/,
};
const VISIBLE_CLIENT_VERSION: Record<"claude-code" | "codex", RegExp[]> = {
  "claude-code": [/Claude Code v(\d[\w.+-]*)/g],
  codex: [/OpenAI Codex \(v(\d[\w.+-]*)\)/g, /Update available! (\d[\w.+-]*) -> /g],
};

/** The client versions a frame visibly names, other than the recorded ones (see RECORDED_CLIENT_VERSIONS). */
function otherClientVersions(pane: string, runtime: "claude-code" | "codex"): string[] {
  return VISIBLE_CLIENT_VERSION[runtime].flatMap((pattern) => [...pane.matchAll(pattern)].map((match) => match[1]!))
    .filter((version) => !RECORDED_CLIENT_VERSIONS[runtime].test(version));
}

/** Whether a frame visibly names a client version other than the recorded ones (see RECORDED_CLIENT_VERSIONS). */
export function namesAnotherClientVersion(pane: string, runtime: "claude-code" | "codex"): boolean {
  return otherClientVersions(pane, runtime).length > 0;
}

/** The seat before the paste (see SeatReading), read from the capture the transport already takes before it.
 *  `sessionName` is the seat's own session name, which a Claude Code seat launched by OpenRig draws on its box.
 *  A frame that names another client version is `unknown`. */
export function readSeatBeforePaste(pane: string | null, runtime: "claude-code" | "codex", sessionName?: string): SeatReading {
  if (!pane?.trim()) return "unknown";
  const lines = pane.split("\n").map((row) => row.trimEnd());
  if (lines.some((row) => SEAT_NOT_IDLE_ROWS[runtime].some((pattern) => pattern.test(row.trim())))) return "not-idle";
  if (namesAnotherClientVersion(pane, runtime)) return "unknown";
  return (runtime === "codex" ? codexSeatIdle(pane) : claudeSeatIdle(lines, sessionName)) ? "idle" : "unknown";
}

/** What a Claude Code or Codex input box shows, read from the input box only (never the transcript). Labels and
 *  placeholders (Claude's queued label and Try suggestion, collapsed pastes, Codex's empty-box placeholder) are
 *  checked before the sent text, so none of them can read as `exact`. The sent text is `exact` only with its word
 *  boundaries kept, and `ambiguous` where the box's row breaks leave them uncertain (boxHoldsText). A frame that
 *  names another client version reads `unrecognized` (RECORDED_CLIENT_VERSIONS).
 *
 *  An empty box also reads `queued` where the frames say the message may wait behind a turn: Codex's
 *  pending-input rows above the box, rows between Codex's running-turn status row and the box, or
 *  `beforeEnter` (the frame read just before Enter) showing a running turn (Codex's status row, or
 *  `claudeTurnRunning`). These readings decide the verdict: verified needs `empty` after Enter. For a seat that
 *  was not idle before the paste they only say why the send is unconfirmed (readSeatBeforePaste already rules it
 *  out), but for a seat that was idle they are the only check that rejects a message queued behind a turn that
 *  started after the pre-paste capture and shows in the frame read before Enter.
 *  Used only to report a send with transport.verify_input_box on. */
export function readInputBox(pane: string | null, runtime: "claude-code" | "codex", text: string, beforeEnter?: string | null): InputBoxReading {
  if (!pane?.trim()) return "unavailable";
  if (namesAnotherClientVersion(pane, runtime)) return "unrecognized";
  if (runtime === "codex") {
    const box = codexInputBox(pane);
    if (box === null) return "unrecognized";
    if (!box.text) {
      const before = beforeEnter ? codexInputBox(beforeEnter) : null;
      const status = codexTurnStatusAt(box);
      const rowsBehindTurn = status >= 0 && box.lines.slice(status + 1, box.frameAt).some((row) => row.trim());
      const pendingInput = box.lines.slice(0, box.frameAt).some((row) => CODEX_PENDING_INPUT_ROW.test(row.trim()));
      return pendingInput || rowsBehindTurn || (before !== null && codexTurnStatusAt(before) >= 0) ? "queued" : "empty";
    }
    if (CODEX_COLLAPSED_PASTE.test(box.text)) return "hidden";
    return boxHoldsText(box.rows, text);
  }
  const { body, markerLine, closingRuleLine } = composerRegion(pane, runtime);
  if (body === null) return "unrecognized";
  if (!body) return beforeEnter && claudeTurnRunning(beforeEnter) ? "queued" : "empty";
  if (body === QUEUED_PLACEHOLDER) return "queued";
  if (COLLAPSED_PASTE.test(body)) return "hidden";
  if (CLAUDE_TRY_SUGGESTION.test(body)) return "other";
  // composerRegion's body has every space removed (the startup guard's matcher, unchanged); identity reads the rows.
  return boxHoldsText(stripBoxGlyph(pane.split("\n").slice(markerLine! - 1, closingRuleLine! - 1)), text);
}

export interface SendOpts {
  /** This send is a wake OpenRig decided on its own (a notice, a compaction prompt, a held-sender notice): it is asked of
   *  the one wake decision and recorded as an attempt with its result (wake-gate.ts). The queue's and the watchdog's
   *  wakes are recorded where they decide, so they don't set it. */
  wake?: Omit<import("./wake-gate.js").WakeAsk, "sessionName" | "route">;
  /** Told the attempt id the transport's delivery evidence carries for this send, so a wake attempt can name it. */
  onDeliveryEvidence?: (attemptId: string) => void;
  /** Internal dedicated native wake, never accepted by the transport HTTP route. */
  nativeWake?: true;
  expectedIdentity?: ExpectedConversation;
  /** Deliver this request now, without retaining it or retrying its input later. */
  deliverNowOrNotAtAll?: boolean;
  /** Null means a retained activity condition exists but could not be read. */
  expectedActivity?: ExpectedActivity | null;
  checkExpectedActivity?: (generation: string) => void;
  /** Internal: activity claims owned by this attempt, including whether each row was already held before admission.
   *  Never accepted from the public transport route. */
  activityDeliveryClaims?: ReadonlyMap<string, "retained" | "other">;
  deliveryStateAtAdmission?: ReadonlyMap<string, "pending" | "retained" | "sending">;
  /** Internal: the message a caller's delivery ID names, without the envelope a relayed send wraps it in (its `exactText`).
   *  A retry's re-stamped envelope is then the same input; changed text, sender, recipient or conversation still conflicts. */
  identityText?: string;
  /** Internal: this send's caller delivery ID is claimed, so a repeat under it is answered and never typed again. */
  deliveryClaimed?: boolean;
  /** Internal: a message the seat's hook bridge couldn't deliver, typed under its own outbox id (sent as its committed
   *  id) with the admission it was queued with, taken back from the bridge under the seat's lease. Never accepted from the
   *  public transport route. */
  hookBridgeFallback?: { nodeId: string; reason: string; admission: AdmissionInput | null;
    /** Told the attempt's result while the seat's lease is still held: the fallback puts its row back there, so nothing
     *  queued behind it is claimed first. */
    whileLeased?: (result: SendResult) => void };
  /** Internal, evidence only: told why the seat's hook bridge couldn't take this send when it goes to typed delivery
   *  instead, so the send's delivery record can say so. It asks nothing of the write. */
  onHookBridgeUnavailable?: (reason: string) => void;
  /** Internal: this caller can't yet represent a message queued for the seat's hook bridge (the watchdog's receipts
   *  and accounting read only typed outcomes), so its send is typed. */
  noHookBridge?: true;
  /** Internal: an explicit queue notification (a resolve's), which passes a rig's delivery drain as on the typed path;
   *  the hook bridge then queues it as a direct send, not an automatic one. */
  drainExempt?: true;
  /** Internal provenance derived by the transport route. */
  identityProvenance?: string;
  /** Internal: with identityProvenance principal:v1, the MCP adapter's caller (the route's resolveRecordedIdentity). */
  identityPrincipal?: string;
  /** Internal wake provenance, never accepted from the public transport route. */
  queueWake?: boolean;
  /** Internal: this send is OpenRig's own (a watchdog, a scheduler wake, a notice, the compaction enforcer). Never accepted
   *  from HTTP send options. It marks the send's source for the seat's interruption level and changes nothing else. */
  openrigNotice?: true;
  /** Marked urgent, and by whom (the authenticated sender, or the queue item's source). A seat's interruption level lets an
   *  urgent message type; it's shown on delivery. */
  urgent?: { by: string };
  /** Recheck committed wake members under the seat lease against the current admission decision. False sends nothing. */
  recheckMembers?: (holds: (input: AdmissionInput) => boolean, held: boolean) => { text: string; outboxIds: string[] } | false;
  notificationCurrent?: () => boolean;
  /** Internal observation of a completed input effect; never a permission callback. A paste reports the exact text it
   *  wrote, for delivery evidence. */
  onInputEffect?: (phase: "pasted" | "submitted", written?: { text: string }) => void;
  /** Internal managed lifecycle prerequisite; never accepted from HTTP send options. */
  beforeWrite?: () => void;
  /** Internal: an automatic retry of a message that's already held. Read under the delivery lease, before any input path
   *  is chosen, so a mode change, drain or restore that took effect while it waited is seen; false writes nothing and
   *  returns HELD_RETRY_NOT_ADMITTED, so the message stays held. Never accepted from HTTP send options. */
  retryAdmission?: () => boolean;
  /** Internal, with retryAdmission: a kept message's retry also reads, under the delivery lease, that its seat's pane is
   *  still live (a stop can finish while the send waits for the lease). False writes nothing and returns
   *  HELD_RETRY_NOT_ADMITTED, as retryAdmission does. Never accepted from HTTP send options. */
  retryAdmissionAsync?: () => Promise<boolean>;
  /** Explicit internal composer-preservation request. Managed compaction instead uses ordinary draft-delivery defaults.
   *  `"typed"` (#2575) holds only a box that reads typed or typed-with-suggestion; any other reading that isn't empty is
   *  pasted over and named in `pastedOverInputBox`, never called empty. */
  preserveInput?: true | "typed";
  /** A managed idle wait follows the ordinary draft-delivery setting; menus and running work still wait/refuse. */
  allowDraftWhileIdle?: true;
  /** Internal: this send retries a message or queue wake held for a person's draft (the transport sets it from the held
   *  entry's PERSON_DRAFT_HELD_TAG and receipt). It's typed only into an input box that reads empty. Never from HTTP. */
  keepsPersonDraft?: PersonDraftHold;
  /** Internal owed-restore fallback after bounded unknown polls; running work and prompts still wait/refuse. */
  allowUnknownWhileIdle?: true;
  /** The caller's request. Aborted while the send still waits, before any input starts, the send ends with
   *  `caller_cancelled` and never writes, then or later. Once input may have started it is ignored: the result stays
   *  attempted or written. Queue wakes and committed outbox deliveries have no caller and ignore it. */
  signal?: AbortSignal;
  /** Optional reference for a manually held record; never deduplicates an explicit input request. */
  deliveryId?: string;
  auditPointer?: string;
  /** Internal queue seam: already committed original members, never client-supplied. */
  committedOutboxIds?: string[];
  verify?: boolean;
  force?: boolean;
  waitForIdleMs?: number;
  /** Internal #1084 seam: a lease-free idle wait already completed in send()
   *  before the serial lease; sendUnguarded consumes this evidence instead of
   *  waiting again, then re-checks readiness just before typing. Never
   *  client-supplied. */
  preWaitedIdle?: { activity: AgentActivity; waitedMs: number; attempts: number; deadlineAt: number };
  /** Internal #1084 seam: the delivery-guard target bound before the
   *  lease-free wait; the leased send refuses with guard_target_changed when
   *  the seat changed hands meanwhile. Never client-supplied. */
  preWaitBound?: GuardTarget;
  /** Internal, with `waitForIdleMs`: decide idle from a live pane read only. A runtime hook can't
   *  authorize the send (a hook saying the seat waits on a person still refuses). For a caller whose
   *  latest hook may predate the state that matters, such as a post-compact drain whose newest hook
   *  can be the Stop from before /compact. */
  readinessFromPaneOnly?: boolean;
  /** Internal, for the managed compaction's post-compaction turn boundary only. The rows above the input box are then
   *  indented compaction output, so the pane classifier can't see the status head; a complete, framed, empty Claude box
   *  with its mode footer and no live status reads idle for this send. Every other send keeps unknown as never idle. */
  postCompactTurnBoundary?: boolean;
  // OPR.0.4.1.10 — interactive-prompt / permission guard.
  // `dangerouslyInteract` is the ONLY override of the prompt/permission guard (force does NOT bypass
  // it). It requires `reason` and writes an auditable `transport.prompt_override` record before the
  // send. `actorSession` is the caller identity recorded in that audit. (`--raw` is purely a CLI-side
  // envelope concern — the daemon guard behaves identically for raw and wrapped text.)
  dangerouslyInteract?: boolean;
  /** Explicit per-send choice: no input inspection or clearing. Only with dangerouslyInteract. */
  typeWithoutChecking?: boolean;
  reason?: string;
  actorSession?: string | null;
  // GHOST-STAGE (h): the envelope's compose stamp (ISO), threaded to send() so the WRITE-moment
  // delivered-latency calc can measure how long the message waited. Absent ⇒ no delivered segment.
  stampISO?: string;
  // Mechanics-gate fix (desk ruling d9b3989a): press Enter WITHOUT typing — the single submit
  // retry for text that was pasted but never accepted by the target TUI. Safe by construction:
  // requires `expectedStagedText`, and the pane must actually contain it before the Enter lands —
  // a bare Enter at anything else (e.g. a permission prompt) is refused as staged_mismatch. The
  // caller's `text` argument must be empty in this mode.
  submitOnly?: boolean;
  expectedStagedText?: string;
  /** Internal startup caller needs a bounded view of an expanded multiline composer. */
  submitOnlyCaptureLines?: 50 | 200;
  /** Internal startup only: require complete visible composer identity before Enter. */
  requireFullStagedText?: boolean;
  /** Internal startup only, with requireFullStagedText: a composer holding only Claude's collapsed paste label also counts,
   *  when the caller has just pasted into a fresh seat with nothing typed since (startupLonePasteLabel). */
  acceptLonePasteLabel?: boolean;
  /** Internal, synchronous diagnostics sink. Exceptions never affect transport. */
  onStartupMismatch?: (evidence: StartupSubmissionEvidence) => void;
  /** Round-2 (r2 HIGH-1): the walked piece's own line count — placeholder identity. A large paste
   *  renders as "[Pasted text #N +X lines]"; X must match this count for the placeholder to count
   *  as evidence of THIS piece. */
  expectedStagedLineCount?: number;
  /** The text without the From/To envelope. When set and the recipient is a terminal seat
   *  (`runtime: terminal`), send() types this instead of `text`, so the shell never runs the
   *  envelope lines. Agent recipients keep `text`. */
  exactText?: string;
  /** Internal: send() is typing `exactText` to a terminal seat, so its bytes stay exactly as given: no urgent line, which
   *  the shell would run. An urgent mark still admits the input and stays in the result. Never accepted from HTTP. */
  typedExactly?: true;
}

/** OpenRig's own delivery-evidence observers, added to a send whose caller watches no input effect. They only record
 *  what a typed write did; they ask nothing of the write, so they don't make a send ineligible for the hook bridge. */
const evidenceOnlyObservers = new WeakSet<NonNullable<SendOpts["onInputEffect"]>>();

/** Whether the seat's hook bridge may take this send in place of typing it. Only a plain message: the bridge hands text
 *  to the model at a turn boundary, so it can't run what is checked or done at the moment of writing (a write-time
 *  check, an input-effect callback, staged or exact text, an idle or draft rule), it can't hold a send to an original
 *  conversation, and Claude runs a slash command only from typed input. Those, and a caller that can't represent a
 *  queued message, are typed as today. */
function bridgeable(text: string, opts?: SendOpts): boolean {
  if (!opts) return !/^\s*\/[A-Za-z]/.test(text);
  return !opts.hookBridgeFallback && !opts.noHookBridge && !opts.expectedIdentity && !opts.deliverNowOrNotAtAll && !opts.submitOnly && !opts.dangerouslyInteract
    && !opts.beforeWrite && (!opts.onInputEffect || evidenceOnlyObservers.has(opts.onInputEffect)) && !opts.postCompactTurnBoundary && !opts.readinessFromPaneOnly && !opts.preserveInput
    && !opts.allowDraftWhileIdle && !opts.allowUnknownWhileIdle && !opts.typeWithoutChecking && opts.exactText === undefined && !opts.typedExactly
    && opts.expectedStagedText === undefined && !opts.requireFullStagedText && !opts.onStartupMismatch
    && !/^\s*\/[A-Za-z]/.test(text);
}

const CALLER_CANCELLED = "caller_cancelled";

/** The readiness reason's tail when only the retained hook says the seat waits on a person: the pane shows no prompt it
 *  recognizes. */
const LATEST_HOOK_ONLY = "latest hook, pane unrecognized";

/** What to do when the refusal rests only on a retained hook (a Claude waiting hook, or a Codex permission request the pane
 *  can't confirm): a prompt declined or answered with no hook after it reads that way until someone who saw it end says so. */
function clearAttentionHint(sessionName: string, reason: string): string {
  return reason.endsWith(LATEST_HOOK_ONLY) || reason === "permission_request_unverified"
    ? ` Look first: rig capture ${sessionName}. If that prompt is gone (declined or answered), clear it: rig seat clear-attention ${sessionName} --reason "<what you saw>".`
    : "";
}

/** The way past a refused prompt. A program's own /model picker is closed, not driven: text typed there picks a model. */
function promptRoute(sessionName: string, prompt: Pick<AgentActivity, "reason" | "evidence">): string {
  return prompt.reason === "selection_prompt" && isModelPickerHeader(prompt.evidence)
    ? ` A model picker is open (${prompt.evidence}): close it (Esc) in that pane, then send again.`
    : ` To deliberately drive the prompt: rig send ${sessionName} "<text>" --dangerously-interact --reason "<why>".`;
}

/** The caller's cancellation signal, or none for sends no caller owns (queue wakes, committed outbox deliveries). */
function callerSignal(opts?: SendOpts): AbortSignal | undefined {
  return opts?.queueWake || opts?.committedOutboxIds ? undefined : opts?.signal;
}

/** A slash command for the agent's own harness (`/compact`, `/openrig-compact <id>`), not a message that starts with a
 *  path. */
const SLASH_COMMAND = /^\/[A-Za-z][\w:-]*(?:\s|$)/;

/** A send ended before any input because the seat's tmux server doesn't answer (a quick check confirmed it): reported
 *  not delivered at once, instead of after each later call waits out its own deadline and the caller has given up. */
function notAnsweringResult(sessionName: string, silent: { since: string; cause: string }): SendResult {
  return { ok: false, sessionName, sent: false, inputPhase: "not_reached", reason: "tmux_unavailable",
    error: `The tmux server for '${sessionName}' is not answering (no answer since ${silent.since}: ${silent.cause}). `
      + `Nothing was typed into '${sessionName}'. Send it again once the server answers; queued work waits for it.` };
}

function heldRetryNotAdmitted(sessionName: string): SendResult {
  return { ok: false, sessionName, sent: false, inputPhase: "not_reached", reason: HELD_RETRY_NOT_ADMITTED,
    error: `The held message's retry is no longer admitted (delivery mode, drain or restore changed while it waited). Nothing was typed into '${sessionName}'; the message stays held.` };
}

function callerCancelled(sessionName: string): SendResult {
  return { ok: false, sessionName, sent: false, inputPhase: "not_reached", reason: CALLER_CANCELLED,
    error: `The request was cancelled before any input started. Nothing was typed into '${sessionName}', and nothing will be.` };
}

// OPR.0.4.3.30 — options for the fan-out path (`broadcast()`). Superset of SendOpts.
// `envelopeSender`, when set, makes the fan-out wrap EACH recipient's text in its own
// From/To pane envelope (byte-identical to single-send CLI wrapping via wrapPaneEnvelope),
// so a multi/pod/rig `rig send` gives each seat its own `To:` header. Absent for
// `rig broadcast` (raw-to-all, unchanged) and for the CLI --raw / --dangerously-interact paths.
export interface BroadcastOpts extends SendOpts {
  envelopeSender?: string;
  // stampISO (ruling 03c35295: the transport ISO stamp, computed ONCE at send-time, injectable for
  // deterministic tests) now lives on the base SendOpts — (h) send() reads it for delivered-latency.
}

/** Transient caller-only evidence. Never put these rows in receipts, events or held messages. */
export interface ExistingInput {
  target: GuardTarget;
  classification: "typed_or_pasted" | "suggestion_only" | "empty" | "unreadable" | "not_checked";
  rows: string[];
  suggestionRows: string[];
  cursor: ComposerSnapshot["cursor"] | null;
  fullContentsVisible: boolean;
  reason?: string;
  cleared: false;
}

type OverrideInputAudit = { classification: ExistingInput["classification"]; visibleRows: number; suggestionRows: number; choice: "inspect" | "type_without_checking"; outcome: "stopped" | "proceed"; clearAttempted: false };

export interface SendResult {
  runnerReceipt?: import("./outbox-handler.js").RunnerReceipt;
  /** #2429: this delivery first submitted a paste OpenRig had left unsubmitted in the seat's input. */
  ownPasteSubmitted?: true;
  /** The draft-aware guard withheld this paste's Enter: its facts (never its text), kept in the delivery receipt. */
  withheldPaste?: import("./seat-delivery-guard.js").WithheldPaste;
  /** This send met a draft OpenRig identified as a person's (PersonDraft) and kept out of it: nothing was typed into it
   *  (`sent: false`), or, when the person started typing during this send, its Enter was held back (`sent: true`). */
  personDraft?: PersonDraft;
  /** A retry of a person-draft hold found the seat's input box still not empty, and kept the message held (sent: false). */
  personDraftHold?: PersonDraftHold;
  /** #14, a typed message to a Claude seat: `reported` when Claude reported taking it (after one more Enter on OpenRig's
   *  own text, if its first was lost; `warning` says so), `unconfirmed` when that isn't established (`warning` says why,
   *  and whether the text is still in the input box). `reported` comes with `verified: true`, except on a `verify` send
   *  under transport.verify_input_box, whose own rule decides. Absent where the seat's hooks aren't known to report,
   *  unless OpenRig's own text was still in the input box after the retries (then `unconfirmed`). */
  submission?: "reported" | "unconfirmed";
  checkedIdentity?: ExpectedConversation;
  identityContract?: 1;
  existingInput?: ExistingInput;
  ok: boolean;
  sessionName: string;
  /** Present when the send was marked urgent: who marked it. */
  urgent?: { by: string };
  verified?: boolean;
  /** Audited prompt answer: consumers must never automatically retry Enter.
   * Neither value establishes model consumption. Absent for ordinary sends. */
  promptInteraction?: "enter-sent" | "unverified";
  /**
   * OPR.99.0.6.3 — honest delivery-outcome vocabulary (additive; `verified`
   * keeps its exact semantics for existing parsers). Three distinguishable
   * states, mirroring the restore honest-outcome style:
   * - `delivered`: text + Enter landed AND the post-send capture re-confirmed
   *   the snippet (the strong positive; was `Verified: yes`).
   * - `rendered-unconfirmed`: text + Enter BOTH succeeded (the message landed)
   *   but the post-send capture raced a TUI redraw and could not re-confirm
   *   the snippet. Landed-but-unconfirmable, NOT a failure — confirm with
   *   `rig capture` if it matters. (Was collapsed into `Verified: no`.)
   *   For a prompt answer, `promptInteraction: "unverified"` means input was
   *   sent without added Enter; the prompt may already have consumed it.
   * - `failed`: the transport itself failed (paste or Enter did not land) —
   *   set on the send_failed / submit_failed returns for vocabulary symmetry;
   *   their `ok:false` + HTTP mapping is unchanged.
   */
  /** "bridged": queued for the seat's hook bridge, delivered into its context at its next turn boundary (slice 13). */
  outcome?: "delivered" | "rendered-unconfirmed" | "failed" | "retained" | "bridged";
  outboxIds?: string[];
  delivery?: GuardedDeliverySummary;
  warning?: string;
  error?: string;
  reason?: string;
  /** Set on the submit-only (bare Enter) mode's success — no text was typed. */
  submitOnly?: boolean;
  activity?: AgentActivity;
  waitedMs?: number;
  attempts?: number;
  sent?: boolean;
  /** The recipient is a terminal seat, so `exactText` was typed without the From/To envelope. */
  envelopeOmitted?: true;
  /** Context, not a status: the seat was in a managed compaction or restore OpenRig had recorded when this send ran. The
   *  send's own result (ok, outcome, error) is unchanged by it, and it never says the restore finished. */
  managedCompaction?: { stage: string; observed: "before_send" | "after_send"; notice: string };
  /** Context, not a status: when this send started, OpenRig held a current usage-limit reading for the seat with its
   *  stated reset (#3508's reader), and the send's text reached the seat's input or may have (submitted, written without
   *  Enter, or uncertain). The agent isn't expected to read it before the reset. The send's own result, uncertain
   *  delivery included, is unchanged by it, and a send that wrote nothing gets none. */
  usageLimit?: { asOf: string; resetsAt: string; notice: string };
  /** Context, not a status: when this send started, the seat's main session had a permission or elicitation request,
   *  made after its latest activity report, that OpenRig hadn't seen settled. It never says a dialog is open (a hook or
   *  host can decide one with nothing shown), and the send's own result is unchanged by it. */
  inputRequest?: { observedAt: string; notice: string };
  /** How far the send got toward the seat's input, where that is positively known:
   *  `not_reached` — an idle wait refused the send before any write was attempted;
   *  `attempted` — the text write was issued and reported a failure (it may still have landed);
   *  `written` — the text was written and the send stopped before or at Enter (it may sit in the input box). */
  inputPhase?: "not_reached" | "attempted" | "written";
  activityCondition?: ActivityCondition;
  /** Typed refusal caught before any attempted/written input; never inferred from error text. */
  noInputCode?: "retained_quota_full" | "terminal_seat";
  /** A `preserveInput: "typed"` send went ahead over an input box it couldn't read as empty: this was the reading. */
  pastedOverInputBox?: InputBoxAnnotation["status"];
  /** A `preserveInput` hold: the input box reading it held on. */
  heldInputBox?: InputBoxAnnotation["status"];
  /** The existing preserve-input reading, without the draft or suggestion text. No extra capture. */
  heldInputBoxReading?: Pick<InputBoxAnnotation, "status" | "confidence" | "evidence" | "cursor">;
  inputReadFailure?: InputReadDiagnostic;
}

/** One reading of a Claude Code or Codex input box: `exact` (the sent text, word boundaries kept), `ambiguous`
 *  (the sent text, but a row break in the box may fall inside a word, so its word boundaries cannot be told),
 *  `empty`, `queued` (Claude's queued-messages label, or an empty box while a turn was running, so the message may
 *  wait behind it), `hidden` (a collapsed paste label), `other` (any other text), `unrecognized` (no recognized
 *  input box, or a frame that names another client version) or `unavailable` (no capture, or none in time). */
export type InputBoxReading = "exact" | "ambiguous" | "empty" | "queued" | "hidden" | "other" | "unrecognized" | "unavailable";

/** With transport.verify_input_box on: what the seat showed before the paste, and what a Claude Code or Codex
 *  input box showed before and after Enter. It decides the send's verdict: `verified` is true only for a seat
 *  proven idle before the paste, then exact, then empty, on the same pane process (`#{pane_pid}`, the pane's root
 *  process); that means the box was cleared after holding the text, normally by our Enter, never that the model
 *  read it. `sameProcess` compares the pane's root process (usually a shell) and the seat's binding: an agent
 *  restarted under the same shell is not caught by it, and the same pane and binding are not proof of the same
 *  native conversation. An audited prompt answer reads no box, so it reads unconfirmed. */
interface InputBoxEvidence {
  seat: SeatReading;
  before: InputBoxReading;
  after: InputBoxReading;
  sameProcess: boolean;
}

export interface CaptureResult {
  ok: boolean;
  sessionName: string;
  content?: string;
  lines?: number;
  error?: string;
  reason?: string;
  /** Claude Code and Codex seats, when the caller asked: what the live input box holds, and which part is likely a
   *  harness suggestion. */
  inputBox?: InputBoxAnnotation;
  /** When the caller asked: the captured screen is at a prompt in a pane smaller than 80x24, which may cut it off. */
  promptPane?: { width: number; height: number; hint: string };
  /** When the caller asked to read at a readable size: the size it asked for and what letting the window go did, or
   *  why the window wasn't resized. */
  readable?: { resized: true; width: number; height: number; release: PinRelease; sizeBack?: string } | { resized: false; reason: string };
}

export interface BroadcastResult {
  pendingNative?: number;
  indeterminateNative?: number;
  total: number;
  sent: number;
  retained?: number;
  failed: number;
  results: SendResult[];
}

export interface TransportReadinessChecker {
  checkReady?(binding: NodeBinding, options?: ReadinessOptions): Promise<ReadinessResult>;
  prepareInput?(sessionName: string, text: string): PreparedInput;
}

interface SessionTransportDeps {
  /** Whether a Claude dialog owns the seat's input now, by the seat's own current-process report
   *  (SeatActivityService.claudeDialogOwnsInput). Only its positive answer holds a send; absent or false changes nothing. */
  claudeDialogOwnsInput?: (nodeId: string, sessionName: string) => boolean | Promise<boolean>;
  runnerChannel?: RunnerChannel;
  contextUsageStore?: ContextUsageStore;
  db: Database.Database;
  rigRepo: RigRepository;
  sessionRegistry: SessionRegistry;
  tmuxAdapter: TmuxAdapter;
  agentActivityStore?: AgentActivityStore;
  // Picker overrides and native OMP navigation keys require a working audit sink.
  eventBus?: EventBus;
  /** Slice 13: an opted-in Claude seat's hook bridge. Absent, every seat gets typed delivery as before. */
  hookBridge?: HookBridge;
  now?: () => Date;
  /** Milliseconds for send, idle-wait and capture-read budgets. Defaults to the monotonic clock: a wall-clock step must
   *  not end a wait early or stretch it. Times that are shown or stored use `now`. */
  monotonicNow?: () => number;
  sleep?: (ms: number) => Promise<void>;
  waitForIdlePollMs?: number;
  // OPR.0.4.1.10 — send-readiness freshness override (default SEND_READINESS_FRESHNESS_MS). Test seam.
  sendReadinessFreshnessMs?: number;
  slowOpRecorder?: SlowOperationInstrumentation;
  activityEndpointFile?: () => { baseUrl: string; token: string } | null;
  /** S01/S02 P2: optional read-only capture observer. Absent by default (no activation). */
  captureObserver?: CaptureObserverSink;
  listProcesses?: NativeProcessLister;
  runtimeAdapters?: Record<string, TransportReadinessChecker>;
  /** transport.verify_input_box, read per verified Claude Code or Codex send. Absent means off. */
  verifyInputBox?: () => boolean;
  /** Whether transport.draft_delivery lets this send through a person's draft, read on every ordinary Claude Code or Codex
   *  send (and on any send that meets a recognised draft). The daemon wires draftDeliveryAllows (deliver by default); a
   *  transport built without it keeps refusing. */
  deliverOverDraft?: () => boolean;
}

interface SessionRow { node_id: string; session_name: string; }
interface NodeRow { rig_id: string; logical_id: string; }
interface SessionMetaRow { community_harness: string | null; runtime: string | null; attachment_type: string | null; node_id: string | null; binding_session: string | null; pane: string | null; occupant: string | null; resume_token: string | null;
  resume_provenance: string | null; resume_rotated_from: string | null; resume_rotated_process: string | null; resume_launch_process: string | null; }
interface ResolvedTarget { sessionName: string; rigName: string; nodeLogicalId: string; }
interface AbsenceProbeTarget { session_id: string; node_id: string; session_name: string; tmux_pane: string | null; }
interface SessionReconciliationSnapshot {
  node_id: string;
  rig_id: string;
  session_id: string;
  session_name: string;
  runtime: string;
  cwd: string | null;
  startup_status: string;
  session_status: string;
  startup_completed_at: string | null;
  resume_type: string | null;
  resume_token: string | null;
  resume_provenance: string | null;
  resume_rotated_from: string | null;
  resume_rotated_process: string | null;
  resume_launch_process: string | null;
  binding_session: string | null;
  binding_window: string | null;
  binding_pane: string | null;
  binding_updated_at: string | null;
  occupant_generation: string | null;
  latest_session_id: string;
  startup_event_seq: number | null;
}

/** #14: OpenRig's own text left unsubmitted in a seat's input box: what was pasted, when, and for which occupant. */
type OwnLeftover = { occupant: string | null; text: string; pastedAt: number;
  /** Not settled: the paste's own write was unconfirmed (its tmux call didn't answer), or its Enter failed or was never
   *  sent, so whether the text sits in the box unsubmitted is read by the next send before it types. */
  unsettled?: true };
const ownLeftoverStores = new WeakMap<Database.Database, Map<string, OwnLeftover>>();
/** The #14 records for every transport on this database, by node. */
function ownLeftoversOf(db: Database.Database): Map<string, OwnLeftover> {
  let store = ownLeftoverStores.get(db);
  if (!store) { store = new Map(); ownLeftoverStores.set(db, store); }
  return store;
}

export class SessionTransport {
  private readonly runnerChannel?: RunnerChannel;
  private readonly claudeDialogOwnsInput?: (nodeId: string, sessionName: string) => boolean | Promise<boolean>;
  private contextUsageStore?: ContextUsageStore;
  readonly db: Database.Database;
  readonly guardedDelivery?: DraftAwareDelivery;
  private rigRepo: RigRepository;
  private sessionRegistry: SessionRegistry;
  private tmuxAdapter: TmuxAdapter;
  private agentActivityStore?: AgentActivityStore;
  private eventBus?: EventBus;
  private hookBridge?: HookBridge;
  private queueWakeApplicable?: (entries: readonly QueueWakeFacts[]) => boolean;
  /** Whether a draft-held retry the hook bridge hands back to typing may still go: no drain or pending restore stops it
   *  (QueueRepository's draftHeldPaused). A mode change doesn't hold it. */
  private heldRetryAdmission?: (sessionName: string) => boolean;
  private hookBridgeSweep: Promise<Array<{ outboxId: string; result: SendResult }>> | null = null;
  private hookBridgeSweepAgain = false;
  private now: () => Date;
  private monotonicNow: () => number;
  private sleep: (ms: number) => Promise<void>;
  private waitForIdlePollMs: number;
  private sendReadinessFreshnessMs: number;
  private slowOpRecorder?: SlowOperationInstrumentation;
  private activityEndpointFile: () => { baseUrl: string; token: string } | null;
  private captureObserver?: CaptureObserverSink;
  private listProcesses?: NativeProcessLister;
  private runtimeAdapters: Record<string, TransportReadinessChecker>;
  private inFlightReconciliations = new Map<string, Promise<boolean>>();
  private verifyInputBox?: () => boolean;
  private deliverOverDraft?: () => boolean;
  /** #14: OpenRig's own typed message left in a Claude seat's input box after its Enter and the guarded retries were
   *  lost, by node, so the next send to the same occupant can recognize it and submit it, not take it for a person's
   *  draft. One record per database, shared by every transport on it: a seat's startup sends through its own transport,
   *  and what it leaves staged is submitted ahead of the next send on any other. Process memory only: after a daemon
   *  restart, such text is unattributed. */
  private readonly ownLeftovers: Map<string, OwnLeftover>;
  /** OpenRig's last touch of each seat's input box, per node, for its occupant then: when a send last typed there (a
   *  paste or a key) or last read the box clear, and the text it last pasted there since that clear reading (`text`). A
   *  person's input after it, with text in the box other than that paste, makes a person's draft (draftAuthor). In memory
   *  only: after a restart a seat has none until a send touches it, and authorship is unknown. */
  private readonly inputMarks = new Map<string, { occupant: string | null; at: number; text: string | null }>();
  // Equivalent concurrent requests can share one conditional receipt. Its creator may finish before the last attempt.
  private readonly activeDeliveryAttempts = new Map<string, { count: number; created: boolean; mayHaveWritten?: boolean; settlementLost?: boolean; inputAttempts?: Map<symbol, boolean> }>();

  constructor(deps: SessionTransportDeps) {
    this.claudeDialogOwnsInput = deps.claudeDialogOwnsInput;
    this.ownLeftovers = ownLeftoversOf(deps.db);
    this.runnerChannel = deps.runnerChannel;
    this.contextUsageStore = deps.contextUsageStore;
    this.db = deps.db;
    this.rigRepo = deps.rigRepo;
    this.sessionRegistry = deps.sessionRegistry;
    this.tmuxAdapter = deps.tmuxAdapter;
    this.agentActivityStore = deps.agentActivityStore;
    this.eventBus = deps.eventBus;
    this.hookBridge = deps.hookBridge;
    this.now = deps.now ?? (() => new Date());
    this.monotonicNow = deps.monotonicNow ?? (() => performance.now());
    this.sleep = deps.sleep ?? delay;
    this.waitForIdlePollMs = deps.waitForIdlePollMs ?? 500;
    this.sendReadinessFreshnessMs = deps.sendReadinessFreshnessMs ?? SEND_READINESS_FRESHNESS_MS;
    this.slowOpRecorder = deps.slowOpRecorder;
    this.activityEndpointFile = deps.activityEndpointFile ?? (() => null);
    this.captureObserver = deps.captureObserver;
    this.listProcesses = deps.listProcesses;
    this.runtimeAdapters = deps.runtimeAdapters ?? {};
    this.verifyInputBox = deps.verifyInputBox;
    this.deliverOverDraft = deps.deliverOverDraft;
    const guard = this.tmuxAdapter.deliveryGuard;
    if (guard && (this.db.prepare("PRAGMA table_info(outbox_entries)").all() as Array<{ name: string }>).some(c => c.name === "guard_delivery")) this.guardedDelivery = new DraftAwareDelivery(this.db, guard,
      (session, text, opts) => this.sendUnguarded(session, text, opts));
  }

  async restoreUserHome(session: string): Promise<string | undefined> {
    return restoreSessionUserHome(this.tmuxAdapter, physicalSessionName(this.db, session));
  }

  configureGuardedWakes(applicable: (entries: readonly QueueWakeFacts[]) => boolean, fenced?: (qitemId: string) => boolean): void {
    this.guardedDelivery?.configureWakes(applicable, fenced ? (entry) => !!entry.auditPointer && fenced(entry.auditPointer) : undefined);
    // The hook bridge checks the same predicate before it queues an automatic wake and before it hands one over.
    this.queueWakeApplicable = applicable;
    if (this.hookBridge) {
      this.hookBridge.wakeApplicable = applicable;
      this.hookBridge.wakeFenced = fenced;
    }
  }

  configureHeldRetryAdmission(admitted: (sessionName: string) => boolean): void {
    this.heldRetryAdmission = admitted;
  }

  attachRuntimeAdapters(adapters: Record<string, TransportReadinessChecker>): void {
    this.runtimeAdapters = { ...this.runtimeAdapters, ...adapters };
  }

  /** Freeze the registration and binding before asking tmux about this name. */
  private absenceProbeTarget(sessionName: string): AbsenceProbeTarget | undefined {
    sessionName = physicalSessionName(this.db, sessionName);
    return this.db
      .prepare(`
        SELECT s.id AS session_id, n.id AS node_id, s.session_name AS session_name, b.tmux_pane AS tmux_pane
        FROM nodes n
        JOIN sessions s ON s.node_id = n.id
          AND s.id = (SELECT s2.id FROM sessions s2 WHERE s2.node_id = n.id ORDER BY s2.id DESC LIMIT 1)
        JOIN bindings b ON b.node_id = n.id AND b.tmux_session = s.session_name
        WHERE s.status = 'running'
          AND s.session_name = ?
        LIMIT 1
      `)
      .get(sessionName) as AbsenceProbeTarget | undefined;
  }

  /** Positive tmux absence only; a delayed reply cannot describe a replacement. */
  private recordSessionMissingVerdict(target: AbsenceProbeTarget | undefined, observedAt: string): void {
    if (!target || target.tmux_pane === null) return;
    const current = this.absenceProbeTarget(target.session_name);
    if (!current || current.session_id !== target.session_id || current.node_id !== target.node_id
      || current.tmux_pane !== target.tmux_pane) return;
    new SeatIdentityStore(this.db).upsert({
      nodeId: target.node_id,
      verdict: "pane_missing",
      evidenceSource: "tmux_session",
      reason: "session_missing",
      evidence: { registeredPane: target.tmux_pane, observedPid: null, observedCommand: null, matchedLayer: null },
      sessionName: target.session_name,
      observedAt,
    });
  }

  private getSessionMeta(sessionName: string): {
    runtime: string | null; attachmentType: string | null; nodeId: string | null; pane: string | null; occupant: string | null; resumeToken: string | null;
    rotation: ClaudeResumeRotation | null;
    communityHarness: string | null;
  } {
    sessionName = physicalSessionName(this.db, sessionName);
    // One existing statement; P2 reads the binding columns it already joins plus the
    // same current-occupant subselect the delivery guard uses. No extra query.
    const row = reusedStatement(this.db, `
      SELECT
        n.runtime AS runtime,
        ${sessionCommunityHarnessSelect(this.db)} AS community_harness,
        b.attachment_type AS attachment_type,
        n.id AS node_id,
        b.tmux_session AS binding_session,
        b.tmux_pane AS pane,
        s.resume_token AS resume_token,
        s.resume_provenance AS resume_provenance,
        s.resume_rotated_from AS resume_rotated_from,
        s.resume_rotated_process AS resume_rotated_process,
        s.resume_launch_process AS resume_launch_process,
        (SELECT generation_uuid FROM occupant_tenures t WHERE t.node_id = n.id ORDER BY generation_ordinal DESC LIMIT 1) AS occupant
      FROM sessions s
      JOIN nodes n ON s.node_id = n.id
      LEFT JOIN bindings b ON b.node_id = n.id
      WHERE s.session_name = ?
      ORDER BY s.id DESC
      LIMIT 1
    `).get(sessionName) as SessionMetaRow | undefined;

    return {
      runtime: row?.runtime ?? null,
      communityHarness: communityHarnessOf(row?.community_harness, row?.runtime),
      attachmentType: row?.attachment_type ?? null,
      nodeId: row?.node_id ?? null,
      // The row may be a historical session of a node now bound elsewhere: only a
      // binding whose session IS this name labels pane/occupant; otherwise unknown.
      pane: row?.binding_session === sessionName ? row?.pane ?? null : null,
      occupant: row?.binding_session === sessionName ? row?.occupant ?? null : null,
      resumeToken: row?.resume_token ?? null,
      rotation: row?.runtime === "codex" ? codexResumeRotation(row) : claudeResumeRotation(row),
    };
  }

  async resolveSessions(target: TargetSpec): Promise<ResolveResult> {
    if ("session" in target) {
      return this.resolveBySessionName(target.session);
    }
    if ("sessions" in target) {
      return this.resolveByList(target.sessions);
    }
    if ("pod" in target) {
      return this.resolveByPod(target.pod, target.rig);
    }
    if ("global" in target) {
      return this.resolveGlobal();
    }
    return this.resolveByRig(target.rig);
  }

  private resolveGlobal(): ResolveResult {
    const allRigs = this.rigRepo.listRigs();
    if (allRigs.length === 0) {
      return { ok: false, code: "not_found", error: "No rigs found. Check status with: rig ps" };
    }
    const sessions: ResolvedTarget[] = [];
    const seenRigIds = new Set<string>();
    for (const rig of allRigs) {
      if (seenRigIds.has(rig.id)) continue;
      seenRigIds.add(rig.id);
      sessions.push(...this.collectTransportTargetsForRig(rig.id, rig.name));
    }
    if (sessions.length === 0) {
      return { ok: false, code: "not_found", error: "No running sessions found. Check status with: rig ps" };
    }
    return { ok: true, sessions };
  }

  private resolveBySessionName(sessionName: string): ResolveResult {
    const current = this.sessionRegistry.resolveAddress(sessionName);
    if (current) return { ok: true, sessions: [{ sessionName, rigName: current.rigName, nodeLogicalId: current.logicalId }] };
    const sessionRows = this.db
      .prepare("SELECT node_id, session_name FROM sessions WHERE session_name = ? ORDER BY id DESC")
      .all(sessionName) as SessionRow[];

    if (sessionRows.length === 0) {
      return {
        ok: false,
        code: "not_found",
        error: `Session '${sessionName}' not found. Check session names with: rig ps --nodes`,
      };
    }

    // Check for ambiguity: same session name across different rigs
    const rigNames = new Map<string, { nodeLogicalId: string }>();
    for (const row of sessionRows) {
      const nodeRow = this.db
        .prepare("SELECT rig_id, logical_id FROM nodes WHERE id = ?")
        .get(row.node_id) as NodeRow | undefined;
      if (nodeRow) {
        const rig = this.rigRepo.getRig(nodeRow.rig_id);
        if (rig) {
          rigNames.set(rig.rig.name, { nodeLogicalId: nodeRow.logical_id });
        }
      }
    }

    if (rigNames.size === 0) {
      return {
        ok: false,
        code: "not_found",
        error: `Session '${sessionName}' not found. Check session names with: rig ps --nodes`,
      };
    }

    if (rigNames.size > 1) {
      const names = Array.from(rigNames.keys()).join(", ");
      return {
        ok: false,
        code: "ambiguous",
        error: `Session '${sessionName}' is ambiguous — found in rigs: ${names}. Specify the rig explicitly.`,
      };
    }

    const [rigName, meta] = Array.from(rigNames.entries())[0]!;
    return {
      ok: true,
      sessions: [{ sessionName, rigName, nodeLogicalId: meta.nodeLogicalId }],
    };
  }

  // OPR.0.4.3.30 — resolve an explicit list of named seats for a multi-recipient `rig send`.
  // Each name goes through the single-name resolver so a not-found / ambiguous seat is reported
  // honestly against that exact name (matching single-send semantics), and the whole command is
  // rejected rather than silently dropping a mistyped seat. Duplicate names are de-duplicated so
  // `--to a,a` delivers once. (Per-recipient GUARD independence is a send()-time concern, not a
  // resolution one — a guard refusal is one ok:false in the fan-out results, never an abort.)
  private resolveByList(sessionNames: string[]): ResolveResult {
    const sessions: ResolvedTarget[] = [];
    const seen = new Set<string>();
    for (const name of sessionNames) {
      const identity = this.sessionRegistry.resolveAddress(name)?.nodeId ?? name;
      if (seen.has(identity)) continue;
      seen.add(identity);
      const resolved = this.resolveBySessionName(name);
      if (!resolved.ok) return resolved;
      sessions.push(...resolved.sessions);
    }
    if (sessions.length === 0) {
      return { ok: false, code: "not_found", error: "No target sessions provided." };
    }
    return { ok: true, sessions };
  }

  private resolveByRig(rigName: string): ResolveResult {
    const rigs = this.rigRepo.findRigsByName(rigName);
    if (rigs.length === 0) {
      return {
        ok: false,
        code: "not_found",
        error: `No rig named '${rigName}' found. Check available rigs with: rig ps`,
      };
    }

    const sessions: ResolvedTarget[] = [];
    for (const rig of rigs) {
      sessions.push(...this.collectTransportTargetsForRig(rig.id, rig.name));
    }

    if (sessions.length === 0) {
      return {
        ok: false,
        code: "not_found",
        error: `No running sessions found for rig '${rigName}'. Check rig status with: rig ps`,
      };
    }

    return { ok: true, sessions };
  }

  private resolveByPod(podName: string, rigName?: string): ResolveResult {
    // Get rigs to search
    const rigs = rigName
      ? this.rigRepo.findRigsByName(rigName)
      : this.rigRepo.listRigs();

    if (rigs.length === 0) {
      return {
        ok: false,
        code: "not_found",
        error: rigName
          ? `No rig named '${rigName}' found. Check available rigs with: rig ps`
          : `No rigs found. Check status with: rig ps`,
      };
    }

    // Collect running sessions across all matching rigs, deduplicated by rig ID
    const sessions: ResolvedTarget[] = [];
    const seenRigIds = new Set<string>();
    for (const rig of rigs) {
      if (seenRigIds.has(rig.id)) continue;
      seenRigIds.add(rig.id);

      for (const target of this.collectTransportTargetsForRig(rig.id, rig.name)) {
        const podPart = target.nodeLogicalId.split(".")[0];
        if (podPart === podName) {
          sessions.push(target);
        }
      }
    }

    if (sessions.length === 0) {
      return {
        ok: false,
        code: "not_found",
        error: `No running sessions found for pod '${podName}'${rigName ? ` in rig '${rigName}'` : ""}. Check available pods with: rig ps --nodes`,
      };
    }

    return { ok: true, sessions };
  }

  private collectTransportTargetsForRig(rigId: string, rigName: string): ResolvedTarget[] {
    const rigSessions = this.sessionRegistry.getSessionsForRig(rigId);
    const latestByNode = new Map<string, typeof rigSessions[0]>();
    for (const session of rigSessions) {
      const existing = latestByNode.get(session.nodeId);
      if (!existing || session.id > existing.id) {
        latestByNode.set(session.nodeId, session);
      }
    }

    const rig = this.rigRepo.getRig(rigId);
    if (!rig) return [];

    const targets: ResolvedTarget[] = [];
    for (const node of rig.nodes) {
      const binding = this.sessionRegistry.getBindingForNode(node.id);
      const latestSession = latestByNode.get(node.id);

      if (resolveSeatKind(binding?.attachmentType).kind === "external_cli" && binding?.externalSessionName) {
        targets.push({
          sessionName: binding.externalSessionName,
          rigName,
          nodeLogicalId: node.logicalId,
        });
        continue;
      }

      if (latestSession?.status === "running" && binding?.tmuxSession) {
        targets.push({
          sessionName: binding.tmuxSession,
          rigName,
          nodeLogicalId: node.logicalId,
        });
      }
    }

    return targets;
  }

  deliveryTarget(sessionName: string) { return this.tmuxAdapter.deliveryGuard?.maybeTarget(sessionName) ?? null; }

  /** Whether the seat's delivery target is a live pane: false for no target, or a pane that's dead (a stopped seat's kept
   *  pane) or gone. One listing of every pane; where there's none (psmux lists panes per session, so it has no such
   *  listing, or tmux didn't answer), the pane's own read, which is true for a dead or missing pane. A pane neither read
   *  shows as dead counts as live, and the send's own guard decides, as for any send. */
  async deliveryTargetLive(sessionName: string): Promise<boolean> {
    const target = this.deliveryTarget(sessionName);
    if (!target?.pane) return false;
    const panes = await this.tmuxAdapter.readAllPaneProcesses();
    if (panes) {
      const pane = panes.get(target.pane);
      if (!pane || pane.dead === true) return false;
      if (pane.dead === false) return true;
    }
    return !await this.tmuxAdapter.isPaneDead(target.pane);
  }

  get deliveryGuard() { return this.tmuxAdapter.deliveryGuard; }

  /** With an input, whether the seat's level would hold that input; without one, whether its mode holds everything. */
  retentionTarget(sessionName: string, input?: AdmissionInput) {
    const guard = this.tmuxAdapter.deliveryGuard;
    const target = guard?.maybeTarget(sessionName);
    if (!guard || !target) return null;
    if (input) return guard.holdsInput(target.nodeId, input) ? target : null;
    const pref = guard.preference(target.nodeId);
    return pref.desired || pref.effective ? target : null;
  }

  /** Without an input, whether the seat's mode is draft-aware; with one, whether that input would be delivered with the
   *  draft-aware checks, by the mode or by a middle level that runs what it admits as draft-aware. */
  draftAwareTarget(sessionName: string, input?: AdmissionInput) {
    const guard = this.tmuxAdapter.deliveryGuard;
    const target = guard?.maybeTarget(sessionName);
    if (!guard || !target) return null;
    if (input) return guard.deliversDraftAware(target.nodeId, input) ? target : null;
    const policy = guard.configuration(target.nodeId);
    return policy.desired.mode === "draft-aware" || policy.effective.mode === "draft-aware" ? target : null;
  }

  /** Where a message held for a person's draft (PERSON_DRAFT_HELD_TAG) is tried again through ordinary delivery, which
   *  holds it again while a person's draft is still there: the seat's typing protection admits this input without the
   *  draft-aware checks (those seats have their own pass), and transport.draft_delivery is deliver. Null otherwise. */
  personDraftTarget(sessionName: string, input: AdmissionInput) {
    const guard = this.tmuxAdapter.deliveryGuard;
    const target = guard?.maybeTarget(sessionName);
    if (!guard || !target || guard.holdsInput(target.nodeId, input) || guard.deliversDraftAware(target.nodeId, input)) return null;
    return this.draftDeliveryChoice() === "deliver" ? target : null;
  }

  /** The hold a retry carries (PersonDraftHold): when one of these committed entries is held for a person's draft, since
   *  when (its receipt's personDraft or carried hold, else its dispatch time). Undefined for anything else. */
  private personDraftHold(ids: readonly string[], outbox: OutboxHandler): PersonDraftHold | undefined {
    for (const id of ids) {
      const entry = outbox.getById(id);
      if (entry?.deliveryState === "delivered" || !entry?.tags?.includes(PERSON_DRAFT_HELD_TAG)) continue;
      let since = entry.tsDispatched;
      try {
        const row = this.db.prepare("SELECT guard_delivery FROM outbox_entries WHERE outbox_id=?").get(id) as { guard_delivery: string | null } | undefined;
        const result = row?.guard_delivery ? (JSON.parse(row.guard_delivery) as { result?: SendResult }).result : undefined;
        const recorded = result?.personDraftHold?.since ?? result?.personDraft?.since;
        if (typeof recorded === "string") since = recorded;
      } catch { /* the dispatch time stands */ }
      return { since };
    }
    return undefined;
  }

  /** A send typed into this seat's input, or read it clear, at `at`: OpenRig's last touch of it. `text`: what it pasted
   *  (a paste), null for a clear reading, undefined for a key (the paste before it may still be there). */
  private noteOwnInput(nodeId: string | null | undefined, at: number = this.now().getTime(), text?: string | null): void {
    if (!nodeId) return;
    const occupant = this.currentOccupant(nodeId);
    const mark = this.inputMarks.get(nodeId);
    const same = mark?.occupant === occupant;
    if (same && mark!.at > at) return;
    this.inputMarks.set(nodeId, { occupant, at, text: text === undefined ? (same ? mark!.text : null) : text });
  }

  /** Who wrote the text a send found in this seat's input box. A person when OpenRig keeps no record of its own text
   *  possibly there (#14's leftover, or the draft-aware guard's withheld paste), the box doesn't show just the text OpenRig
   *  last pasted there (or a collapsed label that may be it), and a person's input reached the seat after OpenRig last
   *  typed into this occupant's input or last read it clear (SeatDeliveryGuard.personInputSince). Anything else is
   *  unknown, and says why: the box's own look (cursor, styling) is never enough. `shown`: the input-box reading the send
   *  already has; without it the box is read here, only when OpenRig's last paste could be what it holds. */
  private async draftAuthor(sessionName: string, nodeId: string | null, box: { target: string; runtime: "claude-code" | "codex" | null },
    shown?: InputBoxAnnotation): Promise<DraftAuthor> {
    const guard = this.tmuxAdapter.deliveryGuard;
    if (!guard || !nodeId) return { author: "unknown", why: "OpenRig can't observe this seat's terminal input" };
    if (this.ownLeftovers.has(nodeId) || guard.withheldRecord(nodeId)) return { author: "unknown", why: "OpenRig's own earlier message may be in it" };
    const mark = this.inputMarks.get(nodeId);
    if (!mark || mark.occupant !== this.currentOccupant(nodeId)) {
      return { author: "unknown", why: "OpenRig hasn't typed into this seat's input or read it clear since the daemon started, so it can't tell when that text arrived" };
    }
    if (mark.text !== null) {
      // The text OpenRig last pasted may still be there, unsubmitted, with no record left of it (#14 lets a record go once
      // someone was active at the terminal since). A box showing just that text, or only a collapsed paste label, may be it.
      const reading = shown ?? (box.runtime ? await this.captureInputBox(box.target, box.runtime, { remainingMs: INPUT_BOX_READ_DEADLINE_MS }, box.target !== sessionName) : undefined);
      const flat = (value: string) => value.replace(/\s+/g, "");
      const inBox = reading?.input ? flat(reading.input.text) : null;
      if (inBox === null || inBox === flat(mark.text) || COMPOSER_COLLAPSED_PASTE_PATTERN.test(reading!.input!.text.trim()) || CODEX_COLLAPSED_PASTE.test(inBox)) {
        return { author: "unknown", why: inBox === null ? "its input box couldn't be read"
          : "its input box shows what may be OpenRig's own earlier message, so OpenRig can't tell who left it there" };
      }
    }
    const seen = await guard.personInputSince(sessionName, mark.at).catch(() => ({ seen: false as const, why: "activity_unreadable" as const }));
    if (seen.seen) return { author: "person", draft: { via: seen.via, inputAt: seen.at, since: new Date(mark.at).toISOString() } };
    const why = {
      no_input_since: "nobody typed at its terminal since OpenRig last typed into its input or read it clear",
      no_writable_client: "no terminal a person can type in is attached to it",
      activity_unreadable: "its terminal's recent activity couldn't be read",
      not_observed: "OpenRig can't observe this seat's terminal input",
    }[seen.why];
    return { author: "unknown", why };
  }

  /** The paste the draft-aware guard holds as left unsubmitted at this seat, if any. */
  withheldPasteRecord(sessionName: string) {
    const guard = this.tmuxAdapter.deliveryGuard;
    const target = guard?.maybeTarget(sessionName);
    return guard && target ? guard.withheldRecord(target.nodeId) : null;
  }

  /** Every paste the draft-aware guard holds as left unsubmitted, for the bounded follow-up. */
  withheldPasteRecords() { return this.tmuxAdapter.deliveryGuard?.withheldRecords() ?? []; }

  /** The bounded follow-up for OpenRig's own paste the draft-aware guard left in a seat's input with its Enter withheld,
   *  one try: under the seat's delivery lease, at the admission the paste's own delivery had (a level that holds that input
   *  now holds the try too, so a queue-only seat's own notices still never type), and only for a Claude Code or Codex
   *  seat that shows no dialog. The guard presses Enter only while the input reads exactly that paste as OpenRig's. The
   *  Enter counts as taken (#14) when the guard's own read after it found the input empty, when the box then read empty on
   *  a Codex seat or a seat whose hooks don't report, or when the seat reported a prompt and the box then read empty (a
   *  report doesn't say which prompt the seat took). On a Claude seat whose hooks report, an empty box with no report stays
   *  unconfirmed, and the try is `pressed`. One Enter per try; nothing is typed or cleared, and text another hand left is
   *  never touched. `admitted`, the follow-up's own condition (no drain or owed restore), is read again under the lease and
   *  right before the Enter. */
  async submitWithheldPaste(sessionName: string, admitted?: () => boolean): Promise<WithheldPasteTry> {
    const guard = this.tmuxAdapter.deliveryGuard;
    const record = this.withheldPasteRecord(sessionName);
    if (!guard || !record || record.disowned) return { outcome: "none" };
    if (!record.admission) return { outcome: "not_admitted" };
    const meta = this.getSessionMeta(sessionName);
    const runtime = meta.runtime === "claude-code" || meta.runtime === "codex" ? meta.runtime : null;
    if (!runtime || !meta.nodeId) return { outcome: "unsupported" };
    const readTarget = meta.pane ?? sessionName;
    const stillAdmitted = () => {
      let ok = false;
      try { ok = !admitted || admitted(); } catch { /* a condition that can't be read presses nothing */ }
      return ok;
    };
    const tried = await guard.operation<WithheldPasteTry>(sessionName, async () => {
      // A delivery that waited ahead of this try for the lease may have submitted or replaced the paste.
      if (guard.withheldRecord(meta.nodeId!)?.withheld?.attemptId !== record.withheld?.attemptId) return { outcome: "none" };
      // A drain or an owed restore that began while this try waited for the lease.
      if (!stillAdmitted()) return { outcome: "paused" };
      // As before a typed message's Enter: a dialog takes no Enter. A draft in the box is what this try is for.
      const readiness = await this.classifySendReadiness({ sessionName, runtime, attachmentType: meta.attachmentType });
      if (readiness.state === "needs_input" && !(readiness.reason === "prompt_draft" && readiness.evidenceSource === "pane_heuristic")) {
        return { outcome: "needs_input", reason: readiness.reason };
      }
      let watch: PromptSubmitWatch | null = null;
      try { watch = this.eventBus ? watchPromptSubmit({ db: this.db, eventBus: this.eventBus, sessionRegistry: this.sessionRegistry, sleep: this.sleep }, meta.nodeId!, sessionName) : null; }
      catch { /* confirmed from the box below */ }
      try {
        // Read again with the guard's checks, before its last read of the input and right before the key.
        const pressed = await this.runStage("session_transport.withheld_paste_enter", () => this.tmuxAdapter.pressWithheldPaste(sessionName, () => {
          if (!stillAdmitted()) throw new DeliveryGuardError(HELD_RETRY_NOT_ADMITTED, "A drain or an owed restore began while this try waited; nothing was pressed.");
        }), (result) => result.ok ? "ok" : "failed");
        if (!pressed.ok) return pressed.code === HELD_RETRY_NOT_ADMITTED ? { outcome: "paused" } : { outcome: "refused", reason: pressed.code };
        const tried = pressed.leftover ?? "none";
        if (tried !== "submitted" && tried !== "pressed") return { outcome: tried, outboxIds: record.outboxIds };
        // #14: tmux taking the Enter isn't proof the seat took it. One look (and Claude's report, where its hooks report);
        // no second Enter now: the follow-up's next try, if the paste is still there and still OpenRig's, is the retry.
        const submission = watch && record.pastedAt !== undefined ? await this.confirmTypedSubmission({ sessionName, readTarget, runtime,
          text: record.text, pastedAt: record.pastedAt, watch }).catch(() => undefined) : undefined;
        const stillStaged = submission?.state === "unconfirmed" && submission.staged;
        // Taken only on evidence about this paste: the guard's own read after the Enter found the input empty, or the box
        // read empty. A report says the seat took a prompt, not which one (a person may have submitted their own), so it
        // counts with the box then read empty. A box that couldn't be read, or showed something else, is no evidence.
        const boxEmpty = async () => this.ownTypedText(sessionName, await this.tmuxAdapter.capturePaneContent(readTarget, STARTUP_SUBMIT_CAPTURE_LINES)
          .catch(() => null), record.text, record.pastedAt!, runtime).then(seen => seen === "clear", () => false);
        const taken = !stillStaged && (tried === "submitted" || (submission?.state === "clear" && submission.empty === true)
          || (submission?.state === "reported" && await boxEmpty()));
        // The guard keeps its record when its own read after the Enter didn't find the input empty: the confirmation ends it.
        if (taken) {
          guard.settleLeftoverAt(meta.nodeId!, "submitted");
          this.guardedDelivery?.settleWithheld(record.outboxIds, "submitted", this.now().toISOString());
        }
        // A wake whose row moved on while its paste sat there is submitted all the same, and said to be superseded.
        const superseded = this.guardedDelivery?.wakeSuperseded(record.outboxIds) === true;
        return { outcome: taken ? "submitted" : "pressed", outboxIds: record.outboxIds,
          ...(taken && submission?.state === "reported" ? { reported: true as const } : {}), ...(superseded ? { superseded: true as const } : {}) };
      } finally {
        watch?.stop();
      }
    }, async () => ({ outcome: "held" }), record.admission);
    // A try that read the input, or met a dialog or a changed seat, counts toward the follow-up's bound; one the seat's level
    // held, or one with nothing left to try, doesn't.
    if (!["held", "paused", "none", "not_admitted", "unsupported", "clear", "submitted"].includes(tried.outcome)) guard.countLeftoverTry(meta.nodeId, record.withheld?.attemptId);
    return tried;
  }

  /** Deliver text and Enter to the resolved recipient under the send guards.
   * With verification requested, compare rendered message counts, excluding
   * agent input; a confirmed render does not prove agent consumption. */
  /** The managed compaction state OpenRig has recorded for a seat (the compaction enforcer's), for the sender's notice. */
  private compactionObserver?: (sessionName: string) => { stage: string; detail: string } | null;
  private evidenceFailureLogged = false;
  setCompactionObserver(observer: (sessionName: string) => { stage: string; detail: string } | null): void {
    this.compactionObserver = observer;
  }
  /** #3508's usage-limit reader, for the sender's record. It reads recorded evidence only and never captures a pane. */
  private usageLimitObserver?: (sessionName: string) => WatchdogUsageLimitState | null;
  setUsageLimitObserver(observer: (sessionName: string) => WatchdogUsageLimitState | null): void {
    this.usageLimitObserver = observer;
  }
  /** A limit is current when it has a future stated reset and no positive activity after it was recorded, as #3508's wake reads it. */
  private currentUsageLimit(sessionName: string): { asOf: string; resetsAt: string } | null {
    try {
      const state = this.usageLimitObserver?.(sessionName) ?? null;
      if (!state?.limit || Date.parse(state.limit.resetsAt) <= this.now().getTime()) return null;
      return Date.parse(state.clearedAt ?? "") > Date.parse(state.limit.asOf) ? null : state.limit;
    } catch {
      return null; // An unreadable reading never changes a send.
    }
  }

  /** The time of a permission or elicitation request the seat's main session made after its latest activity report and
   *  that nothing has settled, else null. An unreadable record reads as none: it never changes a send. */
  private unsettledInputRequestAt(sessionName: string): string | null {
    try {
      const nodeId = this.getSessionMeta(sessionName).nodeId;
      const at = nodeId ? this.agentActivityStore?.getUnsettledInputRequestForNode?.(nodeId, sessionName) ?? null : null;
      if (!at) return null;
      const latest = this.agentActivityStore?.getLatestForNode({ sessionName, now: this.now(), order: "source" });
      return latest?.eventAt && Date.parse(at) <= Date.parse(latest.eventAt) ? null : at;
    } catch {
      return null;
    }
  }

  /**
   * Deliver as always; when the seat was in a managed compaction or restore OpenRig had recorded, before or after the
   * send, had an unsettled permission or elicitation request newer than its latest activity report, or was at its
   * recorded usage limit while the text reached its input, add a notice saying so. Each notice is context beside the
   * send's own result, which it never changes.
   */
  private wakeGate?: import("./wake-gate.js").WakeGate;
  attachWakeGate(gate: import("./wake-gate.js").WakeGate): void {
    this.wakeGate = gate;
  }

  async send(sessionName: string, text: string, opts?: SendOpts): Promise<SendResult> {
    const gate = opts?.wake ? this.wakeGate : undefined;
    if (!gate || !opts?.wake) return this.sendCore(sessionName, text, opts);
    const asked = gate.consider({ ...opts.wake, sessionName, route: "terminal" });
    let transportAttemptId: string | null = null;
    let inputEffect = false;
    const watchInput: NonNullable<SendOpts["onInputEffect"]> = (effect, written) => { inputEffect = true; opts.onInputEffect?.(effect, written); };
    // Only watching: a send with no observer of its own keeps the path it would have taken without one.
    if (!opts.onInputEffect || evidenceOnlyObservers.has(opts.onInputEffect)) evidenceOnlyObservers.add(watchInput);
    const observed: SendOpts = { ...opts,
      onDeliveryEvidence: (id) => { transportAttemptId = id; opts.onDeliveryEvidence?.(id); }, onInputEffect: watchInput };
    let result: SendResult;
    try {
      result = await this.sendCore(sessionName, text, observed);
    } catch (err) {
      // A refusal thrown before any input wrote nothing; input that was attempted or written may have landed.
      const effect = err && typeof err === "object" ? err as { inputWritten?: boolean; inputAttempted?: boolean } : {};
      gate.complete(asked.attemptId, { fact: inputEffect || effect.inputWritten || effect.inputAttempted ? "failed-effect-unknown" : "not-delivered",
        reporter: "openrig-observed", route: "terminal", transportAttemptId });
      throw err;
    }
    // A send of an entry already committed (a bridge fallback, a held message) names it even when its result doesn't (the
    // bridge's claim returns no ids), so the bridge's later end finds this attempt by that entry.
    gate.complete(asked.attemptId, { ...sendReceipt(result), outboxId: result.outboxIds?.[0] ?? opts.committedOutboxIds?.[0] ?? null,
      transportAttemptId });
    return result;
  }

  private async sendCore(sessionName: string, text: string, opts?: SendOpts): Promise<SendResult> {
    // A terminal seat's shell would run the envelope lines as commands. Swap before the guard,
    // whose outbox body, hash and delivery-ID identity all key on the text actually typed.
    // Without the envelope there's no Sent: line, so stampISO is dropped too: the delivered-latency
    // segment must never edit a line of the exact text.
    if (opts?.exactText !== undefined && !opts.dangerouslyInteract) {
      const { exactText, ...rest } = opts;
      // An agent seat gets the envelope; the message inside it is what a caller's delivery ID names.
      if (!isBoundTerminalSeat(this.db, sessionName) && !isBoundTerminalSeat(this.db, physicalSessionName(this.db, sessionName))) return this.sendCore(sessionName, text, { ...rest, identityText: exactText });
      return { ...(await this.sendCore(sessionName, exactText, { ...rest, stampISO: undefined, typedExactly: true })), envelopeOmitted: true };
    }
    const observe = () => { try { return this.compactionObserver?.(sessionName) ?? null; } catch { return null; } };
    const before = observe();
    // A prompt answer or a bare Enter is aimed at the prompt itself, not a message for the agent to read.
    const interacting = opts?.dangerouslyInteract || opts?.submitOnly;
    const limit = interacting ? null : this.currentUsageLimit(sessionName);
    const requestAt = interacting ? null : this.unsettledInputRequestAt(sessionName);
    const sent = await this.sendWithoutCompactionNotice(sessionName, text, opts, limit);
    const limited = limit && reachedInput(sent) ? { ...sent, usageLimit: { ...limit,
      notice: `${sessionName} was at its usage limit when this send started (OpenRig recorded it at ${limit.asOf}; it resets at ${limit.resetsAt}). The message reached its input, or may have; the agent isn't expected to read it before then.` } } : sent;
    const result = requestAt ? { ...limited, inputRequest: { observedAt: requestAt,
      notice: `${sessionName}'s main session made a permission or elicitation request at ${requestAt}, after its latest activity report, and OpenRig hasn't seen it settled. That doesn't establish that a dialog is open; if this message matters, check the seat.` } } : limited;
    const seen = before ? { observed: "before_send" as const, ...before } : (() => { const after = observe(); return after ? { observed: "after_send" as const, ...after } : null; })();
    if (!seen) return result;
    const when = seen.observed === "before_send" ? "when this send started" : "when this send finished";
    return { ...result, managedCompaction: { stage: seen.stage, observed: seen.observed,
      notice: `${sessionName} was ${seen.detail} (${when}, as OpenRig's managed compaction recorded it). This doesn't mean the restore has finished; if this message matters, check the reply and follow up.` } };
  }

  private async sendWithoutCompactionNotice(sessionName: string, text: string, opts?: SendOpts, limit: { asOf: string; resetsAt: string } | null = null): Promise<SendResult> {
    // The seat and occupant this send is for, frozen before it runs: a later handover doesn't relabel its evidence.
    const seat = this.evidenceSeat(sessionName);
    // The text the paste actually wrote (a terminal seat's exact text, a combined wake), not the text asked for.
    let wire: { text: string; at: string } | null = null;
    const observer: NonNullable<SendOpts["onInputEffect"]> = (phase, written) => {
      if (phase === "pasted" && written) wire = { text: written.text, at: this.now().toISOString() };
      opts?.onInputEffect?.(phase, written);
    };
    // Only the caller's own input-effect callback is a write-time contract; this observer alone isn't (bridgeable).
    if (!opts?.onInputEffect || evidenceOnlyObservers.has(opts.onInputEffect)) evidenceOnlyObservers.add(observer);
    let bridgeUnavailable: string | null = null;
    // A combined wake's recheck can drop members before anything is written: the evidence admits only those it kept.
    let members: string[] | null = null;
    const recheck = opts?.recheckMembers;
    const tracked: Pick<SendOpts, "recheckMembers"> = recheck ? { recheckMembers: (holds, held) => {
      const kept = recheck(holds, held);
      members = kept === false ? [] : kept.outboxIds;
      return kept;
    } } : {};
    const observed: SendOpts | undefined = seat
      ? { ...opts, ...tracked, onInputEffect: observer, onHookBridgeUnavailable: (reason) => { bridgeUnavailable = reason; } } : opts;
    const result = await this.sendMarkingUrgent(sessionName, text, observed);
    this.recordDeliveryEvidence(sessionName, seat, members ? { ...opts, committedOutboxIds: members } : opts, result, wire, bridgeUnavailable,
      limit && reachedInput(result) ? limit : null);
    return result;
  }

  /** The seat a send is for, when evidence is recorded at all: its kind, pane and current occupant generation. */
  private evidenceSeat(sessionName: string): { kind: "tmux" | "external_cli" | "unknown"; pane: string | null; occupant: string | null } | null {
    if (!this.eventBus) return null;
    try {
      const meta = this.getSessionMeta(sessionName);
      // The kind is the node's binding's; with no session row or no binding there's no kind to name.
      const binding = meta.nodeId ? this.sessionRegistry.getBindingForNode(meta.nodeId) : null;
      return { kind: binding ? resolveSeatKind(binding.attachmentType).kind : "unknown", pane: meta.pane, occupant: meta.occupant };
    } catch {
      return { kind: "unknown", pane: null, occupant: null };
    }
  }

  /** One additive record of what this send's result says, beside it. Best effort: a record that
   *  can't be written never changes the result, holds the send or resends anything. A fact the result doesn't give is
   *  unknown. Only an outbox row that exists counts as admitted. */
  private recordDeliveryEvidence(sessionName: string, seat: ReturnType<SessionTransport["evidenceSeat"]>, opts: SendOpts | undefined, result: SendResult,
    wire: { text: string; at: string } | null, bridgeUnavailable: string | null, usageLimit: { asOf: string; resetsAt: string } | null = null): void {
    if (!this.eventBus || !seat) return;
    try {
      const outboxIds = opts?.committedOutboxIds ?? result.outboxIds ?? [];
      const outbox = new OutboxHandler(this.db);
      // An outbox read that fails leaves admission unknown, never none or a partial list.
      let admissionUnknown = false;
      const admitted = outboxIds.filter((id) => { try { return Boolean(outbox.getById(id)); } catch { admissionUnknown = true; return false; } });
      // A paste the guard withheld the Enter of is named by the attempt id its receipt keeps.
      const attemptId = result.withheldPaste?.attemptId ?? randomUUID();
      try { opts?.onDeliveryEvidence?.(attemptId); } catch { /* the evidence is recorded whatever a listener does */ }
      this.eventBus.emit({
        type: "transport.delivery_evidence", sessionName: result.sessionName ?? sessionName, seatKind: seat.kind,
        pane: seat.pane, occupantGeneration: seat.occupant, messageId: opts?.deliveryId ?? outboxIds[0] ?? attemptId, attemptId,
        admitted: admissionUnknown ? "unknown" : admitted.length > 0 ? { outboxIds: admitted } : "none", written: writtenFact(result),
        terminalObserved: { outcome: result.outcome ?? null, verified: result.verified ?? null }, inputBoundary: "unknown", source: "send_result",
        ...wireFingerprint(wire), outcome: readSendOutcome(result, writtenFact(result)),
        ...(bridgeUnavailable ? { hookBridgeUnavailable: bridgeUnavailable } : {}),
        ...(usageLimit ? { usageLimit } : {}),
      });
    } catch (err) {
      if (!this.evidenceFailureLogged) {
        this.evidenceFailureLogged = true;
        console.warn(`[transport] delivery evidence wasn't recorded; sends are unaffected: ${(err as Error).message}`);
      }
    }
  }

  private async sendMarkingUrgent(sessionName: string, text: string, opts?: SendOpts): Promise<SendResult> {
    if (!opts?.urgent) return this.sendClassified(sessionName, text, opts);
    // Shown on delivery, and kept with a held message: who marked it urgent.
    console.info(`[transport] urgent send to ${sessionName}, marked by ${opts.urgent.by}`);
    // An explicit prompt answer is typed as keys, and a submit-only retry types no text at all: the label's letters would
    // act as keystrokes (a menu shortcut, say). A terminal seat's exact text would run the label as a command. Their bytes
    // stay exactly as given; the mark stays in the result and the log.
    const rawKeys = opts.dangerouslyInteract === true || opts.submitOnly === true || opts.typedExactly === true;
    const result = await this.sendClassified(sessionName, rawKeys ? text : withUrgentLine(text, opts.urgent.by), opts);
    return { ...result, urgent: opts.urgent };
  }

  private hasOtherActiveDeliveryAttempt(id: string): boolean {
    return (this.activeDeliveryAttempts.get(id)?.count ?? 0) > 1;
  }

  private async sendClassified(sessionName: string, text: string, opts?: SendOpts): Promise<SendResult> {
    // Ordinary sends without an input ID have no stored constraint to hydrate.
    if (!opts?.expectedIdentity && !opts?.deliveryId && !opts?.committedOutboxIds?.length) return this.sendClassifiedInput(sessionName, text, opts);
    // The constraint belongs to the durable input, including later committed dispatch and ID reuse.
    const outbox = new OutboxHandler(this.db);
    let ids = opts?.committedOutboxIds ?? (opts?.deliveryId ? [opts.deliveryId] : []);
    let admitted = false;
    const createdIds = new Set<string>();
    const activityDeliveryClaims = new Map<string, "retained" | "other">();
    const deliveryStateAtAdmission = new Map<string, "pending" | "retained" | "sending">();
    const overlappingIdsAtAdmission = new Set<string>();
    const inputAttempt = Symbol();
    let inputWritten = false;
    let activity = opts?.expectedActivity;
    let activityCondition: ActivityCondition | undefined;
    const inputInProgress = (id: string) => {
      const attempts = this.activeDeliveryAttempts.get(id)?.inputAttempts;
      return !!attempts?.size && (opts?.deliverNowOrNotAtAll || [...attempts.values()].some(optedIn => optedIn));
    };
    // A caller's delivery id names one input: once it may have been written, a repeat under that id is answered and never
    // typed again, as an activity-bound wake's is. A native request's repeat is answered by its own receipt instead. The
    // claim is this attempt's, as an activity claim is (activityDeliveryClaims).
    let claimed = false;
    const finishInput = (id: string, state: "delivered" | "indeterminate" | "failed", result: SendResult) => {
      // Only settle a shared receipt when every attempt was unwritten and recorded.
      if (overlappingIdsAtAdmission.has(id) && !(opts?.deliverNowOrNotAtAll && state === "failed"
        && activity === undefined && !this.hasOtherActiveDeliveryAttempt(id)
        && this.activeDeliveryAttempts.get(id)?.created && !this.activeDeliveryAttempts.get(id)?.mayHaveWritten
        && !this.activeDeliveryAttempts.get(id)?.settlementLost && outbox.getById(id)?.deliveryState === "pending")) return;
      const joinedState = deliveryStateAtAdmission.get(id);
      if (opts?.deliverNowOrNotAtAll && joinedState && !activityDeliveryClaims.has(id)
        && (joinedState !== "pending" || outbox.getById(id)?.deliveryState !== "pending")) return;
      if (state === "failed" && this.hasOtherActiveDeliveryAttempt(id)) return;
      if (state === "failed" && opts?.deliverNowOrNotAtAll && activityDeliveryClaims.get(id) === "retained"
        && confirmedUnwrittenRetry(result, inputWritten)) outbox.retainUnwritten(id);
      else if (activity !== undefined || claimed) outbox.finalizeDelivery(id, state);
      else if (state === "delivered") outbox.markDelivered(id);
      else if (state === "indeterminate") outbox.markIndeterminate(id);
      else outbox.markFailed(id);
    };
    const withActivity = (result: SendResult): SendResult => {
      if (!activityCondition) return result;
      if (activityCondition !== "unchecked") return { ...result, activityCondition };
      const warning = "The activity condition could not be checked. The ordinary conditional-send checks still apply.";
      return { ...result, activityCondition, warning: [result.warning, warning].filter(Boolean).join(" ") };
    };
    // A new conditional receipt is only history once input may have started. A before-input refusal under this
    // option leaves neither a message nor its constraint to re-offer. Existing IDs keep their original history.
    const forgetUnwritten = (result: SendResult): SendResult => {
      if (!opts?.deliverNowOrNotAtAll || result.runnerReceipt || result.inputPhase === "attempted" || result.inputPhase === "written"
        || result.ok || !(result.sent === false || result.inputPhase === "not_reached")) return result;
      // The final attempt can forget a receipt created by an earlier participant in this same fan-out.
      if (admitted) for (const id of ids) {
        const active = this.activeDeliveryAttempts.get(id);
        if (active?.created && active.count === 1) createdIds.add(id);
      }
      const removed = new Set<string>();
      try {
        this.db.transaction(() => {
          for (const id of createdIds) if (!this.hasOtherActiveDeliveryAttempt(id)) {
            const deleted = this.db.prepare("DELETE FROM outbox_entries WHERE outbox_id=? AND delivery_state='failed'").run(id);
            if (deleted.changes) removed.add(id);
          }
        })();
      } catch {
        return { ...result, warning: [result.warning, "The unwritten receipt could not be removed."].filter(Boolean).join(" ") };
      }
      return { ...result, outboxIds: result.outboxIds?.filter(id => !removed.has(id)) };
    };
    try {
      let expected = opts?.expectedIdentity ? expectedConversation(opts.expectedIdentity) : undefined;
      for (const id of ids) {
        const saved = outbox.expectedInput(id);
        if (saved?.expectedIdentity) {
          const bound = expectedConversation(saved.expectedIdentity);
          if (expected && !sameConversation(expected, bound)) throw new DeliveryGuardError("delivery_identity_conflict", "This input ID is bound to another original conversation.");
          expected = bound;
        }
        if (saved?.expectedActivity !== undefined) {
          let bound: ExpectedActivity | null;
          try { bound = expectedActivity(saved.expectedActivity); } catch { bound = null; }
          if (activity && bound && !sameExpectedActivity(activity, bound))
            throw new DeliveryGuardError("delivery_identity_conflict", "This input ID is bound to another activity event.");
          activity = activity === null ? null : bound;
        } else if (activity !== undefined && saved?.expectedIdentity) {
          throw new DeliveryGuardError("delivery_identity_conflict", "This input ID was admitted without an activity condition.");
        }
      }
      if (!expected) return this.sendClassifiedInput(sessionName, text, opts);
      if (sessionName !== expected.sessionName) throw new DeliveryGuardError("expected_identity_mismatch", "The destination must be the expected canonical session.");
      if (!ids.length) ids = [`expected-send-${randomUUID()}`];
      this.db.transaction(() => {
        for (const id of ids) {
          const existed = outbox.getById(id);
          // Remember active custody before identity resolution, including a receipt created by this request.
          if (opts?.deliverNowOrNotAtAll && (existed?.deliveryState === "pending" || existed?.deliveryState === "retained" || existed?.deliveryState === "sending"))
            deliveryStateAtAdmission.set(id, existed.deliveryState);
          const prior = opts?.committedOutboxIds ? outbox.getById(id) : null;
          if (opts?.committedOutboxIds && !prior) throw new DeliveryGuardError("delivery_identity_conflict", "Committed input ID is missing.");
          outbox.bindExpectedIdentity(prior ? { ...prior, outboxId: id, tags: prior.tags ?? undefined, auditPointer: prior.auditPointer ?? undefined } : {
            outboxId: id, senderSession: opts?.actorSession ?? "unknown", destinationSession: sessionName, body: text,
            identityProvenance: opts?.identityProvenance, identityPrincipal: opts?.identityPrincipal,
            ...(opts?.identityText !== undefined ? { identityText: opts.identityText } : {}),
          }, expected!, activity ?? undefined);
          if (activity !== undefined && !opts?.committedOutboxIds) {
            if (!outbox.claimExpectedActivityDelivery(id))
              throw new DeliveryGuardError("delivery_already_attempted", "This activity-bound input may already have been written. Inspect its receipt and the seat before taking further action.");
            activityDeliveryClaims.set(id, existed?.deliveryState === "retained" ? "retained" : "other");
          }
          if (activity === undefined && opts?.deliveryId !== undefined && !opts?.committedOutboxIds && !outbox.runnerPrimary(id)) {
            if (!outbox.claimExpectedActivityDelivery(id))
              throw new DeliveryGuardError("delivery_already_attempted", "This request typed nothing. An earlier send under this delivery ID may already have been typed, or may still be in progress: check its own result, the seat's conversation and its input line. Don't send it again under a new delivery ID because it isn't in the conversation yet; a new ID is a separate, second input, not a retry.");
            activityDeliveryClaims.set(id, existed?.deliveryState === "retained" ? "retained" : "other");
            claimed = true;
          }
          if (!existed) {
            createdIds.add(id);
            if (opts?.deliverNowOrNotAtAll) deliveryStateAtAdmission.set(id, "pending");
          }
        }
      })();
      admitted = true;
      for (const id of ids) {
        const active = this.activeDeliveryAttempts.get(id);
        if (active) active.count++;
        else this.activeDeliveryAttempts.set(id, { count: 1, created: createdIds.has(id) });
        // Identity lookup can outlast the owner. This join must still refuse and leave that owner's receipt intact.
        if (inputInProgress(id)) overlappingIdsAtAdmission.add(id);
      }
      await resolveExpectedConversation(expected, this.sessionRegistry, this.tmuxAdapter, this.contextUsageStore);
      const checkExpectedActivity = activity === undefined ? undefined : (generation: string) => {
        let check: ActivityCondition | "occupant_changed" = "unchecked";
        try {
          if (activity && this.agentActivityStore) check = this.agentActivityStore.compareExpectedActivity(expected!, generation, activity, this.now());
        } catch { /* Missing or unreadable activity leaves the original checks in charge. */ }
        if (check === "occupant_changed")
          throw new DeliveryGuardError("expected_identity_mismatch", "The recorded activity belongs to a different occupant. No further input was written.");
        if (check === "superseded") {
          activityCondition = check;
          throw new DeliveryGuardError(EXPECTED_ACTIVITY_SUPERSEDED, "A newer activity event was accepted for this occupant. This wake is obsolete.");
        }
        if (activityCondition !== "unchecked") activityCondition = check;
      };
      const inputOpts: SendOpts = { ...opts, expectedIdentity: expected, expectedActivity: activity, checkExpectedActivity,
        ...(claimed ? { deliveryClaimed: true } : {}),
        ...(opts?.committedOutboxIds ? {} : { deliveryId: ids[0] }) };
      if (opts?.deliverNowOrNotAtAll) {
        inputOpts.activityDeliveryClaims = activityDeliveryClaims;
        inputOpts.deliveryStateAtAdmission = deliveryStateAtAdmission;
        if ([...activityDeliveryClaims.values()].includes("retained"))
          inputOpts.onInputEffect = (phase, written) => { inputWritten = true; opts.onInputEffect?.(phase, written); };
      }
      // Keep opted-in IDs claimed against either path through settlement, including readiness after the input lease releases.
      if (overlappingIdsAtAdmission.size || ids.some(inputInProgress))
        throw new DeliveryGuardError("delivery_in_progress", "Another attempt owns this input ID until its result settles. No input was written.");
      for (const id of ids) (this.activeDeliveryAttempts.get(id)!.inputAttempts ??= new Map()).set(inputAttempt, opts?.deliverNowOrNotAtAll === true);
      const result = await this.sendClassifiedInput(sessionName, text, inputOpts);
      if (inputWritten || result.runnerReceipt || result.ok || result.inputPhase === "attempted" || result.inputPhase === "written"
        || !(result.sent === false || result.inputPhase === "not_reached"))
        for (const id of ids) this.activeDeliveryAttempts.get(id)!.mayHaveWritten = true;
      // A native-channel admission is asynchronous. There is no last tmux input check on that route.
      if (activity !== undefined && result.runnerReceipt) activityCondition = "unchecked";
      if (result.outcome !== "retained" && result.outcome !== "bridged" && !((activity !== undefined || claimed) && result.runnerReceipt)) {
        try {
          for (const id of ids) {
            if (result.ok) {
              finishInput(id, result.outcome === "rendered-unconfirmed" || (opts?.verify && result.verified !== true) ? "indeterminate" : "delivered", result);
            } else if (result.inputPhase === "attempted" || result.inputPhase === "written") finishInput(id, "indeterminate", result);
            else finishInput(id, result.sent === false || result.inputPhase === "not_reached" ? "failed" : "indeterminate", result);
          }
        } catch {
          for (const id of ids) this.activeDeliveryAttempts.get(id)!.settlementLost = true;
          // The receipt keeps its claim, so this delivery ID types nothing more. Say what the result itself established.
          const finalizeWarning = result.ok
            ? "The input was sent, but its receipt could not be finalized; a repeat under this delivery ID won't type it again."
            : result.inputPhase === "not_reached" && result.sent === false
              ? "Nothing was typed, but the receipt could not be updated, so this delivery ID stays refused. Send the message again under a new delivery ID."
              : "The input may have been written, and its receipt could not be finalized. Read the seat's conversation before sending anything again.";
          result.warning = [result.warning, finalizeWarning].filter(Boolean).join(" ");
        }
      }
      return withActivity(forgetUnwritten({ ...result, identityContract: 1, outboxIds: result.outboxIds ?? ids }));
    } catch (error) {
      // Before-input conditional failures never fall back to an ordinary send.
      const written = inputWritten || (error as { inputWritten?: boolean }).inputWritten;
      const attempted = (error as { inputAttempted?: boolean }).inputAttempted;
      if (admitted && (written || attempted)) for (const id of ids) this.activeDeliveryAttempts.get(id)!.mayHaveWritten = true;
      const result: SendResult = { ok: false, sessionName, identityContract: 1, outboxIds: ids,
        sent: written ? true : attempted ? undefined : false,
        inputPhase: written ? "written" : attempted ? "attempted" : "not_reached",
        reason: (error as { code?: string }).code ?? "expected_identity_unavailable", error: (error as Error).message,
        ...(error instanceof DeliveryGuardError && error.inputReadFailure ? { inputReadFailure: error.inputReadFailure } : {}) };
      let receiptUnconfirmed = false;
      if (admitted) for (const id of ids) {
        try {
          if (outbox.getById(id)) finishInput(id, written || attempted ? "indeterminate" : "failed", result);
        } catch { this.activeDeliveryAttempts.get(id)!.settlementLost = true; receiptUnconfirmed = true; }
      }
      return withActivity(forgetUnwritten({ ...result,
        ...(receiptUnconfirmed ? { warning: written || attempted
          ? "The input may have been written, and its receipt could not be finalized. Read the seat's conversation before sending anything again."
          : "Nothing was typed, but the receipt could not be updated, so this delivery ID stays refused. Send the message again under a new delivery ID." } : {}) }));
    } finally {
      if (admitted) for (const id of ids) {
        const active = this.activeDeliveryAttempts.get(id)!;
        active.inputAttempts?.delete(inputAttempt);
        active.count--;
        if (!active.count) this.activeDeliveryAttempts.delete(id);
      }
    }
  }

  /** Slice 13: type the messages queued for a hook bridge that has no live arm (or, with `nodeId`, every message queued
   *  for that seat), oldest first, each under its own outbox id through the ordinary send path. The daemon runs this on
   *  an interval; a send that finds the bridge unavailable runs it for its seat. */
  async sweepHookBridge(opts: { nodeId?: string } = {}): Promise<Array<{ outboxId: string; result: SendResult }>> {
    // One sweep at a time: the interval's and a send's share the one running sweep, and a sweep asked for while one runs
    // runs once after it.
    if (this.hookBridgeSweep) { this.hookBridgeSweepAgain = true; return this.hookBridgeSweep; }
    this.hookBridgeSweep = (async () => {
      const typed: Array<{ outboxId: string; result: SendResult }> = [];
      do {
        this.hookBridgeSweepAgain = false;
        typed.push(...await this.sweepHookBridgeOnce(opts));
      } while (this.hookBridgeSweepAgain);
      return typed;
    })().finally(() => { this.hookBridgeSweep = null; });
    return this.hookBridgeSweep;
  }

  private async sweepHookBridgeOnce(opts: { nodeId?: string }): Promise<Array<{ outboxId: string; result: SendResult }>> {
    const bridge = this.hookBridge;
    if (!bridge) return [];
    bridge.reconcileUnacked();
    const due = bridge.dueForFallback();
    if (opts.nodeId && !due.some((d) => d.nodeId === opts.nodeId) && !bridge.live(opts.nodeId)) {
      // By the same rule as the poll and the fallback: what a delivery drain holds stays queued (superseded wakes end).
      const ids = bridge.queuedForTyping(opts.nodeId);
      if (ids.length) due.push({ nodeId: opts.nodeId, outboxIds: ids, reason: bridge.unavailable(opts.nodeId) });
    }
    const outbox = new OutboxHandler(this.db);
    const typed: Array<{ outboxId: string; result: SendResult }> = [];
    for (const { nodeId, outboxIds, reason } of due) {
      const saved = new Map(bridge.queued(nodeId).map((row) => [row.outboxId, row]));
      // Oldest first. Each is taken back from the bridge only under the seat's lease, just before it's typed: one the
      // bridge took first isn't typed, and the seat's loop stops there, so nothing is typed twice and nothing behind it
      // overtakes it. Each keeps its own delivery contract: its admission, and the occupant it was queued for.
      for (const outboxId of outboxIds) {
        const entry = outbox.getById(outboxId);
        const row = saved.get(outboxId);
        if (!entry || !row) break;
        // Its body already carries any urgent line; its admission says how the guard admits it. A held message's retry is
        // held again by a drain or a pending restore (#3991), read under the lease and again at the paste. A mode change
        // doesn't hold one the bridge already has: its pass admitted it, and it goes once, as the bridge's waiter would.
        const admitted = row.heldRetry ? this.heldRetryAdmission : undefined;
        // The seat's tmux server didn't answer, or the seat is at a prompt or dialog a send mustn't type into, and nothing was
        // typed: a plain message is put back for the bridge inside the same lease, ahead of anything a waiting poll could claim.
        // Its sender already has the bridge's receipt, so ending it failed would lose it. It's tried again only where the
        // bridge already tries (its next turn boundary, or a later typed-fallback sweep), each typing nothing while the
        // prompt holds; the seat's loop stops at it (below), so nothing behind it overtakes it.
        let keptForBridge = false;
        const keepForBridge = (attempt: SendResult) => {
          const why = attempt.reason === "tmux_unavailable" ? "the seat's tmux server didn't answer, so nothing was typed"
            : attempt.reason === "target_needs_input" ? "the seat is at a prompt or dialog, so nothing was typed" : null;
          if (why && attempt.sent === false && attempt.inputPhase === "not_reached"
            && !row.queueWake && !outboxId.startsWith(WATCHDOG_OCCURRENCE_PREFIX)) {
            keptForBridge = bridge.queued(nodeId).some((queued) => queued.outboxId === outboxId)
              || bridge.requeue(nodeId, entry.destinationSession, row, why);
          }
        };
        const result = await this.send(entry.destinationSession, entry.body, { committedOutboxIds: [outboxId],
          hookBridgeFallback: { nodeId, reason, admission: row.admission, whileLeased: keepForBridge }, actorSession: entry.senderSession,
          wake: { decider: "hook-bridge-fallback", kind: "message", subject: outboxId, evidenceKey: "fallback" },
          ...(entry.auditPointer ? { auditPointer: entry.auditPointer } : {}),
          ...(admitted ? { retryAdmission: () => admitted(entry.destinationSession) } : {}) });
        if (result.reason === "hook_bridge_claimed") break;
        // That retry wasn't admitted, and nothing was written. Refused under the lease, it's still queued for the bridge;
        // refused at the paste, after the handback, it goes back to the held list, where its pass delivers it once.
        if (result.reason === HELD_RETRY_NOT_ADMITTED && result.sent !== true && result.inputPhase === "not_reached") {
          if (!bridge.queued(nodeId).some((queued) => queued.outboxId === outboxId)) outbox.retainUnwritten(outboxId);
          continue;
        }
        // A drain that began since the selection holds it: untouched, and what's behind it may still go.
        if (result.reason === "delivery_drain_held") continue;
        // The seat's tmux server didn't answer, and nothing was typed: a plain message stays the bridge's (put back if the
        // handback had taken it), for a later turn boundary or sweep to deliver once, with every check. A queue wake isn't
        // kept, an explicit (drain-exempt) one included (the wake ladder sends it again), nor a watchdog duty (its own receipt retries it, and never late). The seat's
        // loop stops, so nothing behind it overtakes it.
        if (keptForBridge) break;
        // Its wake no longer applies: ended not delivered at the handback.
        if (result.reason === "draft_wake_superseded" && result.sent === false) { typed.push({ outboxId, result }); continue; }
        if (result.reason === "guard_target_changed" && result.sent === false) {
          bridge.abandon(nodeId, entry.destinationSession, outboxId, "it was queued for an earlier occupant of the seat, which is gone");
          typed.push({ outboxId, result });
          continue;
        }
        if (result.outcome !== "retained") {
          outbox.finalizeDelivery(outboxId, result.ok && result.outcome !== "rendered-unconfirmed" ? "delivered"
            : result.ok || result.inputPhase === "attempted" || result.inputPhase === "written" ? "indeterminate" : "failed");
        }
        // Its sender's record (a queue wake's nudge result) reads how it actually ended.
        bridge.typedEnd(outboxId, result);
        typed.push({ outboxId, result });
      }
    }
    return typed;
  }

  /** A hook-bridge fallback takes its row back from the bridge under the seat's lease, just before typing it. Null when
   *  it may type; otherwise why it doesn't: the row was queued for an occupant who's gone (it isn't typed into the new
   *  one), or the bridge's waiter took it first. */
  private takeFromHookBridge(sessionName: string, ids: string[], opts?: SendOpts): SendResult | null {
    const fallback = opts?.hookBridgeFallback;
    if (!fallback) return null;
    const outboxId = ids[0]!;
    const entry = new OutboxHandler(this.db).getById(outboxId);
    const target = this.tmuxAdapter.deliveryGuard!.target(sessionName);
    if (entry?.guardBinding && JSON.stringify(entry.guardBinding) !== JSON.stringify(target)) {
      return { ok: false, sessionName, sent: false, inputPhase: "not_reached", reason: "guard_target_changed", error: "This message was queued for another occupant of the seat; no input written." };
    }
    const refused = this.hookBridge?.handbackRefusal(fallback.nodeId, outboxId);
    if (refused === "drained") {
      return { ok: false, sessionName, sent: false, inputPhase: "not_reached", reason: "delivery_drain_held", error: "The seat's rig is in a delivery drain; this message stays queued until it ends." };
    }
    if (refused === "superseded") {
      return { ok: false, sessionName, sent: false, inputPhase: "not_reached", reason: "draft_wake_superseded", error: "The queue wake is no longer applicable; it ended not delivered, and nothing was typed." };
    }
    if (!this.hookBridge?.releaseForTyping(fallback.nodeId, sessionName, outboxId, fallback.reason)) {
      return { ok: false, sessionName, sent: false, inputPhase: "not_reached", reason: "hook_bridge_claimed", error: "The seat's hook bridge took this message first; nothing typed." };
    }
    return null;
  }

  sendNativeWake(sessionName: string, question: string, requestId: string, actorSession: string): Promise<SendResult> {
    return this.send(sessionName, question, { nativeWake: true, deliveryId: requestId, actorSession });
  }

  private inputRoute(nodeId: string): "typed" | "native" {
    if (!(this.db.prepare("PRAGMA table_info(nodes)").all() as { name: string }[]).some(column => column.name === "input_route")) return "typed";
    return (this.db.prepare("SELECT input_route FROM nodes WHERE id=?").get(nodeId) as { input_route: "typed" | "native" } | undefined)?.input_route ?? "typed";
  }

  private nativeResult(sessionName: string, receipt: import("./outbox-handler.js").RunnerReceipt): SendResult {
    const rejected = receipt.stage === "rejected";
    return { ok: !rejected, sessionName, verified: false, outboxIds: receipt.memberIds ?? [receipt.requestId], runnerReceipt: receipt,
      ...(!receipt.reconciliation && !receipt.result?.submissionUnknown && (receipt.stage === "submitted" || receipt.stage === "completed") ? { sent: true } : rejected ? { sent: false } : {}),
      reason: receipt.reconciliation ?? `native_${receipt.stage}` };
  }

  private admitNative(sessionName: string, text: string, opts: SendOpts | undefined, ids: string[]): SendResult {
    const target = this.tmuxAdapter.deliveryGuard!.target(sessionName);
    if (!this.runnerChannel) throw new RunnerChannelError("runner_unavailable", "Native channel unavailable; no input offered.");
    const primary = new OutboxHandler(this.db).getById(ids[0]!);
    if (primary?.guardBinding && JSON.stringify(primary.guardBinding) !== JSON.stringify(target))
      throw new DeliveryGuardError("guard_target_changed", "The retained native input belongs to another occupant; no input offered.");
    opts?.beforeWrite?.();
    const receipt = this.runnerChannel.admit(target.nodeId, { outboxId: ids[0]!, senderSession: opts?.committedOutboxIds ? primary?.senderSession ?? "unknown" : opts?.actorSession ?? "unknown",
      destinationSession: sessionName, body: opts?.committedOutboxIds ? primary?.body ?? text : text, kind: opts?.nativeWake ? "wake" : "input", inputRoute: "native", payload: opts?.nativeWake ? { question: text } : { text },
      ...(ids.length > 1 ? { memberIds: ids } : {}),
      auditPointer: opts?.auditPointer, identityProvenance: opts?.identityProvenance, identityPrincipal: opts?.identityPrincipal });
    return this.nativeResult(sessionName, receipt);
  }

  private async sendClassifiedInput(sessionName: string, text: string, opts?: SendOpts): Promise<SendResult> {
    // Explicit key/editor operations are not native model prompts. Pi's reserved compaction
    // control keeps its existing guarded editor path; ordinary OpenRig notices still select native.
    const typedControl = opts?.dangerouslyInteract === true || opts?.submitOnly === true || opts?.typedExactly === true
      || opts?.openrigNotice === true && /^\/openrig-compact ([\w-]+)$/.test(text) && this.getSessionMeta(sessionName).runtime === "pi";
    // A bridge handback continues its original typed attempt; a changed preference selects new messages only.
    const inputRoute = (nodeId: string): "typed" | "native" => typedControl || opts?.hookBridgeFallback ? "typed" : this.inputRoute(nodeId);
    const history = new OutboxHandler(this.db);
    const inputId = opts?.committedOutboxIds?.[0] ?? opts?.deliveryId;
    const primaryId = inputId ? history.runnerPrimary(inputId) : null;
    const previous = primaryId ? history.runnerReceipt(primaryId) : null;
    if (primaryId && !previous) return { ok: false, sessionName, reason: "native_receipt_unavailable", error: "Native operation evidence unavailable; no input offered." };
    if (previous?.erasedAt) return { ok: false, sessionName, reason: "runner_receipt_erased", error: "Native request content was erased; no input offered." };
    if (previous && typedControl) return { ok: false, sessionName, sent: false, reason: "delivery_identity_conflict",
      error: "This request ID already selects native input; use a new request ID for terminal control." };
    if (previous) {
      const entry = history.getById(previous.requestId)!;
      if (entry.destinationSession !== sessionName || !opts?.committedOutboxIds && entry.senderSession !== (opts?.actorSession ?? "unknown")
        || (previous.payload.text ?? previous.payload.question) !== text || (opts?.nativeWake ? "wake" : "input") !== previous.kind || opts?.committedOutboxIds && JSON.stringify(previous.memberIds ?? [previous.requestId]) !== JSON.stringify(opts.committedOutboxIds))
        return { ok: false, sessionName, sent: false, reason: "delivery_identity_conflict", error: "This request ID names different input or target." };
      return this.nativeResult(sessionName, previous);
    }
    // Preferences select new requests. Retained IDs keep their recorded route; a legacy unmarked held row is typed.
    const checkRetainedRoutes = (selected: "typed" | "native", selectedIds: readonly string[]) => {
      for (const id of selectedIds) {
        const kind = history.inputKind(id);
        if (kind && kind !== (opts?.nativeWake ? "wake" : "input"))
          throw new DeliveryGuardError("delivery_identity_conflict", "This delivery ID selects a different native kind; use a new request ID.");
        const recorded = history.inputRoute(id);
        const entry = recorded === null && selected === "native" ? history.getById(id) : null;
        const saved = recorded ?? (entry && ["retained", "retired"].includes(entry.deliveryState) ? "typed" : null);
        if (saved && saved !== selected) throw new DeliveryGuardError("delivery_identity_conflict",
          `This delivery ID selects ${saved} input; use a new request ID to select ${selected} input.`);
      }
    };
    const guard = this.tmuxAdapter.deliveryGuard;
    const targetNode = guard?.maybeTarget(sessionName)?.nodeId;
    if (opts?.nativeWake && (!targetNode || inputRoute(targetNode) !== "native"))
      return { ok: false, sessionName, sent: false, reason: "native_route_required", error: "A live native wake requires this seat's native input route." };
    if (!guard && this.getSessionMeta(sessionName).nodeId && inputRoute(this.getSessionMeta(sessionName).nodeId!) === "native")
      return { ok: false, sessionName, sent: false, reason: "guard_unavailable", error: "Native admission requires the delivery guard." };
    const saved = opts?.hookBridgeFallback?.admission;
    const admission: AdmissionInput = saved ? { source: saved.source, urgent: saved.urgent, override: false }
      : { source: opts?.openrigNotice ? "openrig" : "agent", urgent: !!opts?.urgent, override: opts?.dangerouslyInteract === true };
    const superseded = (): SendResult => ({ ok: false, sessionName, sent: false, inputPhase: "not_reached",
      reason: "draft_wake_superseded", error: "The queue notification is no longer applicable; no input written." });
    if (!guard) {
      try {
        const nodeId = this.getSessionMeta(sessionName).nodeId;
        checkRetainedRoutes(nodeId ? inputRoute(nodeId) : "typed", opts?.committedOutboxIds ?? (opts?.deliveryId ? [opts.deliveryId] : []));
      } catch (error) {
        return { ok: false, sessionName, sent: false, reason: (error as { code?: string }).code ?? "guard_unavailable", error: (error as Error).message };
      }
      // No guard, so no recorded delivery to read back: a caller already gone ends the send here.
      if (callerSignal(opts)?.aborted) return callerCancelled(sessionName);
      const members = opts?.recheckMembers?.(() => false, false);
      if (members === false || opts?.notificationCurrent?.() === false) return superseded();
      const result = await this.sendUnguarded(sessionName, members?.text ?? text,
        members ? { ...opts, committedOutboxIds: members.outboxIds } : opts);
      if (result.ok && result.sent !== false) {
        await this.reconcileStartupReadiness(sessionName).catch(() => {});
      }
      return result;
    }
    const outbox = new OutboxHandler(this.db);
    let ids = opts?.committedOutboxIds ?? [opts?.deliveryId ?? `guard-send-${randomUUID()}`];
    // A combined wake's members are re-checked under the lease, against the configuration that decides this send.
    const recheck = (held: boolean) => opts?.recheckMembers?.((input) => guard.holdsInput(guard.target(sessionName).nodeId, input), held) ?? null;
    const retainedResult = (reason = "typing_guard_enabled"): SendResult => ({ ok: true, sessionName, outcome: "retained", sent: false, verified: false,
      outboxIds: ids, reason, warning: `Retained, not delivered. Inspect with rig seat held-messages ${sessionName}; changing protection does not replay held messages.` });
    try {
      if (opts?.committedOutboxIds) {
        const target = guard.target(sessionName);
        for (const id of opts.committedOutboxIds) {
          const entry = outbox.getById(id);
          if (!entry || entry.destinationSession !== sessionName) throw new Error("Committed wake target/ID mismatch");
          if (entry.guardBinding && JSON.stringify(entry.guardBinding) !== JSON.stringify(target)) {
            return { ok: false, sessionName, sent: false, reason: "guard_target_changed", error: "Committed wake recipient identity changed; no input written." };
          }
        }
      }
      if (callerSignal(opts)?.aborted) return callerCancelled(sessionName);
      // #1084 — the idle wait must not occupy the seat's serial lease: a long
      // --wait-for-idle inside guard.operation holds up other sends and queue
      // creates to this seat for the whole wait. The lease-free wait, main's
      // quick refusals ahead of it, and the occupant binding all live in
      // preWaitForIdle; the lease is entered only for the idle re-check +
      // write. A null return means go through guard.operation exactly as on
      // main (guard held, target unresolvable, or a quick refusal).
      let sendOpts = opts;
      if (opts?.waitForIdleMs !== undefined && !opts.submitOnly && !opts.preWaitedIdle && inputRoute(guard.target(sessionName).nodeId) !== "native") {
        const pre = await this.preWaitForIdle(sessionName, opts, guard);
        if (pre === null) {
          // Fall through with today's path (in-lease wait / retain / throw).
        } else if (!pre.ok) {
          return pre.failure;
        } else {
          // Occupant check (review round 3): the lease starts only after the
          // pre-wait, so refuse here when the seat changed hands meanwhile —
          // exactly as main refuses with guard_target_changed. Retention must
          // not adopt the new occupant either, so this runs before operation.
          const current = guard.target(sessionName);
          if (JSON.stringify(pre.bound) !== JSON.stringify(current)) {
            return {
              ok: false,
              sessionName,
              sent: false,
              inputPhase: "not_reached",
              reason: "guard_target_changed",
              error: "Input target/occupant changed; no input written.",
              activity: pre.evidence.activity,
              waitedMs: pre.evidence.waitedMs,
              attempts: pre.evidence.attempts,
            };
          }
          sendOpts = { ...opts, preWaitedIdle: pre.evidence, preWaitBound: pre.bound };
        }
      }
      let bridgeWarning: string | undefined;
      // A hook-bridge fallback settles its own row inside this lease (bridge.requeue), before a waiting poll can claim another.
      const whileLeased = <A extends unknown[]>(attempt: (...args: A) => Promise<SendResult>) => async (...args: A): Promise<SendResult> => {
        const settled = await attempt(...args);
        opts?.hookBridgeFallback?.whileLeased?.(settled);
        return settled;
      };
      const result = await guard.operation<SendResult>(sessionName, whileLeased(async () => {
        // A held message's retry re-reads its own admission here, under the lease, before any route is chosen.
        if (opts?.retryAdmission) {
          let admitted = false;
          try { admitted = opts.retryAdmission(); } catch { /* a check that can't be read keeps the message held */ }
          if (!admitted) return heldRetryNotAdmitted(sessionName);
        }
        if (opts?.retryAdmissionAsync) {
          let admitted = false;
          try { admitted = await opts.retryAdmissionAsync(); } catch { /* a check that can't be read keeps the message held */ }
          if (!admitted) return heldRetryNotAdmitted(sessionName);
        }
        const taken = this.takeFromHookBridge(sessionName, ids, opts);
        if (taken) return taken;
        const members = recheck(false);
        if (members === false || opts?.notificationCurrent?.() === false) return superseded();
        const memberText = members?.text ?? text;
        const memberOpts = members ? { ...sendOpts, committedOutboxIds: members.outboxIds } : sendOpts;
        const currentIds = memberOpts?.committedOutboxIds ?? ids;
        const route = inputRoute(guard.target(sessionName).nodeId);
        if (memberOpts?.nativeWake && route !== "native")
          return { ok: false, sessionName, sent: false, reason: "native_route_required", error: "A live native wake requires this seat's native input route." };
        checkRetainedRoutes(route, currentIds);
        if (route === "native") {
          if (memberOpts?.expectedIdentity) {
            const original = await resolveExpectedConversation(memberOpts.expectedIdentity, this.sessionRegistry, this.tmuxAdapter, this.contextUsageStore);
            original.assertCurrent();
          }
          if (callerSignal(memberOpts)?.aborted) return callerCancelled(sessionName);
          if (memberOpts?.deliverNowOrNotAtAll) return { ok: false, sessionName, sent: false, inputPhase: "not_reached",
            reason: "native_input_pending", error: "Native input would have to wait for the runner to take it. No input was offered or retained." };
          return this.admitNative(sessionName, memberText, memberOpts, currentIds);
        }
        // Same-sender order before the hook bridge can take this send: while the sender's earlier message is still owed to
        // the draft, this one goes through the guarded delivery, which records it and holds it behind that one. At a seat
        // without the draft-aware checks, only a message held for a person's draft is owed so (holdsBehindEarlier).
        if (this.guardedDelivery && !memberOpts?.submitOnly && !memberOpts?.dangerouslyInteract) {
          const guardIds = memberOpts?.committedOutboxIds ?? [memberOpts?.expectedIdentity && memberOpts.deliveryId ? memberOpts.deliveryId : `guard-send-${randomUUID()}`];
          if (this.guardedDelivery.holdsBehindEarlier(guard.target(sessionName), memberText, memberOpts ?? {}, guardIds)) {
            if (callerSignal(memberOpts)?.aborted) return callerCancelled(sessionName);
            return this.guardedDelivery.send(sessionName, memberText, memberOpts ?? {}, guardIds);
          }
        }
        // Slice 13: an occupant launched with its hook bridge gets the message at its next turn boundary, nothing typed.
        // Admission (hold, the levels) has already decided above. With no live arm, it's typed, with a warning; messages
        // already queued go first, so a send never overtakes them.
        const bridge = this.hookBridge;
        // Only a plain message is bridged (see bridgeable): everything else is typed, where its checks run.
        if (bridge && bridgeable(memberText, memberOpts)) {
          const target = guard.target(sessionName);
          const routed = bridge.routes(target);
          // Messages already queued that a typed send would take now go first: a new one goes behind them even when
          // the bridge no longer routes (an opt-out after they were queued).
          const ahead = bridge.queuedForTyping(target.nodeId).length > 0;
          if (routed || ahead) {
            // As the typed path checks before typing: a caller gone while it waited for the lease, and an automatic
            // wake its queue row no longer wants (an explicit notice isn't subject to it), queue nothing.
            if (callerSignal(memberOpts)?.aborted) return callerCancelled(sessionName);
            const bridgeIds = memberOpts?.committedOutboxIds ?? ids;
            if (memberOpts?.queueWake && !memberOpts.drainExempt && this.queueWakeApplicable) {
              const outbox = new OutboxHandler(this.db);
              const facts = memberOpts.committedOutboxIds ? bridgeIds.map((id) => outbox.getById(id)).filter((e): e is NonNullable<typeof e> => !!e)
                : [{ outboxId: bridgeIds[0]!, auditPointer: memberOpts.auditPointer ?? null, destinationSession: sessionName }];
              let applicable = true;
              try { applicable = this.queueWakeApplicable(facts); } catch (error) {
                console.error(`[hook-bridge] ${sessionName}'s queue wake couldn't be read; delivering:`, error);
              }
              if (!applicable) return { ok: true, sessionName, outcome: "retained" as const, sent: false, verified: false, inputPhase: "not_reached" as const,
                reason: "draft_wake_superseded", error: "The queue wake is no longer applicable; nothing was queued or typed.",
                warning: "Held, not delivered. Retry the current request when the input is free; no saved callback or message is replayed automatically." };
            }
            const queueOpts = { ...(memberOpts ?? {}), admission };
            // A deposit that queued nothing (an id already settled) isn't reported queued: the send goes on as it would
            // without the bridge.
            if (routed && bridge.live(target.nodeId)) {
              const queued = bridge.deposit(target, sessionName, memberText, queueOpts, bridgeIds);
              if (queued) return queued;
            } else {
              const reason = routed ? bridge.unavailable(target.nodeId) : "the seat no longer routes through it";
              const queued = ahead ? bridge.deposit(target, sessionName, memberText, queueOpts, bridgeIds) : null;
              if (queued) {
                setImmediate(() => { void this.sweepHookBridge({ nodeId: target.nodeId }).catch(() => {}); });
                return { ...queued, warning: `${sessionName}'s hook bridge isn't available (${reason}): this message is typed after the ones already queued for it.` };
              }
              if (routed) {
                bridgeWarning = `${sessionName}'s hook bridge isn't available (${reason}): delivered by typing instead.`;
                memberOpts?.onHookBridgeUnavailable?.(reason);
              }
            }
          }
        }
        if (this.guardedDelivery && !memberOpts?.submitOnly && !memberOpts?.dangerouslyInteract && guard.needsInputCheck(sessionName)) {
          if (callerSignal(memberOpts)?.aborted) return callerCancelled(sessionName);
          return this.guardedDelivery.send(sessionName, memberText, memberOpts ?? {},
            memberOpts?.committedOutboxIds ?? [memberOpts?.expectedIdentity && memberOpts.deliveryId ? memberOpts.deliveryId : `guard-send-${randomUUID()}`]);
        }
        // An overlapping opted-in retry still checks custody with the guard off. Skip composer checks here;
        // fresh requests (including this attempt's fresh activity claims) keep the ordinary unguarded path.
        if (this.guardedDelivery && memberOpts?.deliverNowOrNotAtAll && !guard.needsInputCheck(sessionName) && currentIds.some(id => {
          const state = outbox.getById(id)?.deliveryState;
          const admittedState = memberOpts.deliveryStateAtAdmission?.get(id);
          return !!admittedState && (admittedState !== "pending" || state !== "pending")
            || memberOpts.activityDeliveryClaims?.get(id) === "retained" || state === "retained"
            || state === "sending" && !memberOpts.activityDeliveryClaims?.has(id);
        })) return this.guardedDelivery.send(sessionName, memberText, memberOpts, currentIds, false);
        // The held-message pass trying again a plain message held for a person's draft: through the same guarded delivery
        // that held it, as at a draft-aware seat, so its record settles by this attempt's outcome (delivered once typed,
        // held again while a person's draft is still there). Ordinary delivery runs inside it, with the draft rule below.
        // Either retry carries its hold (keepsPersonDraft): it's typed only into an input box that reads empty, so losing
        // sight of the person (their terminal detached, a daemon restart) never releases it into the same draft.
        const hold = memberOpts?.committedOutboxIds?.length ? this.personDraftHold(memberOpts.committedOutboxIds, outbox) : undefined;
        const heldOpts = hold ? { ...memberOpts, keepsPersonDraft: hold } : memberOpts;
        if (this.guardedDelivery && memberOpts?.retryAdmission && !memberOpts.queueWake && hold)
          return this.guardedDelivery.send(sessionName, memberText, heldOpts ?? {}, currentIds, false);
        const sent = await this.sendUnguarded(sessionName, memberText, heldOpts);
        // A draft identified as a person's kept this message out of the input, with nothing typed (sendUnguarded). It's held
        // as a draft-aware seat holds a message for a draft, through the same guarded delivery's records and wording, and
        // the held-message passes try it again once the draft has ended. A send that must go now or not at all isn't held.
        if ((sent.personDraft || sent.personDraftHold) && sent.sent === false && this.guardedDelivery && !memberOpts?.deliverNowOrNotAtAll) {
          if (callerSignal(memberOpts)?.aborted) return callerCancelled(sessionName);
          return this.guardedDelivery.send(sessionName, memberText, heldOpts ?? {}, memberOpts?.committedOutboxIds
            ?? [memberOpts?.expectedIdentity && memberOpts.deliveryId ? memberOpts.deliveryId : `guard-send-${randomUUID()}`], false, sent);
        }
        return sent;
      }), whileLeased(async target => {
        if (opts?.submitOnly) return { ok: false, sessionName, sent: false, reason: "typing_guard_enabled", error: "Typing guard prevents submit-only; no Enter was sent." };
        if (opts?.deliverNowOrNotAtAll) return { ok: false, sessionName, sent: false, inputPhase: "not_reached",
          reason: "typing_guard_enabled", error: "Typing guard requires this send to wait. No input or expected-identity constraint was retained." };
        // Nothing is retained yet: a caller that went away while this send waited for the lease ends it here.
        if (callerSignal(opts)?.aborted) return callerCancelled(sessionName);
        const taken = this.takeFromHookBridge(sessionName, ids, opts);
        if (taken) return taken;
        const members = recheck(true);
        if (members === false || opts?.notificationCurrent?.() === false) return superseded();
        if (members) ids = members.outboxIds;
        const route = inputRoute(target.nodeId);
        if (opts?.nativeWake && route !== "native")
          return { ok: false, sessionName, sent: false, reason: "native_route_required", error: "A live native wake requires this seat's native input route." };
        checkRetainedRoutes(route, ids);
        this.db.transaction(() => {
          for (const id of ids) {
            const prior = opts?.committedOutboxIds ? outbox.getById(id) : null;
            if (opts?.committedOutboxIds && (!prior || prior.destinationSession !== sessionName)) throw new Error("Committed wake target/ID mismatch");
            outbox.retain(prior ? { ...prior, outboxId: id, tags: prior.tags ?? undefined, auditPointer: prior.auditPointer ?? undefined } : {
              outboxId: id, senderSession: opts?.actorSession ?? "unknown", destinationSession: sessionName, body: text, auditPointer: opts?.auditPointer,
              identityProvenance: opts?.identityProvenance, identityPrincipal: opts?.identityPrincipal, ...(opts?.urgent ? { urgency: "urgent" } : {}),
            }, target, !!opts?.committedOutboxIds, { sameSend: ids });
            outbox.bindInputRoute({ outboxId: id, senderSession: prior?.senderSession ?? opts?.actorSession ?? "unknown",
              destinationSession: sessionName, body: prior?.body ?? text }, inputRoute(target.nodeId), opts?.nativeWake ? "wake" : "input");
          }
        })();
        // P2: observed only after the retention above committed; a submit-only
        // refusal or a failed retention never reaches here. Never delivery evidence.
        if (this.captureObserver) {
          safeRecord(this.captureObserver, {
            seam: "retained_no_write",
            attemptId: randomUUID(),
            binding: { sessionName, nodeId: target.nodeId, occupant: target.occupant, pane: target.pane },
            runtime: null,
            sentHash: hashSentText(text),
            pre: { state: "not_requested" },
            post: { state: "not_requested" },
            regexResult: { outcome: "retained", reason: "typing_guard_enabled" },
            completedAt: this.now().toISOString(),
          });
        }
        return retainedResult();
      }), admission, { deliverNowOrNotAtAll: opts?.deliverNowOrNotAtAll });
      if (bridgeWarning) result.warning = [bridgeWarning, result.warning].filter(Boolean).join(" ");
      if (result.ok && result.sent !== false) {
        await this.reconcileStartupReadiness(sessionName).catch(() => {});
      }
      return result;
    } catch (error) {
      // A refusal thrown after the text was written (for example a guard check before Enter) is not "nothing sent".
      if ((error as { inputWritten?: boolean }).inputWritten === true) {
        // Only a throw before the Enter key reached the adapter positively means Enter was never sent.
        const enter = (error as { enterAttempted?: boolean }).enterAttempted === true ? "the submission (Enter) outcome is unconfirmed" : "Enter was not sent";
        // A write over an unreadable earlier leftover keeps its warning that the two may have joined (I744j).
        const joined = (error as { joinedWarning?: string }).joinedWarning;
        return { ok: false, sessionName, sent: true, outcome: "failed", inputPhase: "written", ...(joined ? { warning: joined } : {}),
          ...(error instanceof DeliveryGuardError && error.inputReadFailure ? { inputReadFailure: error.inputReadFailure } : {}), reason: (error as { code?: string }).code ?? "submit_refused",
          error: `Text was written to '${sessionName}' but ${enter}: ${(error as Error).message}` };
      }
      // A throw after the text write was issued: whether it landed is unknown, so it is not "nothing sent" either.
      if ((error as { inputAttempted?: boolean }).inputAttempted === true) {
        const joined = (error as { joinedWarning?: string }).joinedWarning;
        return { ok: false, sessionName, outcome: "failed", inputPhase: "attempted", ...(joined ? { warning: joined } : {}),
          ...(error instanceof DeliveryGuardError && error.inputReadFailure ? { inputReadFailure: error.inputReadFailure } : {}), reason: (error as { code?: string }).code ?? "delivery_indeterminate",
          error: `A text write to '${sessionName}' was issued, but its result was lost: ${(error as Error).message}` };
      }
      const noInputCode = error instanceof OutboxHandlerError && error.code === "retained_quota_full" ? "retained_quota_full" as const
        : error instanceof DeliveryGuardError && error.code === "terminal_seat" ? "terminal_seat" as const : undefined;
      return { ok: false, sessionName, sent: false, reason: (error as { code?: string }).code ?? "guard_unavailable", error: (error as Error).message,
        ...(error instanceof DeliveryGuardError && error.inputReadFailure ? { inputReadFailure: error.inputReadFailure } : {}),
        ...(opts?.deliverNowOrNotAtAll && error instanceof DeliveryGuardError && error.code === "delivery_in_progress" ? { inputPhase: "not_reached" as const } : {}),
        ...(noInputCode ? { noInputCode, inputPhase: "not_reached" as const } : {}) };
    }
  }

  /**
   * #1084/#1103: lease-free idle wait before the serial lease, so a long
   * --wait-for-idle holds up no other send or queue create to this seat.
   * Returns the wait evidence plus the occupant bound before the wait (both
   * threaded into the leased send), a failure result using main's exact
   * reasons, or null when the send must go through guard.operation exactly
   * as on main. Order matters: typing-guard decision first, then main's
   * quick refusals (runtime identity, wait validations, session probe),
   * then the wait. Only the lookups sit inside try: a late throw surfaces
   * instead of silently running a second full wait inside the lease.
   */
  private async preWaitForIdle(
    sessionName: string,
    opts: SendOpts,
    guard: SeatDeliveryGuard,
  ): Promise<
    | { ok: true; evidence: NonNullable<SendOpts["preWaitedIdle"]>; bound: GuardTarget }
    | { ok: false; failure: SendResult }
    | null
  > {
    const timeoutMs = opts.waitForIdleMs;
    if (timeoutMs === undefined) return null;
    let meta: {
      runtime: string | null; attachmentType: string | null; nodeId: string | null;
      pane: string | null; occupant: string | null; resumeToken: string | null; rotation: ClaudeResumeRotation | null;
    };
    let bound: GuardTarget;
    try {
      const preTarget = guard.maybeTarget(sessionName);
      if (!preTarget) return null;
      const prePref = guard.preference(preTarget.nodeId);
      // Hold mode retains in the lease, and draft-aware mode reads the input there first and returns its
      // immediate result (held, or refused with its reason): neither takes the lease-free wait. A
      // draft-aware send whose input is empty waits for idle inside the lease, as before this wait existed.
      if (prePref.effective || prePref.desired || prePref.desiredMode === "draft-aware" || prePref.effectiveMode === "draft-aware") return null;
      meta = this.getSessionMeta(sessionName);
      bound = guard.target(sessionName);
      sessionName = bound.session;
    } catch {
      return null;
    }
    // External CLI seats never wait: main refuses them before anything else,
    // and a probe or wait would only delay that refusal (or mistake it for
    // an absent session).
    if (seatInboundTransport(resolveSeatKind(meta.attachmentType)) === "none") {
      return { ok: false, failure: {
        ok: false,
        sessionName,
        reason: "transport_unavailable",
        error: `Session '${sessionName}' is attached as an external CLI node. Inbound tmux transport is unavailable for this target.`,
        sent: false, inputPhase: "not_reached",
      } };
    }
    const runtime = meta.runtime;
    if (runtime && runtime !== "terminal" && runtime !== "claude-code") {
      const unverified = await this.unverifiedShellForeground(sessionName, runtime, meta.pane, meta.resumeToken, meta.rotation);
      if (unverified) {
        return { ok: false, failure: {
          ok: false,
          sessionName,
          sent: false,
          inputPhase: "not_reached",
          reason: "target_runtime_unverified",
          error: `Refused: '${sessionName}' reports ${unverified} as the foreground command, but OpenRig could not verify its expected ${runtime} agent in the bound pane. The agent may still be running behind a wrapper. No text was sent. Delivery depends on verifying the bound pane and its input-owning agent; a live process alone is insufficient. Check what is running in the pane with rig capture <session>; if the agent has exited to its shell, start it again before resending.${runtime === "codex" ? await this.codexRefusalDetail(sessionName, meta.pane, meta.resumeToken, meta.rotation) : ""}`,
        } };
      }
    }
    if (opts.force) {
      return { ok: false, failure: {
        ok: false,
        sessionName,
        reason: "invalid_wait_for_idle",
        error: "--wait-for-idle cannot be combined with force. No text was sent.",
        sent: false,
      } };
    }
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      return { ok: false, failure: {
        ok: false,
        sessionName,
        reason: "invalid_wait_for_idle",
        error: "waitForIdleMs must be a positive number. No text was sent.",
        sent: false,
      } };
    }
    try {
      const target = this.absenceProbeTarget(sessionName);
      const observedAt = this.now().toISOString();
      const probe = await this.tmuxAdapter.probeSession(sessionName);
      if (probe.state === "absent") {
        this.recordSessionMissingVerdict(target, observedAt);
        return { ok: false, failure: {
          ok: false,
          sessionName,
          reason: "session_missing",
          error: `Session '${sessionName}' not found: tmux reports no session with this name. No text was sent. Check available sessions with: rig ps --nodes`,
          sent: false, inputPhase: "not_reached",
        } };
      }
      if (probe.state === "transport_unavailable") {
        return { ok: false, failure: {
          ok: false,
          sessionName,
          reason: "tmux_unavailable",
          error: `The tmux server could not be reached (${probe.cause}). Whether session '${sessionName}' exists was not determined. No text was sent.`,
          sent: false, inputPhase: "not_reached",
        } };
      }
    } catch (err) {
      return { ok: false, failure: {
        ok: false,
        sessionName,
        reason: "tmux_unavailable",
        error: `The tmux session probe failed unexpectedly (${err instanceof Error ? err.message : String(err)}). Whether session '${sessionName}' exists was not determined. No text was sent.`,
        sent: false, inputPhase: "not_reached",
      } };
    }
    const deadlineAt = this.monotonicNow() + timeoutMs;
    const preWait = await this.waitForIdle({
      sessionName,
      runtime: meta.runtime,
      attachmentType: meta.attachmentType,
      timeoutMs,
      binding: { sessionName, nodeId: meta.nodeId, occupant: meta.occupant, pane: meta.pane },
      privateInput: opts.dangerouslyInteract === true,
      readinessFromPaneOnly: opts.readinessFromPaneOnly === true,
      postCompactTurnBoundary: opts.postCompactTurnBoundary === true,
      allowDraft: opts.allowDraftWhileIdle === true,
      allowUnknown: opts.allowUnknownWhileIdle === true,
      signal: callerSignal(opts), cancelledBy: "caller",
      deliverNowOrNotAtAll: opts.deliverNowOrNotAtAll,
    });
    if (!preWait.ok) {
      return { ok: false, failure: {
        ok: false,
        sessionName,
        reason: preWait.reason,
        error: preWait.error,
        sent: false,
        inputPhase: "not_reached",
        activity: preWait.activity,
        waitedMs: preWait.waitedMs,
        attempts: preWait.attempts,
      } };
    }
    return { ok: true, evidence: { activity: preWait.activity, waitedMs: preWait.waitedMs, attempts: preWait.attempts, deadlineAt }, bound };
  }

  private async sendUnguarded(sessionName: string, text: string, opts?: SendOpts): Promise<SendResult> {
    sessionName = physicalSessionName(this.db, sessionName);
    // Assigned in capturePreVerify (a closure), so its type is stated rather than narrowed from null.
    let preVerifyContent = null as string | null;
    // A recovery below that submits OpenRig's own earlier text puts it in the pane after the verify baseline was read.
    let verifyBaselineStale = false;
    const sessionMeta = this.getSessionMeta(sessionName);
    let checkedIdentity: ExpectedConversation | undefined;
    let originalCheck: Awaited<ReturnType<typeof resolveExpectedConversation>> | undefined;
    const checkOriginal = opts?.expectedIdentity ? async () => {
      originalCheck = await resolveExpectedConversation(opts.expectedIdentity!, this.sessionRegistry, this.tmuxAdapter, this.contextUsageStore);
      checkedIdentity = originalCheck.identity;
    } : undefined;
    const beforeOriginalInput = () => {
      originalCheck?.assertCurrent();
      opts?.beforeWrite?.();
      if (originalCheck) opts?.checkExpectedActivity?.(originalCheck.generation);
    };
    const runtime = sessionMeta.runtime;
    const readTarget = sessionMeta.pane ?? sessionName;
    let runtimeAdvisory: string | undefined;
    const bindingChanged = () => JSON.stringify(this.getSessionMeta(sessionName)) !== JSON.stringify(sessionMeta);
    // Claude sends read the binding again after the paste. A Codex send admitted on a rotation does too, so a second /clear
    // that cleared the rotation while it waited cannot get this text submitted; other Codex sends are unchanged.
    const rotationAdmitted = runtime === "codex" && sessionMeta.rotation !== null;
    const rechecksBinding = runtime === "claude-code" || rotationAdmitted;
    // The adapter awaits its pane and input checks before it writes, so a check made before the call can be stale by the
    // write. For a rotation-admitted send the binding is read once more in the adapter's last synchronous step before the
    // paste and before each Enter.
    const beforeEnter = rotationAdmitted ? () => {
      if (bindingChanged()) throw new DeliveryGuardError("recipient_binding_changed", "the recipient's binding changed");
    } : undefined;
    const changedRecipient = (sent = false): SendResult => ({ ok: false, sessionName, sent, ...(opts?.deliverNowOrNotAtAll ? { inputPhase: sent ? "written" as const : "not_reached" as const } : {}), reason: "target_runtime_conflict",
      error: sent ? "Recipient binding changed after paste; Enter was not sent." : "Recipient binding changed; no text was sent." });
    const checkClaudeTarget = async (): Promise<SendResult | null> => {
      if (runtime !== "claude-code") return null;
      if (bindingChanged()) return changedRecipient();
      const observation = await this.claudeDeliveryObservation(sessionName, sessionMeta.pane, sessionMeta.resumeToken, sessionMeta.rotation);
      if (bindingChanged()) return changedRecipient();
      if (observation.state === "idle_shell" || observation.state === "conflict") {
        return { ok: false, sessionName, sent: false, inputPhase: "not_reached", reason: observation.state === "idle_shell" ? "target_runtime_not_running" : "target_runtime_conflict",
          error: `Refused: ${observation.detail}. No text was sent.${observation.detail === STALE_BOUND_PANE
            ? ` If the seat was resumed by hand in its session, run: rig reconcile-session ${sessionName}` : ""}` };
      }
      if (observation.state === "unknown") runtimeAdvisory = `runtime: ${observation.detail}; delivery proceeds without verified native identity.`;
      return null;
    };
    // #331: with mouse on, scrolling a seat pane puts it in tmux copy mode. A paste still reaches
    // the input there, but copy mode swallows the Enter, so the send would report ok while the
    // text sits unsubmitted. Leave every mode the pane is in (copy-mode -q) and deliver; fail before
    // typing anything only if the pane still reads as in a mode, with the reason the exit failed.
    // An unknown answer keeps today's path.
    const readPaneInMode = async (): Promise<boolean | null> => {
      try {
        return typeof this.tmuxAdapter.isPaneInMode === "function" ? await this.tmuxAdapter.isPaneInMode(readTarget) : null;
      } catch { return null; }
    };
    const leavePaneMode = async (outcome: string): Promise<SendResult | null> => {
      if (await readPaneInMode() !== true) return null;
      let failure = "";
      const failed = (message: string) => { failure = ` Leaving it failed: ${message.trim().replace(/\s+/g, " ").replace(/\.$/, "")}.`; };
      try {
        // Leave through the seat's address, as the text and Enter writes do; the guard writes to its bound pane. A raw
        // pane id can match a stale binding elsewhere (tmux reuses ids after a server restart), and the guard refuses an
        // ambiguous target before writing anything, so the mode was never left.
        const left = typeof this.tmuxAdapter.cancelPaneMode === "function" ? await this.tmuxAdapter.cancelPaneMode(sessionName) : undefined;
        if (left && !left.ok) failed(left.message);
      } catch (error) { failed(error instanceof Error ? error.message : String(error)); }
      if (await readPaneInMode() !== true) return null;
      return { ok: false, sessionName, sent: false, reason: "pane_in_mode",
        error: `'${sessionName}' is in a tmux mode (such as copy mode) and could not leave it, so Enter would not reach the agent.${failure} ${outcome}` };
    };
    // S01/S02 P2 observation context, frozen at attempt entry before any await.
    const observed = this.captureObserver && !opts?.dangerouslyInteract ? {
      attemptId: randomUUID(),
      binding: Object.freeze({ sessionName, nodeId: sessionMeta.nodeId, occupant: sessionMeta.occupant, pane: sessionMeta.pane }),
      pre: (opts?.verify ? { state: "not_reached" } : { state: "not_requested" }) as CaptureSlot,
      post: (opts?.verify ? { state: "not_reached" } : { state: "not_requested" }) as CaptureSlot,
      sentHash: null as string | null,
    } : null;
    let existingInput: ExistingInput | undefined;
    let pastedOverInputBox: InputBoxAnnotation["status"] | undefined, heldInputBox: InputBoxAnnotation["status"] | undefined;
    let heldInputBoxReading: SendResult["heldInputBoxReading"];
    let overrideBeforePaste: (() => Promise<void>) | undefined;
    // Set when this send goes over an unreadable earlier leftover of OpenRig's (below), with the warning it carries.
    let joinedUnreadLeftover: string | undefined;
    // That earlier leftover's record, while this send hasn't reached input yet (cleared at the write, put back if none came).
    let heldLeftover: { occupant: string | null; text: string; pastedAt: number; unsettled?: true } | undefined;
    const observe = (result: SendResult): SendResult => {
      // This send went over an earlier leftover it couldn't read: a failure after its write began keeps that warning too.
      if (!result.ok && joinedUnreadLeftover && (result.inputPhase === "attempted" || result.inputPhase === "written")) {
        result = { ...result, warning: [result.warning, joinedUnreadLeftover].filter(Boolean).join(" ") };
      }
      if (checkedIdentity) result = { ...result, checkedIdentity, identityContract: 1 };
      if (pastedOverInputBox) result = { ...result, pastedOverInputBox };
      if (heldInputBox && !result.ok) result = { ...result, heldInputBox, ...(heldInputBoxReading ? { heldInputBoxReading } : {}) };
      if (existingInput) result = { ...result, existingInput };
      if (result.ok && runtimeAdvisory) result = { ...result, warning: [runtimeAdvisory, result.warning].filter(Boolean).join(" ") };
      if (observed && this.captureObserver) {
        safeRecord(this.captureObserver, {
          seam: "send_verify",
          attemptId: observed.attemptId,
          binding: observed.binding,
          runtime,
          sentHash: observed.sentHash,
          pre: observed.pre,
          post: observed.post,
          regexResult: pickDefined(result, ["ok", "outcome", "verified", "reason"]),
          completedAt: this.now().toISOString(),
        });
      }
      return result;
    };
    // #14: one more Enter onto OpenRig's own text still in a Claude seat's input box. It types nothing; the recipient
    // checks are the first Enter's, and the box is read again just before the key, as submit-only does. `cancelled`, for
    // a leftover submitted before this send's own input, is the caller's cancellation, read last before the key.
    const guardedEnter: GuardedEnter = async (staged, stillOwn, cancelled) => {
      try {
        if (bindingChanged()) return { ok: false, detail: "the recipient's binding changed" };
        const modeFailure = await leavePaneMode("Nothing more was submitted.");
        if (modeFailure) return { ok: false, detail: modeFailure.error ?? "the pane is in a tmux mode" };
        const owned = await stillOwn();
        if (owned === "changed") return { ok: false, changed: true, detail: "its input box no longer shows only that message" };
        // A look that can't read the box isn't evidence the text changed: no Enter, and the text stays OpenRig's.
        if (owned === "unreadable") return { ok: false, unreadable: true, detail: "its input box couldn't be read" };
        if (cancelled?.()) return { ok: false, detail: "the caller cancelled the send" };
        this.tmuxAdapter.deliveryGuard?.expectStagedInput(sessionName, staged);
        // Read again in the adapter's last synchronous step before the key (and before its read-only fallback's paste),
        // after its own awaited checks, as the submit-only path's beforeKey does: a cancel then writes nothing.
        const last = (inner?: () => void) => cancelled || beforeEnter ? () => {
          inner?.();
          beforeEnter?.();
          if (cancelled?.()) throw new DeliveryGuardError(CALLER_CANCELLED, "caller cancelled before the key");
        } : inner;
        const entered = await this.runStage("session_transport.submit_again", () => checkOriginal
          ? this.tmuxAdapter.sendKeys(sessionName, ["Enter"], last(beforeOriginalInput), { beforeKeys: checkOriginal })
          : opts?.beforeWrite ? this.tmuxAdapter.sendKeys(sessionName, ["Enter"], last(opts.beforeWrite)) : this.tmuxAdapter.sendKeys(sessionName, ["Enter"], last()),
        (result) => result.ok ? "ok" : "failed");
        this.noteOwnInput(sessionMeta.nodeId);
        return entered.ok ? { ok: true } : { ok: false, detail: entered.message ?? "Enter reported a failure" };
      } catch (error) {
        return { ok: false, detail: error instanceof Error ? error.message : String(error) };
      }
    };
    // #14: OpenRig's own earlier message still in the box is submitted before this one, so this one neither joins it nor,
    // under transport.draft_delivery refuse, is refused as if it were a person's draft. Only exactly that text, for the
    // same occupant and with no writable client active since its paste, counts; anything else is left alone and the draft
    // rules apply as before. A collapsed label never counts here (ownTypedText's `exact`): a person may have pasted the
    // same size at the terminal and detached, which tmux can't show. Such a label keeps the record, and the result says so.
    // A caller that cancels before the leftover's Enter gets none: the leftover stays OpenRig's for a later send.
    // Draft-aware preflight can also recognize a paste whose Enter was withheld. That record belongs to the guard,
    // not ownLeftovers above; its recovery runs at the adapter's paste boundary, with fresh ownership checks (#4887).
    const guardOwnLeftover = this.tmuxAdapter.deliveryGuard?.recognizedOwnLeftover(sessionName) === true;
    let ownLeftoverSubmitted = false;
    // Set once Enter went in on the leftover, confirmed or not, so a later cancellation doesn't say no input started.
    let ownLeftoverPressed = false;
    let ownLeftoverStillStaged = false;
    // When this send found only a collapsed label the size of OpenRig's leftover: since when that message was there.
    let ownLeftoverUnproven: number | null = null;
    // `lastSawStaged`: the caller has just read this text in the box, so a look that then can't read it keeps the stop
    // (stagedAfter's rule), and this message isn't typed onto it.
    const submitOwnLeftover = async (lastSawStaged = false): Promise<boolean> => {
      ownLeftoverStillStaged = false;
      ownLeftoverUnproven = null;
      if (opts?.expectedActivity !== undefined || opts?.deliverNowOrNotAtAll) return false;
      const nodeId = sessionMeta.nodeId;
      const left = (runtime === "claude-code" || runtime === "codex") && nodeId ? this.ownLeftovers.get(nodeId) : undefined;
      const cancel = callerSignal(opts);
      if (!nodeId || !left || cancel?.aborted) return false;
      const readOwn = async () => this.ownTypedText(sessionName, await this.runStage("session_transport.submit_confirm_capture",
        () => this.tmuxAdapter.capturePaneContent(readTarget, STARTUP_SUBMIT_CAPTURE_LINES)).catch(() => null),
        left.text, left.pastedAt, runtime === "codex" ? "codex" : "claude-code", true);
      const ownership = async () => ownershipOf(await readOwn());
      // After a reading that showed this message still staged, a look that can't read the box adds no evidence either
      // way: the stop stands until the box is seen clear or showing something else.
      const stagedAfter = (seen: Awaited<ReturnType<typeof readOwn>>, lastSawStaged: boolean) =>
        seen === "full" || seen === "collapsed" || (seen === "unreadable" && lastSawStaged);
      if (left.occupant !== this.currentOccupant(nodeId)) { this.ownLeftovers.delete(nodeId); return false; }
      const first = await readOwn();
      // Only a label of its size: maybe OpenRig's message, never Enter authority. It stays recorded, so each later send
      // says so, until the box reads empty or shows something else.
      if (first === "label") { ownLeftoverUnproven = left.pastedAt; return false; }
      const owned = ownershipOf(first);
      // An unsettled record stays OpenRig's while the box can't be read: no reading has settled whether its text is there.
      if (owned !== "own") {
        if (left.unsettled && owned === "unreadable") ownLeftoverStillStaged = lastSawStaged;
        else this.ownLeftovers.delete(nodeId);
        return false;
      }
      let watch: PromptSubmitWatch | null = null;
      try { watch = this.eventBus ? watchPromptSubmit({ db: this.db, eventBus: this.eventBus, sessionRegistry: this.sessionRegistry, sleep: this.sleep }, nodeId, sessionName) : null; }
      catch { /* the box read below */ }
      try {
        const cancelledNow = () => cancel?.aborted === true;
        const entered = await guardedEnter(left.text, ownership, cancelledNow);
        if (!entered.ok) {
          if (entered.changed) this.ownLeftovers.delete(nodeId);
          // The box showed this message just before that Enter.
          else ownLeftoverStillStaged = stagedAfter(await readOwn(), true);
          return false;
        }
        ownLeftoverPressed = true;
        // tmux accepting this Enter is no more proof than for the original send. Keep the leftover attributed until
        // Claude takes it or its box is clear; another lost Enter must not turn our text into an unrecognised draft.
        // Its retries read the caller's cancellation too, so a cancel after this Enter presses no more.
        const submission = watch ? await this.confirmTypedSubmission({
          sessionName, readTarget, runtime: runtime === "codex" ? "codex" : "claude-code", text: left.text, pastedAt: left.pastedAt, watch,
          enter: (staged, stillOwnText) => guardedEnter(staged, stillOwnText, cancelledNow), exact: true,
        }) : undefined;
        if (!watch) await this.sleep(200);
        if (submission?.state !== "reported") {
          const remaining = await readOwn();
          if (remaining !== "clear") {
            ownLeftoverStillStaged = stagedAfter(remaining, submission?.state === "unconfirmed" && submission.staged);
            return false;
          }
        }
        this.ownLeftovers.delete(nodeId);
        ownLeftoverSubmitted = true;
        verifyBaselineStale = true;
        return true;
      } finally {
        watch?.stop();
      }
    };
    // What a draft refusal, or a message joining the draft, says when that draft was only such a label.
    const draftHint = () => ownLeftoverUnproven === null ? draftRefusalHint(sessionName) : unprovenLeftoverNote(sessionName, ownLeftoverUnproven, false);
    const unprovenJoined = () => ownLeftoverUnproven === null ? undefined : unprovenLeftoverNote(sessionName, ownLeftoverUnproven, true);
    // Cancelled after Enter went in on OpenRig's leftover: this message isn't typed, and the result says what happened to
    // the earlier one (submitted when Claude took it or its box cleared; otherwise pressed, and whether it was taken unknown).
    const cancelledSend = (): SendResult => ownLeftoverSubmitted ? { ...callerCancelled(sessionName), ownPasteSubmitted: true,
      error: `The request was cancelled before this message was typed into '${sessionName}', and it won't be. OpenRig had already submitted its own earlier message, which was still in the seat's input box.` }
      : ownLeftoverPressed ? { ...callerCancelled(sessionName),
        error: `The request was cancelled before this message was typed into '${sessionName}', and it won't be. OpenRig pressed Enter on its own earlier message, which was still in the seat's input box; whether the seat took it is unconfirmed.` }
      : callerCancelled(sessionName);
    const waitForIdleMs = opts?.waitForIdleMs;
    const waitMode = waitForIdleMs !== undefined;
    let waitEvidence: Pick<SendResult, "activity" | "waitedMs" | "attempts"> = {};

    if (seatInboundTransport(resolveSeatKind(sessionMeta.attachmentType)) === "none") {
      return {
        ok: false,
        sessionName,
        reason: "transport_unavailable",
        error: `Session '${sessionName}' is attached as an external CLI node. Inbound tmux transport is unavailable for this target.`,
        sent: false, inputPhase: "not_reached",
      };
    }

    // #142 — a shell label may be an idle shell or a managed launch wrapper.
    // Non-Claude runtimes retain their existing proof requirement. Claude ordinary
    // delivery applies its distinct uncertainty policy at the input boundary below.
    const unverifiedShell = runtime && runtime !== "terminal" && runtime !== "claude-code"
      ? await this.unverifiedShellForeground(sessionName, runtime, sessionMeta.pane, sessionMeta.resumeToken, sessionMeta.rotation) : null;
    if (unverifiedShell) {
      return observe({
        ok: false,
        sessionName,
        sent: false,
        inputPhase: "not_reached",
        reason: "target_runtime_unverified",
        error: `Refused: '${sessionName}' reports ${unverifiedShell} as the foreground command, but OpenRig could not verify its expected ${runtime} agent in the bound pane. The agent may still be running behind a wrapper. No text was sent. Delivery depends on verifying the bound pane and its input-owning agent; a live process alone is insufficient. Check what is running in the pane with rig capture <session>; if the agent has exited to its shell, start it again before resending.${runtime === "codex" ? await this.codexRefusalDetail(sessionName, sessionMeta.pane, sessionMeta.resumeToken, sessionMeta.rotation) : ""}`,
      });
    }

    if (waitForIdleMs !== undefined) {
      if (opts?.force) {
        return {
          ok: false,
          sessionName,
          reason: "invalid_wait_for_idle",
          error: "--wait-for-idle cannot be combined with force. No text was sent.",
          sent: false,
        };
      }
      if (!Number.isFinite(waitForIdleMs) || waitForIdleMs <= 0) {
        return {
          ok: false,
          sessionName,
          reason: "invalid_wait_for_idle",
          error: "waitForIdleMs must be a positive number. No text was sent.",
          sent: false,
        };
      }
    }

    // 1. Resolve the session through the classified probe (OPR.0.5.4.2): a
    // transport blip must never read as a dead seat, and absence is only ever
    // asserted on positive tmux evidence.
    try {
      const target = this.absenceProbeTarget(sessionName);
      const observedAt = this.now().toISOString();
      const probe = await this.tmuxAdapter.probeSession(sessionName);
      if (probe.state === "absent") {
        this.recordSessionMissingVerdict(target, observedAt);
        return {
          ok: false,
          sessionName,
          reason: "session_missing",
          error: `Session '${sessionName}' not found: tmux reports no session with this name. No text was sent. Check available sessions with: rig ps --nodes`,
          sent: false, inputPhase: "not_reached",
        };
      }
      if (probe.state === "transport_unavailable") {
        return {
          ok: false,
          sessionName,
          reason: "tmux_unavailable",
          error: `The tmux server could not be reached (${probe.cause}). Whether session '${sessionName}' exists was not determined. No text was sent.`,
          sent: false, inputPhase: "not_reached",
        };
      }
    } catch (err) {
      const silent = tmuxNotAnswering(err);
      if (silent) return notAnsweringResult(sessionName, silent);
      return {
        ok: false,
        sessionName,
        reason: "tmux_unavailable",
        error: `The tmux session probe failed unexpectedly (${err instanceof Error ? err.message : String(err)}). Whether session '${sessionName}' exists was not determined. No text was sent.`,
        sent: false, inputPhase: "not_reached",
      };
    }

    // The seat's tmux server stopped answering after the probe (a read since then got no answer, and a quick check got
    // none either): nothing has been typed, so the send ends here and says so, before the next steps each wait
    // out a deadline of their own and its caller gives up. A check that answers or can't tell lets the send go on.
    const notAnswering = async (): Promise<SendResult | null> => {
      if (typeof this.tmuxAdapter.stillNotAnswering !== "function") return null;
      const silent = await this.tmuxAdapter.stillNotAnswering().catch(() => null);
      return silent ? notAnsweringResult(sessionName, silent) : null;
    };

    // SUBMIT-ONLY (mechanics-gate fix, desk ruling d9b3989a): the single Enter retry for staged
    // text. Types NOTHING; verifies the pane actually holds the expected staged text FIRST, so a
    // bare Enter can never land on anything else (a permission prompt, someone else's input).
    if (opts?.submitOnly) {
      if (text.length > 0) {
        return { ok: false, sessionName, reason: "invalid_submit_only", error: "submitOnly sends no text — the text argument must be empty." };
      }
      const expected = opts.expectedStagedText ?? "";
      if (expected.trim().length === 0) {
        return { ok: false, sessionName, reason: "invalid_submit_only", error: "submitOnly requires expectedStagedText — the Enter is only pressed onto the exact staged content." };
      }
      const recordMismatch = (pane: string | null): void => {
        if (!opts.requireFullStagedText || !opts.onStartupMismatch) return;
        try {
          const evidence = startupSubmissionEvidence(pane, expected, opts.submitOnlyCaptureLines ?? 50, runtime);
          if (evidence) opts.onStartupMismatch(evidence);
        } catch { /* Observation has no delivery authority. */ }
      };
      let pane: string | null;
      try {
        pane = await this.runStage(
          "session_transport.submit_only_precheck",
          () => this.tmuxAdapter.capturePaneContent(readTarget, opts.submitOnlyCaptureLines ?? 50),
        );
      } catch (error) {
        recordMismatch(null);
        throw error; // Preserve the existing guarded/unguarded error handling.
      }
      const staged = opts.requireFullStagedText
        ? inspectStartupStagedText(pane, expected, runtime) === "staged"
          || (opts.acceptLonePasteLabel === true && startupLonePasteLabel(pane, runtime))
        : hasExpectedStagedText(pane, expected, runtime);
      if (!staged) {
        recordMismatch(pane);
        return {
          ok: false,
          sessionName,
          reason: "staged_mismatch",
          error: `submitOnly refused: the pane of '${sessionName}' does not show the expected staged text — pressing Enter here could drive something else entirely. Nothing was submitted.`,
        };
      }
      this.tmuxAdapter.deliveryGuard?.expectStagedInput(sessionName, expected, opts.deliverNowOrNotAtAll);
      // This Enter is the request's first input, so a caller that has gone ends it here, before any key, as for a paste.
      const cancel = callerSignal(opts);
      if (cancel?.aborted) return callerCancelled(sessionName);
      const targetFailure = await checkClaudeTarget();
      if (targetFailure) return targetFailure;
      const copyModeFailure = await leavePaneMode("Nothing was submitted.");
      if (copyModeFailure) return copyModeFailure;
      if (cancel?.aborted) return callerCancelled(sessionName);
      // The last check runs in the adapter, immediately before the key (after its guard checks).
      const beforeKey = cancel ? () => { if (cancel.aborted) throw new DeliveryGuardError(CALLER_CANCELLED, "caller cancelled before the key"); } : undefined;
      let submitResult;
      let enterIssued = false;
      try {
        submitResult = await this.runStage(
          "session_transport.submit",
          () => this.tmuxAdapter.sendKeys(sessionName, ["Enter"], () => {
            if (checkOriginal) beforeOriginalInput();
            beforeKey?.();
            beforeEnter?.();
            enterIssued = true;
          }, checkOriginal ? { beforeKeys: checkOriginal } : undefined),
          (result) => result.ok ? "ok" : "failed",
        );
      } catch (error) {
        // Unguarded, the adapter's pre-key check throws instead of returning a result; no key was sent.
        if (!enterIssued && error instanceof DeliveryGuardError && error.code === CALLER_CANCELLED && cancel?.aborted) return callerCancelled(sessionName);
        if (!enterIssued && error instanceof DeliveryGuardError && error.code === "recipient_binding_changed") return changedRecipient();
        if (enterIssued) this.noteOwnInput(sessionMeta.nodeId);
        if (enterIssued && error && typeof error === "object") Object.assign(error, { inputAttempted: true });
        throw error;
      }
      if (enterIssued) this.noteOwnInput(sessionMeta.nodeId);
      if (!submitResult.ok && !enterIssued && submitResult.code === CALLER_CANCELLED && cancel?.aborted) return callerCancelled(sessionName);
      if (!submitResult.ok) {
        return { ok: false, sessionName, ...(submitResult.inputReadFailure ? { inputReadFailure: submitResult.inputReadFailure } : {}), inputPhase: enterIssued ? "attempted" : "not_reached", ...(!enterIssued ? { sent: false } : {}), reason: submitResult.code?.startsWith("expected_identity_") || submitResult.code === EXPECTED_ACTIVITY_SUPERSEDED ? submitResult.code : "submit_failed", outcome: "failed", error: enterIssued
          ? `submitOnly: Enter reported a failure for '${sessionName}'; submission is unconfirmed: ${submitResult.message}`
          : `submitOnly: Enter was not sent to '${sessionName}': ${submitResult.message}` };
      }
      try { opts.onInputEffect?.("submitted"); } catch { /* Observation cannot change an input result. */ }
      return observe({ ok: true, sessionName, outcome: "rendered-unconfirmed", submitOnly: true });
    }

    // #1084: when send() already waited lease-free (preWaitedIdle), the wait
    // below is skipped; otherwise wait here, exactly as before
    // (typing-guard flip and unresolvable-target races keep today's behavior).
    if (waitForIdleMs !== undefined && !opts?.preWaitedIdle) {
      const waitResult = await this.waitForIdle({
        sessionName,
        runtime,
        attachmentType: sessionMeta.attachmentType,
        timeoutMs: waitForIdleMs,
        binding: observed?.binding,
        privateInput: opts?.dangerouslyInteract === true,
        readinessFromPaneOnly: opts?.readinessFromPaneOnly === true,
        postCompactTurnBoundary: opts?.postCompactTurnBoundary === true,
        allowDraft: opts?.allowDraftWhileIdle === true,
        allowUnknown: opts?.allowUnknownWhileIdle === true,
        signal: callerSignal(opts), cancelledBy: "caller",
        deliverNowOrNotAtAll: opts?.deliverNowOrNotAtAll,
      });
      waitEvidence = {
        activity: waitResult.activity,
        waitedMs: waitResult.waitedMs,
        attempts: waitResult.attempts,
      };
      if (!waitResult.ok) {
        return {
          ok: false,
          sessionName,
          reason: waitResult.reason,
          error: waitResult.error,
          sent: false,
          inputPhase: "not_reached",
          ...waitEvidence,
        };
      }
    } else if (opts?.preWaitedIdle && waitForIdleMs !== undefined) {
      // Occupant check (review round 3): the lease started only after the
      // pre-wait, so refuse when the seat changed hands meanwhile, exactly
      // as main refuses with guard_target_changed. No new refusal.
      const preGuard = this.tmuxAdapter.deliveryGuard;
      if (preGuard && opts.preWaitBound) {
        const current = preGuard.target(sessionName);
        if (JSON.stringify(opts.preWaitBound) !== JSON.stringify(current)) {
          return {
            ok: false,
            sessionName,
            sent: false,
            reason: "guard_target_changed",
            error: "Input target/occupant changed; no input written.",
            activity: opts.preWaitedIdle.activity,
            waitedMs: opts.preWaitedIdle.waitedMs,
            attempts: opts.preWaitedIdle.attempts,
          };
        }
      }
      // Idle re-check (review round 1 + bot round 2): the wait-mode contract
      // holds at type time too — only idle types. The budget is measured
      // from the ORIGINAL deadline (lease-queue time counts too), so the
      // total wait never exceeds what the caller asked for. Below one poll
      // interval, waiting buys nothing: one unraced observation decides, so
      // an idle seat at a dead budget still sends instead of losing a race
      // against a zero timer.
      const preEvidence = opts.preWaitedIdle;
      const deadlineRemainingMs = Math.round(preEvidence.deadlineAt - this.monotonicNow());
      if (deadlineRemainingMs > this.waitForIdlePollMs) {
        const rewait = await this.waitForIdle({
          sessionName,
          runtime,
          attachmentType: sessionMeta.attachmentType,
          timeoutMs: deadlineRemainingMs,
          // Message-only: the re-wait runs on the leftover budget, but the
          // timeout names the configured --wait-for-idle value.
          timeoutLabelMs: waitForIdleMs,
          privateInput: opts.dangerouslyInteract === true,
          binding: observed?.binding,
          readinessFromPaneOnly: opts.readinessFromPaneOnly === true,
          postCompactTurnBoundary: opts.postCompactTurnBoundary === true,
          allowDraft: opts.allowDraftWhileIdle === true,
          allowUnknown: opts.allowUnknownWhileIdle === true,
          signal: callerSignal(opts), cancelledBy: "caller",
          deliverNowOrNotAtAll: opts.deliverNowOrNotAtAll,
        });
        waitEvidence = {
          activity: rewait.activity,
          waitedMs: preEvidence.waitedMs + rewait.waitedMs,
          attempts: preEvidence.attempts + rewait.attempts,
        };
        if (!rewait.ok) {
          return {
            ok: false,
            sessionName,
            reason: rewait.reason,
            error: rewait.error,
            sent: false,
            inputPhase: "not_reached",
            ...waitEvidence,
          };
        }
      } else {
        const recheck = await this.classifySendReadiness({
          sessionName,
          runtime,
          attachmentType: sessionMeta.attachmentType,
          binding: observed?.binding,
          readinessFromPaneOnly: opts.readinessFromPaneOnly === true,
          postCompactTurnBoundary: opts.postCompactTurnBoundary === true,
        }, opts.dangerouslyInteract === true);
        if (recheck.state !== "idle" && !(opts.allowUnknownWhileIdle && recheck.state === "unknown") && !(opts.allowDraftWhileIdle && this.deliversOverDraft(recheck))) {
          const late: { reason: string; error: string } =
            recheck.state === "needs_input"
              ? {
                  reason: "target_needs_input",
                  error: `Refused: '${sessionName}' is at an interactive prompt (${recheck.reason}). A message must not select or approve it.${promptRoute(sessionName, recheck)}${clearAttentionHint(sessionName, recheck.reason)} No text was sent.`,
                }
              : recheck.state === "unknown"
                ? {
                    reason: "target_activity_unknown",
                    error: `Target activity could not be determined (${recheck.reason}) when the ${waitForIdleMs}ms wait ended. No text was sent.`,
                  }
                : {
                    reason: "wait_for_idle_timeout",
                    error: `Target was still busy (${recheck.reason}) when the ${waitForIdleMs}ms wait ended. No text was sent.`,
                  };
          return {
            ok: false,
            sessionName,
            sent: false,
            inputPhase: "not_reached",
            reason: late.reason,
            error: late.error,
            activity: recheck,
            waitedMs: preEvidence.waitedMs,
            attempts: preEvidence.attempts + 1,
          };
        }
        waitEvidence = {
          activity: recheck,
          waitedMs: preEvidence.waitedMs,
          attempts: preEvidence.attempts + 1,
        };
      }
    }

    // 2. OPR.0.4.1.10 — robust prompt/permission + mid-work guard on the DEFAULT path.
    // Runs the same detector previously reachable only via --wait-for-idle: fresh runtime-hook primary
    // (within the send-readiness window) + hardened capture-pane fallback. This closes the rig-send
    // prompt-injection footgun — a message can never select/submit/approve another agent's prompt by
    // default. OPR.0.4.3.28 correction + fast-follow: only POSITIVE picker/approval evidence
    // (needs_input) FAILS CLOSED (refuse, or an audited --dangerously-interact override). Every other
    // state now PROCEEDS with a non-blocking advisory: UNKNOWN (absent/stale/failed telemetry) and
    // RUNNING (mid-work, busy) both send-and-advise — busy/uncertain is not authority to block
    // communication. --force is a no-op on this path now (kept for back-compat) and never bypasses
    // the positive-picker guard (FR-4 — the footgun separation). The advisory is carried on the
    // success result via `warning` so the honest telemetry is surfaced.
    let sendAdvisory: string | undefined;
    // Set once this send's result says it joined a person's draft, so the input-box read below doesn't say it twice.
    let draftAdvised = false;
    // Under transport.draft_delivery deliver, a draft this send would join is checked for a person's (draftAuthor) and kept
    // out of when it is one. Managed compaction's own input keeps its rule (it joins a draft only when its caller allows),
    // and a seat whose typing protection runs the draft-aware checks has them: they never type over any draft.
    const checksAuthor = !opts?.allowDraftWhileIdle && !this.tmuxAdapter.deliveryGuard?.needsInputCheck(sessionName);
    const keptOutOfDraft = (draft: PersonDraft): SendResult => observe({ ok: false, sessionName, reason: "draft_input_busy", sent: false,
      inputPhase: "not_reached", ...(waitMode ? waitEvidence : {}), personDraft: draft, error: personDraftNotice(sessionName, draft) });
    // A retry of a person-draft hold (keepsPersonDraft) whose input box doesn't read empty: still held, nothing typed.
    const stillHeld = (hold: PersonDraftHold): SendResult => observe({ ok: false, sessionName, reason: "draft_input_busy", sent: false,
      inputPhase: "not_reached", ...(waitMode ? waitEvidence : {}), personDraftHold: hold, error: personDraftStillThereNotice(sessionName, hold) });
    // Broadcast can carry wait + override: after waiting, it still uses the same deliberate-input boundary.
    const promptOverride = Boolean(opts?.dangerouslyInteract);
    // An OMP menu distinguishes a terminal arrow key from its escape bytes pasted into the editor.
    const ompArrow = runtime === "omp-tui" && promptOverride && /\x1b(?:\[|O)[AB]/.test(text);
    const arrowKey = ompArrow && text.length === 3
      ? (text.endsWith("A") ? "Up" : "Down") : undefined;
    // Positive evidence of an interactive prompt: there an Enter after a consumed answer lands in the next prompt.
    let overrideAtPrompt = false;
    // What the readiness check last read on this send (a wait's own reading is in waitEvidence).
    let checkedActivity: AgentActivity | undefined;
    if (waitForIdleMs === undefined || promptOverride) {
      const readiness = await this.classifySendReadiness({
        sessionName,
        runtime,
        attachmentType: sessionMeta.attachmentType,
        binding: observed?.binding,
      }, opts?.dangerouslyInteract === true);
      checkedActivity = readiness;

      // Explicit interaction selects key input even when readiness cannot recognize the prompt.
      // A named OMP key always requires a successful audit, as does overriding a recognized prompt.
      if (opts?.dangerouslyInteract) {
        overrideAtPrompt = readiness.state === "needs_input";
        if (ompArrow && !arrowKey) {
          return { ok: false, sessionName, sent: false, inputPhase: "not_reached", reason: "omp_menu_navigation_unavailable",
            error: "OMP navigation takes exactly one Up or Down key per send." };
        }
        if ((arrowKey || readiness.state === "needs_input") && (!opts.reason || opts.reason.trim().length === 0)) {
          return {
            ok: false,
            sessionName,
            reason: "dangerously_interact_requires_reason",
            error: "--dangerously-interact requires --reason explaining why the prompt is being driven. No text was sent.",
          };
        }
        // Away from a recognized prompt the override goes ahead without a reason (a broadcast's seats); its record and the
        // result then say that no reason was given.
        const noReasonGiven = typeof opts.reason !== "string" || opts.reason.trim().length === 0;
        const auditInput = { sessionName, readiness, actorSession: opts.actorSession ?? null, overrideReason: opts.reason ?? null,
          ...(noReasonGiven ? { noReasonGiven: true as const } : {}) };
        const target = this.tmuxAdapter.deliveryGuard?.maybeTarget(sessionName);
        // Native menus retain their audited key-driving path. Otherwise inspect under the same lease,
        // after buffer preparation, immediately before the adapter's final identity check and paste.
        if (target && !arrowKey && readiness.state !== "needs_input") {
          overrideBeforePaste = async () => {
            const unchecked = opts.typeWithoutChecking === true;
            const snapshot = unchecked ? null : await this.readWithinDeadline("session_transport.override_input",
              () => this.tmuxAdapter.captureComposerSnapshot(target.pane ?? sessionName));
            const input = unchecked ? null : inspectComposerInput(snapshot, runtime);
            const classification: ExistingInput["classification"] = unchecked ? "not_checked" : input!.state === "unknown" ? "unreadable"
              : input!.state === "text" ? "typed_or_pasted" : input!.ghost ? "suggestion_only" : "empty";
            existingInput = { target, classification, rows: input?.rows ?? [], suggestionRows: input?.suggestionRows ?? [],
              cursor: input?.cursor ?? null, fullContentsVisible: !!input && input.state !== "unknown" && !input.collapsedPaste,
              ...(input?.unknownReason ? { reason: input.unknownReason } : {}), cleared: false };
            // Only seen typed or pasted text stops the override. An input that can't be read is not
            // evidence of text, so the override delivers and says it couldn't read the input.
            const stopped = classification === "typed_or_pasted";
            const audit = this.recordPromptOverride({ ...auditInput, input: { classification, visibleRows: existingInput.rows.length,
              suggestionRows: existingInput.suggestionRows.length, choice: unchecked ? "type_without_checking" : "inspect",
              outcome: stopped ? "stopped" : "proceed", clearAttempted: false } });
            if (!audit.ok) sendAdvisory = [sendAdvisory, `prompt-override: audit unavailable (${audit.reason}).`].filter(Boolean).join(" ");
            if (stopped) throw new DeliveryGuardError("override_input_present",
              "Existing typed or pasted input (author unknown). Nothing was typed. Inspect the shown input, deliberately clear the prompt with native/tmux controls, then retry. Manual clearing is outside OpenRig's lease and observation checks and is not recorded.");
            if (classification === "unreadable") sendAdvisory = [sendAdvisory, "Input could not be read and was not cleared; this send may join or submit existing text."].filter(Boolean).join(" ");
            if (unchecked) sendAdvisory = [sendAdvisory, "Input was not checked or cleared; this send may join or submit existing text."].filter(Boolean).join(" ");
          };
        }
        const audit = overrideBeforePaste ? { ok: true as const } : this.recordPromptOverride(auditInput);
        if (!audit.ok && (arrowKey || readiness.state === "needs_input")) {
          return {
            ok: false,
            sessionName,
            reason: "prompt_override_audit_unavailable",
            sent: false,
            inputPhase: "not_reached",
            activity: readiness,
            error: `Refused: --dangerously-interact requires an auditable override record, which could not be persisted (${audit.reason}). No text was sent.`,
          };
        }
        if (!audit.ok) sendAdvisory = "prompt-override: audit unavailable (" + audit.reason + "); input sent anyway.";
        if (noReasonGiven) sendAdvisory = [sendAdvisory, "No reason was given for --dangerously-interact."].filter(Boolean).join(" ");
      }
      if (readiness.state === "needs_input") {
        const draft = readiness.reason === "prompt_draft" && readiness.evidenceSource === "pane_heuristic";
        // A send that must not touch the input box (preserveInput) refuses here before any key, as it did before #14.
        if (!promptOverride && !opts?.preserveInput && draft && (guardOwnLeftover || await submitOwnLeftover())) {
          // Our earlier message is either submitted (#14), or the guard will recheck and submit it before this paste (#4887).
        } else if (!promptOverride && this.deliversOverDraft(readiness, opts)) {
          if (opts?.keepsPersonDraft) return stillHeld(opts.keepsPersonDraft);
          const author = checksAuthor ? await this.draftAuthor(sessionName, sessionMeta.nodeId, { target: readTarget, runtime: runtime === "claude-code" || runtime === "codex" ? runtime : null }) : null;
          if (author?.author === "person") return keptOutOfDraft(author.draft);
          sendAdvisory = [sendAdvisory, draftJoinedAdvisory(sessionName), unprovenJoined(),
            author?.author === "unknown" ? unknownAuthorNote(author.why) : undefined].filter(Boolean).join(" ");
          draftAdvised = true;
        } else if (!promptOverride) {
          return {
            ok: false,
            sessionName,
            reason: "target_needs_input",
            sent: false, inputPhase: "not_reached",
            activity: readiness,
            error: `Refused: '${sessionName}' is at an interactive prompt (${readiness.reason}).${draft ? draftHint()
              : ` A message must not select or approve it.${promptRoute(sessionName, readiness)}${clearAttentionHint(sessionName, readiness.reason)}`} No text was sent.`,
          };
        }
      } else if (readiness.state === "unknown") {
        // OPR.0.4.3.28 correction — INVERT the fail-closed-on-unknown default. Absent/stale/failed
        // telemetry is NOT positive picker evidence, so the send PROCEEDS. Diagnose the producer link
        // and carry it as a NON-blocking advisory (`warning` on the success result) — ALWAYS, whether
        // or not --dangerously-interact was passed (B1 code-review fix) — so the honest telemetry is
        // surfaced without ever blocking communication. Hooks are advisory telemetry, not authority
        // over whether agents can talk.
        if (readiness.reason === OPENCLAW_TURN_NOT_RECOVERED) {
          sendAdvisory = [sendAdvisory, `OpenClaw refused its last local turn and OpenRig hasn't recovered it; this message submits a new turn. Inspect it with rig capture ${sessionName}.`].filter(Boolean).join(" ");
        } else {
          const linkDiagnosis = await this.diagnoseProducerLink(sessionName, sessionMeta.runtime);
          sendAdvisory = [sendAdvisory, `producer-link: ${linkDiagnosis} — activity could not be determined (${readiness.reason}); sent anyway (telemetry is advisory).`].filter(Boolean).join(" ");
        }
        // fall through to the send below.
      } else if (readiness.state === "running") {
        // OPR.0.4.3.28 fast-follow (advisor audit-catch, pm-ruled a founder-principle residual):
        // busy is NOT a block. Downgrade the old mid_work HARD REFUSE to a non-blocking advisory —
        // attach it on the success result + PROCEED (mirrors the unknown inversion). --force is now a
        // no-op here (the option is kept for back-compat). needs_input (positive picker) remains the
        // ONLY hard refuse; unknown/stale/missing already proceed-with-advisory above.
        sendAdvisory = [sendAdvisory, "target pane appears mid-task; sent anyway (busy is advisory, not a block)."].filter(Boolean).join(" ");
        if (runtime === "codex") sendAdvisory += " This message joins its running turn and may redirect it. For separate work, create a queue row (rig queue create --destination <seat>): a saved row keeps the work apart from the short wake typed into the seat. To watch the result, --wait-for-idle <seconds> sends only once the seat is idle, and sends nothing if it isn't when the wait ends.";
        // fall through to the send below.
      }
      // idle (or running/unknown — now advisory-and-proceed) → proceed to send.
    }

    // transport.verify_input_box: a verified Claude Code or Codex send reports on input-box evidence. The
    // setting is read only for those sends; everything else keeps today's path.
    const inputBoxRuntime = opts?.verify && (runtime === "claude-code" || runtime === "codex") && this.inputBoxSettingOn()
      ? runtime : null;

    const capturePreVerify = async () => {
      const captureSeq = observed ? nextCaptureSeq++ : 0;
      try {
        preVerifyContent = await this.runStage(
          "session_transport.pre_capture",
          () => runtime === "terminal" || !verificationSnippet(text).envelope ? this.tmuxAdapter.capturePaneContent(readTarget, 30)
            : this.tmuxAdapter.capturePaneContent(readTarget, 30, { joinWrappedLines: true }),
        );
        if (observed) observed.pre = captureSlot(preVerifyContent, this.now().toISOString(), captureSeq);
      } catch {
        preVerifyContent = null;
        if (observed) observed.pre = { state: "unavailable", cause: "capture_error", capturedAt: this.now().toISOString(), captureSeq };
      }
    };
    if (opts?.verify) await capturePreVerify();

    // GHOST-STAGE (h): delivered-at latency. At the WRITE moment (after any idle-wait), stamp how long
    // the message waited since it was composed (opts.stampISO). appendDeliveredSegment flags ONLY a
    // genuinely delayed delivery (≥ 10s) — a delayed-lifecycle-message forensic — and is a no-op for
    // sub-threshold gaps or unenveloped sends. sent-ISO + the rendered delta = absolute delivered time.
    if (opts?.stampISO) {
      text = appendDeliveredSegment(text, this.now().getTime() - Date.parse(opts.stampISO));
    }

    // A caller that went away while this send waited: nothing of it has been written, so nothing ever is.
    if (callerSignal(opts)?.aborted) return observe({ ...cancelledSend(), ...(waitMode ? waitEvidence : {}) });
    const silentAfterReadiness = await notAnswering();
    if (silentAfterReadiness) return observe({ ...silentAfterReadiness, ...(waitMode ? waitEvidence : {}) });
    // Recheck the selected recipient after readiness/capture awaits, at the input boundary.
    const targetFailure = await checkClaudeTarget();
    if (targetFailure) return observe(targetFailure);
    const copyModeFailure = await leavePaneMode("No text was sent.");
    if (copyModeFailure) return observe({ ...copyModeFailure, inputPhase: "not_reached", ...(waitMode ? waitEvidence : {}) });

    // transport.draft_delivery for the drafts the pane classifier misses (framed Claude composers read as idle): the
    // input-box reader sees them. Under an explicit refuse, a typed box refuses as a recognized draft does, before any
    // input; under deliver, the result only says the message joined it. A transport without the setting's reader, a
    // send with its own input rule (managed compaction, a deliberate interaction) and an unreadable box are unchanged.
    const boxRuntime = runtime === "claude-code" || runtime === "codex" ? runtime : null;
    const draftChoice = boxRuntime && !opts?.preserveInput && !promptOverride && !draftAdvised && !guardOwnLeftover ? this.draftDeliveryChoice() : undefined;
    // Whether this read saw the box clear just before the paste: only then can text there later be this send's own. When it
    // was read (taken before the read): a person active at the terminal after that may have typed what's there, so it's the
    // ownership cutoff for a paste that wasn't confirmed, not the later paste time.
    let boxReadClear = false;
    // The box was read before the paste and wasn't clear (a draft, or a reading that failed): text there afterwards isn't
    // OpenRig's alone, so no leftover is recorded for it, whichever way the paste or Enter then fails.
    // A draft the readiness check already saw (delivered over) counts too: the box read below is skipped then (I744m).
    let boxReadNotClear = draftAdvised;
    let boxReadAt = this.now().getTime();
    if (boxRuntime && draftChoice) {
      boxReadAt = this.now().getTime();
      let box = await this.captureInputBox(readTarget, boxRuntime, { remainingMs: INPUT_BOX_READ_DEADLINE_MS }, readTarget !== sessionName);
      // OpenRig's own earlier message in the box isn't a person's draft (#14): submitted first, then the box is read again.
      if ((box.status === "typed" || box.status === "typed-with-suggestion") && !ownLeftoverSubmitted && await submitOwnLeftover()) {
        boxReadAt = this.now().getTime();
        box = await this.captureInputBox(readTarget, boxRuntime, { remainingMs: INPUT_BOX_READ_DEADLINE_MS }, readTarget !== sessionName);
      }
      boxReadClear = box.status === "empty" || (box.status === "likely-suggestion" && box.confidence === "high");
      boxReadNotClear = !boxReadClear;
      if (boxReadClear) this.noteOwnInput(sessionMeta.nodeId, boxReadAt, null);
      // A person-draft hold's retry goes only into a box that reads empty: text, or a reading that can't say, keeps it held.
      if (opts?.keepsPersonDraft && !boxReadClear && draftChoice === "deliver") return stillHeld(opts.keepsPersonDraft);
      const holdsText = box.status === "typed" || box.status === "typed-with-suggestion";
      // Under deliver, a draft a person is writing keeps this message out of it (draftAuthor). Text the reader couldn't
      // classify (its cursor moved during the read, as when someone types right then) is checked the same way.
      const author = draftChoice === "deliver" && checksAuthor && (holdsText || (box.status === "unknown" && !!box.input))
        ? await this.draftAuthor(sessionName, sessionMeta.nodeId, { target: readTarget, runtime: boxRuntime }, box) : null;
      if (author?.author === "person") return keptOutOfDraft(author.draft);
      if (holdsText) {
        if (draftChoice === "refuse") {
          heldInputBox = box.status;
          const { status, confidence, evidence, cursor } = box;
          heldInputBoxReading = { status, confidence, evidence, cursor };
          const activity: AgentActivity = { state: "needs_input", reason: "prompt_draft", evidenceSource: "pane_heuristic",
            sampledAt: this.now().toISOString(), evidence: `input box reads ${box.status}`, fallback: true };
          // Wait evidence keeps its waitedMs and attempts; the activity is this draft's, not the idle the wait ended on.
          return observe({ ok: false, sessionName, reason: "target_needs_input", sent: false, inputPhase: "not_reached",
            ...(waitMode ? waitEvidence : {}), activity,
            error: `Refused: '${sessionName}' is at an interactive prompt (prompt_draft): its input box holds a draft and transport.draft_delivery is refuse.${draftHint()} No text was sent.` });
        }
        sendAdvisory = [sendAdvisory, draftJoinedAdvisory(sessionName), unprovenJoined(),
          author?.author === "unknown" ? unknownAuthorNote(author.why) : undefined].filter(Boolean).join(" ");
      }
    }

    // #14 whatever the reads above showed: OpenRig's own recorded text can sit in a box that neither the readiness check
    // nor the input-box reader classified (a startup's staged input, read unknown). #14's own reader decides; anything else
    // in the box is left alone.
    if (!ownLeftoverSubmitted && !ownLeftoverStillStaged && !guardOwnLeftover && !promptOverride && !opts?.preserveInput && await submitOwnLeftover()
      && boxRuntime) {
      // The reads above describe the box before this submission. It's read again, as the recovery above does, so what this
      // message leaves behind if its own paste or Enter fails is judged by the box as it is now (not assumed empty).
      boxReadAt = this.now().getTime();
      const after = await this.captureInputBox(readTarget, boxRuntime, { remainingMs: INPUT_BOX_READ_DEADLINE_MS }, readTarget !== sessionName);
      boxReadClear = after.status === "empty" || (after.status === "likely-suggestion" && after.confidence === "high");
      boxReadNotClear = !boxReadClear;
      if (boxReadClear) this.noteOwnInput(sessionMeta.nodeId, boxReadAt, null);
    }

    // A known owned message that survived its bounded submission attempts must not absorb this message, even when
    // ordinary draft delivery allows joining a person's draft. Its attribution remains for a later retry.
    if (callerSignal(opts)?.aborted) return observe({ ...cancelledSend(), ...(waitMode ? waitEvidence : {}) });
    if (ownLeftoverStillStaged) {
      return observe({ ok: false, sessionName, reason: "target_needs_input", sent: false, inputPhase: "not_reached",
        ...(waitMode ? waitEvidence : {}),
        error: `OpenRig couldn't submit its earlier message in '${sessionName}'; it was still in the input box when OpenRig last read it. This new message was not typed. Inspect the earlier message before retrying.` });
    }
    // An earlier message to this occupant that may sit in the box unsubmitted: its paste's tmux call didn't answer, or its
    // Enter failed or was never sent. tmux runs commands in order, so once this read answers, an earlier paste that was
    // going to run has run, and its outcome shows in the box. Exactly that text there is submitted on its own first
    // (#14), so the two never arrive as one; a clear box means it isn't there. A box that can't be read, from a server
    // that answers, settles nothing: this message is delivered and the result says it may join the earlier one. A server
    // that doesn't answer ends the send below, with nothing typed and the record kept.
    const unconfirmed = sessionMeta.nodeId && !ownLeftoverSubmitted && !ownLeftoverStillStaged && !opts?.preserveInput && !promptOverride
      && opts?.expectedActivity === undefined && !opts?.deliverNowOrNotAtAll ? this.ownLeftovers.get(sessionMeta.nodeId) : undefined;
    if (unconfirmed?.unsettled && (runtime === "claude-code" || runtime === "codex")) {
      // A read that fails in any way (thrown at once, too) is no reading: unreadable.
      const pane = await Promise.resolve().then(() => this.runStage("session_transport.submit_confirm_capture",
        () => this.tmuxAdapter.capturePaneContent(readTarget, STARTUP_SUBMIT_CAPTURE_LINES))).catch(() => null);
      const seen = unconfirmed.occupant === this.currentOccupant(sessionMeta.nodeId!)
        ? await this.ownTypedText(sessionName, pane, unconfirmed.text, unconfirmed.pastedAt, runtime) : "other";
      if (seen === "full" || seen === "collapsed") {
        if (!await submitOwnLeftover(true) && ownLeftoverStillStaged) {
          return observe({ ok: false, sessionName, reason: "target_needs_input", sent: false, inputPhase: "not_reached",
            ...(waitMode ? waitEvidence : {}),
            error: `OpenRig couldn't submit its earlier message in '${sessionName}'; it was still in the input box when OpenRig last read it. This new message was not typed. Inspect the earlier message before retrying.` });
        }
        // Shown only as its collapsed label, it isn't OpenRig's to submit on a later send (submitOwnLeftover): this message
        // joins it, and says so, as when the draft read found that label, rather than the two arriving as one without a word.
        const joined = unprovenJoined();
        if (joined && !sendAdvisory?.includes(joined)) sendAdvisory = [sendAdvisory, joined].filter(Boolean).join(" ");
      } else if (seen === "unreadable") {
        const silent = await notAnswering();
        if (silent) return observe({ ...silent, ...(waitMode ? waitEvidence : {}) });
        // Kept until this send's input may start: a send that ends before that leaves the earlier record as it was.
        heldLeftover = unconfirmed;
        joinedUnreadLeftover = `OpenRig's earlier message to '${sessionName}' may still be in its input box, unsubmitted (OpenRig couldn't confirm it was submitted, and the box couldn't be read): this message may have joined it.`;
        sendAdvisory = [sendAdvisory, joinedUnreadLeftover].filter(Boolean).join(" ");
      } else this.ownLeftovers.delete(sessionMeta.nodeId!);
      if (callerSignal(opts)?.aborted) return observe({ ...cancelledSend(), ...(waitMode ? waitEvidence : {}) });
    }
    const silentBeforePaste = await notAnswering();
    if (silentBeforePaste) return observe({ ...silentBeforePaste, ...(waitMode ? waitEvidence : {}) });

    // 3. Deliver ordinary messages as paste, audited prompt answers as key input.
    if (observed) observed.sentHash = hashSentText(text);
    // The caller's cancellation is checked once more at the adapter's last step before the paste (after its buffer
    // setup). A refusal there is proven pre-input and returns caller_cancelled; Enter below never checks it.
    const cancel = callerSignal(opts);
    if (cancel?.aborted) return observe({ ...cancelledSend(), ...(waitMode ? waitEvidence : {}) });
    // A held message's retry reads its admission again at the adapter's last step before the paste, as it did under the
    // lease: a drain, restore or mode change that began during the awaited steps since then keeps it held, nothing pasted.
    const retry = opts?.retryAdmission;
    const beforePaste = cancel || retry || beforeEnter ? () => {
      opts?.beforeWrite?.();
      if (retry) {
        let admitted = false;
        try { admitted = retry(); } catch { /* a check that can't be read keeps the message held */ }
        if (!admitted) throw new DeliveryGuardError(HELD_RETRY_NOT_ADMITTED, "The held message's retry is no longer admitted (delivery mode, drain or restore changed while it waited); nothing was pasted.");
      }
      if (cancel?.aborted) throw new DeliveryGuardError(CALLER_CANCELLED, "caller cancelled before the paste");
      beforeEnter?.();
    } : opts?.beforeWrite;
    const preserveInput = opts?.preserveInput ? async () => {
      const readBox = async () => runtime === "claude-code" || runtime === "codex"
        ? this.captureInputBox(readTarget, runtime, { remainingMs: INPUT_BOX_READ_DEADLINE_MS }, readTarget !== sessionName) : null;
      const box = opts?.readinessFromPaneOnly && runtime === "claude-code"
        ? (await this.readAtReadableSize(sessionName, { width: 120, height: 40 }, { remainingMs: CAPTURE_READABLE_BUDGET_MS }, readBox)).value
        : await readBox();
      if (bindingChanged()) throw new DeliveryGuardError("draft_input_changed", "The managed input target changed; no input was written.");
      const clear = box?.status === "empty" || (box?.status === "likely-suggestion" && box.confidence === "high");
      const typed = box?.status === "typed" || box?.status === "typed-with-suggestion";
      if (!clear && (opts?.preserveInput !== "typed" || typed)) {
        heldInputBox = box?.status ?? "unknown";
        if (box) {
          const { status, confidence, evidence, cursor } = box;
          heldInputBoxReading = { status, confidence, evidence, cursor };
        }
        throw new DeliveryGuardError(box?.status === "typed" ? "draft_input_busy" : "draft_input_unknown",
          `Managed input waits for an empty composer (it reads ${box?.status ?? "unknown"}). Your draft was left untouched; inspect the pane before retrying.`, inputReadDiagnostic("composer", box));
      }
      if (!clear) pastedOverInputBox = box?.status ?? "unknown";
    } : undefined;
    // A person can start a draft, or go on with one, between the reads above and this paste. Once a person's input is seen
    // at the seat since then, the box is read again in the adapter's last step before the paste, and text there that
    // draftAuthor finds a person's keeps this message out of it, with nothing typed. Before the Enter, the box is checked
    // again (below). Only where the draft rule above ran: transport.draft_delivery deliver, a Claude Code or Codex box.
    // Assigned in draftBeforePaste (a closure), so its type is stated rather than narrowed from undefined.
    let draftSinceRead = undefined as PersonDraft | undefined;
    const personGuard = boxRuntime && checksAuthor && !promptOverride && !opts?.preserveInput && this.draftDeliveryChoice() === "deliver"
      ? this.tmuxAdapter.deliveryGuard : undefined;
    // Whether that check found a writable terminal attached: with none, the check before the Enter doesn't ask tmux again.
    let terminalAttached = true;
    const draftBeforePaste = personGuard ? async () => {
      const seen = await personGuard.personInputSince(sessionName, boxReadAt).catch(() => null);
      if (seen?.seen === false && seen.why === "no_writable_client") terminalAttached = false;
      if (!seen?.seen) return;
      const box = await this.captureInputBox(readTarget, boxRuntime!, { remainingMs: INPUT_BOX_READ_DEADLINE_MS }, readTarget !== sessionName);
      if (box.status !== "typed" && box.status !== "typed-with-suggestion" && !(box.status === "unknown" && box.input)) return;
      const author = await this.draftAuthor(sessionName, sessionMeta.nodeId, { target: readTarget, runtime: boxRuntime }, box);
      if (author.author !== "person") return;
      draftSinceRead = author.draft;
      throw new DeliveryGuardError("draft_input_busy", personDraftNotice(sessionName, author.draft));
    } : undefined;
    // Set once the text write has been handed to the adapter: from then on a throw is not "nothing sent".
    let writeIssued = false;
    // #14: when OpenRig's paste went in, so a writable client active since then rules a collapsed label out as its own.
    const pastedAt = this.now().getTime();
    // #14: a paste that may be in the input box without its Enter (the paste's write was unconfirmed, or the Enter
    // failed or was never sent) is OpenRig's own text there. Recorded as such, the next send submits it on its own
    // first (submitOwnLeftover) instead of joining it as if it were a person's draft. As for a confirmed paste below.
    // A slash command is never recorded: pressing Enter on it again would run it again, and its sender (managed
    // compaction's /compact, say) decides that itself. A message that only starts with a path ("/tmp/x is ready") is.
    // The record is unsettled: the next send reads the box before it types (below).
    // `ownedFrom` is the cutoff for a person's activity: the paste time, or for a paste that wasn't confirmed, the clear read.
    const noteUnsubmitted = (ownedFrom: number = pastedAt): void => {
      if ((runtime !== "claude-code" && runtime !== "codex") || !sessionMeta.nodeId || promptOverride || arrowKey || SLASH_COMMAND.test(text)
        || opts?.preserveInput || opts?.typedExactly || opts?.expectedActivity !== undefined || opts?.deliverNowOrNotAtAll) return;
      this.ownLeftovers.set(sessionMeta.nodeId, { occupant: this.currentOccupant(sessionMeta.nodeId), text, pastedAt: ownedFrom, unsettled: true });
    };
    const tagIssued = (error: unknown): never => {
      if (writeIssued && error && typeof error === "object") {
        Object.assign(error, { inputAttempted: true, ...(joinedUnreadLeftover ? { joinedWarning: joinedUnreadLeftover } : {}) });
      }
      throw error;
    };
    // A recovery above submitted OpenRig's own earlier text: the baseline is read again now, so what that submission put in
    // the pane isn't counted as this message's arrival.
    if (opts?.verify && verifyBaselineStale) await capturePreVerify();
    let inputReceived: PreparedInput | undefined;
    if (runtime === "omp-tui" && !promptOverride) {
      try {
        const adapter = this.runtimeAdapters["omp-tui"];
        if (!adapter?.prepareInput) throw new Error("OMP input acknowledgement unavailable; no text was sent.");
        inputReceived = adapter.prepareInput(sessionName, text);
      } catch (error) {
        return observe({ ok: false, sessionName, sent: false, inputPhase: "not_reached", reason: "send_failed", outcome: "failed", error: (error as Error).message });
      }
    }
    const textResult = await this.runStage(
      "session_transport.send_text",
      () => {
        opts?.beforeWrite?.();
        // The sender's own check passed: from here the write goes to the adapter, so the earlier record goes now. A throw
        // from that check leaves it as it was.
        if (heldLeftover) this.ownLeftovers.delete(sessionMeta.nodeId!);
        writeIssued = true;
        if (arrowKey) return this.tmuxAdapter.sendKeys(sessionName, [arrowKey], () => {
          if (checkOriginal) originalCheck?.assertCurrent();
          beforePaste?.();
        }, { beforeKeys: async () => { await checkOriginal?.(); await preserveInput?.(); } });
        if (checkOriginal) return this.tmuxAdapter.sendText(sessionName, text, () => { beforeOriginalInput(); beforePaste?.(); }, {
          ...(promptOverride ? { bracketed: false } : {}), ...(opts?.expectedActivity !== undefined || opts?.deliverNowOrNotAtAll ? { noAutomaticResubmit: true } : {}),
          beforePaste: async () => { await overrideBeforePaste?.(); await checkOriginal(); if (preserveInput) await preserveInput(); await draftBeforePaste?.(); },
        });
        if (promptOverride) return this.tmuxAdapter.sendText(sessionName, text, beforePaste, { bracketed: false,
          beforePaste: preserveInput ? async () => { await overrideBeforePaste?.(); await preserveInput(); } : overrideBeforePaste });
        if (preserveInput) return this.tmuxAdapter.sendText(sessionName, text, beforePaste, { beforePaste: preserveInput });
        if (draftBeforePaste) return this.tmuxAdapter.sendText(sessionName, text, beforePaste, { beforePaste: draftBeforePaste });
        return beforePaste ? this.tmuxAdapter.sendText(sessionName, text, beforePaste) : this.tmuxAdapter.sendText(sessionName, text);
      },
      (result) => result.ok ? "ok" : "failed",
    ).catch(error => {
      if (opts?.deliverNowOrNotAtAll && writeIssued) this.invalidateStaleOwnLeftover(sessionMeta.nodeId);
      inputReceived?.cancel?.(); return tagIssued(error);
    });
    // OpenRig's own text may now be in the input (a paste that went in, or one whose result was lost).
    if (textResult.ok || textResult.inputIssued === true) this.noteOwnInput(sessionMeta.nodeId, pastedAt, arrowKey ? undefined : text);
    if (textResult.ok && opts?.deliverNowOrNotAtAll) this.invalidateStaleOwnLeftover(sessionMeta.nodeId);
    if (!textResult.ok) inputReceived?.cancel?.();
    // Ended before any input (refused, cancelled, or the server stopped answering at the buffer step): the earlier record
    // goes back, unless something newer took its place.
    if (!textResult.ok && heldLeftover && !this.ownLeftovers.has(sessionMeta.nodeId!)) {
      const code = typeof textResult.code === "string" ? textResult.code : "";
      if (textResult.inputIssued === false || code === CALLER_CANCELLED || code === "recipient_binding_changed" || enterWithheld(code)
        || code.startsWith("override_input_") || code === HELD_RETRY_NOT_ADMITTED) this.ownLeftovers.set(sessionMeta.nodeId!, heldLeftover);
    }
    if (!textResult.ok && textResult.code === CALLER_CANCELLED && cancel?.aborted) {
      return observe({ ...cancelledSend(), ...(waitMode ? waitEvidence : {}) });
    }
    if (!textResult.ok && textResult.code === "recipient_binding_changed") return observe({ ...changedRecipient(), ...(waitMode ? waitEvidence : {}) });
    // The check right before the paste found a person's draft begun since the box read clear: nothing was typed.
    if (!textResult.ok && draftSinceRead && textResult.code === "draft_input_busy") return keptOutOfDraft(draftSinceRead);
    if (!textResult.ok) {
      // A draft refusal is the guard holding the write before any input; it is not an attempted write.
      const policyRefusal = typeof textResult.code === "string" && (enterWithheld(textResult.code) || textResult.code.startsWith("override_input_")
        || textResult.code === HELD_RETRY_NOT_ADMITTED);
      if (opts?.deliverNowOrNotAtAll && !policyRefusal && textResult.inputIssued !== false) this.invalidateStaleOwnLeftover(sessionMeta.nodeId);
      const noInput = policyRefusal || textResult.inputIssued === false;
      // The server stopped answering while the paste was being prepared (its buffer step), before any check or input:
      // not delivered, as when that's found before the write, so a held message stays held for its next try.
      if (!policyRefusal && textResult.notAnswering) return observe({ ...notAnsweringResult(sessionName, textResult.notAnswering), ...(waitMode ? waitEvidence : {}) });
      // Whether this paste landed is unknown: the next send to this occupant settles it before it types (see above). It's
      // recorded only when the box read clear just before the paste: otherwise matching text there may be a person's
      // draft, and OpenRig never presses Enter on it as its own.
      if (!noInput && boxReadClear) noteUnsubmitted(boxReadAt);
      return observe({
        ok: false,
        sessionName,
        reason: policyRefusal ? textResult.code : "send_failed",
        ...(textResult.inputReadFailure ? { inputReadFailure: textResult.inputReadFailure } : {}),
        outcome: "failed",
        // The adapter's draft checks run before the paste (only file/buffer preparation precedes them), and its
        // after-paste observation cannot fail the write, so a draft_* receipt proves the target input was never reached.
        inputPhase: noInput ? "not_reached" as const : "attempted" as const,
        error: !noInput && (opts?.expectedActivity !== undefined || opts?.deliverNowOrNotAtAll)
          ? `The paste outcome for '${sessionName}' is unconfirmed. Enter was not sent. Inspect the input before taking further action.`
          : `Failed to send ${arrowKey ?? "text"} to '${sessionName}': ${textResult.message}`,
        ...(waitMode ? waitEvidence : {}),
        ...(noInput || (waitMode && opts?.expectedActivity === undefined && !opts?.deliverNowOrNotAtAll) ? { sent: false } : {}),
      });
    }
    // The adapter's note on a text it delivered (psmux: a Windows Codex pane whose reader it couldn't confirm).
    if (textResult.warnings?.length) sendAdvisory = [sendAdvisory, ...textResult.warnings].filter(Boolean).join(" ");
    if (arrowKey) return observe({ ok: true, sessionName, sent: true, verified: false,
      outcome: "rendered-unconfirmed", promptInteraction: "unverified",
      warning: [sendAdvisory, `Sent the ${arrowKey} key once. Inspect the result in the OMP terminal. No Enter was sent.`].filter(Boolean).join(" ") });
    try { opts?.onInputEffect?.("pasted", { text }); } catch { /* Observation cannot change a completed paste. */ }

    // From the successful paste to Enter the text may sit in the seat's input. Any throw in this span is
    // tagged inputWritten, so no caller reports it as unsent; a step added here later stays covered.
    let boxBefore: { seat: SeatReading; reading: InputBoxReading; pid: number | null; pane: string | null } | null = null;
    let submitResult;
    let enterIssued = false; // set as the Enter key is handed to the adapter
    // A sender's own check that stops the Enter (managed compaction cancelled or stopped meanwhile, a changed binding or
    // conversation): the text is that sender's to deal with, so nothing is recorded as OpenRig's own leftover.
    let enterStoppedByCheck = false;
    const checked = (check: () => void) => () => { try { check(); } catch (error) { enterStoppedByCheck = true; throw error; } };
    let promptSubmit: PromptSubmitWatch | null = null;
    try {
      // Native OMP acknowledges complete paste dispatch; a fixed delay races slow terminal ingestion.
      if (inputReceived) {
        try {
          const warning = await inputReceived();
          if (warning) sendAdvisory = [sendAdvisory, warning].filter(Boolean).join(" ");
        } catch (error) {
          return observe({ ok: false, sessionName, sent: true, inputPhase: "written", reason: "submit_failed", outcome: "failed", error: (error as Error).message });
        }
      } else await this.sleep(200);

      // With transport.verify_input_box on, one bounded read of the input box and its pane process before
      // Enter (a 500 ms budget after the 200 ms wait). Its input-box reading only reports; its capture is also the screen the
      // dialog check below reads, so the screen isn't captured twice.
      // The seat is read from the existing --verify capture taken before the paste (the whole screen); no new read.
      if (inputBoxRuntime && !promptOverride) {
        const read = await this.readWithinDeadline("session_transport.input_box_capture", () => Promise.all([
          this.tmuxAdapter.getPanePid(readTarget).catch(() => null),
          this.tmuxAdapter.capturePaneContent(readTarget, 30).catch(() => null),
        ]));
        boxBefore = { seat: readSeatBeforePaste(preVerifyContent, inputBoxRuntime, sessionName),
          reading: readInputBox(read?.[1] ?? null, inputBoxRuntime, text), pid: read?.[0] ?? null, pane: read?.[1] ?? null };
      }

      if (rechecksBinding && bindingChanged()) return observe(changedRecipient(true));

      if (promptOverride) {
        const pane = await this.runStage("session_transport.prompt_override_pre_submit_capture",
          () => this.tmuxAdapter.capturePaneContent(readTarget, 50)).catch(() => null);
        if (rechecksBinding && bindingChanged()) return observe(changedRecipient(true));
        const staged = promptAnswerStaged(pane, text, runtime);
        // A screen that couldn't be read, or one with no input box the parser recognizes, is not evidence the answer
        // was consumed or joined: outside a recognized prompt, submit it and say so. Visible evidence, or a
        // recognized prompt, still withholds Enter.
        if (staged === "not_staged" || (staged !== "staged" && overrideAtPrompt)) {
          return observe({ ok: true, sessionName, sent: true, verified: false, outcome: "rendered-unconfirmed", promptInteraction: "unverified",
            warning: [sendAdvisory, "prompt-override: answer sent as unbracketed input; submission unverified. No trailing Enter: the complete answer is not visibly staged (it may have been consumed, the prompt changed, or observation is unavailable)."].filter(Boolean).join(" ") });
        }
        sendAdvisory = [sendAdvisory, staged === "staged"
          ? "prompt-override: answer sent as unbracketed input; Enter submitted the complete still-staged answer."
          : staged === "unreadable"
            ? "prompt-override: answer sent as unbracketed input; the screen couldn't be read, so Enter was sent without confirming the staged answer."
            : "prompt-override: answer sent as unbracketed input; no input box was recognized on the screen, so Enter was sent without confirming the staged answer."].filter(Boolean).join(" ");
      }

      // A dialog drawn after the readiness check, while this message was being typed, can take the Enter as its answer:
      // Claude Code 2.1.316 draws a permission prompt in place of the input box and accepts its highlighted Yes. A seat
      // mid-turn can start a tool and show its permission dialog at any moment, so unless the check read the seat idle, the
      // screen is read once more just before the Enter, with the readiness check's own dialog reader. An idle reading taken
      // before this send pressed Enter on OpenRig's own earlier message (submitOwnLeftover, or the typing guard's withheld
      // paste, which the adapter submits just before this message's paste, #2429) no longer holds: that Enter can start a
      // turn, so the screen is read then too, whether or not the seat confirmed taking it. A dialog there
      // withholds it, unless Claude's own input box is still drawn under it holding this text (2.1.356 keeps the box and
      // queues the message). A deliberate answer (--dangerously-interact) has its own check above.
      const guardPressed = this.tmuxAdapter.deliveryGuard?.submittedOwnLeftover(sessionName) === true;
      if (!promptOverride && (ownLeftoverPressed || guardPressed || (checkedActivity ?? waitEvidence.activity)?.state !== "idle")) {
        const dialog = await this.dialogOnScreen({ sessionName, runtime, attachmentType: sessionMeta.attachmentType, binding: observed?.binding, text,
          ...(boxBefore ? { screen: boxBefore.pane } : {}) });
        // As after the prompt-override read above: a binding that changed during this read means it wasn't of the pane the
        // Enter would go to, whatever it showed.
        if (rechecksBinding && bindingChanged()) return observe(changedRecipient(true));
        if (dialog) {
          // After the guard's own paste, this one stays the guard's: kept as a paste whose Enter the guard withheld, named by
          // its facts in the receipt, and submitted by the next delivery or the bounded follow-up once the prompt is gone and
          // the input shows exactly it, rather than every later one being held behind it (#2429).
          if (guardPressed) await this.tmuxAdapter.deliveryGuard?.keepOwnPaste(sessionName, "target_needs_input").catch(() => undefined);
          const withheldPaste = guardPressed ? this.tmuxAdapter.deliveryGuard?.withheldPaste(sessionName) : undefined;
          // Wait evidence keeps its waitedMs and attempts; the activity is the dialog's, not what the wait ended on.
          return observe({ ok: false, sessionName, reason: "target_needs_input", outcome: "failed", inputPhase: "written", sent: true,
            ...(waitMode ? waitEvidence : {}), activity: dialog, ...(withheldPaste ? { withheldPaste } : {}),
            error: `Text was pasted into '${sessionName}', but Enter was not sent: a prompt opened there while the message was being typed (${dialog.reason}), and a message must not answer it.${promptRoute(sessionName, dialog)} The text may be in its input box or may have been taken by the prompt; inspect it before sending again.` });
        }
      }

      // #14: the runtime's own report that it took this message, watched from just before the Enter (#4096's watch): Claude's
      // UserPromptSubmit hook. A Codex seat is confirmed from its input box, and its report counts only once the box no
      // longer shows this message (`confirmTypedSubmission`). A typed message only: an audited prompt answer and managed compaction's own input keep
      // their rules.
      // Observation only: a watch that can't be set up leaves the send as before.
      if ((runtime === "claude-code" || runtime === "codex") && !promptOverride && !opts?.preserveInput && !opts?.typedExactly && sessionMeta.nodeId && this.eventBus) {
        try { promptSubmit = watchPromptSubmit({ db: this.db, eventBus: this.eventBus, sessionRegistry: this.sessionRegistry, sleep: this.sleep }, sessionMeta.nodeId, sessionName); }
        catch { /* sent as before */ }
      }

      // A person who starts typing between this paste and its Enter would have their first words submitted with it. The
      // check runs in the Enter's own last awaited step (the adapter's beforeKeys: after its pane lookup and this send's
      // conversation check, and again before its read-only-client fallback). Once a person's input is seen at the seat
      // since the paste, the box is read, and when it holds more than this message the Enter is held back. In the last
      // synchronous step before the key, input through OpenRig's own terminal since that check holds it back too. Both
      // texts stay in the box: nothing is submitted or removed, and the paste isn't recorded as OpenRig's own (it sits
      // beside a person's words). Any other reading, an unreadable one included, sends as before.
      // Assigned in the checks below (closures), so their types are stated rather than narrowed.
      let enterHeldFor = undefined as PersonDraft | undefined;
      let personCheckedAt = Number.POSITIVE_INFINITY;
      const personHeldBack = (draft: PersonDraft): never => {
        enterHeldFor = draft;
        const how = draft.via === "openrig_terminal" ? "someone typed into it through OpenRig's terminal" : "someone typed at a terminal attached to it";
        throw new DeliveryGuardError("draft_input_changed", `${how} (${draft.inputAt}) after the paste, and its input box may now hold more than this message. Nothing was submitted or removed: the person's words and this message are both in the input box.`);
      };
      const personBeforeEnter = personGuard ? async () => {
        personCheckedAt = Date.now();
        const seen = await personGuard.personInputSince(sessionName, pastedAt, { terminalClients: terminalAttached }).catch(() => null);
        if (!seen?.seen) return;
        const pane = await this.tmuxAdapter.capturePaneContent(readTarget, 30).catch(() => null);
        // As after every read between this paste and its Enter: a Claude seat whose binding changed while the box was read
        // (its native conversation, in the same pane and occupant, say) takes no Enter, and the result says so.
        if (rechecksBinding && bindingChanged()) throw new DeliveryGuardError("recipient_binding_changed", "the recipient's binding changed");
        if (readInputBox(pane, boxRuntime!, text) === "other") personHeldBack({ via: seen.via, inputAt: seen.at, since: new Date(pastedAt).toISOString() });
      } : undefined;
      const personAtKey = personGuard ? () => {
        // After every await of the check above, and of the adapter's steps before it: a Claude seat whose binding changed
        // meanwhile (its native conversation, in the same pane and occupant) takes no Enter, as a rotation-admitted send's
        // beforeEnter does. The key's own identity checks compare pane and occupant, not the conversation.
        if (rechecksBinding && bindingChanged()) throw new DeliveryGuardError("recipient_binding_changed", "the recipient's binding changed");
        const at = Number.isFinite(personCheckedAt) ? personGuard.openRigInputSince(sessionName, personCheckedAt) : null;
        if (at) personHeldBack({ via: "openrig_terminal", inputAt: at, since: new Date(pastedAt).toISOString() });
      } : undefined;
      // 5. Submit (Enter)
      submitResult = await this.runStage(
        "session_transport.submit",
        () => {
          if (checkOriginal) return this.tmuxAdapter.sendKeys(sessionName, ["Enter"], checked(() => { beforeOriginalInput(); beforeEnter?.(); personAtKey?.(); enterIssued = true; }),
            { beforeKeys: async () => { try { await checkOriginal(); } catch (error) { enterStoppedByCheck = true; throw error; } await personBeforeEnter?.(); } });
          checked(() => opts?.beforeWrite?.())(); enterIssued = true;
          if (personBeforeEnter) return this.tmuxAdapter.sendKeys(sessionName, ["Enter"], checked(() => {
            opts?.beforeWrite?.();
            try { beforeEnter?.(); personAtKey?.(); } catch (error) { enterIssued = false; throw error; }
          }), { beforeKeys: async () => { try { await personBeforeEnter(); } catch (error) { enterIssued = false; throw error; } } });
          return opts?.beforeWrite || beforeEnter
            ? this.tmuxAdapter.sendKeys(sessionName, ["Enter"], checked(() => {
              opts?.beforeWrite?.();
              try { beforeEnter?.(); } catch (error) { enterIssued = false; throw error; }
            })) : this.tmuxAdapter.sendKeys(sessionName, ["Enter"]);
        },
        (result) => result.ok ? "ok" : "failed",
      );
      // The person-input check held the Enter back: both texts are in the box, and the result says so (not recorded as
      // OpenRig's own leftover).
      if (!submitResult.ok && enterHeldFor && submitResult.code === "draft_input_changed") {
        promptSubmit?.stop();
        return observe({ ok: false, sessionName, reason: "draft_input_changed", outcome: "failed", inputPhase: "written", sent: true,
          ...(waitMode ? waitEvidence : {}), personDraft: enterHeldFor,
          error: `Text was pasted into '${sessionName}', but Enter was not sent: ${submitResult.message}` });
      }
      if (!submitResult.ok) {
        promptSubmit?.stop();
        if (submitResult.code === "recipient_binding_changed") return observe(changedRecipient(true));
        const policyRefusal = enterWithheld(submitResult.code);
        // A refusal by the draft-aware guard keeps the guard's own record of its paste (#2429); an Enter the sender's own
        // check stopped is the sender's to deal with.
        if (!policyRefusal && !enterStoppedByCheck && !boxReadNotClear) noteUnsubmitted();
        // The guard's facts about the paste it left in the input, read under this send's own lease.
        const withheldPaste = policyRefusal ? this.tmuxAdapter.deliveryGuard?.withheldPaste(sessionName) : undefined;
        return observe({
          ok: false,
          sessionName,
          reason: policyRefusal ? submitResult.code : "submit_failed",
          ...(submitResult.inputReadFailure ? { inputReadFailure: submitResult.inputReadFailure } : {}),
          ...(withheldPaste ? { withheldPaste } : {}),
          outcome: "failed",
          inputPhase: "written",
          error: policyRefusal
            ? `Text was pasted into '${sessionName}', but Enter was not sent: ${submitResult.message} Inspect the current input before submitting it.`
            : `Text is in '${sessionName}', but the Enter reported a failure, so the submission outcome is unconfirmed. The agent may need manual attention.`,
          ...(waitMode || policyRefusal ? { sent: true, ...waitEvidence } : {}),
        });
      }
    } catch (error) {
      promptSubmit?.stop();
      // An adapter without the delivery guard throws the refusal instead of returning it; no key was sent.
      if (!enterIssued && error instanceof DeliveryGuardError && error.code === "recipient_binding_changed") return observe(changedRecipient(true));
      // A refusal thrown by a check (the guard's or the sender's) isn't an Enter that failed: nothing is recorded.
      if (!enterStoppedByCheck && !(error instanceof DeliveryGuardError) && !boxReadNotClear) noteUnsubmitted();
      if (error && typeof error === "object") Object.assign(error, { inputWritten: true, enterAttempted: enterIssued, ...(joinedUnreadLeftover ? { joinedWarning: joinedUnreadLeftover } : {}) });
      throw error;
    }
    try { opts?.onInputEffect?.("submitted"); } catch { /* Observation cannot change a completed submission. */ }

    // #14: tmux taking the Enter doesn't mean Claude got it. Claude's report confirms the message; without one, OpenRig's
    // own text still in the box gets the guarded Enter again, and what can't be confirmed is said, never sent again.
    let submission: TypedSubmission | undefined;
    if (promptSubmit) {
      try {
        submission = await this.confirmTypedSubmission({ sessionName, readTarget, runtime: runtime === "codex" ? "codex" : "claude-code", text, pastedAt, watch: promptSubmit,
          ...(opts?.expectedActivity === undefined && !opts?.deliverNowOrNotAtAll ? { enter: guardedEnter } : {}) });
      } catch (error) {
        submission = { state: "unconfirmed", retries: 0, staged: false, reason: `OpenRig couldn't observe it (${error instanceof Error ? error.message : String(error)})` };
      } finally {
        promptSubmit.stop();
      }
      if (opts?.expectedActivity === undefined && !opts?.deliverNowOrNotAtAll) this.noteOwnLeftover(sessionMeta.nodeId!, text, pastedAt, submission, runtime === "codex" ? "codex" : "claude-code");
      const note = typedSubmissionNote(sessionName, { ...submission, harness: runtime === "codex" ? "Codex" : "Claude" }, opts?.expectedActivity === undefined && !opts?.deliverNowOrNotAtAll);
      if (note) sendAdvisory = [sendAdvisory, note].filter(Boolean).join(" ");
    }
    if (ownLeftoverSubmitted) sendAdvisory = ["OpenRig first submitted its own earlier message, which was still in the seat's input box; this one went after it.", sendAdvisory].filter(Boolean).join(" ");
    const reported = submission?.state === "reported";
    const submissionResult: Partial<SendResult> = {
      ...(submission?.state === "reported" ? { submission: "reported" as const } : submission?.state === "unconfirmed" ? { submission: "unconfirmed" as const } : {}),
      ...(ownLeftoverSubmitted ? { ownPasteSubmitted: true as const } : {}),
    };

    const interaction = promptOverride ? { promptInteraction: "enter-sent" as const } : {};

    // 6. Verify if requested. At this point text + Enter BOTH succeeded, so the
    // message LANDED; the capture only re-confirms the render. Not re-confirming
    // (a TUI redraw race, or the capture throwing) is therefore the honest
    // middle outcome `rendered-unconfirmed` — never a failure (OPR.99.0.6.3).
    if (opts?.verify) {
      await this.sleep(500);
      const captureSeq = observed ? nextCaptureSeq++ : 0;
      try {
        const content = await this.runStage(
          "session_transport.post_capture",
          () => runtime === "terminal" || !verificationSnippet(text).envelope ? this.tmuxAdapter.capturePaneContent(readTarget, 30)
            : this.tmuxAdapter.capturePaneContent(readTarget, 30, { joinWrappedLines: true }),
        );
        if (observed) observed.post = captureSlot(content, this.now().toISOString(), captureSeq);
        // A terminal prompt is command history, not an agent composer. Preserve
        // its original prefix-count verification even while a command is running.
        const terminal = runtime === "terminal";
        const { snippet, envelope } = terminal ? { snippet: text.slice(0, 40), envelope: false } : verificationSnippet(text);
        // Only Codex gains »; all other runtimes keep the existing boundaries.
        const promptClass = runtime === "codex" ? COMPOSER_PROMPT_CLASS : "❯›";
        const transcript = terminal ? (pane: string | null) => pane ?? ""
          : (pane: string | null) => envelope ? verificationTranscript(pane, promptClass)
            : normalizeVerificationText(verificationTranscript(pane, promptClass));
        const count = envelope ? (pane: string, expected: string) => countEnvelopeOccurrences(pane, expected, promptClass) : countOccurrences;
        const postTranscript = transcript(content);
        let preCount = count(transcript(preVerifyContent), snippet);
        let postCount = count(postTranscript, snippet);
        if (runtime === "codex" && envelope && preVerifyContent?.trim()) {
          // A redraw can hide the composer, making the last historical prompt look like input. Keep it in the baseline.
          const drawn = drawnEnvelopeText(text, true);
          preCount += countDrawnEnvelopes(preVerifyContent, drawn);
          postCount += countDrawnEnvelopes(postTranscript, drawn);
        }
        // An audited prompt answer reads no box (no extra read is added for it), so it reads unconfirmed; it never
        // falls back to the count below.
        const inputBox = boxBefore && inputBoxRuntime
          ? await this.inputBoxEvidence(sessionName, readTarget, sessionMeta, boxBefore, readInputBox(content, inputBoxRuntime, text, boxBefore.pane))
          : undefined;
        // With the setting on, only a seat proven idle before the paste and input-box evidence verify: exact before
        // Enter, empty after, same process. A not-idle or unknown seat always reads unconfirmed.
        // #14: Claude's report that it took the message verifies it too, unless the setting's own rule applies; OpenRig's
        // text still in the box never does.
        // A Codex box we couldn't read or attribute doesn't prove the message left it. Transcript text or an older
        // prompt report cannot verify it; the optional input-box check still gets its own before/after proof.
        const stillStaged = submission?.state === "unconfirmed" && submission.staged;
        const codexUnconfirmed = runtime === "codex" && submission?.state === "unconfirmed";
        const verified = !stillStaged && (inputBoxRuntime
          ? inputBox?.seat === "idle" && inputBox.before === "exact" && inputBox.after === "empty" && inputBox.sameProcess
          : !codexUnconfirmed && (reported || postCount > preCount));
        return observe({ ok: true, sessionName, ...interaction, ...submissionResult, verified, outcome: verified ? "delivered" : "rendered-unconfirmed", ...(sendAdvisory ? { warning: sendAdvisory } : {}), ...(waitMode ? { sent: true, ...waitEvidence } : {}) });
      } catch {
        if (observed && observed.post.state === "not_reached") {
          observed.post = { state: "unavailable", cause: "capture_error", capturedAt: this.now().toISOString(), captureSeq };
        }
        const verified = reported && !inputBoxRuntime;
        return observe({ ok: true, sessionName, ...interaction, ...submissionResult, verified, outcome: verified ? "delivered" : "rendered-unconfirmed", ...(sendAdvisory ? { warning: sendAdvisory } : {}), ...(waitMode ? { sent: true, ...waitEvidence } : {}) });
      }
    }

    // #14: a plain send says what its confirmation found: taken on Claude's report, or unconfirmed with the reason.
    const confirmed = reported ? { verified: true, outcome: "delivered" as const }
      : submission?.state === "unconfirmed" ? { verified: false, outcome: "rendered-unconfirmed" as const } : {};
    return observe({ ok: true, sessionName, ...interaction, ...submissionResult, ...confirmed, ...(sendAdvisory ? { warning: sendAdvisory } : {}), ...(waitMode ? { sent: true, ...waitEvidence } : {}) });
  }

  /** After a typed message's Enter to a Claude or Codex seat (#14). Claude's own report confirms it; a Codex seat, or one
   *  whose hooks don't report, is confirmed from its input box. Without a report, the input box is looked at: an empty box waits for the report (a paste drawn late, its Enter lost, #4096), and OpenRig's own text
   *  still there gets the guarded Enter again, at most STARTUP_SUBMIT_RETRIES times. Nothing is ever typed again. */
  private async confirmTypedSubmission(input: { sessionName: string; readTarget: string; runtime: "claude-code" | "codex"; text: string;
    pastedAt: number; watch: PromptSubmitWatch; enter?: GuardedEnter; exact?: boolean }): Promise<TypedSubmission> {
    const { sessionName, readTarget, runtime, text, pastedAt, watch } = input;
    const harness = runtime === "codex" ? "Codex" : "Claude";
    const result = (r: TypedSubmission): TypedSubmission => ({ ...r, harness });
    const look = async () => this.ownTypedText(sessionName,
      await this.runStage("session_transport.submit_confirm_capture",
        () => this.tmuxAdapter.capturePaneContent(readTarget, STARTUP_SUBMIT_CAPTURE_LINES)).catch(() => null), text, pastedAt, runtime, input.exact);
    let retries = 0;
    const again = (what: string) => retries ? `${what}, after OpenRig pressed Enter again on its own message` : what;
    // A seat whose hooks aren't known to report gets one look, as a fresh start's does: only OpenRig's own text still in
    // the box changes anything there, and no report is waited for.
    // Codex reports UserPromptSubmit only when queued input is submitted, not when a busy seat takes it into its queue, so a
    // Codex seat is confirmed from its box alone, as a seat without reporting hooks is. Its report may be an earlier queued
    // message's, so it counts only once the box no longer shows OpenRig's own text, never for a message still staged.
    const hooked = () => runtime !== "codex" && watch.hooked;
    const firstLook = () => hooked() ? SUBMIT_REPORT_FIRST_LOOK_MS : 200;
    const reportedBeforeLook = async (): Promise<boolean> => {
      if (runtime !== "codex") return watch.wait(firstLook());
      await this.sleep(firstLook());
      return false;
    };
    const ownStillThere = (seen: string) => seen === "full" || seen === "collapsed";
    if (await reportedBeforeLook()) return { state: "reported", retries };
    for (;;) {
      let seen = await look();
      if (runtime === "codex" && !ownStillThere(seen)) {
        if (seen === "clear") return watch.submitted ? { state: "reported", retries } : { state: "clear", retries, empty: true };
        return result({ state: "unconfirmed", retries, staged: false,
          reason: again(seen === "unreadable" ? "its input box couldn't be read" : "its input box did not confirm that this message was submitted") });
      }
      if (runtime !== "codex" && watch.submitted) return { state: "reported", retries };
      // Not OpenRig's own text any more: on a seat whose hooks don't report, that ends it as before. `empty` only when the box
      // actually read empty: a box that couldn't be read, or showed something else, confirms nothing.
      if (seen !== "full" && seen !== "collapsed" && !hooked()) return { state: "clear", retries, ...(seen === "clear" ? { empty: true as const } : {}) };
      if (seen === "clear") {
        if (await watch.wait(STARTUP_SUBMIT_EVIDENCE_WAIT_MS)) return { state: "reported", retries };
        seen = await look();
        if (watch.submitted) return { state: "reported", retries };
        if (seen === "clear") return result({ state: "unconfirmed", retries, staged: false, reason: again(`its input box reads empty, but ${harness} didn't report taking it`) });
      }
      if (seen !== "full" && seen !== "collapsed") {
        if (await watch.wait(STARTUP_SUBMIT_EVIDENCE_WAIT_MS)) return { state: "reported", retries };
        return { state: "unconfirmed", retries, staged: false, reason: again(seen === "unreadable" ? "its input box couldn't be read"
          : "its input box shows something other than this message") };
      }
      // OpenRig's own text is still in the box: Claude never got that Enter. Shown only as its label, a later send won't take it.
      const label = seen === "collapsed" ? { label: true as const } : {};
      if (!input.enter) return result({ state: "unconfirmed", retries, staged: true, reason: "the message is still in its input box after the single Enter", ...label });
      if (retries >= STARTUP_SUBMIT_RETRIES) {
        return { state: "unconfirmed", retries, staged: true, reason: `the message is still in its input box, unsent, after OpenRig pressed Enter on it ${retries + 1} times`, ...label };
      }
      const entered = await input.enter(text, async () => ownershipOf(await look()));
      if (!entered.ok && entered.changed) {
        if (runtime !== "codex" && await watch.wait(STARTUP_SUBMIT_EVIDENCE_WAIT_MS)) return { state: "reported", retries };
        return { state: "unconfirmed", retries, staged: false, reason: again("its input box changed before OpenRig could press Enter again") };
      }
      if (!entered.ok) return { state: "unconfirmed", retries, staged: true, reason: entered.unreadable
        ? "the message was still in its input box when OpenRig last read it, and the box couldn't be read again before another Enter"
        : `the message is still in its input box, unsent, and pressing Enter on it again didn't go through (${entered.detail})`, ...label };
      retries++;
      if (await reportedBeforeLook()) return { state: "reported", retries };
    }
  }

  /** Where OpenRig's own typed text stands in a Claude seat's input box (#14): `full` (this text), `collapsed` (only
   *  Claude's collapsed label for a paste of its line count), `clear`, `other` (anything else, a person's paste of the
   *  same shape included) or `unreadable`. `full` and `collapsed` also need no writable client active since the paste,
   *  the draft-aware guard's rule for a late label (#1871/#2429): the text compare ignores whitespace so a wrapped row
   *  still matches, so a person's edit of only spaces or line breaks reads the same, and a label shows no text at all.
   *  That rule holds only inside the send that pasted it. `exact`, for a later send: only this text counts, and such a
   *  label reads `label`, never OpenRig's (the guard's rule for a later delivery). It could be a person's own paste of
   *  the same size, and tmux lists only the clients attached now, so a person who pasted and then detached leaves no sign. */
  private async ownTypedText(sessionName: string, pane: string | null, text: string, pastedAt: number,
    runtime: "claude-code" | "codex" = "claude-code", exact = false): Promise<"full" | "collapsed" | "label" | "clear" | "other" | "unreadable"> {
    if (!pane?.trim()) return "unreadable";
    let shown: "full" | "collapsed" | null;
    if (runtime === "codex") {
      // Codex's box (#14): its rows with whitespace removed, as the verify reader compares them. A paste Codex shows only
      // as its `[Pasted Content N chars]` label counts Unicode scalars after newline normalization, as Codex 0.171's
      // paste_input.rs does. UTF-16 length would reject an owned paste containing an astral character.
      // Owning that label applies only with the typing guard's input check off. With it on, a paste Codex would collapse
      // (over 1000 scalars) is declined before it is pasted, and the guard never takes a Codex label as Enter authority:
      // a label left from before the check was turned on gets no Enter, and the next message isn't typed.
      const box = codexInputBox(pane);
      // A box the reader can't recognize (a status line wrapped past its bound, say) is no reading of the text at all.
      if (box === null) return "unreadable";
      if (!box.text) return "clear";
      const label = CODEX_COLLAPSED_PASTE.exec(box.text);
      const nativeCharacters = [...text.replace(/\r\n?/g, "\n")].length;
      shown = box.text === text.replace(/\s+/g, "") ? "full"
        : label && Number(label[1]) === nativeCharacters ? "collapsed" : null;
      if (!shown) return "other";
    } else {
      const state = inspectStartupStagedText(pane, text, "claude-code");
      if (state === "clear") return "clear";
      shown = state === "staged" ? "full" : startupOwnCollapsedPaste(pane, text, "claude-code") ? "collapsed" : null;
      if (!shown) return startupNoInputLine(pane, "claude-code") ? "unreadable" : "other";
    }
    if (exact && shown === "collapsed") return "label";
    if (typeof this.tmuxAdapter.lastClientActivity !== "function") return "other";
    try {
      const last = await this.tmuxAdapter.lastClientActivity(sessionName);
      // tmux reports whole seconds, so activity in the paste's own second counts as after it.
      return last === null || last + 1000 < pastedAt ? shown : "other";
    } catch {
      return "other";
    }
  }

  private invalidateStaleOwnLeftover(nodeId: string | null | undefined): void {
    // A partial write can leave the old text visible, and recovery ignores whitespace. Neither proves old ownership.
    if (nodeId) { this.ownLeftovers.delete(nodeId); this.tmuxAdapter.deliveryGuard?.forgetLeftover(nodeId); }
  }

  /** #14 for a seat's startup: its own input that it left staged in the input box (its Enter and retries lost) is
   *  OpenRig's text, so the next send to this occupant submits it first and is typed as its own input, never joined to it
   *  as a person's draft. `staged` false forgets it (a new startup paste). Recovery keeps #14's checks: the box must show
   *  exactly this text (or Claude's collapsed label for it), for the same occupant, with no terminal typing since the paste. */
  noteStartupInput(nodeId: string, text: string, pastedAt: number, staged: boolean): void {
    // Unsettled: no reading has shown whether its text is still in the box, so a box that can't be read keeps it OpenRig's.
    if (staged) this.ownLeftovers.set(nodeId, { occupant: this.currentOccupant(nodeId), text, pastedAt, unsettled: true });
    else this.ownLeftovers.delete(nodeId);
  }

  /** #14: retain an unconfirmed paste for the next send to this occupant. A Codex read that couldn't identify the box
   *  doesn't prove submission; recovery still requires a later owned-text read and the client-activity check. */
  private noteOwnLeftover(nodeId: string, text: string, pastedAt: number, submission: TypedSubmission,
    runtime: "claude-code" | "codex" = "claude-code"): void {
    if (submission.state === "unconfirmed" && (submission.staged || runtime === "codex")) {
      this.ownLeftovers.set(nodeId, { occupant: this.currentOccupant(nodeId), text, pastedAt });
    } else {
      this.ownLeftovers.delete(nodeId);
    }
  }

  private currentOccupant(nodeId: string): string | null {
    try { return this.sessionRegistry.currentOccupantTenure(nodeId)?.generationUuid ?? null; } catch { return null; }
  }

  private inputBoxSettingOn(): boolean {
    try { return this.verifyInputBox?.() === true; } catch { return false; }
  }

  /** A dialog on the screen now, classified as the readiness check's dialog reader classifies one, on a runtime declared
   *  to read dialogs: a permission prompt or a picker (on Codex, its command approval or hook trust gate). This send's own
   *  first line isn't a dialog: one that starts "1. " sits in the input box as a numbered row (isOwnFirstLine). On Claude,
   *  nothing is a dialog while its own input box is drawn holding this text (enterGoesToOwnClaudeBox): the Enter goes
   *  there. Null when there is none, or the screen can't be read in time. */
  private async dialogOnScreen(input: {
    sessionName: string; runtime: string | null; attachmentType: string | null; binding?: ObservedBinding;
    /** The text this send pasted, to tell its own first line in the input box from a dialog's numbered row. */
    text: string;
    /** The capture this send already took after the paste (transport.verify_input_box), classified instead of capturing
     *  again; null when that capture didn't come back in time, which isn't read again (uncertainty is never a refusal). */
    screen?: string | null;
  }): Promise<AgentActivity | null> {
    const { runtime } = input;
    if (input.screen === null) return null;
    if (runtime !== "claude-code" && runtime !== "omp-tui" && runtime !== "codex") return null;
    if (declaredCapabilities("typed", runtime).observe.dialog !== "supported") return null;
    if (seatInboundTransport(resolveSeatKind(input.attachmentType as "tmux" | "external_cli" | null | undefined)) === "none") return null;
    // The seat's own pane, resolved as the readiness check resolves it.
    let pane = input.binding?.pane;
    if (!pane) { try { pane = this.getSessionMeta(input.sessionName).pane ?? undefined; } catch { /* the session name, as the readiness check falls back */ } }
    const target = pane ?? input.sessionName;
    const screen = typeof input.screen === "string" ? input.screen
      : await this.readWithinDeadline("session_transport.pre_enter_dialog", () => this.tmuxAdapter.capturePaneContent(target, 20));
    if (typeof screen !== "string") return null;
    if (runtime === "claude-code" && enterGoesToOwnClaudeBox(screen, input.text)) return null;
    const seen = classifyPaneActivity(screen, { runtime, currentClaudeDialogueOnly: true });
    if (seen.reason === "selection_prompt" && isOwnFirstLine(seen.evidence, input.text, screen)) return null;
    const dialog = seen.reason === "selection_prompt"
      || (seen.reason === "permission_prompt" && (runtime !== "codex" || isCodexCommandApprovalEvidence(seen.evidence)))
      || (runtime === "codex" && seen.reason === "hook_trust_gate");
    return dialog ? { state: "needs_input", reason: seen.reason, evidence: seen.evidence, evidenceSource: "pane_heuristic",
      sampledAt: this.now().toISOString(), fallback: true } : null;
  }

  /** One input-box read, timed by the slow-op recorder and raced against the deadline. Null on timeout or
   *  error; an abandoned read is ignored. A read never decides whether Enter is sent. */
  private async readWithinDeadline<T>(site: string, read: () => Promise<T>): Promise<T | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const pending = this.runStage(site, read);
      pending.catch(() => undefined);
      return await Promise.race([
        pending,
        new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), INPUT_BOX_READ_DEADLINE_MS); }),
      ]);
    } catch {
      return null;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** After the post-Enter capture: the same pane process (pid read before Enter and now) and the same binding. */
  private async inputBoxEvidence(
    sessionName: string,
    paneTarget: string,
    meta: { nodeId: string | null; pane: string | null; occupant: string | null },
    before: { seat: SeatReading; reading: InputBoxReading; pid: number | null },
    after: InputBoxReading,
  ): Promise<InputBoxEvidence> {
    const pid = await this.readWithinDeadline("session_transport.input_box_pane_pid", () => this.tmuxAdapter.getPanePid(paneTarget));
    let sameBinding = false;
    try {
      const now = this.getSessionMeta(sessionName);
      sameBinding = now.nodeId === meta.nodeId && now.pane === meta.pane && now.occupant === meta.occupant;
    } catch { /* unknown binding is not the same binding */ }
    return { seat: before.seat, before: before.reading, after, sameProcess: before.pid !== null && pid !== null && pid === before.pid && sameBinding };
  }

  private runStage<T>(
    site: string,
    fn: () => Promise<T>,
    classify?: (value: T) => "ok" | "failed",
  ): Promise<T> {
    return this.slowOpRecorder?.runStage
      ? this.slowOpRecorder.runStage(site, fn, classify)
      : fn();
  }

  /** #3766 fleet, under a seat's lease: whether Claude's input box reads empty, as positive evidence. The pane classifier
   *  can read a pane idle from its mode footer with a draft in the box above it; this reads the box itself. Claude's faint
   *  prompt suggestion is an empty box (one capture with styling, as the classifier reads it); a typed, unreadable or
   *  unrecognised box is not empty. Used by the fleet's idle check and the continuation after a sign-in: sends classify as
   *  before. `unrecordedVersion` is the Claude version the pane names when that's why the box wasn't read (#5480): the lowest
   *  one in view that isn't recorded, without punctuation the text put after it. */
  async claudeComposerEmpty(sessionName: string): Promise<{ empty: boolean; detail: string; unrecordedVersion?: string }> {
    const meta = this.getSessionMeta(sessionName);
    const target = meta.pane ?? sessionName;
    const plain = await this.tmuxAdapter.capturePaneContent(target, 20).catch(() => null);
    let frame = plain;
    let reading = fleetComposerReading(frame);
    if (reading !== "empty" && reading !== "unavailable" && reading !== "unrecognized") {
      const styled = await this.tmuxAdapter.capturePaneContent(target, 20, { escapeSequences: true }).catch(() => null);
      if (styled && promptTextIsFaint(styled)) {
        const lines = styledLines(styled).map((cells) => cells.map((cell) => cell.ch).join(""));
        const last = lastPromptLine(lines);
        lines[last] = /^\s*[❯›]/.exec(lines[last]!)![0];
        frame = lines.join("\n");
        reading = fleetComposerReading(frame);
      }
    }
    if (reading === "empty") return { empty: true, detail: "the input box reads empty" };
    const unrecordedVersion = otherClientVersions(frame ?? "", "claude-code").map((version) => version.replace(/[.+-]+$/, ""))
      .filter((version) => !RECORDED_CLIENT_VERSIONS["claude-code"].test(version)).at(-1);
    return { empty: false, detail: `the input box doesn't read empty (${reading})`, ...(unrecordedVersion ? { unrecordedVersion } : {}) };
  }

  /** Wait on the existing classifier without occupying the input/lifecycle lease. With `singleObservation`, one
   *  observation within `timeoutMs` and no wait after it: a busy reading returns at once. With `readinessFromPaneOnly`,
   *  the reading comes from the pane, not a fresh idle hook, so a draft typed just after a turn ended is seen (#3766 fleet). */
  async waitUntilIdle(sessionName: string, timeoutMs: number, signal?: AbortSignal, opts?: { singleObservation?: boolean; allowDraft?: true;
    readinessFromPaneOnly?: true; onObservation?: (activity: AgentActivity) => void }) {
    const meta = this.getSessionMeta(sessionName);
    return this.waitForIdle({ sessionName, runtime: meta.runtime, attachmentType: meta.attachmentType, timeoutMs, signal,
      binding: { sessionName, nodeId: meta.nodeId, occupant: meta.occupant, pane: meta.pane },
      ...(opts?.allowDraft ? { allowDraft: true } : {}),
      ...(opts?.singleObservation ? { singleObservation: true } : {}),
      ...(opts?.readinessFromPaneOnly ? { readinessFromPaneOnly: true } : {}),
      ...(opts?.onObservation ? { onObservation: opts.onObservation } : {}) });
  }

  private async waitForIdle(input: {
    sessionName: string;
    runtime: string | null;
    attachmentType: string | null;
    timeoutMs: number;
    signal?: AbortSignal;
    /** Whose cancellation the signal carries: managed preparation (the default) or the send's caller. */
    cancelledBy?: "caller";
    privateInput?: boolean;
    binding?: ObservedBinding;
    readinessFromPaneOnly?: boolean;
    postCompactTurnBoundary?: boolean;
    allowDraft?: boolean;
    allowUnknown?: boolean;
    /** One observation only: a reading that isn't idle ends the wait at once. */
    singleObservation?: boolean;
    deliverNowOrNotAtAll?: boolean;
    /** Called with each observation that completes in time, so a caller can report the seat's state while it waits. */
    onObservation?: (activity: AgentActivity) => void;
    // Optional display value for timeout messages. The deadline always comes
    // from timeoutMs; when set, expiry reports this value instead, so a
    // re-wait running on a leftover budget still names the configured wait.
    timeoutLabelMs?: number;
  }): Promise<
    | { ok: true; activity: AgentActivity; waitedMs: number; attempts: number }
    | { ok: false; reason: string; error: string; activity: AgentActivity; waitedMs: number; attempts: number }
  > {
    // ONE deadline. UNKNOWN is retried like busy unless an owed restore explicitly admits it after bounded polls. No observation
    // starts after the deadline (one starting exactly at it races a 0 ms timer), each one is raced
    // against the time left, and one that completes after the deadline is discarded, so a late idle
    // can never lead to input. At expiry the result names the last observation that completed in
    // time; waitedMs is the wait itself.
    const deadline = this.monotonicNow() + input.timeoutMs;
    let attempts = 0;
    let last: AgentActivity | null = null;
    const labelMs = input.timeoutLabelMs ?? input.timeoutMs;
    const expire = () => {
      const count = `${attempts} observation${attempts === 1 ? "" : "s"}`;
      const activity: AgentActivity = last ?? {
        state: "unknown", reason: "no_observation_in_time", evidenceSource: "pane_heuristic",
        sampledAt: this.now().toISOString(), evidence: null,
      };
      if (input.allowUnknown && activity.state === "unknown") return { ok: true as const, activity, waitedMs: input.timeoutMs, attempts };
      return activity.state === "unknown"
        ? {
          ok: false as const,
          reason: "target_activity_unknown",
          error: last
            ? `Target activity could not be determined (${activity.reason}) when the ${labelMs}ms wait ended (${count}). No text was sent.`
            : `Target activity could not be determined: no observation completed within the ${labelMs}ms wait. No text was sent.`,
          activity, waitedMs: input.timeoutMs, attempts,
        }
        : {
          ok: false as const,
          reason: "wait_for_idle_timeout",
          error: `Target was still busy (${activity.reason}) when the ${labelMs}ms wait ended (${count}). No text was sent.`,
          activity, waitedMs: input.timeoutMs, attempts,
        };
    };

    const cancelReason = input.cancelledBy === "caller" ? CALLER_CANCELLED : "preparation_cancelled";
    const cancelled = () => ({
      ok: false as const,
      reason: cancelReason,
      error: input.cancelledBy === "caller"
        ? "The request was cancelled while it waited for the seat to be idle. No text was sent, and none will be."
        : "Managed preparation ended; no compact authorized.",
      activity: last ?? {
        state: "unknown" as const, reason: cancelReason, evidenceSource: "pane_heuristic" as const,
        sampledAt: this.now().toISOString(), evidence: null,
      },
      waitedMs: Math.max(0, Math.min(input.timeoutMs, Math.round(input.timeoutMs - (deadline - this.monotonicNow())))),
      attempts,
    });

    while (true) {
      if (input.signal?.aborted) return cancelled();
      if (attempts > 0 && this.monotonicNow() > deadline) return expire();
      attempts++;
      // A caller's cancellation also ends a pending observation (the abandoned read is ignored, never delivered on).
      // Managed preparation's wait keeps its own behaviour: it doesn't race the read against its signal.
      const activity = await this.observeReadinessWithin(input, deadline - this.monotonicNow(), input.cancelledBy === "caller" ? input.signal : undefined);
      if (input.signal?.aborted) return cancelled();
      if (activity === null || this.monotonicNow() > deadline) {
        // A late positive observation still vetoes the explicit unknown-only restore fallback.
        if (input.allowUnknown && activity) last = activity;
        return expire();
      }
      last = activity;
      input.onObservation?.(activity);
      const waitedMs = Math.max(0, Math.round(input.timeoutMs - (deadline - this.monotonicNow())));

      if (activity.state === "idle" || (input.allowUnknown && activity.state === "unknown") || (input.allowDraft && this.deliversOverDraft(activity))) {
        return { ok: true, activity, waitedMs, attempts };
      }

      if (activity.state === "needs_input") {
        return {
          ok: false,
          reason: "target_needs_input",
          error: `Target requires attention (${activity.reason}).${clearAttentionHint(input.sessionName, activity.reason)} No text was sent.`,
          activity,
          waitedMs,
          attempts,
        };
      }

      if (input.deliverNowOrNotAtAll) return { ok: false,
        reason: activity.state === "unknown" ? "target_activity_unknown" : "mid_work",
        error: `Delivery would have to wait for idle (${activity.reason}). No text was sent or retained.`, activity, waitedMs, attempts };
      const remainingMs = deadline - this.monotonicNow();
      if (remainingMs <= 0 || input.singleObservation) return expire();
      await this.sleep(Math.min(this.waitForIdlePollMs, remainingMs));
    }
  }

  /** One readiness observation, raced against the time left before the wait's deadline and, when given, the
   *  caller's cancellation. Null when the deadline or the cancellation wins; the abandoned observation is ignored,
   *  never delivered on. */
  private async observeReadinessWithin(
    input: { sessionName: string; runtime: string | null; attachmentType: string | null; binding?: ObservedBinding; readinessFromPaneOnly?: boolean; postCompactTurnBoundary?: boolean; privateInput?: boolean },
    remainingMs: number,
    cancel?: AbortSignal,
  ): Promise<AgentActivity | null> {
    if (cancel?.aborted) return null;
    const observation = this.classifySendReadiness(input, input.privateInput);
    observation.catch(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      return await Promise.race([
        observation,
        new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), Math.max(0, remainingMs)); }),
        ...(cancel ? [new Promise<null>((resolve) => { onAbort = () => resolve(null); cancel.addEventListener("abort", onAbort, { once: true }); })] : []),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (cancel && onAbort) cancel.removeEventListener("abort", onAbort);
    }
  }

  private async claudeDeliveryObservation(sessionName: string, pane: string | null, resumeToken: string | null, rotation: ClaudeResumeRotation | null = null): Promise<ClaudeDeliveryObservation> {
    const unknown = { state: "unknown" as const, detail: "Claude runtime observation or older launch binding is unavailable" };
    try {
      const panes = await listNamedSessionPanes(this.tmuxAdapter, sessionName);
      if (!pane && panes.length > 1) {
        return { state: "conflict", detail: "The session has several panes but no recorded bound pane" };
      }
      if (panes.length > 0 && pane && !panes.some(candidate => candidate.id === pane)) {
        return { state: "conflict", detail: STALE_BOUND_PANE };
      }
      if (!pane || panes.length === 0) return unknown;
      let panePid: number | null;
      if (panes.length === 1) {
        const [sessionPid, observedPanePid] = await Promise.all([readNamedSessionPid(this.tmuxAdapter, sessionName), this.tmuxAdapter.getPanePid(pane)]);
        if (sessionPid && observedPanePid && sessionPid !== observedPanePid) return { state: "conflict", detail: "The session and bound pane name different processes" };
        panePid = observedPanePid;
      } else {
        // A session target resolves to its current pane, which may be a sibling
        // panel. With more than one pane, the immutable bound pane is the only
        // process identity that can be compared safely.
        panePid = await this.tmuxAdapter.getPanePid(pane);
      }
      const observation = await observeClaudeDelivery({ target: pane, tmux: this.tmuxAdapter, listProcesses: this.listProcesses, expectedToken: resumeToken, rotation });
      // Refusal already has positive evidence; a later failed read cannot erase it.
      if (observation.state === "conflict" || observation.state === "idle_shell") return observation;
      const after = await listNamedSessionPanes(this.tmuxAdapter, sessionName);
      if (after.length > 0 && !after.some(candidate => candidate.id === pane)) return { state: "conflict", detail: "The bound pane changed during delivery verification" };
      const currentPid = await this.tmuxAdapter.getPanePid(pane);
      if (panePid && currentPid && panePid !== currentPid) return { state: "conflict", detail: "The bound pane process changed during delivery verification" };
      return after.length === 0 || !panePid || !currentPid ? unknown : observation;
    } catch { return unknown; }
  }

  /** Shell label without positive native proof; not proof of an idle shell or stopped agent.
   * Null when no shell label is observed, or the expected native process is verified. */
  private async unverifiedShellForeground(sessionName: string, runtime: string, pane: string | null, resumeToken: string | null,
    rotation: ClaudeResumeRotation | null = null): Promise<string | null> {
    let paneCommand: string | null;
    const readTarget = pane ?? sessionName;
    try {
      paneCommand = await this.tmuxAdapter.getPaneCommand(readTarget);
    } catch {
      return null;
    }
    const nativeCodexHost = runtime === "codex" && (this.tmuxAdapter.isNativeWindows || process.platform === "win32")
      && isWindowsShellHost(paneCommand ?? "");
    if (!paneCommand || (!isShellForeground(paneCommand) && !nativeCodexHost)) return null;
    if (runtime === "codex" && pane) {
      // Reuse stable, foreground, pane-descendant Codex proof. A resumed process
      // must name this session's token. Stale UI, a Node
      // launcher alone, missing observations or a native process elsewhere cannot clear it.
      const native = await verifyCodexPaneProcess({ target: readTarget, tmux: this.tmuxAdapter,
        listProcesses: this.listProcesses, expectedToken: resumeToken, rotation });
      if (native && await this.tmuxAdapter.getPanePid(pane).catch(() => null) === native.panePid) return null;
    }
    return paneCommand.replace(/^-/, "");
  }

  /** #3484: why a Codex pane's proof failed, when the reason is that its process was started to resume an earlier
   *  conversation than the one recorded for the seat and OpenRig has no record that this same process moved to it.
   *  Empty for every other cause, which keeps the refusal's existing wording. */
  private async codexRefusalDetail(sessionName: string, pane: string | null, resumeToken: string | null, rotation: ClaudeResumeRotation | null): Promise<string> {
    if (!pane || !resumeToken) return "";
    try {
      const panePid = await this.tmuxAdapter.getPanePid(pane);
      if (!panePid) return "";
      const rows = await (this.listProcesses ?? listNativeProcesses)();
      const why = explainNativeRejection(rows, panePid, "codex", resumeToken, false, rotation);
      if (why.kind !== "other_conversation" && why.kind !== "rotation_process_mismatch") return "";
      return ` The Codex process in the pane was started to resume a different conversation than the one recorded for the seat, and OpenRig has no record that this same process moved to the recorded one (for example, after a \`/clear\` that process never reported). To send again, replace the process. If you have a usable snapshot for the conversation you want, stop the seat (\`rig seat stop ${sessionName} --reason <why>\`) and use \`rig launch <rig> <seat> --snapshot-id <id>\` to resume from that snapshot. To start a blank conversation instead, use \`rig seat launch ${sessionName} --fresh --stop --reason <why>\`.`;
    } catch { return ""; }
  }

  /** transport.draft_delivery as this transport's reader gives it; undefined without a reader, which keeps today's sends. */
  private draftDeliveryChoice(): "deliver" | "refuse" | undefined {
    if (!this.deliverOverDraft) return undefined;
    try { return this.deliverOverDraft() ? "deliver" : "refuse"; } catch { return undefined; }
  }

  /** transport.draft_delivery = deliver (the default): a person's draft at the prompt is the one needs_input an ordinary send or work
   *  notice goes through. Menus, permission prompts and hook-reported requests still refuse, and so does a send that must
   *  not join a draft (an explicit preserveInput request). Idle waits opt in to this draft policy separately. */
  private deliversOverDraft(readiness: AgentActivity, opts?: SendOpts): boolean {
    if (readiness.state !== "needs_input" || readiness.reason !== "prompt_draft" || readiness.evidenceSource !== "pane_heuristic") return false;
    if (opts?.preserveInput) return false;
    try { return this.deliverOverDraft?.() === true; } catch { return false; }
  }

  private async classifySendReadiness(input: {
    sessionName: string;
    runtime: string | null;
    attachmentType: string | null;
    binding?: ObservedBinding;
    readinessFromPaneOnly?: boolean;
    postCompactTurnBoundary?: boolean;
  }, privateInput = false): Promise<AgentActivity> {
    const now = this.now();
    let binding = input.binding;
    let communityHarness: string | null = null;
    try {
      const stored = this.getSessionMeta(input.sessionName);
      communityHarness = stored.communityHarness;
      binding = {
        sessionName: input.sessionName,
        nodeId: binding?.nodeId ?? stored.nodeId,
        occupant: binding?.occupant ?? stored.occupant,
        pane: binding?.pane ?? stored.pane,
      };
    } catch { /* An unavailable binding keeps the existing session-name fallback. */ }
    const composerSnapshot = this.tmuxAdapter.deliveryGuard?.needsInputCheck(input.sessionName)
      ? () => this.tmuxAdapter.captureComposerSnapshot(binding?.pane ?? input.sessionName) : undefined;
    const hookActivity = this.agentActivityStore?.getLatestForNode({
      sessionName: input.sessionName,
      now,
      order: input.runtime === "claude-code" ? "source" : "arrival",
    });
    const permissionPending = latestHookPermissionPending(hookActivity, input.runtime);
    if (hookActivity && permissionPending && this.hookFreshForSend(hookActivity, now)) {
      return { ...hookActivity, state: "needs_input" };
    }
    // A Claude dialog no screen reader recognises (its settings panel, say) fires no hook, so the last hook still reads idle.
    // The seat's own current-process report that a dialog owns input holds the send as a dialog does: nothing is typed into
    // it. Only that positive report holds; an unread or older one changes nothing.
    // Claude's input box recognised on screen is the hold's exit: no dialog covers it, whether or not Claude has rewritten its
    // status since the dialog closed (closing one fires no hook).
    if (input.runtime === "claude-code" && binding?.nodeId && await this.claudeDialogOwnsInput?.(binding.nodeId, input.sessionName)) {
      // The pane a send goes to: the bound pane when there's a binding (a sibling pane's box says nothing about it), else the session.
      const target = binding?.pane ?? input.sessionName;
      const box = await this.captureInputBox(target, "claude-code", { remainingMs: INPUT_BOX_READ_DEADLINE_MS }, target !== input.sessionName).catch(() => null);
      const shown = box?.status;
      // The box is there whatever its text reads as: a steady cursor (read, not moved) on its text rows shows the live box, even
      // when the content can't be classified (a draft with the cursor moved back to its start). Classifying it stays with
      // the draft checks; the dialog hold only asks whether the box is there.
      // A possible suggestion needs that same cursor in the box: with no cursor read, it could be a box drawn above the
      // dialog, and the send would type into the dialog.
      const liveBox = (shown === "unknown" || shown === "likely-suggestion") && !!box?.cursor && !!box.input
        && box.cursor.y >= box.input.startRow && box.cursor.y <= box.input.endRow;
      if (!liveBox && shown !== "empty" && shown !== "typed" && shown !== "typed-with-suggestion") {
        return { ...(hookActivity ?? { evidenceSource: "pane_heuristic" as const, evidence: null }), state: "needs_input",
          reason: "selection_prompt", sampledAt: now.toISOString(), evidence: "Claude reports a dialog owns its input" };
      }
    }
    // Pane-only readiness never lets a hook authorise a send, but a fresh hook showing work or a
    // waiting person still refuses one, as it does for every other send.
    if (
      input.readinessFromPaneOnly &&
      hookActivity &&
      hookActivity.evidenceSource === "runtime_hook" &&
      hookActivity.stale !== true &&
      this.hookFreshForSend(hookActivity, now) &&
      (hookActivity.state === "running" || hookActivity.state === "needs_input")
    ) {
      return hookActivity;
    }
    // Use the fresh runtime-hook as the authoritative signal ONLY within the tight send-readiness
    // window. Beyond it (but still inside the looser display freshness) the hook is too old to prove
    // "safe to send now" — fall through to the real-time capture-pane probe (also Codex's sole guard).
    if (
      !input.readinessFromPaneOnly &&
      hookActivity &&
      hookActivity.evidenceSource === "runtime_hook" &&
      hookActivity.stale !== true &&
      hookActivity.reason !== "permission_request_pending" &&
      hookActivity.reason !== "permission_prompt_cleared"
    ) {
      // A person can open a Claude or native OMP picker after the last hook. Even a fresh idle
      // report needs the same current-dialog check as a running report before typing.
      if (this.hookFreshForSend(hookActivity, now)) {
        // These fresh-hook dialog and picker checks run only on a runtime declared to support reading a dialog
        // (member-connection.v1, observe.dialog); the runtime then says which screen reader it is. The stale-idle veto and
        // the pane probe below don't read the declaration.
        const dialogRead = declaredCapabilities("typed", input.runtime).observe.dialog === "supported";
        // A fresh SessionStart reads unknown, and a picker can open after it just as after Stop.
        if ((hookActivity.state === "running" || hookActivity.state === "idle" || hookActivity.state === "unknown") && dialogRead && (input.runtime === "claude-code" || input.runtime === "omp-tui")) {
          const paneVeto = await probeSessionActivity({
            communityHarness, communityHarnessSendProbe: true,
            composerSnapshot,
            currentClaudeDialogueOnly: true,
            sessionName: input.sessionName,
            runtime: input.runtime,
            attachmentType: input.attachmentType as "tmux" | "external_cli" | null | undefined,
            tmuxAdapter: this.tmuxAdapter,
            now,
            captureObserver: privateInput ? undefined : this.captureObserver,
            binding,
          });
          // After an idle hook only a dialog refuses: a draft or other input stays the delivery guard's.
          if (paneVeto.state === "needs_input" && (hookActivity.state === "running"
            || paneVeto.reason === "selection_prompt" || paneVeto.reason === "permission_prompt")) return paneVeto;
        }
        // Codex's /model picker fires no hook either, and Codex opens it during a running turn too. After any fresh
        // hook short of a permission request, only a current selector recognized in full refuses (the dialogue-only
        // read skips the numbered-row scan, so history, drafts and a busy pane with no picker still deliver).
        if ((hookActivity.state === "idle" || hookActivity.state === "running" || hookActivity.state === "unknown") && dialogRead && input.runtime === "codex") {
          const paneVeto = await probeSessionActivity({
            communityHarness, communityHarnessSendProbe: true,
            composerSnapshot,
            currentClaudeDialogueOnly: true,
            sessionName: input.sessionName,
            runtime: input.runtime,
            attachmentType: input.attachmentType as "tmux" | "external_cli" | null | undefined,
            tmuxAdapter: this.tmuxAdapter,
            now,
            captureObserver: privateInput ? undefined : this.captureObserver,
            binding,
          });
          // Codex's command approval, read in full, refuses too: an Enter there runs the highlighted answer.
          if (paneVeto.state === "needs_input" && (paneVeto.reason === "selection_prompt" || paneVeto.reason === "hook_trust_gate"
            || (paneVeto.reason === "permission_prompt" && isCodexCommandApprovalEvidence(paneVeto.evidence)))) return paneVeto;
        }
        // A community harness's own hook script needn't post every dialog it shows (`activity_hooks` can leave out
        // Notification), so after any fresh hook short of a permission request its pane gets the read the hookless
        // path below gives it: a picker or permission prompt on screen refuses, and a draft stays the delivery guard's.
        if ((hookActivity.state === "idle" || hookActivity.state === "running" || hookActivity.state === "unknown") && communityHarness) {
          const paneVeto = await probeSessionActivity({
            communityHarness, communityHarnessSendProbe: true,
            composerSnapshot,
            sessionName: input.sessionName,
            runtime: input.runtime,
            attachmentType: input.attachmentType as "tmux" | "external_cli" | null | undefined,
            tmuxAdapter: this.tmuxAdapter,
            now,
            captureObserver: privateInput ? undefined : this.captureObserver,
            binding,
          });
          if (paneVeto.state === "needs_input" && (paneVeto.reason === "selection_prompt" || paneVeto.reason === "permission_prompt")) return paneVeto;
        }
        return hookActivity;
      }
      // OPR.0.4.3.28 Part A — a stale-but-latest `idle` hook (older than the 15s
      // send window but still within the 5-min store window, so stale!==true) is
      // SENDABLE. getLatestForNode returns the newest event in the runtime's
      // order (source time for Claude, arrival sequence for other runtimes), so a
      // latest hook still `idle` proves no newer activity exists (had the seat
      // started work, the latest hook would be UserPromptSubmit/PermissionRequest).
      // A stale NON-idle hook (running/needs_input >15s) still falls through to
      // the pane probe below. No 15s widen; scoped to stale!==true so a
      // truly-abandoned seat (>5min) still degrades to the probe.
      if (hookActivity.state === "idle") {
        // Guard code-review 2026-07-02 (Blocker 1): a NARROW real-time veto
        // before trusting the stale-idle hook — never paste+Enter onto a VISIBLE
        // picker/permission prompt. Only a POSITIVE needs_input from the pane
        // vetoes (→ refuse); an unknown pane (the flaky-Codex case this trust
        // exists for) or a clean idle pane does NOT veto → trust the stale hook.
        const paneVeto = await probeSessionActivity({
          communityHarness, communityHarnessSendProbe: true,
          composerSnapshot,
          sessionName: input.sessionName,
          runtime: input.runtime,
          attachmentType: input.attachmentType as "tmux" | "external_cli" | null | undefined,
          tmuxAdapter: this.tmuxAdapter,
          now,
          captureObserver: privateInput ? undefined : this.captureObserver,
          binding,
        });
        if (paneVeto.state === "needs_input") {
          return paneVeto;
        }
        return hookActivity;
      }
    }

    const readPane = () => probeSessionActivity({
      communityHarness, communityHarnessSendProbe: true,
      composerSnapshot,
      verifyCodexPlaceholder: input.runtime === "codex",
      sessionName: input.sessionName,
      runtime: input.runtime,
      attachmentType: input.attachmentType as "tmux" | "external_cli" | null | undefined,
      tmuxAdapter: this.tmuxAdapter,
      now,
      captureObserver: privateInput ? undefined : this.captureObserver,
      binding,
      // Pane-only readiness must not send into a status row whose timer hasn't appeared yet.
      timerlessStatusIsLive: input.readinessFromPaneOnly === true,
      postCompactTurnBoundary: input.postCompactTurnBoundary === true,
    });
    // Managed compaction must read a tiled Claude pane at the same size as a readable capture.
    const probe = input.readinessFromPaneOnly && input.runtime === "claude-code"
      ? (await this.readAtReadableSize(input.sessionName, { width: 120, height: 40 }, { remainingMs: CAPTURE_READABLE_BUDGET_MS }, readPane)).value
      : await readPane();
    // A Codex empty-composer placeholder is also on screen while Codex streams with its status
    // row hidden, so a placeholder-only idle verdict must not override a display-fresh (<5min)
    // running/needs_input hook such as UserPromptSubmit: keep it until it ages out. An `unknown`
    // hook (e.g. SessionStart) carries no evidence of work and does not block.
    if (
      probe.state === "idle" &&
      probe.reason === "idle_prompt" &&
      CODEX_EMPTY_COMPOSER_PATTERN.test(probe.evidence ?? "") &&
      hookActivity &&
      hookActivity.evidenceSource === "runtime_hook" &&
      hookActivity.stale !== true &&
      (hookActivity.state === "running" || hookActivity.state === "needs_input")
    ) {
      return hookActivity;
    }
    if (probe.state === "unknown" && permissionPending) {
      return { ...probe, state: "needs_input", reason: "permission_request_unverified" };
    }
    // A latest hook saying the seat waits on a person (approval, picker or elicitation) stays positive
    // picker evidence past the send window, and past the store's freshness window: nothing newer was
    // recorded, so nothing answered it. The pane alone can miss a picker it has no signature for (a
    // Claude AskUserQuestion with option previews read unknown, and a watchdog wake's Enter chose its
    // first option). An UNKNOWN pane keeps the hook's verdict; a pane that reads work or a recognized
    // empty composer shows the seat has moved on.
    if (probe.state === "unknown" && hookActivity && latestHookWaitsOnPerson(hookActivity, input.runtime)) {
      return {
        ...hookActivity,
        state: "needs_input",
        reason: `${hookActivity.rawSubtype ?? hookActivity.rawEvent ?? "needs_input"}; ${LATEST_HOOK_ONLY}`,
      };
    }
    return probe;
  }

  // OPR.0.4.1.10 — a runtime-hook is authoritative for send-readiness only within the tight send
  // window. No usable hook timestamp → not send-fresh (fall through to real-time capture).
  private hookFreshForSend(activity: AgentActivity, now: Date): boolean {
    const eventMs = activity.eventAt ? Date.parse(activity.eventAt) : NaN;
    if (!Number.isFinite(eventMs)) return false;
    return now.getTime() - eventMs <= this.sendReadinessFreshnessMs;
  }

  // OPR.0.4.3.28 Part C — producer-link diagnostic. When a send fails closed on
  // `unknown` (no usable activity signal), name WHICH link in the hook→activity
  // producer chain is broken + the next step, instead of an opaque
  // `no_activity_signal`. NEVER surfaces a token value — env checks are
  // presence-only, and the store carries no token.
  private async diagnoseProducerLink(sessionName: string, runtime: string | null): Promise<string> {
    // Link 1 — the relay's prerequisites: the daemon URL, the activity token, and the runtime
    // (without OPENRIG_RUNTIME the relay builds no payload and posts nothing). Only the tmux SESSION
    // environment is inspected; the agent process's own environment is not read, and an env-prefixed
    // launch carries these without the session environment showing them. So a name absent from the
    // session environment is reported as UNPROVEN absent from the agent: UNKNOWN, never DOWN.
    let hasUrl: boolean | null = null;
    let hasToken: boolean | null = null;
    let hasRuntime: boolean | null = null;
    const urlNames = ["OPENRIG_URL", "RIGGED_URL", "OPENRIG_PORT", "RIGGED_PORT"];
    const tokenNames = ["OPENRIG_ACTIVITY_HOOK_TOKEN", "RIGGED_ACTIVITY_HOOK_TOKEN"];
    const runtimeNames = ["OPENRIG_RUNTIME", "RIGGED_RUNTIME"];
    const inspected = typeof this.tmuxAdapter?.hasSessionEnvBatch === "function" || typeof this.tmuxAdapter?.hasSessionEnv === "function";
    if (typeof this.tmuxAdapter?.hasSessionEnvBatch === "function") {
      // One batch API call per diagnosis. The adapter may need independent
      // native selectors or lossless decoding, so this is not an atomic snapshot.
      // Unknown entries stay unknown; this layer never retries them individually.
      let presence: Record<string, boolean | null> = {};
      try {
        presence = await this.tmuxAdapter.hasSessionEnvBatch(sessionName, [...urlNames, ...tokenNames, ...runtimeNames]);
      } catch { /* every name stays unknown */ }
      const anyPresent = (names: string[]): boolean | null => {
        let unknown = false;
        for (const name of names) {
          const present = presence[name];
          if (present === true) return true;
          if (present !== false) unknown = true;
        }
        return unknown ? null : false;
      };
      hasUrl = anyPresent(urlNames);
      hasToken = anyPresent(tokenNames);
      hasRuntime = anyPresent(runtimeNames);
    } else if (typeof this.tmuxAdapter?.hasSessionEnv === "function") {
      const anyPresent = async (names: string[]): Promise<boolean | null> => {
        let unknown = false;
        for (const name of names) {
          try {
            const present = await this.tmuxAdapter.hasSessionEnv(sessionName, name);
            if (present === true) return true;
            if (present === null) unknown = true;
          } catch {
            unknown = true;
          }
        }
        return unknown ? null : false;
      };
      hasUrl = await anyPresent(urlNames);
      hasToken = await anyPresent(tokenNames);
      hasRuntime = await anyPresent(runtimeNames);
    }
    let fileEndpoint: { baseUrl: string; token: string } | null = null;
    try {
      fileEndpoint = this.activityEndpointFile();
    } catch { /* unreadable fallback remains unavailable */ }
    // The endpoint file covers the URL and token, never the runtime. Presence-only: no value is read out.
    const prerequisites = [
      { label: "relay URL", present: fileEndpoint ? true : hasUrl },
      { label: "activity token", present: fileEndpoint ? true : hasToken },
      { label: "OPENRIG_RUNTIME", present: hasRuntime },
    ];
    const absent = prerequisites.filter((p) => p.present === false).map((p) => p.label);
    const unread = inspected ? prerequisites.filter((p) => p.present === null).map((p) => p.label) : [];
    const envNote = absent.length > 0 || unread.length > 0
      ? `seat-env UNKNOWN — ${[
        absent.length > 0 ? `${absent.join(", ")} absent from the tmux session environment` : null,
        unread.length > 0 ? `session-environment lookup failed for ${unread.join(", ")}` : null,
      ].filter(Boolean).join("; ")}; the agent process environment was not inspected and an env-prefixed launch can still carry them, so absence from the agent is unproven`
      : null;
    const withEnv = (verdict: string) => envNote ? `${verdict}. ${envNote}` : verdict;

    // Link 2 — the DAEMON INGEST + store: did any hook land, and how old is it?
    const store = this.agentActivityStore;
    if (!store) {
      return withEnv(`daemon-ingest link DOWN — the activity store is not configured on this daemon (ingest returns 503)`);
    }
    const latest = store.getLatestForNode({
      sessionName,
      now: this.now(),
      order: runtime === "claude-code" ? "source" : "arrival",
    });
    if (!latest || latest.evidenceSource !== "runtime_hook") {
      return withEnv(`no activity hook is stored for this seat — which link failed is not identified: the relay may never have posted (it needs OPENRIG_RUNTIME, the relay URL and the token in the agent process), Codex hook-trust may be uncleared, or ingest may have rejected posts (401 token mismatch, 503 unconfigured)`);
    }
    const ageMs = latest.eventAt ? this.now().getTime() - Date.parse(latest.eventAt) : NaN;
    const ageText = Number.isFinite(ageMs) ? `${Math.round(ageMs / 1000)}s ago` : "at an unknown time";
    const recent = Number.isFinite(ageMs) && ageMs <= store.freshnessMs;
    // W2a-1 — a GENERATION verdict is stale:true even for a RECENT hook; collapsing a recent one to
    // "seat quiet" mislabels per-path missing carry / dead-tenure as a DARK seat. Age is checked FIRST
    // so an old hook is never called recent; its generation verdict is still reported, separately.
    if (latest.stale === true && typeof latest.reason === "string" && latest.reason.startsWith("generation_")) {
      if (!recent) {
        const verdict: Record<string, string> = {
          generation_unverifiable: "it carried NO occupant generation",
          generation_unresolvable: "the LIVE occupant generation could not be resolved",
          generation_mismatch: "it belongs to a PRIOR occupant generation (a dead tenure)",
          generation_resolver_error: "the occupant-generation resolver errored",
        };
        return withEnv(`producer link STALE — the last activity hook arrived ${ageText}, beyond the ${Math.round(store.freshnessMs / 1000)}s store window, and ${verdict[latest.reason] ?? `its generation verdict is ${latest.reason}`}; no recent hook from this live occupant`);
      }
      // A recent hook not verified as the LIVE occupant's says nothing about this occupant's own
      // producer prerequisites, so none of these is "producer link OK" and each keeps the env note.
      const age = ageText;
      switch (latest.reason) {
        case "generation_unverifiable":
          // Carried generation was null on THIS hook. Managed launch and fresh-handover producers carry
          // it; legacy/excluded launch paths or an occupant with no tenure at fire time may not. Sound,
          // not dark; not a quiet seat.
          return withEnv(`hook received, producer unverified — a recent hook exists (${age}) but carried NO occupant generation; the emitting launch path supplied NO occupant generation (legacy/excluded path), or the emitting occupant had no tenure at fire time. Generation UNVERIFIABLE, not a quiet seat`);
        case "generation_unresolvable":
          return withEnv(`hook received, producer unverified — a recent hook exists (${age}) but the LIVE occupant generation could not be resolved (no tenure row); generation UNRESOLVABLE, not a quiet seat`);
        case "generation_mismatch":
          return withEnv(`hook received from a prior occupant — a recent hook exists (${age}) but it belongs to a PRIOR occupant generation (a dead tenure), not this live occupant; it is no evidence for this occupant's producer`);
        case "generation_resolver_error":
          return withEnv(`hook received, producer unverified — a recent hook exists (${age}) but the occupant-generation resolver errored; generation verdict DEGRADED, not a quiet seat`);
      }
    }
    if (latest.stale === true) {
      return withEnv(`producer link STALE — the last activity hook arrived ${ageText} (beyond the store window); the seat has gone quiet or its hooks stopped firing`);
    }
    // A recent hook with no generation verdict. Say what it shows: its state and the age of its event (the producer's
    // time). Nothing here compared identities, and the readiness may come from this hook rather than from the pane.
    const eventAge = !Number.isFinite(ageMs) ? "at an unknown time" : ageMs < 0 ? "ahead of this daemon's clock" : `${Math.round(ageMs / 1000)}s ago`;
    return `hook received — the latest activity hook reports state ${latest.state} for an event ${eventAge}`;
  }

  // Record actor/reason with the actual readiness, never a fabricated prompt classification.
  // The caller uses this result before sending a picker override or native OMP navigation key.
  private recordPromptOverride(input: {
    sessionName: string;
    readiness: AgentActivity;
    actorSession: string | null;
    overrideReason: string | null;
    noReasonGiven?: true;
    input?: OverrideInputAudit;
  }): { ok: true } | { ok: false; reason: string } {
    if (!this.eventBus) return { ok: false, reason: "audit_unconfigured" };
    const resolved = this.agentActivityStore?.resolveSession({ sessionName: input.sessionName });
    if (!resolved) return { ok: false, reason: "session_unresolved" };
    try {
      this.eventBus.emit({
        type: "transport.prompt_override",
        rigId: resolved.rigId,
        nodeId: resolved.nodeId,
        sessionName: resolved.sessionName,
        actorSession: input.actorSession,
        detectedState: input.readiness.state,
        detectedReason: input.readiness.reason,
        evidenceSource: input.readiness.evidenceSource,
        overrideReason: input.overrideReason,
        ...(input.noReasonGiven ? { noReasonGiven: true as const } : {}),
        ...(input.input ? { input: input.input } : {}),
      });
      return { ok: true };
    } catch {
      return { ok: false, reason: "audit_persist_failed" };
    }
  }

  /** `inputBox`: also describe a Claude Code or Codex seat's live input box (three more tmux reads), for callers that
   *  use it: the capture route asks when its request does (`rig capture`, the MCP tool). `inputBoxBudget` is the time
   *  those reads may still take, shared across a fan-out; a single capture gets its own CAPTURE_INPUT_BOX_DEADLINE_MS. */
  async capture(sessionName: string, opts?: { lines?: number; inputBox?: boolean; inputBoxBudget?: InputBoxBudget; promptPane?: boolean;
    readable?: { width: number; height: number }; readableBudget?: ReadableBudget }): Promise<CaptureResult> {
    sessionName = physicalSessionName(this.db, sessionName);
    const sessionMeta = this.getSessionMeta(sessionName);
    if (seatInboundTransport(resolveSeatKind(sessionMeta.attachmentType)) === "none") {
      return {
        ok: false,
        sessionName,
        reason: "transport_unavailable",
        error: `Session '${sessionName}' is attached as an external CLI node. Inbound tmux capture is unavailable for this target.`,
      };
    }

    // Classified probe (OPR.0.5.4.2) — same discipline as the send gate: a
    // transport blip is a transport answer, never a dead-seat answer.
    try {
      const target = this.absenceProbeTarget(sessionName);
      const observedAt = this.now().toISOString();
      const probe = await this.tmuxAdapter.probeSession(sessionName);
      if (probe.state === "absent") {
        this.recordSessionMissingVerdict(target, observedAt);
        return {
          ok: false,
          sessionName,
          reason: "session_missing",
          error: `Session '${sessionName}' not found: tmux reports no session with this name. Nothing was captured. Check available sessions with: rig ps --nodes`,
        };
      }
      if (probe.state === "transport_unavailable") {
        return {
          ok: false,
          sessionName,
          reason: "tmux_unavailable",
          error: `The tmux server could not be reached (${probe.cause}). Whether session '${sessionName}' exists was not determined. Nothing was captured.`,
        };
      }
    } catch (err) {
      return {
        ok: false,
        sessionName,
        reason: "tmux_unavailable",
        error: `The tmux session probe failed unexpectedly (${err instanceof Error ? err.message : String(err)}). Whether session '${sessionName}' exists was not determined. Nothing was captured.`,
      };
    }

    const lines = opts?.lines ?? 20;
    const read = async (): Promise<CaptureResult> => {
      const content = await captureNamedSessionContent(this.tmuxAdapter, sessionName, lines);
      if (content === null) {
        return {
          ok: false,
          sessionName,
          reason: "capture_failed",
          error: `Could not capture pane content for '${sessionName}'.`,
        };
      }

      await this.reconcileStartupReadiness(sessionName).catch(() => {});

      const runtime = sessionMeta.runtime;
      const inputBox = opts?.inputBox && (runtime === "claude-code" || runtime === "codex")
        ? await this.captureInputBox(sessionName, runtime, opts.inputBoxBudget ?? { remainingMs: CAPTURE_INPUT_BOX_DEADLINE_MS })
        : undefined;
      const promptPane = opts?.promptPane ? await this.capturePromptPane(sessionName, content, runtime) : undefined;
      return { ok: true, sessionName, content, lines, ...(inputBox ? { inputBox } : {}), ...(promptPane ? { promptPane } : {}) };
    };
    if (!opts?.readable) return read();
    const { value, readable } = await this.readAtReadableSize(sessionName, opts.readable,
      opts.readableBudget ?? { remainingMs: CAPTURE_READABLE_BUDGET_MS }, read);
    return value.ok ? { ...value, readable } : value;
  }

  /**
   * Run `read` with the seat's window enlarged to at least `size`, then put the window back: its size, and its own
   * `window-size` exactly. resize-window sets that to manual, which would stop the window's clients (Herdr, attach)
   * sizing it. The window is named by its id, and the resize is recorded as a pin (window-pin.ts) in the window's
   * queue, so a web terminal that opens meanwhile keeps the window's own value and the window is put back only when the
   * last live holder lets go. Read as it is, with the reason: a window already that big; one whose own `window-size`
   * is manual for a live holder or a person (a pin whose holders are gone is taken over and given back); one whose
   * sizing can't be read or whose record couldn't be written (it couldn't be given back); one with several panes; and
   * any seat once `budget` (shared across a fan-out) is spent.
   */
  private async readAtReadableSize<T>(sessionName: string, size: { width: number; height: number }, budget: ReadableBudget,
    read: () => Promise<T>): Promise<{ value: T; readable: NonNullable<CaptureResult["readable"]> }> {
    const started = this.monotonicNow();
    const deadline = started + budget.remainingMs;
    const asItIs = async (reason: string) => ({ value: await read(), readable: { resized: false as const, reason } });
    const spent = `this capture's ${CAPTURE_READABLE_BUDGET_MS / 1000} s for readable reads ran out`;
    const late = () => deadline - this.monotonicNow() < READABLE_MIN_REMAINING_MS;
    try {
      // Spent: no readable setup at all (no queue wait or sizing reads), so a long fan-out still returns in time.
      if (late()) return await asItIs(spent);
      const window = (await this.tmuxAdapter.readWindow(sessionName, WINDOW_SIZE_PRIOR_OPTION).catch(() => null))?.id;
      if (!window) return await asItIs("the window's sizing couldn't be read, so it couldn't be given back");
      const pin = await withWindowPin(window, async () => {
        const sizing = await readPinSizing(this.tmuxAdapter, window);
        if (!sizing) return "the window's sizing couldn't be read, so it couldn't be given back";
        if (sizing.live === "manual" && sizing.holders.length > 0) return "the window's size is pinned (its window-size is manual)";
        // No OpenRig reader holds it: a deliberate fixed size or a pin something else left. Say how to drop it, for a reader
        // who wants the window to follow its inherited sizing again; it isn't changed here.
        if (sizing.live === "manual" && sizing.prior === "manual") {
          return `the window's size is pinned (its own window-size is manual); to drop that setting so the window follows `
            + `its inherited window-size again, run ${tmuxUnsetWindowSizeCommand(sizing.window)} on the daemon's host`;
        }
        // Still manual here: a pin whose holders are gone (a capture or a web terminal that ended without giving it back).
        // It's taken over, and given back after this read even when the pane is already big enough.
        const leftover = sizing.live === "manual";
        const panes = await this.tmuxAdapter.listPanes(window).catch(() => []);
        if (panes.length !== 1) return panes.length === 0 ? "the window's size couldn't be read" : "the window has several panes";
        const pane = panes[0]!;
        const bigEnough = pane.width >= size.width && pane.height >= size.height;
        if (bigEnough && !leftover) return `the pane is already ${pane.width}x${pane.height}`;
        if (!bigEnough && late()) return spent;
        const holder = newPinHolder();
        if (!(await recordPin(this.tmuxAdapter, sizing, holder))) return "its restore record couldn't be written, so it wasn't resized";
        // The record can settle late: past the deadline, let go without resizing.
        if (!bigEnough && late()) return { holder, pane, resized: null, spent: true };
        const resized = bigEnough ? null
          : await this.tmuxAdapter.resizeWindow(window, Math.max(size.width, pane.width), Math.max(size.height, pane.height));
        return { holder, pane, resized, spent: false };
      });
      if (typeof pin === "string") return await asItIs(pin);
      const { holder, pane, resized } = pin;
      if (pin.spent) {
        await releasePin(this.tmuxAdapter, window, holder);
        return await asItIs(spent);
      }
      let readable: NonNullable<CaptureResult["readable"]> | undefined;
      let value: T;
      try {
        if (!resized) {
          readable = { resized: false, reason: `the pane is already ${pane.width}x${pane.height}` };
          value = await read();
        } else if (!resized.ok) {
          readable = { resized: false, reason: `the resize failed: ${resized.message}` };
          value = await read();
        } else {
          await this.settleRedraw(sessionName, deadline);
          value = await read();
          readable = { resized: true, width: Math.max(size.width, pane.width), height: Math.max(size.height, pane.height), release: "not-listed" };
        }
      } finally {
        // As the last holder: back to its size first (that pins it again), then its own sizing, so a window with
        // clients follows them again.
        let sizeBack: TmuxResult | null = null;
        const release = await releasePin(this.tmuxAdapter, window, holder, resized ? async () => {
          sizeBack = await this.tmuxAdapter.resizeWindow(window, pane.width, pane.height);
        } : undefined);
        if (readable?.resized) {
          readable.release = release;
          const back = sizeBack as TmuxResult | null;
          if (back && !back.ok) readable.sizeBack = `putting its size back failed: ${back.message}`;
        }
        else if (!resized && release === "given-back" && readable) readable.reason += "; a pin left on its window was given back";
      }
      return { value, readable: readable! };
    } finally {
      budget.remainingMs = Math.max(0, budget.remainingMs - (this.monotonicNow() - started));
    }
  }

  /** After a resize, give the seat's TUI time to redraw: two equal screens 150 ms apart, at most 12 looks, and never
   *  past `deadline`. */
  private async settleRedraw(sessionName: string, deadline: number): Promise<void> {
    let last: string | null = null;
    for (let look = 0; look < 12 && this.monotonicNow() + 150 <= deadline; look++) {
      await this.sleep(150);
      const screen = await captureNamedSessionScreen(this.tmuxAdapter, sessionName).catch(() => null);
      if (screen !== null && screen === last) return;
      last = screen;
    }
  }

  /** A prompt drawn in a pane smaller than an 80x24 terminal may be cut off, so a reader can't see what the seat asks.
   *  The pane size is read only when the captured screen shows a prompt. */
  private async capturePromptPane(sessionName: string, content: string, runtime: string | null | undefined): Promise<CaptureResult["promptPane"]> {
    const prompt = classifyPaneActivity(content, { runtime });
    if (prompt.reason !== "permission_prompt" && prompt.reason !== "selection_prompt" && prompt.reason !== "hook_trust_gate") return undefined;
    const panes = await listNamedSessionPanes(this.tmuxAdapter, sessionName).catch(() => []);
    const pane = panes.find(entry => entry.active) ?? panes[0];
    if (!pane || (pane.width >= 80 && pane.height >= 24)) return undefined;
    return { width: pane.width, height: pane.height,
      hint: `pane ${pane.width}x${pane.height} is smaller than 80x24, so the prompt may be cut off; read it at a readable size with rig capture ${sessionName} --readable` };
  }

  /** The input box, or unknown when its reads don't finish within the budget's remaining time (or none is left): the
   *  pane text is already in hand, so a slow read never holds the capture. The time spent comes off the budget. A read
   *  still pending then settles on its own, unused. */
  private async captureInputBox(target: string, runtime: "claude-code" | "codex", budget: InputBoxBudget, bound = false): Promise<InputBoxAnnotation> {
    if (budget.remainingMs <= 0) return annotateInputBox(null, null, runtime, { budgetSpent: true });
    const started = this.monotonicNow();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<InputBoxAnnotation>((resolve) => {
      timer = setTimeout(() => resolve(annotateInputBox(null, null, runtime, { timedOut: true })), budget.remainingMs);
    });
    try {
      return await Promise.race([this.readInputBoxAnnotation(target, runtime, bound), late]);
    } finally {
      clearTimeout(timer);
      budget.remainingMs -= this.monotonicNow() - started;
    }
  }

  /** One styled read of the visible screen with the cursor read before and after it: a cursor that moved, or a pane
   *  that resized, in between is reported as moved; when only one read succeeds, its reading is passed on as seen once.
   *  `bound` means the target is an exact pane selector (a bound pane), not a literal session name, so the screen is
   *  read from that pane. Never throws. */
  private async readInputBoxAnnotation(target: string, runtime: "claude-code" | "codex", bound: boolean): Promise<InputBoxAnnotation> {
    try {
      const before = await this.tmuxAdapter.getPaneCursorPosition(target);
      const screen = bound
        ? await this.tmuxAdapter.capturePaneContent(target, 0, { escapeSequences: true })
        : await captureNamedSessionContent(this.tmuxAdapter, target, 0, { escapeSequences: true });
      const after = await this.tmuxAdapter.getPaneCursorPosition(target);
      const steady = before && after && before.x === after.x && before.y === after.y
        && before.width === after.width && before.height === after.height ? after : null;
      const cursorSeenOnce = (before === null) !== (after === null) ? before ?? after : null;
      return annotateInputBox(screen, steady, runtime, { cursorMoved: before !== null && after !== null && steady === null, cursorSeenOnce });
    } catch {
      return annotateInputBox(null, null, runtime);
    }
  }

  async broadcast(target: TargetSpec, text: string, opts?: BroadcastOpts): Promise<BroadcastResult> {
    const resolved = await this.resolveSessions(target);
    if (!resolved.ok) {
      return {
        total: 0,
        sent: 0,
        failed: 0,
        results: [{
          ok: false,
          sessionName: "",
          reason: resolved.code,
          error: resolved.error,
        }],
      };
    }

    // Send/broadcast header (ruling 03c35295): the scope (recipient-scale truth) + the timestamp are
    // computed ONCE per fan-out at send-time — every recipient's header carries the same envelope facts.
    const recipientNames = resolved.sessions.map((s) => s.sessionName);
    const scope = scopeForTarget(target, recipientNames);
    const stampISO = opts?.stampISO ?? new Date().toISOString();
    // GHOST-STAGE (g): resolve the SENDER's occupant generation ONCE per fan-out (same sender for
    // every recipient), at the same seam as stampISO. Local sender ⇒ its atom-B generation-uuid;
    // a cross-host --from relay (sender not a local session) resolves to null ⇒ UNKNOWN ⇒ the
    // render omits the gen suffix (never forges this host's generation onto a foreign sender).
    const genUuid = opts?.envelopeSender
      ? (this.sessionRegistry.currentOccupantGenerationForSession(opts.envelopeSender) ?? undefined)
      : undefined;
    // #2895 (a): once per fan-out too: a sender `rig send` can't reach gets no `rig send` reply line.
    const unreachable = opts?.envelopeSender ? !this.sessionRegistry.senderIsSendable(opts.envelopeSender) : false;
    const senderIssuedConversation = opts?.envelopeSender ? isIssuedConversationAddress(this.db, opts.envelopeSender) : false;

    const results: SendResult[] = [];
    for (const session of resolved.sessions) {
      // OPR.0.4.3.30 — per-recipient From/To envelope for `rig send` fan-out, rendered daemon-side (the
      // CLI can't wrap per recipient because it doesn't know each resolved seat). Ruling 03c35295: the
      // To line now projects the SCALE (multi = full list; rig/pod/topology = the broadcast scale) + a
      // Sent stamp, so a recipient tells DM from broadcast header-alone (anti-storm). Raw paths
      // (--raw / --dangerously-interact, absent envelopeSender) still deliver unwrapped.
      const perRecipientText = opts?.envelopeSender
        ? wrapPaneEnvelope(opts.envelopeSender, session.sessionName, text, { scope, stampISO, genUuid, senderIssuedConversation, ...(unreachable ? { senderReachable: false } : {}) })
        : text;
      // (h) thread the resolved stampISO so send()'s delivered-latency calc measures from the SAME
      // compose stamp the envelope carries (opts may not have carried one; the local stampISO is truth).
      const result = await this.send(session.sessionName, perRecipientText, { ...opts, stampISO,
        exactText: opts?.envelopeSender ? text : undefined,
        deliveryId: opts?.deliveryId ? `${opts.deliveryId}:${session.sessionName}` : undefined });
      results.push(result);
    }

    const indeterminateNative = results.filter(r => r.runnerReceipt && (r.runnerReceipt.reconciliation || r.runnerReceipt.erasedAt || r.runnerReceipt.result?.submissionUnknown)).length;
    const pendingNative = results.filter(r => r.runnerReceipt && !r.runnerReceipt.reconciliation && !r.runnerReceipt.erasedAt
      && ["pending", "offered", "accepted"].includes(r.runnerReceipt.stage)).length;
    return {
      ...(pendingNative ? { pendingNative } : {}), ...(indeterminateNative ? { indeterminateNative } : {}),
      total: results.length,
      sent: results.filter((r) => r.ok && (r.runnerReceipt ? r.sent === true : r.outcome !== "retained")).length,
      retained: results.filter(r => r.outcome === "retained").length,
      failed: results.filter((r) => !r.ok).length,
      results,
    };
  }

  private getReconciliationSnapshot(sessionName: string): SessionReconciliationSnapshot | undefined {
    return this.db.prepare(`
      SELECT n.id as node_id, r.id as rig_id, s.id as session_id, s.session_name, n.runtime, n.cwd,
             s.startup_status, s.status as session_status, s.startup_completed_at,
             s.resume_type, s.resume_token, s.resume_provenance, s.resume_rotated_from, s.resume_rotated_process, s.resume_launch_process,
             b.tmux_session as binding_session, b.tmux_window as binding_window, b.tmux_pane as binding_pane,
             b.updated_at as binding_updated_at,
             (SELECT generation_uuid FROM occupant_tenures WHERE node_id = n.id ORDER BY generation_ordinal DESC LIMIT 1) as occupant_generation,
             (SELECT id FROM sessions WHERE node_id = n.id ORDER BY id DESC LIMIT 1) as latest_session_id,
             (SELECT MAX(seq) FROM events e WHERE e.node_id = n.id AND e.type IN ('node.startup_pending', 'node.startup_ready', 'node.startup_failed')) as startup_event_seq
      FROM sessions s
      JOIN nodes n ON n.id = s.node_id
      JOIN rigs r ON r.id = n.rig_id
      LEFT JOIN bindings b ON b.node_id = n.id
      WHERE s.session_name = ?
      ORDER BY s.id DESC LIMIT 1
    `).get(sessionName) as SessionReconciliationSnapshot | undefined;
  }

  /**
   * Reconcile non-ready startup state after successful session interaction (Refs #7).
   *
   * If an active session is in a non-ready startup state (`failed` or `attention_required`),
   * re-check readiness via the runtime adapter with currentness verification and atomic commit.
   */
  async reconcileStartupReadiness(sessionName: string): Promise<boolean> {
    sessionName = physicalSessionName(this.db, sessionName);
    const existing = this.inFlightReconciliations.get(sessionName);
    if (existing) return existing;

    const promise = this.doReconcileStartupReadiness(sessionName);
    this.inFlightReconciliations.set(sessionName, promise);
    try {
      return await promise;
    } finally {
      this.inFlightReconciliations.delete(sessionName);
    }
  }

  private async doReconcileStartupReadiness(sessionName: string): Promise<boolean> {
    const snapshot = this.getReconciliationSnapshot(sessionName);
    if (!snapshot) return false;
    if (snapshot.startup_status !== "failed" && snapshot.startup_status !== "attention_required") return false;
    if (snapshot.session_status !== "running") return false;
    if (snapshot.session_id !== snapshot.latest_session_id) return false;
    if (!isRecoverableStartupFailure(this.db, snapshot.node_id, snapshot.session_id)) return false;

    const checker = this.runtimeAdapters[snapshot.runtime];
    if (!checker?.checkReady) return false;

    const hasClaudeIdentityWork = (
      nodeId: string,
      sessionId: string,
      runtime: string,
    ): boolean => {
      if (runtime !== "claude-code") return false;
      const failedEvent = getLatestStartupFailedEvent(this.db, nodeId, sessionId);
      if (!failedEvent || failedEvent.requestedResumeToken === undefined || failedEvent.requestedResumeType === undefined) {
        return true;
      }
      return hasClaudeResumeIdentityWork(
        this.sessionRegistry,
        sessionId,
        runtime,
        failedEvent.requestedResumeToken,
        failedEvent.requestedResumeType,
      );
    };

    // A Claude seat is checked with its real pane, occupant and recorded conversation (#1477); others keep the stand-in.
    const claude = snapshot.runtime === "claude-code";
    const rotation = claude ? claudeResumeRotation(snapshot) : null;
    const probeBinding: NodeBinding = {
      id: `session-transport:${snapshot.session_id}`,
      nodeId: snapshot.node_id,
      attachmentType: "tmux",
      tmuxSession: sessionName,
      tmuxWindow: null,
      tmuxPane: claude ? snapshot.binding_pane : null,
      cmuxWorkspace: null,
      cmuxSurface: null,
      updatedAt: "",
      cwd: snapshot.cwd ?? "",
      ...(claude && snapshot.occupant_generation ? { launchGeneration: snapshot.occupant_generation } : {}),
    };

    let timeoutTimer: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<ReadinessResult>((_, reject) => {
      timeoutTimer = setTimeout(() => reject(new Error("readiness probe timeout")), 5000);
    });

    let readiness: ReadinessResult;
    try {
      readiness = await Promise.race([checker.checkReady(probeBinding, ...(claude && snapshot.resume_token ? [{ resumeToken: snapshot.resume_token, ...(rotation ? { resumeRotation: rotation } : {}) }] : [])), timeoutPromise]);
    } catch {
      return false;
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
    }

    let emittedReady = false;

    this.db.transaction(() => {
      const current = this.getReconciliationSnapshot(sessionName);
      if (!current || JSON.stringify(current) !== JSON.stringify(snapshot)) return;
      if (!isRecoverableStartupFailure(this.db, snapshot.node_id, snapshot.session_id)) return;

      const currentIdentityWork = hasClaudeIdentityWork(
        current.node_id,
        current.session_id,
        current.runtime,
      );

      if (readiness.ready) {
        if (currentIdentityWork) {
          this.db.prepare(`
            UPDATE sessions
            SET startup_status = 'attention_required'
            WHERE id = ? AND startup_status = 'failed'
          `).run(snapshot.session_id);
          return;
        }

        const result = this.db.prepare(`
          UPDATE sessions
          SET startup_status = 'ready',
              startup_completed_at = ?
          WHERE id = ? AND startup_status IN ('failed', 'attention_required')
        `).run(new Date().toISOString(), snapshot.session_id);

        if (result.changes > 0) {
          emittedReady = true;
        }
        return;
      }

      if (isAttentionRequiredReadinessCode(readiness.code)) {
        this.db.prepare(`
          UPDATE sessions
          SET startup_status = 'attention_required'
          WHERE id = ? AND startup_status = 'failed'
        `).run(snapshot.session_id);
      }
    }).immediate();

    if (emittedReady && this.eventBus) {
      this.eventBus.emit({
        type: "node.startup_ready",
        rigId: snapshot.rig_id,
        nodeId: snapshot.node_id,
        previousStatus: snapshot.startup_status as "failed" | "attention_required",
      });
      return true;
    }

    return false;
  }
}

/** A region of the visible screen: zero-based rows and columns as tmux reports the cursor, end column exclusive. */
export interface InputBoxSpan {
  startRow: number;
  startCol: number;
  endRow: number;
  endCol: number;
  /** The region's text, one line per screen row (a soft-wrapped line spans rows). */
  text: string;
}

/**
 * What a capture says about a Claude Code or Codex seat's live input box: its text, where it is, and which part is
 * likely a harness suggestion (ghost text) rather than something the person typed. Read from one styled capture of
 * the visible screen and the cursor, never from scrollback or the terminal output above the box. A heuristic: a
 * person can move the cursor, text wraps, and harness versions differ, so conflicting or missing evidence reads
 * `unknown` rather than a guess.
 */
export interface InputBoxAnnotation {
  status: "empty" | "typed" | "likely-suggestion" | "typed-with-suggestion" | "unknown" | "no-input-box";
  confidence: "high" | "medium" | "low" | "unknown";
  /** tmux's cursor on the visible screen (zero-based), or null when it couldn't be read or moved during the read. */
  cursor: { x: number; y: number; width: number; height: number } | null;
  /** All the text in the input box. */
  input: InputBoxSpan | null;
  /** The part of `input` that is likely a harness suggestion. */
  suggestion: InputBoxSpan | null;
  evidence: string[];
  /** One sentence for the reader: what the box holds and how much to trust it. */
  hint: string;
}

const INPUT_CONTINUATION_COLUMN = 2; // Claude Code and Codex indent an input's later rows by two cells
// How long a capture's input-box reads may take in all before the box reports unknown: one seat's three reads, or a
// whole fan-out's (the send path's INPUT_BOX_READ_DEADLINE_MS bounds one read each).
export const CAPTURE_INPUT_BOX_DEADLINE_MS = 1_000;

/** The time a capture's readable reads (`--readable`, `--size`) may take: the resize, the redraw and the read, for one
 *  seat or a whole fan-out. Seats left once it's spent are read as they are, so the request returns inside the CLI's
 *  wait (capture.ts's READABLE_REQUEST_TIMEOUT_MS). Each window is given back whatever is left. */
export const CAPTURE_READABLE_BUDGET_MS = 8_000;
/** Below this, a seat isn't resized: two redraw looks and the read wouldn't fit. */
const READABLE_MIN_REMAINING_MS = 500;

/** The time a capture's readable reads may still take; the capture route shares one across a fan-out. */
export interface ReadableBudget {
  remainingMs: number;
}

/** The time a capture's input-box reads may still take; the capture route shares one across a fan-out. */
export interface InputBoxBudget {
  remainingMs: number;
}
// Claude Code's input frame rule, as findClaudeComposer and the composer-boundary reader match it (a label may sit in it).
const CLAUDE_FRAME_RULE = /^─{3,}(?: .+ ─+)?$/;

/** #3766 fleet only: readInputBox for an empty-box check, which also needs nothing above the box's input row. The input
 *  row is the box's last prompt-glyph row (composerRegion, shared with startup and send, unchanged), so a draft with a
 *  later row starting with the glyph reads "empty" there. The box is its outer frame's, at the indent of its closing rule
 *  (the last rule on the screen): any text between that frame's opening rule and the input row is a draft, a rule or
 *  prompt-like row nested in the draft included, and an input row indented inside the frame isn't the box's own. No
 *  opening rule at the frame's indent means the box isn't shown to be empty. */
function fleetComposerReading(pane: string | null): InputBoxReading | "text_above_input_row" {
  const reading = readInputBox(pane, "claude-code", "");
  if (reading !== "empty") return reading;
  const { markerLine, closingRuleLine } = composerRegion(pane, "claude-code");
  if (markerLine === null || closingRuleLine === null) return "unrecognized";
  const lines = pane!.split("\n");
  const { indent, isFrameRule } = claudeFrameOf(lines[closingRuleLine - 1]!);
  if (/^[ \t]*/.exec(lines[markerLine - 1]!)![0] !== indent) return "text_above_input_row";
  for (let i = markerLine - 2; i >= 0; i--) {
    const row = lines[i]!;
    if (isFrameRule(row)) return "empty";
    if (row.trim()) return "text_above_input_row";
  }
  return "unrecognized";
}

/** Claude Code's composer frame from its closing rule, as the fleet's empty-box check and capture read it (#4488, #4630):
 *  the frame is at that rule's indent, and a rule at that indent is the frame's. A rule or prompt row nested in a draft,
 *  deeper in, never opens or closes it. */
function claudeFrameOf(closingRule: string): { indent: string; isFrameRule: (line: string) => boolean } {
  const indent = /^[ \t]*/.exec(closingRule)![0];
  return { indent, isFrameRule: (line) => line.startsWith(indent) && CLAUDE_FRAME_RULE.test(line.slice(indent.length).trimEnd()) };
}

/** The input box's rows on the screen: Claude Code's prompt row inside its frame (the opening rule directly above it,
 *  through the row before the closing rule), or Codex's box as codexInputBox reads it. A committed prompt row in the
 *  transcript, or a prompt-looking line in output, has no opening rule above it. Null when no input box is recognized
 *  (a selector, a menu instead of a box, busy output with no box, another layout). */
function inputBoxRows(lines: string[], runtime: "claude-code" | "codex"): { first: number; last: number; empty?: boolean } | null {
  if (runtime === "codex") {
    const box = codexInputBox(lines.join("\n"));
    if (!box) return null;
    return { first: box.inputAt, last: box.inputAt + Math.max(box.rows.length, 1) - 1, empty: box.text === "" };
  }
  const promptClass = composerPromptClassForRuntime("claude-code");
  // The composer's outer frame (#4630), as the fleet's check reads it: at the indent of its closing rule. Rules are tried
  // from the bottom up, and the first that frames a box is its closing rule: no footer is needed under it (a menu or output
  // can sit below a box), and a rule drawn below the box (a statusLine's, say) frames none. The input row is the one under
  // the opening rule at that indent; a rule or prompt row nested in a draft, deeper in, is the draft's text. A span that
  // crosses a shallower rule isn't a box: that rule is another frame's, as when an indented rule below the box pairs with
  // one in earlier output across the box's own frame.
  const isRule = (line: string) => CLAUDE_FRAME_RULE.test(line.trim());
  for (let close = lines.length - 1; close >= 2; close--) {
    if (!isRule(lines[close]!)) continue;
    const { indent, isFrameRule } = claudeFrameOf(lines[close]!);
    const shallower = (line: string) => isRule(line) && /^[ \t]*/.exec(line)![0].length < indent.length;
    let open = close - 1;
    while (open >= 0 && !isFrameRule(lines[open]!) && !shallower(lines[open]!)) open--;
    const first = open + 1;
    if (open < 0 || !isFrameRule(lines[open]!) || first >= close || !lines[first]!.startsWith(indent)) continue;
    const input = lines[first]!.slice(indent.length);
    if (/^\s/.test(input) || findComposerInputLineIndex([input], promptClass) !== 0
      || composerNumberedChoicePattern(promptClass).test(input)) continue;
    return { first, last: close - 1 };
  }
  return null;
}

export function annotateInputBox(
  styledScreen: string | null,
  cursor: { x: number; y: number; width: number; height: number } | null,
  runtime: "claude-code" | "codex",
  opts: {
    cursorMoved?: boolean;
    timedOut?: boolean;
    budgetSpent?: boolean;
    /** The cursor as the one successful read of two saw it; it can show the cursor outside the box, never confirm it in. */
    cursorSeenOnce?: { x: number; y: number } | null;
  } = {},
): InputBoxAnnotation {
  const harness = runtime === "codex" ? "Codex" : "Claude Code";
  const result = (status: InputBoxAnnotation["status"], confidence: InputBoxAnnotation["confidence"], hint: string,
    input: InputBoxSpan | null = null, suggestion: InputBoxSpan | null = null, evidence: string[] = []): InputBoxAnnotation =>
    ({ status, confidence, cursor, input, suggestion, evidence, hint });
  const budget = `${CAPTURE_INPUT_BOX_DEADLINE_MS / 1000} s`;
  if (opts.timedOut) {
    return result("unknown", "unknown", `The input box's reads didn't finish within this capture's ${budget} budget, so it wasn't checked.`,
      null, null, ["input box reads timed out"]);
  }
  if (opts.budgetSpent) {
    return result("unknown", "unknown", `The input box wasn't read: this capture's ${budget} budget for input-box reads was spent on earlier seats.`,
      null, null, ["input box budget spent"]);
  }
  if (!styledScreen?.trim()) return result("unknown", "unknown", "The screen couldn't be read, so the input box wasn't checked.");
  const cells = styledLines(styledScreen);
  const lines = cells.map((row) => row.map((cell) => cell.ch).join(""));
  const box = inputBoxRows(lines, runtime);
  if (!box) return result("no-input-box", "unknown", `No ${harness} input box was recognized on the screen.`);

  // Each box row's text cells with their screen columns. The first row's text starts after the prompt glyph and its
  // space, a later row's after its two-cell indent.
  const rows: Array<{ row: number; cells: Array<{ ch: string; faint: boolean; col: number }> }> = [];
  for (let row = box.first; row <= box.last; row++) {
    let col = 0;
    const placed = (cells[row] ?? []).map((cell) => { const at = col; col += stringWidth(cell.ch); return { ...cell, col: at }; });
    const glyphAt = row === box.first ? placed.findIndex((cell) => cell.ch === "❯" || cell.ch === "›") : -1;
    const startCol = row === box.first ? (glyphAt >= 0 ? placed[glyphAt]!.col + 2 : INPUT_CONTINUATION_COLUMN) : INPUT_CONTINUATION_COLUMN;
    let text = placed.filter((cell) => cell.col >= startCol);
    while (text.length && !text[text.length - 1]!.ch.trim()) text = text.slice(0, -1);
    rows.push({ row, cells: text });
  }
  const startCol = rows[0]!.cells[0]?.col ?? (lines[box.first]!.search(/[❯›]/) + 2);
  const spanOf = (from: { row: number; col: number }, to: { row: number; col: number }): InputBoxSpan => ({
    startRow: from.row, startCol: from.col, endRow: to.row, endCol: to.col,
    text: rows.filter((r) => r.row >= from.row && r.row <= to.row)
      .map((r) => r.cells.filter((cell) => (r.row > from.row || cell.col >= from.col) && (r.row < to.row || cell.col < to.col)).map((cell) => cell.ch).join(""))
      .join("\n"),
  });
  const textRows = rows.filter((r) => r.cells.length > 0);
  const outsideBox = (at: { y: number }) => at.y < box.first || at.y > box.last;
  // A cursor seen outside the box by the one read that worked still contradicts the box being the live one.
  const seenOutside = cursor === null && !opts.cursorMoved && opts.cursorSeenOnce != null && outsideBox(opts.cursorSeenOnce);
  const seenOutsideEvidence = "cursor outside the input box (the other cursor read failed)";
  if (box.empty || textRows.length === 0) {
    // Only a steady cursor in the box shows it's the live one: an empty frame drawn in output has the cursor below it, a
    // moved cursor means the box may have changed, and a missing cursor shows nothing either way.
    if (cursor !== null && !outsideBox(cursor)) return result("empty", "high", "The input box is empty.", null, null, ["no text in the input box"]);
    if (cursor !== null || seenOutside) {
      return result("unknown", "unknown", `An empty ${harness} input box was recognized, but the cursor is outside it, so it may not be the live box.`,
        null, null, ["no text in the input box", cursor !== null ? "cursor outside the input box" : seenOutsideEvidence]);
    }
    if (opts.cursorMoved) {
      return result("unknown", "unknown", `The ${harness} input box read empty, but the cursor moved during the capture, so it may have changed.`,
        null, null, ["no text in the input box", "cursor moved during the capture"]);
    }
    return result("unknown", "unknown", `An empty ${harness} input box was recognized, but the cursor couldn't be read, so it may not be the live box.`,
      null, null, ["no text in the input box", "cursor unavailable"]);
  }
  const lastRow = textRows[textRows.length - 1]!;
  const lastCell = lastRow.cells[lastRow.cells.length - 1]!;
  const end = { row: lastRow.row, col: lastCell.col + stringWidth(lastCell.ch) };
  const input = spanOf({ row: box.first, col: startCol }, end);
  const quote = (text: string) => {
    const flat = text.replace(/\s*\n\s*/g, " ").trim();
    return `"${flat.length > 60 ? `${flat.slice(0, 57)}...` : flat}"`;
  };

  const styled = /\x1b\[/.test(styledScreen);
  const textCells = rows.flatMap((r) => r.cells.filter((cell) => cell.ch.trim()).map((cell) => ({ ...cell, row: r.row })));
  const allFaint = styled && textCells.every((cell) => cell.faint);
  const noneFaint = styled && textCells.every((cell) => !cell.faint);
  // Claude Code's `Try "…"` words are a person's possible words too, so they count only where there's no styling to go
  // on, and at most as a possible (medium) suggestion. With styling, the faint text decides.
  const tryShape = runtime === "claude-code" && CLAUDE_TRY_SUGGESTION.test(input.text.replace(/\s+/g, ""));
  const trySuggestion = tryShape && !styled;
  const evidence: string[] = [];
  if (tryShape) evidence.push("Claude Code's Try \"...\" words");
  evidence.push(!styled ? "no styling in the capture" : allFaint ? "text drawn faint" : noneFaint ? "text not faint" : "part of the text drawn faint");

  const inBox = cursor !== null && cursor.y >= box.first && cursor.y <= box.last;
  const atStart = inBox && cursor!.y === box.first && cursor!.x === startCol;
  const atEnd = inBox && cursor!.y === end.row && cursor!.x === end.col;
  if (cursor === null) evidence.unshift(opts.cursorMoved ? "cursor moved during the capture" : seenOutside ? seenOutsideEvidence : "cursor unavailable");
  else evidence.unshift(!inBox ? "cursor outside the input box" : atStart ? "cursor at the input's start" : atEnd ? "cursor after the text" : "cursor inside the text");
  const why = evidence.join("; ");

  const likelySuggestion = (confidence: "high" | "medium") => result("likely-suggestion", confidence, confidence === "high"
    ? `The input box shows ${quote(input.text)}, likely a ${harness} suggestion (${why}), not something the person typed: it isn't their intent, a draft or a staged command.`
    : `The input box shows ${quote(input.text)}, possibly a ${harness} suggestion (${why}; medium confidence): don't take it as the person's intent, and don't assume it isn't their draft.`,
    input, input, evidence);
  const typed = (confidence: InputBoxAnnotation["confidence"]) => result("typed", confidence,
    `The input box holds ${quote(input.text)}, likely typed by the person and not yet sent (${why}).`, input, null, evidence);
  const unknown = () => result("unknown", "unknown",
    `The input box shows ${quote(input.text)}; whether the person typed it or it's a ${harness} suggestion is unknown (${why}).`, input, null, evidence);

  // A moved cursor or one seen outside the box contradicts any reading; only an unavailable cursor leaves the styling or
  // the Try words to go on, at medium confidence.
  if (cursor === null || !inBox) {
    if (cursor === null && !opts.cursorMoved && !seenOutside && (allFaint || trySuggestion)) return likelySuggestion("medium");
    return unknown();
  }
  if (atStart) {
    if (allFaint) return likelySuggestion("high");
    if (!styled) return likelySuggestion("medium");
    // Claude Code draws its suggestion faint (Codex draws its placeholder faint too); unfaint text with the cursor at its
    // start may be a draft the person moved the cursor back through, in either harness.
    return unknown();
  }
  if (atEnd) {
    if (noneFaint) return typed("high");
    if (!styled) return typed("medium");
    return unknown();
  }
  // The cursor is inside the text: the person moved it, or typed a prefix and the harness suggests the rest after it.
  const split = textCells.findIndex((cell) => cell.row > cursor.y || (cell.row === cursor.y && cell.col >= cursor.x));
  const before = split < 0 ? textCells : textCells.slice(0, split);
  const after = split < 0 ? [] : textCells.slice(split);
  if (styled && before.length > 0 && after.length > 0 && before.every((cell) => !cell.faint) && after.every((cell) => cell.faint)) {
    const suggestion = spanOf({ row: cursor.y, col: cursor.x }, end);
    const typedPart = spanOf({ row: box.first, col: startCol }, { row: cursor.y, col: cursor.x });
    return result("typed-with-suggestion", "high",
      `The input box holds ${quote(typedPart.text)}, likely typed by the person, then ${quote(suggestion.text)}, likely a ${harness} suggestion after the cursor (${why}; the text after the cursor is faint): the suggestion isn't their intent.`,
      input, suggestion, [...evidence, "the text after the cursor is faint"]);
  }
  if (noneFaint) return typed("medium");
  return unknown();
}
