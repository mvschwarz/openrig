import { stripVTControlCharacters } from "node:util";

/** First `end` UTF-16 units of `text`, one shorter when the cut would land between the
 *  two halves of a surrogate pair, so a truncated preview never ends in half an emoji. */
export function sliceWhole(text: string, end: number): string {
  const last = text.charCodeAt(end - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? end - 1 : end);
}

/** The most a line from elsewhere shows: an account's advice, a runner's diagnostic. */
export const DISPLAY_TEXT_MAX = 400;

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const EMOJI = /\p{Extended_Pictographic}/u;
const UNSHOWN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
/** Text from elsewhere (an account's advice or network name, a runner's diagnostic or pane label) as one line a person can read:
 *  terminal sequences removed, control, format and line-separator characters made spaces, and whitespace folded. An emoji stays
 *  one picture: a grapheme that is an emoji keeps its joiners, skin tone, variation selector and flag tags. Bidi and other control
 *  characters always break a grapheme, so none can hide inside one.
 *  The CLI prints network names by this rule too (packages/cli/src/commands/network.ts plainLine, without the emoji rule); a change to
 *  one belongs in the other. */
export function displayLine(text: string): string {
  let line = "";
  for (const { segment } of GRAPHEMES.segment(stripVTControlCharacters(text))) line += EMOJI.test(segment) ? segment : segment.replace(UNSHOWN, " ");
  return line.replace(/\s+/g, " ").trim();
}

/** displayLine, cut to `max` UTF-16 units and never inside a surrogate pair, so it never ends in half an emoji. */
export function displayText(text: string, max = DISPLAY_TEXT_MAX): string {
  const line = displayLine(text);
  return line.length > max ? sliceWhole(line, max) : line;
}
