// A reviewer walk: Signoff opened on a blank frame until 'Sign in to Signoff' was clicked. As the SDK shell does
// (shell.html projectAuth), the first open of a project app in this tab makes the sign-in round trip at top level by itself,
// once per app per tab. Back from it, or a second open, draws the frame. Without sessionStorage there's no automatic trip (never a loop).
import test from "node:test";
import assert from "node:assert/strict";
import apps from "../web/places/apps/index.mjs";
import { fakeEl } from "./browser/tpl-string.mjs";   // Apps draws with lit-html; this keeps its HTML as text
const SIGNOFF = { id: "local-preview", name: "Signoff", own: true, url: "https://harbor-app.openrig.ai/", frame: "https://harbor-app.openrig.ai/", surface: "signoff", archived: false };
const TRIP = "https://harbor-app.openrig.ai/_openrig/auth-return?studio=https%3A%2F%2Fharbor.openrig.ai%2F%3Fs%3Dsignoff";
async function draw(route, list, { kept = {}, session } = {}) {
  const went = [], assigned = [], el = fakeEl({ innerHTML: "" });
  const stub = () => ({ addEventListener() {}, setAttribute() {}, getAttribute: () => null, hidden: false, disabled: false, textContent: "", title: "" });   // Archive is a menu item (aria-disabled)
  el.querySelector = (sel) => (sel === "iframe" || sel === "[data-app-reload]" ? null : stub());
  const ctx = { api: async () => ({ apps: list, archive: { state: "available" } }), href: (r) => `/apps/${r.app}`, go: (u, o) => went.push([u, o?.replace === true]), lead: null,
    store: { get: (k, d = null) => (k in kept ? kept[k] : d), set: (k, v) => { kept[k] = v; } } };
  globalThis.location = { origin: "https://harbor.openrig.ai", pathname: "/apps", search: "", assign: (u) => assigned.push(u) };
  if (session) globalThis.sessionStorage = session;
  try { await apps.main(el, route, ctx, new AbortController().signal); } finally { delete globalThis.location; delete globalThis.sessionStorage; }
  return { html: el.innerHTML, went, assigned };
}
const store = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), m }; };
test("first open in a tab: the round trip at top level, once; then the frame", async () => {
  const s = store();
  const first = await draw({ app: "signoff" }, [SIGNOFF], { session: s });
  assert.deepEqual(first.assigned, [TRIP]); assert.match(first.html, /Opening Signoff…/); assert.doesNotMatch(first.html, /<iframe/);
  assert.equal(s.m.get("openrig.appAuth.signoff"), "1");
  const again = await draw({ app: "signoff" }, [SIGNOFF], { session: s });
  assert.deepEqual(again.assigned, [], "once per tab"); assert.match(again.html, /<iframe title="Signoff"/);
});
test("back from the round trip (the shell's return mark) draws the frame and never goes again", async () => {
  const r = await draw({ app: "signoff" }, [SIGNOFF], { session: store(), kept: { return: "signoff" } });
  assert.deepEqual(r.assigned, []); assert.match(r.html, /<iframe title="Signoff"/);
});
test("no sessionStorage, a same-origin app, or a catalog app: no automatic trip", async () => {
  assert.deepEqual((await draw({ app: "signoff" }, [SIGNOFF])).assigned, []);
  const thrower = { getItem() { throw new Error("blocked"); }, setItem() { throw new Error("blocked"); } };
  assert.deepEqual((await draw({ app: "signoff" }, [SIGNOFF], { session: thrower })).assigned, []);
  assert.deepEqual((await draw({ app: "local-preview" }, [{ ...SIGNOFF, frame: "/apps-preview/x/", surface: "signoff" }], { session: store() })).assigned, []);
  assert.deepEqual((await draw({ app: "tool" }, [{ id: "tool", name: "Tool", url: "https://t.example/", frame: "https://t.example/", archived: false }], { session: store() })).assigned, []);
});
test("the preview's note shows above the app when the host passes one, escaped; none, nothing", async () => {
  const s = store(); s.setItem("openrig.appAuth.signoff", "1");
  const noted = await draw({ app: "signoff" }, [{ ...SIGNOFF, note: "Signoff is an app this team already built & runs." }], { session: s });
  assert.match(noted.html, /<\/header><p class="ap-note" data-app-note>Signoff is an app this team already built &amp; runs\.<\/p>/);
  assert.doesNotMatch((await draw({ app: "signoff" }, [SIGNOFF], { session: s })).html, /data-app-note/);
});
test("sessionStorage present but no location.assign: no trip, no throw, the frame draws", async () => {
  const went = [], el = fakeEl({ innerHTML: "" });
  el.querySelector = (sel) => (sel === "iframe" || sel === "[data-app-reload]" ? null : { addEventListener() {}, setAttribute() {}, getAttribute: () => null, hidden: false, disabled: false, textContent: "", title: "" });
  const ctx = { api: async () => ({ apps: [SIGNOFF], archive: { state: "available" } }), href: (r) => `/apps/${r.app}`, go: (u, o) => went.push([u, o?.replace === true]), lead: null,
    store: { get: (k, d = null) => d, set: () => {} } };
  globalThis.location = { origin: "https://harbor.openrig.ai", pathname: "/apps", search: "" }; globalThis.sessionStorage = store();
  try { await apps.main(el, { app: "signoff" }, ctx, new AbortController().signal); } finally { delete globalThis.location; delete globalThis.sessionStorage; }
  assert.match(el.innerHTML, /<iframe title="Signoff"/);
});
