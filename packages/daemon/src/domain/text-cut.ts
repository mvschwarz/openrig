import { stripVTControlCharacters } from "node:util";

/** First `end` UTF-16 units of `text`, one shorter when the cut would land between the
 *  two halves of a surrogate pair, so a truncated preview never ends in half an emoji. */
export function sliceWhole(text: string, end: number): string {
  const last = text.charCodeAt(end - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? end - 1 : end);
}

/** The most a line from elsewhere shows: an account's advice, a runner's diagnostic. */
export const DISPLAY_TEXT_MAX = 400;

/** Text from elsewhere (an account's advice, a runner's diagnostic or pane label) as one line a person can read: terminal
 *  sequences removed, control, format and line-separator characters made spaces, and whitespace folded. */
export function displayLine(text: string): string {
  return stripVTControlCharacters(text).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/g, " ").trim();
}

/** displayLine, cut to `max` UTF-16 units and never inside a surrogate pair, so it never ends in half an emoji. */
export function displayText(text: string, max = DISPLAY_TEXT_MAX): string {
  const line = displayLine(text);
  return line.length > max ? sliceWhole(line, max) : line;
}
