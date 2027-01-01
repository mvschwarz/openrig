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

test("a value not yet read keeps the icon as it was (the boot draw clears nothing)", () => {
  assert.deepEqual(titleAndIcon(undefined, "OpenRig Studio"), { title: "OpenRig Studio", icon: { act: "keep" } }, "the first draw, before any read answers, leaves the icon's last badge alone");
  assert.equal(titlePrefixFor(undefined), "", "no prefix either");
});

test("the viewer change is the reset: the prefix drops and the icon clears, whatever the value was", async () => {
  const calls = { set: [], cleared: 0 };
  const win = { document: { title: "(3) OpenRig Studio" }, navigator: { setAppBadge: (...a) => { calls.set.push(a); return Promise.resolve(); }, clearAppBadge: () => { calls.cleared++; return Promise.resolve(); } }, localStorage: { getItem: () => "1", setItem: () => {} } };
  const t = titleSync({ read: async () => 3, live: null, win });
  t.apply(3);
  assert.equal(win.document.title, "(3) OpenRig Studio");
  t.reset();
  assert.equal(win.document.title, "OpenRig Studio", "the reset drops the prefix");
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.cleared, 1, "the reset clears the icon (the boot draw's keep never survives a viewer change)");
});

test("a partial count keeps its plus in the title and gives the icon its numeric portion", () => {
  assert.deepEqual(titleAndIcon("3+", "OpenRig Studio"), { title: "(3+) OpenRig Studio", icon: { act: "set", n: 3 } });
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

test("turning the switch on with a value not yet read leaves no plain mark on the icon", async () => {
  const calls = { set: 0, cleared: 0 };
  const win = { document: { title: "OpenRig Studio" }, navigator: { setAppBadge: () => { calls.set++; return Promise.resolve(); }, clearAppBadge: () => { calls.cleared++; return Promise.resolve(); } }, localStorage: { getItem: () => "0", setItem: () => {} } };
  const t = titleSync({ read: async () => undefined, live: null, win });
  await t.setIconOn(true);
  assert.equal(t.isOn(), true);
  assert.equal(calls.set, 1, "the permission probe set the badge once");
  assert.equal(calls.cleared, 1, "the probe's plain mark is cleared: the value is not read yet, so the icon keeps whatever it had");
});

test("an unread value (?) turns the switch on without leaving the probe's plain mark either", async () => {
  const calls = { set: 0, cleared: 0 };
  const win = { document: { title: "(?) OpenRig Studio" }, navigator: { setAppBadge: () => { calls.set++; return Promise.resolve(); }, clearAppBadge: () => { calls.cleared++; return Promise.resolve(); } }, localStorage: { getItem: () => "0", setItem: () => {} } };
  const t = titleSync({ read: async () => "?", live: null, win });
  t.apply("?");
  await t.setIconOn(true);
  assert.equal(calls.set, 1);
  assert.equal(calls.cleared, 1, "the unread value keeps the icon as it was, not the probe's mark");
});

test("an enable that settles after a later off stays off (a stale completion commits nothing)", async () => {
  const calls = { set: 0, cleared: 0 };
  const store = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  const win = { document: { title: "(3) OpenRig Studio" }, navigator: { setAppBadge: () => { calls.set++; return gate; }, clearAppBadge: () => { calls.cleared++; return Promise.resolve(); } }, localStorage: { getItem: () => "0", setItem: (k, v) => store.push(v) } };
  const t = titleSync({ read: async () => 3, live: null, win });
  const enabling = t.setIconOn(true);   // the permission probe is out
  const off = t.setIconOn(false);       // a later off: the latest choice governs
  await off;
  release();                            // the enable's probe finally answers
  assert.deepEqual(await enabling, { ok: false, why: "" }, "the stale enable reports a bare refusal, never a permission why");
  assert.equal(t.isOn(), false, "the off stands");
  assert.deepEqual(store, ["0"], "only the off is persisted");
  assert.equal(calls.set, 1, "one probe set, never a second");
});

test("the permission retry after a later off never re-marks the badge (the retry is stale-guarded)", async () => {
  const calls = { set: 0, cleared: 0 };
  const store = [];
  let grant;
  const ask = new Promise((r) => { grant = r; });
  const win = { document: { title: "OpenRig Studio" }, navigator: { setAppBadge: () => { calls.set++; const e = new Error("denied"); e.name = "NotAllowedError"; return Promise.reject(e); }, clearAppBadge: () => { calls.cleared++; return Promise.resolve(); } }, localStorage: { getItem: () => "0", setItem: (k, v) => store.push(v) }, Notification: { requestPermission: () => ask } };
  const t = titleSync({ read: async () => null, live: null, win });
  const enabling = t.setIconOn(true);   // setAppBadge refuses: the permission ask goes out
  const off = t.setIconOn(false);      // the person switches it off while the ask is out
  await off;
  grant("granted");                     // the ask comes back granted
  assert.deepEqual(await enabling, { ok: false, why: "" }, "the stale enable reports a bare refusal");
  assert.equal(t.isOn(), false, "the off stands");
  assert.equal(calls.set, 1, "the refused probe only - the granted retry never re-marks the badge the off cleared");
  assert.equal(calls.cleared, 1, "the off's own clear");
  assert.deepEqual(store, ["0"], "only the off is persisted");
});


test("an enable over an unknown value never wipes a badge a failed clear left live", async () => {
  const calls = { cleared: 0 };
  let clearOk = false;
  const win = { document: { title: "OpenRig Studio" },
    navigator: { setAppBadge: () => Promise.resolve(), clearAppBadge: () => { calls.cleared++; return clearOk ? Promise.resolve() : Promise.reject(new Error("busy")); } },
    localStorage: { getItem: () => "1", setItem: () => {} } };
  const t = titleSync({ read: async () => undefined, live: null, win });
  t.apply(3);   // a count is on the icon: the badge is live
  await new Promise((res) => setImmediate(res));
  t.apply("?");   // the value goes unread (a keep): the count stays on the icon
  const off = await t.setIconOn(false);   // the off's clear fails: the count survives
  assert.equal(off.ok, true);
  const on = await t.setIconOn(true);     // the enable's commit over an unknown value: no clear - the badge that survived is left
  assert.equal(on.ok, true);
  assert.equal(calls.cleared, 1, "the enable's keep did not wipe the badge that survived the failed off-clear");
  clearOk = true;
  const off2 = await t.setIconOn(false); // a successful clear: the badge is really gone now
  assert.equal(off2.ok, true);
  assert.equal(calls.cleared, 2);
  const on2 = await t.setIconOn(true);   // over a clean state, the probe's plain mark goes as before
  assert.equal(on2.ok, true);
  assert.equal(calls.cleared, 3, "over a clean state the probe's plain mark still goes");
});

test("a viewer switch whose handoff clear fails leaves the badge stale: the next unknown value retries the cleanup", async () => {
  const calls = { set: 0, cleared: 0 };
  let clearOk = false;
  const win = { document: { title: "(3) OpenRig Studio" },
    navigator: { setAppBadge: () => { calls.set++; return Promise.resolve(); }, clearAppBadge: () => { calls.cleared++; return clearOk ? Promise.resolve() : Promise.reject(new Error("busy")); } },
    localStorage: { getItem: () => "1", setItem: () => {} } };
  const t = titleSync({ read: async () => 3, live: null, win });
  t.apply(3);   // a count is on the icon: the badge is live and ours
  await new Promise((res) => setImmediate(res));
  t.reset();    // the viewer changes hands: the handoff clear FAILS - the badge is live but the previous person's
  await new Promise((res) => setImmediate(res));
  assert.equal(calls.cleared, 1, "the handoff clear was attempted");
  t.apply("?");   // an unknown value over a STALE badge: retry the cleanup, never preserve the previous person's count
  await new Promise((res) => setImmediate(res));
  assert.equal(calls.cleared, 2, "the stale badge is retried for cleanup");
  t.apply(2);   // a successful set replaces the wrong badge with correct data: the stale flag ends
  await new Promise((res) => setImmediate(res));
  t.apply("?");   // and an unknown value over our own fresh count keeps it again
  await new Promise((res) => setImmediate(res));
  assert.equal(calls.cleared, 2, "no further retries once a set replaced the stale badge");
  assert.equal(calls.set, 2, "the count set, then the replacement set");
});

test("an enable's unknown value does not preserve a stale badge either (the previous viewer's)", async () => {
  const calls = { set: 0, cleared: 0 };
  const win = { document: { title: "(3) OpenRig Studio" },
    navigator: { setAppBadge: () => { calls.set++; return Promise.resolve(); }, clearAppBadge: () => { calls.cleared++; return Promise.reject(new Error("busy")); } },
    localStorage: { getItem: () => "1", setItem: () => {} } };
  const t = titleSync({ read: async () => 3, live: null, win });
  t.apply(3);
  await new Promise((res) => setImmediate(res));
  t.reset();   // the handoff clear fails: the badge is live but stale
  await new Promise((res) => setImmediate(res));
  const on = await t.setIconOn(true);   // the enable's probe marks the badge ours; its unknown-value commit must not keep the stale one
  assert.equal(on.ok, true);
  assert.equal(calls.cleared, 2, "the enable's commit cleared the stale badge instead of preserving it");
});

test("a slower older refresh publishes nothing when a newer one started after it", async () => {
  const gates = [];
  const win = { document: { title: "OpenRig Studio" }, navigator: {}, localStorage: { getItem: () => "0", setItem: () => {} } };
  const t = titleSync({ read: () => new Promise((res) => { gates.push(res); }), live: null, win });
  const r1 = t.refresh();   // the older read launches
  const r2 = t.refresh();   // a newer one launches before the older answers
  gates[1](7);              // the newer answers first: it publishes
  await r2;
  gates[0](3);              // the older answers last: newest START wins, it publishes nothing
  await r1;
  assert.equal(win.document.title, "(7) OpenRig Studio", "the older count never reverses the newer one");
});
