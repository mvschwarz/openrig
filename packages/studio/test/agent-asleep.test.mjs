// An agent asleep: a seat Core stopped while idle, which new
// work wakes (Core's standbyStopped), reads "Asleep · wakes for new work" on the Agents tab, never Offline; a wake under way reads "Waking…",
// and only a failed wake is a problem. Core's own fields only (kit agent-state.mjs): a person's stop, an exit or an unknown state stays as before.
import test from "node:test";
import assert from "node:assert/strict";
import { aboutOf } from "../server/host.mjs";
import { agentOf } from "../server/places/machines.mjs";
import { rowOf, stateLine } from "../web/places/agents/everything.mjs";
import { seatSleepOf } from "../web/kit/agent-state.mjs";
import { stateOf, buildModel, needsLook, quietOffline, inFilter } from "../web/places/agents/locations.mjs";
import { headState } from "../web/places/agents/agent-page.mjs";

const reaped = { canonicalSessionName: "helper@team", logicalId: "dev.helper", rigName: "team", runtime: "claude-code", sessionStatus: "exited", intentionallyStopped: true, standbyStopped: true, lastWokeAt: "2026-12-27T16:00:00.000Z" };
const stopped = { ...reaped, standbyStopped: undefined };
const local = (node, state = "exited") => ({ id: node.canonicalSessionName, seat: node.canonicalSessionName, name: "helper", rig: "team", pod: "dev", app: "claude-code", state, about: aboutOf(node) });
const where = { machine: "", machineId: null, asks: new Map() };

test("Core's idle stop reaches the page as asleep, from this machine's nodes and from a paired machine's", () => {
  assert.equal(aboutOf(reaped).sleep?.state, "asleep");
  assert.equal(aboutOf(reaped).sleep?.lastWokeAt, "2026-12-27T16:00:00.000Z");
  assert.equal(agentOf(reaped, "m1")?.sleep?.state, "asleep");
  // A person's stop, a running seat, no node: no sleep at all.
  for (const n of [stopped, { ...reaped, sessionStatus: "running", intentionallyStopped: false }, null]) {
    assert.equal(aboutOf(n).sleep, undefined, JSON.stringify(n));
    if (n) assert.equal(agentOf(n, "m1")?.sleep, undefined);
  }
  assert.equal(aboutOf({ ...stopped, lifecycleState: "waking" }).sleep?.state, "waking");
});

test("the Agents tab: asleep is its own state with its own dot, in the Asleep chip, never Offline and never a problem", () => {
  const r = rowOf(local(reaped), where);
  assert.equal(r.kind, "asleep");
  assert.equal(r.needsMe, false);
  assert.equal(stateLine(r), "Asleep · wakes for new work");
  const st = stateOf({ kind: r.kind, last: r.last, sleep: r.sleep });
  assert.deepEqual([st.kind, st.cls, st.words], ["asleep", "asleep", "Asleep · wakes for new work"]);
  assert.equal(st.detail, undefined, "last woke goes on the agent's own page, not the card");
  const m = buildModel({ hereName: "Bench", agents: [local(reaped)] });
  const row = m.rows.find((x) => x.id === "helper@team");
  assert.deepEqual([row?.kind, row?.cls, row?.words], ["asleep", "asleep", "Asleep · wakes for new work"]);
  assert.equal(inFilter(row, "asleep"), true); assert.equal(inFilter(row, "offline"), false);
  assert.equal(needsLook(row), false); assert.equal(quietOffline(row), false);
  // The agent's own page: the same state, and when it last woke.
  const h = headState(local(reaped), null, Date.parse("2026-12-27T18:00:00Z"));
  assert.equal(h.words, "Asleep · wakes for new work");
  assert.equal(h.detail, "Asleep · wakes for new work · Last woke 2 h ago", "beside the state, never in its place (CodeRabbit on #5747)");
});

test("a person's stop reads Stopped; a wake under way reads Waking…; waiting for room is asleep; a failed wake is Stuck and needs a look", () => {
  assert.equal(rowOf(local(stopped), where).kind, "stopped", "a person's stop is Stopped (#5463's words), never asleep");
  const waking = rowOf(local({ ...reaped, lifecycleState: "waking" }), where);
  assert.equal(stateLine(waking), "Waking…");
  assert.deepEqual(((s) => [s.kind, s.cls])(stateOf({ kind: waking.kind, sleep: waking.sleep })), ["asleep", "waking"]);
  const room = rowOf(local({ ...reaped, lifecycleState: "waiting_for_capacity" }), where);
  assert.equal(stateLine(room), "Asleep · waiting for room on this machine");
  const failed = buildModel({ hereName: "Bench", agents: [local({ ...reaped, lifecycleState: "wake_failed", lifecycleReason: "resume failed" })] }).rows[0];
  assert.deepEqual([failed.words, failed.cls, failed.stuck], ["Didn't wake", "stuck", true]);
  assert.equal(inFilter(failed, "stuck"), true); assert.equal(needsLook(failed), true);
  // Running again: whatever the last session's flag said, Core's own state rules.
  assert.notEqual(rowOf(local({ ...reaped, sessionStatus: "running", intentionallyStopped: false }, "running"), where).kind, "asleep");
});

// CodeRabbit on #5747: the header and About draw `detail || words`, so when it last woke goes beside the state, never in its place.
test("on the agent's own page, when it last woke goes beside its state, never in its place", () => {
  const now = Date.parse("2026-12-29T12:00:00.000Z"), lastWokeAt = "2026-12-29T11:00:00.000Z";
  for (const [state, words] of [["asleep", /^Asleep/], ["wake_failed", /^Didn't wake/]]) {
    const s = stateOf({ kind: "exited", sleep: { state, reason: null, lastWokeAt, wakeStartedAt: null }, page: true }, now);
    assert.match(s.detail ?? s.words, words, `${state}: the state stays`); assert.match(s.detail ?? "", /1 h ago/, `${state}: and when it last woke`);
  }
});

test("Core's wake fields (wakeState, wakeReason beside standbyStopped) are read: a failed wake is Stuck, never plain asleep", () => {
  const failed = seatSleepOf({ standbyStopped: true, wakeState: "wake_failed", wakeReason: "the runtime didn't start", lastWokeAt: "2027-01-01T10:00:00Z" });
  assert.deepEqual([failed?.state, failed?.reason], ["wake_failed", "the runtime didn't start"], "Core's own field names (standby-send.ts SeatWake)");
  assert.equal(seatSleepOf({ standbyStopped: true, wakeState: "waking", wakeStartedAt: "2027-01-01T10:01:00Z" })?.state, "waking");
  assert.equal(seatSleepOf({ standbyStopped: true, wakeState: "waiting_for_capacity" })?.state, "waiting_for_capacity");
  assert.equal(seatSleepOf({ standbyStopped: true })?.state, "asleep", "no wake under way: asleep");
  const row = rowOf(local({ ...reaped, wakeState: "wake_failed" }), where);
  assert.equal(row.kind, "wake_failed"); assert.equal(row.stuck, true, "a failed wake needs a look");
});
