// Sign-ins shows only the coding providers the machine's team uses: a Claude team never reads "Codex isn't signed in here".
import test from "node:test";
import assert from "node:assert/strict";
import { shownProvider } from "../web/places/accounts/index.mjs";

const team = (...apps) => ({ roster: { agents: apps.map((app, i) => ({ id: `a${i}@t`, app, state: "running", about: { thisMachine: true } })) }, signin: { current: {} } });

test("a Claude-only team shows Claude, not Codex; the other services always show", () => {
  const d = team("claude-code");
  assert.equal(shownProvider("claude", d), true);
  assert.equal(shownProvider("codex", d), false);
  for (const s of ["github", "op", "vercel", "ts"]) assert.equal(shownProvider(s, d), true, s);
});

test("a provider signed in anyway, a seat waiting on it, or a team not known yet: it shows", () => {
  assert.equal(shownProvider("codex", { ...team("claude-code"), signin: { current: { codex: { signedIn: true } } } }), true);
  const waiting = team("claude-code"); waiting.roster.agents.push({ id: "x@t", state: "running", about: { thisMachine: true, signinNeeded: "codex" } });
  assert.equal(shownProvider("codex", waiting), true);
  assert.equal(shownProvider("codex", { roster: { agents: [] }, signin: {} }), true, "no agents yet: nothing judged unused");
});

test("a team whose agents run another runtime uses neither Claude nor Codex: no Claude sign-in suggested; one with no runtime said is unknown", async () => {
  const { providersUsed } = await import("../web/places/accounts/index.mjs");
  assert.deepEqual(providersUsed({ agents: [{ id: "a@t", app: "gemini-cli", about: { thisMachine: true } }] }), []);
  assert.equal(providersUsed({ agents: [{ id: "a@t", about: { thisMachine: true } }] }), null);
});

test("a Claude team's Codex card still shows while part of the team is unread, saved accounts remain, or an attempt is open", () => {
  const d = team("claude-code");
  assert.equal(shownProvider("codex", { ...d, roster: { ...d.roster, unreadRigs: [{ rig: "other" }] } }), true, "an unread rig may use Codex");
  assert.equal(shownProvider("codex", { ...d, signin: { current: {}, accounts: { codex: [{ id: "acct-1" }] } } }), true, "saved accounts keep their Sign out");
  for (const status of ["waiting", "verifying"]) {
    assert.equal(shownProvider("codex", { ...d, signin: { current: {}, attempts: [{ provider: "codex", status, createdAt: "2026-12-25T10:00:00Z" }] } }), true, status);
  }
  assert.equal(shownProvider("codex", { ...d, signin: { current: {}, attempts: [{ provider: "codex", status: "failed", createdAt: "2026-12-25T10:00:00Z" }], accounts: { codex: [] } } }), false, "nothing left to manage");
});
