// Which listener can be a preview only one whose command line looks like a team's dev server, and
// never an agent, a browser it drives, a debugger, a language server, an MCP server or a notebook. A worktree whose dev server stopped reads
// Stopped, never another listener. Invented folders and ports.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parsePsCommands, isAgentProcess, isDevServer, machineListeners, discover, registry, devtoolsProbe } from "../server/previews.mjs";
import http from "node:http";
import { spawn } from "node:child_process";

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
