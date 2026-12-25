// Sign out ends a sign-in at the provider, so it never lands where the person's last click was: after a failed "Sign in again" the card
// re-rendered and "Sign out" sat where "Check" had been (seen on a Hosted first run). Sign out is always the card's last action; the pasted
// code field is a one-time code, so a browser never offers to save it as a password.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fakeEl } from "./browser/tpl-string.mjs";
import place from "../web/places/accounts/index.mjs";

async function draw(provider, seats) {
  const el = fakeEl(), c = new AbortController();
  const current = { claude: { signedIn: false }, codex: { signedIn: false } };
  current[provider] = { signedIn: true, account: "rosa@example.invalid" };
  const reads = {
    "/api/signin": { current, attempts: [], accounts: { [provider]: [{ accountId: provider + "-aaaaaaaaaaaa", label: "rosa@example.invalid", active: true }] } },
    "/api/signin/tailscale": { state: "connected", managedHere: true, listening: true },
    "/api/hosts/project-secrets": { state: "resolved", connected: true, references: [] },
    "/api/studio/place": { access: "owner" }, "/api/studio/agents": { agents: seats },
  };
  const ctx = { workspace: "Harbor", live() {}, href: () => "/", go() {}, api: async (path, init = {}) => init.method === "POST" ? { ok: true } : reads[path] ?? { ok: false, status: 404 } };
  await place.main(el, {}, ctx, c.signal); c.abort();
  return el.innerHTML.split("<article").find((h) => h.includes('id="acct-' + provider + '"')) ?? "";
}
const acts = (h) => [...h.matchAll(/data-act="([^"]+)"/g)].map((m) => m[1]);

for (const provider of ["claude", "codex"]) {
  test(`${provider}: Sign out is the last action, with or without Sign in again (a seat checking hides it)`, async () => {
    const checking = [{ id: "lead", name: "lead", state: "running", app: provider === "claude" ? "claude-code" : "codex", about: { thisMachine: true, signinNeeded: provider, signinChecking: true } }];
    for (const seats of [[], checking]) {
      const a = acts(await draw(provider, seats));
      assert.ok(a.includes("signout"), JSON.stringify(a));
      assert.equal(a.at(-1), "signout", `Sign out last: ${JSON.stringify(a)}`);
      assert.notEqual(a[0], "signout", "never the first action, the spot Check held");
    }
  });
}

test("the pasted code field is a one-time code, never a password to save", () => {
  const src = fs.readFileSync(new URL("../web/places/accounts/index.mjs", import.meta.url), "utf8");
  assert.match(src, /id="acct-claude-code" type="password" autocomplete="one-time-code"/);
});
