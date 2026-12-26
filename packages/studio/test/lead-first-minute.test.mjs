// The first minute after a verified sign-in, through the page's real roster(). The pages could keep "Your team starts once its lead is
// signed in · Go to Sign-ins" for up to a minute, and the idle back-off (5, 10, 20, 40 s) could draw the composer half a minute after the
// team was listed. Whatever the host's read says in that minute (lead not up, or a read that failed outright), a sign-in the Sign in app
// verified just now reads as starting, with the short follow; a slow Sign in app never holds the page; and no re-read waits longer than
// the plain back-off (5, 10, 20, 40, 60 s) would, so the composer is never later.
import test from "node:test";
import assert from "node:assert/strict";
import { roster, teamWait, unavailableWords, leadWaitMs, teamWaitMs, OWN_SIGNIN_READ_MS, LEAD_WAIT_FAST_TRIES } from "../web/places/agents/index.mjs";
import { LWORDS } from "../web/places/agents/locations.mjs";

const verified = () => ({ current: { claude: { signedIn: null }, codex: { signedIn: false } },
  attempts: [{ provider: "claude", status: "verified", activation: "set", verifiedAt: new Date(Date.now() - 2000).toISOString() }] });
test.beforeEach(async () => (await import("../web/places/agents/index.mjs"))._forgetOwnSignin());
const ctxOf = (agents, signin) => ({ api: async (path) => path.startsWith("/api/studio/agents") ? agents : typeof signin === "function" ? signin() : signin });

test("the host's roster read failed (ok:false) and the sign-in verified just now: 'Your team is starting', with the fast follow", async () => {
  const rs = await roster(ctxOf({ ok: false, status: 503, why: "This machine isn't answering." }, verified()), undefined);
  assert.equal(rs.ok, false); assert.equal(rs.leadStarting, true, JSON.stringify(rs));
  assert.equal(teamWait(rs), "coming", "every 5-15 s, never the idle back-off");
  assert.equal(unavailableWords(rs, rs.why, true), LWORDS.leadStarting);
});

test("the host says the lead isn't up and names its app; the sign-in verified just now: starting", async () => {
  const rs = await roster(ctxOf({ agents: [], why: "x", leadNotUp: true, leadApp: "claude" }, verified()), undefined);
  assert.equal(rs.leadStarting, true); assert.equal(teamWait(rs), "coming");
  assert.equal(unavailableWords(rs, rs.why, true), LWORDS.leadStarting);
});

test("no sign-in yet: the not-signed-in words, and the failed read still says it tries again by itself", async () => {
  const none = { current: { claude: { signedIn: false } }, attempts: [] };
  const idle = await roster(ctxOf({ agents: [], why: "x", leadNotUp: true, leadApp: "claude" }, none), undefined);
  assert.equal(idle.leadStarting, undefined); assert.equal(teamWait(idle), "idle"); assert.equal(unavailableWords(idle, idle.why, false), LWORDS.leadNotUp);
  const failed = await roster(ctxOf({ ok: false, status: 503, why: "This machine isn't answering." }, none), undefined);
  assert.equal(teamWait(failed), "coming"); assert.match(unavailableWords(failed, failed.why, true), /tries again/i);
});

test("a Sign in app that answers late: this read goes on without it, and the next read says starting (the late answer is kept)", async () => {
  let answer;
  const late = { api: async (p) => (p.startsWith("/api/studio/agents") ? { agents: [], why: "x", leadNotUp: true, leadApp: "claude" } : new Promise((ok) => { answer = ok; })) };
  const t0 = Date.now();
  const first = await roster(late, undefined);
  assert.ok(Date.now() - t0 < OWN_SIGNIN_READ_MS + 500); assert.equal(first.leadStarting, undefined, "not yet");
  answer(verified()); await new Promise((r) => setTimeout(r, 10));
  const next = await roster(late, undefined);
  assert.equal(next.leadStarting, true, "the late answer was kept");
});

test("a Sign in app that doesn't answer never holds the page: the roster comes back within OWN_SIGNIN_READ_MS", async () => {
  const t0 = Date.now();
  const rs = await roster(ctxOf({ agents: [], why: "x", leadNotUp: true, leadApp: "claude" }, () => new Promise(() => {})), undefined);
  assert.ok(Date.now() - t0 < OWN_SIGNIN_READ_MS + 500, `${Date.now() - t0} ms`);
  assert.equal(rs.leadNotUp, true);
});

test("timing pin: no follow re-read waits longer than the plain back-off (5, 10, 20, 40, 60 s), and for about 5 minutes none waits over 15 s", () => {
  const before = (n) => Math.min(5_000 * 2 ** n, 60_000);
  for (let n = 0; n < 40; n++) { assert.ok(leadWaitMs(n) <= before(n), `try ${n}: ${leadWaitMs(n)} > ${before(n)}`); assert.ok(teamWaitMs(n) <= before(n)); }
  let at = 0;
  for (let n = 0; n < LEAD_WAIT_FAST_TRIES; n++) { assert.ok(leadWaitMs(n) <= 15_000); at += leadWaitMs(n); }
  assert.ok(at >= 4.5 * 60_000, `the fast follow lasts about 5 minutes (${at} ms)`);
  // So a team listed at any moment in those minutes is drawn within 15 s.
});

// "Starting" at +3 s could flip back to the not-signed-in words at +11 s and later: the page's own read ran past its cap each time while
// the machine started its team, though the Sign in app said verified on every read. Seen once, kept.
test("a sign-in seen landed is kept: a later read that times out (or a later roster read) still says starting, and doesn't ask again", async () => {
  const { _forgetOwnSignin } = await import("../web/places/agents/index.mjs");
  _forgetOwnSignin();
  let asks = 0;
  const host = { agents: [], why: "The Studio's team couldn't be read.", leadNotUp: true };   // no leadApp, as the first reads can be
  const first = await roster({ api: async (p) => (p.startsWith("/api/studio/agents") ? host : (asks++, verified())) }, undefined);
  assert.equal(first.leadStarting, true); assert.equal(asks, 1);
  const t0 = Date.now();
  const hung = { api: async (p) => (p.startsWith("/api/studio/agents") ? host : (asks++, new Promise(() => {}))) };
  const again = await roster(hung, undefined);
  assert.equal(again.leadStarting, true, "kept, though the Sign in app doesn't answer now");
  assert.equal(teamWait(again), "coming"); assert.equal(unavailableWords(again, again.why, true), LWORDS.leadStarting);
  assert.ok(Date.now() - t0 < 200, "no wait at all"); assert.equal(asks, 1, "not asked again");
  _forgetOwnSignin();
});

test("not kept past OWN_SIGNIN_FRESH_MS after the verify: an old sign-in seen once doesn't hold 'starting' forever", async () => {
  const { _forgetOwnSignin, OWN_SIGNIN_FRESH_MS } = await import("../web/places/agents/index.mjs");
  _forgetOwnSignin();
  const old = { current: { claude: { signedIn: null } }, attempts: [{ provider: "claude", status: "verified", activation: "set", verifiedAt: new Date(Date.now() - OWN_SIGNIN_FRESH_MS + 50).toISOString() }] };
  const host = { agents: [], why: "x", leadNotUp: true, leadApp: "claude" };
  assert.equal((await roster(ctxOf(host, old), undefined)).leadStarting, true, "still fresh: starting");
  await new Promise((r) => setTimeout(r, 120));
  const none = { current: { claude: { signedIn: false } }, attempts: [] };
  assert.equal((await roster(ctxOf(host, none), undefined)).leadStarting, undefined, "past its window: asked again, and it says not signed in");
  _forgetOwnSignin();
});

// The read isn't cancelled by a redraw, so each follow starting its own would pile up against a hung Sign in app.
test("one sign-in read in flight for the page: six roster reads against a hung Sign in app start one read", async () => {
  let reads = 0, answer;
  const hung = { api: async (p) => (p.startsWith("/api/studio/agents") ? { agents: [], why: "x", leadNotUp: true, leadApp: "claude" } : (reads++, new Promise((ok) => { answer = ok; }))) };
  for (let i = 0; i < 6; i++) await Promise.race([roster(hung, undefined), new Promise((r) => setTimeout(r, 20))]);
  assert.equal(reads, 1, "the same read shared");
  answer(verified()); await new Promise((r) => setTimeout(r, 10));
  assert.equal((await roster(hung, undefined)).leadStarting, true, "its answer kept");
  assert.equal(reads, 1, "latched: no new read");
});

// Core restarted 15 s after the sign-in, and the roster answered {agents: [], why: ""} (no leadNotUp, no ok:false) for a few seconds. A
// kept sign-in checked after the kind of read was passed over: the lead's page said "This Studio doesn't list this agent", stopped
// following, and the composer never came without a reload. A kept sign-in now holds whatever the roster read says, and the page keeps
// following.
test("a sign-in kept: every unlisted read in a Core restart's sequence (lead not up, a why, an empty answer, lead not up again) says starting and keeps following", async () => {
  let asks = 0;
  const seq = [
    { agents: [], why: "The Studio's team couldn't be read.", leadNotUp: true },   // +0 to +7 s
    { agents: [], why: "The Studio's team couldn't be read." },                    // +10 s
    { agents: [], why: "" },                                                       // +14 to +21 s: Core restarting
    { agents: [], workspace: "w", canSend: true },                                 // no why key at all
    { agents: [], why: "x", leadNotUp: true },                                     // +25 to +37 s
  ];
  for (const host of seq) {
    const rs = await roster({ api: async (p) => (p.startsWith("/api/studio/agents") ? host : (asks++, verified())) }, undefined);
    assert.equal(rs.leadStarting, true, JSON.stringify(host));
    assert.equal(teamWait(rs), "coming", `keeps following: ${JSON.stringify(host)}`);
    assert.equal(unavailableWords(rs, rs.why, true), LWORDS.leadStarting);
  }
  assert.equal(asks, 1, "the sign-in read once, then kept");
});

test("no sign-in kept: an empty answer is left as it is (a Studio with no lead says noLead, and is never made 'starting')", async () => {
  const none = { current: { claude: { signedIn: false } }, attempts: [] };
  const empty = await roster(ctxOf({ agents: [], why: "" }, none), undefined);
  assert.equal(empty.leadStarting, undefined);
  const { _forgetOwnSignin } = await import("../web/places/agents/index.mjs");
  await roster(ctxOf({ agents: [], why: "x", leadNotUp: true }, verified()), undefined);   // a sign-in now kept
  const noLead = await roster(ctxOf({ agents: [], why: "No chat provider is configured.", noLead: true }, verified()), undefined);
  assert.equal(noLead.leadStarting, undefined, "a Studio with no lead of its own is never 'starting'");
  _forgetOwnSignin();
});
