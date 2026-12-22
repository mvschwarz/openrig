// Sign-ins' GitHub card: the agents' own GitHub sign-in on this machine, through the Sign in app's GitHub routes
// (GET /api/signin/dev/github, POST …/start {}, POST …/signout {}). Every state the provider sends is said as what it is: not set up, gh not
// installed, a device sign-in waiting (GitHub's page and the code), signed in as an account (and git not using it), a saved login GitHub
// didn't confirm, signed out (and how the last sign-in ended), and a read that failed. Invented values.
import test from "node:test";
import assert from "node:assert/strict";
import { toHtml, fakeEl } from "./browser/tpl-string.mjs";
import place, { SERVICES } from "../web/places/accounts/index.mjs";

const GH = "/api/signin/dev/github";
const IN = { box: "harbor-box", current: { claude: { signedIn: true, account: "rosa@harbor.invalid" }, codex: { signedIn: true } }, attempts: [],
  accounts: { claude: [{ accountId: "claude-aaaaaaaaaaaa", label: "rosa@harbor.invalid", active: true }], codex: [{ accountId: "codex-aaaaaaaaaaaa", label: "Harbor team", active: true }] } };
const world = (gh, o = {}) => ({ "/api/signin": IN, "/api/signin/tailscale": { state: "signed_out", loginUrl: null }, "/api/hosts/project-secrets": { state: "unconfigured" },
  "/api/studio/place": { access: "owner" }, ...(gh === undefined ? {} : { [GH]: gh }), ...o });

/** Every button's click handler in a drawn template, by its data-act, in the order drawn (as signins-cards walks them). */
function handlers(v, out = []) {
  if (!v || typeof v !== "object") return out;
  if (v._$litType$) { v.values.forEach((x, i) => { if (typeof x === "function" && /@click=$/.test(v.strings[i]) && /data-act=$/.test(v.strings[i - 1] ?? "")) out.push({ act: v.values[i - 1], fn: x }); else handlers(x, out); }); return out; }
  if (Array.isArray(v.values) && typeof v.values[2] === "function") { [...v.values[0]].forEach((x, i) => handlers(v.values[2](x, i), out)); return out; }
  if (typeof v[Symbol.iterator] === "function") for (const x of v) handlers(x, out);
  return out;
}
/** The page kept open: the GitHub card's HTML, the POSTs sent, and press(act). `reads` may change as POSTs answer. */
async function open(reads, onPost = (_path, _body, _reads) => ({ ok: true })) {
  const el = fakeEl(), c = new AbortController(), posts = [];
  let last = null; el.ownerDocument = { createElement: () => ({ style: {}, parentNode: null, _$litPart$: { _$AI: (v) => { last = v; el.innerHTML = toHtml(v); } } }) };
  const ctx = { live: () => {}, href: () => "/", go: () => {}, api: async (path, init = {}) => {
    if (init.method === "POST") { posts.push({ path, body: init.body }); return onPost(path, init.body, reads); }
    return reads[path] ?? { ok: false, status: 404 }; } };
  await place.main(el, {}, ctx, c.signal);
  const settle = () => new Promise((r) => setTimeout(r, 10));
  const card = () => el.innerHTML.split("<article").find((h) => h.includes('id="acct-github"')) ?? "";
  return { el, get posts() { return posts.filter((x) => x.path.startsWith(GH)); }, c, card, has: (a) => card().includes(`data-act="${a}"`),
    press: async (a) => { const h = handlers(last).find((x) => x.act === a); assert.ok(h, `a button with data-act="${a}"`); h.fn({ target: {}, currentTarget: {} }); await settle(); } };
}
const chip = (h) => /<span class="or-status acct-state ([a-z]+)"><span class="or-dot [a-z]+"><\/span>([^<]+)<\/span>/.exec(h)?.slice(1) ?? [];

test("GitHub is a service on Sign-ins, after Claude and Codex, with GitHub's mark; never urgent, never the one orange", async () => {
  assert.deepEqual([...SERVICES], ["claude", "codex", "github", "op", "vercel", "ts"]);
  const p = await open(world({ state: "signed_out" })); p.c.abort();
  assert.match(p.card(), /<h2 id="acct-github-h">GitHub<\/h2><span class="acct-what">Your agents use GitHub to read your code and push their changes\.<\/span>/);
  assert.match(p.card(), /<span class="or-logo md acct-logo"[^>]*><svg/);
  assert.doesNotMatch(p.card(), /acct-card urgent|or-btn primary/);
});

test("each state the Sign in app sends, said as what it is", async () => {
  const cases = /** @type {[string, any, string[], RegExp][]} */ ([
    ["not set up", { state: "not_set_up" }, ["off", "Not set up"], /<p>Signing in to GitHub isn't set up on this machine\.<\/p>/],
    ["an older Sign in without the routes (404)", undefined, ["off", "Not set up"], /<p>Signing in to GitHub isn't set up on this machine\.<\/p>/],
    ["gh not installed", { state: "not_installed" }, ["off", "Not installed"], /<p>GitHub's command-line tool \(gh\) isn't installed on this machine\. Install it from cli\.github\.com \(on a Mac: brew install gh\), then come back here\.<\/p>/],
    ["signed out", { state: "signed_out" }, ["off", "Not signed in"], /<p>Not signed in yet\.<\/p>/],
    ["signed in", { state: "signed_in", account: "harbor-dev" }, ["ok", "Signed in"], /<p>Signed in as harbor-dev\. Your agents can read your repositories and push their changes\.<\/p>/],
    ["signed in, no name", { state: "signed_in", account: null }, ["ok", "Signed in"], /<p>Signed in\. Your agents can read your repositories and push their changes\.<\/p>/],
    ["saved, not confirmed", { state: "unconfirmed", account: "harbor-dev" }, ["wait", "Couldn't check"], /<p>A GitHub sign-in for harbor-dev is saved on this machine, but GitHub didn't confirm it just now\.<\/p>/],
    ["unavailable", { state: "unavailable" }, ["wait", "Couldn't check"], /<p>Couldn't check this account just now\.<\/p>/],
    ["a read that failed", { ok: false, status: 502, why: "Bad gateway" }, ["wait", "Couldn't check"], /<p>Couldn't check this account just now\.<\/p>/],
  ]);
  for (const [label, gh, want, line] of cases) {
    const p = await open(world(gh)); p.c.abort();
    assert.deepEqual(chip(p.card()), want, label); assert.match(p.card(), line, label);
  }
  // Only signed out offers Sign in; signed in and a saved login offer Sign out; a failed read offers Try again, never "Not signed in".
  const out = await open(world({ state: "signed_out" })); out.c.abort(); assert.ok(out.has("github-start")); assert.ok(!out.has("github-signout"));
  const signedIn = await open(world({ state: "signed_in", account: "harbor-dev" })); signedIn.c.abort(); assert.ok(signedIn.has("github-signout")); assert.ok(!signedIn.has("github-start"));
  const saved = await open(world({ state: "unconfirmed", account: null })); saved.c.abort(); assert.ok(saved.has("github-signout")); assert.match(saved.card(), /Try again/);
  for (const gh of [{ state: "not_installed" }, { state: "not_set_up" }]) { const p = await open(world(gh)); p.c.abort(); assert.doesNotMatch(p.card(), /<button/); }
  // A refused read (the Sign in app admits only this machine's owner): its own words, no state, no action.
  const refused = await open(world({ ok: false, status: 403, why: "Sign in to this machine to sign its agents in." })); refused.c.abort();
  assert.match(refused.card(), /<p>Sign in to this machine to sign its agents in\.<\/p>/); assert.doesNotMatch(refused.card(), /acct-state|<button/);
});

test("how the last sign-in ended: an expired code, a declined one, one that didn't start; a replaced one says nothing", async () => {
  for (const [ended, line] of [["expired", "That code expired before it was approved. Start a new sign-in."], ["declined", "The sign-in was declined on GitHub. Start a new sign-in to try again."],
    ["failed", "The sign-in didn't start. Try again."]]) {
    const p = await open(world({ state: "signed_out", ended })); p.c.abort();
    assert.ok(p.card().includes(`<p class="or-hint acct-say bad">${line.replace(/'/g, "&#39;")}</p>`) || p.card().includes(`<p class="or-hint acct-say bad">${line}</p>`), ended);
  }
  const replaced = await open(world({ state: "signed_out", ended: "replaced" })); replaced.c.abort();
  assert.doesNotMatch(replaced.card(), /acct-say bad/);
});

test("Sign in with GitHub: the start, then GitHub's page and the code to type there, and a way to start again", async () => {
  const waiting = { state: "waiting", link: "https://github.com/login/device", code: "WDJB-MJHT", expiresAt: new Date(Date.now() + 600_000).toISOString() };
  const p = await open(world({ state: "signed_out" }), (path, body, reads) => { if (path === `${GH}/start`) reads[GH] = waiting; return waiting; });
  await p.press("github-start");
  assert.deepEqual(p.posts, [{ path: `${GH}/start`, body: {} }]);
  const h = p.card();
  assert.deepEqual(chip(h), ["wait", "Waiting for you"]);
  assert.match(h, /<ol class="or-flow acct-steps" role="list"><li><a class="or-link" href="https:\/\/github\.com\/login\/device" target="_blank" rel="noopener noreferrer">Open GitHub's sign-in page →<\/a><\/li>/);
  assert.match(h, /<li>Type this code there: <code class="acct-code">WDJB-MJHT<\/code> <button class="or-btn small acct-copy"[^>]*>Copy<\/button><\/li><li>This page notices when you're done\.<\/li><\/ol>/);
  // Start a new sign-in replaces it (the provider stops the waiting one).
  await p.press("github-restart");
  assert.deepEqual(p.posts.at(-1), { path: `${GH}/start`, body: {} });
  p.c.abort();
  // Only GitHub's own page is ever a link here.
  const odd = await open(world({ ...waiting, link: "https://example.invalid/login/device" })); odd.c.abort();
  assert.doesNotMatch(odd.card(), /example\.invalid/); assert.match(odd.card(), /WDJB-MJHT/);
});

test("signed in, but git on this machine isn't using it: said, with a way to set it up again", async () => {
  const p = await open(world({ state: "signed_in", account: "harbor-dev", gitSetup: false })); p.c.abort();
  assert.match(p.card(), /Git on this machine isn't using this sign-in yet, so your agents' pushes may not go through\. Start a new sign-in to set it up again\./);
  assert.ok(p.has("github-restart"));
  const fine = await open(world({ state: "signed_in", account: "harbor-dev" })); fine.c.abort();
  assert.doesNotMatch(fine.card(), /isn't using this sign-in/); assert.ok(!fine.has("github-restart"));
});

test("Sign out asks in place first; Cancel sends nothing; Sign out sends the sign-out and says where to end it at GitHub", async () => {
  const p = await open(world({ state: "signed_in", account: "harbor-dev" }), (path, _b, reads) => { if (path === `${GH}/signout`) reads[GH] = { state: "signed_out" }; return { state: "signed_out" }; });
  await p.press("github-signout");
  assert.match(p.card(), /<div class="or-notice confirm acct-confirm" role="alertdialog"><p>Sign out of harbor-dev\? Your agents on this machine can't read or push to GitHub until you sign in again\.<\/p>/);
  await p.press("github-signout-cancel");
  assert.equal(p.posts.length, 0); assert.doesNotMatch(p.card(), /alertdialog/);
  await p.press("github-signout"); await p.press("github-signout-confirm");
  assert.deepEqual(p.posts, [{ path: `${GH}/signout`, body: {} }]);
  assert.match(p.card(), /Signed out of harbor-dev on this machine\. It's still allowed at GitHub: to end it there too, revoke GitHub CLI in GitHub's settings\. <a class="or-link" href="https:\/\/github\.com\/settings\/applications" target="_blank" rel="noopener noreferrer">GitHub's Applications settings →<\/a>/);
  assert.deepEqual(chip(p.card()), ["off", "Not signed in"]);
  p.c.abort();
  // A sign-out the provider couldn't finish: said so, never "Signed out".
  const bad = await open(world({ state: "signed_in", account: "harbor-dev" }), () => ({ state: "unavailable" }));
  await bad.press("github-signout"); await bad.press("github-signout-confirm");
  assert.match(bad.card(), /That sign-out didn't finish on this machine\. Try again\./); assert.doesNotMatch(bad.card(), /Signed out of/);
  bad.c.abort();
});

test("Sign-ins off or with no sign-in runtime: GitHub's card is quiet; with Python missing, it still works (it doesn't need Python)", async () => {
  const OFF = { ok: false, status: 404, kind: "accounts_off", why: "Sign-ins is turned off on this machine." };
  const off = await open(world(OFF, { "/api/signin": OFF, "/api/signin/tailscale": OFF, "/api/hosts/project-secrets": OFF })); off.c.abort();
  assert.match(off.card(), /<h2 id="acct-github-h">GitHub<\/h2>/); assert.doesNotMatch(off.card(), /acct-state|<button|<p>/);
  const UNSET = { ok: false, status: 404, kind: "signin_unset", why: "Not a Studio route." };
  const unset = await open(world(UNSET, { "/api/signin": UNSET, "/api/signin/tailscale": UNSET })); unset.c.abort();
  assert.doesNotMatch(unset.card(), /acct-state|<button|<p>/);
  const NOPY = { ok: false, status: 503, kind: "signin_no_python", why: "Python 3 is missing." };
  const nopy = await open(world({ state: "signed_out" }, { "/api/signin": NOPY })); nopy.c.abort();
  assert.ok(nopy.has("github-start"));
});

test("while a GitHub sign-in waits, the page reads it again on its own, and shows it signed in when it is", async () => {
  const reads = world({ state: "waiting", link: "https://github.com/login/device", code: "WDJB-MJHT" });
  let n = 0; const counted = new Proxy(reads, { get: (t, k) => { if (k === GH) n++; return t[k]; } });
  const p = await open(counted);
  try {
    assert.equal(n, 1);
    reads[GH] = { state: "signed_in", account: "harbor-dev" };
    await new Promise((r) => setTimeout(r, 5300));
    assert.ok(n >= 2, `read again (${n})`);
    assert.match(p.card(), /Signed in as harbor-dev\./);
  } finally { p.c.abort(); }
});
