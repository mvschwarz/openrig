// Core's own Studio on a person's computer has no sign-in of its own (the Sign in app isn't set up there), and Sign-ins said Claude was
// "Not available on this machine yet. It comes with the next update." while the person's team ran on Claude. There the
// agents use the coding agent's own sign-in on this computer: the card says that, and how to change it. 1Password keeps its own line.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const page = fs.readFileSync(new URL("../web/places/accounts/index.mjs", import.meta.url), "utf8");

test("no Sign in app here: Claude's and Codex's cards say the agents use that app's own sign-in, and how to change it", () => {
  assert.ok(page.includes('ownSignin: (/** @type {string} */ app, /** @type {string} */ how) => `Your agents use ${app}\'s own sign-in on this computer. To change it, sign in again with ${how} in a terminal.`,'));
  assert.ok(page.includes('if (s?.ok === false && s.kind === "not_set_up") return card("claude", P.name, null, html`<p>${W.ownSignin("Claude Code", "/login in Claude Code")}</p>`, { what: "" });'));
  assert.ok(page.includes('if (s?.ok === false && s.kind === "not_set_up") return card("codex", P.name, null, html`<p>${W.ownSignin("Codex", "codex login")}</p>`, { what: "" });'));
  assert.doesNotMatch(page, /card\("(?:claude|codex)", P\.name, null, html`<p>\$\{W\.op\.notHere\}/, "never 'not available yet' for the agents' own coding agent");
  assert.ok(page.includes('notHere: "Not available on this machine yet. It comes with the next update." },'), "1Password's line is unchanged");
});

// A Studio with no Sign in app answers /api/signin with kind "signin_unset" (server/host.mjs SIGNIN_UNSET), not
// "not_set_up", so the page took its unset branch and drew Claude and Codex as quiet cards ("Your agents use this Claude account." and
// nothing else). That branch now says the agents use the coding agent's own sign-in too, with no line naming no account.
test("the host's signin_unset (no Sign in app): Claude and Codex say their own sign-in; a fleet machine with no agents here stays quiet", () => {
  assert.ok(page.includes('const own = (/** @type {"claude" | "codex"} */ k) => ownHere ? card(k, W[k].name, null, html`<p>${k === "claude" ? W.ownSignin("Claude Code", "/login in Claude Code") : W.ownSignin("Codex", "codex login")}</p>`, { what: "" }) : quiet(k);'));
  assert.ok(page.includes(': unset ? [own("claude"), own("codex"),'), "the unset branch draws them");
  assert.ok(page.includes("const ownHere = !(hasPaired(d?.paired) && runsNoAgents(d?.roster));"));
  assert.doesNotMatch(page, /unset \? \[quiet\("claude"\), quiet\("codex"\)/);
});
