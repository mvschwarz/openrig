// The provider's `off: true` means joining from Studio isn't switched on: it never ran Tailscale, so the card must not say Tailscale
// is off (it may well be running). Invented values.
import test from "node:test";
import assert from "node:assert/strict";
import { toHtml, fakeEl } from "./browser/tpl-string.mjs";
import place from "../web/places/accounts/index.mjs";

test("joining from Studio switched off: said as that, never as Tailscale being off", async () => {
  const reads = { "/api/signin": { box: "harbor-box", current: {}, attempts: [], accounts: { claude: [], codex: [] } },
    "/api/signin/tailscale": { state: "not_set_up", off: true }, "/api/hosts/project-secrets": { state: "unconfigured" }, "/api/studio/place": { access: "owner" } };
  const el = fakeEl(), c = new AbortController();
  el.ownerDocument = { createElement: () => ({ style: {}, parentNode: null, _$litPart$: { _$AI: (v) => { el.innerHTML = toHtml(v); } } }) };
  await place.main(el, {}, { live: () => {}, href: () => "/", go: () => {}, api: async (p) => reads[p] ?? { ok: false, status: 404 } }, c.signal);
  c.abort();
  const card = el.innerHTML.split("<article").find((h) => h.includes('id="acct-ts"')) ?? "";
  assert.match(card, /Joining a Tailscale network from Studio isn(&#39;|')t switched on for this machine/);
  assert.doesNotMatch(card, /Tailscale is turned off/);
  assert.match(card, /<\/span>Not set up<\/span>/);
});
