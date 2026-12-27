// A network agent the network holds offline (a person on the network disconnected it, so its computer's next connect doesn't bring it back by
// itself): the page says so in Studio's own words, and offers Reconnect where the host says it works (row.actions includes "reconnect"),
// beside the state in the head and under the box. A press lifts the hold through the host, says what to paste on the agent's computer, and
// re-reads the roster; the buttons go once the roster no longer offers it.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { offlineLine, canReconnect, rigSeatOf } from "../web/places/agents/index.mjs";
import { NWORDS } from "../web/places/agents/network-words.mjs";

const HELD = { connection: "disconnected", hold: { by: "owner", at: "2026-12-27T22:40:00.000Z" }, actions: ["reconnect"], unavailable: "the hub's own sentence" };

test("a held agent reads Studio's held words, whatever the hub's sentence; others are as before", () => {
  assert.equal(offlineLine(HELD, "demo-lead"), "demo-lead isn't connected now. Its conversation stays here.");
  assert.equal(offlineLine({ connection: "disconnected", unavailable: "x hasn't been connected since 8:35 AM." }, "x"), "x hasn't been connected since 8:35 AM.");
  assert.equal(offlineLine({ connection: "disconnected" }, "x"), "x isn't connected now. A request waits until it reconnects.");
  assert.equal(offlineLine({ ...HELD, connection: null }, "x"), "", "connected: nothing, held or not");
});

test("Reconnect only where the host offers it, and only while disconnected", () => {
  assert.equal(canReconnect(HELD), true);
  assert.equal(canReconnect({ ...HELD, actions: [] }), false, "held, but the host can't do it here");
  assert.equal(canReconnect({ ...HELD, actions: undefined }), false, "an older host sends no actions");
  assert.equal(canReconnect({ ...HELD, connection: "removed" }), false);
  assert.equal(canReconnect({ ...HELD, connection: null }), false);
});

test("the paste for the agent's computer names its pod-seat@rig, never the host", () => {
  assert.equal(rigSeatOf("fern-builder@garden@box2"), "fern-builder@garden");
  assert.equal(NWORDS.bringBackPaste("fern-builder", rigSeatOf("fern-builder@garden@box2")), "Reconnect fern-builder to my OpenRig network and keep its history. Run on this computer: rig network connect fern-builder@garden");
  assert.equal(NWORDS.bringBack("fern-builder"), "To bring fern-builder back with its history, paste this to your rig's agent:");
  assert.equal(NWORDS.reconnectFailed(""), "Reconnect didn't go through. Try again in a moment.");
  assert.equal(NWORDS.reconnectFailed("Only someone on this network can do that."), "Only someone on this network can do that.");
});

test("the network agent's page: Reconnect in the head and under the box, one press to the host's path, the roster re-read after", () => {
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  const page = src.slice(src.indexOf("async function networkAgent("));
  assert.match(page, /canReconnect\(a\) \? reconnectTpl\("head"\)/, "in the head's actions");
  assert.match(page, /canReconnect\(a\) \? html`<span class="sub">\$\{reconnectTpl\("composer"\)\}<\/span>`/, "under the box");
  assert.match(page, /ctx\.api\(`\/api\/studio\/network\/\$\{encodeURIComponent\(id\)\}\/reconnect`, \{ method: "POST", body: \{\} \}\)/);
  assert.match(page, /shared\.at = 0;[\s\S]{0,80}await followRoster\(\)/, "the roster is read again now, not from the 15 s cache");
  assert.match(page, /b\.hidden = !canReconnect\(now\)/, "the buttons follow the roster");
  assert.doesNotMatch(page.slice(page.indexOf("const pressReconnect"), page.indexOf("const reconnectTpl")), /connected"|Connected/, "never says connected before the roster does");
});
