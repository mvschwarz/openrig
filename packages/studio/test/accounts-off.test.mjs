// Sign-ins turned off on purpose: studio.json's apps list leaves out "accounts" (the Sign-ins app, which answers /api/signin* and
// 1Password's /api/hosts/project-secrets*). The runtime then answers those calls 404, and the page said "Couldn't check … Try again" and
// "Coming soon": neither was true. The host now says it's turned off (kind accounts_off) only when studio.json's own list shows it, and the
// page says what's off and how to turn it back on, once. Anything unknown (no studio.json, no list, a bare 404, a provider error) stays unknown.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fakeEl } from "./browser/tpl-string.mjs";
import accounts, { ACCOUNTS_OFF, accountsOff } from "../web/places/accounts/index.mjs";
import { createHost, appListed, ACCOUNTS_OFF as HOST_ACCOUNTS_OFF } from "../server/host.mjs";

test("appListed: true or false only from a readable apps list; anything else is unknown (null)", () => {
  const read = (s) => () => s;
  assert.equal(appListed({ studioDir: "/s" }, "accounts", read(JSON.stringify({ apps: ["files", "accounts"] }))), true);
  assert.equal(appListed({ studioDir: "/s" }, "accounts", read(JSON.stringify({ apps: ["files", "terminal"] }))), false, "listed without it: turned off");
  assert.equal(appListed({ studioDir: "/s" }, "accounts", read(JSON.stringify({ rig: "team" }))), null, "no apps list: unknown");
  assert.equal(appListed({ studioDir: "/s" }, "accounts", read("{not json")), null, "unreadable: unknown");
  assert.equal(appListed({ studioDir: "/s" }, "accounts", () => { throw Object.assign(new Error("x"), { code: "ENOENT" }); }), null, "missing: unknown");
  assert.equal(appListed({}, "accounts"), null, "no Studio folder: unknown");
  assert.equal(HOST_ACCOUNTS_OFF, ACCOUNTS_OFF, "the host and the page use one kind");
});

async function host(t, studio) {
  const seen = [];
  const sdk = http.createServer((req, res) => { seen.push(req.url); res.writeHead(404, { "content-type": "application/json" }); res.end(JSON.stringify({ error: "not found" })); });
  await new Promise((r) => sdk.listen(0, "127.0.0.1", r)); t.after(() => sdk.close());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "accounts-off-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (studio !== undefined) fs.writeFileSync(path.join(dir, "studio.json"), JSON.stringify(studio));
  const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "Harbor", lead: null, owner: { name: "Owner" }, writes: false, appsRoot: null, roots: {},
    origins: [], dataDir: null, studioDir: dir, sdkRuntime: `http://127.0.0.1:${sdk.address().port}` };
  const h = await createHost(cfg, {}); const s = http.createServer(h);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
  const get = async (p) => { const r = await fetch(`http://127.0.0.1:${cfg.port}${p}`); return { status: r.status, body: await r.json().catch(() => null) }; };
  return { get, seen };
}

test("the host: accounts left out of studio.json's apps answers both Sign-ins calls as turned off, without asking the runtime", async (t) => {
  const off = await host(t, { apps: ["files", "terminal"] });
  for (const p of ["/api/signin", "/api/signin/tailscale", "/api/hosts/project-secrets", "/api/hosts/project-secrets/references"]) {
    const r = await off.get(p);
    assert.equal(r.status, 404, p); assert.deepEqual(r.body, { ok: false, why: "Sign-ins is turned off on this machine.", kind: ACCOUNTS_OFF }, p);
  }
  assert.deepEqual(off.seen, [], "the runtime isn't asked");
  // Another app's call isn't this.
  await off.get("/api/hosts/other");
  assert.deepEqual(off.seen, ["/api/hosts/other"]);
});

test("the host: accounts listed, or no list to read, passes Sign-ins calls to the runtime as before (its 404 is not 'turned off')", async (t) => {
  for (const studio of [{ apps: ["files", "accounts"] }, { rig: "team" }, undefined]) {
    const w = await host(t, studio);
    const r = await w.get("/api/signin");
    assert.notEqual(r.body?.kind, ACCOUNTS_OFF, JSON.stringify(studio)); assert.deepEqual(w.seen, ["/api/signin"], JSON.stringify(studio));
  }
});

// ---- the page ----
const OFF = { ok: false, status: 404, kind: ACCOUNTS_OFF, why: "Sign-ins is turned off on this machine." };   // as ctx.api passes it on
async function page(reads) {
  const el = fakeEl(), c = new AbortController();
  const ctx = { workspace: "Harbor", live: () => {}, href: () => "/", go: () => {},
    api: async (p, init = {}) => (init.method === "POST" ? { ok: false } : reads[p] ?? { ok: false, status: 404, why: "Not a Studio route." }) };
  await accounts.main(el, {}, ctx, c.signal); c.abort();
  return el.innerHTML;
}
const base = (o = {}) => ({ "/api/studio/agents": { agents: [] }, "/api/places/machines/": { machines: [] }, ...o });

test("the page: turned off says what's off and the way back, once; no 'Couldn't check', 'Try again' or 'Coming soon' on any card", async () => {
  const h = await page(base({ "/api/signin": OFF, "/api/signin/tailscale": OFF, "/api/hosts/project-secrets": OFF }));
  assert.match(h, /data-accounts-off>Sign-ins is turned off on this machine: this Studio's studio\.json doesn't list the Sign-ins app \((&#34;|&quot;|")accounts(&#34;|&quot;|")\)/);
  assert.match(h, /To turn it back on, add (&#34;|&quot;|")accounts(&#34;|&quot;|") to the apps list in studio\.json and restart OpenRig\./);
  assert.equal((h.match(/data-accounts-off/g) ?? []).length, 1, "said once");
  assert.doesNotMatch(h, /Couldn't check|Try again|Coming soon|next update/);
  for (const id of ["claude", "codex", "github", "op", "vercel", "ts"]) assert.match(h, new RegExp(`id="acct-${id}"`), `${id}'s card is still there`);
  assert.doesNotMatch(h, /data-signin-unset/);
});

test("the page: a bare 404 or a provider error is unknown, never 'turned off': 'Couldn't check' and Try again stay", async () => {
  const bare = { ok: false, status: 404, why: "Not a Studio route." }, failed = { ok: false, status: 502, why: "This couldn't be loaded right now." };
  for (const r of [bare, failed]) {
    const h = await page(base({ "/api/signin": r, "/api/signin/tailscale": r, "/api/hosts/project-secrets": r }));
    assert.match(h, /id="acct-claude"[\s\S]*Couldn't check this account just now\./); assert.match(h, /Try again/);
    assert.doesNotMatch(h, /data-accounts-off|turned off/);
  }
  assert.equal(accountsOff({ signin: bare, secrets: failed }), false);
  assert.equal(accountsOff({ signin: { ok: true }, secrets: OFF }), true, "either read saying so is enough");
});

test("the host: with accounts turned off, a refused request is still refused first (403), never answered 'turned off'", async (t) => {
  const seen = [];
  const sdk = http.createServer((req, res) => { seen.push(req.url); res.writeHead(404); res.end("{}"); });
  await new Promise((r) => sdk.listen(0, "127.0.0.1", r)); t.after(() => sdk.close());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "accounts-off-order-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "studio.json"), JSON.stringify({ apps: ["files"] }));
  const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "Harbor", lead: null, owner: { name: "Owner" }, writes: false, appsRoot: null, roots: {},
    origins: [], dataDir: null, studioDir: dir, sdkRuntime: `http://127.0.0.1:${sdk.address().port}` };
  const h = await createHost(cfg, {}); const s = http.createServer(h);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
  const send = (method, p, headers) => new Promise((ok) => {
    const req = http.request({ host: "127.0.0.1", port: cfg.port, method, path: p, headers: { "content-type": "application/json", ...headers } }, (res) => {
      let b = ""; res.on("data", (d) => { b += d; }); res.on("end", () => ok({ status: res.statusCode, body: b })); });
    req.end(method === "POST" ? "{}" : undefined);
  });
  for (const p of ["/api/signin", "/api/hosts/project-secrets/connect"]) {
    const foreign = await send("POST", p, { origin: "https://evil.example" });
    assert.equal(foreign.status, 403, `${p} foreign Origin`); assert.doesNotMatch(foreign.body, /accounts_off/);
    const badHost = await send("GET", p, { host: "evil.example" });
    assert.equal(badHost.status, 403, `${p} bad Host`); assert.doesNotMatch(badHost.body, /accounts_off/);
  }
  // The same calls, from this Studio's own page: turned off.
  const own = await send("GET", "/api/signin", {});
  assert.equal(own.status, 404); assert.match(own.body, /accounts_off/);
  assert.deepEqual(seen, [], "the runtime is never asked");
});
