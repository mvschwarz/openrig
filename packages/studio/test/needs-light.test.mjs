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

test("Needs you keeps its poll as the floor while Live's stream is up: events only bring a read sooner, at most every 5 s", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../web/places/needs/index.mjs", import.meta.url), "utf8");
  const { NEEDS_EVENT_MIN_MS } = await import("../web/places/needs/index.mjs");
  assert.equal(NEEDS_EVENT_MIN_MS, 5_000);
  // Its read holds the asks on the person's other machines and the working count, which this machine's stream never carries.
  assert.doesNotMatch(src, /if \(liveUp\) return/, "the poll isn't switched off while the stream is up");
  assert.doesNotMatch(src, /status === "up"\) \{ liveUp = true; clearTimeout\(pollTimer\)/, "'up' doesn't cancel the poll");
  assert.match(src, /Math\.max\(ms, NEEDS_EVENT_MIN_MS - \(Date\.now\(\) - lastRead\)\)/, "an event's read waits at least NEEDS_EVENT_MIN_MS after the last read");
});

test("only events that can change Needs you bring its read sooner: a person's ask or answer, not agents' traffic", async () => {
  const { movesNeeds } = await import("../web/places/needs/index.mjs");
  assert.equal(movesNeeds({ type: "queue.created", destinationSession: "rosa@external" }), true);
  assert.equal(movesNeeds({ type: "queue.created", destinationSession: "human-rosa@kernel" }), true, "a named human seat, as Core reads one");
  assert.equal(movesNeeds({ type: "queue.created", destinationSession: "human@host" }), true);
  assert.equal(movesNeeds({ type: "queue.created", destinationSession: "humane-bot@orders" }), false, "an agent whose name starts with human isn't a person");
  assert.equal(movesNeeds({ type: "queue.answer_recorded", qitemId: "q" }), true);
  assert.equal(movesNeeds({ type: "queue.handed_off", toSession: "human@kernel" }), true);
  assert.equal(movesNeeds({ type: "queue.created", destinationSession: "maker@ops" }), false);
  assert.equal(movesNeeds({ type: "queue.updated", qitemId: "q", fromState: "in-progress", toState: "in-progress" }), false, "a note or tag-add waits for the poll");
});
