// Whose account each agent uses (Studio shows it): About says "Signed in with <account> · added by <adder>", from
// this machine's Sign in list (its runtime's active account, addedBy and viewer) read fresh, so it follows a Use. Nothing when it isn't known.
import test from "node:test";
import assert from "node:assert/strict";
import { toHtml } from "./browser/tpl-string.mjs";
import { signinLine, aboutSignin, aboutCards } from "../web/places/agents/agent-page.mjs";

const ROSA = "rosa@harbor.invalid", SAM = "sam@harbor.invalid";
const agent = (app = "claude-code", about = {}) => ({ id: "lead@harbor", name: "lead", app, state: "running", about: { runtime: app, thisMachine: true, ...about } });
const list = (o = {}) => ({ viewer: SAM, owner: false, current: { claude: { signedIn: true, account: ROSA }, codex: { signedIn: true } },
  accounts: { claude: [{ accountId: "claude-aaaaaaaaaaaa", label: ROSA, active: true, addedBy: ROSA }, { accountId: "claude-bbbbbbbbbbbb", label: "sam.work@harbor.invalid", active: false, addedBy: SAM }],
    codex: [{ accountId: "codex-aaaaaaaaaaaa", label: "Harbor team", active: true, addedBy: SAM }] }, ...o });

test("the line names the runtime's active account and who added it ('you' for the viewer)", () => {
  assert.equal(signinLine(agent(), list()), `Signed in with ${ROSA} · added by ${ROSA}`);
  assert.equal(signinLine(agent("codex"), list()), "Signed in with Harbor team · added by you");
  assert.equal(signinLine(agent(), list({ viewer: null, owner: true })), `Signed in with ${ROSA} · added by ${ROSA}`, "a local owner (no viewer)");
  const none = list(); none.accounts.claude[0].addedBy = null;
  assert.equal(signinLine(agent(), none), `Signed in with ${ROSA}`, "no adder recorded: the account only, nothing invented");
  const old = list(); delete old.viewer; delete old.owner;
  assert.equal(signinLine(agent(), old), `Signed in with ${ROSA}`, "an older Sign in: no adder words");
});

test("nothing when it isn't known: another machine, another runtime, a token, the other sign-in, signed out, a refused read", () => {
  assert.equal(signinLine(agent("claude-code", { thisMachine: null }), list()), null);
  assert.equal(signinLine(agent("terminal"), list()), null);
  assert.equal(signinLine(agent(), list({ current: { claude: { signedIn: true, via: "token" } } })), null);
  assert.equal(signinLine(agent(), list({ accounts: { claude: [], claudeOther: true } })), null);
  assert.equal(signinLine(agent(), list({ current: { claude: { signedIn: false } } })), null);
  assert.equal(signinLine(agent(), { ok: false, status: 403, why: "Only this box's owner can sign its agents in." }), null);
  assert.equal(signinLine(agent(), null), null);
});

test("About has the line's place, hidden until it's known; it follows a Use on the next read", async () => {
  const html = toHtml(aboutCards(agent(), { lead: null, href: () => "/" }, { APP: { "claude-code": "Claude" }, appIcon: () => "", machine: "harbor-box" }));
  assert.match(html, /<\/div><p class="v2a-said" data-about-signin hidden><\/p><div class="v2a-aboutacts"/);
  let answer = list();
  const reads = [], ctx = { api: async (path, init) => { reads.push([path, init.fresh]); return answer; } };
  const el = { textContent: "", hidden: true }, c = new AbortController();
  await aboutSignin(/** @type {any} */ (el), agent(), ctx, c.signal);
  assert.deepEqual([el.textContent, el.hidden], [`Signed in with ${ROSA} · added by ${ROSA}`, false]);
  // Sam Uses his own account on Sign-ins; the next About draw reads again.
  answer = list({ current: { claude: { signedIn: true, account: "sam.work@harbor.invalid" } } });
  answer.accounts.claude = answer.accounts.claude.map((x) => ({ ...x, active: !x.active }));
  await aboutSignin(/** @type {any} */ (el), agent(), ctx, c.signal);
  assert.deepEqual([el.textContent, el.hidden], ["Signed in with sam.work@harbor.invalid · added by you", false]);
  assert.deepEqual(reads, [["/api/signin", true], ["/api/signin", true]], "a fresh read each time");
  answer = { ok: false, status: 403 };
  await aboutSignin(/** @type {any} */ (el), agent(), ctx, c.signal);
  assert.deepEqual([el.textContent, el.hidden], ["", true], "unknown again: nothing said");
  // Another machine's agent: no read at all.
  await aboutSignin(/** @type {any} */ (el), agent("claude-code", { thisMachine: false }), ctx, c.signal);
  assert.equal(reads.length, 3);
});
