// The title prefix and the opt-in icon badge, as the shell will run them: one titleSync against a mock read, a mock Live feed
// and a counting navigator. The page's own title ("Harness base") is not the product's, on purpose: the prefix must ride
// whatever the title is, never replace it. The tool strip is rendered with the same value the title takes, and the two are
// asserted to agree, as they do in the shell (drawStrip hands titleSync the same S.badges it just drew).
import { titleSync } from "/web/shell/title.mjs";
import { toolsHtml } from "/web/shell/frame.mjs";
import { movesNeeds } from "/web/places/needs/index.mjs";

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
// The strip as the shell draws it: the needs place's entry, its badge fed the same value the title took.
const stripBadge = () => {
  const host = document.getElementById("host");
  host.innerHTML = toolsHtml([{ id: "needs", label: "Needs you", glyph: "needs-you", order: 20 }], "needs", { needs: value }, () => "");
  return host.querySelector('[data-place="needs"] .badge')?.textContent ?? "";
};

window.harness = { title, win, fakeStore, get reads() { return reads; }, set value(v) { value = v; } };
window.harness.run = async () => {
  const out = [], c = (n, ok, d = "") => out.push({ name: n, ok: !!ok, detail: String(d) });

  // Off by default: a value moves the title, and the icon is never called.
  value = 3; title.apply(3);
  c("the off icon takes no badge call at all", calls.set.length === 0 && calls.cleared === 0, `${calls.set.length}/${calls.cleared}`);
  c("the title prefixes the page's own title", document.title === "(3) Harness base", document.title);
  c("the strip's badge shows the same value the title prefixed", stripBadge() === "3", stripBadge());
  value = null; title.apply(null);
  c("a confirmed nothing removes the prefix and keeps the page's words", document.title === "Harness base", document.title);
  c("the strip drops its badge on the same nothing", stripBadge() === "", JSON.stringify(stripBadge()));

  // The ruling's hidden-tab behavior, demonstrated as hidden rather than asserted by comment: visibilityState is faked to
  // "hidden" for the live-event section (the shell's event path takes no visibility check; a real hidden tab's stream staying
  // open is the browser's own behavior this rides).
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
  value = 7; say({ events: [{ type: "queue.created", destinationSession: "rosa@external" }] });
  await wait(1400);
  c("a movesNeeds live event refreshes the badge read while the tab is hidden", reads === 1, `${reads} reads`);
  c("the title follows the read while hidden", document.title === "(7) Harness base", document.title);
  c("the strip's badge agrees with the hidden read", stripBadge() === "7", stripBadge());

  // A burst of events is one fetch, not one per event: the first schedules (the floor after the read above), the rest are
  // absorbed, and the one read lands after the floor has passed — all while still hidden.
  value = 9;
  for (let i = 0; i < 5; i++) say({ events: [{ type: "queue.handed_off", toSession: "human@kernel" }] });
  await wait(600);
  c("a burst coalesces while the floor holds (no read yet)", reads === 1, `${reads} reads`);
  await wait(5500);
  c("a burst of live events makes at most one read per floor, hidden", reads === 2, `${reads} reads`);
  c("the title followed the burst's one read, hidden", document.title === "(9) Harness base", document.title);

  // An event that moves nobody's needs reads nothing — still hidden, so the silence is the filter's, not visibility's.
  say({ events: [{ type: "queue.created", destinationSession: "agent@rig" }] });
  await wait(600);
  c("queue traffic that is nobody's own reads nothing", reads === 2, `${reads} reads`);
  delete document.visibilityState;

  // Returning to the tab reads once, under its floor: just-read now, so nothing more; a long-idle one reads.
  document.dispatchEvent(new Event("visibilitychange"));
  await wait(100);
  c("a return just after a read adds none (the 30 s floor)", reads === 2, `${reads} reads`);
  const again = titleSync({ read, live: fakeLive, win, visibleFloorMs: 0 });
  document.dispatchEvent(new Event("visibilitychange"));
  await wait(200);
  c("a return after the floor reads once", reads === 3, `${reads} reads`);
  again.apply(null);

  const on = await title.setIconOn(true);
  c("turning the icon on applies the current count", on.ok && calls.set.some((a) => a[0] === 9), JSON.stringify(calls.set));
  c("the choice is kept", fakeStore.get("studio:icon-badge") === "1", String(fakeStore.get("studio:icon-badge")));
  const before4 = calls.set.length;
  value = "4+"; title.apply("4+");
  const mine4 = calls.set.slice(before4);
  c("a partial count keeps its plus in the title", document.title === "(4+) Harness base", document.title);
  c("the strip's badge keeps the same partial", stripBadge() === "4+", stripBadge());
  c("a partial count badges the icon plainly, never the number", mine4.length === 1 && mine4[0].length === 1 && mine4[0][0] === undefined, JSON.stringify(mine4));
  value = "?"; title.apply("?");
  c("an unread count shows a question mark in the title, never zero", document.title === "(?) Harness base", document.title);
  const setBeforeKeep = calls.set.length;
  title.apply("?");
  c("an unread count leaves the icon's last badge as it was", calls.set.length === setBeforeKeep, `${calls.set.length}`);
  const off = await title.setIconOn(false);
  c("turning it off clears the badge it had set", off.ok && calls.cleared > 0, `${calls.cleared} clears`);

  // The reset the viewer change takes: the kept state dropped, then the next read followed.
  title.apply(undefined);
  c("a reset drops the prefix from whatever the title was", document.title === "Harness base", document.title);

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
