import stringWidth from "string-width";

/**
 * One place for the composer/prompt glyphs and the shapes built from them.
 *
 * The send-readiness classifier, the staged-input inspector, the startup
 * submission guard and the CLI's staged-at-prompt detector all have to agree on
 * what a composer prompt looks like. They used to each carry their own copy:
 * Claude Code draws `❯`, Codex draws `›`, and Codex 0.153 variants draw `»`
 * (#79). A renderer change or a new glyph must land here once, so the send
 * verify path and the staged-input check can never disagree.
 */

/** Every glyph a harness has been observed to draw as its composer prompt. */
export const COMPOSER_PROMPT_CHARS = ["❯", "›", "»"] as const;

/** Character-class fragment (without brackets) for the prompt glyphs. */
export const COMPOSER_PROMPT_CLASS = COMPOSER_PROMPT_CHARS.join("");

const promptChar = `[${COMPOSER_PROMPT_CLASS}]`;

/**
 * The glyph set for one runtime. A Claude pane uses `❯`; a Codex pane uses `›`
 * (and `»` on 0.153 variants). Only an unknown runtime takes the union, because
 * a multi-line draft's continuation can itself start with another harness's
 * glyph (a quoted Codex line inside a Claude draft, say), and taking the last
 * such line as the composer would misread the staged text.
 */
export function composerPromptClassForRuntime(runtime: string | null | undefined): string {
  if (runtime === "claude-code") return "❯";
  if (runtime === "codex") return "›»";
  return COMPOSER_PROMPT_CLASS;
}

/** Build a line-anchored pattern for one prompt-glyph set. */
function promptPattern(promptClass: string, suffix: string, flags = ""): RegExp {
  return new RegExp(`^[${promptClass}]${suffix}`, flags);
}

/** A numbered option line (`❯ 1. Yes`, `› 2. No`): a prompt selection, never staged input. */
export const COMPOSER_SELECTION_PATTERN = promptPattern(COMPOSER_PROMPT_CLASS, "\\s*\\d+\\.\\s");
/** Same selection shape, matched line-wise across a multi-line scan window. */
export const COMPOSER_SELECTION_SCAN_PATTERN = promptPattern(COMPOSER_PROMPT_CLASS, "\\s*\\d+\\.\\s", "m");
/**
 * The broader numbered-option exclusion the staged-input checks always had:
 * number plus dot, with or without a space (`❯ 1.Yes` is still a selector). A
 * compact option must never be confirmed or healed as staged text.
 */
export function composerSelectionPrefixPattern(promptClass: string = COMPOSER_PROMPT_CLASS): RegExp {
  return promptPattern(promptClass, "\\s*\\d+\\.");
}

/**
 * A numbered-option line with either separator (`❯ 1. Yes`, `› 1) No`, `» 2) Later`):
 * a prompt selection, never the typed answer. The prompt-answer path accepts both
 * `.` and `)` after the number, unlike the staged-input prefix exclusion above.
 */
export function composerNumberedChoicePattern(promptClass: string = COMPOSER_PROMPT_CLASS): RegExp {
  return promptPattern(promptClass, "\\s*\\d+[.)]");
}

/** Empty composer: prompt glyph, optional whitespace, end of line. */
export const COMPOSER_EMPTY_PATTERN = promptPattern(COMPOSER_PROMPT_CLASS, "\\s*$");
/** Codex renders a fixed placeholder in its empty composer (`›` or 0.153's `»`). */
export const COMPOSER_EMPTY_CODEX_PLACEHOLDER_PATTERN = /^[›»]\s+Ask Codex to do anything\s*$/;
/** Draft present: prompt glyph followed by non-whitespace text. */
export const COMPOSER_DRAFT_PATTERN = promptPattern(COMPOSER_PROMPT_CLASS, "\\s+\\S");
/** True when a line begins with any composer prompt glyph (union default). */
export const COMPOSER_PROMPT_LINE_PATTERN = promptPattern(COMPOSER_PROMPT_CLASS, "");

/**
 * Index of the last composer prompt line in a capture, or -1 when the capture
 * carries none. Only the last one can be the current input; everything above it
 * is transcript history and a bare Enter there could drive an old prompt.
 * `promptClass` scopes the glyphs to a known runtime; the union is the default
 * for callers that have no runtime (the advisory classifier and CLI detector).
 */
export function findComposerInputLineIndex(lines: string[], promptClass: string = COMPOSER_PROMPT_CLASS): number {
  const pattern = promptPattern(promptClass, "");
  for (let i = lines.length - 1; i >= 0; i--) {
    if (pattern.test(lines[i]!.trimStart())) return i;
  }
  return -1;
}

/**
 * True when the agent's composer is in its shell mode: the next Enter runs the line as a shell command, not as a prompt. Claude Code
 * swaps its `❯` for `!` on the input line and shows "! for shell mode" under it. Read from the screen, so it also catches a `!` line
 * brought back from history. Only the composer's own block counts: the input line sits between two horizontal rules near the bottom,
 * and agent output above it that happens to start with "!" is not the input.
 */
export function composerShellMode(screen: string): boolean {
  const lines = screen.replace(/\s+$/, "").split("\n").slice(-12);
  const promptRow = (l: string) => new RegExp(`^[${COMPOSER_PROMPT_CLASS}!](\\s|$)`).test(l);
  const rule = (l: string | undefined) => /^\s*─{8,}\s*$/.test(l ?? "");
  // The labels are the harness's status rows, under the composer: after the composer's bottom rule (Claude Code draws one), else, where the
  // harness draws no rule under it (Codex), after the first blank row below its prompt row. A draft's own lines, blank rows between them
  // included, that happen to say "! for shell mode" or "Shell mode" are words, not the mode (CodeRabbit on #5770). With no prompt row on the
  // screen, every row is read, as before.
  let p = -1;
  for (let i = lines.length - 1; i >= 0; i--) if (promptRow(lines[i]!)) { p = i; break; }
  let after = p < 0 ? 0 : lines.length;
  if (p >= 0) {
    const bottom = lines.findIndex((l, i) => i > p && rule(l));
    if (bottom >= 0) after = bottom + 1;
    else for (let i = p + 1; i < lines.length; i++) if (lines[i]!.trim() === "") { after = i + 1; break; }
  }
  const status = lines.slice(after);
  if (status.some((l) => /^\s*! for shell mode\b/.test(l))) return true;
  // Codex (CLI 0.171): its prompt glyph "›" becomes "!" on the input row, and "Shell mode" is drawn right-aligned under its status row. No
  // rules around its composer, and its history above still holds earlier "›" rows. So: the label set apart at a status row's end, or the
  // composer's own row (the last prompt row near the bottom) starting with "!" instead of a glyph. A prompt row starts at column 0 (both
  // harnesses draw their glyph there, and Codex its "!"): an indented row is a draft's continuation, and one starting "! " is just words.
  if (status.some((l) => /(^|\S)\s{4,}Shell mode\s*$/.test(l))) return true;
  const last = p >= 0 ? lines[p] : undefined;
  if (last !== undefined && /^!(\s|$)/.test(last)) return true;
  for (let i = lines.length - 1; i > 0; i--) {
    if (!rule(lines[i])) continue;
    // The input block: the lines between this rule and the one above it.
    let j = i - 1;
    while (j >= 0 && !rule(lines[j])) j--;
    if (j < 0) return false;
    return /^\s*!(\s|$)/.test(lines[j + 1] ?? "");
  }
  return false;
}

/** Strip a leading prompt glyph from a composer line. */
export function stripComposerPromptGlyph(line: string, promptClass: string = COMPOSER_PROMPT_CLASS): string {
  return line.replace(promptPattern(promptClass, ""), "");
}

/** Read the prompt once for both advisory draft recognition and cursor-bound
 * input checks. Keep the one prompt-space separate from authored whitespace.
 */
export function readComposerPromptLine(line: string, promptClass: string = COMPOSER_PROMPT_CLASS) {
  const trimmed = line.trimStart();
  const body = stripComposerPromptGlyph(trimmed, promptClass);
  if (body === trimmed || (body !== "" && !/^\s/.test(body))) return null;
  const indent = line.slice(0, line.length - trimmed.length);
  return { indent, glyph: trimmed[0]!, text: body.slice(1), prefix: indent.length + 2 };
}

/**
 * Distinct prompt glyphs in the capture up to and including `inputIndex`.
 * The walk does not stop at a blank line or a rule: a multi-line draft can
 * hold either, and the ambiguous unknown-runtime read has to see the
 * unrelated first line that precedes them.
 */
export function composerGlyphKindsInBlock(lines: string[], inputIndex: number): Set<string> {
  const kinds = new Set<string>();
  for (let i = inputIndex; i >= 0; i--) {
    const first = lines[i]!.trimStart()[0];
    if (first !== undefined && (COMPOSER_PROMPT_CHARS as readonly string[]).includes(first)) kinds.add(first);
  }
  return kinds;
}

/**
 * True when an unknown-runtime read of this composer block is ambiguous: the
 * block holds more than one prompt glyph kind, so there is no runtime to say
 * which line is the live input. A caller must keep the union for unknown
 * runtimes but fail closed here, exactly as the pre-shared-matcher check did.
 */
export function composerPromptIsAmbiguous(lines: string[], inputIndex: number, promptClass: string = COMPOSER_PROMPT_CLASS): boolean {
  if (promptClass !== COMPOSER_PROMPT_CLASS) return false;
  return composerGlyphKindsInBlock(lines, inputIndex).size > 1;
}

export interface ComposerSnapshot {
  screen: string;
  cursor: { x: number; y: number; width: number; height: number };
  inMode: boolean;
}

export interface ComposerOwnership { text: string; frame: string }

export interface ComposerInput {
  state: "empty" | "text" | "unknown";
  rows: string[];
  columns: number;
  /** How many columns short of `columns` the harness may wrap its text: a row boundary at a width in that range is a wrap. */
  wrapSlack?: number;
  /** Conservative visible capacity of the recognized Codex fullscreen composer. */
  pasteViewport?: { columns: number; rows: number };
  cursor?: ComposerSnapshot["cursor"];
  /** Where the cursor sits in `rows.join("\n")`: where typing lands. Absent when it can't be placed (a cursor inside a wide character). */
  cursorIndex?: number;
  unknownReason?: string;
  suggestionRows?: string[];
  frame?: string;
  pasteMatchesExpected?: boolean;
  cursorAtEnd: boolean;
  collapsedPaste: string | null;
  /** A proven display-only suffix, so readiness can reuse the same input read. */
  ghost?: { line: number; offset: number; continuationRows: number };
}

// Claude Code adds the line count only when the paste has line breaks: a single line over its collapse threshold
// (800 characters in 2.1.326) shows as `[Pasted text #N]`, and one line break as `+1 line`, singular (#2429).
export const COMPOSER_COLLAPSED_PASTE_PATTERN = /^\[Pasted text #\d+(?: \+(\d+) lines?)?\]$/;

/** Preserve characters and spaces within rows. Only a real line break, a full
 * terminal row, or a word that cannot fit may explain a rendered row boundary.
 */
export function composerContainsOwnedText(input: ComposerInput, expected: string): boolean {
  if (input.state !== "text" || !input.cursorAtEnd || input.collapsedPaste || !input.rows.length) return false;
  const text = expected.replace(/\r\n/g, "\n");
  const narrowest = input.columns - (input.wrapSlack ?? 0);
  let offsets = new Set([0]);
  for (let index = 0; index < input.rows.length; index++) {
    const row = input.rows[index]!;
    const next = new Set<number>();
    for (const offset of offsets) {
      if (!text.startsWith(row, offset)) continue;
      const end = offset + row.length;
      if (index === input.rows.length - 1) { if (end === text.length) return true; continue; }
      if (text[end] === "\n") next.add(end + 1);
      if (stringWidth(row) >= narrowest) next.add(end);
      if (text[end] === " ") {
        const word = /^\S+/.exec(text.slice(end + 1))?.[0] ?? "";
        if (word && stringWidth(row + " " + word) > narrowest) next.add(end + 1);
      }
    }
    offsets = next;
    if (!offsets.size) return false;
  }
  return false;
}

/** Conservative uncertainty before a protected Codex paste, never Enter authority.
 * Codex 0.164 collapses >1000 code points to [Pasted Content N chars], which
 * the current ownership reader cannot own. Only a strictly shorter logical
 * line has an exact one-row charge. Wrapped lines use a conservative pair bound
 * over all native semantic breaks, plus an insertion row; this can retain prose
 * that fits natively, without recreating UAX#14 or weakening Enter ownership.
 */
export function composerPasteUncertainty(input: ComposerInput, text: string): "controls" | "long" | "viewport" | null {
  const viewport = input.pasteViewport;
  if (!viewport) return null;
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (lines.some(line => /[\x00-\x1f\x7f-\x9f]/.test(line))) return "controls";
  // rust-v0.164.0 chat_composer/paste_input.rs:184-192 (Unicode scalar count).
  if ([...normalized].length > 1000) return "long";
  if (viewport.columns < 1 || viewport.rows < 1) return "viewport";
  let rows = 0;
  for (const line of lines) {
    const cells = [...line].reduce((sum, ch) => sum + (ch >= " " && ch <= "~" ? 1 : 2), 0);
    // A native semantic fragment may move whole, even across an apparent space.
    // Bound the entire line rather than assuming character or ASCII-space breaks.
    // Equality is not the one-row fast path: a full line needs an insertion row.
    rows += cells < viewport.columns ? 1 : Math.ceil(2 * cells / viewport.columns) + 1;
    if (rows > viewport.rows) return "viewport";
  }
  return null;
}

/** Recognize this lease's paste immediately after pasting or before its Enter
 * in the original composer. A later lease cannot acquire ownership from a label.
 */
export function ownCollapsedPaste(input: ComposerInput, expected: string): string | null {
  if (input.collapsedPaste && input.cursorAtEnd && input.pasteMatchesExpected && !foreignCountlessLabel(input.collapsedPaste, expected)) return input.collapsedPaste;
  const match = input.collapsedPaste && input.cursorAtEnd ? COMPOSER_COLLAPSED_PASTE_PATTERN.exec(input.collapsedPaste) : null;
  return match && Number(match[1] ?? 0) === expected.split("\n").length - 1 ? input.collapsedPaste : null;
}

/** A label without a line count (`[Pasted text #K]`) beside other text is a person's single-line paste: ours collapses
 * to the bare label, which `ownCollapsedPaste` reads on its own, and an inline paste draws none, so matching our head
 * beside it proves nothing (#2429). Beside other text, only a label our own text spells out, as many times as it does,
 * is ours; whitespace is ignored, since a wrap may split the label. */
function foreignCountlessLabel(drawn: string, expected: string): boolean {
  const labels = (text: string): string[] => text.replace(/\s+/g, "").match(/\[Pastedtext#\d+\]/g) ?? [];
  const ours = labels(expected);
  return labels(drawn).some(label => {
    const at = ours.indexOf(label);
    if (at < 0) return true;
    ours.splice(at, 1);
    return false;
  });
}
