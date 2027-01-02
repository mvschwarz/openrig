// The Accounts place in every state a person can meet, drawn by the real place module with the real kit CSS
// from a fake ctx. ?s=<scenario> draws one (for screenshots at 1280 and 390 px); window.harness.run() checks them all, including
// what each state is meant to show, nothing running off a phone screen, and a pasted key or code never staying on the page.
import place from "/web/places/accounts/index.mjs";

const $ = (s, r = document) => r.querySelector(s), $$ = (s, r = document) => [...r.querySelectorAll(s)];
const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const later = () => new Date(Date.now() + 600_000).toISOString();
const OUT = { box: "box", current: { claude: { signedIn: false }, codex: { signedIn: false } }, attempts: [], accounts: { claude: [], codex: [] } };
const base = (o = {}) => ({ "/api/signin": OUT, "/api/signin/tailscale": { state: "signed_out", loginUrl: null }, "/api/hosts/project-secrets": { state: "unconfigured" }, "/api/studio/place": { access: "owner" }, ...o });
const TS = (t) => base({ "/api/signin/tailscale": t });
const CONNECTED = { state: "connected", managedHere: true, tailnet: "example.ts-net", machine: "studio-box", ip: "100.64.0.7", signedInAs: "pat@example.com", devicesOnline: 3, port: 7433 };
export const SCENARIOS = {
  cold: base(),
  "claude-waiting": base({ "/api/signin": { ...OUT, attempts: [{ provider: "claude", attemptId: "a1", status: "waiting", link: "https://claude.ai/oauth/x", expiresAt: later(), createdAt: new Date().toISOString() }] } }),
  "codex-waiting": base({ "/api/signin": { ...OUT, attempts: [{ provider: "codex", attemptId: "a2", status: "waiting", link: "https://auth.openai.com/codex/device", userCode: "ABCD-1234", expiresAt: later(), createdAt: new Date().toISOString() }] } }),
  "signed-in-several": base({ "/api/signin": { box: "box", current: { claude: { signedIn: true, account: "pat@example.com", since: "2026-11-22T08:00:00Z" }, codex: { signedIn: true } }, attempts: [],
    accounts: { claude: [{ accountId: "claude-aaaaaaaaaaaa", label: "pat@example.com", active: true }, { accountId: "claude-bbbbbbbbbbbb", label: "lee@example.com", active: false }], codex: [{ accountId: "codex-aaaaaaaaaaaa", label: "Pat's ChatGPT", active: true }] } } }),
  "op-connected": base({ "/api/hosts/project-secrets": { state: "resolved", connected: true, references: [{ name: "STRIPE_SECRET_KEY", reference: "op://Prod/Stripe/secret" }, { name: "VERCEL_TOKEN", reference: "op://Prod/Vercel/token" }] } }),
  "op-connected-no-vercel": base({ "/api/hosts/project-secrets": { state: "resolved", connected: true, references: [{ name: "STRIPE_SECRET_KEY", reference: "op://Prod/Stripe/secret" }] } }),
  "op-not-here": base({ "/api/hosts/project-secrets": { ok: false, status: 404, why: "no" } }),
  "ts-not-set-up": TS({ state: "not_set_up" }), "ts-not-installed": TS({ state: "not_installed" }), "ts-not-running": TS({ state: "not_running" }),
  "ts-off": TS({ state: "off" }), "ts-operator": TS({ state: "needs_operator", command: "sudo tailscale set --operator=pat" }),
  "ts-admin": TS({ state: "awaiting_approval" }), "ts-approve": TS({ state: "signed_out", loginUrl: "https://login.tailscale.com/a/abc123" }),
  "ts-connected-restart": TS({ ...CONNECTED, listening: false }), "ts-connected": TS({ ...CONNECTED, listening: true }),
  // Every provider read refused (an older app's 403): each card says the provider's own words.
  "refused": base({ "/api/signin": { ok: false, status: 403, why: "Sign in on this machine didn't answer this page." },
    "/api/signin/tailscale": { ok: false, status: 403, why: "Sign in on this machine didn't answer this page." },
    "/api/hosts/project-secrets": { ok: false, status: 403, why: "Sign in on this machine didn't answer this page." } }),
  // The Sign in provider not set up on the box (503 + kind not_set_up), and a sign-in read that failed.
  "signin-not-set-up": base({ "/api/signin": { ok: false, status: 503, kind: "not_set_up", why: "Sign-in isn't set up on this box: SIGNIN_HOME isn't set as it must be. Nothing was started." } }),
  "signin-down": base({ "/api/signin": { ok: false, status: 503, why: "This couldn't be loaded right now." } }),
  // Claude's own sign-in unknown (signedIn null), with a verified sign-in whose switch for the agents stopped part way (placingOf): the
  // placement leads, chip included. Without that evidence, the unknown chip stays (CodeRabbit on #5331).
  "claude-placing-unknown": base({ "/api/signin": { ...OUT, current: { claude: { signedIn: null }, codex: { signedIn: false } },
    attempts: [{ provider: "claude", attemptId: "a9", status: "verified", createdAt: new Date().toISOString(), accountId: "claude-aaaaaaaaaaaa", account: "pat@example.com", activation: "unfinished" }],
    accounts: { claude: [{ accountId: "claude-aaaaaaaaaaaa", label: "pat@example.com", active: false }], codex: [] } } }),
  "claude-unknown": base({ "/api/signin": { ...OUT, current: { claude: { signedIn: null }, codex: { signedIn: false } } } }),
};
function world(state, onPost = () => ({ ok: true })) {
  const ctx = { posts: [], href: () => "/", go: () => {}, live: () => {} };
  ctx.api = (path, init = {}) => { if (init.method === "POST") { ctx.posts.push({ path, body: init.body }); return Promise.resolve(onPost(path, init.body, state)); }
    const v = state[path]; return Promise.resolve(typeof v === "function" ? v() : v ?? { ok: false, status: 404, why: "no" }); };
  return ctx;
}
const draw = async (state, onPost) => { const ctx = world(state, onPost), c = new AbortController(); $("#main").replaceChildren(); place.sidebar?.($("#side")); await place.main($("#main"), {}, ctx, c.signal); await wait(); return { ctx, c }; };
const text = () => $("#main").textContent.replace(/\s+/g, " ");
const btn = (label) => $$("#main button").find((b) => b.textContent.trim() === label);
const s = new URLSearchParams(location.search).get("s"), ask = new URLSearchParams(location.search).get("ask");
// &ask=<data-act> opens that red action's in-place confirm (Remove, Disconnect, Leave) for a screenshot.
if (s && SCENARIOS[s]) draw(SCENARIOS[s]).then(async () => { if (ask) { $(`#main [data-act='${ask}']`)?.click(); await wait(); } window.drawn = true; });

window.harness = { run: async () => {
  const out = [], check = (name, ok, detail = "") => out.push({ name, ok: !!ok, detail: String(detail) });
  const says = (name, sc, want) => async () => { const { c } = await draw(SCENARIOS[sc]); check(name, text().includes(want), want); c.abort(); };
  for (const f of [
    says("Tailscale not installed", "ts-not-installed", "Tailscale isn't installed on this machine."),
    says("Tailscale not running", "ts-not-running", "Tailscale isn't running on this machine."),
    says("Tailscale off", "ts-off", "Tailscale is turned off on this machine."),
    says("Tailscale waiting for admin", "ts-admin", "Waiting for your Tailscale admin to approve this machine."),
    says("Tailscale waiting for you", "ts-approve", "Approve this machine in Tailscale to finish."),
    says("Tailscale operator command", "ts-operator", "sudo tailscale set --operator=pat"),
    says("Tailscale connected line", "ts-connected", "On example.ts-net as studio-box (100.64.0.7). 3 devices online."),
    says("the warning, connected", "ts-connected", "Every device on your Tailscale network can use this machine's agents."),
    says("the restart line only while not listening", "ts-connected-restart", "OpenRig isn't using your Tailscale network yet."),
    says("Codex code shown while waiting", "codex-waiting", "ABCD-1234"),
    says("1Password connected count", "op-connected", "Connected. 2 secrets your agents can use:"),
    says("Vercel set up", "op-connected", "Set up. Your agents can deploy to Vercel."),
    says("Vercel steps once 1Password is there", "op-connected-no-vercel", "Create a token in Vercel →"),
    says("1Password not on this machine", "op-not-here", "Not available on this machine yet. It comes with the next update."),
    says("a refused read", "refused", "Sign in on this machine didn't answer this page."),
  ]) await f();
  { const { c } = await draw(SCENARIOS["ts-connected"]); check("no restart line while listening", !text().includes("OpenRig isn't using your Tailscale network yet.")); c.abort(); }
  { const { c } = await draw(SCENARIOS.refused); check("a refused read: no action buttons", !btn("Sign in with Claude") && !btn("Join your Tailscale network") && !$("#acct-op-token")); c.abort(); }
  // Sign-in not set up reads as Coming soon (no Try again); a failed read has a short chip, the sentence in the card.
  { const { c } = await draw(SCENARIOS["signin-not-set-up"]);
    for (const k of ["claude", "codex"]) { const t = $(`#acct-${k}`).textContent.replace(/\s+/g, " ");
      // The card says whose sign-in the agents use (the coding agent's own, on this computer), not "Not available".
      const own = k === "claude" ? "Your agents use Claude Code's own sign-in on this computer." : "Your agents use Codex's own sign-in on this computer.";
      check(`${k}: not set up says so once (the sentence, no chip)`, !t.includes("Coming soon") && t.includes(own) && !t.includes("Not available") && !t.includes("Try again") && !$(`#acct-${k} .or-status, #acct-${k} [class*="chip"]`), t.slice(0, 160)); }
    c.abort(); }
  { const { c } = await draw(SCENARIOS["signin-down"]);
    for (const k of ["claude", "codex"]) { const chip = $(`#acct-${k} .acct-head .or-status`)?.textContent.trim(), t = $(`#acct-${k}`).textContent;
      check(`${k}: a failed read has a short chip and Try again`, chip === "Couldn't check" && t.includes("Couldn't check this account just now.") && t.includes("Try again"), chip); }
    c.abort(); }
  // CodeRabbit on #5331: a recognized placement decides the chip before the unknown fallback; with no placement evidence it stays.
  { const { c } = await draw(SCENARIOS["claude-placing-unknown"]); const card = $("#acct-claude"), chip = $("#acct-claude .acct-head .or-status")?.textContent.trim() ?? "";
    check("Claude unknown, a placement under way: the placement's line and Finish, never 'Couldn't check'", !!$("#acct-claude [data-placing]") && !!$("#acct-claude [data-act='placing']") && chip !== "Couldn't check" && !card.textContent.includes("Couldn't check"), chip || card.textContent.slice(0, 160));
    c.abort(); }
  { const { c } = await draw(SCENARIOS["claude-unknown"]); const chip = $("#acct-claude .acct-head .or-status")?.textContent.trim();
    check("Claude unknown, no placement: the unknown chip stays", chip === "Couldn't check" && !$("#acct-claude [data-placing]"), chip); c.abort(); }
  // A waiting Tailscale login keeps the auth key and a way to start again (tailscale logout drops the pending login).
  { const { ctx, c } = await draw(SCENARIOS["ts-approve"]);
    check("Tailscale waiting: the key is still offered", !!$$("#acct-ts button").find((b) => b.textContent.trim() === "Use an auth key instead"));
    const again = $$("#acct-ts button").find((b) => b.textContent.trim() === "Start a new sign-in"); check("Tailscale waiting: Start a new sign-in", !!again);
    again?.click(); await wait(60); check("Start a new sign-in ends the waiting login (leave)", ctx.posts.some((x) => x.path === "/api/signin/tailscale/leave"));
    c.abort(); }
  { const { c } = await draw(SCENARIOS.refused); const ts = $("#acct-ts").textContent; check("a refused read: nothing to press on Tailscale", !ts.includes("Join your Tailscale network") && !ts.includes("Start a new sign-in")); c.abort(); }
  // A provider refusal that starts lowercase is shown as a sentence, and the token never stays on the page.
  { const { c } = await draw(SCENARIOS.cold, (path) => (path.endsWith("/connect") ? { ok: false, status: 400, why: "the Studio's settings are busy; nothing was changed. Try again in a moment." } : { ok: true }));
    const i = $("#acct-op-token"); i.value = "ops_qa_not_a_real_token"; $$("#acct-op button").find((b) => b.textContent.trim() === "Connect").click(); await wait(60);
    const note = $("#acct-op .acct-say")?.textContent || "";
    check("1Password refusal is shown as a sentence", note.startsWith("The Studio's settings are busy"), note);
    check("the 1Password token isn't on the page after", !document.body.innerHTML.includes("ops_qa_not_a_real_token")); c.abort(); }
  // Every read refused: each card says the provider's words; nothing reads as a failure, and nothing says "owner".
  { const { c } = await draw(SCENARIOS.refused); const t = text();
    check("a refused read: no 'Couldn't check' anywhere", !t.includes("Couldn't check") && !t.includes("Try again") && !t.includes("owner"), t.slice(0, 200));
    check("a refused read: every card says the provider's words", ["claude", "codex", "op", "vercel", "ts"].every((k) => $(`#acct-${k}`)?.textContent.includes("Sign in on this machine didn't answer this page.")));
    c.abort(); }
  // Codex Check while the person hasn't finished says so (the provider answers 200 with the attempt still waiting).
  { const { c } = await draw(SCENARIOS["codex-waiting"], (path, body) => (path === "/api/signin/check" ? { attemptId: body.attemptId, provider: "codex", status: "waiting" } : { ok: true }));
    $$("#acct-codex button").find((b) => b.textContent.trim() === "Check").click(); await wait(80);
    check("Codex Check, not finished: says so", ($("#acct-codex .acct-say")?.textContent || "").includes("Not finished yet."), $("#acct-codex .acct-say")?.textContent); c.abort(); }
  // Join answered needs_operator: the command stays on the card although the next status still reads signed out.
  { const { c } = await draw(SCENARIOS.cold, (path) => (path === "/api/signin/tailscale/join" ? { state: "needs_operator", command: "sudo tailscale set --operator=pat" } : { ok: true }));
    $$("#acct-ts button").find((b) => b.textContent.trim() === "Join your Tailscale network").click(); await wait(80);
    const t = $("#acct-ts").textContent;
    check("Join that needs an operator shows the command", t.includes("Run this once on the machine, then come back:") && t.includes("sudo tailscale set --operator=pat"), t.slice(0, 200)); c.abort(); }
  // On a hosted machine the provider sends no command: the held refusal says OpenRig allows it, with nothing to copy or run.
  { const { c } = await draw(SCENARIOS.cold, (path) => (path === "/api/signin/tailscale/join" ? { state: "needs_operator" } : { ok: true }));
    $$("#acct-ts button").find((b) => b.textContent.trim() === "Join your Tailscale network").click(); await wait(80);
    const t = $("#acct-ts").textContent;
    check("Join refused with no command: the operator agent's words, no command", t.includes("Tailscale changes need permission on this machine first.") && !t.includes("sudo") && !$("#acct-ts code"), t.slice(0, 200)); c.abort(); }
  // The key form has its own button words (not a second "Join your Tailscale network").
  { const { c } = await draw(SCENARIOS.cold); $$("#acct-ts button").find((b) => b.textContent.trim() === "Use an auth key instead").click(); await wait();
    const labels = $$("#acct-ts button").map((b) => b.textContent.trim());
    check("one 'Join your Tailscale network' button, and the key's own 'Join with this key'", labels.filter((x) => x === "Join your Tailscale network").length === 1 && labels.includes("Join with this key"), labels.join(" | ")); c.abort(); }
  // Copy rule says Copied when the clipboard takes it.
  { const real = navigator.clipboard; let got = null;
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (t) => { got = t; } } });
    const { c } = await draw(SCENARIOS["ts-connected"]); const b = $$("#acct-ts button").find((x) => x.textContent.trim() === "Copy rule"); b.click(); await wait(60);
    check("Copy rule copies the grant and says Copied", got?.includes('"grants"') && b.textContent.trim() === "Copied", `${b.textContent.trim()} / ${String(got).slice(0, 40)}`);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: real }); c.abort(); }
  // Copy rule when the browser refuses the clipboard: the rule appears on the card to select, and fits a phone screen.
  { const real = navigator.clipboard;
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async () => { throw new Error("NotAllowedError"); } } });
    const { c } = await draw(SCENARIOS["ts-connected"]); $$("#acct-ts button").find((x) => x.textContent.trim() === "Copy rule").click(); await wait(80);
    const pre = $("#acct-ts pre.acct-rule");
    check("Copy rule refused: the rule is shown to select", !!pre && pre.textContent.includes('"grants"'));
    if (innerWidth < 500) check("the shown rule fits the screen", !!pre && pre.getBoundingClientRect().right <= innerWidth + 1, pre?.getBoundingClientRect().right);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: real }); c.abort(); }
  // The auth key: typed, sent once in the POST, then gone from the page.
  { const { ctx, c } = await draw(SCENARIOS.cold, () => ({ state: "connected" }));
    $$("#main button").find((b) => b.textContent.trim() === "Use an auth key instead").click(); await wait();
    const i = $("#acct-ts-key"); check("the key field is a password field", i?.type === "password");
    i.value = "tskey-auth-kQA1234567CNTRL-abcdefghijklmnop"; $$("#acct-ts .acct-row button")[0].click(); await wait(60);
    check("the key went in the join POST", ctx.posts.some((p) => p.path === "/api/signin/tailscale/join" && p.body.authKey?.startsWith("tskey-auth-")));
    check("the key is nowhere on the page after", !document.body.innerHTML.includes("tskey-auth-kQA")); c.abort(); }
  // The Claude code: pasted into a password field, sent, cleared.
  { const { ctx, c } = await draw(SCENARIOS["claude-waiting"]); const i = $("#acct-claude-code"); check("Claude's code field is a password field", i?.type === "password");
    i.value = "QA-CODE-123456"; btn("Finish").click(); await wait(60);
    check("the Claude code went in the POST and the field is empty", ctx.posts.some((p) => p.body?.code === "QA-CODE-123456") && !document.body.innerHTML.includes("QA-CODE-123456")); c.abort(); }
  // By the card's own width (760 px or less), a narrow card (a phone, or ~760-1000 px with the sidebar showing) puts its actions under the
  // body, and the body keeps a readable width; a wide one keeps them at the right.
  { const { c } = await draw(SCENARIOS["signed-in-several"]);
    const cardEl = $("#acct-claude"), body = $("#acct-claude .acct-body").getBoundingClientRect(), acts = $("#acct-claude .acct-acts").getBoundingClientRect(), w = cardEl.getBoundingClientRect().width;
    if (innerWidth >= 760 && innerWidth <= 860) check(`at ${innerWidth} px with the sidebar showing, the card stacks (800 px check)`, w <= 760, `${Math.round(w)} px card`);
    if (w <= 760) check(`a ${Math.round(w)} px card: the actions sit under the body, and the body keeps a readable width`, acts.top >= body.bottom - 1 && body.width >= w - 80, `body ${Math.round(body.width)} px, acts top ${Math.round(acts.top)} / body bottom ${Math.round(body.bottom)}`);
    else check(`a ${Math.round(w)} px card: the actions at the right of the body, and the body still readable`, acts.left >= body.right - 1 && body.width >= 280, `body ${Math.round(body.width)} px`);
    c.abort(); }
  // The confirms fit their card at every width (Remove, Leave): nothing runs past the card's edge.
  for (const [sc, trig] of [["signed-in-several", "remove"], ["ts-connected", "leave"]]) { const { c } = await draw(SCENARIOS[sc]);
    $(`#main [data-act='${trig}']`).click(); await wait();
    const box = $("#main .acct-confirm"), cardR = box?.closest(".acct-card").getBoundingClientRect(), over = box ? $$("button, p", box).filter((e) => e.getBoundingClientRect().right > cardR.right + 1).length : -1;
    check(`${trig}: its confirm fits its card at ${innerWidth} px`, !!box && over === 0, over); c.abort(); }
  // Keyboard focus around a confirm (web/kit/confirm.mjs): in to its safe button, back to the button that opened it, and left alone by a redraw.
  { const s = SCENARIOS["signed-in-several"]; let signin = s["/api/signin"];
    const { c } = await draw({ ...s, "/api/signin": () => signin }, (path) => { if (path.endsWith("/signout")) signin = OUT; return { ok: true }; });
    const act = (a) => $(`#acct-claude [data-act='${a}']`), on = () => document.activeElement, ask = () => $("#acct-claude .acct-confirm");
    const words = () => `${on()?.dataset?.act ?? on()?.tagName}`, esc = () => on().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    act("signout").focus(); act("signout").click(); await wait();
    check("Sign out: its confirm is named by its question", ask()?.getAttribute("aria-labelledby") && document.getElementById(ask().getAttribute("aria-labelledby")) === $("p", ask()));
    check("Sign out: focus goes to Cancel", on() === act("signout-cancel"), words());
    { const ring = getComputedStyle(on()), reach = parseFloat(ring.outlineWidth) + parseFloat(ring.outlineOffset), gap = on().getBoundingClientRect().left - act("signout-confirm").getBoundingClientRect().right;
      check("Cancel's focus ring stays clear of the button beside it", ring.outlineStyle === "solid" && reach < gap, `${reach} px ring, ${gap} px gap`); }
    act("signout-confirm").focus(); $$("#acct-ts button").find((b) => b.textContent.trim() === "Use an auth key instead").click(); await wait();
    check("a redraw with the confirm open leaves focus alone", !!$("#acct-ts-key") && on() === act("signout-confirm"), words());
    esc(); await wait(); check("Esc closes it and focus is back on Sign out", !ask() && on() === act("signout"), words());
    act("remove").focus(); act("remove").click(); await wait(); check("Remove: focus goes to Keep it, never the red button", on() === act("remove-keep"), words());
    on().click(); await wait(); check("Keep it: focus is back on Remove", !ask() && on() === act("remove"), words());
    act("signout").focus(); act("signout").click(); await wait(); act("signout-confirm").focus(); act("signout-confirm").click(); await wait(80);
    check("signed out: focus is on the card's Sign in with Claude, never lost", on()?.textContent.trim() === "Sign in with Claude", words()); c.abort(); }
  // Phone width: nothing wider than the screen, in every scenario.
  for (const [name, sc] of Object.entries(SCENARIOS)) { const { c } = await draw(sc);
    const over = $$("#main *").filter((e) => { const r = e.getBoundingClientRect(); return r.width && r.right > innerWidth + 1; }).map((e) => e.tagName + "." + (e.className || "")).slice(0, 3);
    if (innerWidth < 500) check(`${name}: nothing off a ${innerWidth} px screen`, over.length === 0, over.join(" ")); c.abort(); }
  return out;
} };
