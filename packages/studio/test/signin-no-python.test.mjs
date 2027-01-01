// Sign-ins on a machine without python3: the Sign in app answers /api/signin 503 { state: "unavailable", reason: <its one sentence> }. That
// answer has no why/ok/kind, so the page's api() read it as Studio not answering and every card said "Couldn't check … Try again". The
// host now says exactly that answer as kind signin_no_python, and the page says what's missing and how to install it, once; 1Password keeps
// working. Every other answer, other 503s included, is as before.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fakeEl } from "./browser/tpl-string.mjs";
import accounts, { SIGNIN_NO_PYTHON, noPython, ACCOUNTS_OFF } from "../web/places/accounts/index.mjs";
import { createHost, SIGNIN_APP_NO_PYTHON, SIGNIN_NO_PYTHON as HOST_KIND } from "../server/host.mjs";

// The Sign in app's own sentence, as Studio Apps' providers/studio-signin/signin-server.mjs NO_PYTHON publishes it.
const PROVIDER = "Sign-ins needs Python 3 on this machine, and python3 wasn't found. Install it, then start the Studio again.";

async function host(t, answer, studio) {
  const sdk = http.createServer((req, res) => { const [status, body] = answer(req.url); res.writeHead(status, { "content-type": "application/json" }); res.end(typeof body === "string" ? body : JSON.stringify(body)); });
  await new Promise((r) => sdk.listen(0, "127.0.0.1", r)); t.after(() => sdk.close());
  let studioDir = null;
  if (studio) { studioDir = fs.mkdtempSync(path.join(os.tmpdir(), "nopy-")); fs.writeFileSync(path.join(studioDir, "studio.json"), JSON.stringify(studio)); t.after(() => fs.rmSync(studioDir, { recursive: true, force: true })); }
  const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "Harbor", lead: null, owner: { name: "Owner" }, writes: false, appsRoot: null, roots: {},
    origins: [], dataDir: null, studioDir, sdkRuntime: `http://127.0.0.1:${sdk.address().port}` };
  const h = await createHost(cfg, {}); const s = http.createServer(h);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
  return async (p) => { const r = await fetch(`http://127.0.0.1:${cfg.port}${p}`); return { status: r.status, text: await r.text() }; };
}

test("the host: the Sign in app's exact no-Python answer is said as signin_no_python; the sentence it matches is the app's own", async (t) => {
  assert.equal(SIGNIN_APP_NO_PYTHON, PROVIDER); assert.equal(HOST_KIND, SIGNIN_NO_PYTHON);
  const get = await host(t, () => [503, { state: "unavailable", reason: PROVIDER }]);
  for (const p of ["/api/signin", "/api/signin/status"]) {
    const r = await get(p);
    assert.equal(r.status, 503, p); assert.deepEqual(JSON.parse(r.text), { ok: false, why: "Sign-ins needs Python 3 on this machine.", kind: SIGNIN_NO_PYTHON }, p);
  }
});

test("the host: any other 503 passes through as it came, byte for byte (never read as missing Python)", async (t) => {
  for (const body of [{ state: "unavailable", reason: "the sign-in took too long to answer" }, { state: "unavailable", reason: "the sign-in couldn't run" }, { state: "unavailable" },
    { state: "down", reason: PROVIDER }, "not json"]) {
    const raw = typeof body === "string" ? body : JSON.stringify(body);
    const get = await host(t, () => [503, raw]);
    const r = await get("/api/signin");
    assert.equal(r.status, 503); assert.equal(r.text, raw, raw);
  }
  // The same answer on another app's route isn't Sign-ins'.
  const other = await host(t, () => [503, { state: "unavailable", reason: PROVIDER }]);
  const r = await other("/api/hosts/project-secrets");
  assert.equal(r.status, 503); assert.deepEqual(JSON.parse(r.text), { state: "unavailable", reason: PROVIDER });
  // A good answer is untouched.
  const ok = await host(t, () => [200, { current: { claude: { signedIn: true } } }]);
  assert.deepEqual(JSON.parse((await ok("/api/signin")).text), { current: { claude: { signedIn: true } } });
});

test("the host: Sign-ins turned off in studio.json is still said as that, before anything is asked", async (t) => {
  const get = await host(t, () => [503, { state: "unavailable", reason: PROVIDER }], { apps: ["files"] });
  assert.equal(JSON.parse((await get("/api/signin")).text).kind, ACCOUNTS_OFF);
});

// ---- the page ----
const NOPY = { ok: false, status: 503, kind: SIGNIN_NO_PYTHON, why: "Sign-ins needs Python 3 on this machine." };   // as api() passes it on
async function page(reads) {
  const el = fakeEl(), c = new AbortController();
  const ctx = { workspace: "Harbor", live: () => {}, href: () => "/", go: () => {},
    api: async (p, init = {}) => (init.method === "POST" ? { ok: false } : reads[p] ?? { ok: false, status: 404, why: "Not a Studio route." }) };
  await accounts.main(el, {}, ctx, c.signal); c.abort();
  return el.innerHTML;
}
const base = (o = {}) => ({ "/api/studio/agents": { agents: [] }, "/api/places/machines/": { machines: [] }, "/api/signin/tailscale": { state: "connected" },
  "/api/hosts/project-secrets": { configured: false, references: [] }, ...o });

test("the page: no Python says what's missing and how to install it, once; Claude and Codex keep their own sign-in, never 'Couldn't check'", async () => {
  const h = await page(base({ "/api/signin": NOPY }));
  assert.match(h, /data-signin-no-python>Sign-ins needs Python 3 on this machine, and it isn't installed\. Install it from python\.org\/downloads/);
  assert.match(h, /xcode-select --install/); assert.match(h, /sudo apt install python3/); assert.match(h, /then restart OpenRig\. 1Password works without it\./);
  assert.equal((h.match(/data-signin-no-python/g) ?? []).length, 1, "said once");
  const claude = h.slice(h.indexOf('id="acct-claude"'), h.indexOf('id="acct-codex"'));
  assert.doesNotMatch(claude, /Couldn't check|Try again/); assert.match(claude, /Claude Code's own sign-in/);
  assert.match(h, /id="acct-op"/, "1Password's card is there, drawn from its own read");
  assert.doesNotMatch(h, /data-accounts-off|data-signin-unset/);
});

test("the page: a 503 that isn't the no-Python answer is unknown: 'Couldn't check' and Try again, no Python line", async () => {
  const h = await page(base({ "/api/signin": { ok: false, status: 503, why: "This couldn't be loaded right now." } }));
  assert.match(h, /id="acct-claude"[\s\S]*Couldn't check this account just now\./); assert.match(h, /Try again/);
  assert.doesNotMatch(h, /data-signin-no-python|Python/);
  assert.equal(noPython({ ok: false, status: 503 }), false); assert.equal(noPython(NOPY), true);
});

// A 503 whose body stalls after its headers is read only while the page waits: when the page goes, the read to the apps runtime goes too.
test("the host: a sign-in 503 that stalls after its headers is let go when the page goes", async (t) => {
  let closed = false;
  const sdk = http.createServer((req, res) => { res.writeHead(503, { "content-type": "application/json" }); res.write("{"); req.socket.on("close", () => { closed = true; }); });
  await new Promise((r) => sdk.listen(0, "127.0.0.1", r)); t.after(() => { sdk.closeAllConnections?.(); sdk.close(); });
  const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "Harbor", lead: null, owner: { name: "Owner" }, writes: false, appsRoot: null, roots: {},
    origins: [], dataDir: null, studioDir: null, sdkRuntime: `http://127.0.0.1:${sdk.address().port}` };
  const h = await createHost(cfg, {}); const s = http.createServer(h);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => { s.closeAllConnections?.(); s.close(); }); cfg.port = s.address().port;
  const ac = new AbortController();
  const asked = fetch(`http://127.0.0.1:${cfg.port}/api/signin`, { signal: ac.signal }).catch(() => "gone");
  await new Promise((r) => setTimeout(r, 200));
  ac.abort(); await asked;
  for (let i = 0; i < 20 && !closed; i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(closed, true, "the runtime's stalled answer is let go with the page");
});
