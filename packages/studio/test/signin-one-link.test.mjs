// @ts-check
// A one-click chain: ONE link, /accounts?start=<provider>, lands on Sign-ins with the sign-in already started, through the page's own
// start, once; and Home doesn't say the lead is "ready" while it can't run.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { startFromLink, takeStartParam } from "../web/places/accounts/index.mjs";

const NOW = Date.parse("2026-12-12T05:00:00Z");
const need = (p) => ({ signin: { current: { [p]: { signedIn: false } } }, roster: null, place: {} });

test("the link starts only the sign-in this machine still needs, once, never beside one that's open", () => {
  assert.equal(startFromLink(need("claude"), "claude", NOW), "claude");
  assert.equal(startFromLink(need("codex"), "codex", NOW), "codex");
  assert.equal(startFromLink({ signin: { current: { claude: { signedIn: true }, codex: { signedIn: true } } } }, "claude", NOW), "", "already signed in: nothing");
  assert.equal(startFromLink(need("claude"), "codex", NOW), "", "not the one needed: nothing");
  assert.equal(startFromLink(need("claude"), "vercel", NOW), "", "unknown values do nothing");
  assert.equal(startFromLink(need("claude"), null, NOW), "");
  assert.equal(startFromLink({ signin: { ok: false, status: 403 } }, "claude", NOW), "", "a refused or failed read: nothing");
  assert.equal(startFromLink({ signin: { operatorManaged: true, message: "x" } }, "claude", NOW), "", "a read with no accounts in it: nothing");
  const open = { signin: { current: { claude: { signedIn: false } }, attempts: [{ provider: "claude", status: "waiting", link: "https://claude.ai/x", createdAt: "2026-12-12T04:59:00Z", expiresAt: "2026-12-12T05:10:00Z" }] } };
  assert.equal(startFromLink(open, "claude", NOW), "", "one is open: show it, never a second");
  const finishing = { signin: { current: { claude: { signedIn: false } }, attempts: [{ provider: "claude", status: "verifying", createdAt: "2026-12-12T04:59:00Z" }] } };
  assert.equal(startFromLink(finishing, "claude", NOW), "", "one is finishing");
  // A Claude sign-in waiting to be put in place keeps its Finish or Try again: a stale ?start=claude never starts a login over it (CodeRabbit
  // on #5331). Codex's link is unchanged.
  const placing = { signin: { current: { claude: { signedIn: false }, codex: { signedIn: false } }, accounts: { claude: [{ accountId: "claude-aaaaaaaaaaaa", label: "m", active: false }] },
    attempts: [{ provider: "claude", attemptId: "a1", status: "verified", activation: "failed", accountId: "claude-aaaaaaaaaaaa", createdAt: "2026-12-12T04:50:00Z" }] } };
  assert.equal(startFromLink(placing, "claude", NOW), "", "a placement waits: no new Claude login");
  assert.equal(startFromLink({ signin: { ...placing.signin, attempts: [{ ...placing.signin.attempts[0], activation: "set" }] } }, "claude", NOW), "claude", "CONTROL: placed, so a needed sign-in still starts");
});

test("the link's provider is read once and taken off the address at once (a reload or Back never starts a second)", () => {
  const saved = { location: globalThis.location, history: globalThis.history };
  let replaced = "";
  globalThis.location = /** @type {any} */ ({ href: "https://box.example/accounts?start=claude&x=1#top" });
  globalThis.history = /** @type {any} */ ({ state: null, replaceState: (_s, _t, u) => { replaced = u; } });
  try {
    assert.equal(takeStartParam(), "claude");
    assert.equal(replaced, "/accounts?x=1#top");
  } finally { Object.assign(globalThis, saved); }
});

test("Sign-ins starts it through the button's own start (the same act and body), after the first read", () => {
  const src = fs.readFileSync(new URL("../web/places/accounts/index.mjs", import.meta.url), "utf8");
  assert.ok(src.includes("let want = takeStartParam();"));
  assert.ok(src.includes('if (want && !signal.aborted) { const p = startFromLink(st.data, want); want = ""; if (p) act(p, "/api/signin/start", startBody(p)); }'));
});
