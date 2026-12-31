// Codex's own /logout left a stored copy of the login, refresh token
// included): Accounts gets a Sign out for the account the agents use, on the Claude and Codex cards. It asks first (it stops the agents
// now), calls Sign in's POST /api/signin/signout, which removes every stored copy of that login (the sign-in service's signout, tested
// on its own side), and then says where to end the sign-in at the provider, in plain words. The Accounts place
// has no DOM test harness, so this pins the page's source; the real-browser check is done by hand on a test machine.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const page = fs.readFileSync(new URL("../web/places/accounts/index.mjs", import.meta.url), "utf8");

test("Sign out sits on the agents' account of both cards, asks first, and calls the declared verb with that account", () => {
  assert.equal((page.match(/\$\{signOutBtn\("(claude|codex)", active \?\? /g) || []).length, 2, "on the Claude and the Codex card (the agents' account, or the other sign-in)");
  assert.equal((page.match(/\$\{can \? signOutAsk\("(claude|codex)", active \?\? OTHER_ROW\) : nothing\}/g) || []).length, 2, "each with its confirm, for the owner only");
  assert.match(page, /st\.signingOut\[p\] = x\.accountId; paint\(\);/, "the first click only asks");
  assert.match(page, /act\(p, "\/api\/signin\/signout", \{ provider: p, accountId: x\.accountId \}/, "the confirm sends exactly {provider, accountId}");
  assert.match(page, /linkBtn\(W\.cancel, \(\) => \{ delete st\.signingOut\[p\]; paint\(\); \}/, "Cancel changes nothing");
});

test("the words by provider, and no advice that doesn't work", () => {
  assert.match(page, /signOut: "Sign out"/);
  // ChatGPT's Log out of all devices doesn't cover Codex CLI (OpenAI's help article), so it's never advised.
  assert.doesNotMatch(page, /ChatGPT's Settings › Security › Log out of all devices/);
  assert.doesNotMatch(page, /chatgpt\.com\/#settings\/Security/);
  // A running Claude agent stops at once: "keep it until they restart" is never said for Claude.
  assert.doesNotMatch(page.slice(page.indexOf("claude: (/** @type {string} */ who, /** @type {boolean} */ ends)"), page.indexOf("logOutAll:")), /keep it until they restart/);
  assert.match(page, /`Sign out of \$\{who\}\? This ends the sign-in at OpenAI too\. Agents already running may keep working for a little while before OpenAI stops them\. Agents that need Codex won't work until you sign in again\.`/);
  assert.match(page, /`Sign out of \$\{who\}\? This ends the sign-in at Anthropic too\. Agents using it can't use Claude from then on: they'll answer "Not logged in" until you sign in again\.`/, "the Claude confirm");
  assert.match(page, /`Signed out of \$\{who\}, and the sign-in was ended at OpenAI, so no saved copy can start an agent\. Agents already running may keep working for a little while before OpenAI stops them\.`/);
  assert.match(page, /`Signed out of \$\{who\}, and the sign-in was ended at Anthropic\. Agents that were using it now answer "Not logged in" until you sign in again\.`/, "the Claude done line");
  assert.doesNotMatch(page, /stop now|Agents using it stopped|stop using it/, "a Claude agent isn't stopped by a sign-out, it answers 'Not logged in'");
  assert.match(page, /"We couldn't confirm this sign-in has ended at OpenAI\. Nothing was removed from this machine\. Check this machine is online, then sign out again\."/);
  assert.match(page, /including your own laptop and phone/, "what Log out of all devices also does");
  assert.doesNotMatch(page, /20 minutes/, "one sighting doesn't support a figure");
  assert.match(page, /Ask your OpenRig operator to remove/, "which operator");
  assert.match(page, /href: "https:\/\/claude\.ai\/settings\/account"/);
  assert.doesNotMatch(page, /was signed out in a terminal, so its saved sign-in was removed/, "never inferred");
  assert.match(page, /note\.link \? html` <a class="or-link" href=\$\{note\.link\.href\} target="_blank" rel="noopener noreferrer">/, "the link opens the provider in a new tab");
});

test("the confirm says 'ends it at the provider' only when this box's Sign in does (accounts.signoutEnds)", () => {
  assert.match(page, /const ends = st\.data\?\.signin\?\.accounts\?\.signoutEnds === true;/);
  assert.match(page, /x\.active \? W\.signOutAsk\[p\]\(who, ends\) : ends \? W\.signOutAskSavedEnds\[p\]\(who\) : W\.signOutAskSaved\(who\)/);
});

test("signed out with saved copies still here: said plainly, each with Sign out and NO Use", () => {
  assert.equal((page.match(/\$\{savedRows\(d, "(claude|codex)", can\)\}/g) || []).length, 2, "on both cards' signed-out state");
  const rows = page.slice(page.indexOf("const savedRows = "), page.indexOf("const accountRows = "));
  assert.match(rows, /W\.loginGone\(W\[p\]\.name\)/);
  assert.match(page, /`Your agents aren't signed in to \$\{name\} any more\. That can happen after \/logout in a terminal\. These saved sign-ins are still on this machine:`/, "the saved-copies line");
  assert.match(page, /`Sign out of \$\{who\}\? Its saved sign-in is removed from this machine\.`/, "as written");
  assert.match(rows, /signOutBtn\(p, x\)/);
  assert.match(rows, /ours \? btn\(W\.use,/, "Use only after this page's own Sign out; a login ended elsewhere gets Sign out only");
  assert.match(rows, /\$\{ours \|\| placing \? nothing : html`<p class="or-hint acct-say bad" role="status">\$\{W\.loginGone/, "the 'ended elsewhere' line only when no sign-out was recorded here, and never while a placement waits");
  assert.match(page, /x\.active \? W\.signOutAsk\[p\]\(who, ends\) : ends \? W\.signOutAskSavedEnds\[p\]\(who\) : W\.signOutAskSaved\(who\)/, "the saved-copy confirm doesn't claim the agents stop");
});

test("never 'signed out' when a copy was left; a login that came back is said; the other sign-in has a Sign out", () => {
  const done = page.slice(page.indexOf("const doneNote = "), page.indexOf("const OTHER_ROW = "));
  assert.match(done, /if \(so\.complete === false && left > 0\) return \{ text: W\.signedOutIncomplete\(/, "an incomplete sign-out is said as one");
  assert.match(page, /is signed out of your agents, but \$\{n\} saved \$\{n === 1 \? "copy" : "copies"\} couldn't be removed from this machine\./);
  assert.equal((page.match(/\$\{active\?\.cameBack \? say\(\{ text: W\.cameBack\(/g) || []).length, 2, "came back, on both cards");
  assert.match(page, /claudeOther === true \? OTHER_ROW/, "Sign out for the other Claude sign-in");
  assert.match(page, /active \?\? \(otherKey\(d\) \? OTHER_ROW : null\)/, "and for the other Codex sign-in when it is a key (the sign-in service's codexOtherKind)");
  assert.match(page, /const OTHER_ROW = \{ accountId: "other"/, "sent as accountId 'other' (Sign in's signout_other)");
  assert.match(page, /Removed your agents' key from this machine\. To stop the key working anywhere, delete it in your OpenAI console\./, "the API-key line");
});

test("still signed in is said as such, and a copy count only when there are copies", () => {
  const done = page.slice(page.indexOf("const doneNote = "), page.indexOf("const OTHER_ROW = "));
  assert.match(done, /if \(so\.stillActive\) return \{ text: W\.stillSignedIn\(/);
  assert.match(done, /if \(so\.complete === false && left > 0\)/);
  assert.doesNotMatch(done, /Math\.max\(1/, "never '1 saved copy' that isn't there");
  assert.match(page, /`Your agents are still signed in as \$\{who\}\. Restart them, then sign out again\.`/, "the still-signed-in line");
});

// The done line follows Core's one identity rule. Its branches run here for real: doneNote's own
// source, with stand-in words that name the line chosen.
const doneSrc = page.slice(page.indexOf("const doneNote = "), page.indexOf("const OTHER_ROW = "));
const BY_PROVIDER = ["otherOut", "signedOut", "settingsPath", "otherLink", "signedOutLink", "ended", "notConfirmed", "removedUnconfirmed", "removeAnywayAsk", "notConfirmedTail"];
const Wstub = new Proxy({}, { get: (_, k) => BY_PROVIDER.includes(k)
  ? new Proxy({}, { get: (_, p) => (["signedOut", "ended", "removedUnconfirmed", "removeAnywayAsk"].includes(k) ? (who) => `${k}.${String(p)}(${who})` : `${k}.${String(p)}`) })
  : k === "codex" || k === "claude" ? { name: k === "codex" ? "Codex" : "Claude" }
  : typeof k === "string" && !["couldnt", "otherChanged"].includes(k) ? (...a) => `${k}(${a.join(",")})` : k });
const st = { anyway: {}, anywayAsk: {} };
const doneNote = new Function("W", "st", `${doneSrc}; return doneNote;`)(Wstub, st);
const text = (so, p = "codex") => doneNote(p, so, "A", "acct-A")?.text;

test("the done line for each sign-out result", () => {
  assert.equal(text({ complete: true, label: "A" }), "signedOut.codex(A)", "an older Sign in: this machine only");
  assert.equal(text({ complete: false, kept: 1, unchecked: 1, unsure: 0, label: "A" }), "signedOutIncomplete(A,2,settingsPath.codex)");
  assert.equal(text({ complete: false, kept: 0, unchecked: 0, unsure: 2, label: "A" }), "signedOutUnsure(A) unsureKept(2)", "another person's sign-in kept: never 'ask to remove'");
  assert.equal(text({ complete: false, kept: 1, unchecked: 0, unsure: 1, label: "A" }), "signedOutIncomplete(A,1,settingsPath.codex) unsureKept(1)");
  assert.equal(text({ stillActive: true, complete: false, label: "A" }), "stillSignedIn(A)");
  assert.equal(text({ other: true, removedActive: false }), "otherChanged", "no longer 'Couldn't check'");
  assert.equal(text({ other: true, removedActive: true, kept: 0, unchecked: 0 }), "otherOut.codex");
  assert.equal(text({ other: true, removedActive: true, kept: 0, unchecked: 2 }), "otherKeyLeft(2)", "an API key: one combined line");
  assert.equal(text({ other: true, removedActive: true, kept: 1, unchecked: 0 }, "claude"), "otherOut.claude otherLeft(1)");
  assert.match(page, /Delete the key in your OpenAI console so no copy works anywhere, and ask your OpenRig operator to remove/, "the API-key line");
});

test("came back says no cause; an unreadable Codex sign-in gets its line and no Sign out", () => {
  assert.match(page, /cameBack: \(\/\*\* @type \{string\} \*\/ who\) => `\$\{who\} is signed in again on this machine\. Restart your agents, then sign out again\.`/);
  assert.doesNotMatch(page, /an agent that was still running renewed its sign-in/);
  assert.match(page, /const otherKey = \(d\) => d\.signin\?\.accounts\?\.codexOther === true && d\.signin\?\.accounts\?\.codexOtherKind !== "unreadable";/);
  assert.equal((page.match(/\$\{notASignin\(d\)\}/g) || []).length, 2, "said on the Codex card, signed in or not");
});

test("a sign-in that can't be told apart says so in its own words", () => {
  assert.match(page, /a\.ambiguous === true \? W\.ambiguous\(a\.account \|\| W\.codex\.name\) : REASON\[a\.reason\]/);
  assert.match(page, /can't be told apart from \$\{who\}, which is already saved for the same ChatGPT workspace, so it wasn't saved\./);
});

test("the done line follows what Sign in did at the provider, and 'remove anyway' is offered only after a not-confirmed one", () => {
  assert.equal(text({ complete: true, label: "A", revoke: "ended" }), "ended.codex(A)");
  assert.equal(text({ complete: true, label: "A", revoke: "ended" }, "claude"), "ended.claude(A)");
  assert.equal(text({ complete: true, label: "A", revoke: "none" }), "nothingOnline(A)");
  assert.equal(st.anyway.codex, undefined);
  assert.equal(text({ complete: false, label: "A", revoke: "notConfirmed", removedActive: false }), "notConfirmed.codex", "never 'signed out'");
  assert.deepEqual(st.anyway.codex, { accountId: "acct-A", who: "A" }, "the second choice is offered for that account");
  assert.equal(text({ complete: true, label: "A", revoke: "removedUnconfirmed", removedActive: true }), "removedUnconfirmed.codex(A)");
  assert.equal(st.anyway.codex, undefined, "and then it's gone");
  // a remove-anyway that left something never says "Removed"; what it left first, then that it wasn't confirmed.
  assert.equal(text({ complete: false, label: "A", revoke: "removedUnconfirmed", removedActive: true, kept: 1 }), "signedOutIncomplete(A,1,settingsPath.codex) notConfirmedTail.codex");
  assert.equal(text({ complete: false, label: "A", revoke: "removedUnconfirmed", removedActive: false, stillActive: true }, "claude"), "stillSignedIn(A) notConfirmedTail.claude");
  assert.equal(text({ complete: false, label: "A", revoke: "removedUnconfirmed", unsure: 1 }), "signedOutUnsure(A) unsureKept(1) notConfirmedTail.codex");
  assert.equal(text({ other: true, revoke: "removedUnconfirmed", removedActive: true, kept: 1, unchecked: 0 }, "claude"), "otherOut.claude otherLeft(1) notConfirmedTail.claude");
  assert.equal(text({ other: true, revoke: "removedUnconfirmed", removedActive: false }, "claude"), "otherChanged", "nothing removed: no 'Removed'");
  assert.equal(text({ other: true, revoke: "removedUnconfirmed", removedActive: true, kept: 0, unchecked: 0 }, "claude"), "removedUnconfirmed.claude(A)");
  assert.equal(text({ other: true, revoke: "ended", removedActive: true, kept: 0, unchecked: 0 }, "claude"), "ended.claude(your agents' Claude sign-in)");
  const offer = page.slice(page.indexOf("const anywayOffer = "), page.indexOf("const OTHER_ROW = "));
  assert.match(offer, /\{ provider: p, accountId: o\.accountId, anyway: true \}/, "sends anyway:true, after its own confirm");
  assert.match(offer, /W\.removeAnywayAsk\[p\]\(o\.who\)/);
  assert.equal((page.match(/\$\{anywayOffer\("(claude|codex)"\)\}/g) || []).length, 2, "on both cards");
  assert.match(page, /Remove \$\{who\} from this machine without confirming the sign-in has ended at OpenAI\? Agents already running may keep using it until they restart\. Other saved copies may still work until the sign-in expires, and Studio can't end it later\./);
});

test("a saved account and the outside-page Claude sign-in are asked about as ended at the provider too", () => {
  const ask = page.slice(page.indexOf("const signOutAsk = "), page.indexOf("const signOutAsk = ") + 900);
  assert.match(ask, /x\.accountId === "other" \? \(ends && W\.otherAskEnds\[p\]\) \|\| W\.otherAsk\[p\] : x\.active \? W\.signOutAsk\[p\]\(who, ends\) : ends \? W\.signOutAskSavedEnds\[p\]\(who\) : W\.signOutAskSaved\(who\)/);
  assert.match(page, /`Sign out of \$\{who\}\? This ends the sign-in at OpenAI too, and its saved sign-in is removed from this machine\.`/);
  assert.match(page, /`Sign out of \$\{who\}\? This ends the sign-in at Anthropic too, and its saved sign-in is removed from this machine\.`/);
  assert.match(page, /otherAskEnds: \{ claude: "Sign out of your agents' Claude sign-in that was set up outside this page\? This ends the sign-in at Anthropic too\. Agents using it can't use Claude from then on: they'll answer \\"Not logged in\\" until you sign in again\." \}/);
  assert.doesNotMatch(page, /otherAskEnds: \{[^}]*codex/, "an API key has nothing online to end: its own words stay");
});

test("an account name left in the agents' settings, or a settings file that's a link, each says what happened", () => {
  assert.equal(text({ complete: false, accountLeft: true, label: "A" }, "claude"), "accountLeft(A,Claude)", "not the vague 'Couldn't check'");
  assert.equal(text({ complete: false, configUnreadable: true, label: "A" }, "claude"), "configLinked(Claude)", "nothing removed blind, said");
  assert.equal(text({ complete: false, configUnreadable: true, accountLeft: true, label: "A" }, "claude"), "configLinked(Claude)", "the link explains both");
  assert.equal(text({ other: true, removedActive: true, kept: 0, unchecked: 0, accountLeft: true }, "claude"), "otherOut.claude accountLeftTail(Claude)", "the other sign-out no longer ignores it");
  assert.equal(text({ complete: false, label: "A" }, "claude"), "couldnt", "with neither field, as before");
  assert.match(page, /is signed out of your agents, but the account's name is still in their \$\{app\} settings\. Try again in a minute\./);
  assert.match(page, /settings file on this machine can't be read as a plain file \(it may be a link\), so Studio can't tell who they're signed in as, and nothing was removed\. Ask your OpenRig operator to make it a plain file\./, "a link, a folder or a file Sign in can't open");
});
