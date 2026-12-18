// Nothing asks the person to do Studio's work. An agent still showing Claude's login banner is started or
// woken by Studio itself once Claude is signed in (the Agents list asks the host's after-sign-in, as Sign-ins does), so its line clears
// by itself; and an open Codex code checks itself instead of "Come back and check". Invented accounts and times.
import test from "node:test";
import assert from "node:assert/strict";
import { signinAskDue, SIGNIN_ASK_MS } from "../web/places/agents/views.mjs";
import { EWORDS, sayOf } from "../web/places/agents/everything.mjs";
import accounts, { codeToCheck } from "../web/places/accounts/index.mjs";

const NOW = Date.parse("2026-12-12T09:00:00Z");

test("the banner's line asks nothing of the person", () => {
  assert.equal(sayOf("Not logged in · Please run /login"), EWORDS.signinWait);
  assert.equal(EWORDS.signinWait, "Waiting for Claude to be signed in. Once it is, this clears by itself.");
  assert.doesNotMatch(EWORDS.signinWait, /send it a message/i);
});

test("the Agents list asks the host only while a row shows the banner, at most once a minute, and never again after a refusal", () => {
  const st = { at: 0, refused: false };
  assert.equal(signinAskDue([EWORDS.signinWait, "Building the page"], st, NOW), true);
  assert.equal(signinAskDue(["Building the page", undefined], st, NOW), false, "no banner: no ask");
  assert.equal(signinAskDue([EWORDS.signinWait], { at: NOW - SIGNIN_ASK_MS + 1, refused: false }, NOW), false, "asked within the minute");
  assert.equal(signinAskDue([EWORDS.signinWait], { at: NOW - SIGNIN_ASK_MS, refused: false }, NOW), true, "a minute later, again");
  assert.equal(signinAskDue([EWORDS.signinWait], { at: 0, refused: true }, NOW), false, "a viewer the host refused isn't asked for again");
  assert.equal(SIGNIN_ASK_MS, 60_000);
});

test("an open Codex code checks itself, whoever started it; an expired, finished or Claude's attempt doesn't", () => {
  const code = (/** @type {any} */ o = {}) => ({ attemptId: "c1", provider: "codex", status: "waiting", link: "https://auth.openai.com/codex/device", userCode: "WXYZ-12345",
    expiresAt: new Date(NOW + 600_000).toISOString(), createdAt: new Date(NOW - 60_000).toISOString(), by: "sam@example.com", ...o });
  const d = (/** @type {any} */ a, place = { role: "owner" }) => ({ signin: { attempts: [a] }, place });
  assert.equal(codeToCheck(d(code()), NOW)?.attemptId, "c1", "the owner's open code");
  const collab = { signin: { attempts: [code({ by: "rosa@example.com" })], viewer: "sam@example.com", owner: false }, place: { access: "collaborator" } };
  assert.equal(codeToCheck(collab, NOW)?.attemptId, "c1", "someone else's open code, on a collaborator's page");
  assert.equal(codeToCheck(d(code({ expiresAt: new Date(NOW - 1).toISOString() })), NOW), null, "expired");
  assert.equal(codeToCheck(d(code({ status: "verifying" })), NOW), null, "already being finished");
  assert.equal(codeToCheck(d(code({ provider: "claude" })), NOW), null, "Claude's attempt has its own paste step");
  assert.equal(codeToCheck({ signin: { attempts: [] } }, NOW), null);
  assert.equal(codeToCheck(null, NOW), null);
});

test("the Codex step says the page notices, and keeps Check as a manual fallback", async () => {
  const src = await import("node:fs").then((fs) => fs.readFileSync(new URL("../web/places/accounts/index.mjs", import.meta.url), "utf8"));
  assert.match(src, /back: "This page notices when you're done\.", check: "Check"/);
  assert.doesNotMatch(src, /Come back and check/);
  assert.ok(accounts, "the place still loads");
});
