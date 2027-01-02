// A network agent's own actions on its page in the Studio a network serves (network-actions.mjs): only what the host lists in row.actions.
// The head opens its chat; About names it (Rename, or "set on its computer"), says what it's for, keeps its chat's link, and holds Disconnect,
// Remove and "This is an older chat", each confirming in place. A press posts the host's path and reads the roster again before saying more.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { canDo, chatUrlOf, shownOf, doneWords, afterReread, rowFromList, carryNote, takeNote } from "../web/places/agents/network-actions.mjs";
import { NWORDS } from "../web/places/agents/network-words.mjs";

const CODER = { id: "a1", actions: ["remove", "rename", "describe"] };
const SEAT = { id: "a2", actions: ["disconnect", "describe"] };
const CHAT = { id: "a3", actions: ["remove", "rename", "describe", "chat-link", "take-over"], takeOver: [{ name: "Pug chat", id: "x9" }], chatUrl: "https://claude.ai/chat/abc" };

test("About shows only what the host lists, in one order", () => {
  assert.deepEqual(shownOf(CODER), { rows: ["name", "purpose"], buttons: ["remove"] }, "a direct agent: Remove, never Disconnect");
  assert.deepEqual(shownOf(SEAT), { rows: ["name-on-computer", "purpose"], buttons: ["disconnect"] }, "a rig's seat: its name is set on its computer");
  assert.deepEqual(shownOf(CHAT), { rows: ["name", "purpose", "chat"], buttons: ["take-over", "remove"] });
  assert.deepEqual(shownOf({ actions: ["remove"] }), { rows: [], buttons: ["remove"] }, "disconnected: Remove only");
  assert.deepEqual(shownOf({ actions: ["remove"], purpose: "Runs the nightly builds" }), { rows: ["purpose"], buttons: ["remove"] }, "what it's for still shows, without Edit");
  assert.deepEqual(shownOf({ actions: ["take-over"] }), { rows: [], buttons: [] }, "take over needs its choices");
  assert.deepEqual(shownOf({}), { rows: [], buttons: [] }, "an older host sends no actions: nothing");
  assert.equal(canDo({ actions: ["reconnect"] }, "disconnect"), false);
});

test("the chat's link only as an https address", () => {
  assert.equal(chatUrlOf(CHAT), "https://claude.ai/chat/abc");
  const thread = "codex://threads/0b5e2c1a-1111-4222-8333-944455556666";
  assert.equal(chatUrlOf({ chatUrl: thread }), thread, "a Codex thread's own link, as its host stores it");
  assert.equal(chatUrlOf({ chatUrl: "codex://elsewhere/x" }), "", "but no other codex: address");
  for (const bad of ["javascript:alert(1)", "http://claude.ai/x", "https://a b", "", null]) assert.equal(chatUrlOf({ chatUrl: bad }), "", String(bad));
});

test("what a press answered, in the kit's words; a refusal says the host's why, or the kit's", () => {
  assert.equal(doneWords("disconnect", { ok: true, state: "disconnected" }, "coder"), "coder is disconnected.");
  assert.equal(doneWords("disconnect", { ok: true, state: "disconnecting" }, "coder"), NWORDS.done.disconnecting("coder"));
  assert.equal(doneWords("disconnect", { ok: true, state: "removed" }, "Pug chat"), "Pug chat is removed.", "a chat's Disconnect is its removal");
  assert.equal(doneWords("remove", { ok: true, state: "removing" }, "coder"), NWORDS.done.removing("coder"));
  assert.equal(doneWords("take-over", { ok: true, name: "Pug chat" }, "New chat"), "This chat is now Pug chat.");
  assert.equal(doneWords("rename", { ok: true }, "x"), "Saved."); assert.equal(doneWords("rename", { ok: true, pending: true }, "x"), NWORDS.done.savedPending);
  assert.equal(doneWords("remove", { ok: false, why: "Disconnect it first." }, "x"), "Disconnect it first.");
  assert.equal(doneWords("remove", null, "x"), "That didn't go through. Try again in a moment.");
});

test("the page: the chat in the head, the actions in About; each press posts the host's path and re-reads the roster", () => {
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  const page = src.slice(src.indexOf("async function networkAgent("));
  assert.match(page, /reconnectTpl\("head", canReconnect\(a\)\)\}<span data-net-chat-slot><\/span>/, "beside Reconnect in the head's actions");
  // About's re-read after a press waits out a read already in flight, as Reconnect's does, so it reads what the press changed.
  assert.match(page, /reread: async \(\) => \{[\s\S]{0,260}if \(shared\?\.flight\) await shared\.flight\.catch\(\(\) => \{\}\);/);
  assert.match(page, /drawNetActions\(manage, a, ctx, signal, \{ nameOf: netName, network: networkName, reread:/, "About's actions");
  assert.match(page, /shared\.at = 0;\s*await followRoster\(\)/, "re-read now, not from the 15 s cache");
  const mod = fs.readFileSync(new URL("../web/places/agents/network-actions.mjs", import.meta.url), "utf8");
  assert.match(mod, /ctx\.api\(`\/api\/studio\/network\/\$\{encodeURIComponent\(row\.id\)\}\/\$\{verb\}`, \{ method: "POST", body \}\)/);
  assert.match(mod, /act\("rename", \{ purpose: field\("describe"\) \}\)/, "What it's for goes through Rename's path, purpose only");
  assert.match(mod, /const now = await reread\(\)/, "the roster after every press");
  for (const k of ["disconnect", "remove", "take-over"]) assert.match(mod, new RegExp(`role="alertdialog" aria-labelledby="nq" data-confirm="${k}"`), `${k} confirms in place`);
  assert.doesNotMatch(mod, /connectionId|connection_id/, "never a connection id");
});

test("the kit's words for the confirms say what stops and what stays", () => {
  assert.equal(NWORDS.disconnectTitle("coder"), "Disconnect coder?");
  assert.equal(NWORDS.disconnectBody("Lab box", "Maya's team"), "It stays on Lab box, off Maya's team until you connect it again.");
  assert.equal(NWORDS.removeBody, "Its open requests close as not answered. Its finished work keeps its name. To come back, it joins again as a new agent.");
  assert.equal(NWORDS.namedOnComputer("Lab box"), "Rename it on Lab box.");
  assert.equal(NWORDS.removeTitle("coder", "Maya's team"), "Remove coder from Maya's team?");
  assert.equal(NWORDS.takeOverBody("Pug chat", "New chat"), "This chat takes over Pug chat: its name, its requests and its history. The name New chat goes.");
  assert.equal(NWORDS.takeOverGo("Pug chat"), "Take over Pug chat"); assert.equal(NWORDS.takeOverTitle, "Which agent was it?");
  assert.equal(NWORDS.openChat, "Open its chat ↗");
});

test("a network agent's card says what it's for, through the machine agents' whatFor", async () => {
  const src = fs.readFileSync(new URL("../web/places/agents/locations.mjs", import.meta.url), "utf8");
  assert.match(src, /typeof a\.purpose === "string" && a\.purpose \? \{ whatFor: a\.purpose \} : \{\}/);
});

test("after a press, a read that failed keeps the actions and says it couldn't check; only a row no longer listed loses them", () => {
  const row = { id: "a1", actions: ["remove"], name: "coder" };
  assert.deepEqual(afterReread(row, { id: "a1", actions: ["rename"], name: "builder" }), { row: { id: "a1", actions: ["rename"], name: "builder" }, note: "" }, "the fresh row");
  assert.deepEqual(afterReread(row, null), { row: { ...row, actions: [] }, note: "" }, "not listed any more: nothing left to do here");
  assert.deepEqual(afterReread(row, undefined), { row, note: NWORDS.couldNotCheck }, "couldn't read: the actions stay, and it says so");
});

test("after a rename or a disconnect the page follows the roster: its name everywhere, Reconnect when it's held, the head's chat link from the row alone", () => {
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  const page = src.slice(src.indexOf("async function networkAgent("));
  assert.match(page, /reconnectTpl\("head", canReconnect\(a\)\)/, "Reconnect is always in the head, hidden until the roster offers it");
  assert.match(page, /reconnectTpl\("composer", canReconnect\(a\)\)/, "and under the box");
  assert.doesNotMatch(page, /\$\{back \|\| canReconnect\(a\) \? html`<div class="v2a-actions">/, "the head's actions area doesn't depend on the back link or Reconnect");
  assert.match(page, /const nameEl = el\.querySelector\("\.v2a-name"\); if \(nameEl\) nameEl\.textContent = netName\(now\);/, "its name in the head follows a rename");
  assert.match(page, /nameOf: netName,/, "About's actions name it from the row they read");
  const mod = fs.readFileSync(new URL("../web/places/agents/network-actions.mjs", import.meta.url), "utf8");
  assert.match(mod, /const name = \(\) => nameOf\(row\)/, "every word that names it reads the current row");
  assert.match(mod, /if \(!chatUrlOf\(\{ chatUrl: value \}\)\)/, "a chat link that isn't https is refused before it's posted, by the display's own rule");
  assert.match(page, /const crumb = el\.querySelector\("\[data-crumb-agent\]"\); if \(crumb\) crumb\.textContent = netName\(now\);/, "the breadcrumb follows a rename");
  assert.match(page, /const note = el\.querySelector\("\[data-about-note\]"\); if \(note\) note\.textContent = AWORDS\.aboutNote\(netName\(now\)\);/, "and About's note line");
});

test("after a press, a roster the hub couldn't give (stale: the last good read) says nothing about this agent: the page says it couldn't check", () => {
  const row = { id: "a1", name: "builder" };
  // What Studio's roster answers when the hub can't be read: HTTP 200 with the last good read, marked stale.
  assert.equal(rowFromList({ why: "The network can't be reached right now.", stale: true, asOf: "2026-12-28T02:40:00.000Z", agents: [{ id: "a1", name: "coder" }] }, "a1"), undefined);
  assert.equal(rowFromList({ ok: false, why: "x" }, "a1"), undefined);
  assert.equal(rowFromList({ why: "x", agents: [] }, "a1"), undefined, "a refusal with a why");
  assert.equal(rowFromList(null, "a1"), undefined);
  assert.equal(rowFromList({ agents: [{ id: "b2" }] }, "a1"), null, "read, and not listed any more");
  assert.deepEqual(rowFromList({ agents: [row] }, "a1"), row);
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.match(src, /return rowFromList\(l, id\);/, "the page's re-read uses it");
});

test("after an action the rest of the page follows too: the head's chat link, the sidebar, and take over's words on the page it opens", () => {
  carryNote("old-1", "This chat is now Pug chat.");
  assert.equal(takeNote("old-1"), "This chat is now Pug chat.", "shown on the old agent's page");
  assert.equal(takeNote("old-1"), "", "once");
  carryNote("", "x"); carryNote("y", ""); assert.equal(takeNote("y"), "");
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  const page = src.slice(src.indexOf("async function networkAgent("));
  assert.match(page, /if \(chatSlot\) render\(chatHeadTpl\(now, netName\(now\)\), chatSlot\);/, "Open its chat follows an Add or Change");
  assert.match(page, /<span data-net-chat-slot><\/span>/, "the head's slot starts empty, so a render replaces its link rather than adding a second");
  assert.match(page, /if \(cs\) render\(chatHeadTpl\(a, name\), cs\);/, "and is filled after the head draws");
  assert.match(page, /const l = await networkList\(ctx\)\.catch\(\(\) => null\);\s*noteNetworkRead\(ctx, l\);/, "the sidebar and the wall follow a rename, from the same fresh read");
  const mod = fs.readFileSync(new URL("../web/places/agents/network-actions.mjs", import.meta.url), "utf8");
  assert.match(mod, /carryNote\(pick, said\); ctx\.go\?\.\(/, "take over keeps its words for the page it opens");
  assert.match(mod, /said = takeNote\(String\(a\?\.id \?\? ""\)\)/, "and that page shows them");
});

test("About's re-read after an action waits out a roster read already in flight before it drops the cache, as Reconnect's does", () => {
  // A read begun before the action would otherwise be rejoined, cached again for its age and pushed into the sidebar (noteNetworkRead) as
  // if it were after the action.
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  const reread = src.slice(src.indexOf("reread: async () => {"), src.indexOf("return rowFromList(l, id);"));
  assert.ok(reread.length > 0, "About's re-read is there");
  assert.match(reread, /if \(shared\?\.flight\) await shared\.flight\.catch\(\(\) => \{\}\);[\s\S]{0,80}if \(shared\) shared\.at = 0;/, "the wait comes before the drop");
  assert.ok(reread.indexOf("shared.flight") < reread.indexOf("shared.at = 0"), "never the drop first");
});
