import { stripVTControlCharacters } from "node:util";

/** First `end` UTF-16 units of `text`, one shorter when the cut would land between the
 *  two halves of a surrogate pair, so a truncated preview never ends in half an emoji. */
export function sliceWhole(text: string, end: number): string {
  const last = text.charCodeAt(end - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? end - 1 : end);
}

/** The most a line from elsewhere shows: an account's advice, a runner's diagnostic. */
export const DISPLAY_TEXT_MAX = 400;

const EMOJI = /\p{Extended_Pictographic}/u;
/** Text from elsewhere (an account's advice or network name, a runner's diagnostic or pane label) as one line a person can read:
 *  terminal sequences removed, control, format and line-separator characters made spaces, and whitespace folded. A joiner
 *  between two emoji stays, so a joined emoji (a family, a flag) keeps its one picture. */
export function displayLine(text: string): string {
  return stripVTControlCharacters(text).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (ch: string, at: number, all: string) =>
    ch === "‍" && EMOJI.test(all.slice(Math.max(0, at - 2), at)) && EMOJI.test(all.slice(at + 1, at + 3)) ? ch : " ")
    .replace(/\s+/g, " ").trim();
}

/** displayLine, cut to `max` UTF-16 units and never inside a surrogate pair, so it never ends in half an emoji. */
export function displayText(text: string, max = DISPLAY_TEXT_MAX): string {
  const line = displayLine(text);
  return line.length > max ? sliceWhole(line, max) : line;
}
