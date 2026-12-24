// The tab title's Needs-you prefix and the app-icon badge's shape: one pure mapping, so the title, the tool strip's badge and the
// Needs page can never disagree (the same value feeds all three). The prefix is added to and removed from whatever the page's
// title is — a number or a symbol only, never "you": with nobody chosen, nothing claims the count is the viewer's.
import test from "node:test";
import assert from "node:assert/strict";
import { titleAndIcon, titlePrefixFor, titleSync } from "../web/shell/title.mjs";

test("an exact count prefixes the title and sets the icon to that number", () => {
  assert.deepEqual(titleAndIcon(3, "OpenRig Studio"), { title: "(3) OpenRig Studio", icon: { act: "set", n: 3 } });
  assert.equal(titlePrefixFor(1), "(1) ");
});

test("a confirmed zero or no badge removes the prefix and clears the icon", () => {
  assert.deepEqual(titleAndIcon(null, "(3) OpenRig Studio"), { title: "OpenRig Studio", icon: { act: "clear" } });
  assert.deepEqual(titleAndIcon(0, "OpenRig Studio"), { title: "OpenRig Studio", icon: { act: "clear" } });
  assert.equal(titlePrefixFor(null), "");
});

test("a partial count keeps its plus in the title and gives the icon a plain mark, never the number", () => {
  assert.deepEqual(titleAndIcon("3+", "OpenRig Studio"), { title: "(3+) OpenRig Studio", icon: { act: "set" } });
  assert.equal(titlePrefixFor("12+"), "(12+) ");
});

test("an unknown read shows (?) in the title, never zero, and leaves the icon's last badge as it was", () => {
  assert.deepEqual(titleAndIcon("?", "OpenRig Studio"), { title: "(?) OpenRig Studio", icon: { act: "keep" } });
  assert.equal(titlePrefixFor("?"), "(?) ");
});

test("the prefix rides a non-default title: added to it, removed from it, never replacing it", () => {
  assert.equal(titleAndIcon(2, "Deep work · Studio").title, "(2) Deep work · Studio");
  assert.equal(titleAndIcon(null, "(2) Deep work · Studio").title, "Deep work · Studio");
  assert.equal(titleAndIcon("?", "(4+) Elsewhere").title, "(?) Elsewhere");
});

test("a viewer change resets to the plain title whatever the value was (the reset path: no badge yet)", () => {
  assert.equal(titleAndIcon(undefined, "(7) OpenRig Studio").title, "OpenRig Studio");
  assert.equal(titleAndIcon(undefined, "(?) Custom").title, "Custom");
});

test("only our own prefix shape is ever stripped: a title that merely starts with parentheses keeps its words", () => {
  assert.equal(titleAndIcon(null, "(just words) OpenRig Studio").title, "(just words) OpenRig Studio");
});

test("a refresh that settles after a newer publication commits nothing", async () => {
  const win = { document: { title: "OpenRig Studio" }, navigator: { setAppBadge: () => Promise.resolve(), clearAppBadge: () => Promise.resolve() }, localStorage: { getItem: () => "0", setItem: () => {} } };
  let gate; const gated = new Promise((r) => { gate = r; });
  const t = titleSync({ read: () => gated, live: null, win });
  const late = t.refresh();    // a badge read is out
  t.apply(5);                  // the strip publishes a newer count meanwhile
  gate(9);
  await late;
  assert.equal(win.document.title, "(5) OpenRig Studio", "the stale read's 9 never lands");
});

test("a rejected badge-permission ask refuses with the why, never a hanging promise", async () => {
  const win = { document: { title: "OpenRig Studio" },
    navigator: { setAppBadge: () => Promise.reject(Object.assign(new Error("no badge"), { name: "NotAllowedError" })), clearAppBadge: () => Promise.resolve() },
    localStorage: { getItem: () => "0", setItem: () => {} },
    Notification: { requestPermission: () => Promise.reject(new Error("no dialog")) } };
  const t = titleSync({ read: async () => 3, live: null, win });
  const r = await t.setIconOn(true);
  assert.equal(r.ok, false);
  assert.match(r.why, /said no/);
  assert.equal(t.isOn(), false);
});

test("an icon enable that settles after a later off stays off (a stale permission answer commits nothing)", async () => {
  let releaseAsk; const askGate = new Promise((r) => { releaseAsk = r; });
  const calls = { set: 0, cleared: 0 };
  const win = { document: { title: "OpenRig Studio" },
    navigator: { setAppBadge: () => { calls.set++; return Promise.reject(Object.assign(new Error("no badge"), { name: "NotAllowedError" })); }, clearAppBadge: () => { calls.cleared++; return Promise.resolve(); } },
    localStorage: { getItem: () => "0", setItem: () => {} },
    Notification: { requestPermission: () => askGate } };
  const t = titleSync({ read: async () => 3, live: null, win });
  const enabling = t.setIconOn(true);   // the ask is out
  const off = await t.setIconOn(false);  // a later off: the latest choice governs
  assert.equal(off.ok, true);
  releaseAsk("granted");                // the ask resolves granted anyway
  const r = await enabling;
  assert.deepEqual(r, { ok: false, why: "", superseded: true }, "the stale enable reports itself superseded, never a why");
  assert.equal(t.isOn(), false, "the off stands");
  assert.equal(calls.set, 1, "the refused probe only - the granted retry never re-marks the badge the off cleared");
  assert.equal(calls.cleared, 1, "the off's own clear");
});
