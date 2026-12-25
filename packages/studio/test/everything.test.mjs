// Everything at scale (web/places/agents/everything.mjs): a row's kind and words come from Core's own reports only.
import test from "node:test";
import assert from "node:assert/strict";
import { rowOf, stateLine, inFilter, EWORDS } from "../web/places/agents/everything.mjs";

const where = { machine: "This machine", machineId: null, asks: new Map() };

test("an activity Core doesn't know is 'Not known', never counted or worded as Idle", () => {
  for (const activity of [null, undefined, "unknown"]) {
    const r = rowOf({ id: "a@team", name: "a", state: "running", about: { activity } }, where);
    assert.equal(r.kind, "unknown", String(activity));
    // Say what Core does know: up (running) but activity unknown is 'Running', the agent page chip's word.
    assert.equal(stateLine(r), EWORDS.running);
    assert.equal(inFilter(r, "idle"), false, "not under Idle");
    assert.equal(inFilter(r, "working"), false, "nor Working now");
    assert.equal(inFilter(r, "all"), true);
  }
  // Core knows nothing about it at all (no session state either): 'Not known'.
  assert.equal(stateLine(rowOf({ id: "z@team", name: "z", about: {} }, where)), EWORDS.notKnown);
  const idle = rowOf({ id: "b@team", name: "b", state: "running", about: { activity: "idle" } }, where);
  assert.equal(idle.kind, "idle"); assert.equal(inFilter(idle, "idle"), true);
  assert.equal(rowOf({ id: "c@team", name: "c", state: "running", about: { activity: "working" } }, where).kind, "working");
  assert.equal(rowOf({ id: "d@team", name: "d", state: "running", about: { activity: "needs-input" } }, where).kind, "prompt");
  assert.equal(rowOf({ id: "e@team", name: "e", state: "exited", about: { activity: null } }, where).kind, "stopped", "an exited session is stopped, not 'not known'");
  const asks = new Map([["f@team", new Date().toISOString()]]);
  assert.equal(rowOf({ id: "f@team", name: "f", state: "running", about: { activity: null } }, { ...where, asks }).kind, "asked", "an open ask still shows");
});

// Claude Code's 'Not logged in · Please run /login' stayed on 'Now:' after the buyer signed in.
test("sayOf: Claude Code's whole not-signed-in banner reads as waiting for the sign-in, and nothing else does", async () => {
  const { sayOf } = await import("../web/places/agents/everything.mjs");
  assert.equal(sayOf("Not logged in · Please run /login"), EWORDS.signinWait);
  assert.equal(sayOf("  Not logged in · Please run /login.\n"), EWORDS.signinWait, "trailing dot and blank lines");
  assert.equal(sayOf("I'm not logged in, so please run /login for me"), "I'm not logged in, so please run /login for me", "a reply that only mentions it is shown as said");
  assert.equal(sayOf("Not logged in · Please run /login and then retry"), "Not logged in · Please run /login and then retry", "not the whole line");
  assert.equal(sayOf("**Done.** All tests pass"), "Done. All tests pass", "ordinary lines unchanged");
});

// One name per thing (one Studio shell): a machine by its name; two unnamed machines stay two groups; this
// Studio's own machine by its name, "This machine" only when it has none.
test("machines group by id, not name: two 'Unnamed machine's are two groups; each group is named by its machine", async () => {
  const { groupsOf } = await import("../web/places/agents/everything.mjs");
  const { hereName } = await import("../web/places/agents/machines.mjs");
  const at = (machine, machineId) => ({ machine, machineId, asks: new Map() });
  const idle = (id) => ({ id, name: id.split("@")[0], rig: id.split("@")[1], state: "running", about: { activity: "idle" } });
  const rows = [rowOf(idle("a@team"), at("Research team", null)), rowOf(idle("b@lab"), at("Unnamed machine", "host-a1b2c3")), rowOf(idle("c@lab"), at("Unnamed machine", "hosted-9"))];
  const g = groupsOf(rows, "machine");
  assert.deepEqual(g.map((x) => [x.key, x.name]), [["machine:", "Research team"], ["machine:host-a1b2c3", "Unnamed machine"], ["machine:hosted-9", "Unnamed machine"]]);
  assert.match(groupsOf(rows, "rig").find((x) => x.name === "lab").meta, /2 machines|on 2/, "a rig across two unnamed machines counts two");
  assert.equal(hereName({ workspace: "Research team" }), "Research team");
  assert.equal(hereName({ workspace: "  " }), "This machine", "no name: This machine");
  assert.equal(hereName({}), "This machine");
});

// Everything's table is the Agents page's Table (views.mjs). At phone width it keeps the agent and its state and
// leaves out the location, the pod and the line, so it's never a table cut off at the side.
test("at phone width the Agents Table keeps the agent and its state, never a table cut off at the side", async () => {
  const fs = await import("node:fs");
  const css = fs.readFileSync(new URL("../web/shell/studio.css", import.meta.url), "utf8");
  assert.ok(css.includes("openrig-shell[narrow] .v2-table :is(.v2-where,.v2-doing,.v2-pod){display:none}"));
});
