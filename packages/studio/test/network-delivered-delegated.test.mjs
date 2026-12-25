// From the hub: an agent behind a rig's connector (roster app 'openrig') is claimed by that
// connector before the seat starts, so Studio says "Delivered to <agent>'s rig", never "Claimed". A native app agent's claim is its own.
// The vague "Handed on" becomes "Delegated"; precise 'handed off' wording stays.
import test from "node:test";
import assert from "node:assert/strict";
import { sentStatus, workState, bridgedApp } from "../web/places/agents/index.mjs";
import { netStatus } from "../web/places/agents/wall.mjs";
import { STATE_WORDS } from "../server/places/lib/items.mjs";

const at = "2026-12-05T07:00:00Z";
test("a rig's seat (app 'openrig'): its connector's claim reads Delivered to its rig, never Claimed", () => {
  assert.equal(bridgedApp("openrig"), true);
  assert.equal(bridgedApp("claude-code"), false);
  assert.match(sentStatus({ state: "in-progress", claimedAt: at }, "build-lead", "openrig"), /^Delivered to build-lead's rig · \S/);
  assert.equal(sentStatus({ state: "in-progress" }, "build-lead", "openrig"), "Delivered to build-lead's rig");
  assert.equal(workState({ state: "in-progress", claimedAt: at }, "openrig"), "Delivered");
  assert.doesNotMatch(sentStatus({ state: "in-progress", claimedAt: at }, "build-lead", "openrig"), /Claimed/);
});

test("a native app agent claims for itself: Claimed by <agent>", () => {
  assert.match(sentStatus({ state: "in-progress", claimedAt: at }, "sam-claude", "claude"), /^Claimed by sam-claude · \S/);
  assert.equal(workState({ state: "in-progress" }, "chatgpt"), "Claimed");
  assert.equal(workState({ state: "in-progress" }), "Claimed", "no app recorded: as before");
});

test("a passed-on request reads Delegated (either of Core's shapes), never 'Handed on'", () => {
  for (const q of [{ state: "handed-off" }, { state: "done", closureReason: "handed_off_to", claimedAt: at }]) {
    assert.equal(sentStatus(q, "build-lead", "openrig"), "Delegated to another agent");
    assert.equal(workState(q), "Delegated");
  }
  assert.equal(workState({ state: "done" }), "Done", "a plain done stays Done");
  assert.equal(STATE_WORDS["handed-off"], "Delegated");
  for (const w of Object.values(STATE_WORDS)) assert.doesNotMatch(String(w), /Handed on/);
});

test("the agent wall uses the tile's app the same way", () => {
  const now = Date.parse("2026-12-05T07:05:00Z");
  assert.match(netStatus({ name: "build-lead", app: "openrig" }, [{ direction: "sent", state: "in-progress", claimedAt: at, at }], now), /^Delivered to build-lead's rig/);
  assert.match(netStatus({ name: "sam", app: "claude" }, [{ direction: "sent", state: "in-progress", claimedAt: at, at }], now), /^Claimed by sam/);
});
