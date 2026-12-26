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
const SKIN_TONE = /\p{Emoji_Modifier}/u;
const UNSHOWN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const UNSHOWN_ALL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
// The subdivision flags that exist: England, Scotland and Wales (the black flag, "gb" and "eng", "sct" or "wls" in tag letters, then
// the cancel tag). Any other tag run could spell hidden text, so it reads as spaces.
const FLAG_TAGS = /^\u{1F3F4}\u{E0067}\u{E0062}(?:\u{E0065}\u{E006E}\u{E0067}|\u{E0073}\u{E0063}\u{E0074}|\u{E0077}\u{E006C}\u{E0073})\u{E007F}$/u;
/** An emoji grapheme as only its picture: a joiner between two pictographs (past a skin tone or variation selector) stays, and so
 *  does the tag sequence of a subdivision flag that exists (England, Scotland, Wales). Every other control or format character in
 *  it reads as a space, so nothing invisible rides along with an emoji (tag characters spelling words, zero-width non-joiners, a
 *  joiner with no picture after it). */
function pictureOnly(grapheme: string): string {
  if (FLAG_TAGS.test(grapheme)) return grapheme;
  const points = [...grapheme];
  return points.map((point, at) => {
    if (!UNSHOWN.test(point)) return point;
    if (point === "\u{200D}") {
      let before = at - 1;
      while (before >= 0 && (points[before] === "\u{FE0F}" || SKIN_TONE.test(points[before]!))) before--;
      if (before >= 0 && EMOJI.test(points[before]!) && EMOJI.test(points[at + 1] ?? "")) return point;
    }
    return " ";
  }).join("");
}
/** Text from elsewhere (an account's advice or network name, a runner's diagnostic or pane label) as one line a person can read:
 *  terminal sequences removed, control, format and line-separator characters made spaces, and whitespace folded. An emoji stays
 *  one picture (its joiners, skin tone, variation selector, a subdivision flag's tags) and carries nothing else invisible
 *  (pictureOnly). Bidi and other control characters always break a grapheme, so none can hide inside one.
 *  The CLI prints network names by this rule too (packages/cli/src/commands/network.ts plainLine, without the emoji rule); a change to
 *  one belongs in the other. */
export function displayLine(text: string): string {
  let line = "";
  for (const { segment } of GRAPHEMES.segment(stripVTControlCharacters(text))) line += EMOJI.test(segment) ? pictureOnly(segment) : segment.replace(UNSHOWN_ALL, " ");
  return line.replace(/\s+/g, " ").trim();
}

/** displayLine, cut to `max` UTF-16 units and never inside a surrogate pair, so it never ends in half an emoji. */
export function displayText(text: string, max = DISPLAY_TEXT_MAX): string {
  const line = displayLine(text);
  return line.length > max ? sliceWhole(line, max) : line;
}
