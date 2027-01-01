// The desktop alert, as the shell runs it: one shared watch (the items read and its two triggers) with the alert delivery on
// top — the switch's one permission ask, the tag on every notification, the seen set under a serialized Web Locks stand-in
// (the two tabs share it and the store, as two real tabs of one origin would), the quiet rule (on the Needs place, visible,
// focused), and the click that opens the card. The floors are shrunk (minMs, pollMs) so the harness stays fast; they are the
// watch's own parameters, not values the product path re-reads. Each case runs on its own tab (a fresh store), stopped when
// its case ends — except the two-tab case, which shares one store and one lock on purpose.
import { needsWatch } from "/web/shell/needs-watch.mjs";
import { needsAlerts } from "/web/shell/needs-alerts.mjs";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const listeners = [];
const fakeLive = { listen: (fn) => { listeners.push(fn); return () => {}; } };
const say = (msg) => listeners.forEach((fn) => fn(msg));
const move = () => say({ events: [{ type: "queue.created", destinationSession: "rosa@external" }] });

// One lock, as navigator.locks' shape, serialized: the check-and-add it guards is atomic across whoever shares it.
let held = false;
const theLocks = { request: async (_name, fn) => { while (held) await wait(5); held = true; try { return await fn(); } finally { held = false; } } };

const notifs = [];
function FakeNotification(title, opts) { this.title = title; Object.assign(this, opts); notifs.push(this); }
FakeNotification.close = () => {};
FakeNotification.prototype.close = () => {};
FakeNotification.permission = "granted";
FakeNotification.requestPermission = async () => "granted";

// A denied platform: a Notification constructor whose permission is already denied.
function DeniedNotification() { throw new Error("not shown"); }
DeniedNotification.permission = "denied";
DeniedNotification.requestPermission = async () => "denied";

let reads = 0, data = { known: true, items: [] };
const read = async () => { reads++; return data; };
const gone = [];

const mkStore = (m) => ({ getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) });
const all = [];   // every tab this harness opened, so each case can end with its tab closed
const mk = (o = {}) => {
  const win = { document, isSecureContext: true, Notification: "notification" in o ? o.notification : FakeNotification, navigator: { locks: theLocks }, focus: () => {} };
  const w = needsWatch({ live: fakeLive, read, minMs: 200, pollMs: () => 120, ...o.watch });
  const a = needsAlerts({ watch: w, read, go: (h) => gone.push(h), openHref: (k) => `/needs?open=${k}`,
    viewer: () => o.viewer ?? null, isOnNeeds: () => o.onNeeds ?? false, win, store: mkStore(o.store ?? new Map()) });
  const tab = { w, a, close: () => { a.setOn(false).catch?.(() => {}); a.stop(); w.stop(); } };
  all.push(tab);
  return tab;
};
const closeAll = async () => { for (const t of all) t.close(); all.length = 0; await wait(50); };
const focused = (v) => { Object.defineProperty(document, "hasFocus", { configurable: true, value: () => v }); };

window.harness = { get notifs() { return notifs; }, get gone() { return gone; }, mk, say, move,
  get reads() { return reads; }, set data(v) { data = v; } };
window.harness.run = async () => {
  const out = [], c = (n, ok, d = "") => out.push({ name: n, ok: !!ok, detail: String(d) });
  focused(true);   // the harness tab is the person's, as a real focused one is

  // Turned on with permission granted: the first complete read is the baseline, and a later new item alerts once.
  const one = mk();
  const on = await one.a.setOn(true);
  c("turning alerts on with permission granted succeeds", on.ok, JSON.stringify(on));
  data = { known: true, items: [{ id: "GEN-0001", title: "Please review the release", layer: "current" }] };
  move(); await wait(600);
  c("a new viewer-owned item alerts once", notifs.length === 1, `${notifs.length}`);
  c("the notification is titled Needs you with the item's summary line", notifs[0].title === "Needs you" && notifs[0].body === "Please review the release", `${notifs[0]?.title}|${notifs[0]?.body}`);
  c("the notification is tagged by its key", notifs[0].tag === "GEN-0001", String(notifs[0]?.tag));

  // The click: focus and the card's open href — a no-reference card, then another machine's.
  notifs[0].onclick();
  data = { known: true, items: [{ id: "GEN-0001", layer: "current" }, { id: "qitem-20261223-abcd", machine: "machine-a", title: "From another machine", layer: "current" }] };
  move(); await wait(600);
  c("the other machine's item alerts too", notifs.length === 2, `${notifs.length}`);
  notifs[1].onclick();
  c("a click opens the no-reference card by its key", gone[0] === "/needs?open=GEN-0001", gone[0]);
  c("a click opens another machine's card by its machine-qualified key", gone[1] === "/needs?open=machine-a/qitem-20261223-abcd", gone[1]);

  // The quiet rule: on the Needs place, visible and focused, new keys are added silently.
  await closeAll();
  const onNeeds = mk({ onNeeds: true });
  await onNeeds.a.setOn(true);
  data = { known: true, items: [{ id: "GEN-0002", title: "A second ask", layer: "current" }] };
  move(); await wait(600);
  c("on the Needs place, visible and focused: silent", notifs.length === 2, `${notifs.length}`);
  const elsewhere = mk({ onNeeds: false });
  await elsewhere.a.setOn(true);
  data = { known: true, items: [{ id: "GEN-0002", layer: "current" }, { id: "GEN-0003", title: "While elsewhere", layer: "current" }] };
  move(); await wait(600);
  c("another place with focus still alerts", notifs.length === 3 && notifs[2].tag === "GEN-0003", `${notifs.length}`);
  onNeeds.close();   // its case is done: an unfocused window is any place's, so only the elsewhere tab stays for the next one
  focused(false);
  data = { known: true, items: [{ id: "GEN-0002", layer: "current" }, { id: "GEN-0003", layer: "current" }, { id: "GEN-0004", title: "Unfocused", layer: "current" }] };
  move(); await wait(600);
  c("an unfocused window alerts", notifs.length === 4 && notifs[3].tag === "GEN-0004", `${notifs.length}`);
  focused(true);

  // Two machines, one raw id: never one alert collapsed — the identity is machine-qualified, as the page and server key it.
  await closeAll();
  const collide = mk();
  await collide.a.setOn(true);
  data = { known: true, items: [{ id: "q-same", machine: "m1", title: "One machine", layer: "current" }, { id: "q-same", machine: "m2", title: "Another machine", layer: "current" }] };
  move(); await wait(600);
  c("two machines' same raw id alert as two items", notifs.length === 6 && notifs[4].tag === "m1/q-same" && notifs[5].tag === "m2/q-same", `${notifs.map((n) => n.tag).join(",")}`);

  // Two tabs of one origin: the shared store and the shared lock make the second check find the key already seen.
  await closeAll();
  const tabs = new Map();
  const tabOne = mk({ store: tabs }), tabTwo = mk({ store: tabs });
  await tabOne.a.setOn(true);
  await tabTwo.a.setOn(true);
  data = { known: true, items: [{ id: "GEN-0009", title: "Two tabs", layer: "current" }] };
  move(); await wait(600);
  c("the first tab's check alerts the new item", notifs.length === 7, `${notifs.length}`);
  tabTwo.w.readAll(); await wait(300);
  c("the second tab's check over the shared lock and store stays silent", notifs.length === 7, `${notifs.length}`);

  // A denied permission: the switch refuses with the why, nothing arms, and the mounted watch still reads (the page works).
  await closeAll();
  const refused = mk({ notification: DeniedNotification });
  const deniedResult = await refused.a.setOn(true);
  c("a denied permission keeps alerts off with the why", deniedResult.ok === false && /said no/.test(deniedResult.why ?? ""), JSON.stringify(deniedResult));
  const r0 = reads;
  const unR = refused.w.mount();
  await wait(400);
  c("with alerts denied the mounted watch still reads (the page works)", reads > r0, `${reads}/${r0}`);
  unR();

  // An unsupported platform (no Notification at all): off, with the why.
  const bare = mk({ notification: null });
  const unsupported = await bare.a.setOn(true);
  c("an unsupported platform keeps alerts off with the why", unsupported.ok === false && /doesn't support/.test(unsupported.why ?? ""), JSON.stringify(unsupported));

  // Alerts off is today's behaviour: off-place a live event reads nothing; mounted the poll reads; hidden it pauses.
  await closeAll();
  const r1 = reads;
  move(); await wait(600);
  c("alerts off, off-place: a live event reads nothing", reads === r1, `${reads}/${r1}`);
  const today = mk();
  const un = today.w.mount();
  const r2 = reads;
  await wait(500);
  c("alerts off, mounted: the poll reads", reads > r2, `${reads}/${r2}`);
  const r3 = reads;
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
  await wait(500);
  c("alerts off, hidden: the poll pauses", reads === r3, `${reads}/${r3}`);
  delete document.visibilityState;
  un();

  // The shared-watcher count: armed with the place mounted, a burst of live events is ONE items fetch — the read the place,
  // the alerts and the badge all take (never one per consumer).
  await closeAll();
  const shared = mk({ watch: { pollMs: () => 60_000 } });
  const seen = [];
  shared.w.add((d) => seen.push(d));
  await shared.a.setOn(true);
  shared.w.mount();
  const r5 = reads;
  for (let i = 0; i < 5; i++) move();
  await wait(1400);   // the event's own floor (soon(1000)) — the poll is 60 s here, so this read is the event's alone
  c("a burst of live events is one items fetch with the place mounted", reads - r5 === 1, `${reads - r5}`);
  c("the one read reached the subscriber (the place's render and the alert check)", seen.length === 1, `${seen.length}`);

  await closeAll();
  focused(true);
  return out;
};
