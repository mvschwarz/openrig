// Where a lead isn't signed in, Studio points to its own Accounts sign-in. Claude: under its own
// "Not logged in · Please run /login" in Conversation. Codex: a seat waiting at Codex's sign-in has no Conversation yet (no resume
// token), so its agent page says it, from Core's own startup state. Invented nodes.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { aboutOf } from "../server/host.mjs";
import { SIGNIN_HINT, isNotSignedInBanner, signedInNow } from "../web/places/agents/signin-banner.mjs";

const CORE_SIGNIN = "Startup requires attention: Codex needs you to sign in or configure provider credentials. Open this seat's terminal and complete Codex's sign-in prompt.";
test("aboutOf: a Codex seat waiting at its own sign-in, in Core 0.7.26's words, is flagged; nothing else is", () => {
  assert.equal(aboutOf({ runtime: "codex", startupStatus: "attention_required", latestError: CORE_SIGNIN }).signinNeeded, "codex");
  for (const n of [{ runtime: "codex", startupStatus: "ready", latestError: CORE_SIGNIN }, { runtime: "codex", startupStatus: "attention_required", latestError: "Startup requires attention: a trust prompt" },
    { runtime: "codex", startupStatus: "attention_required", latestError: null }, { runtime: "claude-code", startupStatus: "attention_required", latestError: CORE_SIGNIN }, {}])
    assert.equal(aboutOf(n).signinNeeded, null, JSON.stringify(n));
});
test("the words, and the Conversation hint is only under the WHOLE banner", () => {
  assert.equal(SIGNIN_HINT.claude, "This agent isn't signed in to Claude."); assert.equal(SIGNIN_HINT.codex, "This agent isn't signed in to Codex.");
  assert.equal(SIGNIN_HINT.link, "Sign in from Sign-ins →");   // Accounts is "Sign-ins"
  assert.equal(isNotSignedInBanner("Not logged in · Please run /login"), true);
  assert.equal(isNotSignedInBanner("I'm not logged in, so please run /login for me"), false, "a reply that only mentions it gets no hint");
  const page = readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  // Only under the newest banner turn, and only the link: the banner's own line already says it.
  assert.match(page, /const signinHint = \(m\) => !claudeNow && m === lastBanner && a\.app === "claude-code" && m\.from === "agent" && isNotSignedInBanner\(m\.text\)\s*\? html`<p class="sub" data-signin-hint style="margin:4px 0 0"><a class="lnk" href="\/accounts">\$\{SIGNIN_HINT\.link\}<\/a><\/p>`/);
  assert.match(page, /lastBanner = messages\.findLast\(\(m\) => bannerWords\(a\.app, m\)\) \?\? null;\s*const keys = messageKeys\(messages\);/, "the newest banner, found as the thread draws");
  assert.match(page, /\$\{signinHint\(m\)\}<\/div>`;/, "every message row asks; only that one answers");
  // Team recovery: one line for both providers, "stopped working" when Core says the sign-in it had was refused.
  assert.match(page, /const need = a\.about\?\.signinNeeded === "claude" \|\| a\.about\?\.signinNeeded === "codex" \? a\.about\.signinNeeded : null/);
  assert.match(page, /need \? html`<p class="v2a-note" role="status" data-signin-hint>\$\{signinLine\(need, lost\)\}/, "both providers' lead pages say it");
  assert.match(page, /href="\/accounts">\$\{SIGNIN_HINT\.link\}/);
  // One more clause follows after it (the Conversation tab redraws into the recorded conversation); the hint still goes first.
  assert.match(page, /followConversation\(el\.querySelector\("#anow"\), a, ctx, signal, \{(?:\s*\/\/[^\n]*)*\s*onConversation: \(\) => \{ drawTabs\(\); el\.querySelector\("\[data-signin-hint\]"\)\?\.remove\(\);/, "and the Codex hint goes when Conversation comes");
});

// After signing in on Accounts, the agent page still said "This agent isn't signed in to Claude." The Conversation
// keeps Claude's old "Not logged in" message and Core's startup fact can outlive the sign-in, so both lines now ask Accounts' own answer.
test("the sign-in lines show only while Accounts doesn't read the provider as signed in; an unreadable answer keeps them", () => {
  assert.equal(signedInNow({ claude: { signedIn: true } }, "claude"), true);
  assert.equal(signedInNow({ codex: { via: "token" } }, "codex"), true, "a token sign-in counts, as on Accounts");
  for (const cur of [null, undefined, {}, { claude: { signedIn: false } }, { claude: { signedIn: "yes" } }, { codex: { signedIn: true } }])
    assert.equal(signedInNow(cur, "claude"), false, JSON.stringify(cur));
  const page = readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  // One read of Accounts' answer per page, the Sign in app's GET /api/signin (the Accounts page's own read), shared by both lines.
  assert.match(page, /ctx\.api\("\/api\/signin", \{ signal \}\)/);
  assert.match(page, /signinReads\.set\(signal, r\)/);
  // The header line goes once Accounts says signed in; the Conversation's lines go at once, and redraws don't bring them back.
  assert.match(page, /if \(!signal\.aborted && signedInNow\(cur, need\)\) clearHead\(\);/);
  assert.match(page, /const clearHead = \(\) => \{ el\.querySelector\("\.v2a-note\[data-signin-hint\]"\)\?\.remove\(\); if \(a\.about\) delete a\.about\.signinNeeded; drawLimit\(\); \};/);
  assert.match(page, /claudeNow = signedInNow\(cur, "claude"\); if \(claudeNow\) cv\.querySelectorAll\("\[data-signin-hint\]"\)\.forEach\(\(n\) => n\.remove\(\)\)/);
});

// After the sign-in, the lead's message from before it still read "Not logged in · Please run /login",
// a command the person can't run in Studio, with nothing plain beside it. The message itself now reads in plain words.
test("Claude's banner reads as plain words in the Conversation, true before and after a sign-in; other messages are as they were", async () => {
  const { bannerWords } = await import("../web/places/agents/signin-banner.mjs");
  assert.equal(bannerWords("claude-code", { from: "agent", text: "Not logged in · Please run /login" }), "Claude wasn't signed in here yet, so this agent couldn't answer.");
  assert.equal(bannerWords("claude-code", { from: "agent", text: "I'm not logged in, so please run /login for me" }), null, "a reply that mentions it is as written");
  assert.equal(bannerWords("claude-code", { from: "me", text: "Not logged in · Please run /login" }), null, "the person's own words stay theirs");
  assert.equal(bannerWords("codex", { from: "agent", text: "Not logged in · Please run /login" }), null, "Claude Code's banner only");
  const page = readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.match(page, /const body = \(m\) => bannerWords\(a\.app, m\) \? html`<span class="sub" data-banner>\$\{bannerWords\(a\.app, m\)\}<\/span>`/, "the Conversation draws it");
});
