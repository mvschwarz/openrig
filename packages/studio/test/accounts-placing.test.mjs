// A Claude sign-in that worked but didn't become the agents' sign-in. The Sign in app saves the account, then puts it in place for the
// agents under Claude's own config lock. When that step fails (the lock stayed taken, or the config isn't JSON) or is half done, it says so
// on the attempt (activation "failed" | "unfinished"), and its Use puts the account in place and clears the word. A first sign-in on a
// fresh machine met this: the card said "Not signed in yet." and "aren't signed in to Claude any more ... after /logout", with only
// Sign out, and Home said the team needed Claude signed in. Now both say what happened and offer the one way on. Invented values.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { placingOf, SIGNIN_WORDS as W } from "../web/places/accounts/index.mjs";
import { todayTpl, TWORDS } from "../web/places/home/index.mjs";
import { toHtml } from "./browser/tpl-string.mjs";

const page = fs.readFileSync(new URL("../web/places/accounts/index.mjs", import.meta.url), "utf8");
const at = (m) => `2026-12-22T16:${m}:00.000Z`;
const attempt = (over = {}) => ({ attemptId: "a1", provider: "claude", status: "verified", createdAt: at("48"), accountId: "claude-aaaaaaaaaaaa", account: "maya@example.invalid", activation: "failed", ...over });
const read = (attempts, accounts = [{ accountId: "claude-aaaaaaaaaaaa", label: "maya@example.invalid", active: false }]) => ({ attempts, accounts: { claude: accounts }, current: { claude: { signedIn: false } } });

test("placingOf: only the latest Claude attempt, verified, with a failed or unfinished placement of a saved account that isn't the agents'", () => {
  assert.deepEqual(placingOf(read([attempt()]), "claude"), { accountId: "claude-aaaaaaaaaaaa", label: "maya@example.invalid", unfinished: false });
  assert.equal(placingOf(read([attempt({ activation: "unfinished" })]), "claude")?.unfinished, true);
  for (const activation of ["set", "not_requested", null, undefined]) assert.equal(placingOf(read([attempt({ activation })]), "claude"), null, String(activation));
  assert.equal(placingOf(read([attempt({ status: "failed" })]), "claude"), null, "a sign-in that failed isn't one waiting to be placed");
  assert.equal(placingOf(read([attempt()], [{ accountId: "claude-aaaaaaaaaaaa", label: "m", active: true }]), "claude"), null, "already the agents'");
  assert.equal(placingOf(read([attempt()], []), "claude"), null, "no saved account to put in place");
  const open = { attemptId: "a2", createdAt: at("50"), status: "waiting", activation: undefined, link: "https://claude.example.invalid/x", expiresAt: "2099-01-01T00:00:00.000Z" };
  assert.equal(placingOf(read([attempt(), attempt(open)]), "claude"), null, "a newer open sign-in leads");
  assert.equal(placingOf(read([attempt(), attempt({ attemptId: "a2", createdAt: at("50"), status: "verifying", activation: undefined })]), "claude"), null, "so does one being checked");
  // A later attempt that ended without placing an account never hides the earlier placement still waiting (CodeRabbit on #5331).
  for (const later of [{ status: "canceled" }, { status: "failed" }, { status: "waiting", link: "https://claude.example.invalid/x", expiresAt: at("49") }, { status: "verifying", stale: true }])
    assert.equal(placingOf(read([attempt(), attempt({ attemptId: "a2", createdAt: at("50"), activation: undefined, accountId: undefined, ...later })]), "claude")?.accountId, "claude-aaaaaaaaaaaa", JSON.stringify(later));
  assert.equal(placingOf(read([attempt(), attempt({ attemptId: "a2", createdAt: at("50"), activation: "set" })]), "claude"), null, "a later sign-in that placed its account ends the wait");
  assert.equal(placingOf(read([{ ...attempt(), provider: "codex" }]), "codex"), null, "Codex has no such step");
  assert.equal(placingOf(undefined, "claude"), null);
  // The label falls back to the attempt's account, then to nothing (the words then name no one).
  assert.equal(placingOf(read([attempt()], [{ accountId: "claude-aaaaaaaaaaaa", active: false }]), "claude")?.label, "maya@example.invalid");
});

test("the card: the placing state comes before 'Not signed in yet.' and the saved-copies line, with Try again (Use) or Finish", () => {
  assert.equal(W.claude.placingFailed("maya@example.invalid"), "Signed in as maya@example.invalid, but your agents couldn't switch to it yet.");
  assert.equal(W.claude.placingFailed(""), "Signed in, but your agents couldn't switch to it yet.");
  assert.equal(W.claude.placingUnfinished("maya@example.invalid"), "Switching your agents to maya@example.invalid stopped before it finished. Finish completes it.");
  assert.doesNotMatch(W.claude.placingUnfinished("maya@example.invalid"), /^Still|switching your agents to [^ ]+\.$/, "a half-done switch is never said as one under way");
  for (const w of [W.claude.placingFailed("x"), W.claude.placingUnfinished("x")]) assert.doesNotMatch(w, /any more|\/logout/i);
  const branch = page.indexOf('} else if (cur.signedIn !== true && placingOf(s, "claude")) {'), plain = page.indexOf("} else if (cur.signedIn === false) {");
  assert.ok(branch > 0 && branch < plain, "checked before the plain signed-out state, whose body has 'Not signed in yet.' and savedRows");
  const body = page.slice(branch, plain);
  assert.doesNotMatch(body, /P\.none|loginGone/, "nothing that says it ended elsewhere");
  // Each saved account keeps its Sign out while the placement waits (CodeRabbit on #5331), in savedRows' placing form: no "ended elsewhere" line.
  assert.match(body, /savedRows\(d, "claude", can, true\)/);
  assert.doesNotMatch(body, /savedRows\(d, "claude", can\)/);
  assert.match(page, /\$\{ours \|\| placing \? nothing : html`<p class="or-hint acct-say bad" role="status">\$\{W\.loginGone\(W\[p\]\.name\)\}<\/p>`\}/);
  assert.match(body, /act\("claude", "\/api\/signin\/use", \{ provider: "claude", accountId: pl\.accountId \}\)/, "the Sign in app's Use, for that account");
  assert.match(body, /pl\.unfinished \? P\.finishPlacing : W\.tryAgain/);
});

const base = { name: "Bench", lead: "advisor-lead@kernel", talk: "/t", apps: [], done: [], needs: 0, foot: "", ctx: { href: () => "/x" }, signin: "claude", signinOk: true, providers: ["claude"] };
test("Home: the sign-in worked, the agents aren't using it yet, and Sign-ins has the way on; never 'needs Claude signed in'", () => {
  for (const over of [{ blocked: true }, { blocked: false }, { blocked: true, noShell: true }]) {
    const h = toHtml(todayTpl({ ...base, ...over, placing: true }));
    assert.match(h, /data-today-placing/, JSON.stringify(over));
    assert.ok(h.includes(TWORDS.placing));
    assert.match(h, /href="\/accounts" data-today-signin-go/);
    assert.doesNotMatch(h, /signed in on this computer|signed in first|claude auth login|rig daemon stop/, "not the signed-out lines or their commands");
  }
  assert.equal(TWORDS.placing, "Your Claude sign-in worked, but your agents aren't using it yet.");
  // A team whose lead runs keeps its Ask box under the line.
  const up = toHtml(todayTpl({ ...base, placing: true, leadUp: true, signin: "" }));
  assert.match(up, /data-today-placing/); assert.match(up, /data-today-ask/, "the Ask box stays");
  // CONTROL: without it, the signed-out line as before.
  assert.doesNotMatch(toHtml(todayTpl({ ...base, blocked: true })), /data-today-placing/);
});

// While a saved Claude sign-in waits to become the agents' (placingOf), the card never also says "Signed in on this computer" from a seat
// the roster still reads as running: the placing line is the card's one state.
test("the card: no 'Signed in on this computer' chip while a sign-in waits to be placed", () => {
  assert.match(page, /seatSaysIn\(st\.data, p\) && !endedElsewhere\(st\.data, p\) && !placingOf\(st\.data\?\.signin, \/\*\* @type \{any\} \*\/ \(p\)\)/);
});

// The placing line stands for Claude only. A team that can't start for want of another provider (a Codex team) still says that one's own
// step, and while the team can't start nothing offers the Ask box.
test("Home: a Codex team that can't start keeps its Codex step beside the Claude placing line, and no Ask box while it can't start", () => {
  const codex = toHtml(todayTpl({ ...base, providers: ["codex"], signin: "codex", blocked: true, placing: true, leadUp: null }));
  assert.match(codex, /data-today-placing/);
  assert.match(codex, /data-today-signedout>[^<]*needs Codex signed in/, "the Codex team's own line stays"); assert.match(codex, /data-today-restart/);
  assert.doesNotMatch(codex, /data-today-ask/, "the team can't start: no Ask box");
  const claude = toHtml(todayTpl({ ...base, blocked: true, placing: true, leadUp: null }));
  assert.match(claude, /data-today-placing/); assert.doesNotMatch(claude, /data-today-signedout|data-today-ask/, "Claude's own block is the placing line, and no Ask box");
  const both = toHtml(todayTpl({ ...base, providers: [], blocked: true, placing: true, leadUp: null }));
  assert.match(both, /data-today-signedout>[^<]*needs Codex signed in/); assert.doesNotMatch(both, /Claude Code or|claude auth login|data-today-ask/, "Codex still needed; Claude isn't asked again");
});

test("CodeRabbit on #5331: mid-placement the Sign in app reads Claude's status as unknown (signedIn: null, its journal exists); the placing state still leads, on Sign-ins and Home", async () => {
  const { waitsToPlace } = await import("../web/places/accounts/index.mjs");
  const mid = { ...read([attempt({ activation: "unfinished" })]), current: { claude: { signedIn: null } } };
  assert.equal(waitsToPlace(mid), true, "signedIn null (pre.4's signin_controller: mid-change reads unknown) with an unfinished placement");
  assert.equal(waitsToPlace(read([attempt()])), true, "signedIn false, as before");
  assert.equal(waitsToPlace({ ...read([attempt()]), current: { claude: { signedIn: true } } }), false, "signed in: the signed-in card, never the placing one");
  assert.equal(waitsToPlace({ ...read([attempt({ activation: "set" })]), current: { claude: { signedIn: null } } }), false, "unknown with no placement: 'Couldn't check', as before");
  assert.ok(page.includes('} else if (cur.signedIn !== true && placingOf(s, "claude")) {'), "Sign-ins: Finish for signedIn false or null");
  const home = fs.readFileSync(new URL("../web/places/home/index.mjs", import.meta.url), "utf8");
  assert.match(home, /placing = signinOk && waitsToPlace\(si\);/, "Home's notice from the same rule");
});
