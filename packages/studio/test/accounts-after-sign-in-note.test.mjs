// Accounts' note after a sign-in starts the agents waiting for it: a start that went ahead with Core's unchecked warnings keeps them
// when another start fails (one sign-in, mixed results), beside the failed start's own message.
import test from "node:test";
import assert from "node:assert/strict";
import { afterSignInNote } from "../web/places/accounts/index.mjs";

const name = (seat) => seat.split("@")[0];
const warn = 'Required startup file "/dev/null" could not be verified; its availability is unknown.';

test("a mixed sign-in: one start fails, one goes ahead with warnings; the note says both", () => {
  const note = afterSignInNote([{ seat: "dev-qa@team", launched: true, warnings: [warn] }, { seat: "scout@team", launched: false, why: "Restore agent.md before starting." }], 0, name);
  assert.equal(note.bad, true);
  assert.match(note.text, /^scout didn't start\. Restart it from its page in Agents\./);
  assert.match(note.text, new RegExp(`For dev-qa, some of what it needs couldn't be checked first: ${warn.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
});

test("all started, one with warnings: the started line and its warnings; none failed reads as before", () => {
  const note = afterSignInNote([{ seat: "dev-qa@team", launched: true, warnings: [warn] }, { seat: "scout@team", launched: true }], 1, name);
  assert.equal(note.bad, undefined);
  assert.match(note.text, /^Started the 2 agents that were waiting for this sign-in\. For dev-qa, some of what it needs couldn't be checked first: .+ Told the agent that was waiting for this sign-in to carry on\.$/);
  assert.equal(afterSignInNote([{ seat: "scout@team", launched: false }], 0, name).text, "scout didn't start. Restart it from its page in Agents.");
});

// A token-backed card (Claude or Codex signed in with a token) still runs the after-sign-in start, so its note (what started, what
// couldn't be checked) is drawn there too, keyed as startWaiting keys it. The place has no DOM harness (accounts-signout.test.mjs), so
// this pins the page's source.
test("a token-backed card draws its after-sign-in note, as the other provider cards do", async () => {
  const fs = await import("node:fs");
  const page = fs.readFileSync(new URL("../web/places/accounts/index.mjs", import.meta.url), "utf8");
  assert.match(page, /const tokenCard = \(p, P\) => card\(p, P\.name, status\("ok", W\.token\.chip\), html`[^`]*\$\{say\(st\.notes\[p\]\)\}`\);/);
  assert.match(page, /if \(cur\.via === "token"\) return tokenCard\("claude", P\);/);
  assert.match(page, /if \(cur\.via === "token"\) return tokenCard\("codex", P\);/);
  assert.match(page, /st\.notes\[p\] = afterSignInNote\(/, "the note it draws is the one startWaiting stores");
});
