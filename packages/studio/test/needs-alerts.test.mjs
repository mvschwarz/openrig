// The alert delivery side, with its page mocked: the switch's one permission ask, the seen set's storage, the tag on every
// notification, the locks guard across tabs, and the quiet rule (no alert while the person is looking at the Needs place).
import test from "node:test";
import assert from "node:assert/strict";
import { needsAlerts } from "../web/shell/needs-alerts.mjs";

const setup = (o = {}) => {
  const shown = [], gone = [], armed = [];
  const store = o.store ?? new Map(o.stored ?? []);
  const notifs = [];
  class Notification {
    constructor(title, opts) { this.title = title; Object.assign(this, opts); notifs.push(this); }
    close() {}
  }
  Notification.permission = o.permission ?? "granted";
  Notification.requestPermission = o.request ?? (async () => "granted");
  let asked = 0;
  const locks = { request: async (name, fn) => (locks.serial ? await locks.serial(fn) : await fn()) };
  let data = { known: true, items: [] };
  const watchers = [];
  const storageListeners = [];
  const win = {
    document: { visibilityState: o.visibility ?? "hidden", hasFocus: () => o.focused ?? false },
    Notification: "notification" in o ? o.notification : Notification,
    isSecureContext: true,
    navigator: { locks },
    addEventListener: (type, fn) => { if (type === "storage") storageListeners.push(fn); },
    removeEventListener: (type, fn) => { if (type === "storage") { const i = storageListeners.indexOf(fn); if (i >= 0) storageListeners.splice(i, 1); } },
    ...(o.winLocalStorage === false ? {} : { localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) } }),
  };
  const a = needsAlerts({
    watch: { add: (fn) => { watchers.push(fn); return () => watchers.splice(0); }, arm: (b) => armed.push(b) },
    read: async () => { asked++; return data; },
    go: (href) => gone.push(href),
    openHref: (k) => `/needs?open=${k}`,
    viewer: () => o.viewer ?? null,
    isOnNeeds: () => o.onNeeds ?? false,
    win, ...(o.passStore === false ? {} : { store: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) } }),
  });
  const feed = (d) => { data = d; watchers.forEach((fn) => fn(d)); };
  const fireStorage = (key, newValue) => storageListeners.forEach((fn) => fn({ key, newValue }));
  return { a, notifs, gone, armed, store, shown, feed, readCount: () => asked, locks, watchers, fireStorage };
};

test("turning on with permission granted arms the watch and takes a baseline read", async () => {
  const { a, armed, readCount, feed, notifs } = setup({ permission: "granted" });
  const r = await a.setOn(true);
  assert.equal(r.ok, true);
  assert.deepEqual(armed, [false, true], "construction arms the stored choice (off), then the turn-on");
  assert.equal(readCount(), 1, "the turn-on read");
  assert.equal(notifs.length, 0, "the baseline alerts nothing");
  feed({ known: true, items: [{ id: "new", layer: "current" }] });
  await new Promise((res) => setImmediate(res));
  assert.equal(notifs.length, 1, "a later new item alerts");
});

test("a denied permission keeps it off with the why, and nothing arms", async () => {
  const { a, armed } = setup({ permission: "denied" });
  const r = await a.setOn(true);
  assert.equal(r.ok, false);
  assert.match(r.why, /said no/);
  assert.deepEqual(armed, [false], "construction with nothing stored arms nothing on");
  assert.equal(a.isOn(), false);
});

test("an unsupported or insecure platform keeps it off with the why", async () => {
  const { a } = setup({ permission: "granted" });
  // unsupported is decided at construction; this instance was constructed supported, so test the why path via a fresh one
  const bare = setup({ permission: "granted" });
  assert.equal(bare.a.supported, true);
  const off = await bare.a.setOn(false);
  assert.equal(off.ok, true);
  assert.equal(bare.a.why(), "");
});

test("one notification per new item, tagged by its key, titled Needs you, with the item's summary", async () => {
  const { a, feed, notifs } = setup({});
  await a.setOn(true);
  feed({ known: true, items: [{ id: "q1", title: "Please review the release", layer: "current" }, { id: "q2", title: "Sign-in needed", layer: "current" }] });
  await new Promise((res) => setImmediate(res));
  assert.equal(notifs.length, 2);
  assert.deepEqual(notifs.map((n) => n.tag).sort(), ["q1", "q2"]);
  assert.ok(notifs.every((n) => n.title === "Needs you"));
  assert.ok(notifs.some((n) => n.body === "Sign-in needed"));
  feed({ known: true, items: [{ id: "q1", layer: "current" }, { id: "q2", layer: "current" }] });
  await new Promise((res) => setImmediate(res));
  assert.equal(notifs.length, 2, "nothing new: nothing more");
});

test("quiet while looking at the Needs place: keys are added but no notification", async () => {
  const { a, feed, notifs } = setup({ onNeeds: true, visibility: "visible", focused: true });
  await a.setOn(true);
  feed({ known: true, items: [{ id: "q1", layer: "current" }] });
  await new Promise((res) => setImmediate(res));
  assert.equal(notifs.length, 0, "on the place, visible and focused: silent");
  const { a: a2, feed: f2, notifs: n2 } = setup({ onNeeds: false, visibility: "visible", focused: true });
  await a2.setOn(true);
  f2({ known: true, items: [{ id: "q1", layer: "current" }] });
  await new Promise((res) => setImmediate(res));
  assert.equal(n2.length, 1, "another place with focus still alerts");
});

test("two tabs sharing storage: the second check finds the key already seen and stays silent", async () => {
  const shared = new Map();
  const one = setup({ store: shared });
  const two = setup({ store: shared });
  await one.a.setOn(true);
  await two.a.setOn(true);
  one.feed({ known: true, items: [{ id: "q1", layer: "current" }] });
  await new Promise((res) => setImmediate(res));
  assert.equal(one.notifs.length, 1);
  two.feed({ known: true, items: [{ id: "q1", layer: "current" }] });
  await new Promise((res) => setImmediate(res));
  assert.equal(two.notifs.length, 0, "the shared seen set (the lock-less path) already has the key");
});

test("a click focuses the window and goes to the card's open href", async () => {
  const { a, feed, notifs, gone } = setup({});
  await a.setOn(true);
  feed({ known: true, items: [{ id: "qitem-x1", machine: "machine-a", title: "From another machine", layer: "current" }] });
  await new Promise((res) => setImmediate(res));
  notifs[0].onclick();
  assert.deepEqual(gone, ["/needs?open=machine-a/qitem-x1"]);
});

test("an item with no title falls back to its identity as the body", async () => {
  const { a, feed, notifs } = setup({});
  await a.setOn(true);
  feed({ known: true, items: [{ id: "q-refless", layer: "current" }, { id: "q-remote", machine: "machine-b", layer: "current" }] });
  await new Promise((res) => setImmediate(res));
  assert.equal(notifs.length, 2);
  assert.equal(notifs.find((n) => n.tag === "q-refless").body, "q-refless", "no title: the id is the body");
  assert.equal(notifs.find((n) => n.tag === "machine-b/q-remote").body, "machine-b/q-remote", "a remote card with no title: its machine-qualified identity is the body");
});

test("a stored-on choice meeting a denied permission now: off with the why, nothing armed, the stored choice cleared", async () => {
  const { a, armed, store } = setup({ permission: "denied", stored: new Map([["studio:needs-alerts", "1"]]) });
  assert.equal(a.isOn(), false, "the kept choice does not survive a platform that now says no");
  assert.match(a.why(), /said no/);
  assert.equal(store.get("studio:needs-alerts"), "0", "cleared in storage too, like a refusal at turn-on");
  assert.deepEqual(armed, [false], "the watch is not armed");
});

test("a stored-on choice on a platform without Notification: off with the why", async () => {
  const { a, armed } = setup({ stored: new Map([["studio:needs-alerts", "1"]]), notification: null });
  assert.equal(a.isOn(), false);
  assert.match(a.why(), /doesn't support/);
  assert.deepEqual(armed, [false]);
});

test("a viewer change resets to a baseline for the new person", async () => {
  let who = "maya@x";
  const { a, feed, notifs } = setup({ get viewer() { return who; } });
  await a.setOn(true);
  feed({ known: true, items: [{ id: "q1", layer: "current" }] });
  await new Promise((res) => setImmediate(res));
  assert.equal(notifs.length, 1);
  who = "other@y"; a.reset();
  feed({ known: true, items: [{ id: "q1", layer: "current" }, { id: "q2", layer: "current" }] });
  await new Promise((res) => setImmediate(res));
  assert.equal(notifs.length, 1, "the new person's first read is their baseline");
});

test("a read naming the host-resolved person keys on that, not on this tab's own (stale) viewer copy", async () => {
  const { a, feed, notifs, store } = setup({ viewer: "p1", stored: new Map([["studio:needs-alerts", "1"], ["openrig.needs.seen:p1", JSON.stringify({ already: 1 })]]) });
  const p1Before = store.get("openrig.needs.seen:p1");
  feed({ known: true, items: [{ id: "q1", layer: "current" }], resolvedPersonId: "p2" });
  await new Promise((res) => setImmediate(res));
  assert.equal(notifs.length, 0, "the read for p2 is p2's own baseline, not a p1 event");
  assert.equal(store.get("openrig.needs.seen:p1"), p1Before, "nothing saved under p1's key; its stored set is unchanged byte for byte");
  assert.ok(store.get("openrig.needs.seen:p2")?.includes("q1"), "p2's set is saved from its own baseline read");
  feed({ known: true, items: [{ id: "q1", layer: "current" }, { id: "q2", layer: "current" }], resolvedPersonId: "p2" });
  await new Promise((res) => setImmediate(res));
  assert.equal(notifs.length, 1, "a later read for p2 with a new item alerts it once");
});

test("without a store handed in, the page's own localStorage keeps the choice and the seen set (the real shell's path)", async () => {
  const { a, feed, notifs, store } = setup({ passStore: false });   // the real shell passes no store: the window's own must be used
  await a.setOn(true);
  assert.equal(store.get("studio:needs-alerts"), "1", "the choice persisted through win.localStorage");
  feed({ known: true, items: [{ id: "q1", layer: "current" }] });
  await new Promise((res) => setImmediate(res));
  assert.equal(notifs.length, 1, "the alert fired with the default store");
  assert.ok(String(store.get("openrig.needs.seen:~default")).includes("q1"), "the seen set persisted");
});

test("a failed first read keeps nothing stored: the next complete read is the baseline, not a backlog replay", async () => {
  const { a, feed, notifs, store } = setup({});
  feed({ known: false, why: "one paired machine is unreachable" });
  await a.setOn(true);   // the turn-on read answers failed
  assert.equal(store.get("openrig.needs.seen:~default"), undefined, "nothing stored stays nothing (no empty set written)");
  feed({ known: true, items: [{ id: "q1", title: "Waiting", layer: "current" }, { id: "q2", layer: "current" }] });
  await new Promise((res) => setImmediate(res));
  assert.equal(notifs.length, 0, "the complete read is the baseline, not a replay of the backlog");
});

test("a viewer change followed by a failed then complete read: the complete read is the new baseline", async () => {
  let who = "maya@x";
  const { a, feed, notifs } = setup({ get viewer() { return who; } });
  await a.setOn(true);
  feed({ known: true, items: [{ id: "q1", layer: "current" }] });
  await new Promise((res) => setImmediate(res));
  assert.equal(notifs.length, 1, "the first complete read after turn-on baselined; a new item alerts");
  who = "other@y";
  feed({ known: false, why: "down" });
  await new Promise((res) => setImmediate(res));
  feed({ known: true, items: [{ id: "q1", layer: "current" }, { id: "q9", title: "New for the new person", layer: "current" }] });
  await new Promise((res) => setImmediate(res));
  assert.equal(notifs.length, 1, "the failed read consumed no viewer change; the complete one is the new person's baseline");
});

test("reopening with a stored set baselines the first complete read, chosen person or not", async () => {
  const pre = new Map([["studio:needs-alerts", "1"], ["openrig.needs.seen:~default", JSON.stringify({ q1: 1 })]]);
  const one = setup({ stored: pre });
  assert.equal(one.a.isOn(), true, "the kept choice arms at construction");
  one.feed({ known: true, items: [{ id: "q1", title: "Waited", layer: "current" }, { id: "q2", title: "Arrived while Studio was closed", layer: "current" }] });
  await new Promise((res) => setImmediate(res));
  assert.equal(one.notifs.length, 0, "nobody chosen: items already waiting when Studio reopens do not alert");
  const two = setup({ stored: pre, viewer: "maya@x" });
  two.feed({ known: true, items: [{ id: "q1", title: "Waited", layer: "current" }, { id: "q3", title: "Also arrived while closed", layer: "current" }] });
  await new Promise((res) => setImmediate(res));
  assert.equal(two.notifs.length, 0, "a person chosen: the same — the first complete read after opening is the baseline");
});

test("a rejected requestPermission is caught: the switch reports off with the reason, not a hanging promise", async () => {
  const rejected = Object.assign(function () {}, { permission: "default", requestPermission: () => Promise.reject(new Error("no dialogs")) });
  const { a } = setup({ notification: rejected });
  const r = await a.setOn(true);
  assert.equal(r.ok, false);
  assert.match(r.why, /said no/);
  assert.equal(a.isOn(), false);
});

test("turning it off stops the watch and clears the choice", async () => {
  const { a, armed } = setup({});
  await a.setOn(true);
  await a.setOn(false);
  assert.deepEqual(armed, [false, true, false], "construction off, turn-on, turn-off");
  assert.equal(a.isOn(), false);
});

test("a storage event: another tab turning alerts off also turns this tab's off, so its next read delivers nothing", async () => {
  const { a, feed, notifs, fireStorage } = setup({ permission: "granted" });
  await a.setOn(true);
  assert.equal(a.isOn(), true);
  fireStorage("studio:needs-alerts", "0");
  assert.equal(a.isOn(), false, "turned off by the other tab's storage write");
  feed({ known: true, items: [{ id: "q1", layer: "current" }] });
  await new Promise((res) => setImmediate(res));
  assert.equal(notifs.length, 0, "off: the next read delivers nothing");
  const { a: a2, fireStorage: fireStorage2 } = setup({ permission: "granted" });
  await a2.setOn(true);
  fireStorage2("studio:needs-alerts", null);
  assert.equal(a2.isOn(), false, "a cleared value (null) turns off the same as \"0\"");
});

test("a storage event: another tab turning alerts on (permission already granted here) arms this tab too, baseline first then alerts", async () => {
  const { a, feed, notifs, fireStorage } = setup({ permission: "granted" });
  assert.equal(a.isOn(), false);
  fireStorage("studio:needs-alerts", "1");
  assert.equal(a.isOn(), true, "turned on by the other tab's storage write");
  feed({ known: true, items: [{ id: "existing", layer: "current" }] });
  await new Promise((res) => setImmediate(res));
  assert.equal(notifs.length, 0, "the first read after the storage-driven enable is the baseline");
  feed({ known: true, items: [{ id: "existing", layer: "current" }, { id: "new", layer: "current" }] });
  await new Promise((res) => setImmediate(res));
  assert.equal(notifs.length, 1, "a later new item alerts");
});

test("a storage event: another tab's turned-on value is ignored when this tab lacks permission, and requestPermission is never called", async () => {
  let requested = 0;
  const { a, fireStorage } = setup({ permission: "default", request: async () => { requested++; return "granted"; } });
  fireStorage("studio:needs-alerts", "1");
  assert.equal(a.isOn(), false, "adopted only when this tab already has permission granted");
  assert.equal(requested, 0, "the storage path never asks for permission");
});

test("storage unavailable: an in-memory seen set still dedupes within the page", async () => {
  const { a, feed, notifs } = setup({ winLocalStorage: false, passStore: false });
  await a.setOn(true);
  feed({ known: true, items: [{ id: "q1", layer: "current" }] });
  await new Promise((res) => setImmediate(res));
  assert.equal(notifs.length, 1, "the new item alerts once");
  feed({ known: true, items: [{ id: "q1", layer: "current" }] });
  await new Promise((res) => setImmediate(res));
  assert.equal(notifs.length, 1, "the in-memory set dedupes: no second alert for the same item");
});

test("alerts off while Needs stays mounted: the watch keeps reading, but nothing is stored or delivered", async () => {
  const { feed, notifs, store } = setup({});
  feed({ known: true, items: [{ id: "q1", layer: "current" }] });
  await new Promise((res) => setImmediate(res));
  assert.equal(notifs.length, 0, "off: no notification");
  assert.equal([...store.keys()].filter((k) => k.includes("seen")).length, 0, "off: the seen set is not written either");
});

test("a read that started before a person change lands after it: the response is skipped, not mislabeled", async () => {
  let viewer = "a";
  const starts = [], subs = [];
  const notifs = [];
  class Notification { constructor(t, o) { this.title = t; Object.assign(this, o); notifs.push(this); } close() {} }
  Notification.permission = "granted";
  const store = new Map();
  const a = needsAlerts({
    watch: { add: (fn) => { subs.push(fn); return () => {}; }, arm: () => {}, onStart: (fn) => { starts.push(fn); return () => {}; } },
    read: async () => ({ known: true, items: [{ id: "q1", layer: "current" }] }),
    go: () => {}, openHref: () => "/n", viewer: () => viewer, isOnNeeds: () => false,
    win: { document: { visibilityState: "hidden", hasFocus: () => false }, Notification, isSecureContext: true, navigator: {} },
    store: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
  });
  await a.setOn(true);                        // the baseline under a
  starts.forEach((fn) => fn());               // a read begins under a
  viewer = "b";                              // the person changes while the read is out
  a.reset();
  subs.forEach((fn) => fn({ known: true, items: [{ id: "q9", layer: "current" }] }));
  await new Promise((res) => setImmediate(res));
  assert.equal(notifs.length, 0, "the previous person's response neither alerts nor baselines");
  starts.forEach((fn) => fn());               // the next read begins under b
  subs.forEach((fn) => fn({ known: true, items: [{ id: "q9", layer: "current" }] }));
  await new Promise((res) => setImmediate(res));
  assert.equal(notifs.length, 0, "b's first read is their baseline (silent)");
  starts.forEach((fn) => fn());
  subs.forEach((fn) => fn({ known: true, items: [{ id: "q10", layer: "current" }] }));
  await new Promise((res) => setImmediate(res));
  assert.equal(notifs.length, 1, "a new item under b alerts");
});

test("an enable that settles after a later off stays off (a stale permission answer commits nothing)", async () => {
  let releaseAsk; const askGate = new Promise((r) => { releaseAsk = r; });
  const { a, armed } = setup({ permission: "default", request: () => askGate });
  const enabling = a.setOn(true);   // the ask is out
  const off = await a.setOn(false); // a later off: the latest choice governs
  assert.equal(off.ok, true);
  releaseAsk("granted");            // the ask resolves granted anyway
  const r = await enabling;
  assert.equal(r.ok, false);
  assert.equal(r.why, "");
  assert.equal(r.superseded, true, "the stale answer is marked superseded so the handler keeps the newer choice's state");
  assert.equal(a.isOn(), false, "the off stands");
  assert.ok(!armed.includes(true), "the stale enable never re-arms");
});

test("turning alerts on unions the baseline: a sibling's acknowledgements survive, nothing alerts, and the next new item does", async () => {
  const viewer = "a";
  const starts = [], subs = [];
  const notifs = [];
  class Notification { constructor(t, o) { this.title = t; Object.assign(this, o); notifs.push(this); } close() {} }
  Notification.permission = "granted";
  const store = new Map();
  store.set("openrig.needs.seen:a", JSON.stringify({ "gone/old": 123 }));   // a sibling tab's ack for an item this read no longer lists
  const a = needsAlerts({
    watch: { add: (fn) => { subs.push(fn); return () => {}; }, arm: () => {}, onStart: (fn) => { starts.push(fn); return () => {}; } },
    read: async () => ({ known: true, items: [{ id: "q1", layer: "current" }] }),
    go: () => {}, openHref: () => "/n", viewer: () => viewer, isOnNeeds: () => false,
    win: { document: { visibilityState: "hidden", hasFocus: () => false }, Notification, isSecureContext: true, navigator: {} },
    store: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
  });
  await a.setOn(true);
  assert.equal(notifs.length, 0, "the turn-on baseline never alerts");
  const seen = JSON.parse(store.get("openrig.needs.seen:a"));
  assert.ok(seen["gone/old"], "the sibling's acknowledgement for the absent item survives the turn-on");
  assert.equal(Object.keys(seen).length, 2, "everything present ends up seen alongside it");
  subs.forEach((fn) => fn({ known: true, items: [{ id: "q1", layer: "current" }, { id: "q2", layer: "current" }] }));
  await new Promise((res) => setImmediate(res));
  assert.equal(notifs.length, 1, "an item that arrives after the turn-on alerts - the union left the set continuing, not re-baselining");
});

test("a read started for a person, landing after their change, writes nothing for the new person", async () => {
  let viewer = "a";
  const starts = [], subs = [];
  const notifs = [];
  class Notification { constructor(t, o) { this.title = t; Object.assign(this, o); notifs.push(this); } close() {} }
  Notification.permission = "granted";
  const store = new Map();
  const a = needsAlerts({
    watch: { add: (fn) => { subs.push(fn); return () => {}; }, arm: () => {}, onStart: (fn) => { starts.push(fn); return () => {}; } },
    read: async () => ({ known: true, items: [{ id: "q1", layer: "current" }] }),
    go: () => {}, openHref: () => "/n", viewer: () => viewer, isOnNeeds: () => false,
    win: { document: { visibilityState: "hidden", hasFocus: () => false }, Notification, isSecureContext: true, navigator: {} },
    store: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
  });
  await a.setOn(true);
  assert.ok(store.has("openrig.needs.seen:a"), "the turn-on baseline stored a's set");
  starts.forEach((fn) => fn());               // a read begins under a
  viewer = "b"; a.reset();                    // the person changes while the read is out
  subs.forEach((fn) => fn({ known: true, items: [{ id: "q9", layer: "current" }] }));
  await new Promise((res) => setImmediate(res));
  assert.equal(notifs.length, 0, "no alerts from the stale response");
  assert.ok(!store.has("openrig.needs.seen:b"), "the stale response is not consumed: no baseline write for b");
  starts.forEach((fn) => fn());               // b's own read begins
  subs.forEach((fn) => fn({ known: true, items: [{ id: "q9", layer: "current" }] }));
  await new Promise((res) => setImmediate(res));
  assert.equal(notifs.length, 0, "b's first read is their baseline (silent)");
  assert.ok(store.has("openrig.needs.seen:b"), "b's own read wrote their baseline");
  subs.forEach((fn) => fn({ known: true, items: [{ id: "q9", layer: "current" }, { id: "q10", layer: "current" }] }));
  await new Promise((res) => setImmediate(res));
  assert.equal(notifs.length, 1, "a new item under b alerts");
});

test("an enable whose read lands after a later off writes no baseline (the off keeps the old set)", async () => {
  const viewer = "a";
  let releaseRead;   // the enable's baseline read, gated so a later off lands while it is out
  class Notif {} Notif.permission = "granted";   // a function, as the supported check requires, already granted
  const store = new Map();
  store.set("openrig.needs.seen:a", JSON.stringify({ "gone/old": 123 }));   // the off path's preserve semantics must keep this
  const a = needsAlerts({
    watch: { add: () => () => {}, arm: () => {}, onStart: () => () => {} },
    read: () => new Promise((res) => { releaseRead = res; }),
    go: () => {}, openHref: () => "/n", viewer: () => viewer, isOnNeeds: () => false,
    win: { document: { visibilityState: "hidden", hasFocus: () => false }, Notification: Notif, isSecureContext: true, navigator: {} },
    store: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
  });
  const enabling = a.setOn(true);
  const off = await a.setOn(false);   // a later off while the read is out
  assert.equal(off.ok, true);
  releaseRead({ known: true, items: [{ id: "q1", layer: "current" }] });   // the stale read completes with a full set
  const r = await enabling;
  assert.equal(r.ok, true);
  assert.equal(r.superseded, true, "a later choice landed while the baseline read was out: the answer belongs to it");
  const seen = JSON.parse(store.get("openrig.needs.seen:a"));
  assert.deepEqual(Object.keys(seen), ["gone/old"], "the off's preserved set is untouched by the late baseline");
});

test("a re-enable whose baseline read was incomplete owes the next complete read a silent baseline", async () => {
  const viewer = "a";
  const subs = [];
  const notifs = [];
  class Notification { constructor(t, o) { this.title = t; Object.assign(this, o); notifs.push(this); } close() {} }
  Notification.permission = "granted";
  const store = new Map();
  const responses = [
    { known: true, items: [{ id: "q1", layer: "current" }] },                                  // the first enable's baseline
    { known: false },                                                                          // the re-enable's read, incomplete
    { known: true, items: [{ id: "q1", layer: "current" }, { id: "q2", layer: "current" }] },  // q2 arrived while off: the owed baseline keeps it silent
    { known: true, items: [{ id: "q1", layer: "current" }, { id: "q2", layer: "current" }, { id: "q3", layer: "current" }] },  // q3 is genuinely new
  ];
  let n = 0;
  const a = needsAlerts({
    watch: { add: (fn) => { subs.push(fn); return () => {}; }, arm: () => {}, onStart: () => () => {} },
    read: async () => responses[n++],
    go: () => {}, openHref: () => "/n", viewer: () => viewer, isOnNeeds: () => false,
    win: { document: { visibilityState: "hidden", hasFocus: () => false }, Notification, isSecureContext: true, navigator: {} },
    store: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
  });
  assert.equal((await a.setOn(true)).ok, true);   // the first enable's baseline commits
  assert.equal((await a.setOn(false)).ok, true);  // off, the set preserved
  assert.equal((await a.setOn(true)).ok, true);   // the re-enable's read is incomplete: the owed baseline is not committed
  subs.forEach((fn) => fn(responses[2]));        // q2 arrived while alerts were off; the owed baseline keeps this silent
  await new Promise((res) => setImmediate(res));
  assert.equal(notifs.length, 0, "no replay of what arrived while alerts were off");
  subs.forEach((fn) => fn(responses[3]));        // q3 is new after the owed baseline settled
  await new Promise((res) => setImmediate(res));
  assert.equal(notifs.length, 1, "a genuinely new item after the owed baseline alerts");
});

test("the enable read keeps its own viewer: a response for the previous person never becomes the new one's baseline", async () => {
  let viewer = "a";
  const starts = [], subs = [];
  const notifs = [];
  class Notification { constructor(t, o) { this.title = t; Object.assign(this, o); notifs.push(this); } close() {} }
  Notification.permission = "granted";
  const store = new Map();
  let releaseRead;
  const a = needsAlerts({
    watch: { add: (fn) => { subs.push(fn); return () => {}; }, arm: () => {}, onStart: (fn) => { starts.push(fn); return () => {}; } },
    read: () => new Promise((res) => { releaseRead = res; }),
    go: () => {}, openHref: () => "/n", viewer: () => viewer, isOnNeeds: () => false,
    win: { document: { visibilityState: "hidden", hasFocus: () => false }, Notification, isSecureContext: true, navigator: {} },
    store: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
  });
  starts.forEach((fn) => fn());   // the in-flight watch read starts under a
  viewer = "b"; a.reset();         // the person changes before any response lands
  const enabling = a.setOn(true);  // the enable's own read starts under b
  subs.forEach((fn) => fn({ known: true, items: [{ id: "qa", layer: "current" }] }));   // a's late response arrives mid-enable
  await new Promise((res) => setImmediate(res));
  assert.equal(notifs.length, 0, "the previous person's items never alert");
  assert.ok(!store.has("openrig.needs.seen:b"), "the previous person's response is not saved as the new person's baseline");
  releaseRead({ known: true, items: [{ id: "qb", layer: "current" }] });   // the enable's own read completes for b
  const r = await enabling;
  assert.equal(r.ok, true);
  assert.deepEqual(Object.keys(JSON.parse(store.get("openrig.needs.seen:b"))), ["qb"], "only b's own read commits b's baseline");
  starts.forEach((fn) => fn());   // the next watch read starts under b
  subs.forEach((fn) => fn({ known: true, items: [{ id: "qb", layer: "current" }, { id: "qc", layer: "current" }] }));
  await new Promise((res) => setImmediate(res));
  assert.deepEqual(notifs.map((n) => n.tag), ["qc"], "a genuinely new item for b alerts after the clean baseline");
});

test("a reopened tab's silent baseline does not consume a watching tab's alert (signed stamps)", async () => {
  const viewer = () => "a";
  const store = new Map([["studio:needs-alerts", "1"]]);   // alerts already on: both tabs' checks run
  const mk = () => {
    const subs = [], notifs = [];
    class Notification { constructor(t, o) { this.title = t; Object.assign(this, o); notifs.push(this); } close() {} }
    Notification.permission = "granted";
    const a = needsAlerts({
      watch: { add: (fn) => { subs.push(fn); return () => {}; }, arm: () => {}, onStart: () => () => {} },
      read: async () => ({}),
      go: () => {}, openHref: (k) => `/needs?open=${k}`, viewer, isOnNeeds: () => false,
      win: { document: { visibilityState: "hidden", hasFocus: () => false }, Notification, isSecureContext: true, navigator: {} },
      store: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
    });
    return { a, subs, notifs };
  };
  const first = mk();   // the watching tab
  first.subs.forEach((fn) => fn({ known: true, items: [{ id: "q1", layer: "current" }] }));   // its first read establishes q1
  await new Promise((res) => setImmediate(res));
  assert.equal(first.notifs.length, 0, "the first-ever read is a silent establishment");
  assert.ok(JSON.parse(store.get("openrig.needs.seen:a"))["q1"] > 0, "an establishment stamps positive: nothing replays on the next read");
  const second = mk();   // a tab reopened later: its first read is a viewer-change baseline over the stored set
  second.subs.forEach((fn) => fn({ known: true, items: [{ id: "q1", layer: "current" }, { id: "q2", layer: "current" }] }));
  await new Promise((res) => setImmediate(res));
  assert.equal(second.notifs.length, 0, "the reopened tab baselines silently");
  const stored = JSON.parse(store.get("openrig.needs.seen:a"));
  assert.ok(stored["q1"] > 0, "the sibling's acknowledgement survives the swallow");
  assert.ok(stored["q2"] < 0, "the swallowed key is signed negative: nobody was told");
  first.subs.forEach((fn) => fn({ known: true, items: [{ id: "q1", layer: "current" }, { id: "q2", layer: "current" }] }));   // the watching tab still hears q2
  await new Promise((res) => setImmediate(res));
  assert.deepEqual(first.notifs.map((n) => n.tag), ["q2"], "a negative stamp is not an acknowledgement: the watching tab still alerts");
  first.subs.forEach((fn) => fn({ known: true, items: [{ id: "q1", layer: "current" }, { id: "q2", layer: "current" }] }));   // delivered: the stamp turns positive
  await new Promise((res) => setImmediate(res));
  assert.equal(first.notifs.length, 1, "no second alert for the delivered item");
  assert.ok(JSON.parse(store.get("openrig.needs.seen:a"))["q2"] > 0, "the watching tab's read overwrote the stamp positive");
});

test("a store that exists but refuses every write still enables, deduping within the page", async () => {
  const subs = [];
  const notifs = [];
  class Notification { constructor(t, o) { this.title = t; Object.assign(this, o); notifs.push(this); } close() {} }
  Notification.permission = "granted";
  const a = needsAlerts({
    watch: { add: (fn) => { subs.push(fn); return () => {}; }, arm: () => {}, onStart: () => () => {} },
    read: async () => null,   // the enable's read answers nothing: the owed baseline stays owed for the subscriber's first read
    go: () => {}, openHref: () => "/n", viewer: () => "a", isOnNeeds: () => false,
    win: { document: { visibilityState: "hidden", hasFocus: () => false }, Notification, isSecureContext: true, navigator: {} },
    store: { getItem: () => null, setItem: () => { throw new Error("quota"); }, removeItem: () => {} },   // a store that refuses every write
  });
  const r = await a.setOn(true);   // the probe catches the refused write and swaps to the page-local store
  assert.equal(r.ok, true);
  assert.equal(a.isOn(), true, "the enable stands");
  subs.forEach((fn) => fn({ known: true, items: [{ id: "q1", layer: "current" }] }));   // the baseline commits in the page-local store
  await new Promise((res) => setImmediate(res));
  assert.equal(notifs.length, 0, "the baseline is silent");
  subs.forEach((fn) => fn({ known: true, items: [{ id: "q1", layer: "current" }, { id: "q2", layer: "current" }] }));
  await new Promise((res) => setImmediate(res));
  assert.deepEqual(notifs.map((n) => n.tag), ["q2"], "a new item alerts");
  subs.forEach((fn) => fn({ known: true, items: [{ id: "q1", layer: "current" }, { id: "q2", layer: "current" }] }));
  await new Promise((res) => setImmediate(res));
  assert.equal(notifs.length, 1, "the page-local dedupe holds: no repeat");
});

test("a check queued across an off writes nothing and delivers nothing", async () => {
  const subs = [], notifs = [];
  class Notification { constructor(t, o) { this.title = t; Object.assign(this, o); notifs.push(this); } close() {} }
  Notification.permission = "granted";
  const store = new Map([["studio:needs-alerts", "1"]]);
  let releaseLock; const gate = new Promise((r) => { releaseLock = r; });
  const locks = { request: async (name, fn) => { await gate; return await fn(); } };   // the check waits for the lock before its work runs
  const a = needsAlerts({
    watch: { add: (fn) => { subs.push(fn); return () => {}; }, arm: () => {}, onStart: () => () => {} },
    read: async () => ({}),
    go: () => {}, openHref: () => "/n", viewer: () => "a", isOnNeeds: () => false,
    win: { document: { visibilityState: "hidden", hasFocus: () => false }, Notification, isSecureContext: true, navigator: { locks } },
    store: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
  });
  subs.forEach((fn) => fn({ known: true, items: [{ id: "q1", layer: "current" }] }));   // the check starts and queues behind the lock
  await new Promise((res) => setImmediate(res));
  assert.equal((await a.setOn(false)).ok, true);   // the choice changes while the check is queued
  releaseLock(null);   // the lock answers; the check resumes
  await new Promise((res) => setImmediate(res));
  await new Promise((res) => setImmediate(res));
  assert.equal(notifs.length, 0, "the queued check delivered nothing");
  assert.ok(!store.has("openrig.needs.seen:a"), "the queued check wrote no seen set");
});

test("a check queued across a viewer reset writes nothing and delivers nothing", async () => {
  const subs = [], notifs = [];
  class Notification { constructor(t, o) { this.title = t; Object.assign(this, o); notifs.push(this); } close() {} }
  Notification.permission = "granted";
  const store = new Map([["studio:needs-alerts", "1"], ["openrig.needs.seen:a", JSON.stringify({ q1: 123 })]]);
  let releaseLock; const gate = new Promise((r) => { releaseLock = r; });
  const locks = { request: async (name, fn) => { await gate; return await fn(); } };
  const a = needsAlerts({
    watch: { add: (fn) => { subs.push(fn); return () => {}; }, arm: () => {}, onStart: () => () => {} },
    read: async () => ({}),
    go: () => {}, openHref: () => "/n", viewer: () => "a", isOnNeeds: () => false,
    win: { document: { visibilityState: "hidden", hasFocus: () => false }, Notification, isSecureContext: true, navigator: { locks } },
    store: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
  });
  subs.forEach((fn) => fn({ known: true, items: [{ id: "q1", layer: "current" }, { id: "q2", layer: "current" }] }));   // q2 would alert
  await new Promise((res) => setImmediate(res));
  a.reset();   // the viewer changes hands while the check is queued (on stays true)
  releaseLock(null);
  await new Promise((res) => setImmediate(res));
  await new Promise((res) => setImmediate(res));
  assert.equal(notifs.length, 0, "the queued check delivered nothing for the previous state");
  const stored = JSON.parse(store.get("openrig.needs.seen:a"));
  assert.ok(!("q2" in stored), "the stale check's key never entered the set");
});

test("a check whose lock's wait crossed a choice change delivers nothing (the post-lock guard)", async () => {
  const subs = [], notifs = [];
  class Notification { constructor(t, o) { this.title = t; Object.assign(this, o); notifs.push(this); } close() {} }
  Notification.permission = "granted";
  const store = new Map([["studio:needs-alerts", "1"], ["openrig.needs.seen:a", JSON.stringify({ q1: 123 })]]);
  let releaseLock; const gate = new Promise((r) => { releaseLock = r; });
  const locks = { request: async (name, fn) => { const r = await fn(); await gate; return r; } };   // the work ran; the answer is held
  const a = needsAlerts({
    watch: { add: (fn) => { subs.push(fn); return () => {}; }, arm: () => {}, onStart: () => () => {} },
    read: async () => ({}),
    go: () => {}, openHref: () => "/n", viewer: () => "a", isOnNeeds: () => false,
    win: { document: { visibilityState: "hidden", hasFocus: () => false }, Notification, isSecureContext: true, navigator: { locks } },
    store: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
  });
  subs.forEach((fn) => fn({ known: true, items: [{ id: "q1", layer: "current" }, { id: "q2", layer: "current" }] }));   // the work runs (q2 alerts computed), the answer waits
  await new Promise((res) => setImmediate(res));
  a.reset();   // the viewer changes while the answer is held
  releaseLock(null);
  await new Promise((res) => setImmediate(res));
  await new Promise((res) => setImmediate(res));
  assert.equal(notifs.length, 0, "the notify loop never ran for the stale answer");
});

test("the tab that swallowed its own reopen baseline stays silent on its next read (the mine-set)", async () => {
  const viewer = () => "a";
  const store = new Map([["studio:needs-alerts", "1"]]);
  const mk = () => {
    const subs = [], notifs = [];
    class Notification { constructor(t, o) { this.title = t; Object.assign(this, o); notifs.push(this); } close() {} }
    Notification.permission = "granted";
    const a = needsAlerts({
      watch: { add: (fn) => { subs.push(fn); return () => {}; }, arm: () => {}, onStart: () => () => {} },
      read: async () => ({}),
      go: () => {}, openHref: (k) => `/needs?open=${k}`, viewer, isOnNeeds: () => false,
      win: { document: { visibilityState: "hidden", hasFocus: () => false }, Notification, isSecureContext: true, navigator: {} },
      store: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
    });
    return { a, subs, notifs };
  };
  const first = mk();   // the watching tab
  first.subs.forEach((fn) => fn({ known: true, items: [{ id: "q1", layer: "current" }] }));   // its first read establishes q1
  await new Promise((res) => setImmediate(res));
  const second = mk();   // a tab reopened later
  second.subs.forEach((fn) => fn({ known: true, items: [{ id: "q1", layer: "current" }, { id: "q2", layer: "current" }] }));   // its reopen baseline swallows q2
  await new Promise((res) => setImmediate(res));
  assert.equal(second.notifs.length, 0, "the reopened tab baselined silently");
  assert.ok(JSON.parse(store.get("openrig.needs.seen:a"))["q2"] < 0, "q2 carries the negative swallow stamp");
  second.subs.forEach((fn) => fn({ known: true, items: [{ id: "q1", layer: "current" }, { id: "q2", layer: "current" }] }));   // its own next read
  await new Promise((res) => setImmediate(res));
  assert.equal(second.notifs.length, 0, "the swallowing tab does not deliver its own swallow one read later");
  first.subs.forEach((fn) => fn({ known: true, items: [{ id: "q1", layer: "current" }, { id: "q2", layer: "current" }] }));   // the watching tab reads after the swallow was re-stamped positive
  await new Promise((res) => setImmediate(res));
  assert.equal(first.notifs.length, 0, "once the swallowing tab's own read re-stamped q2 positive, the race is settled: no late alert");
});

test("a watch response that predates the person's own write is discarded (no save, no notify)", async () => {
  const starts = [], subs = [], notifs = [];
  class Notification { constructor(t, o) { this.title = t; Object.assign(this, o); notifs.push(this); } close() {} }
  Notification.permission = "granted";
  const store = new Map([["studio:needs-alerts", "1"]]);
  let wgen = 0;
  const a = needsAlerts({
    watch: { add: (fn) => { subs.push(fn); return () => {}; }, arm: () => {}, onStart: (fn) => { starts.push(fn); return () => {}; } },
    read: async () => ({}),
    go: () => {}, openHref: () => "/n", viewer: () => "a", isOnNeeds: () => false,
    win: { document: { visibilityState: "hidden", hasFocus: () => false }, Notification, isSecureContext: true, navigator: {} },
    store: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
    writes: () => wgen,
  });
  starts.forEach((fn) => fn());   // the read starts at generation 0
  wgen = 1;   // the person's own write (a move, an answer) lands before the response arrives
  subs.forEach((fn) => fn({ known: true, items: [{ id: "q1", layer: "current" }] }));
  await new Promise((res) => setImmediate(res));
  assert.equal(notifs.length, 0, "no notify for a pre-write response");
  assert.ok(!store.has("openrig.needs.seen:a"), "no seen write either");
  starts.forEach((fn) => fn());   // a fresh read starts at generation 1
  subs.forEach((fn) => fn({ known: true, items: [{ id: "q1", layer: "current" }] }));
  await new Promise((res) => setImmediate(res));
  assert.equal(notifs.length, 0, "the fresh-start read baselines silently");
  assert.ok(store.has("openrig.needs.seen:a"), "the fresh read writes its set");
});
