// Keep Studio light on the daemon : the in-card thread backs off and Needs you slows when idle.
import test from "node:test";
import assert from "node:assert/strict";
import { threadDelay, needsPollMs, NEEDS_POLL_MS, NEEDS_IDLE_POLL_MS, NEEDS_IDLE_MS } from "../web/places/needs/index.mjs";

test("the thread reads every 4 s for its first minute, then every 10 s, then every 20 s", () => {
  const t0 = 1_000_000;
  assert.equal(threadDelay({ since: t0 }, t0 + 5_000), 4000);
  assert.equal(threadDelay({ since: t0 }, t0 + 59_000), 4000);
  assert.equal(threadDelay({ since: t0 }, t0 + 90_000), 10_000);
  assert.equal(threadDelay({ since: t0 }, t0 + 200_000), 20_000);
  assert.equal(threadDelay(null, t0), 4000, "no thread state yet: the first cadence");
});

test("Needs you refreshes every 10 s in use, every 30 s after 3 idle minutes", () => {
  assert.equal(needsPollMs(0), NEEDS_POLL_MS); assert.equal(NEEDS_POLL_MS, 10_000);
  assert.equal(needsPollMs(NEEDS_IDLE_MS - 1), NEEDS_POLL_MS);
  assert.equal(needsPollMs(NEEDS_IDLE_MS), NEEDS_IDLE_POLL_MS); assert.equal(NEEDS_IDLE_POLL_MS, 30_000);
});
