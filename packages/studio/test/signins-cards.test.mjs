// Sign-ins: one card per service on the kit's parts (the mark, the name and what it is, the
// state word at the right, the sentence, the actions at the right), a service that isn't signed in first on the kit's urgent card, red only
// for a Remove, Disconnect or Leave and never beside the state, the sidebar's services with their state, and nothing the providers don't
// report. The flows, words and requests are pinned by accounts-signout and the browser harnesses (test/browser/accounts*.mjs); this pins
// the layout and the honesty rules.
import test from "node:test";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { toHtml, fakeEl } from "./browser/tpl-string.mjs";
import place, { when, SERVICES, rebindLate, REBIND_MS, codeToCheck, providersUsed, nextSignin } from "../web/places/accounts/index.mjs";
import { nothing } from "../web/shell/tpl.mjs";

const NOW = new Date(2026, 11, 4, 10, 0);   // 4 Dec 2026, 10:00 local
const later = () => new Date(Date.now() + 600_000).toISOString();
const POOL = { claude: [{ accountId: "claude-aaaaaaaaaaaa", label: "rosa@harbor.invalid", active: true }], codex: [{ accountId: "codex-aaaaaaaaaaaa", label: "Harbor team", active: true }] };
const IN = { box: "harbor-box", current: { claude: { signedIn: true, account: "rosa@harbor.invalid", since: new Date(2026, 10, 12, 9, 30).toISOString() }, codex: { signedIn: true } }, attempts: [], accounts: POOL };
const OP = { state: "resolved", connected: true, references: [{ name: "STRIPE_SECRET_KEY", reference: "op://Harbor/Stripe/secret" }] };
const TS = { state: "connected", managedHere: true, tailnet: "harbor.ts-net", machine: "harbor-box", ip: "100.64.0.7", devicesOnline: 3, listening: true, port: 7433 };
const world = (o = {}) => ({ "/api/signin": IN, "/api/signin/tailscale": TS, "/api/hosts/project-secrets": OP, "/api/studio/place": { access: "owner" }, ...o });

/** The page drawn from these reads: its HTML, and each card's HTML by service, in the order drawn. */
async function draw(reads, extra = {}) {
  const el = fakeEl(), c = new AbortController();
  const ctx = { ...extra, live: () => {}, href: () => "/", go: () => {}, api: async (path, init = {}) => (init.method === "POST" ? { ok: false } : reads[path] ?? { ok: false, status: 404 }) };
  await place.main(el, {}, ctx, c.signal); c.abort();
  const cards = el.innerHTML.split("<article").slice(1).map((h) => ({ id: /id="acct-([a-z]+)"/.exec(h)?.[1], h: `<article${h.split("</article>")[0]}</article>` }));
  return { html: el.innerHTML, cards, of: (id) => cards.find((x) => x.id === id)?.h ?? "" };
}
const acts = (h) => /<div class="or-actions acct-acts">([\s\S]*?)<\/div><\/article>/.exec(h)?.[1] ?? "";

/** Every button's click handler in a drawn template, by its data-act, in the order drawn (the Node renderer keeps no handlers, so the
 *  template is walked: btn() and linkBtn() bind data-act just before @click). */
function handlers(v, out = []) {
  if (!v || typeof v !== "object") return out;
  if (v._$litType$) { v.values.forEach((x, i) => { if (typeof x === "function" && /@click=$/.test(v.strings[i]) && /data-act=$/.test(v.strings[i - 1] ?? "")) out.push({ act: v.values[i - 1], fn: x }); else handlers(x, out); }); return out; }
  if (Array.isArray(v.values) && typeof v.values[2] === "function") { [...v.values[0]].forEach((x, i) => handlers(v.values[2](x, i), out)); return out; }   // repeat(items, key, row)
  if (typeof v[Symbol.iterator] === "function") for (const x of v) handlers(x, out);
  return out;
}
/** The page kept open (not aborted), so presses redraw it: its HTML, the POSTs it sent, and press(act) to click a button by data-act. */
async function open(reads, onPost = (_path, _body) => ({ ok: true, done: true })) {
  const el = fakeEl(), c = new AbortController(), posts = [];
  let last = null; el.ownerDocument = { createElement: () => ({ style: {}, parentNode: null, _$litPart$: { _$AI: (v) => { last = v; el.innerHTML = toHtml(v); } } }) };
  const ctx = { live: () => {}, href: () => "/", go: () => {}, api: async (path, init = {}) => { if (init.method === "POST") { posts.push({ path, body: init.body }); return onPost(path, init.body); } return reads[path] ?? { ok: false, status: 404 }; } };
  await place.main(el, {}, ctx, c.signal);
  const settle = () => new Promise((r) => setTimeout(r, 10));
  return { el, posts, c, card: (id) => el.innerHTML.split("<article").find((h) => h.includes(`id="acct-${id}"`)) ?? "",
    acts: (a) => handlers(last).filter((x) => x.act === a),
    press: async (a, n = 0) => { const h = handlers(last).filter((x) => x.act === a)[n]; assert.ok(h, `a button with data-act="${a}"`); h.fn({ target: {}, currentTarget: {} }); await settle(); } };
}

test("since takes the shared date shape: '4:20 AM today', 'yesterday', '12 Nov'; nothing when it isn't known", () => {
  assert.equal(when(new Date(2026, 10, 12, 9, 30).toISOString(), NOW), "12 Nov");
  assert.equal(when(new Date(2026, 11, 4, 4, 20).toISOString(), NOW), "4:20 AM today");
  assert.equal(when(new Date(2026, 11, 3, 21, 5).toISOString(), NOW), "yesterday");
  assert.equal(when(new Date(2025, 10, 12).toISOString(), NOW), "12 Nov 2025");
  assert.equal(when(null, NOW), ""); assert.equal(when("nope", NOW), "");
});

test("a card per service on the kit's parts: the mark, the name with what it is, the state word with its dot at the right, the actions at the right", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW }); // Keep the rendering clock in the fixture year.
  const p = await draw(world());
  assert.deepEqual(p.cards.map((x) => x.id), [...SERVICES], "all signed in: the page's own order");
  assert.match(p.html, /<header class="v2-head"><div class="v2-headtext"><h1 class="v2-title">Sign-ins<\/h1><p class="v2-sub">The services your agents sign in to\. Each one takes a minute to connect\.<\/p>/);
  const claude = p.of("claude");
  assert.match(claude, /^<article class="or-card acct-card" id="acct-claude" tabindex="-1" aria-labelledby="acct-claude-h"><span class="or-logo md acct-logo" aria-hidden="true"><svg[^>]*fill="#d97757"/, "Claude's mark in its own orange");
  assert.match(claude, /<div class="acct-title"><h2 id="acct-claude-h">Claude<\/h2><span class="acct-what">Your agents use this Claude account\.<\/span><\/div>/);
  assert.match(claude, /<span class="or-status acct-state ok"><span class="or-dot ok"><\/span>Signed in<\/span>/, "the board's word, not 'Connected'");
  assert.match(claude, /<p>Signed in as rosa@harbor\.invalid since 12 Nov\.<\/p>/, "no comma before since");
  assert.match(acts(claude), /Sign in again[\s\S]*\+ Add another Claude account[\s\S]*Sign out/);
  assert.match(p.of("codex"), /<span class="or-logo md acct-logo" aria-hidden="true"><svg[^>]*fill="currentColor"/, "Codex in the ink");
  assert.match(p.of("op"), /<span class="or-logo or-letter md acct-logo" role="img" aria-label="1Password">1<\/span>/, "no mark in the kit: the tile's letter");
  assert.match(p.of("op"), /acct-state ok"><span class="or-dot ok"><\/span>Connected<\/span>/, "1Password keeps its own word");
  assert.match(p.of("ts"), /acct-state ok"><span class="or-dot ok"><\/span>Connected<\/span>/);
});

test("a service that isn't signed in draws first, on the kit's urgent card, with its one action at the right", async () => {
  const p = await draw(world({ "/api/signin": { ...IN, current: { claude: IN.current.claude, codex: { signedIn: false } }, accounts: { ...POOL, codex: [] } } }));
  assert.deepEqual(p.cards.map((x) => x.id), ["codex", "claude", "github", "op", "vercel", "ts"]);
  assert.match(p.of("codex"), /^<article class="or-card acct-card urgent" id="acct-codex"/);
  // The Sign in app's "not signed in" isn't a known sign-out (on a self-hosted computer the agents' sign-in can
  // live on the computer itself), so no state word; the card still leads with its one action.
  assert.doesNotMatch(p.of("codex"), /acct-state|Signed out/);
  assert.match(acts(p.of("codex")), /^<button class="or-btn primary small"[^>]*>Sign in with ChatGPT<\/button>$/);
  assert.doesNotMatch(p.of("claude"), /urgent/);
});

test("a seat Core reports started here and not waiting for a sign-in reads 'Signed in on this computer'; never 'Signed out'", async () => {
  const { seatSignedIn } = await import("../web/places/accounts/index.mjs");
  const seat = (over = {}, about = {}) => ({ id: "work-lead@walk", app: "claude-code", state: "running", about: { thisMachine: true, startedAt: "2026-12-04T17:12:00.000Z", signinNeeded: null, ...about }, ...over });
  const out = { ...IN, current: { claude: { signedIn: false }, codex: { signedIn: false } }, accounts: { claude: [], codex: [] } };
  const p = await draw(world({ "/api/signin": out, "/api/studio/agents": { agents: [seat()] } }));
  assert.match(p.of("claude"), /acct-state ok"><span class="or-dot ok"><\/span>Signed in on this computer<\/span>/);
  assert.doesNotMatch(p.of("claude"), /Signed out|Not signed in yet|urgent/, "no contradicting line, not first as if it needed a sign-in");
  assert.match(acts(p.of("claude")), /Sign in with Claude/, "the flow is untouched: Sign in is still there");
  // An old failed attempt says nothing under "Signed in on this computer" (a red line beside a green word).
  const failed = { ...out, attempts: [{ provider: "claude", attemptId: "a0", status: "failed", reason: "login_process_ended", createdAt: "2026-12-04T16:00:00.000Z" }] };
  const f = await draw(world({ "/api/signin": failed, "/api/studio/agents": { agents: [seat()] } }));
  assert.match(f.of("claude"), /Signed in on this computer/); assert.doesNotMatch(f.of("claude"), /The sign-in stopped before it finished/);
  assert.doesNotMatch(p.of("codex"), /acct-state|Signed out/, "no Codex seat: no word at all");
  assert.deepEqual(p.cards.slice(0, 1).map((x) => x.id), ["claude"], "the provider this machine's agents use comes first");
  assert.doesNotMatch(p.of("codex"), /acct-card urgent/, "no agent here uses Codex: never urgent");
  // Only Core's facts about a seat on this computer count; anything else is "can't tell" (no word).
  const yes = (a) => seatSignedIn({ agents: [a] }, "claude");
  assert.equal(yes(seat()), true);
  for (const [why, a] of [["waiting for a sign-in", seat({}, { signinNeeded: "claude" })], ["never finished starting", seat({}, { startedAt: null })],
    ["not running", seat({ state: "exited" })], ["another machine's", seat({}, { thisMachine: null })], ["another runtime", seat({ app: "codex" })], ["as last read", seat({ readAt: "2026-12-04T17:00:00Z" })]])
    assert.equal(yes(a), false, why);
  assert.equal(seatSignedIn({ ok: false }, "claude"), false); assert.equal(seatSignedIn(null, "codex"), false);
  assert.equal(seatSignedIn({ agents: [seat({ app: "codex" })] }, "codex"), true);
  // Right after THIS page's own Sign out, a seat started before it may keep running, idle, with no sign-in
  // asked for. It proves nothing then: no "Signed in on this computer", the plain signed-out line, and the card goes first again.
  const ended = { ...out, accounts: { ...out.accounts, claudeSignedOutHere: true } };
  const q = await draw(world({ "/api/signin": ended, "/api/studio/agents": { agents: [seat()] } }));
  assert.doesNotMatch(q.of("claude"), /Signed in on this computer|acct-state ok/);
  assert.match(q.of("claude"), /Not signed in yet/);
  assert.match(q.of("claude"), /class="or-card acct-card urgent"/);
  assert.match(acts(q.of("claude")), /Sign in with Claude/);
});

test("a sign-in in progress says so in the state word, keeps its steps in the card, and stays first while it isn't finished", async () => {
  const at = new Date().toISOString();
  const p = await draw(world({ "/api/signin": { box: "b", current: { claude: { signedIn: false }, codex: { signedIn: false } }, accounts: { claude: [], codex: [] }, attempts: [
    { provider: "claude", attemptId: "a1", status: "waiting", link: "https://claude.ai/oauth/x", expiresAt: later(), createdAt: at },
    { provider: "codex", attemptId: "a2", status: "waiting", link: "https://auth.openai.com/codex/device", userCode: "QRTX-48217", expiresAt: later(), createdAt: at, canCancel: true }] } }));
  assert.deepEqual(p.cards.slice(0, 2).map((x) => x.id), ["claude", "codex"]);
  for (const id of ["claude", "codex"]) {
    assert.match(p.of(id), /class="or-card acct-card urgent"/);
    assert.match(p.of(id), /acct-state wait"><span class="or-dot wait"><\/span>Waiting for you<\/span>/);
    assert.match(p.of(id), /<ol class="or-flow acct-steps" role="list">/);
    assert.doesNotMatch(p.of(id), /acct-acts/, "the steps hold their own buttons");
  }
  assert.match(p.of("codex"), /<code class="acct-code">QRTX-48217<\/code>/);
  assert.match(p.of("codex"), /<div class="or-acts"><button class="or-act" type="button" data-act="restart">Start a new sign-in<\/button><button class="or-act" type="button" data-act="cancel">Cancel<\/button><\/div>/);
});

test("red only for a Remove, Disconnect or Leave, never in the actions beside the state; Sign out isn't red", async () => {
  const several = { ...IN, accounts: { ...POOL, claude: [...POOL.claude, { accountId: "claude-bbbbbbbbbbbb", label: "ops@harbor.invalid", active: false }] } };
  const p = await draw(world({ "/api/signin": several }));
  const red = [...p.html.matchAll(/<button class="or-(?:act|btn[^"]*) danger"[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]);
  assert.deepEqual(red.sort(), ["Disconnect", "Leave your Tailscale network", "Remove", "Remove"].sort(), "an account, a secret, 1Password, the tailnet");
  for (const c of p.cards) assert.doesNotMatch(acts(c.h), /danger/, `${c.id}: nothing red beside the state`);
  assert.match(acts(p.of("claude")), /<button class="or-btn small"[^>]*data-act="signout">Sign out<\/button>/);
  assert.match(p.of("ts"), /<div class="or-acts"><button class="or-act danger" type="button" data-act="leave">Leave your Tailscale network<\/button><\/div>\s*<\/div><\/article>$/, "Leave is the card's last thing");
});

test("a provider that still refuses a read: its card says the provider's own words, or a plain line; no state, no action", async () => {
  const why = "Sign in on this machine didn't answer this page.";
  for (const [no, want] of [[{ ok: false, status: 403, why }, why], [{ ok: false, status: 403 }, "This machine's apps didn't share this service's state with Studio. Updating OpenRig on this machine brings it here."]]) {
    const p = await draw(world({ "/api/signin": no, "/api/signin/tailscale": no, "/api/hosts/project-secrets": no, "/api/signin/dev/github": no }));
    assert.deepEqual(p.cards.map((x) => x.id).sort(), [...SERVICES].sort());
    for (const c of p.cards) {
      assert.match(c.h, /<span class="acct-what">/); assert.match(c.h, new RegExp(`<p>${want.replace(/[.']/g, "\\$&")}</p>`));
      assert.doesNotMatch(c.h, /acct-state|<button|<input|Couldn't check/);
    }
    assert.doesNotMatch(p.html, /owner|not yours|you can't/i, "never a wall in the page's own words");
  }
});

test("everyone admitted gets every card; an operator-managed read shows the provider's words and every other card", async () => {
  const p = await draw(world({}));
  assert.deepEqual(p.cards.map((x) => x.id).sort(), [...SERVICES].sort());
  assert.match(acts(p.of("claude")), /Sign in again[\s\S]*data-act="signout"/);
  assert.match(p.of("op"), /Disconnect/); assert.match(p.of("ts"), /Leave your Tailscale network/);
  assert.doesNotMatch(p.html, /manages this demo/);
  // An older Sign in still keeps a demo's accounts to its operator and sends none: those cards carry its own words, the rest work.
  const message = "OpenRig support manages this demo's accounts.";
  const q = await draw(world({ "/api/signin": { box: "harbor-box", operatorManaged: true, message }, "/api/signin/tailscale": { operatorManaged: true, message } }));
  assert.deepEqual(q.cards.map((x) => x.id).sort(), [...SERVICES].sort());
  for (const id of ["claude", "codex", "ts"]) { assert.match(q.of(id), /<p>OpenRig support manages this demo's accounts\.<\/p>/); assert.doesNotMatch(q.of(id), /<button|<input/); }
  assert.match(q.of("op"), /Disconnect/, "1Password is read on its own");
});

test("honest data: nothing the providers don't report (who uses it, other services, other machines, a token from 1Password, Add an account)", async () => {
  for (const reads of [world(), world({ "/api/signin": { ...IN, current: { claude: { signedIn: true, account: "rosa@harbor.invalid" }, codex: { signedIn: true } } } })]) {
    const p = await draw(reads);
    assert.doesNotMatch(p.html, /Used by|agents, including|Instagram|Stripe ·|Google Calendar|Or use a token|Add an account|your computer use the sign-ins/);
    // GitHub's card says only what the Sign in app reports: here it has no GitHub routes (404), so it isn't set up, and nothing else.
    assert.match(p.of("github"), /Not set up<\/span>[\s\S]*<p>Signing in to GitHub isn't set up on this machine\.<\/p><\/div><\/article>$/);
    assert.doesNotMatch(p.html, /Open (Stripe|Claude|Codex) ↗/, "no service console link the page doesn't have");
  }
  const noSince = await draw(world({ "/api/signin": { ...IN, current: { claude: { signedIn: true, account: "rosa@harbor.invalid" }, codex: { signedIn: true } } } }));
  assert.match(noSince.of("claude"), /Signed in as rosa@harbor\.invalid\./, "no since-date without one");
  assert.doesNotMatch(noSince.of("codex"), /since/, "Codex reports none");
});

test("the sidebar: this location's name, then each service with its state; a word only for one that isn't fine", async () => {
  const side = fakeEl({ isConnected: true }), c = new AbortController();
  const ctx = { workspace: "harbor-box" };
  place.sidebar(side, {}, ctx, c.signal);
  assert.match(side.innerHTML, /<nav class="or-tree acct-tree" aria-label="Sign-ins"><h3 class="or-tree-head">harbor-box<\/h3>/);
  const p = await draw(world({ "/api/signin": { ...IN, current: { claude: { signedIn: false }, codex: IN.current.codex }, accounts: { ...POOL, claude: [] } }, "/api/hosts/project-secrets": { state: "unconfigured" } }));
  assert.equal(p.cards[0].id, "claude");
  const rows = [...side.innerHTML.matchAll(/<a class="or-tree-item" href="#acct-([a-z]+)">\s*<span class="or-tree-icon"><span class="or-dot ([a-z]+)"><\/span><\/span><span class="or-tree-label">([^<]+)<\/span>(?:<span class="or-tree-meta acct-meta [a-z]+">([^<]+)<\/span>)?/g)].map((m) => [m[1], m[2], m[3], m[4] ?? ""]);
  // Claude's "not signed in" from the Sign in app is no known sign-out: no word, the plain dot.
  assert.deepEqual(rows, [["claude", "hollow", "Claude", ""], ["codex", "ok", "Codex", ""], ["github", "off", "GitHub", "Not set up"], ["op", "off", "1Password", "Not connected"], ["vercel", "off", "Vercel", "Not set up"], ["ts", "ok", "Tailscale", ""]]);
  assert.doesNotMatch(side.innerHTML, /Add an account/, "no footer action: there's nothing behind it");
  c.abort();
});

test("the lede names the location the sign-ins belong to; the plain one when the location has no name", async () => {
  const named = await draw(world(), { workspace: "harbor-box" });
  assert.match(named.html, /<p class="v2-sub">The services your agents on harbor-box(?: · [^<]+)? sign in to\. Each one takes a minute to connect\.<\/p>/);
  const plain = await draw(world());
  assert.match(plain.html, /<p class="v2-sub">The services your agents sign in to\. Each one takes a minute to connect\.<\/p>/);
});

test("while a sign-in is being finished, the state word says 'Signing in…' and the body doesn't say it again", async () => {
  const at = { attemptId: "att-1", provider: "claude", status: "verifying", expiresAt: later() };
  const p = await draw(world({ "/api/signin": { ...IN, current: { codex: { signedIn: true } }, attempts: [at] } }));
  const claude = p.of("claude");
  assert.match(claude, /<span class="or-dot wait"><\/span>Signing in…<\/span>/, "the state word");
  assert.equal((claude.match(/Signing in…/g) || []).length, 1, "said once");
});

// ---- The follow-up: in-place confirms ----
const confirmOf = (h) => /<div class="or-notice confirm acct-confirm" role="alertdialog"><p>([^<]*)<\/p><div class="or-actions">([\s\S]*?)<\/div><\/div>/.exec(h);
const buttonsOf = (h) => [...h.matchAll(/<button class="([^"]*)"[^>]*data-act="([^"]+)"[^>]*>([^<]*)<\/button>/g)].map((m) => ({ cls: m[1], act: m[2], label: m[3] }));
const sent = (p, path) => p.posts.filter((x) => x.path === path);
const SECOND = { ...IN, accounts: { ...POOL, codex: [...POOL.codex, { accountId: "codex-bbbbbbbbbbbb", label: "Harbor ops", active: false }] } };

for (const [name, reads, card, trigger, words, keep, verb, path, body] of [
  ["Remove an account", world({ "/api/signin": SECOND, "/api/hosts/project-secrets": { ...OP, references: [] } }), "codex", "remove", "Remove Harbor ops from this machine? Agents using it stop until you sign in again.", "Keep it", "Remove",
    "/api/signin/remove", { provider: "codex", accountId: "codex-bbbbbbbbbbbb" }],
  ["Disconnect 1Password", world(), "op", "disconnect", "Disconnect 1Password? Your agents can't read your project's secrets until you connect it again.", "Keep it", "Disconnect",
    "/api/hosts/project-secrets/disconnect", {}],
  // A secret's Remove confirms too (standing rule: every red action asks in place).
  ["Remove a secret", world(), "op", "remove-secret", "Remove STRIPE_SECRET_KEY? Agents that use this secret lose it until you add it again.", "Keep it", "Remove",
    "/api/hosts/project-secrets/references", { action: "remove", name: "STRIPE_SECRET_KEY" }],
  ["Leave Tailscale", world(), "ts", "leave", "Take this machine off your Tailscale network? Your devices can't reach its agents until it joins again.", "Stay", "Leave",
    "/api/signin/tailscale/leave", {}],
]) {
  test(`${name} asks in place first: the plain button first, the red verb last; the plain one sends nothing; the red one sends the same request`, async (t) => {
    const p = await open(reads);
    t.after(() => p.c.abort());   // stops the page's poll even when an assertion fails
    assert.equal(confirmOf(p.card(card)), null, "no confirm until asked");
    assert.equal(p.acts(trigger).length, 1, `one ${trigger} button`);
    await p.press(trigger);
    assert.equal(sent(p, path).length, 0, "the first press only asks");
    const m = confirmOf(p.card(card)); assert.ok(m, "the confirm, in place in its card");
    assert.equal(m[1], words);
    const [plain, red, ...rest] = buttonsOf(m[2]);
    assert.equal(rest.length, 0);
    assert.deepEqual([plain.label, plain.act, /danger/.test(plain.cls)], [keep, `${trigger}-keep`, false], "the plain button first");
    assert.deepEqual([red.label, red.act, /\bdanger\b/.test(red.cls)], [verb, `${trigger}-confirm`, true], "the red button repeats the verb, last");
    await p.press(`${trigger}-keep`);
    assert.equal(confirmOf(p.card(card)), null, "the plain button closes it");
    assert.equal(sent(p, path).length, 0, "and sends nothing");
    await p.press(trigger); await p.press(`${trigger}-confirm`);
    assert.deepEqual(sent(p, path).map((x) => x.body), [body], "the red one sends exactly the body it always sent, once");
    assert.equal(confirmOf(p.card(card)), null, "and the confirm is gone after");
  });
}

test("Remove from this machine anyway keeps its one confirm (Cancel, then the red action): no extra step", () => {
  const src = readFileSync(new URL("../web/places/accounts/index.mjs", import.meta.url), "utf8");
  assert.match(src, /linkBtn\(W\.removeAnyway, \(\) => \{ st\.anywayAsk\[p\] = true; paint\(\); \}, "remove-anyway", true\)/);
  assert.match(src, /btn\(W\.cancel, \(\) => \{ delete st\.anywayAsk\[p\]; paint\(\); \}, \{ attr: "remove-anyway-cancel" \}\)\}\$\{btn\(W\.removeAnyway, \(\) => \{\n\s+delete st\.anywayAsk\[p\];\n\s+act\(p, "\/api\/signin\/signout", \{ provider: p, accountId: o\.accountId, anyway: true \}/);
  assert.doesNotMatch(src, /askBtn\([^)]*remove-anyway/);
});

test("the cards' headings are h2 under the page's h1; the sidebar's head stays as it is", async () => {
  const p = await draw(world());
  assert.equal((p.html.match(/<h1 /g) || []).length, 1);
  for (const c of p.cards) assert.match(c.h, new RegExp(`<h2 id="acct-${c.id}-h">`));
  assert.doesNotMatch(p.html, /<h3/);
  const side = fakeEl({ isConnected: true }), c = new AbortController();
  place.sidebar(side, {}, { workspace: "harbor-box" }, c.signal);
  assert.match(side.innerHTML, /<h3 class="or-tree-head">harbor-box/); c.abort();
});

test("a signed-in sidebar row says its state to a screen reader; one that isn't fine keeps its visible word", async () => {
  const side = fakeEl({ isConnected: true }), c = new AbortController();
  place.sidebar(side, {}, {}, c.signal);
  await draw(world({ "/api/signin": { ...IN, current: { claude: { signedIn: false }, codex: IN.current.codex }, accounts: { ...POOL, claude: [] } }, "/api/hosts/project-secrets": { state: "unconfigured" } }));
  assert.match(side.innerHTML, /<span class="or-tree-label">Codex<\/span><span class="or-sr">Signed in<\/span>/);
  assert.match(side.innerHTML, /<span class="or-tree-label">Tailscale<\/span><span class="or-sr">Connected<\/span>/);
  assert.match(side.innerHTML, /<span class="or-tree-label">1Password<\/span><span class="or-tree-meta acct-meta off">Not connected<\/span>/);
  assert.doesNotMatch(side.innerHTML, /1Password<\/span><span class="or-sr">/, "said once");
  assert.doesNotMatch(side.innerHTML, /Signed out/, "Claude: no word Studio can't stand behind");
  c.abort();
});

test("each visit's sidebar starts hollow: the last visit's states never show while this one reads, or after it fails", async (t) => {
  const side = fakeEl({ isConnected: true }), c = new AbortController();
  place.sidebar(side, {}, {}, c.signal);
  await draw(world());
  assert.match(side.innerHTML, /or-dot ok/, "the first visit drew its states");
  const el = fakeEl(), c2 = new AbortController(); t.after(() => { c2.abort(); c.abort(); });
  place.main(el, {}, { live: () => {}, api: () => new Promise(() => {}) }, c2.signal);   // a read that never answers
  assert.doesNotMatch(side.innerHTML, /or-dot (ok|wait|off|bad)|or-sr|acct-meta/, "hollow while it reads");
  assert.equal((side.innerHTML.match(/or-dot hollow/g) || []).length, SERVICES.length);
  c2.abort(); c.abort();
});

test("a sidebar link takes focus to its card; the card can hold it (tabindex -1)", async () => {
  const src = readFileSync(new URL("../web/places/accounts/index.mjs", import.meta.url), "utf8");
  assert.match(src, /c\.scrollIntoView\(\{ block: "start" \}\); c\.focus\(\{ preventScroll: true \}\);/);
  const p = await draw(world());
  for (const c of p.cards) assert.match(c.h, /^<article [^>]*tabindex="-1"/);
});

test("NITs: the logo's label is escaped; the Sign out confirm sits under the owner guard", () => {
  const src = readFileSync(new URL("../web/places/accounts/index.mjs", import.meta.url), "utf8");
  assert.match(src, /role="img" aria-label="\$\{esc\(name\)\}"/);
  assert.match(src, /\$\{can \? signOutAsk\("claude", active \?\? OTHER_ROW\) : nothing\}/);
  assert.match(src, /\$\{can \? signOutAsk\("codex", active \?\? OTHER_ROW\) : nothing\}/);
});

test("signed in today reads 'since 4:20 PM today', with no comma", async () => {
  const at = new Date(); at.setHours(0, 5, 0, 0);
  const p = await draw(world({ "/api/signin": { ...IN, current: { ...IN.current, claude: { ...IN.current.claude, since: at.toISOString() } } } }));
  assert.match(p.of("claude"), /<p>Signed in as rosa@harbor\.invalid since 12:05 AM today\.<\/p>/);
});

// ---- The accounts are the room's: anyone admitted adds, Uses, removes, signs out and signs in again on any account; each account says
// who added it (Sign in's viewer, owner and addedBy), as a record. ----
const ROSA = "rosa@harbor.invalid", SAM = "sam@harbor.invalid";
const TEAM_POOL = {
  claude: [{ accountId: "claude-aaaaaaaaaaaa", label: ROSA, active: true, addedBy: ROSA }, { accountId: "claude-bbbbbbbbbbbb", label: "sam.work@harbor.invalid", active: false, addedBy: SAM },
    { accountId: "claude-cccccccccccc", label: "old@harbor.invalid", active: false, addedBy: null }],
  codex: [{ accountId: "codex-aaaaaaaaaaaa", label: "Sam's team", active: true, addedBy: SAM }, { accountId: "codex-bbbbbbbbbbbb", label: "Harbor team", active: false, addedBy: ROSA }],
};
const teamIn = (viewer, owner, accounts = TEAM_POOL) => ({ ...IN, accounts, viewer, owner });
const collab = (o = {}) => world({ "/api/signin": teamIn(SAM, false), "/api/studio/place": { access: "collaborator" }, ...o });
const rowOf = (h, label) => h.split("<li>").slice(1).find((x) => x.includes(label)) ?? "";

test("a collaborator: every action on every account, and who added each one, as a record", async () => {
  const p = await draw(collab());
  const claude = p.of("claude"), codex = p.of("codex");
  // Claude: the agents use Rosa's account; Sam signs it out or in again all the same.
  assert.match(claude, /<span class="acct-what">Your agents use this Claude account, added by rosa@harbor\.invalid\.<\/span>/);
  assert.match(acts(claude), /Sign in again[\s\S]*\+ Add another Claude account[\s\S]*data-act="signout">Sign out</);
  assert.match(rowOf(claude, ROSA), /· used by your agents<\/span> <span class="v2-dim">· added by rosa@harbor\.invalid<\/span>/);
  assert.match(rowOf(claude, "sam.work@"), /· added by you<\/span>/);
  assert.match(rowOf(claude, "sam.work@"), />Use this one<\/button>[\s\S]*data-act="remove">Remove</);
  assert.match(rowOf(claude, "old@"), /· who added it isn't known<\/span>/);
  assert.match(rowOf(claude, "old@"), />Use this one<\/button>[\s\S]*data-act="remove">Remove</, "no adder: anyone's to remove");
  assert.match(codex, /<span class="acct-what">Your agents use Codex with this ChatGPT account, added by you\.<\/span>/);
  assert.match(acts(codex), /Sign in again[\s\S]*\+ Add another ChatGPT account[\s\S]*data-act="signout">Sign out</);
  assert.match(rowOf(codex, "Harbor team"), /· added by rosa@harbor\.invalid<\/span>[\s\S]*>Use this one<\/button>[\s\S]*data-act="remove">Remove</);
  // 1Password, Vercel and Tailscale: the same cards and actions as anyone's.
  assert.match(p.of("op"), /STRIPE_SECRET_KEY[\s\S]*Disconnect/); assert.match(p.of("ts"), /Leave your Tailscale network/);
  assert.doesNotMatch(p.html, /acct-owner-only|owner|not yours|you can't/i);
});

test("a collaborator signs out and removes accounts someone else added: the controls are there and the requests go out", async (t) => {
  const p = await open(collab()); t.after(() => p.c.abort());
  assert.equal(p.acts("use").length, 3, "Use on every account the agents don't use");
  assert.equal(p.acts("remove").length, 3, "Remove on every account the agents don't use, whoever added it");
  // Rosa's Codex account (the third Remove, after Claude's two), removed by Sam.
  await p.press("remove", 2); await p.press("remove-confirm");
  assert.deepEqual(sent(p, "/api/signin/remove").map((x) => x.body), [{ provider: "codex", accountId: "codex-bbbbbbbbbbbb" }]);
  // Rosa's Claude account, the one the agents use, signed out by Sam.
  const outs = p.acts("signout"); assert.equal(outs.length, 2, "Claude's and Codex's");
  await p.press("signout", 0); await p.press("signout-confirm");
  assert.deepEqual(sent(p, "/api/signin/signout").map((x) => x.body), [{ provider: "claude", accountId: "claude-aaaaaaaaaaaa" }]);
  await p.press("use", 2);
  assert.deepEqual(sent(p, "/api/signin/use").map((x) => x.body), [{ provider: "codex", accountId: "codex-bbbbbbbbbbbb" }], "Rosa's account, Used by Sam");
});

test("a provider's refusal says its own line as it is (it can start with an e-mail), or a plain one", async (t) => {
  const line = "rosa@harbor.invalid's account couldn't be removed just now.";
  for (const [why, want] of [[line, line], [undefined, "That change didn't go through on this machine."]]) {
    const p = await open(collab(), () => ({ ok: false, status: 403, kind: "not_yours", ...(why ? { why } : {}) })); t.after(() => p.c.abort());
    await p.press("remove"); await p.press("remove-confirm");
    assert.match(p.card("claude"), new RegExp(`<p class="or-hint acct-say bad" role="status">${want.replace(/[.?']/g, "\\$&")}</p>`));
    p.c.abort();
  }
});

test("the other sign-in (set up outside this page) and an account with no adder: anyone signs out or in again; who added it is said as not known", async () => {
  const other = { ...teamIn(SAM, false, { claude: [], codex: [], claudeOther: true }), current: { claude: { signedIn: true }, codex: { signedIn: false } } };
  const p = await draw(collab({ "/api/signin": other }));
  assert.match(acts(p.of("claude")), /\+ Add another Claude account[\s\S]*data-act="signout"/);
  const none = teamIn(SAM, false, { ...TEAM_POOL, claude: [{ accountId: "claude-cccccccccccc", label: "old@harbor.invalid", active: true, addedBy: null }] });
  const q = await draw(collab({ "/api/signin": none }));
  assert.match(q.of("claude"), /<span class="acct-what">Your agents use this Claude account\. Who added it isn't known\.<\/span>/);
  assert.match(acts(q.of("claude")), /Sign in again[\s\S]*data-act="signout"/);
  assert.doesNotMatch(p.html + q.html, /acct-owner-only|owner/);
});

test("the owner with the new answer: every action on every account, and who added each one", async () => {
  const p = await draw(world({ "/api/signin": teamIn(ROSA, true) }));
  const claude = p.of("claude");
  assert.match(claude, /Your agents use this Claude account, added by you\./);
  assert.match(acts(claude), /Sign in again[\s\S]*\+ Add another Claude account[\s\S]*data-act="signout"/);
  assert.equal((claude.match(/data-act="remove">Remove</g) || []).length, 2, "both other accounts, Sam's and the unattributed one");
  assert.match(rowOf(claude, "sam.work@"), /· added by sam@harbor\.invalid<\/span>/);
  assert.match(acts(p.of("codex")), /Sign in again[\s\S]*data-act="signout"/, "Sam's account, changed by the owner");
  assert.match(p.of("codex"), /added by sam@harbor\.invalid\./);
  assert.doesNotMatch(p.html, /acct-owner-only/);
  assert.match(p.of("ts"), /Leave your Tailscale network/); assert.match(p.of("op"), /Disconnect/);
});

test("an older Sign in's answer without who added what: nothing about who added it, and every action as before", async () => {
  // 0.2.102 already lists addedBy, but no viewer or owner: nothing about who added what, and every action as before.
  const old = await draw(world({ "/api/signin": { ...IN, accounts: TEAM_POOL } }));
  assert.doesNotMatch(old.html, /added by|isn't known|acct-owner-only/);
  assert.match(old.of("claude"), /<span class="acct-what">Your agents use this Claude account\.<\/span>/);
  assert.equal((old.of("claude").match(/data-act="remove">Remove</g) || []).length, 2);
  assert.match(acts(old.of("codex")), /Sign in again[\s\S]*data-act="signout"/);
});

test("who the agents use follows the selection: after a Use, the next read names the new account and its adder", async (t) => {
  const reads = collab();
  const p = await open(reads, (path, body) => {
    if (path === "/api/signin/use") reads["/api/signin"] = { ...teamIn(SAM, false, { ...TEAM_POOL, claude: TEAM_POOL.claude.map((x) => ({ ...x, active: x.accountId === body.accountId })) }),
      current: { ...IN.current, claude: { signedIn: true, account: "sam.work@harbor.invalid" } } };
    return { ok: true };
  }); t.after(() => p.c.abort());
  assert.match(p.card("claude"), /added by rosa@harbor\.invalid\.<\/span>/);
  assert.match(p.card("claude"), /data-act="signout"/, "Rosa's: Sam signs it out all the same");
  await p.press("use", 0);
  assert.deepEqual(sent(p, "/api/signin/use").map((x) => x.body), [{ provider: "claude", accountId: "claude-bbbbbbbbbbbb" }]);
  assert.match(p.card("claude"), /<span class="acct-what">Your agents use this Claude account, added by you\.<\/span>/);
  assert.match(p.card("claude"), /Signed in as sam\.work@harbor\.invalid/);
  assert.match(p.card("claude"), /data-act="signout"/);
});

test("a refusal to stop a sign-in says the server's line as written; a local owner (viewer null) sees every adder by e-mail", async (t) => {
  const at = new Date().toISOString();
  const waiting = { ...teamIn(SAM, false), current: { claude: { signedIn: false }, codex: { signedIn: true } }, accounts: { ...TEAM_POOL, claude: [] },
    attempts: [{ provider: "claude", attemptId: "a1", status: "waiting", link: "https://claude.ai/oauth/x", expiresAt: later(), createdAt: at, canCancel: true, by: ROSA }] };
  const line = "This sign-in couldn't be stopped just now.";
  const p = await open(collab({ "/api/signin": waiting }), () => ({ ok: false, status: 403, kind: "not_yours", why: line })); t.after(() => p.c.abort());
  await p.press("cancel");
  assert.deepEqual(sent(p, "/api/signin/cancel").map((x) => x.body), [{ attemptId: "a1" }], "Rosa's sign-in, stopped by Sam");
  assert.match(p.card("claude"), new RegExp(`role="status">${line.replace(/[.?']/g, "\\$&")}</p>`));
  const local = await draw(world({ "/api/signin": teamIn(null, true) }));
  assert.match(local.of("claude"), /Your agents use this Claude account, added by rosa@harbor\.invalid\./, "no viewer: never 'you'");
  assert.match(acts(local.of("codex")), /Sign in again[\s\S]*data-act="signout"/);
  assert.doesNotMatch(local.html, /added by you|acct-owner-only/);
});

// Each attempt carries its starter (by). Anyone admitted gets an open sign-in's link, code and Cancel, whoever started it, with who
// started it said. An older Sign in that sends someone else's without its link (link and userCode null) says who is signing in, with
// Start a new sign-in to take it over. A plain Add while it's open answers 409 other_signin_open, shown as written.
const attemptOf = (provider, by, o = {}) => ({ provider, attemptId: `${provider}-${by ?? "none"}`, status: "waiting", expiresAt: later(), createdAt: new Date().toISOString(), by,
  ...(provider === "codex" ? { userCode: "ABCD-1234" } : { takesPastedCode: true }), link: `https://${provider}.example/login`, canCancel: true, ...o });
const signingIn = (viewer, owner, attempts) => ({ ...teamIn(viewer, owner), attempts });

test("someone else's open sign-in: anyone finishes or cancels it, with its link, code and Cancel, and who started it", async (t) => {
  const reads = collab({ "/api/signin": signingIn(SAM, false, [attemptOf("claude", ROSA), attemptOf("codex", null)]) });
  const p = await draw(reads);
  assert.match(p.of("claude"), /<p class="or-hint" data-started-by>Started by rosa@harbor\.invalid\.<\/p>[\s\S]*claude\.example\/login[\s\S]*acct-claude-code[\s\S]*data-act="cancel"/);
  assert.match(p.of("codex"), /ABCD-1234[\s\S]*data-act="cancel"/);
  assert.doesNotMatch(p.of("codex"), /data-started-by/, "no starter recorded: nothing said");
  assert.doesNotMatch(p.html, /is signing in to|owner/);
  // Rosa's Codex code is checked by itself on Sam's page too.
  assert.equal(codeToCheck({ signin: reads["/api/signin"] })?.attemptId, "codex-none");
  const q = await open(reads); t.after(() => q.c.abort());
  await q.press("cancel", 0);
  assert.deepEqual(sent(q, "/api/signin/cancel").map((x) => x.body), [{ attemptId: "claude-rosa@harbor.invalid" }], "Rosa's sign-in, cancelled by Sam");
});

test("someone else's open sign-in finished by a collaborator: the pasted code goes only into its one request, the field is cleared, and the page never shows it", async (t) => {
  const reads = collab({ "/api/signin": signingIn(SAM, false, [attemptOf("claude", ROSA)]) });
  const p = await open(reads); t.after(() => p.c.abort());
  assert.match(p.card("claude"), /<input class="or-input" id="acct-claude-code" type="password"/, "typed as a password");
  const field = { value: "  sk-ant-SECRETCODE-1234  " };
  p.el.querySelector = (sel) => (sel === "#acct-claude-code" ? field : null);
  const finish = p.acts(nothing).find((h) => String(h.fn).includes("#acct-claude-code"));
  assert.ok(finish, "the Finish button");
  finish.fn({ target: {}, currentTarget: {} }); await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(sent(p, "/api/signin/code").map((x) => x.body), [{ attemptId: "claude-rosa@harbor.invalid", code: "sk-ant-SECRETCODE-1234" }]);
  assert.equal(field.value, "", "cleared from the field");
  assert.doesNotMatch(p.el.innerHTML, /SECRETCODE/, "never drawn");
});

test("an older Sign in that sends someone else's sign-in without its link: who is signing in, and Start a new sign-in to take it over", async (t) => {
  const extra = { link: null, userCode: null, takesPastedCode: false, canCancel: false };
  const reads = collab({ "/api/signin": signingIn(SAM, false, [attemptOf("claude", ROSA, extra), attemptOf("codex", null, extra)]) });
  const p = await draw(reads);
  assert.match(p.of("claude"), /rosa@harbor\.invalid is signing in to Claude on this machine right now\. To take it over, start a new sign-in\./);
  assert.match(p.of("codex"), /Someone else is signing in to Codex on this machine right now\. To take it over, start a new sign-in\./);
  for (const id of ["claude", "codex"]) {
    assert.match(p.of(id), /data-act="restart">Start a new sign-in</);
    assert.doesNotMatch(p.of(id), /acct-steps|acct-claude-code|ABCD-1234|data-act="cancel"/, `${id}: no step the answer didn't carry`);
  }
  const q = await open(reads); t.after(() => q.c.abort());
  await q.press("restart", 0);
  assert.deepEqual(sent(q, "/api/signin/start").map((x) => x.body)[0], { provider: "claude", replaces: "claude-rosa@harbor.invalid", email: "" });
});

test("your own open sign-in keeps its steps and Cancel; the owner gets the steps of anyone's", async () => {
  const mine = await draw(collab({ "/api/signin": signingIn(SAM, false, [attemptOf("claude", SAM), attemptOf("codex", SAM)]) }));
  assert.match(mine.of("claude"), /acct-claude-code[\s\S]*data-act="cancel"/);
  assert.match(mine.of("codex"), /ABCD-1234[\s\S]*data-act="cancel"/);
  assert.doesNotMatch(mine.html, /is signing in to|data-started-by/);
  const owner = await draw(world({ "/api/signin": signingIn(ROSA, true, [attemptOf("claude", SAM), attemptOf("codex", null)]) }));
  assert.match(owner.of("claude"), /acct-claude-code[\s\S]*data-act="cancel"/);
  assert.match(owner.of("codex"), /ABCD-1234/);
  assert.doesNotMatch(owner.html, /is signing in to/);
  // An older Sign in (no viewer or owner): only the owner reads it, so every attempt is theirs, as before.
  const older = await draw(world({ "/api/signin": { ...IN, attempts: [attemptOf("claude", undefined)] } }));
  assert.match(older.of("claude"), /acct-claude-code/);
});

test("a redacted live sign-in is still in progress, with or without a current account; an expired own attempt still warns", async () => {
  for (const signedIn of [false, true]) {
    const attempts = ["claude", "codex"].map((p) => attemptOf(p, ROSA, { link: null, userCode: null, takesPastedCode: false, canCancel: false }));
    const s = { ...signingIn(SAM, false, attempts), current: { claude: { signedIn }, codex: { signedIn } } };
    const p = await draw(collab({ "/api/signin": s }));
    for (const id of ["claude", "codex"]) {
      assert.match(p.of(id), /is signing in to/);
      assert.doesNotMatch(p.of(id), /The sign-in didn't finish/, `${id}, current=${signedIn}: a hidden link is not a failed attempt`);
    }
  }
  const attempts = ["claude", "codex"].map((p) => attemptOf(p, SAM, { expiresAt: new Date(Date.now() - 5000).toISOString() }));
  const own = await draw(collab({ "/api/signin": signingIn(SAM, false, attempts) }));
  for (const id of ["claude", "codex"]) assert.match(own.of(id), /The sign-in didn't finish/, `${id}: real expiry keeps its warning`);
});

test("Add while someone else is signing in: Sign in's 409 line, as written", async (t) => {
  const line = "rosa@harbor.invalid is signing in to Claude on this machine right now. Try again when they've finished.";
  const p = await open(collab(), (path) => (path === "/api/signin/start" ? { ok: false, status: 409, kind: "other_signin_open", why: line } : { ok: true }));
  t.after(() => p.c.abort());
  await p.press("add");
  assert.match(p.card("claude"), new RegExp(`role="status">${line.replace(/[.?]/g, "\\$&")}</p>`));
});

// Tailscale on a Hosted machine (Sign in's tailscale provider). Before joining, a line says what a
// tailnet already allows. Sign in's runBy 'openrig' (OpenRig runs the machine) means the person has no command to run, so a tailnet not listened
// on yet never offers 'rig daemon restart' there. 'starting' has its own state.
test("Tailscale before joining says what a tailnet allows; while starting it says so", async () => {
  const reach = /On your tailnet, every device on it can reach this machine's agents and terminals, whether or not you link it\. To narrow that, add a Tailscale access rule\./;
  const out = await draw(world({ "/api/signin/tailscale": { state: "signed_out" } }));
  assert.match(out.of("ts"), reach);
  const link = await draw(world({ "/api/signin/tailscale": { state: "signed_out", loginUrl: "https://login.tailscale.com/a/x" } }));
  assert.match(link.of("ts"), reach);
  assert.doesNotMatch((await draw(world())).of("ts"), reach, "connected: the access-rule notice there, not this line");
  const starting = await draw(world({ "/api/signin/tailscale": { state: "starting" } }));
  assert.match(starting.of("ts"), /Starting[\s\S]*Tailscale is starting on this machine\./);
});

test("connected but not listening yet: a box that rebinds starts by itself; one OpenRig runs without it says who can restart; a person's own keeps the command", async () => {
  const self = /OpenRig isn't using your Tailscale network on this machine yet\. Within a minute or two it restarts its service here to start; your agents keep running\./;
  const rebinds = await draw(world({ "/api/signin/tailscale": { ...TS, listening: false, runBy: "openrig", rebind: true } }));
  assert.match(rebinds.of("ts"), self); assert.doesNotMatch(rebinds.of("ts"), /rig daemon restart/);
  // An older box (before the tmux unit) or one still pinned to loopback doesn't rebind, so it's never promised there.
  const older = await draw(world({ "/api/signin/tailscale": { ...TS, listening: false, runBy: "openrig" } }));
  assert.doesNotMatch(older.of("ts"), self); assert.match(older.of("ts"), /rig daemon restart/);
  const theirs = await draw(world({ "/api/signin/tailscale": { ...TS, listening: false } }));
  assert.match(theirs.of("ts"), /rig daemon restart/);
});

test("the rebind's promise holds 5 minutes from the first look, then gives way; it clears once Core listens", () => {
  const st = { data: { ts: { state: "connected", listening: false, rebind: true } } };
  assert.equal(rebindLate(st, 1_000), false);
  assert.equal(rebindLate(st, 1_000 + REBIND_MS), false);
  assert.equal(rebindLate(st, 2_000 + REBIND_MS), true);
  st.data.ts.listening = true; assert.equal(rebindLate(st, 3_000 + REBIND_MS), false);
  st.data.ts.listening = false; assert.equal(rebindLate(st, 4_000 + REBIND_MS), false, "a new wait starts its own clock");
});

test("connected: the access-rule notice links to openrig.ai's Tailscale help", async () => {
  const p = await draw(world());
  assert.match(p.of("ts"), /<a class="or-link" href="https:\/\/openrig\.ai\/help\/tailscale\/" target="_blank" rel="noopener noreferrer" data-ts-lockdown>How to lock down your tailnet →<\/a>/);
});

// Sign in's joinedAt is the 5-minute clock when present, so a reload doesn't restart the promise; an
// older Sign in, or a machine joined elsewhere (no joinedAt), keeps the page's own clock.
test("the rebind promise runs from Sign in's joinedAt when there is one, whatever the page saw", () => {
  const joined = Date.parse("2026-12-05T17:00:00Z");
  const st = { data: { ts: { state: "connected", listening: false, rebind: true, joinedAt: "2026-12-05T17:00:00Z" } } };
  assert.equal(rebindLate(st, joined + 60_000), false);
  assert.equal(rebindLate(st, joined + REBIND_MS + 1), true, "past 5 minutes from the join, even on a page opened just now");
  const fresh = { data: { ts: { state: "connected", listening: false, rebind: true, joinedAt: "2026-12-05T17:00:00Z" } } };
  assert.equal(rebindLate(fresh, joined + REBIND_MS + 1), true, "a reload reads the same time");
  for (const bad of ["nonsense", "2099-01-01T00:00:00Z", undefined]) {
    const s2 = { data: { ts: { state: "connected", listening: false, rebind: true, ...(bad ? { joinedAt: bad } : {}) } } };
    assert.equal(rebindLate(s2, joined), false, `${bad}: the page clock starts now`);
    assert.equal(rebindLate(s2, joined + REBIND_MS + 1), true);
  }
});

// Every admitted page asks the host to start this machine's agents after a sign-in: a reviewer's too (they sign the agents in like anyone).
test("after a sign-in, every admitted page asks to start the waiting agents, a reviewer's included", async () => {
  const asked = async (place) => {
    const p = await open(world({ "/api/studio/place": place }), () => ({ ok: true, relaunched: [] }));
    await new Promise((r) => setTimeout(r, 20)); p.c.abort();
    return p.posts.filter((x) => x.path === "/api/studio/agents/after-sign-in").length;
  };
  assert.ok(await asked({ access: "owner" }) > 0, "the owner's page asks");
  assert.ok(await asked({ access: "collaborator" }) > 0, "a collaborator's page asks");
});

test("a roster that lists no agent but names the lead's app (leadApp): that app first, the other still counted (other agents may run it)", () => {
  const none = { claude: { signedIn: false }, codex: { signedIn: false } };
  assert.deepEqual(providersUsed({ agents: [], leadApp: "codex" }), ["codex", "claude"]);
  assert.deepEqual(providersUsed({ agents: [], leadApp: "claude" }), ["claude", "codex"]);
  assert.equal(providersUsed({ agents: [], leadApp: "gemini" }), null, "an app it doesn't know: unread, as before");
  assert.equal(providersUsed({ agents: [] }), null);
  assert.equal(nextSignin({ signin: { current: none }, roster: { agents: [], leadApp: "codex" } }), "codex", "the lead's own first");
  assert.equal(nextSignin({ signin: { current: { ...none, codex: { signedIn: true } } }, roster: { agents: [], leadApp: "codex" } }), "claude",
    "then the other, still needed by agents that may run it");
  assert.deepEqual(providersUsed({ agents: [{ id: "a@t", app: "claude-code" }], leadApp: "codex" }), ["claude"], "a listed roster speaks for itself");
});
