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

test("the link starts any sign-in this machine still needs, not only the first: Home's line can ask for the lead's app while another is first", async () => {
  const both = { signin: { current: { claude: { signedIn: false }, codex: { signedIn: false } } }, roster: null, place: {} };
  assert.equal(startFromLink(both, "claude", NOW), "claude");
  assert.equal(startFromLink(both, "codex", NOW), "codex", "the lead's Codex sign-in, linked from Home, starts though Claude is first on Sign-ins");
  // Home's own line picks the lead's app here (a reviewer elsewhere needs Claude), and the link it gives starts that one.
  const { leadSigninOf } = await import("../web/places/home/index.mjs");
  const ro = { ok: true, agents: [{ id: "lead@kernel", rig: "kernel", app: "codex", about: { thisMachine: true } }, { id: "rev@team", rig: "team", app: "claude-code", about: { thisMachine: true } }] };
  const line = leadSigninOf(both.signin, ro, "lead@kernel");
  assert.equal(startFromLink({ ...both, roster: ro }, line, NOW), line, `Home's ${line} link starts it`);
});
