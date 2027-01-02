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
  assert.match(page, /\$\{reconnectTpl\("head", canReconnect\(a\)\)\}/, "in the head's actions, drawn hidden until the roster offers it");
  assert.match(page, /<span class="sub">\$\{reconnectTpl\("composer", canReconnect\(a\)\)\}<\/span>/, "under the box, likewise");
  assert.match(page, /ctx\.api\(`\/api\/studio\/network\/\$\{encodeURIComponent\(id\)\}\/reconnect`, \{ method: "POST", body: \{\} \}\)/);
  assert.match(page, /shared\.at = 0;[\s\S]{0,80}await followRoster\(\)/, "the roster is read again now, not from the 15 s cache");
  assert.match(page, /b\.hidden = !canReconnect\(now\)/, "the buttons follow the roster");
  assert.doesNotMatch(page.slice(page.indexOf("const pressReconnect"), page.indexOf("const reconnectTpl")), /connected"|Connected/, "never says connected before the roster does");
});

test("another member's agent: the words say who runs the command; no address: no command, just when it comes back", () => {
  assert.equal(NWORDS.bringBack("fern-builder", "Rowan"), "To bring fern-builder back with its history, Rowan pastes this to their rig's agent:");
  assert.equal(rigSeatOf(""), ""); assert.equal(rigSeatOf(undefined), "");
  assert.equal(NWORDS.comesBack("fern-builder"), "fern-builder comes back with its history the next time its computer connects to the network.");
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  const press = src.slice(src.indexOf("const pressReconnect"), src.indexOf("const reconnectTpl"));
  const say = src.slice(src.indexOf("const sayBack"), src.indexOf("const pressReconnect"));
  assert.match(say, /row\.owner\?\.role === "member"/, "the owner's name only for another member's agent");
  assert.match(say, /seat \? html`<span>\$\{NWORDS\.bringBack\(shown, owner\)\}/, "the paste only with an address to name");
  assert.match(say, /: html`\$\{NWORDS\.comesBack\(shown\)\}`/);
  assert.match(say, /for \(const said of el\.querySelectorAll\("\[data-net-reconnect-said\]"\)\)/, "the answer beside each button");
  assert.match(press, /for \(const said of saids\)/, "a failed press's answer beside each button too");
  const page = src.slice(src.indexOf("async function networkAgent("));
  assert.equal((page.match(/ data-net-reconnect-said hidden>/g) ?? []).length, 2, "two slots: the head's and the box's");
});

test("Reconnect: the buttons are always there, the answer uses the roster's latest row, and a fresh read follows the press", () => {
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  const press = src.slice(src.indexOf("const pressReconnect"), src.indexOf("const reconnectTpl"));
  const tpl = src.slice(src.indexOf("const reconnectTpl"), src.indexOf("const reconnectTpl") + 300);
  const follow = src.slice(src.indexOf("const followRoster = async"), src.indexOf("let headTimer"));
  // A page opened before the roster offers Reconnect still has both buttons, so a later roster read can show them.
  assert.match(tpl, /\?hidden=\$\{!offered\}/, "drawn hidden, never left out");
  // The paste names the agent's address and owner as the roster has them once the press is answered (renamed while the page was open, or
  // while the press was pending: CodeRabbit 12-28 20:59Z): read after the POST's await, never before it.
  assert.match(follow, /current = now;/, "the latest row is kept");
  const afterPost = press.slice(press.indexOf("await ctx.api("));
  assert.match(afterPost, /backSaid = true; sayBack\(current \?\? pressed\);/, "the row after the POST settles");
  const say = src.slice(src.indexOf("const sayBack"), src.indexOf("const pressReconnect"));
  assert.match(say, /rigSeatOf\(row\.address\)/); assert.match(say, /row\.owner\?\.role === "member"/);
  assert.match(say, /shown = netName\(row\)/, "and its name: the paste's label follows a rename, like the command");
  // CodeRabbit 12-29 19:26Z (KKnPZ): a rename AFTER a successful press redraws the words at the new address, from the roster's latest row;
  // a failed press leaves no such words to redraw.
  assert.match(follow, /current = now;[\s\S]{0,200}if \(backSaid\) sayBack\(now\);/, "a later roster read redraws the words it said");
  assert.match(press, /backSaid = false;\s*for \(const said of saids\)[^\n]*reconnectFailed/, "a failed press's words aren't redrawn as the way back");
  assert.doesNotMatch(press.slice(0, press.indexOf("await ctx.api(")), /rigSeatOf\(|netName\(/, "nothing named from the row before the POST");
  assert.doesNotMatch(press, /NWORDS\.(bringBack|bringBackPaste|comesBack)\(name\b/, "never the name the page opened with");
  assert.doesNotMatch(press, /rigSeatOf\(a\.address\)|a\.owner\?\.role/, "never the row the page opened with");
  // After a success the buttons are ready again (the roster alone hides or shows them), so a second hold in the same visit offers Reconnect.
  assert.match(press, /if \(r\?\.ok === true\) \{[\s\S]{0,1200}b\.disabled = false; b\.textContent = NWORDS\.reconnect; b\.hidden = true;/);
  // The re-read starts after the press: a read already in flight (begun before it) is waited out first, then the cache is dropped. The
  // behaviour itself (the wait, then a new read) is test/browser/network-reconnect.mjs's; this is a secondary guard on its shape.
  assert.match(press, /if \(shared\?\.flight\) await shared\.flight\.catch\(\(\) => \{\}\);[\s\S]{0,60}shared\.at = 0;[\s\S]{0,80}await followRoster\(\)/);
  // A read begun before a successful press never shows the buttons again (CodeRabbit 12-28 20:59Z), and a roster that leaves the agent out
  // hides them, with a press doing nothing.
  assert.match(press, /if \(r\?\.ok === true\) \{\s*reconnectGen \+= 1;/);
  assert.match(follow, /const gen = reconnectGen, joined = netShared\.get\(ctx\.api\)\?\.flight \?\? null;[\s\S]*const fresh = gen === reconnectGen && !\(joined && joined === preFlight\);/);
  // CodeRabbit 12-29 02:01Z: a follow after the press that joins a read begun before it (by another reader) leaves the buttons alone, and a
  // failed press shows them only where the latest row offers Reconnect. The behaviour is test/browser/network-reconnect.mjs's
  // (joinedFlightChecks, failedPressChecks); these are secondary guards on its shape.
  assert.match(press, /reconnectGen \+= 1;[\s\S]{0,400}preFlight = netShared\.get\(ctx\.api\)\?\.flight \?\? null;/);
  assert.match(press, /\} else \{[\s\S]{0,400}b\.hidden = !\(current && canReconnect\(current\)\);/);
  assert.match(follow, /if \(!now\) \{ if \(fresh\) \{ current = null; for \(const b of el\.querySelectorAll\("\[data-net-reconnect\]"\)\) b\.hidden = true; \} return; \}/);
  assert.match(press, /^const pressReconnect = async \(\) => \{\s*\/\/[^\n]*\n\s*if \(!current\) return;/);
});
