// Text size for an agent's terminal (web/places/agents/term-size.mjs): the step this browser keeps, and what it does to the font.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SIZE_WORDS, SIZE_KEY, SIZE_MIN, SIZE_MAX, textStep, nextStep, stepFont, fitFontFor } from "../web/places/agents/term-size.mjs";
import { FONT_MIN, FONT_MAX } from "../web/places/agents/term-fit.mjs";

const store = (v) => ({ get: (k, d) => (k === SIZE_KEY && v !== undefined ? v : d) });

test("the kept step is a whole number inside its range, 0 when unset or unreadable", () => {
  assert.equal(textStep(store(undefined)), 0);
  assert.equal(textStep(store(2)), 2);
  assert.equal(textStep(store("3")), 3);
  assert.equal(textStep(store(99)), SIZE_MAX);
  assert.equal(textStep(store(-99)), SIZE_MIN);
  assert.equal(textStep(store("big")), 0);
  assert.equal(textStep(null), 0);
});

test("Smaller and Larger move one step and stop at the ends", () => {
  assert.equal(nextStep(0, 1), 1);
  assert.equal(nextStep(0, -1), -1);
  assert.equal(nextStep(SIZE_MAX, 1), SIZE_MAX);
  assert.equal(nextStep(SIZE_MIN, -1), SIZE_MIN);
});

test("in Watch the step moves the drawn font, never below the floor; in Type it moves the font the fit is sized for", () => {
  assert.equal(stepFont(14, 2), 16);
  assert.equal(stepFont(FONT_MIN, -3), FONT_MIN);
  assert.equal(stepFont(FONT_MAX, SIZE_MAX), FONT_MAX + SIZE_MAX, "larger than the fit is the person's choice");
  assert.equal(fitFontFor(13, 2), 15);
  assert.equal(fitFontFor(13, -3), 10);
  assert.equal(fitFontFor(FONT_MAX, 4), FONT_MAX);
});

test("the words, and the Terminal tab draws Aa and sizes by the step", () => {
  assert.equal(SIZE_WORDS.button, "Aa");
  assert.equal(SIZE_WORDS.label, "Text size");
  assert.equal(SIZE_WORDS.smaller, "Smaller text");
  assert.equal(SIZE_WORDS.larger, "Larger text");
  assert.equal(SIZE_WORDS.note("Ada"), "Larger text gives Ada's terminal fewer columns, so its lines wrap sooner.");
  const page = readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.match(page, /data-tsize/);
  assert.match(page, /fitFontFor\(fitFont\(\), step\)/);
  assert.match(page, /stepFont\(f\.font, step\)/);
});
