// The title prefix and the opt-in icon badge, as the shell will run them: one titleSync against a mock read, a mock Live feed
// and a counting navigator. The page's own title ("Harness base") is not the product's, on purpose: the prefix must ride
// whatever the title is, never replace it.
import { titleSync } from "/web/shell/title.mjs";
import needs, { movesNeeds } from "/web/places/needs/index.mjs";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const listeners = [];
const fakeLive = { listen: (fn) => { listeners.push(fn); return () => {}; } };
const calls = { set: [], cleared: 0 };
const fakeNav = {
  setAppBadge: (...a) => { calls.set.push(a); return Promise.resolve(); },
  clearAppBadge: () => { calls.cleared++; return Promise.resolve(); },
};
const fakeStore = new Map();
const win = {
  document,
  navigator: fakeNav,
  localStorage: { getItem: (k) => (fakeStore.has(k) ? fakeStore.get(k) : null), setItem: (k, v) => fakeStore.set(k, String(v)) },
};
let reads = 0, value = null;
const read = async () => { reads++; return value; };
const title = titleSync({ read, live: fakeLive, win });
const say = (msg) => listeners.forEach((fn) => fn(msg));
const check = (out) => (name, ok, detail = "") => out.push({ name, ok: !!ok, detail: String(detail) });

window.harness = { title, win, fakeStore, get reads() { return reads; }, set value(v) { value = v; } };
window.harness.run = async () => {
  const out = [], c = (n, ok, d = "") => check(out)(n, ok, d);

  // Off by default: a value moves the title, and the icon is never called.
  value = 3; title.apply(3);
  c("the off icon takes no badge call at all", calls.set.length === 0 && calls.cleared === 0, `${calls.set.length}/${calls.cleared}`);
  c("the title prefixes the page's own title", document.title === "(3) Harness base", document.title);
  value = null; title.apply(null);
  c("a confirmed nothing removes the prefix and keeps the page's words", document.title === "Harness base", document.title);

  // A live event that moves Needs you brings the next read — the shell's own refresh is not visibility-gated (that is the point:
  // a hidden tab still hears the stream), so no hidden-state fake is needed here.
  value = 7; say({ events: [{ type: "queue.created", destinationSession: "rosa@external" }] });
  await wait(1400);
  c("a movesNeeds live event refreshes the badge read", reads === 1, `${reads} reads`);
  c("the title follows the read", document.title === "(7) Harness base", document.title);

  // A burst of events is one fetch, not one per event: the first schedules (the floor after the read above), the rest are absorbed,
  // and the one read lands after the floor has passed.
  value = 9;
  for (let i = 0; i < 5; i++) say({ events: [{ type: "queue.handed_off", toSession: "human@kernel" }] });
  await wait(600);
  c("a burst coalesces while the floor holds (no read yet)", reads === 1, `${reads} reads`);
  await wait(5500);
  c("a burst of live events makes at most one read per floor", reads === 2, `${reads} reads`);

  // An event that moves nobody's needs reads nothing.
  say({ events: [{ type: "queue.created", destinationSession: "agent@rig" }] });
  await wait(600);
  c("queue traffic that is nobody's own reads nothing", reads === 2, `${reads} reads`);

  // Returning to the tab reads once, under its floor: just-read now, so nothing more; a long-idle one reads.
  document.dispatchEvent(new Event("visibilitychange"));
  await wait(100);
  c("a return just after a read adds none (the 30 s floor)", reads === 2, `${reads} reads`);
  const again = titleSync({ read, live: fakeLive, win, visibleFloorMs: 0 });
  document.dispatchEvent(new Event("visibilitychange"));
  await wait(200);
  c("a return after the floor reads once", reads === 3, `${reads} reads`);
  again.apply(null);

  // The opt-in switch: on applies the current count; off clears the badge it had set.
  const on = await title.setIconOn(true);
  c("turning the icon on applies the current count", on.ok && calls.set.some((a) => a[0] === 9), JSON.stringify(calls.set));
  c("the choice is kept", fakeStore.get("studio:icon-badge") === "1", String(fakeStore.get("studio:icon-badge")));
  const before4 = calls.set.length;
  title.apply("4+");
  const mine4 = calls.set.slice(before4);
  c("a partial count badges the icon with its numeric portion", mine4.length === 1 && mine4[0][0] === 4, JSON.stringify(mine4));
  title.apply("?");
  const setBeforeKeep = calls.set.length;
  title.apply("?");
  c("an unread count leaves the icon's last badge as it was", calls.set.length === setBeforeKeep, `${calls.set.length}`);

  // A failed badge read is the same unread "?" — the place's own mapping, driven end to end through the title and the icon:
  // a count is on the icon, the read fails, and neither the number nor the badge is lost as if nothing were waiting.
  const failedValue = await needs.badge({ api: async () => ({ ok: false, why: "the page can't reach Studio" }) });
  title.apply(5);
  const setBeforeFailed = calls.set.length;
  title.apply(failedValue);
  c("a failed badge read maps to ? and keeps the icon's last badge", failedValue === "?" && document.title === "(?) Harness base" && calls.set.length === setBeforeFailed, `${failedValue}|${document.title}|${calls.set.length}`);
  const off = await title.setIconOn(false);
  c("turning it off clears the badge it had set", off.ok && calls.cleared > 0, `${calls.cleared} clears`);

  // A platform that needs a permission and is refused: back off, with the why — including when the preference was
  // already on from a previous session (a persisted "1" must not keep the switch checked through a refusal that
  // granted nothing, nor survive a reload as if it had).
  fakeStore.set("studio:icon-badge", "1");
  const deniedNav = { setAppBadge: () => Promise.reject(Object.assign(new Error("denied"), { name: "NotAllowedError" })), clearAppBadge: () => Promise.resolve() };
  const refused = titleSync({ read, live: null, win: { ...win, navigator: deniedNav, Notification: { requestPermission: async () => "denied" } } });
  c("a persisted-on preference is loaded at construction", refused.isOn(), `${refused.isOn()}`);
  const refusedResult = await refused.setIconOn(true);
  c("a refused permission reports not ok", refusedResult.ok === false, JSON.stringify(refusedResult));
  c("a refusal puts the switch off in memory", !refused.isOn(), `${refused.isOn()}`);
  c("a refusal clears the persisted preference", fakeStore.get("studio:icon-badge") === "0", String(fakeStore.get("studio:icon-badge")));
  fakeStore.set("studio:icon-badge", "0");

  title.apply(null);
  c("the end state leaves the page's own title", document.title === "Harness base", document.title);
  return out;
};
