import { composerPromptClassForRuntime, readComposerPromptLine } from "./composer-prompts.js";

// Codex's live turn-status row: a bullet, a header ("Working", or the reasoning summary Codex shows in its place),
// then the elapsed time and "esc to interrupt" in parentheses, e.g. "• Working (1h 09m 39s • esc to interrupt)".
// Completed output that merely says "Working directory: …" or "Working tree is clean." never matches.
export const CODEX_TURN_STATUS_PATTERN = /^[•◦]\s+\S.*\((?:\d+[hms]\s*)+•\s*esc to interrupt\)/;
// Some Codex frames omit the closing parenthesis before the status separator. This is positive activity evidence only.
export const CODEX_LIVE_WORKING_FRAME_PATTERN = /^[•◦]\s+\S.*\((?:\d+[hms]\s*)+•\s*esc to interrupt(?:\)|\s+·(?:\s|$))/;

export const CODEX_BOX_RULE = /^─{3,}\s*$/;

/** Codex 0.177.3 puts a flush-left prompt between two rules, with indented continuation rows. */
export function codexRuledBoxPrompt(lines: string[], close: number): number {
  if (close < 2 || !CODEX_BOX_RULE.test(lines[close]!)) return -1;
  let prompt = close - 1;
  while (prompt > 0 && (!lines[prompt]!.trim() || /^\s/.test(lines[prompt]!))) prompt--;
  return prompt > 0 && CODEX_BOX_RULE.test(lines[prompt - 1]!)
    && readComposerPromptLine(lines[prompt]!, composerPromptClassForRuntime("codex")) ? prompt : -1;
}

/** Skip the opening rule only for the prompt paired with the last rule. */
export function codexBoxTop(lines: string[], inputAt: number): number {
  let close = lines.length - 1;
  while (close > inputAt && !CODEX_BOX_RULE.test(lines[close]!)) close--;
  return close > inputAt && codexRuledBoxPrompt(lines, close) === inputAt ? inputAt - 1 : inputAt;
}
