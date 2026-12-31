// The Accounts place drawn with lit-html, against a fake ctx whose reads and writes the test controls: every card from cold,
// each one's steps as a person meets them, and what must never show (a code, a token or a key after it's sent; markup as markup).
import place from "/web/places/accounts/index.mjs";

const XSS = "<img src=x onerror=alert(1)>";
const $ = (sel, root = document) => root.querySelector(sel), $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const wait = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const main = () => $("#main");
const text = () => main().textContent.replace(/\s+/g, " ");
const button = (label) => $$("#main button").find((b) => b.textContent.trim() === label);
const card = (id) => $(`#acct-${id}`);
const later = () => new Date(Date.now() + 600_000).toISOString();

/** A world: `state` holds each read's answer by path; POSTs are recorded and may change state. */
function world(state, onPost = () => ({ ok: true })) {
  const ctx = { posts: [], reads: [], href: () => "/", go: () => {}, live: () => {} };
  ctx.api = (path, init = {}) => {
    if (init.method === "POST") { ctx.posts.push({ path, body: init.body }); return Promise.resolve(onPost(path, init.body, state)); }
    ctx.reads.push(path); const v = state[path]; return Promise.resolve(typeof v === "function" ? v() : v ?? { ok: false, status: 404, why: "no" });
  };
  return ctx;
}
const SIGNED_OUT = { box: "box", current: { claude: { signedIn: false }, codex: { signedIn: false } }, attempts: [], accounts: { claude: [], codex: [] } };
const base = (over = {}) => ({ "/api/signin": SIGNED_OUT, "/api/signin/tailscale": { state: "signed_out", loginUrl: null },
  "/api/hosts/project-secrets": { state: "unconfigured" }, "/api/studio/place": { access: "owner" }, ...over });

window.harness = {};
window.harness.run = async () => {
  const out = [], check = (name, ok, detail = "") => out.push({ name, ok: !!ok, detail: String(detail) });
  const run = async (ctx) => { const c = new AbortController(); main().replaceChildren(); await place.main(main(), {}, ctx, c.signal); await wait(); return c; };

  // 1. Cold: every card, with its one line and its one action.
  let ctx = world(base()), c = await run(ctx);
  check("five cards", ["claude", "codex", "op", "vercel", "ts"].every((k) => card(k)), $$("#main .acct-card").length);
  check("the page says Sign-ins as its head", $("#main h1.v2-title")?.textContent === "Sign-ins");
  check("Claude offers Sign in with Claude", !!button("Sign in with Claude"));
  check("Codex offers Sign in with ChatGPT", !!button("Sign in with ChatGPT"));
  check("Tailscale offers Join your Tailscale network", !!button("Join your Tailscale network"));
  check("1Password asks for the token", !!$("#acct-op-token"));
  check("Vercel says connect 1Password first", card("vercel").textContent.includes("Connect 1Password first, then come back here."));
  c.abort();

  // 2. Claude: Sign in starts it; the open sign-in shows the link and the paste field; Finish sends the code once and never shows it.
  const open = { attemptId: "a1", provider: "claude", status: "waiting", link: "https://claude.ai/oauth/x", expiresAt: later(), createdAt: new Date().toISOString() };
  let st = base(); ctx = world(st, (path, body, s) => { if (path === "/api/signin/start") s["/api/signin"] = { ...SIGNED_OUT, attempts: [open] }; return { ok: true }; });
  c = await run(ctx); button("Sign in with Claude").click(); await wait(50);
  check("Sign in posts start for claude", ctx.posts[0]?.path === "/api/signin/start" && ctx.posts[0].body.provider === "claude", JSON.stringify(ctx.posts[0]));
  check("the open sign-in shows Claude's link", !!$$("#acct-claude a").find((a) => a.href === open.link && a.textContent.includes("Open Claude's sign-in page")));
  const code = $("#acct-claude-code"); code.value = "SECRET-CODE-123"; button("Finish").click(); await wait(50);
  check("Finish posts the code once with the attempt", ctx.posts.filter((p) => p.path === "/api/signin/code").length === 1 && ctx.posts.at(-1).body.attemptId === "a1");
  check("the code is cleared and never on the page", !main().innerHTML.includes("SECRET-CODE-123") && ($("#acct-claude-code")?.value ?? "") === "");
  // A waiting sign-in that isn't working: Start a new sign-in replaces exactly it, naming no e-mail (an earlier one, maybe mistyped, is dropped).
  button("Start a new sign-in").click(); await wait(50);
  check("Claude: Start a new sign-in replaces this attempt with no e-mail", JSON.stringify(ctx.posts.at(-1)) === JSON.stringify({ path: "/api/signin/start", body: { provider: "claude", replaces: "a1", email: "" } }), JSON.stringify(ctx.posts.at(-1)));
  check("no Cancel when Sign in doesn't say it can (an older provider has no cancel)", !button("Cancel"));
  c.abort();

  // 2b. Cancel, where Sign in says it can: posts cancel with exactly this attempt; the card goes back to its start, with no error line.
  const cx2 = { attemptId: "c2", provider: "codex", status: "waiting", link: "https://auth.openai.com/codex/device", userCode: "ABCD-12345", expiresAt: later(), createdAt: new Date().toISOString(), canCancel: true };
  for (const [p, a, start] of [["claude", { ...open, canCancel: true }, "Sign in with Claude"], ["codex", cx2, "Sign in with ChatGPT"]]) {
    st = base({ "/api/signin": { ...SIGNED_OUT, attempts: [a] } });
    ctx = world(st, (path, body, s) => { if (path === "/api/signin/cancel") s["/api/signin"] = { ...SIGNED_OUT, attempts: [{ ...a, status: "canceled", link: null, userCode: null, canCancel: false }] }; return { ok: true }; });
    c = await run(ctx);
    const inCard = (label) => $$(`#acct-${p} button`).find((x) => x.textContent.trim() === label);
    check(`${p}: a waiting sign-in offers Cancel beside Start a new sign-in`, !!inCard("Cancel") && !!inCard("Start a new sign-in"));
    inCard("Cancel")?.click(); await wait(50);
    check(`${p}: Cancel posts cancel with exactly this attempt`, JSON.stringify(ctx.posts.at(-1)) === JSON.stringify({ path: "/api/signin/cancel", body: { attemptId: a.attemptId } }), JSON.stringify(ctx.posts.at(-1)));
    check(`${p}: after Cancel the card is back at its start, with no error line`, !!inCard(start) && !$(`#acct-${p} .acct-say.bad`) && !inCard("Cancel"), card(p).textContent.replace(/\s+/g, " "));
    c.abort();
  }

  // 2c. Hosted: a sign-in that finishes on this page starts the agents that were waiting for it (once, for that
  // provider), and says so; a page that opens already signed in starts nothing.
  st = base({ "/api/signin": { ...SIGNED_OUT, attempts: [open] } });
  ctx = world(st, (path, body, s) => {
    if (path === "/api/signin/code") s["/api/signin"] = { ...SIGNED_OUT, current: { ...SIGNED_OUT.current, claude: { signedIn: true, account: "me@example.com" } } };
    if (path === "/api/studio/agents/after-sign-in") return { ok: true, relaunched: [{ seat: "a@r", launched: true }, { seat: "b@r", launched: true }, { seat: "c@r", launched: true }] };
    return { ok: true };
  });
  c = await run(ctx);
  $("#acct-claude-code").value = "CODE-2C"; button("Finish").click(); await wait(80);
  const after = ctx.posts.filter((x) => x.path === "/api/studio/agents/after-sign-in");
  check("2c: a finished Claude sign-in starts its waiting agents, once", after.length === 1 && after[0].body.provider === "claude", JSON.stringify(ctx.posts));
  check("2c: the card says they started", card("claude").textContent.includes("Started the 3 agents that were waiting for this sign-in."), card("claude").textContent.replace(/\s+/g, " "));
  c.abort();
  // A sign-in that finished while the page wasn't watching. Opening Accounts already signed in asks once (the
  // host starts only seats still waiting); nothing waiting: nothing said, and the page's re-reads don't ask again.
  ctx = world(base({ "/api/signin": { ...SIGNED_OUT, current: { ...SIGNED_OUT.current, claude: { signedIn: true } } } }), (path) => path === "/api/studio/agents/after-sign-in" ? { ok: true, relaunched: [] } : { ok: true });
  c = await run(ctx); await wait(50);
  check("2c: opening Accounts already signed in asks once, for Claude only", ctx.posts.filter((x) => x.path === "/api/studio/agents/after-sign-in").map((x) => x.body.provider).join() === "claude", JSON.stringify(ctx.posts));
  check("2c: nothing waiting, nothing said", !card("claude").textContent.includes("waiting for this sign-in"));
  c.abort();
  // The ones that didn't start are named (3 or fewer).
  st = base({ "/api/signin": { ...SIGNED_OUT, attempts: [open] } });
  ctx = world(st, (path, body, s) => {
    if (path === "/api/signin/code") s["/api/signin"] = { ...SIGNED_OUT, current: { ...SIGNED_OUT.current, claude: { signedIn: true } } };
    if (path === "/api/studio/agents/after-sign-in") return { ok: true, relaunched: [{ seat: "a@r", launched: true }, { seat: "builder@r", launched: false }, { seat: "tester@r", launched: false }] };
    return { ok: true };
  });
  c = await run(ctx); $("#acct-claude-code").value = "CODE-2D"; button("Finish").click(); await wait(80);
  check("2c: the ones that didn't start are named", card("claude").textContent.includes("builder and tester didn't start. Restart them from their page in Agents."), card("claude").textContent.replace(/\s+/g, " "));
  c.abort();

  // 3. Signed in, with two Claude accounts: the one in use, Use this one on the other.
  ctx = world(base({ "/api/signin": { ...SIGNED_OUT, current: { claude: { signedIn: true, account: "me@example.com", since: new Date().toISOString() }, codex: { signedIn: true } },
    accounts: { claude: [{ accountId: "claude-aaaaaaaaaaaa", label: "me@example.com", active: true }, { accountId: "claude-bbbbbbbbbbbb", label: XSS, active: false }], codex: [{ accountId: "codex-cccccccccccc", label: "Team", active: true }] } } }));
  c = await run(ctx);
  check("Claude says who it's signed in as", card("claude").textContent.includes("Signed in as me@example.com"));
  check("the account in use says so", card("claude").textContent.includes("used by your agents"));
  check("markup in a label is text, never an element", !$("#main img") && card("claude").textContent.includes(XSS));
  button("Use this one").click(); await wait(30);
  check("Use this one posts use with that account", ctx.posts.at(-1)?.path === "/api/signin/use" && ctx.posts.at(-1).body.accountId === "claude-bbbbbbbbbbbb");
  check("Codex names the account in use", card("codex").textContent.includes("Your agents use the account called Team."));
  c.abort();

  // 4. Codex open: the code to type, Copy, and Check.
  const cx = { attemptId: "c1", provider: "codex", status: "waiting", link: "https://auth.openai.com/codex/device", userCode: "WXYZ-12345", expiresAt: later(), createdAt: new Date().toISOString() };
  ctx = world(base({ "/api/signin": { ...SIGNED_OUT, attempts: [cx] } })); c = await run(ctx);
  check("Codex shows the one-time code", card("codex").textContent.includes("WXYZ-12345"));
  button("Check").click(); await wait(30);
  check("Check posts check with the attempt", ctx.posts.at(-1)?.path === "/api/signin/check" && ctx.posts.at(-1).body.attemptId === "c1");
  button("Start a new sign-in").click(); await wait(30);
  check("Codex: Start a new sign-in replaces this attempt", JSON.stringify(ctx.posts.at(-1)) === JSON.stringify({ path: "/api/signin/start", body: { provider: "codex", replaces: "c1" } }), JSON.stringify(ctx.posts.at(-1)));
  c.abort();

  // 5. Tailscale by auth key: a bad key is caught here (nothing sent); a good one is sent once and never shown.
  st = base(); ctx = world(st, (path, body, s) => { if (path === "/api/signin/tailscale/join") s["/api/signin/tailscale"] = { state: "connected", managedHere: true, tailnet: "me@example.com", machine: "box", ip: "100.101.102.103", devicesOnline: 2, listening: false, port: 7433, signedInAs: "me@example.com" }; return { ok: true, state: "connected" }; });
  c = await run(ctx); button("Use an auth key instead").click(); await wait();
  const key = $("#acct-ts-key"); key.value = "nope"; $$("#acct-ts button").find((b) => b.textContent.trim() === "Join with this key" && b.closest(".or-field")).click(); await wait();
  check("a bad key sends nothing and says so", !ctx.posts.length && card("ts").textContent.includes("doesn't look like a Tailscale auth key"));
  $("#acct-ts-key").value = "tskey-auth-k1234567890"; $$("#acct-ts button").find((b) => b.textContent.trim() === "Join with this key" && b.closest(".or-field")).click(); await wait(50);
  check("a good key posts join once", ctx.posts.length === 1 && ctx.posts[0].body.authKey === "tskey-auth-k1234567890");
  check("the key is never on the page", !main().innerHTML.includes("tskey-auth-k1234567890"));
  // 6. Connected: the line, the always-on warning with the port, Copy rule, the restart line (not listening), Leave.
  check("connected says the tailnet, machine, address and devices", card("ts").textContent.includes("On me@example.com as box (100.101.102.103). 2 devices online."));
  check("the warning is shown when connected, with the port", card("ts").textContent.includes("Every device on your Tailscale network can use this machine's agents") && card("ts").textContent.includes("port 7433"));
  check("Copy rule is offered", !!button("Copy rule"));
  check("not listening yet: the restart line", card("ts").textContent.includes("Restart OpenRig on this machine to start."));
  // Leave asks in place first (Stay first sends nothing; the red Leave, last, posts leave once.
  const leaves = () => ctx.posts.filter((x) => x.path === "/api/signin/tailscale/leave").length;
  button("Leave your Tailscale network").click(); await wait(30);
  const tsAsk = $("#acct-ts .acct-confirm[role='alertdialog']"), tsBtns = $$("#acct-ts .acct-confirm .or-actions button");
  check("Leave asks first, in place, and sends nothing yet", !!tsAsk && leaves() === 0 && tsAsk.textContent.includes("Take this machine off your Tailscale network? Your devices can't reach its agents until it joins again."));
  check("Leave's confirm: Stay first and plain, the red Leave last", tsBtns.map((b) => b.textContent.trim()).join("|") === "Stay|Leave" && !tsBtns[0].classList.contains("danger") && tsBtns[1].classList.contains("danger"));
  tsBtns[0].click(); await wait(30);
  check("Stay closes it and sends nothing", !$("#acct-ts .acct-confirm") && leaves() === 0);
  button("Leave your Tailscale network").click(); await wait(30); $("#acct-ts [data-act='leave-confirm']").click(); await wait(30);
  check("the red Leave posts leave once, with the same body", leaves() === 1 && JSON.stringify(ctx.posts.at(-1).body) === "{}");
  c.abort();

  // Remove an account and Disconnect ask the same way; Keep it sends nothing; the red one sends exactly what it sent before.
  ctx = world(base({ "/api/signin": { ...SIGNED_OUT, current: { claude: { signedIn: true, account: "me@example.com" }, codex: { signedIn: true } },
    accounts: { claude: [{ accountId: "claude-aaaaaaaaaaaa", label: "me@example.com", active: true }, { accountId: "claude-bbbbbbbbbbbb", label: "ops@example.com", active: false }], codex: [] } },
    "/api/hosts/project-secrets": { state: "resolved", connected: true, references: [] } }), () => ({ ok: true, done: true }));
  c = await run(ctx);
  for (const [id, trig, words, verb, path, body] of [
    ["claude", "remove", "Remove ops@example.com from this machine? Agents using it stop until you sign in again.", "Remove", "/api/signin/remove", { provider: "claude", accountId: "claude-bbbbbbbbbbbb" }],
    ["op", "disconnect", "Disconnect 1Password? Your agents can't read your project's secrets until you connect it again.", "Disconnect", "/api/hosts/project-secrets/disconnect", {}]]) {
    const n = () => ctx.posts.filter((x) => x.path === path).length;
    $(`#acct-${id} [data-act='${trig}']`).click(); await wait(30);
    const ask = $(`#acct-${id} .acct-confirm[role='alertdialog']`), bs = $$(`#acct-${id} .acct-confirm .or-actions button`);
    check(`${trig}: asks first, nothing sent`, !!ask && ask.querySelector("p")?.textContent === words && n() === 0, ask?.textContent);
    check(`${trig}: Keep it first and plain, the red ${verb} last`, bs.map((b) => b.textContent.trim()).join("|") === `Keep it|${verb}` && !bs[0].classList.contains("danger") && bs[1].classList.contains("danger"));
    bs[0].click(); await wait(30);
    check(`${trig}: Keep it closes it and sends nothing`, !$(`#acct-${id} .acct-confirm`) && n() === 0);
    $(`#acct-${id} [data-act='${trig}']`).click(); await wait(30); $(`#acct-${id} [data-act='${trig}-confirm']`).click(); await wait(50);
    check(`${trig}: the red ${verb} sends the same request once`, n() === 1 && JSON.stringify(ctx.posts.filter((x) => x.path === path)[0].body) === JSON.stringify(body));
  }
  c.abort();

  // 6b. A tailnet this Studio didn't join (the machine was on it before; or an older provider that doesn't say): only its name, the
  // warning, no address or devices, and NO Leave: one press must never take a machine off a network someone else manages.
  for (const managedHere of [false, undefined]) {
    ctx = world(base({ "/api/signin/tailscale": { state: "connected", ...(managedHere === false ? { managedHere } : {}), tailnet: "corp.example", machine: "host-a", ip: "100.90.1.2", devicesOnline: 9, listening: true, port: 7433 } })); c = await run(ctx);
    const tt = card("ts").textContent;
    check(`not joined here (${managedHere}): no names, not even the tailnet's`, tt.includes("This machine is on a Tailscale network.") && !tt.includes("corp.example") && !tt.includes("host-a") && !tt.includes("100.90.1.2") && !tt.includes("9 devices"), tt.slice(0, 200));
    check(`not joined here (${managedHere}): no Leave, and says where to change it`, !button("Leave your Tailscale network") && tt.includes("joined Tailscale outside Studio"));
    c.abort();
  }

  // 7. Linux without an operator: the one command, with Copy.
  ctx = world(base({ "/api/signin/tailscale": { state: "needs_operator", command: "sudo tailscale set --operator=agent" } })); c = await run(ctx);
  check("needs an admin command: shown with Copy", card("ts").textContent.includes("sudo tailscale set --operator=agent") && card("ts").textContent.includes("Run this once on the machine"));
  c.abort();
  // 7a. A hosted machine's provider sends no command (OpenRig runs it): the card says we allow it, with nothing to copy or run.
  ctx = world(base({ "/api/signin/tailscale": { state: "needs_operator" } })); c = await run(ctx);
  check("needs operator, no command: ask the operator agent", card("ts").textContent.includes("Tailscale changes need permission on this machine first. Ask your operator agent to allow them, then connect it here.") && !card("ts").textContent.includes("sudo") && !$("#acct-ts code"));
  c.abort();

  // 7b. Tailscale not set up on this machine yet: Coming soon, with the same chip.
  ctx = world(base({ "/api/signin/tailscale": { state: "not_set_up" } })); c = await run(ctx);
  check("Tailscale not set up: Coming soon", card("ts").textContent.includes("Coming soon.") && !button("Join your Tailscale network"));
  c.abort();
  // 7c. Switched off on a self-hosted machine (the provider says off: true): 'Off', and who turns it on; never 'Coming soon'.
  ctx = world(base({ "/api/signin/tailscale": { state: "not_set_up", off: true } })); c = await run(ctx);
  check("Tailscale off here: Off, and ask your operator", card("ts").textContent.includes("Tailscale is turned off on this machine. Ask your operator agent to turn it on, then connect it here.")
    && card("ts").textContent.includes("Off") && !card("ts").textContent.includes("Coming soon") && !button("Join your Tailscale network"));
  c.abort();

  // 8. 1Password not on this machine (local Studio before the next update): 1Password and Vercel both say so.
  ctx = world(base({ "/api/hosts/project-secrets": { ok: false, status: 404, why: "no" } })); c = await run(ctx);
  check("1Password: not on this machine yet", card("op").textContent.includes("Not available on this machine yet."));
  check("Vercel: the same", card("vercel").textContent.includes("Not available on this machine yet."));
  check("both chips say Coming soon", card("op").textContent.includes("Coming soon") && card("vercel").textContent.includes("Coming soon"));
  c.abort();

  // 9. 1Password connected with a VERCEL_TOKEN reference: the list, and Vercel is set up.
  ctx = world(base({ "/api/hosts/project-secrets": { state: "unverified", connected: true, references: [{ name: "VERCEL_TOKEN", reference: "op://V/Vercel/token" }, { name: "STRIPE_SECRET_KEY", reference: "op://V/Stripe/key" }] } }), () => ({ ok: true, done: true }));
  c = await run(ctx);
  // Only saved (state unverified): never green 'Connected'.
  check("1Password only saved: 'Saved, not checked yet', the list, not green", card("op").textContent.includes("Saved, not checked yet. 2 secrets set up for your agents:") && card("op").textContent.includes("op://V/Stripe/key") && !$("#acct-op .or-dot.ok"));
  check("1Password: Disconnect is red and last, after Add a secret", $("#acct-op .or-acts").lastElementChild?.dataset.act === "disconnect"
    && $("#acct-op [data-act='disconnect']").classList.contains("danger"));
  check("Vercel is set up", card("vercel").textContent.includes("Set up. Your agents can deploy to Vercel."));
  c.abort();
  // After a real check passes (resolved/used): Connected; a refused or failed check says so (red), never green.
  for (const [state, line, dot] of [["resolved", "Connected. 1 secret your agents can use:", "ok"], ["used", "Connected. 1 secret your agents can use:", "ok"], ["refused", "Saved, but the last check didn't pass.", "bad"], ["stale", "Saved, not checked yet.", "wait"]]) {
    ctx = world(base({ "/api/hosts/project-secrets": { state, connected: true, references: [{ name: "STRIPE_SECRET_KEY", reference: "op://V/Stripe/key" }] } })); c = await run(ctx);
    check(`1Password ${state}: ${line}`, card("op").textContent.includes(line) && !!$(`#acct-op .or-dot.${dot}`), card("op").textContent.slice(0, 160)); c.abort();
  }

  // 9c. Signed in with a token from the environment (current.<p>.via = "token"): 'Connected · token', the line and hint, and no Sign in,
  // Sign out or account controls. OAuth sign-ins are unchanged.
  for (const p of ["claude", "codex"]) {
    ctx = world(base({ "/api/signin": { ...SIGNED_OUT, current: { ...SIGNED_OUT.current, [p]: { signedIn: true, via: "token" } } } })); c = await run(ctx);
    const t = card(p).textContent, name = p === "claude" ? "Claude" : "Codex";
    check(p + " token: Connected · token, the line and the hint", t.includes("Connected · token") && t.includes("Your agents use a " + name + " token set on this machine, so there's nothing to sign in to here.")
      && t.includes("To change it, ask your operator agent to update the token where OpenRig runs.") && !!$("#acct-" + p + " .or-dot.ok"), t.slice(0, 200));
    check(p + " token: no sign-in or account controls", !$$("#acct-" + p + " button").length, $$("#acct-" + p + " button").map((x) => x.textContent).join("|"));
    c.abort();
  }

  // A provider-ending sign-out that wasn't confirmed keeps the account. Removing it anyway is a separate,
  // confirmed choice; Cancel must come before the final red action (destructive-last rule).
  for (const p of ["claude", "codex"]) {
    const accountId = `${p}-aaaaaaaaaaaa`;
    const signed = { ...SIGNED_OUT, current: { ...SIGNED_OUT.current, [p]: { signedIn: true } },
      accounts: { claude: [], codex: [], signoutEnds: true, [p]: [{ accountId, label: "QA account", active: true }] } };
    ctx = world(base({ "/api/signin": signed }), (path, body) => {
      if (path !== "/api/signin/signout") return { ok: true };
      if (!body.anyway) return { ok: true, signedOut: { revoke: "notConfirmed", complete: false, removedActive: false, stillActive: true } };
      signed.current[p] = { signedIn: false }; signed.accounts[p] = [];
      return { ok: true, signedOut: { revoke: "removedUnconfirmed", complete: true, removedActive: true, stillActive: false } };
    }); c = await run(ctx);
    $(`#acct-${p} [data-act="signout"]`).click(); await wait();
    check(`${p}: Sign out confirmation stays plain`, !$(`#acct-${p} [data-act="signout-confirm"]`).classList.contains("danger"));
    $(`#acct-${p} [data-act="signout-confirm"]`).click(); await wait();
    $(`#acct-${p} [data-act="remove-anyway"]`).click(); await wait();
    const actions = $$(`#acct-${p} .acct-confirm .or-actions button`);
    check(`${p}: remove-anyway confirmation has Cancel first and the red action last`,
      actions.length === 2 && actions[0].textContent === "Cancel" && !actions[0].classList.contains("danger")
      && actions[1].dataset.act === "remove-anyway-confirm" && actions[1].classList.contains("danger"));
    $(`#acct-${p} [data-act="remove-anyway-cancel"]`).click(); await wait();
    const signouts = () => ctx.posts.filter((x) => x.path === "/api/signin/signout");
    check(`${p}: cancelling remove-anyway sends nothing and keeps the account`, signouts().length === 1 && signed.current[p].signedIn);
    $(`#acct-${p} [data-act="remove-anyway"]`).click(); await wait();
    $(`#acct-${p} [data-act="remove-anyway-confirm"]`).click(); await wait();
    check(`${p}: confirming removes once, with the exact account and anyway flag`, signouts().length === 2
      && JSON.stringify(signouts()[1].body) === JSON.stringify({ provider: p, accountId, anyway: true }) && !signed.current[p].signedIn);
    c.abort();
  }

  // 10. A provider that still refuses a read (an older app's 403): its own words on the card, and nothing to press there.
  ctx = world(base({ "/api/signin": { ok: false, status: 403, why: "Sign in on this machine didn't answer this page." } })); c = await run(ctx);
  check("a refused read: the provider's words", text().includes("Sign in on this machine didn't answer this page.") && !text().includes("owner"));
  check("a refused read: no Sign in on its cards", !button("Sign in with Claude") && !button("Sign in with ChatGPT"));
  c.abort();

  // 10b. A sidebar link takes focus to its card (a11y); a signed-in row has its state word for a screen reader.
  { const sc = new AbortController(); place.sidebar($("#side"), {}, {}, sc.signal);
    ctx = world(base({ "/api/signin/tailscale": { state: "connected", managedHere: false, listening: true } })); c = await run(ctx);
    $("#side a[href='#acct-ts']").click(); await wait();
    check("a sidebar link focuses its card", document.activeElement === card("ts"), document.activeElement?.id);
    check("a signed-in sidebar row says its state to a screen reader", $("#side a[href='#acct-ts'] .or-sr")?.textContent === "Connected");
    c.abort(); sc.abort(); }

  c.abort();

  // 12. Joining or leaving a tailnet is the machine owner's (Apps' canJoin): anyone else sees one line, no Join, no key, no Leave; an Apps
  // that doesn't say canJoin keeps the old rule (case 1's Join).
  ctx = world(base({ "/api/signin/tailscale": { state: "signed_out", loginUrl: null, canJoin: false } })); c = await run(ctx);
  check("12: not the owner: no Join, no auth key", !button("Join your Tailscale network") && !$("#acct-ts-key") && !$$("#acct-ts button").some((b) => /key/i.test(b.textContent)), card("ts").textContent);
  check("12: not the owner: one plain line says whose it is", $("#acct-ts [data-ts-owner-only]")?.textContent === "Only this machine's owner can join it to a tailnet or take it off one.");
  c.abort();
  ctx = world(base({ "/api/signin/tailscale": { state: "connected", managedHere: true, tailnet: "example", machine: "box", ip: "100.64.0.1", devicesOnline: 2, canJoin: false } })); c = await run(ctx);
  check("12: connected, not the owner: no Leave", !button("Leave your Tailscale network") && !!$("#acct-ts [data-ts-owner-only]"));
  c.abort();
  ctx = world(base({ "/api/signin/tailscale": { state: "signed_out", loginUrl: null, canJoin: true } })); c = await run(ctx);
  check("12: the owner (canJoin true): Join, and no owner-only line", !!button("Join your Tailscale network") && !$("#acct-ts [data-ts-owner-only]"));
  c.abort();

  // A Claude sign-in saved, but putting it in place for the agents failed (the Sign in app's activation "failed"): the card says so and
  // offers Try again (Use), never "Not signed in yet." or a login ended elsewhere; after Use, the account is the agents'.
  {
    const acct = { accountId: "claude-aaaaaaaaaaaa", label: "maya@example.invalid", active: false };
    const placing = { box: "box", current: { claude: { signedIn: false }, codex: { signedIn: false } },
      attempts: [{ attemptId: "p1", provider: "claude", status: "verified", createdAt: new Date(Date.now() - 60_000).toISOString(), accountId: acct.accountId, account: acct.label, activation: "failed" }],
      accounts: { claude: [acct], codex: [] } };
    const st = base({ "/api/signin": placing });
    const ctx = world(st, (path, body, s) => { if (path === "/api/signin/use") s["/api/signin"] = { ...placing, current: { ...placing.current, claude: { signedIn: true, account: acct.label } },
      attempts: [{ ...placing.attempts[0], activation: "set" }], accounts: { claude: [{ ...acct, active: true }], codex: [] } }; return { ok: true }; });
    const c = await run(ctx);
    const words = card("claude")?.textContent.replace(/\s+/g, " ") ?? "";
    check("placing: the card says the sign-in worked but isn't the agents' yet", words.includes("Signed in as maya@example.invalid, but your agents couldn't switch to it yet."), words);
    check("placing: never 'Not signed in yet.' or a login ended elsewhere", !/Not signed in yet|any more|\/logout/.test(words), words);
    check("placing: Try again is offered", !!button("Try again"));
    button("Try again")?.click(); await wait(60);
    const used = ctx.posts.find((p) => p.path === "/api/signin/use");
    check("placing: Try again asks the Sign in app to use that account", !!used && (typeof used.body === "string" ? JSON.parse(used.body) : used.body).accountId === acct.accountId, JSON.stringify(ctx.posts));
    c.abort();
  }
  // A login ended elsewhere (claude auth logout): Core's reading of the running seat can lag it, so the chip never says "Signed in on this
  // computer" beside "aren't signed in ... any more".
  {
    const acct = { accountId: "claude-bbbbbbbbbbbb", label: "maya@example.invalid", active: false };
    const ended = { box: "box", current: { claude: { signedIn: false }, codex: { signedIn: false } }, attempts: [], accounts: { claude: [acct], codex: [] } };
    const roster = { agents: [{ app: "claude-code", state: "running", about: { thisMachine: true, startedAt: new Date(Date.now() - 600_000).toISOString() } }] };
    const c = await run(world(base({ "/api/signin": ended, "/api/studio/agents": roster })));
    const words = card("claude")?.textContent.replace(/\s+/g, " ") ?? "";
    check("ended elsewhere: the line says so", /any more/.test(words), words);
    check("ended elsewhere: no 'Signed in on this computer' chip beside it", !words.includes("Signed in on this computer"), words);
    c.abort();
  }
  return out;
};
window.harnessReady = true;
