import test from "node:test";
import assert from "node:assert/strict";
import { fakeEl } from "./browser/tpl-string.mjs";
import place from "../web/places/accounts/index.mjs";

async function draw(provider, state, signedIn = true) {
  const el = fakeEl(), c = new AbortController();
  const current = { claude: { signedIn: false }, codex: { signedIn: false } };
  current[provider] = { signedIn, account: "rosa@example.invalid" };
  const seat = (id, checking) => ({ id, name: id, state: "running", about: { thisMachine: true, signinNeeded: provider, signinLost: !checking, signinChecking: checking } });
  const agents = state === "healthy" ? [] : state === "mixed" ? [seat("checking", true), seat("lost", false)] : [seat("lead", state === "checking")];
  const reads = {
    "/api/signin": { current, attempts: [], accounts: { [provider]: [{ accountId: provider + "-aaaaaaaaaaaa", label: "rosa@example.invalid", active: true }] } },
    "/api/signin/tailscale": { state: "connected", managedHere: true, listening: true },
    "/api/hosts/project-secrets": { state: "resolved", connected: true, references: [] },
    "/api/studio/place": { access: "owner" }, "/api/studio/agents": { agents },
  };
  const ctx = { workspace: "Harbor", live() {}, href: () => "/", go() {}, api: async (path, init = {}) => init.method === "POST" ? { ok: true, relaunched: [], woke: [] } : reads[path] ?? { ok: false, status: 404 } };
  await place.main(el, {}, ctx, c.signal);
  c.abort();
  return el.innerHTML.split("<article").find((h) => h.includes('id="acct-' + provider + '"')) ?? "";
}

for (const provider of ["claude", "codex"]) {
  test(provider + ": checking has one neutral state and no Sign in action", async () => {
    const html = await draw(provider, "checking");
    assert.match(html, /acct-state off/);
    assert.match(html, />Checking<\/span>/);
    assert.doesNotMatch(html, /Stopped working|>Signed in<\/span>|>Sign in again<\/button>/);
    assert.match(html, /Checking (Claude|Codex)'s sign-in on Harbor/);
  });
  test(provider + ": checking does not offer a fresh login when the credential read says signed out", async () => {
    const html = await draw(provider, "checking", false);
    assert.match(html, /acct-state off/);
    assert.doesNotMatch(html, />Sign in with (Claude|ChatGPT)<\/button>|Not signed in yet/);
  });
  test(provider + ": a newer error or expired checking window restores the loss and reauth action", async () => {
    const html = await draw(provider, "lost");
    assert.match(html, /acct-state bad/);
    assert.match(html, /Stopped working/);
    assert.match(html, />Sign in again<\/button>/);
    assert.doesNotMatch(html, /Checking (Claude|Codex)'s/);
  });
  test(provider + ": the healthy state stays plain signed in", async () => {
    const html = await draw(provider, "healthy");
    assert.match(html, /acct-state ok/);
    assert.match(html, />Signed in<\/span>/);
    assert.doesNotMatch(html, /Stopped working|Checking (Claude|Codex)'s/);
  });
  test(provider + ": another lost seat still needs reauth while one seat is checking", async () => {
    const html = await draw(provider, "mixed");
    assert.match(html, /acct-state bad/);
    assert.match(html, /Stopped working/);
    assert.match(html, />Sign in again<\/button>/);
  });
}
