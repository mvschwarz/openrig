// The Tailscale route: Connect a computer you run leads with Tailscale as a normal route: what it is, the one install on each computer,
// the restart that puts OpenRig on its Tailscale address, the name to type, and what you see. Link by Tailscale name is the primary form;
// the command route (it needs a reverse channel a normal install doesn't open) follows. With Studio itself on the tailnet and its devices
// listed, the device list. The page is drawn as text (test/browser/tpl-string.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import { fakeEl } from "./browser/tpl-string.mjs";
import { addMachineView, MWORDS, TS_LINUX_CMD, OPENRIG_RESTART_CMD, TS_MAC_URL, ONE_STUDIO_URL, TS_LOCK_URL } from "../web/places/agents/machines.mjs";
import { KWORDS } from "../web/places/agents/link.mjs";

/** The add-a-computer step, drawn, with that Tailscale read. */
async function draw(ts = { ok: false, status: 404 }, more = {}) {
  const el = fakeEl({}), ac = new AbortController();
  const ctx = { lead: null, ...more, href: (/** @type {any} */ t) => `/agents/${t.agent ?? ""}`,
    api: async (/** @type {string} */ p) => (p === "/api/signin/tailscale" ? ts : p === "/api/places/machines/" ? (more.machinesAnswer ?? { machines: [] }) : {}) };
  await addMachineView(/** @type {any} */ (el), { agent: "add-machine", tab: "computer" }, ctx, ac.signal);
  ac.abort();
  return el.innerHTML;
}

test("the guide first (what Tailscale is, install on both, restart OpenRig there, type its name), then Link by name as the primary form", async () => {
  const h = await draw();
  assert.match(h, /data-ts-route/);
  for (const w of [MWORDS.tsGuideTitle, MWORDS.tsGuideWhat, MWORDS.tsStepInstall, MWORDS.tsLinux, MWORDS.tsStepRestart, MWORDS.tsStepLink, MWORDS.tsSee])
    assert.ok(h.includes(w.replace(/'/g, "&#39;")) || h.includes(w), w);
  for (const c of [TS_LINUX_CMD, OPENRIG_RESTART_CMD]) assert.ok(h.includes(`data-copy="${c.replace(/&/g, "&amp;")}"`), `copyable: ${c}`);
  for (const u of [TS_MAC_URL, ONE_STUDIO_URL, TS_LOCK_URL]) assert.ok(h.includes(`href="${u}"`), u);
  // The order: install, restart, link; then the link form, before the command route.
  const at = (/** @type {string} */ s) => h.indexOf(s);
  assert.ok(at('data-ts-step="install"') < at('data-ts-step="restart"') && at('data-ts-step="restart"') < at('data-ts-step="link"'));
  assert.ok(at(KWORDS.linkTitle) > at('data-ts-step="link"') && at(KWORDS.linkTitle) < at(KWORDS.dialTitle), "Link by Tailscale name, then the command route");
  // No "ask your lead", no "join in Sign-ins", no "isn't set up": the person sets Tailscale up themselves, as the guide says.
  for (const w of [MWORDS.noTs, MWORDS.needTs, MWORDS.tsElsewhere("")]) assert.equal(h.includes(w), false, w);
  // Every line plain: no caveat words.
  for (const w of ["advanced", "workaround", "for now", "not supported", "unfortunately"]) assert.equal(h.toLowerCase().includes(w), false, w);
});

test("Studio itself on the tailnet with its devices listed: the device list, as before", async () => {
  const h = await draw({ ok: true, state: "connected", managedHere: true, peers: [{ name: "my-vps", dnsName: "my-vps.example.ts.net", online: true }] });
  assert.match(h, /data-peer="my-vps"/);
  assert.equal(/data-ts-guide/.test(h), false);
});

test("the guide leads, whatever Studio's own Tailscale says", async () => {
  for (const ts of [{ ok: false, status: 404 }, { ok: true, state: "not_set_up" }, { ok: true, state: "connected", managedHere: false }]) {
    const h = await draw(ts, { lead: "advisor-lead@kernel" });
    assert.match(h, /data-ts-guide/, JSON.stringify(ts));
    const at = (/** @type {string} */ x) => h.indexOf(x);
    assert.ok(at(KWORDS.linkTitle) >= 0 && at(KWORDS.linkTitle) < at(KWORDS.dialTitle), "Link on Tailscale first");
    for (const w of [MWORDS.noTs, MWORDS.tsElsewhere("advisor-lead")]) assert.equal(h.includes(w), false, w);
  }
});

test("a network that also has a Hosted machine: the guide, plus one line naming the other route", async () => {
  const h = await draw({ ok: false, status: 404 }, { machinesAnswer: { machines: [], hostedInNetwork: ["Hosted machine 1"] } });
  assert.match(h, /data-ts-guide/);
  assert.ok(h.includes(MWORDS.tsOrHosted("Hosted machine 1").replace(/'/g, "&#39;")) || h.includes(MWORDS.tsOrHosted("Hosted machine 1")));
  const none = await draw({ ok: false, status: 404 });
  assert.equal(/data-ts-or-hosted/.test(none), false, "no Hosted machine: no line");
});
