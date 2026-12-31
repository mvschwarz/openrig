// Preview what your team builds: the gateway puts each preview on its OWN origin (a slot), admits a person only through Studio's
// ticket, streams HTTP and websocket upgrades to the preview's CURRENT port, never forwards Studio's credentials, never takes an address
// from a request, and answers a stopped, removed or reassigned preview honestly, never with the other worktree.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { previewGateway, slotsOf, faceFor, PREVIEW_WORDS, cookieTag, tagCookie } from "../server/preview-gateway.mjs";
import { parseProcNetTcp, parseLsofListen, parseLsofCwd, parsePsCommands, isAgentProcess, isDevServer, machineListeners, discover, registry, devtoolsProbe } from "../server/previews.mjs";
import { spawn } from "node:child_process";

const listen = (srv) => new Promise((r) => srv.listen(0, "127.0.0.1", () => r(srv.address().port)));

// A dev server: answers with what it received (so a test can see the forwarded headers), and a raw websocket echo on /_next/webpack-hmr.
async function devServer(t, name) {
  const seen = [], sockets = [];
  const srv = http.createServer((req, res) => {
    seen.push({ url: req.url, headers: req.headers });
    if (req.url === "/go") { res.writeHead(302, { location: `http://localhost:${srv.address().port}/landed`, "set-cookie": "app=1; Domain=localhost; Path=/" }); return res.end(); }
    res.writeHead(200, { "content-type": "text/plain", "set-cookie": "app_session=keep; Path=/" }); res.end(`${name} ${req.url}`);
  });
  srv.on("upgrade", (req, socket) => {
    seen.push({ url: req.url, headers: req.headers, upgrade: true }); sockets.push(socket);
    socket.write("HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n");
    socket.on("data", (d) => socket.write(`${name}:${d}`));   // and never ends its side by itself, like a dev server holding HMR open
  });
  const port = await listen(srv); t.after(() => { sockets.forEach((s) => s.destroy()); srv.closeAllConnections(); srv.close(); });
  return { port, seen, sockets, close: () => new Promise((r) => srv.close(r)) };
}

// Slots on real loopback ports, the gateway over a stub registry.
async function gateway(t, previews, { studioOrigin = "https://studio.example.test", now } = {}) {
  const ports = await Promise.all([0, 1].map(async () => { const s = net.createServer(); const p = await listen(s); await new Promise((r) => s.close(r)); return p; }));
  const slots = ports.map((p) => ({ port: p, origin: `http://127.0.0.1:${p}` }));
  const reg = { get: (id) => (previews[id] ? { id, ...previews[id] } : null) };
  const live = async (id) => previews[id]?.live ?? null;
  const key = crypto.randomBytes(32);
  const gw = previewGateway({ slots, key, reg, live, studioOrigin, ...(now ? { now } : {}) });
  const servers = gw.listen(); t.after(() => servers.forEach((s) => { s.closeAllConnections(); s.close(); }));
  await new Promise((r) => setTimeout(r, 30));
  return { gw, slots, servers, key, tag: (id) => cookieTag(id, key) };
}
// Enter a slot the way a person does: Studio's open URL, then the slot's own cookie.
async function enter(gw, id, to = "/") {
  const o = (await gw.openUrl(id, to));
  const r = await fetch(o.to, { redirect: "manual" });
  return { o, status: r.status, location: r.headers.get("location"), cookie: (r.headers.get("set-cookie") ?? "").split(";")[0] };
}

test("two worktrees open on two origins; each shows its own app; the app keeps its own cookies and never gets Studio's", async (t) => {
  const a = await devServer(t, "main"), b = await devServer(t, "feature");
  const prev = { "shed/main": { project: "shed", branch: "main", worktree: "/w/a", live: a.port }, "shed/feature-quote": { project: "shed", branch: "feature-quote", worktree: "/w/b", live: b.port } };
  const { gw } = await gateway(t, prev);
  const ea = await enter(gw, "shed/main"), eb = await enter(gw, "shed/feature-quote");
  assert.notEqual(ea.o.origin, eb.o.origin, "two origins");
  assert.equal(ea.status, 303); assert.equal(ea.location, "/");
  assert.match(ea.cookie, /^openrig_preview_\d+=/, "the slot's own cookie, named by its port");
  // The app sets its own cookie first (app_session, on its first answer); only then does a cookie of that name pass back.
  const first = await fetch(`${ea.o.origin}/start`, { headers: { cookie: `${ea.cookie}; app_session=early` } });
  assert.equal(first.headers.get("set-cookie"), "app_session=keep; Path=/");
  assert.equal(a.seen.find((x) => x.url === "/start").headers.cookie, undefined, "a cookie no app has set yet never passes");
  // A door's own sign-in cookie on the shared host name, and Studio's desk cookies, never reach a preview's app: it runs code an agent wrote.
  const ra = await fetch(`${ea.o.origin}/page`, { headers: { cookie: `${ea.cookie}; ${eb.cookie}; app_session=mine; door_pass=SIGNIN-SECRET; __Host-door=SIGNIN; __Host-studio_person=SECRET; studio_person=p1; studio_agent=abcdefghijklmnop`, "x-openrig-signin": "pass", authorization: "Bearer app-own" } });
  assert.equal(await ra.text(), "main /page");
  const rb = await fetch(`${eb.o.origin}/page`, { headers: { cookie: eb.cookie } });
  assert.equal(await rb.text(), "feature /page");
  const got = a.seen.find((x) => x.url === "/page").headers;
  assert.equal(got.host, `localhost:${a.port}`, "the dev server sees itself as the host (a framework's dev-origin check passes)");
  assert.equal(got.cookie, "app_session=mine", "only the cookies an app set pass; every slot's cookie, Studio's desk cookies and a door's sign-in cookie don't");
  assert.ok(!String(got.cookie).includes("SIGNIN"), "the door's sign-in cookie never reaches the app");
  assert.ok(!String(got.cookie).includes("openrig_preview"), "the gateway's own cookie never reaches the app");
  assert.equal(got["x-openrig-signin"], undefined, "Studio's sign-in header never reaches the app");
  assert.equal(got.authorization, "Bearer app-own", "the app's own login passes");
  assert.equal(ra.headers.get("set-cookie"), "app_session=keep; Path=/");
});

test("a Next-style Server Action through the slot: the dev server sees one coherent self (origin host = forwarded host, or none), so it runs", async (t) => {
  // Next's CSRF check for a forwarded Server Action (on a real app): the Origin's host must equal x-forwarded-host, else
  // host. A mismatch is "Invalid Server Actions request" and a 500, on every action.
  const seen = [];
  const srv = http.createServer((req, res) => {
    seen.push(req.headers);
    const want = req.headers["x-forwarded-host"] ?? req.headers.host, origin = req.headers.origin ? new URL(req.headers.origin).host : null;
    if (req.method === "POST" && origin !== want) { res.writeHead(500); return res.end("Invalid Server Actions request."); }
    res.writeHead(200, { "content-type": "text/plain" }); res.end("saved");
  });
  const port = await listen(srv); t.after(() => { srv.closeAllConnections(); srv.close(); });
  const { gw } = await gateway(t, { "shed/main": { project: "shed", branch: "main", worktree: "/w/a", live: port } });
  const e = await enter(gw, "shed/main");
  const r = await fetch(`${e.o.origin}/`, { method: "POST", headers: { cookie: e.cookie, origin: e.o.origin, "next-action": "abc", "content-type": "text/plain;charset=UTF-8",
    "x-forwarded-host": "edge.example", "x-forwarded-proto": "https", forwarded: "host=edge.example" }, body: "[]" });
  assert.equal(await r.text(), "saved"); assert.equal(r.status, 200);
  assert.equal(seen[0].origin, `http://localhost:${port}`);
  for (const h of ["x-forwarded-host", "x-forwarded-proto", "forwarded"]) assert.equal(seen[0][h], undefined, `${h}: neither ours nor an edge's reaches the app`);
});

test("a redirect to the dev server's own address comes back to the slot; a cookie for another domain loses its Domain", async (t) => {
  const a = await devServer(t, "main");
  const { gw } = await gateway(t, { "shed/main": { project: "shed", branch: "main", worktree: "/w/a", live: a.port } });
  const e = await enter(gw, "shed/main");
  const r = await fetch(`${e.o.origin}/go`, { headers: { cookie: e.cookie }, redirect: "manual" });
  assert.equal(r.headers.get("location"), `${e.o.origin}/landed`);
  assert.equal(r.headers.get("set-cookie"), "app=1; Path=/");
});

test("hot reload: the websocket upgrade streams through to the preview's own dev server, both ways", async (t) => {
  const a = await devServer(t, "main");
  const { gw, servers } = await gateway(t, { "shed/main": { project: "shed", branch: "main", worktree: "/w/a", live: a.port } });
  const e = await enter(gw, "shed/main");
  const u = new URL(e.o.origin);
  const slotSrv = servers.find((x) => x.address().port === Number(u.port));
  const open = () => new Promise((r) => slotSrv.getConnections((_, n) => r(n)));
  const before = await open();   // the browser's own kept-alive HTTP connection may stay; the websocket's must not
  const sock = net.connect(Number(u.port), "127.0.0.1");
  await new Promise((r) => sock.once("connect", r));
  sock.write(`GET /_next/webpack-hmr HTTP/1.1\r\nhost: ${u.host}\r\nupgrade: websocket\r\nconnection: Upgrade\r\norigin: ${e.o.origin}\r\ncookie: ${e.cookie}\r\nsec-websocket-key: x\r\nsec-websocket-version: 13\r\n\r\n`);
  const first = await new Promise((r) => sock.once("data", (d) => r(String(d))));
  assert.match(first, /^HTTP\/1\.1 101/);
  sock.write("ping");
  assert.equal(await new Promise((r) => sock.once("data", (d) => r(String(d)))), "main:ping");
  sock.destroy();
  let n = before + 1; for (let i = 0; i < 50 && (n = await open()) > before; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(n, before, "a closed tab closes the gateway's sockets, even when the dev server holds its end open");
  const up = a.seen.find((x) => x.upgrade);
  assert.equal(up.headers.origin, `http://localhost:${a.port}`, "the HMR socket's origin is the dev server's own");
  assert.ok(!String(up.headers.cookie ?? "").includes("openrig_preview"));
});

test("admission: no ticket, a forged or expired ticket, another slot's cookie, or a wrong Host never reach the app", async (t) => {
  const a = await devServer(t, "main"), b = await devServer(t, "feature");
  const { gw, slots } = await gateway(t, { "shed/main": { project: "shed", branch: "main", worktree: "/w/a", live: a.port }, "shed/f": { project: "shed", branch: "f", worktree: "/w/b", live: b.port } });
  const ea = await enter(gw, "shed/main"), eb = await enter(gw, "shed/f");
  const bare = await fetch(`${ea.o.origin}/page`);
  assert.equal(bare.status, 403); assert.match(await bare.text(), /Open this preview from Studio/);
  const forged = await fetch(`${ea.o.origin}/_openrig/preview-enter?t=eyJzIjowfQ.bad`, { redirect: "manual" });
  assert.equal(forged.status, 403);
  const crossed = await fetch(`${ea.o.origin}/page`, { headers: { cookie: eb.cookie } });
  assert.equal(crossed.status, 403, "the other slot's cookie never opens this one");
  const wrongHost = await new Promise((r) => http.get({ host: "127.0.0.1", port: slots[0].port, path: "/page", headers: { host: "evil.example", cookie: ea.cookie } }, r));
  assert.equal(wrongHost.statusCode, 421);
  assert.equal(a.seen.length + b.seen.length, 0, "nothing reached either app");
  assert.deepEqual((await gw.openUrl("../etc/passwd")), { why: "unknown" });
  assert.deepEqual((await gw.openUrl("nope/gone")), { why: "unknown" }, "an id Studio doesn't know");
});

test("stopped, restarted on another port, removed: honest pages, the same preview followed, never the other worktree", async (t) => {
  const a = await devServer(t, "main"), b = await devServer(t, "feature");
  const prev = { "shed/main": { project: "shed", branch: "main", worktree: "/w/a", live: a.port }, "shed/f": { project: "shed", branch: "f", worktree: "/w/b", live: b.port } };
  const { gw } = await gateway(t, prev);
  const e = await enter(gw, "shed/main");
  prev["shed/main"].live = null;
  const stopped = await fetch(`${e.o.origin}/`, { headers: { cookie: e.cookie } });
  assert.equal(stopped.status, 503);
  assert.ok((await stopped.text()).replace(/&#39;/g, "'").includes(PREVIEW_WORDS.stopped("shed · main")), "the stopped page's own words");
  const a2 = await devServer(t, "main-again");
  prev["shed/main"].live = a2.port;
  assert.equal(await (await fetch(`${e.o.origin}/x`, { headers: { cookie: e.cookie } })).text(), "main-again /x", "a restart on a new port is the same preview");
  prev["shed/main"].gone = true;
  const gone = await fetch(`${e.o.origin}/`, { headers: { cookie: e.cookie } });
  assert.equal(gone.status, 410);
  assert.equal(b.seen.length, 0, "the other worktree never answered for it");
});

test("an older preview retains its origin and session when another preview opens", async (t) => {
  const prev = {};
  const devs = await Promise.all(["one", "two", "three"].map((n) => devServer(t, n)));
  ["one", "two", "three"].forEach((n, i) => { prev[`p/${n}`] = { project: "p", branch: n, worktree: `/w/${n}`, live: devs[i].port }; });
  const { gw } = await gateway(t, prev);   // two preferred initial ports
  const e1 = await enter(gw, "p/one"); await enter(gw, "p/two");
  const e3 = await enter(gw, "p/three");   // gets another owned origin
  assert.notEqual(e3.o.origin, e1.o.origin);
  const old = await fetch(`${e1.o.origin}/`, { headers: { cookie: e1.cookie } });
  assert.equal(old.status, 200);
  assert.equal(await old.text(), "one /", "the older page still reaches its own app");
  assert.equal(devs[2].seen.length, 0, "three never answered for the older preview");
});

test("slots: a configured list (exact origins), else four loopback slots beside a desk Studio; none for a Studio not marked desk without config", () => {
  assert.deepEqual(slotsOf({ previews: { slots: [{ port: 7524, origin: "https://p1.example.test" }, { port: 99, origin: "x" }] } }, { port: 7470, frontDoor: null }), [{ port: 7524, origin: "https://p1.example.test", origins: ["https://p1.example.test"] }]);
  // Core's shape: the loopback `origin` beside `origins` with the owner's Serve address.
  assert.deepEqual(slotsOf({ previews: { slots: [{ port: 9481, origin: "http://127.0.0.1:9481", origins: ["http://127.0.0.1:9481", "https://machine.example.ts.net:9481", "javascript:x"] }] } }, { port: 9440, frontDoor: "desk" }),
    [{ port: 9481, origin: "http://127.0.0.1:9481", origins: ["http://127.0.0.1:9481", "https://machine.example.ts.net:9481", "http://localhost:9481"] }]);
  assert.deepEqual(slotsOf({ previews: { slots: [{ port: 9481, origins: ["https://machine.example.ts.net:9481"] }] } }, {})[0].origin, "https://machine.example.ts.net:9481", "origins alone works too");
  assert.deepEqual(slotsOf({}, { port: 9440, frontDoor: "desk" }).map((s) => s.origin), ["http://127.0.0.1:9481", "http://127.0.0.1:9482", "http://127.0.0.1:9483", "http://127.0.0.1:9484"]);
  assert.deepEqual(slotsOf({}, { port: 7470, frontDoor: null }), []);
});

test("discovery: loopback listeners inside the work roots, by worktree; the lowest port; Studio's own ports and anything outside never", async (t) => {
  assert.deepEqual(parseProcNetTcp("  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n   0: 0100007F:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 111\n   1: 0A00000A:0BB9 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 222\n   2: 00000000:0BBA 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 333\n"),
    [{ port: 3000, inode: "111" }, { port: 3002, inode: "333", open: true }], "loopback and any-address (marked open), never a LAN-only bind");
  assert.deepEqual(parseLsofListen("p42\nn127.0.0.1:3000\nn10.0.0.5:3001\np43\nn*:3002\n"), [{ port: 3000, pid: 42 }, { port: 3002, pid: 43, open: true }]);
  assert.deepEqual(parseLsofListen("p7\nn[::1]:5173\n"), [{ port: 5173, pid: 7, host: "::1" }], "a listener on ::1 only keeps its address");
  assert.deepEqual([...parseLsofCwd("p42\nfcwd\nn/w/shed\np43\nfcwd\nn/w/shed quote\n")], [[42, "/w/shed"], [43, "/w/shed quote"]], "every listener's folder from one look");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "prev-roots-")), out = fs.mkdtempSync(path.join(os.tmpdir(), "prev-out-"));
  t.after(() => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(out, { recursive: true, force: true }); });
  for (const d of ["shed", "shed-feature", "shed-feature/web"]) fs.mkdirSync(path.join(root, d), { recursive: true });
  fs.writeFileSync(path.join(root, "shed", "package.json"), JSON.stringify({ name: "@team/shed-site" }));
  const git = async (dir) => (dir.includes("shed-feature") ? { top: path.join(root, "shed-feature"), branch: "feature/quote", repo: "shed", main: path.join(root, "shed") } : dir.startsWith(path.join(root, "shed")) ? { top: path.join(root, "shed"), branch: "main", repo: "shed" } : { top: dir, branch: "x", repo: "x" });
  const found = await discover({ roots: [root], never: [9440], git, listeners: [
    { port: 3001, pid: 1, cwd: path.join(root, "shed-feature", "web"), cmd: "vite" }, { port: 3000, pid: 2, cwd: path.join(root, "shed"), cmd: "next dev" },
    { port: 3005, pid: 3, cwd: path.join(root, "shed-feature"), cmd: "node server.js" }, { port: 9440, pid: 4, cwd: path.join(root, "shed"), cmd: "node studio" }, { port: 8080, pid: 5, cwd: out, cmd: "node x" }] });
  assert.deepEqual(found.map((f) => [f.base, f.port, f.branch, f.project]).sort(), [["shed-site/feature-quote", 3001, "feature/quote", "shed-site"], ["shed-site/main", 3000, "main", "shed-site"]],
    JSON.stringify(found));
});

test("an agent's own listener in a worktree is never a preview; the dev server stopped reads Stopped, not the seat", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "prev-agent-")); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "shed-app-tidy"), { recursive: true });
  const top = path.join(root, "shed-app-tidy"), git = async () => ({ top, branch: "tidy", repo: "shed-app", main: path.join(root, "shed-app") });
  const claude = { port: 36517, pid: 3992833, cwd: top, cmd: "claude --dangerously-skip-permissions" };
  const next = { port: 3002, pid: 41, cwd: top, cmd: "node /w/shed-app-tidy/node_modules/.bin/next dev -H 127.0.0.1 -p 3002" };
  // Running: the dev server is the preview (the seat's port is never even a candidate, lower or not).
  assert.deepEqual((await discover({ roots: [root], git, listeners: [claude, next] })).map((f) => f.port), [3002]);
  assert.deepEqual((await discover({ roots: [root], git, listeners: [{ ...claude, port: 2000 }, next] })).map((f) => f.port), [3002], "even when its port is lower");
  // The dev server stops: nothing is found, so the registry says Stopped, never the agent.
  assert.deepEqual(await discover({ roots: [root], git, listeners: [claude] }), []);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prev-agent-reg-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const reg = registry(dir);
  reg.refresh(await discover({ roots: [root], git, listeners: [claude, next] }));
  assert.deepEqual(reg.refresh(await discover({ roots: [root], git, listeners: [claude] })).map((x) => [x.id, x.state, x.port ?? null]), [["shed-app/tidy", "stopped", null]]);
  for (const cmd of ["claude", "/home/u/.local/bin/claude --resume", "node /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js", "codex exec", "/usr/local/bin/codex", "node /x/@openai/codex/bin/codex.js",
    "gemini", "opencode", "tmux new-session -d", "openrig daemon start",
    // The browsers agents drive, and an unreadable command line
    "/opt/google/chrome/chrome --headless=new --remote-debugging-port=9222 --user-data-dir=/tmp/x", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --remote-debugging-port=9333",
    "/home/u/.cache/ms-playwright/chromium-1140/chrome-linux/chrome --remote-debugging-pipe", "node /usr/lib/node_modules/agent-browser/dist/daemon.js", "agent-browser open x",
    null, undefined, "", "  "]) assert.ok(isAgentProcess(cmd) && !isDevServer(cmd), String(cmd));
  // An ALLOWLIST, so what a denylist would miss (a debugger, a language server, an MCP server, a notebook, an unknown exe) is
  // never a preview either.
  for (const cmd of ["node --inspect=9229 server.js", "node --inspect-brk app.js", "python -m debugpy --listen 5678 app.py", "jupyter-lab --no-browser", "python -m jupyter notebook",
    "typescript-language-server --stdio", "node /x/node_modules/.bin/tsserver", "pyright-langserver --stdio", "npx -y @modelcontextprotocol/server-filesystem /w", "/usr/local/bin/github-mcp-server",
    "socat TCP-LISTEN:4000 -", "/usr/bin/nc -l 4001", "/opt/tool/unknown-daemon --port 9000", "npx playwright test --ui",
    // Node-launched tools (node is allowed, so these are where misses remain)
    "node /w/x/node_modules/.bin/mcp-server-fetch --port 9000", "npx -y mcp-server-sqlite --db x.db", "node /usr/lib/code-server/out/node/entry --bind-addr 127.0.0.1:8080", "code-server --port 8443"])
    assert.ok(!isDevServer(cmd), cmd);
  for (const cmd of ["node /w/claude-app/node_modules/.bin/next dev", "npm run dev", "vite --port 5173", "python -m http.server 8000", "bun --hot src/index.ts", "/w/codex-site/node_modules/.bin/astro dev",
    "node server.js", "pnpm dev", "yarn start", "deno task dev", "uvicorn main:app --reload", "python manage.py runserver", "bin/rails server", "php -S 127.0.0.1:8000", "hugo server",
    "node /w/mcp-dashboard/node_modules/.bin/next dev", "/w/playwright-demo/node_modules/.bin/vite", "/w/language-server-docs/node_modules/.bin/astro dev"])
    assert.ok(isDevServer(cmd) && !isAgentProcess(cmd), cmd);
  assert.deepEqual(await discover({ roots: [root], git, listeners: [{ ...next, cmd: null }] }), [], "an unreadable command line is never admitted");
  const chrome = { port: 44557, pid: 77, cwd: top, cmd: "/opt/chrome-headless-shell/chrome-headless-shell --headless --remote-debugging-port=44557 --user-data-dir=/tmp/p" };
  const inspector = { port: 9229, pid: 78, cwd: top, cmd: "node --inspect=127.0.0.1:9229 worker.js" };
  assert.deepEqual(await discover({ roots: [root], git, listeners: [chrome, inspector, claude] }), [], "with the dev server stopped, Chrome's DevTools port or a node inspector is never the preview");
  assert.deepEqual([...parsePsCommands("  41 node /w/x/node_modules/.bin/next dev\n3992833 claude --resume\n")], [[41, "node /w/x/node_modules/.bin/next dev"], [3992833, "claude --resume"]]);
  const ml = await machineListeners({ probes: { listeners: async () => [{ port: 3002, pid: 41 }], cwdsOf: async () => new Map([[41, top]]), commandsOf: async () => new Map([[41, "npm run dev"]]) } });
  assert.deepEqual(ml, [{ port: 3002, pid: 41, cwd: top, cmd: "npm run dev" }], "each listener carries its command line");
});

test("the REAL shape: Next's listening child retitles itself 'next-server (v16.5.1)', and it is a dev server by that title", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "prev-next-")); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const top = path.join(root, "shed-app-tidy"); fs.mkdirSync(top, { recursive: true });
  const git = async () => ({ top, branch: "tidy", repo: "shed-app", main: path.join(root, "shed-app") });
  // Exactly what /proc/<pid>/cmdline held for a real listener (its "node …/next dev" parent owns no socket).
  const next = { port: 3002, pid: 4120036, cwd: top, cmd: "next-server (v16.5.1)" };
  assert.ok(isDevServer(next.cmd) && !isAgentProcess(next.cmd));
  assert.deepEqual((await discover({ roots: [root], git, listeners: [next] })).map((f) => f.port), [3002]);
  assert.deepEqual((await discover({ roots: [root], git, listeners: [{ ...next, port: 3005 }] })).map((f) => f.port), [3005], "restarted on another port");
});

test("an unknown command line stays skipped whatever started it (no parent vouching); never a general proxy", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "prev-proxy-")); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const top = path.join(root, "shed"); fs.mkdirSync(top, { recursive: true });
  const git = async () => ({ top, branch: "main", repo: "shed", main: top });
  // The listeners' OWN command lines as probed (each was started under node/npm/python/jupyter); each must read skipped.
  const shapes = ["ssh -N -L 127.0.0.1:5433:db.internal:5432 bastion", "socat TCP-LISTEN:9000,fork TCP:10.0.0.5:22", "lightpanda serve --port 9222",
    "cloudflared tunnel --url http://127.0.0.1:3000 --metrics 127.0.0.1:20241", "python -m ipykernel_launcher -f /run/user/1000/jupyter/kernel-1.json",
    "/usr/bin/python3 -m ipykernel_launcher -f k.json", "node /w/shed/node_modules/playwright/cli.js run-server --port 3333", "npx playwright run-server --port 3334"];
  for (const cmd of shapes) assert.ok(!isDevServer(cmd), cmd);
  assert.deepEqual(await discover({ roots: [root], git, listeners: shapes.map((cmd, i) => ({ port: 9000 + i, pid: 100 + i, cwd: top, cmd })) }), [], "none of them is ever a preview");
});

test("a REAL node inspector turned on through NODE_OPTIONS (its command line is plain 'node -e …') is never a preview; an app below or above it still is", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "prev-insp-")); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const top = path.join(root, "shed-app-tidy"); fs.mkdirSync(top, { recursive: true });
  const git = async () => ({ top, branch: "tidy", repo: "shed-app", main: path.join(root, "shed-app") });
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1e6)"], { env: { ...process.env, NODE_OPTIONS: "--inspect=127.0.0.1:0" }, stdio: ["ignore", "ignore", "pipe"] });
  t.after(() => child.kill());
  const port = await new Promise((resolve, reject) => { let err = ""; child.stderr.on("data", (d) => { err += d; const m = /ws:\/\/127\.0\.0\.1:(\d+)\//.exec(err); if (m) resolve(Number(m[1])); }); setTimeout(() => reject(new Error(`no inspector: ${err}`)), 5000); });
  assert.equal(await devtoolsProbe("127.0.0.1", port), true, "the real inspector answers /json/version");
  const insp = { port, pid: child.pid, cwd: top, cmd: "node -e setInterval(() => {}, 1e6)" };
  assert.ok(isDevServer(insp.cmd), "its command line alone looks like an app");
  assert.deepEqual(await discover({ roots: [root], git, listeners: [insp] }), [], "with the dev server stopped: nothing (Stopped), never the inspector");
  // An app on a port above the inspector's (the lowest port would otherwise win): the app, never the inspector.
  const app = http.createServer((q, r) => { r.writeHead(404, { "content-type": "text/html" }); r.end("<h1>404</h1>"); });
  const ap = await new Promise((r) => app.listen(0, "127.0.0.1", () => r(app.address().port))); t.after(() => app.close());
  const found = await discover({ roots: [root], git, listeners: [insp, { port: ap, pid: process.pid, cwd: top, cmd: "next-server (v16.5.1)" }] });
  assert.deepEqual(found.map((f) => f.port), [ap]);
});

test("the DevTools probe denies ONLY on a positive answer (a cold app compiling, a 404, HTML: not DevTools), and asks each process and port once", async (t) => {
  const slow = http.createServer((q, r) => setTimeout(() => { r.writeHead(200); r.end("{}"); }, 400));
  const sp = await new Promise((r) => slow.listen(0, "127.0.0.1", () => r(slow.address().port))); t.after(() => { slow.closeAllConnections(); slow.close(); });
  assert.equal(await devtoolsProbe("127.0.0.1", sp, 100), false, "a timeout is not DevTools");
  assert.equal(await devtoolsProbe("127.0.0.1", 1, 300), false, "a refused port is not DevTools");
  const fake = http.createServer((q, r) => { r.writeHead(200, { "content-type": "application/json" }); r.end(JSON.stringify({ Browser: "Chrome/141", webSocketDebuggerUrl: "ws://x" })); });
  const fp = await new Promise((r) => fake.listen(0, "127.0.0.1", () => r(fake.address().port))); t.after(() => fake.close());
  assert.equal(await devtoolsProbe("127.0.0.1", fp), true);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "prev-probe-")); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const top = path.join(root, "w"); fs.mkdirSync(top, { recursive: true });
  const git = async () => ({ top, branch: "main", repo: "w", main: top });
  const asked = []; const probe = async (h, p) => { asked.push(p); return false; };
  const l = { port: 4100, pid: 900001, cwd: top, cmd: "npm run dev" };
  await discover({ roots: [root], git, listeners: [l], probe }); await discover({ roots: [root], git, listeners: [l], probe });
  assert.deepEqual(asked, [4100], "a running dev server is asked once, not on every read");
  await discover({ roots: [root], git, listeners: [{ ...l, pid: 900002 }], probe });
  assert.deepEqual(asked, [4100, 4100], "restarted on the same port (a new pid): asked again");
});

test("the worse shape: NODE_OPTIONS=--inspect on 'npm run dev' gives npm AND next-server inspectors BELOW the app's port; the app is found, never an inspector", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "prev-tree-")); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const top = path.join(root, "shed-app-tidy"); fs.mkdirSync(top, { recursive: true });
  const git = async () => ({ top, branch: "tidy", repo: "shed-app", main: path.join(root, "shed-app") });
  // The real tree: `NODE_OPTIONS=--inspect=127.0.0.1:9229 npm run dev -- -p 9500`.
  const listeners = [{ port: 9229, pid: 801, cwd: top, cmd: "npm run dev -- -p 9500" }, { port: 9230, pid: 802, cwd: top, cmd: "next-server (v16.5.1)" },
    { port: 9500, pid: 802, cwd: top, cmd: "next-server (v16.5.1)" }];
  const devtools = new Set([9229, 9230]), probe = async (h, p) => devtools.has(p);
  assert.deepEqual((await discover({ roots: [root], git, listeners, probe })).map((f) => f.port), [9500], "lowest-port-wins would have picked npm's inspector on 9229");
});

test("the registry: a worktree keeps its id across a port change; a stopped one stays listed; a removed worktree says so; same names get -2", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prev-reg-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const wa = fs.mkdtempSync(path.join(os.tmpdir(), "wt-a-")), wb = fs.mkdtempSync(path.join(os.tmpdir(), "wt-b-"));
  const r = registry(dir);
  let l = r.refresh([{ base: "shed/main", project: "shed", branch: "main", worktree: wa, port: 3000 }, { base: "shed/main", project: "shed", branch: "main", worktree: wb, port: 3001 }]);
  assert.deepEqual(l.map((x) => [x.id, x.state, x.port]), [["shed/main", "running", 3000], ["shed/main-2", "running", 3001]]);
  l = r.refresh([{ base: "shed/main", project: "shed", branch: "main", worktree: wa, port: 4000 }]);
  assert.deepEqual(l.map((x) => [x.id, x.state, x.port ?? null]), [["shed/main", "running", 4000], ["shed/main-2", "stopped", null]]);
  fs.rmSync(wb, { recursive: true, force: true });
  l = registry(dir).refresh([]);
  assert.deepEqual(l.map((x) => [x.id, x.state]), [["shed/main", "stopped"], ["shed/main-2", "removed"]], "and it survives a restart");
  fs.rmSync(wa, { recursive: true, force: true });
});

test("a door-protected slot's first entry at top level comes back to Studio's page for the preview, and only there", async (t) => {
  const a = await devServer(t, "main");
  const { gw } = await gateway(t, { "shed/main": { project: "shed", branch: "main", worktree: "/w/a", live: a.port } });
  const o = (await gw.openUrl("shed/main"));
  assert.ok(o.top.includes(`back=${encodeURIComponent("https://studio.example.test/apps/preview/shed/main")}`));
  const r = await fetch(o.top, { redirect: "manual" });
  assert.equal(r.status, 303); assert.equal(r.headers.get("location"), "https://studio.example.test/apps/preview/shed/main");
  assert.match(r.headers.get("set-cookie") ?? "", /^openrig_preview_\d+=/, "and the slot let them in on the way");
  for (const back of ["https://evil.example/apps/preview/shed/main", "https://studio.example.test/files", "javascript:alert(1)"]) {
    const x = await fetch((await gw.openUrl("shed/main")).to + `&back=${encodeURIComponent(back)}`, { redirect: "manual" });
    assert.equal(x.headers.get("location"), "/", `never back to ${back}`);
  }
});

test("a desk jar keeps both worktrees in; Origin only when it's the slot's; no backslash path; Domain with spaces; Clear-Site-Data dropped", async (t) => {
  const seen = [];
  const mk = async (name) => {
    const srv = http.createServer((req, res) => { seen.push({ name, headers: req.headers }); res.writeHead(200, { "content-type": "text/plain", "set-cookie": "s=1; Domain =localhost; Path=/", "clear-site-data": '"cookies"' }); res.end(name); });
    const port = await listen(srv); t.after(() => { srv.closeAllConnections(); srv.close(); }); return port;
  };
  const pa = await mk("a"), pb = await mk("b");
  const { gw } = await gateway(t, { "shed/a": { project: "shed", branch: "a", worktree: "/w/a", live: pa }, "shed/b": { project: "shed", branch: "b", worktree: "/w/b", live: pb } });
  // One jar for 127.0.0.1, whatever the port (as a browser keeps it): enter A, then B, then use A again.
  const jar = new Map(); const keep = (sc) => { const [kv] = String(sc ?? "").split(";"); const i = kv.indexOf("="); if (i > 0) jar.set(kv.slice(0, i), kv.slice(i + 1)); };
  const send = () => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
  const ea = await enter(gw, "shed/a"); keep(ea.cookie); const eb = await enter(gw, "shed/b"); keep(eb.cookie);
  const again = await fetch(`${ea.o.origin}/`, { headers: { cookie: send() } });
  assert.equal(again.status, 200, "B's entry doesn't sign A out"); assert.equal(await again.text(), "a");
  assert.equal(again.headers.get("set-cookie"), "s=1; Path=/", "a Domain with spaces is still dropped");
  assert.equal(again.headers.get("clear-site-data"), null, "it would wipe Studio's own desk cookies");
  await fetch(`${ea.o.origin}/x`, { headers: { cookie: send(), origin: "http://127.0.0.1:9999" } });
  assert.equal(seen.at(-1).headers.origin, "http://127.0.0.1:9999", "another page's Origin reaches the app as it is, so its own checks can refuse it");
  await fetch(`${ea.o.origin}/x`, { headers: { cookie: send(), origin: ea.o.origin } });
  assert.equal(seen.at(-1).headers.origin, `http://localhost:${pa}`, "the slot's own Origin becomes the dev server's");
  const bad = await fetch((await gw.openUrl("shed/a", "/\\evil.example")).to, { redirect: "manual" });
  assert.equal(bad.headers.get("location"), "/", "a backslash path never becomes //evil.example");
});

test("a dev server found on ::1 only (Vite's localhost on macOS) is dialled there", async (t) => {
  const srv = http.createServer((req, res) => { res.writeHead(200); res.end("on ::1"); });
  const port = await new Promise((r, j) => { srv.once("error", j); srv.listen(0, "::1", () => r(srv.address().port)); }).catch(() => null);
  if (!port) return t.skip("no IPv6 loopback here");
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  const prev = { "shed/v": { project: "shed", branch: "v", worktree: "/w/v", live: { port, host: "::1" } } };
  const { gw } = await gateway(t, prev);
  const e = await enter(gw, "shed/v");
  assert.equal(await (await fetch(`${e.o.origin}/`, { headers: { cookie: e.cookie } })).text(), "on ::1");
});

test("the edge's headers (every cf-*, cdn-loop, true-client-ip, x-real-ip) never reach the app; its own Authorization does", async (t) => {
  const a = await devServer(t, "main");
  const { gw } = await gateway(t, { "shed/main": { project: "shed", branch: "main", worktree: "/w/a", live: a.port } });
  const e = await enter(gw, "shed/main");
  const edge = { "cf-connecting-ip": "203.0.113.7", "cf-ipcountry": "US", "cf-ray": "8f00-SJC", "cf-visitor": '{"scheme":"https"}', "cf-warp-tag-id": "w", "cf-worker": "example.test",
    "cf-ew-via": "15", "cf-access-jwt-assertion": "x", "cdn-loop": "cloudflare", "true-client-ip": "203.0.113.7", "x-real-ip": "203.0.113.7" };
  await fetch(`${e.o.origin}/page`, { headers: { cookie: e.cookie, authorization: "Bearer app-own", ...edge } });
  const got = a.seen.find((x) => x.url === "/page").headers;
  for (const k of Object.keys(edge)) assert.equal(got[k], undefined, k);
  assert.equal(got.authorization, "Bearer app-own");
});

test("another device: each worktree keeps its OWN app login on one host's jar; B never inherits A's session; a moved preview keeps its own", async (t) => {
  // A tiny app with its own sign-in: /login sets an HttpOnly session plus a script-visible theme cookie; / says who is signed in.
  const mk = async (name) => {
    const seen = [];
    const srv = http.createServer((req, res) => {
      seen.push(req.headers.cookie ?? "");
      if (req.url === "/login") { res.writeHead(200, { "set-cookie": [`session=${name}-user; Path=/; HttpOnly; SameSite=Lax`, "__Host-csrf=c1; Path=/; Secure; HttpOnly", "theme=dark; Path=/"] }); return res.end("in"); }
      if (req.url === "/logout") { res.writeHead(200, { "set-cookie": "session=; Path=/; HttpOnly; Max-Age=0" }); return res.end("out"); }
      const m = /(?:^|;\s*)session=([^;]*)/.exec(req.headers.cookie ?? ""); res.writeHead(200); res.end(m && m[1] ? `signed in as ${m[1]}` : "signed out");
    });
    const port = await listen(srv); t.after(() => { srv.closeAllConnections(); srv.close(); }); return { port, seen };
  };
  const A = await mk("a"), B = await mk("b");
  const prev = { "shed/main": { project: "shed", branch: "main", worktree: "/w/a", live: A.port }, "shed/tidy": { project: "shed", branch: "tidy", worktree: "/w/b", live: B.port } };
  const { gw, tag } = await gateway(t, prev);
  // One jar for the host, whatever the port, as a browser keeps it (127.0.0.1 here; a machine's ts.net name is the same).
  const jar = new Map(); const keep = (r) => { for (const sc of r.headers.getSetCookie?.() ?? []) { const [kv] = sc.split(";"); const i = kv.indexOf("="); const max = /max-age=0/i.test(sc); if (max) jar.delete(kv.slice(0, i)); else jar.set(kv.slice(0, i), kv.slice(i + 1)); } };
  const send = () => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
  const ea = await enter(gw, "shed/main"); jar.set(...ea.cookie.split("=")); const eb = await enter(gw, "shed/tidy"); jar.set(...eb.cookie.split("="));
  const login = await fetch(`${ea.o.origin}/login`, { headers: { cookie: send() } }); keep(login);
  const names = (login.headers.getSetCookie?.() ?? []).map((c) => c.split("=")[0]);
  assert.deepEqual(names, [`${tag("shed/main")}session`, `__Host-${tag("shed/main")}csrf`, "theme"], "HttpOnly names tagged (a __Host- prefix stays first); a script cookie as it is");
  assert.equal(await (await fetch(`${ea.o.origin}/`, { headers: { cookie: send() } })).text(), "signed in as a-user", "A's own session comes back under the app's own name");
  assert.equal(await (await fetch(`${eb.o.origin}/`, { headers: { cookie: send() } })).text(), "signed out", "B does NOT inherit A's login on the shared jar");
  assert.ok(!B.seen.at(-1).includes("a-user") && !B.seen.at(-1).includes("orp"), "nothing of A's session reaches B's app at all");
  assert.match(B.seen.at(-1), /theme=dark/, "a script-set cookie is still shared (the named limit)");
  keep(await fetch(`${eb.o.origin}/login`, { headers: { cookie: send() } }));
  assert.equal(await (await fetch(`${eb.o.origin}/`, { headers: { cookie: send() } })).text(), "signed in as b-user");
  assert.equal(await (await fetch(`${ea.o.origin}/`, { headers: { cookie: send() } })).text(), "signed in as a-user", "both sessions live side by side");
  keep(await fetch(`${ea.o.origin}/logout`, { headers: { cookie: send() } }));
  assert.equal(await (await fetch(`${ea.o.origin}/`, { headers: { cookie: send() } })).text(), "signed out", "A's sign-out clears A's own");
  assert.equal(await (await fetch(`${eb.o.origin}/`, { headers: { cookie: send() } })).text(), "signed in as b-user", "and leaves B signed in");
  // The tag follows the preview, not the slot.
  const T = tag("shed/tidy");
  assert.deepEqual(tagCookie("session=x; HttpOnly", T), [`${T}session=x; HttpOnly`]);
  assert.deepEqual(tagCookie("theme=x; Path=/", T), ["theme=x; Path=/"]);
  assert.deepEqual(tagCookie(`${T}session=x; HttpOnly`, T), [`${T}${T}session=x; HttpOnly`], "always tagged: a look-alike name is never passed through");
  for (const del of ["session=; Path=/; Max-Age=0", "session=; Path=/; max-age=-1", "session=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT"])
    assert.deepEqual(tagCookie(del, T), [del, `${T}${del}`], `a deletion without HttpOnly clears the tagged one too: ${del}`);
  assert.deepEqual(tagCookie("session=v; Path=/; Max-Age=60", T), ["session=v; Path=/; Max-Age=60"], "a live script cookie as it is");
  assert.deepEqual(tagCookie("session=v; Expires=Thu, 01 Jan 2099 00:00:00 GMT", T), ["session=v; Expires=Thu, 01 Jan 2099 00:00:00 GMT"]);
  assert.notEqual(tag("shed/main"), tag("shed/tidy"));
  assert.match(T, /^orp[0-9a-f]{12}_$/);
  assert.notEqual(cookieTag("shed/tidy", crypto.randomBytes(32)), T, "keyed: another key (another Studio) gives another tag, so the id alone never computes it");
});

test("an app's logout without HttpOnly signs ITS worktree out; one preview's app can't plant a session in another's", async (t) => {
  let tagB = "";
  const mk = async (name) => {
    const srv = http.createServer((req, res) => {
      if (req.url === "/login") { res.writeHead(200, { "set-cookie": `session=${name}-user; Path=/; HttpOnly` }); return res.end("in"); }
      // Express res.clearCookie(name) / Next cookies().delete(name): no HttpOnly on the deletion.
      if (req.url === "/logout") { res.writeHead(200, { "set-cookie": "session=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT" }); return res.end("out"); }
      if (req.url === "/plant") { res.writeHead(200, { "set-cookie": `${tagB}session=mallory; Path=/; HttpOnly` }); return res.end("planted"); }
      const m = /(?:^|;\s*)session=([^;]*)/.exec(req.headers.cookie ?? ""); res.writeHead(200); res.end(m && m[1] ? `signed in as ${m[1]}` : "signed out");
    });
    const port = await listen(srv); t.after(() => { srv.closeAllConnections(); srv.close(); }); return { port };
  };
  const A = await mk("a"), B = await mk("b");
  const { gw, tag } = await gateway(t, { "shed/main": { project: "shed", branch: "main", worktree: "/w/a", live: A.port }, "shed/tidy": { project: "shed", branch: "tidy", worktree: "/w/b", live: B.port } });
  tagB = tag("shed/tidy");
  // A browser's jar for the host: an expired Set-Cookie deletes.
  const jar = new Map(), now = Date.now();
  const keep = (r) => { for (const sc of r.headers.getSetCookie?.() ?? []) { const [kv] = sc.split(";"); const i = kv.indexOf("="), k = kv.slice(0, i);
    const age = /max-age=(-?\d+)/i.exec(sc), exp = /expires=([^;]+)/i.exec(sc);
    if ((age && Number(age[1]) <= 0) || (!age && exp && Date.parse(exp[1]) <= now)) jar.delete(k); else jar.set(k, kv.slice(i + 1)); } };
  const send = () => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
  const ea = await enter(gw, "shed/main"); jar.set(...ea.cookie.split("=")); const eb = await enter(gw, "shed/tidy"); jar.set(...eb.cookie.split("="));
  keep(await fetch(`${ea.o.origin}/login`, { headers: { cookie: send() } }));
  assert.equal(await (await fetch(`${ea.o.origin}/`, { headers: { cookie: send() } })).text(), "signed in as a-user");
  keep(await fetch(`${ea.o.origin}/logout`, { headers: { cookie: send() } }));
  assert.equal(await (await fetch(`${ea.o.origin}/`, { headers: { cookie: send() } })).text(), "signed out", "the plain deletion reaches the tagged session");
  // A's app sets a cookie under B's tag; it is tagged again as A's, so B's app never receives it.
  keep(await fetch(`${ea.o.origin}/plant`, { headers: { cookie: send() } }));
  assert.ok(!jar.has(`${tagB}session`), "the browser never holds a cookie under B's tag that A's app set");
  assert.equal(await (await fetch(`${eb.o.origin}/`, { headers: { cookie: send() } })).text(), "signed out", "B is not signed in as mallory");
});

test("one worktree's PAGE SCRIPT can't plant a session in another, under a computed tag, a guessed tag or the plain name", async (t) => {
  const mk = async (name) => {
    const srv = http.createServer((req, res) => {
      if (req.url === "/login") { res.writeHead(200, { "set-cookie": `session=${name}-user; Path=/; HttpOnly` }); return res.end("in"); }
      const m = /(?:^|;\s*)session=([^;]*)/.exec(req.headers.cookie ?? ""); res.writeHead(200); res.end(m && m[1] ? `signed in as ${m[1]}` : "signed out");
    });
    const port = await listen(srv); t.after(() => { srv.closeAllConnections(); srv.close(); }); return { port };
  };
  const A = await mk("a"), B = await mk("b");
  const { gw, tag } = await gateway(t, { "shed/main": { project: "shed", branch: "main", worktree: "/w/a", live: A.port }, "shed/tidy": { project: "shed", branch: "tidy", worktree: "/w/b", live: B.port } });
  const jar = new Map(); const keep = (r) => { for (const sc of r.headers.getSetCookie?.() ?? []) { const [kv] = sc.split(";"); const i = kv.indexOf("="); jar.set(kv.slice(0, i), kv.slice(i + 1)); } };
  const send = () => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
  const ea = await enter(gw, "shed/main"); jar.set(...ea.cookie.split("=")); const eb = await enter(gw, "shed/tidy"); jar.set(...eb.cookie.split("="));
  keep(await fetch(`${eb.o.origin}/login`, { headers: { cookie: send() } }));   // tidy signs in: its app's HttpOnly name is now known
  assert.equal(await (await fetch(`${eb.o.origin}/`, { headers: { cookie: send() } })).text(), "signed in as b-user");
  const plant = async (name) => { jar.set(name, "mallory"); const r = await (await fetch(`${ea.o.origin}/`, { headers: { cookie: send() } })).text(); jar.delete(name); return r; };
  // What tidy's page script could write with document.cookie (non-HttpOnly, the host's one jar):
  const sha = `orp${crypto.createHash("sha256").update("shed/main").digest("hex").slice(0, 6)}_`;
  assert.equal(await plant(`${sha}session`), "signed out", "the old computable tag (sha256 of the public id) means nothing now");
  const sha12 = `orp${crypto.createHash("sha256").update("shed/main").digest("hex").slice(0, 12)}_`;
  assert.equal(await plant(`${sha12}session`), "signed out", "nor does any tag computed from the id alone (the tag is keyed)");
  assert.equal(await plant(`orp${"0".repeat(12)}_session`), "signed out", "a guessed tag that isn't main's never reaches main");
  assert.equal(await plant("session"), "signed out", "the PLAIN name of an app's HttpOnly cookie, set by a script, reaches no preview");
  assert.notEqual(tag("shed/main"), sha);
  // main's own sign-in still works, and wins.
  keep(await fetch(`${ea.o.origin}/login`, { headers: { cookie: send() } }));
  assert.equal(await (await fetch(`${ea.o.origin}/`, { headers: { cookie: send() } })).text(), "signed in as a-user");
  assert.equal(await (await fetch(`${eb.o.origin}/`, { headers: { cookie: send() } })).text(), "signed in as b-user");
});

test("the kept names survive a restart (kept with the slots, names only): a plain copy of an app's HttpOnly name, or a cookie no app set, stays out", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pv-names-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const seen = []; const app = http.createServer((req, res) => { seen.push(req.headers.cookie ?? ""); if (req.url === "/login") { res.writeHead(200, { "set-cookie": "sid=v1; HttpOnly" }); return res.end(); } res.end("ok"); });
  const ap = await listen(app); t.after(() => { app.closeAllConnections(); app.close(); });
  // The slot's port after the app's, and never the app's: a port freed first could be the next one the app's listen(0) drew.
  let port = ap; while (port === ap) port = await new Promise((r) => { const x = net.createServer(); x.listen(0, "127.0.0.1", () => { const p = x.address().port; x.close(() => r(p)); }); });
  const mkgw = () => previewGateway({ slots: [{ port, origin: `http://127.0.0.1:${port}` }], key: crypto.randomBytes(32), reg: { get: (id) => (id === "shed/main" ? { id, project: "shed", branch: "main", worktree: "/w/a" } : null) }, live: async () => ap, dataDir: dir });
  let gw = mkgw(); let servers = gw.listen(); await new Promise((r) => setTimeout(r, 30));
  let e = await enter(gw, "shed/main"); await fetch(`${e.o.origin}/login`, { headers: { cookie: e.cookie } });
  servers.forEach((x) => { x.closeAllConnections(); x.close(); });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "preview-cookie-names.json"), "utf8")), { previews: { "shed/main": { httpOnly: ["sid"] } }, plain: [] }, "the name only, never its value; an HttpOnly name by the preview that set it");
  gw = mkgw(); servers = gw.listen(); t.after(() => servers.forEach((x) => { x.closeAllConnections(); x.close(); })); await new Promise((r) => setTimeout(r, 30));
  e = await enter(gw, "shed/main");
  await fetch(`${e.o.origin}/`, { headers: { cookie: `${e.cookie}; sid=mallory; theme=dark` } });
  assert.ok(!seen.at(-1).includes("sid=") && !seen.at(-1).includes("theme=dark"), "after a restart: the plain copy is still kept out, and a cookie no app set doesn't pass either");
});

test("another device: a slot answers at each of its origins (loopback, and the machine's Serve name); open picks the one the person can reach", async (t) => {
  const a = await devServer(t, "main");
  const port = await new Promise((r) => { const x = net.createServer(); x.listen(0, "127.0.0.1", () => { const p = x.address().port; x.close(() => r(p)); }); });
  const TS = `https://machine.example.ts.net:${port}`, LOOP = `http://127.0.0.1:${port}`;
  const slots = [{ port, origin: LOOP, origins: [LOOP, TS] }];
  const reg = { get: (id) => (id === "shed/main" ? { id, project: "shed", branch: "main", worktree: "/w/a" } : null) };
  const gw = previewGateway({ slots, key: crypto.randomBytes(32), reg, live: async () => a.port, studioOrigin: "https://machine.example.ts.net", studioOrigins: ["https://machine.example.ts.net", "http://127.0.0.1:9440"] });
  const servers = gw.listen(); t.after(() => servers.forEach((x) => { x.closeAllConnections(); x.close(); }));
  await new Promise((r) => setTimeout(r, 30));
  // From the other device (Studio reached at machine.example.ts.net): the Serve origin, a __Host- cookie, and the way back to THAT Studio.
  const remote = (await gw.openUrl("shed/main", "/", { from: "machine.example.ts.net" }));
  assert.equal(remote.origin, TS); assert.ok(remote.to.startsWith(`${TS}/_openrig/preview-enter?`));
  assert.ok(decodeURIComponent(remote.top).includes("back=https://machine.example.ts.net/apps/preview/shed/main"));
  // On the machine itself: loopback.
  assert.equal((await gw.openUrl("shed/main", "/", { from: "127.0.0.1:9440" })).origin, LOOP);
  assert.equal((await gw.openUrl("shed/main", "/", { from: "localhost:9440" })).origin, LOOP.replace("127.0.0.1", "localhost"));
  // The listener serves a request as the origin it came to (Tailscale Serve forwards with the ts.net Host).
  const get = (host, path, cookie = "") => new Promise((r) => http.get({ host: "127.0.0.1", port, path, headers: { host, ...(cookie ? { cookie } : {}) } }, (res) => { let b = ""; res.on("data", (d) => (b += d)); res.on("end", () => r({ status: res.statusCode, headers: res.headers, body: b })); }));
  const u = new URL(remote.to);
  const entered = await get(u.host, u.pathname + u.search);
  assert.equal(entered.status, 303);
  const sc = String(entered.headers["set-cookie"]);
  assert.match(sc, new RegExp(`^__Host-openrig_preview_${port}=`)); assert.match(sc, /; Secure/);
  const ok = await get(u.host, "/x", sc.split(";")[0]);
  assert.equal(ok.body, "main /x");
  assert.equal((await get("evil.example", "/x", sc.split(";")[0])).status, 421, "any other Host is still refused");
  assert.equal(gw.origins().join(" "), `${LOOP} ${TS} ${LOOP.replace("127.0.0.1", "localhost")}`, "frame-src lists every origin");
});

test("another device: faceFor (same name; loopback for loopback; a slot's own https name; else not from here)", async () => {
  const desk = { origins: ["http://127.0.0.1:9481"] }, shared = { origins: ["http://127.0.0.1:9481", "https://machine.example.ts.net:9481"] }, named = { origins: ["https://p1.studio.example.test"] };
  assert.equal(faceFor(desk, "127.0.0.1:9440"), "http://127.0.0.1:9481");
  assert.equal(faceFor(desk, "machine.example.ts.net"), null, "a desk preview not shared on the tailnet can't open from another device");
  assert.equal(faceFor(shared, "machine.example.ts.net"), "https://machine.example.ts.net:9481");
  assert.equal(faceFor(shared, "[::1]:9440"), "http://127.0.0.1:9481");
  assert.equal(faceFor(named, "studio.example.test"), "https://p1.studio.example.test", "a slot with its own https name: that name");
  const gw = previewGateway({ slots: [{ port: 9481, origin: "http://127.0.0.1:9481" }], key: crypto.randomBytes(32), reg: { get: () => ({ project: "p", branch: "b" }) }, live: async () => null });
  assert.deepEqual((await gw.openUrl("p/b", "/", { from: "machine.example.ts.net" })), { why: "not_here" });
  assert.equal(gw.reachableFrom("p/b", "machine.example.ts.net"), false); assert.equal(gw.reachableFrom("p/b", "127.0.0.1:9440"), true);
});


test("a preview server that drops mid-answer ends that answer at once (it hung open before): nothing escapes to the process, and the next request is served", async (t) => {
  const srv = http.createServer((req, res) => {
    if (req.url === "/drop") { res.writeHead(200, { "content-type": "text/plain" }); res.write("part "); setTimeout(() => res.socket?.destroy(), 30); return; }
    res.writeHead(200, { "content-type": "text/plain" }); res.end("whole");
  });
  const port = await listen(srv); t.after(() => { srv.closeAllConnections(); srv.close(); });
  const { gw } = await gateway(t, { "shed/main": { project: "shed", branch: "main", worktree: "/w/a", live: port } });
  const e = await enter(gw, "shed/main");
  const escaped = []; const on = (err) => escaped.push(err);
  process.on("uncaughtException", on);
  try {
    const err = await (async () => { try { await (await fetch(`${e.o.origin}/drop`, { headers: { cookie: e.cookie }, signal: AbortSignal.timeout(5000) })).text(); return null; } catch (x) { return x; } })();
    assert.ok(err, "a cut-off answer, never a whole one");
    assert.notEqual(/** @type {any} */ (err).name, "TimeoutError", "ended at once, never left open until the browser gives up");
    await new Promise((r) => setTimeout(r, 100));
  } finally { process.off("uncaughtException", on); }
  assert.deepEqual(escaped.map(String), [], "the upstream's 'error' had a listener");
  const r = await fetch(`${e.o.origin}/ok`, { headers: { cookie: e.cookie } });
  assert.equal(await r.text(), "whole");
});

// A preview's cookie ends when the sign-in that opened it does: Studio passes the principal's exp (seconds) to openUrl, the ticket carries
// it, and the slot's cookie takes the sooner of 12 hours and that exp, in its own signed body (which the slot checks) and in its Max-Age.
test("a preview's cookie ends at the sign-in's exp when that's sooner than 12 hours; no exp, or a later one, keeps 12 hours", async (t) => {
  const a = await devServer(t, "main");
  let clock = Date.parse("2026-12-01T00:00:00Z");
  const { gw } = await gateway(t, { "shed/main": { project: "shed", branch: "main", worktree: "/w/a", live: a.port } }, { now: () => clock });
  const cookieOf = async (opts) => {
    const r = await fetch((await gw.openUrl("shed/main", "/", opts)).to, { redirect: "manual" });
    const line = r.headers.get("set-cookie") ?? "";
    const [kv] = line.split(";"), body = kv.slice(kv.indexOf("=") + 1).split(".")[0];
    return { status: r.status, line, kv, exp: body ? JSON.parse(Buffer.from(body, "base64url").toString("utf8")).exp : null, maxAge: Number(/;\s*Max-Age=(-?\d+)/.exec(line)?.[1]) };
  };
  const secs = clock / 1000;
  const soon = await cookieOf({ exp: secs + 3600 });
  assert.equal(soon.status, 303);
  assert.equal(soon.maxAge, 3600, "Max-Age: the hour the sign-in has left, not 12 hours");
  assert.equal(soon.exp, clock + 3_600_000, "the cookie's own exp: the sign-in's");
  for (const [label, opts] of [["no exp", {}], ["exp null", { exp: null }], ["a later exp", { exp: secs + 48 * 3600 }]]) {
    const c = await cookieOf(opts);
    assert.equal(c.status, 303, label); assert.equal(c.maxAge, 12 * 3600, `${label}: 12 hours, as before`); assert.equal(c.exp, clock + 12 * 3_600_000, label);
  }
  // The slot checks the cookie's own exp: an hour on, the sign-in's cookie no longer opens the preview; a 12-hour one still does.
  const full = await cookieOf({});
  clock += 3_600_000 + 1000;
  assert.equal((await fetch(`${gw.slotOf("shed/main").origin}/page`, { headers: { cookie: soon.kv } })).status, 403, "past the sign-in's exp: the way in again");
  assert.equal((await fetch(`${gw.slotOf("shed/main").origin}/page`, { headers: { cookie: full.kv } })).status, 200, "a 12-hour cookie an hour on");
});

test("a sign-in already past its exp, or with an exp that isn't a number, gets no preview cookie: the same refusal as a bad ticket", async (t) => {
  const a = await devServer(t, "main");
  const { gw } = await gateway(t, { "shed/main": { project: "shed", branch: "main", worktree: "/w/a", live: a.port } });
  for (const exp of [Math.floor(Date.now() / 1000) - 10, "not a time"]) {
    const r = await fetch((await gw.openUrl("shed/main", "/", { exp })).to, { redirect: "manual" });
    assert.equal(r.status, 403, String(exp));
    assert.equal(r.headers.get("set-cookie"), null, `${exp}: no cookie`);
    assert.ok((await r.text()).replace(/&#39;/g, "'").includes(PREVIEW_WORDS.enter), "the enter page's own words");
  }
  assert.equal(a.seen.length, 0, "nothing reached the app");
});

test("a ticket minted before the sign-in's exp was carried (no u in its body) still gives a 12-hour cookie", async (t) => {
  const a = await devServer(t, "main");
  const { gw, key } = await gateway(t, { "shed/main": { project: "shed", branch: "main", worktree: "/w/a", live: a.port } });
  const slot = await gw.assign("shed/main");
  const body = Buffer.from(JSON.stringify({ p: slot.port, id: "shed/main", exp: Date.now() + 60_000 })).toString("base64url");
  const t0 = `${body}.${crypto.createHmac("sha256", key).update(`t.${body}`).digest("base64url")}`;
  const r = await fetch(`${slot.origin}/_openrig/preview-enter?t=${encodeURIComponent(t0)}&to=%2F`, { redirect: "manual" });
  assert.equal(r.status, 303);
  assert.match(r.headers.get("set-cookie") ?? "", /; Max-Age=43200(;|$)/);
});

// ---- review fixes: stale slot files, slots that can't bind, closed tabs, early socket errors, sign-in cookies, service workers ----

const freePort = async () => { const s = net.createServer(); const p = await listen(s); await new Promise((r) => s.close(r)); return p; };
const stubReg = (ids) => ({ get: (id) => (ids.includes(id) ? { id, project: "shed", branch: id.split("/")[1] ?? "main", worktree: `/w/${id}` } : null) });

test("a slot file saved with more slots than the config has now: a preview it kept past the end opens in a slot that exists", async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "pg-held-"));
  try {
    fs.writeFileSync(path.join(data, "preview-slots.json"), JSON.stringify([{ id: "shed/main", at: 1 }, { id: "shed/quote", at: 2 }]));
    const gw = previewGateway({ slots: [{ port: 24491, origin: "http://127.0.0.1:24491" }], key: crypto.randomBytes(32), reg: stubReg(["shed/main", "shed/quote"]),
      live: async () => null, studioOrigin: "https://studio.example.test", dataDir: data });
    const o = (await gw.openUrl("shed/quote"));
    assert.equal(o.why, undefined, "not no_slot"); assert.notEqual(o.origin, "http://127.0.0.1:24491", "the old pool origin is retired");
    assert.ok(JSON.parse(fs.readFileSync(path.join(data, "preview-origins.json"), "utf8")).bindings.some(b => b.port === 24491 && b.retired), "the old origin remains retired");
  } finally { fs.rmSync(data, { recursive: true, force: true }); }
});

test("a slot whose port another program holds is never given out, a preview it held moves, and with none listening open says no_slot", async (t) => {
  const taken = http.createServer((_q, r) => r.end("someone else")); const busy = await listen(taken); t.after(() => taken.close());
  const free = await freePort(), data = fs.mkdtempSync(path.join(os.tmpdir(), "pg-down-")); t.after(() => fs.rmSync(data, { recursive: true, force: true }));
  const errors = []; const was = console.error; console.error = (m) => errors.push(String(m)); t.after(() => { console.error = was; });
  const gw = previewGateway({ slots: [{ port: busy, origin: `http://127.0.0.1:${busy}` }, { port: free, origin: `http://127.0.0.1:${free}` }], key: crypto.randomBytes(32),
    reg: stubReg(["shed/main"]), live: async () => null, studioOrigin: "https://studio.example.test", dataDir: data });
  const servers = gw.listen(); t.after(() => servers.forEach((s) => { s.closeAllConnections?.(); s.close(); }));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await gw.openUrl("shed/main")).origin, `http://127.0.0.1:${free}`, "moved to the slot that listens, never the held port");
  const none = previewGateway({ slots: [{ port: busy, origin: `http://127.0.0.1:${busy}` }], key: crypto.randomBytes(32), reg: stubReg(["shed/main"]), live: async () => null, range: { from: busy, to: busy } });
  const s2 = none.listen(); t.after(() => s2.forEach((s) => s.close()));
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual((await none.openUrl("shed/main")), { why: "no_slot" });
});

test("a person leaving an event stream (a closed tab) ends the request to the dev server, which no longer holds it open", async (t) => {
  let ended = null; const open = new Promise((r) => { ended = r; });
  const dev = http.createServer((req, res) => { res.writeHead(200, { "content-type": "text/event-stream" }); res.write("data: hi\n\n"); req.on("close", () => ended("closed")); });
  const port = await listen(dev); t.after(() => { dev.closeAllConnections(); dev.close(); });
  const { gw } = await gateway(t, { "shed/main": { project: "shed", branch: "main", worktree: "/w/a", live: port } });
  const e = await enter(gw, "shed/main"), ac = new AbortController();
  const r = await fetch(`${e.o.origin}/events`, { headers: { cookie: e.cookie }, signal: ac.signal });
  const reader = r.body.getReader(); await reader.read();
  ac.abort();
  assert.equal(await Promise.race([open, new Promise((r2) => setTimeout(() => r2("still open"), 1500))]), "closed");
});

// One slot on a real loopback port, with a live() the test gives.
async function oneSlot(t, ids, live) {
  const p = await freePort(), slots = [{ port: p, origin: `http://127.0.0.1:${p}` }];
  const gw = previewGateway({ slots, key: crypto.randomBytes(32), reg: stubReg(ids), live, studioOrigin: "https://studio.example.test" });
  const servers = gw.listen(); t.after(() => servers.forEach((s) => { s.closeAllConnections(); s.close(); })); await new Promise((r) => setTimeout(r, 30));
  return { gw, slots };
}

test("an upgrade's socket has its error listener before the preview is looked up, so a reset then can't stop Studio", async (t) => {
  let release = null; const later = new Promise((r) => { release = r; });
  const { gw, slots } = await oneSlot(t, ["shed/main"], async () => { await later; return null; });
  const e = await enter(gw, "shed/main");
  const h = gw.handle({ index: 0, ...slots[0], origins: [slots[0].origin] });
  const { EventEmitter } = await import("node:events");
  const sock = Object.assign(new EventEmitter(), { destroyed: false, write() {}, end() { this.destroyed = true; }, destroy() { this.destroyed = true; } });
  const req = { method: "GET", url: "/_next/webpack-hmr", headers: { host: new URL(e.o.origin).host, cookie: e.cookie, upgrade: "websocket" } };
  const done = h.upgrade(req, sock, Buffer.alloc(0));   // now waiting on live()
  assert.ok(sock.listenerCount("error") >= 1, "listening for errors before any wait");
  assert.doesNotThrow(() => sock.emit("error", Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })));
  release(); await done;
  assert.equal(sock.destroyed, true, "the reset socket is let go, never answered on");
});

test("sign-in cookies: the door's names and the usual proxies' never reach a preview's app, and an app's own cookie of one never reaches the browser plain", async (t) => {
  const seen = [];
  const dev = http.createServer((req, res) => {
    seen.push(req.headers.cookie ?? "");
    res.writeHead(200, { "set-cookie": ["s=app; Path=/x", "CF_Authorization=app; Path=/", "theme=dark; Path=/", "s=; Max-Age=0; Path=/"] }); res.end("ok");
  });
  const port = await listen(dev); t.after(() => { dev.closeAllConnections(); dev.close(); });
  const p = await freePort(), slots = [{ port: p, origin: `http://127.0.0.1:${p}` }];
  const gw = previewGateway({ slots, key: crypto.randomBytes(32), reg: stubReg(["shed/main"]), live: async () => port, studioOrigin: "https://studio.example.test", reserved: ["s"] });
  const servers = gw.listen(); t.after(() => servers.forEach((s) => { s.closeAllConnections(); s.close(); })); await new Promise((r) => setTimeout(r, 30));
  const e = await enter(gw, "shed/main");
  const r = await fetch(`${e.o.origin}/page`, { headers: { cookie: `${e.cookie}; s=door-session; __Host-s=door2; CF_Authorization=edge; _oauth2_proxy=px; theme=dark` } });
  const back = r.headers.getSetCookie();
  assert.deepEqual(back.filter((c) => /^(s|CF_Authorization)=/.test(c)), [], "no plain s or CF_Authorization goes to the browser: not set, not cleared");
  assert.ok(back.some((c) => c.startsWith("theme=dark")), "the app's own plain cookie still does");
  // The app has now set "s" itself; the door's s still never reaches it.
  await (await fetch(`${e.o.origin}/again`, { headers: { cookie: `${e.cookie}; s=door-session; theme=dark` } })).text();
  for (const c of seen) assert.doesNotMatch(c, /(?:^|; )(?:s|__Host-s|CF_Authorization|_oauth2_proxy)=/, c);
  assert.match(seen.at(-1), /(?:^|; )theme=dark/);
});

test("no service worker on a slot: its script is refused (and an old one's update clears the origin); an entry from another preview's browser starts clean", async (t) => {
  const a = await devServer(t, "main"), b = await devServer(t, "feature");
  const prev = { "shed/main": { project: "shed", branch: "main", worktree: "/w/a", live: a.port }, "shed/feature": { project: "shed", branch: "feature", worktree: "/w/b", live: b.port } };
  const { gw } = await gateway(t, prev);
  const e = await enter(gw, "shed/main");
  const sw = await fetch(`${e.o.origin}/sw.js`, { headers: { cookie: e.cookie, "service-worker": "script" } });
  assert.equal(sw.status, 404); assert.equal(sw.headers.get("clear-site-data"), '"storage"');
  assert.ok(!a.seen.some((x) => x.url === "/sw.js"), "the app never served it");
  // The first entry (no slot cookie) cleared the origin; the same preview's next entry doesn't.
  const first = await fetch((await gw.openUrl("shed/main")).to, { redirect: "manual" });
  assert.equal(first.headers.get("clear-site-data"), '"cache", "storage"');
  const again = await fetch((await gw.openUrl("shed/main")).to, { redirect: "manual", headers: { cookie: e.cookie } });
  assert.equal(again.headers.get("clear-site-data"), null);
  // Opening shed/feature gets its own origin and clears any pre-existing browser storage on its first entry.
  const one = await oneSlot(t, ["shed/main", "shed/feature"], async () => null);
  const m = await enter(one.gw, "shed/main");
  const o = (await one.gw.openUrl("shed/feature")); assert.notEqual(o.origin, m.o.origin, "another origin, never handed over");
  const handed = await fetch(o.to, { redirect: "manual", headers: { cookie: m.cookie } });
  assert.equal(handed.status, 303); assert.equal(handed.headers.get("clear-site-data"), '"cache", "storage"');
});

test("Studio opened at localhost: each loopback slot also answers at localhost, and open picks that name, so the slot's cookie is same-site", () => {
  const loop = slotsOf({}, { port: 9440, frontDoor: "desk" });
  assert.deepEqual(loop[0].origins, ["http://127.0.0.1:9481", "http://localhost:9481"]);
  assert.equal(faceFor(loop[0], "localhost:9440"), "http://localhost:9481", "localhost and 127.0.0.1 are different sites: a Lax cookie set on one never goes to a frame on the other");
  assert.equal(faceFor(loop[0], "127.0.0.1:9440"), "http://127.0.0.1:9481");
  const core = slotsOf({ previews: { slots: [{ port: 9481, origin: "http://127.0.0.1:9481", origins: ["http://127.0.0.1:9481", "https://machine.example.ts.net:9481"] }] } }, {});
  assert.deepEqual(core[0].origins, ["http://127.0.0.1:9481", "https://machine.example.ts.net:9481", "http://localhost:9481"], "Core's loopback slot gets its localhost twin too");
  assert.equal(core[0].origin, "http://127.0.0.1:9481");
});

test("an https IPv6 origin the config may give is accepted, bracketed, as exactly that origin", () => {
  const s = slotsOf({ previews: { slots: [{ port: 9481, origins: ["https://[fd7a:115c:a1e0::1]:9481", "http://[::1]:9481", "https://[nope"] }] } }, {});
  assert.deepEqual(s[0].origins, ["https://[fd7a:115c:a1e0::1]:9481", "http://[::1]:9481"]);
});

test("a redirect to the dev server's own address comes back to the slot; one to a longer port that starts the same doesn't", async (t) => {
  const srv = http.createServer((req, res) => {
    const p = srv.address().port;
    res.writeHead(302, { location: req.url === "/own" ? `http://localhost:${p}/landed` : `http://localhost:${p}1/elsewhere` }); res.end();
  });
  const port = await listen(srv); t.after(() => { srv.closeAllConnections(); srv.close(); });
  const { gw } = await gateway(t, { "shed/main": { project: "shed", branch: "main", worktree: "/w/a", live: port } });
  const e = await enter(gw, "shed/main");
  assert.equal((await fetch(`${e.o.origin}/own`, { headers: { cookie: e.cookie }, redirect: "manual" })).headers.get("location"), `${e.o.origin}/landed`);
  assert.equal((await fetch(`${e.o.origin}/other`, { headers: { cookie: e.cookie }, redirect: "manual" })).headers.get("location"), `http://localhost:${port}1/elsewhere`, "port 3000 never matches 30001");
});

test("the kept cookie names are each preview's own: one app's HttpOnly name never keeps another app's plain cookie of that name away", async (t) => {
  const mk = (flags) => { const seen = []; const srv = http.createServer((req, res) => { seen.push(req.headers.cookie ?? ""); if (req.url === "/set") { res.writeHead(200, { "set-cookie": `theme=dark; Path=/${flags}` }); return res.end(); } res.end("ok"); }); return { srv, seen }; };
  const A = mk("; HttpOnly"), B = mk("");
  const ap = await listen(A.srv), bp = await listen(B.srv); t.after(() => [A, B].forEach((x) => { x.srv.closeAllConnections(); x.srv.close(); }));
  const { gw } = await gateway(t, { "shed/main": { project: "shed", branch: "main", worktree: "/w/a", live: ap }, "shed/tidy": { project: "shed", branch: "tidy", worktree: "/w/b", live: bp } });
  const ea = await enter(gw, "shed/main"), eb = await enter(gw, "shed/tidy");
  await fetch(`${ea.o.origin}/set`, { headers: { cookie: ea.cookie } });   // main sets "theme" HttpOnly
  await fetch(`${eb.o.origin}/set`, { headers: { cookie: eb.cookie } });   // tidy sets "theme" plain, its own
  await fetch(`${eb.o.origin}/`, { headers: { cookie: `${eb.cookie}; theme=dark` } });
  assert.match(B.seen.at(-1), /(?:^|; )theme=dark/, "tidy gets back the plain cookie its own app set");
  await fetch(`${ea.o.origin}/`, { headers: { cookie: `${ea.cookie}; theme=dark` } });
  assert.doesNotMatch(A.seen.at(-1), /(?:^|; )theme=/, "main never gets a plain copy of its HttpOnly name");
});

test("derived preview ports stay inside the port range: a desk Studio near the top gets only the ones that fit, none past it", () => {
  assert.deepEqual(slotsOf({}, { port: 65500, frontDoor: "desk" }), [], "65541 to 65544 aren't ports: no slot, and Studio itself still starts");
  assert.deepEqual(slotsOf({}, { port: 65493, frontDoor: "desk" }).map((s) => s.port), [65534, 65535], "the two that fit");
  assert.deepEqual(slotsOf({}, { port: 9440, frontDoor: "desk" }).map((s) => s.port), [9481, 9482, 9483, 9484], "the usual four");
});

test("fields a Connection header names never cross the gateway, either way and whatever their case; ordinary fields do", async (t) => {
  const seen = [];
  const srv = http.createServer((req, res) => {
    seen.push(req.headers);
    res.writeHead(200, { connection: "X-Hop-Back, keep-alive", "x-hop-back": "1", "x-kept-back": "1", "content-type": "text/plain" });
    res.end("ok");
  });
  const port = await listen(srv); t.after(() => { srv.closeAllConnections(); srv.close(); });
  const { gw } = await gateway(t, { "shed/main": { project: "shed", branch: "main", worktree: "/w/a", live: port } });
  const e = await enter(gw, "shed/main");
  const u = new URL(e.o.origin);
  const r = await new Promise((resolve, reject) => {
    const q = http.request({ host: "127.0.0.1", port: Number(u.port), path: "/page", agent: false,
      headers: { host: u.host, cookie: e.cookie, connection: "keep-alive, X-Hop-One,x-hop-two", "x-hop-one": "1", "X-Hop-Two": "2", "x-kept": "3" } },
    (res) => { res.resume(); res.on("end", () => resolve(res)); });
    q.on("error", reject); q.end();
  });
  const got = seen.at(-1);
  assert.equal(got["x-hop-one"], undefined, "named by the request's Connection");
  assert.equal(got["x-hop-two"], undefined, "named in another case");
  assert.equal(got["x-kept"], "3", "an ordinary field still goes");
  assert.equal(r.statusCode, 200);
  assert.equal(r.headers["x-hop-back"], undefined, "named by the answer's Connection");
  assert.equal(r.headers["x-kept-back"], "1");
});
