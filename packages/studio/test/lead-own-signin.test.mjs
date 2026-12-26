// For half a minute after a verified sign-in every page could say "Your team starts once its lead is signed in · Go to Sign-ins": the
// host's own answer can lag the person's sign-in, and the Sign in app's CLI status lags a fresh one. The page's own read of the Sign in app
// (the attempt verified, activation 'set') makes the team read as starting.
import test from "node:test";
import assert from "node:assert/strict";
import { withOwnSignin, ownSigninLanded, OWN_SIGNIN_FRESH_MS, teamWait, _forgetOwnSignin } from "../web/places/agents/index.mjs";
test.beforeEach(() => _forgetOwnSignin());

const NOW = Date.parse("2026-12-23T16:07:20Z");
const set = (at = "2026-12-23T16:07:11Z", extra = {}) => ({ provider: "claude", status: "verified", activation: "set", verifiedAt: at, ...extra });

test("ownSigninLanded: the CLI's yes, a token, or a Claude sign-in verified with its login set just now; never an old, unset or other app's", () => {
  assert.equal(ownSigninLanded({ current: { claude: { signedIn: true } } }, "claude", NOW), true);
  assert.equal(ownSigninLanded({ current: { claude: { signedIn: true, via: "token" } } }, "claude", NOW), true);
  assert.equal(ownSigninLanded({ current: { claude: { signedIn: null } }, attempts: [set()] }, "claude", NOW), true, "status unknown mid-change: the attempt");
  assert.equal(ownSigninLanded({ current: { claude: { signedIn: false } }, attempts: [set()] }, "claude", NOW), true, "status lagging: the fresh attempt");
  assert.equal(ownSigninLanded({ current: { claude: { signedIn: null } }, attempts: [set(new Date(NOW - OWN_SIGNIN_FRESH_MS - 1000).toISOString())] }, "claude", NOW), false, "too old");
  assert.equal(ownSigninLanded({ attempts: [set(undefined, { activation: "not_requested" })] }, "claude", NOW), false, "another account: the agents' login isn't it");
  assert.equal(ownSigninLanded({ attempts: [set(undefined, { status: "waiting" })] }, "claude", NOW), false);
  assert.equal(ownSigninLanded({ attempts: [set(undefined, { provider: "codex" })] }, "claude", NOW), false, "another app's");
  assert.equal(ownSigninLanded({ attempts: [{ provider: "codex", status: "verified", verifiedAt: "2026-12-23T16:07:11Z" }] }, "codex", NOW), true, "Codex has no activation");
  assert.equal(ownSigninLanded(null, "claude", NOW), false);
});

test("withOwnSignin: a lead not up and not signed in per the host, signed in per the page's own read, reads as starting with the short retry", async () => {
  const r = { agents: [], why: "x", leadNotUp: true, leadApp: "claude" };
  const asked = [];
  const ctx = (answer) => ({ api: async (path, o) => { asked.push([path, o?.fresh === true]); return answer; } });
  const now = { current: { claude: { signedIn: true } } };
  const out = await withOwnSignin(r, ctx(now));
  assert.equal(out.leadStarting, true); assert.equal(out.leadSignedIn, true);
  assert.equal(teamWait(out), "coming");
  assert.deepEqual(asked, [["/api/signin", true]], "one fresh read of the Sign in app");
  _forgetOwnSignin();   // a sign-in this page saw is kept (lead-first-minute); these cases start from none
  assert.equal(teamWait(await withOwnSignin(r, ctx({ current: { claude: { signedIn: false } } }))), "idle", "not signed in: the idle line");
  assert.equal(teamWait(await withOwnSignin(r, { api: async () => { throw new Error("down"); } })), "idle", "a failed read changes nothing");
  // Nothing to ask: already starting, listed, or no lead app known.
  asked.length = 0;
  for (const x of [{ ...r, leadSignedIn: true }, { ...r, leadStarting: true }, { ...r, leadNotUp: false }, { ...r, agents: [{ id: "a" }] }, null]) assert.equal(await withOwnSignin(x, ctx(now)), x);
  assert.deepEqual(asked, []);
  _forgetOwnSignin();
  // The lead's app not named (the host's read failed, or before Core answered): either app's sign-in counts.
  assert.equal((await withOwnSignin({ ...r, leadApp: undefined }, ctx(now))).leadStarting, true);
});
