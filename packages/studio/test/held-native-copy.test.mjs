import test from "node:test";
import assert from "node:assert/strict";
import { echoArrived, echoSlide } from "../web/places/agents/index.mjs";

for (const phase of ["failed", "queueUnknown"]) test(`${phase} conversion keeps its outcome when an identical native message arrives`, () => {
  const retired = { text: "same words", before: 0, phase, noNativeCopy: true };
  const later = { text: "same words", before: 0, phase: "held" };
  const messages = [{ from: "me", text: "same words" }];
  assert.equal(echoArrived(messages, retired), false, "the retired conversion retains its Retry or Work warning");
  assert.equal(echoArrived(messages, later), true, "the later send clears on its one native copy");
  const old = { ...retired, before: 3 };
  assert.equal(echoSlide(messages, old), false, "sliding native history does not rewrite a retired conversion");
  assert.equal(old.before, 3);
});
