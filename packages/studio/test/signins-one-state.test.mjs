// On a Hosted machine, Sign-ins' Claude card said "Stopped working", the stopped sentence, "Signed in as Claude."
// and an old attempt's "The sign-in stopped before it finished." all at once, and named no account. One state at a time: a sign-in that
// stopped working leads with that and Sign in again; "Signed in as" names the account the Sign in app gives, never the app's own name.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const SRC = fs.readFileSync(new URL("../web/places/accounts/index.mjs", import.meta.url), "utf8");

test("'Signed in as' only with an account name; never 'Signed in as Claude.', never the chip's words twice", async () => {
  const { SIGNIN_WORDS: WORDS } = await import("../web/places/accounts/index.mjs");
  const signedIn = WORDS.claude.signedIn;
  // With no account and no time (a staged login), the line would only repeat the chip: "Signed in · Signed in."
  assert.equal(signedIn("", ""), "", "nothing beside the chip's own words");
  assert.equal(signedIn("ana@example.com", "3 Dec"), "Signed in as ana@example.com since 3 Dec.");
  assert.equal(signedIn("", "3 Dec"), "Signed in since 3 Dec.");
  assert.equal(WORDS.codex.signedIn(""), "", "Codex's card too"); assert.match(WORDS.codex.signedIn("Work"), /account called Work\./);
  assert.match(SRC, /P\.signedIn\(cur\.account \|\| active\?\.label \|\| "", when\(cur\.since\)\)/, "the account, else the active account's label; never the app's name");
});

test("a sign-in that stopped working shows that alone: no 'Signed in' line and no old attempt's failure line under the same chip (Claude and Codex)", () => {
  for (const p of ["claude", "codex"]) assert.match(SRC, new RegExp(`const h = heldBy\\(d\\.roster, "${p}", d\\.signin\\)(?:, stopped = h\\.lost\\.length > 0 && !!cur\\.signedIn;)`), `${p}: one stopped test`);
  assert.equal((SRC.match(/\$\{stopped \|\| !attemptAfter\(a, cur\) \? nothing : lastTry\(a, Boolean\(others\)\)\}/g) ?? []).length, 2);
  assert.equal((SRC.match(/\$\{stopped \? nothing : lineOf\(P\.signedIn\(/g) ?? []).length, 2);
  assert.equal((SRC.match(/stopped \? status\("bad", W\.stoppedChip\)/g) ?? []).length, 2, "the chip from the same test");
});

test("providers this machine's agents use first, in that order; one orange, the next needed sign-in; none when all are in", async () => {
  const { providersUsed, nextSignin, used, signinOrder, attemptAfter } = await import("../web/places/accounts/index.mjs");
  const seat = (app, more = {}) => ({ id: `${app}@t`, app, state: "running", about: { thisMachine: true, ...more } });
  const roster = { agents: [seat("codex"), seat("claude-code"), seat("codex")] };
  function out0(c, x) { return { claude: { signedIn: c }, codex: { signedIn: x } }; }
  assert.deepEqual(providersUsed(roster), ["codex", "claude"], "in the order its agents are listed, once each");
  assert.equal(providersUsed({ ok: false }), null, "unread: unknown");
  assert.equal(providersUsed({ agents: [] }), null, "no agents yet (a fresh machine): as unread");
  assert.equal(nextSignin({ roster: { agents: [] }, signin: { current: out0(false, false) } }), "claude", "a fresh machine: Claude's Sign in is the one orange");
  assert.equal(used("codex", { roster: { agents: [seat("claude-code")] } }), false);
  assert.equal(used("codex", { roster: { ok: false } }), true, "unread: nothing is judged unused");
  const out = out0;
  assert.equal(nextSignin({ roster: { agents: [seat("claude-code", { startedAt: "", signinNeeded: "claude" })] }, signin: { current: out(false, false) } }), "claude");
  assert.equal(nextSignin({ roster: { agents: [seat("claude-code")] }, signin: { current: out(true, false) } }), "", "Claude is in and no agent uses Codex: no orange at all");
  assert.equal(nextSignin({ roster: { ok: false }, signin: { current: out(true, false) } }), "codex", "agents unread: the page's order, as before");
  const order = signinOrder([{ id: "claude", urgent: false }, { id: "codex", urgent: true }, { id: "op", urgent: false }, { id: "ts", urgent: false }], { roster });
  assert.deepEqual(order.map((c) => c.id), ["codex", "claude", "op", "ts"]);
  assert.deepEqual(signinOrder([{ id: "claude", urgent: false }, { id: "codex", urgent: true }], { roster: { agents: [seat("claude-code")] } }).map((c) => c.id), ["claude", "codex"]);
  assert.equal(attemptAfter({ createdAt: "2026-12-10T00:33:00Z" }, { signedIn: true, since: "2026-12-10T01:00:00Z" }), false, "a leftover from before the sign-in: not shown");
  assert.equal(attemptAfter({ createdAt: "2026-12-10T01:30:00Z" }, { signedIn: true, since: "2026-12-10T01:00:00Z" }), true);
  assert.equal(attemptAfter({ createdAt: "2026-12-10T00:33:00Z" }, { signedIn: false }), true, "not signed in: the last try still says what happened");
  assert.match(SRC, /primary: false \/\* never the next needed sign-in: no orange \*\//, "1Password's Connect is never orange");
  assert.doesNotMatch(SRC, /join\(null\); \}, \{ primary: true, busy \}\)/, "nor Tailscale's Join");
});
